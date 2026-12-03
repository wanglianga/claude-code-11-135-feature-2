import { describe, expect, it } from 'vitest';
import { Studio } from './studio';
import { WRAP_CHECK_SOURCE } from './presets';
import { deleteSession, getAllSessions } from './storage';

describe('IndexedDB 存档与恢复（程序身份 + 完整机器态）', () => {
  it('保存后可列出，新 Studio 恢复机器态/断点/设置并继续执行', async () => {
    const st = new Studio();
    st.loadSource(WRAP_CHECK_SOURCE, 'wrap-exact');
    st.stepOnce(); // MOV R0,65535
    st.stepOnce(); // MOV R1,1 -> pc=2
    st.toggleBreakpoint(3); // 第 3 行 ADD

    const rec = await st.saveCurrent('回绕现场');
    expect(rec).not.toBeNull();
    expect(rec!.programId).toMatch(/^prog-[0-9a-f]{8}$/);
    expect(rec!.sourceHash).toHaveLength(8);
    expect(rec!.machine.regs).toEqual([65535, 1, 0, 0]);
    expect(rec!.machine.mem).toHaveLength(256);
    expect(rec!.machine.pc).toBe(2);
    expect(rec!.machine.steps).toBe(2);
    expect(rec!.breakpoints).toEqual([3]);

    await st.refreshSaves();
    expect(st.snap.saves).toHaveLength(1);
    expect(st.snap.saves[0]).toMatchObject({ name: '回绕现场', programName: 'wrap-exact' });

    // 模拟刷新后打开的全新控制器
    const st2 = new Studio();
    const restored = await st2.restoreSession(rec!.id);
    expect(restored).not.toBeNull();
    expect(st2.snap.program?.id).toBe(rec!.programId);
    expect(st2.snap.program?.sourceHash).toBe(rec!.sourceHash);
    expect(st2.snap.machine.regs).toEqual([65535, 1, 0, 0]);
    expect(st2.snap.machine.pc).toBe(2);
    expect(st2.snap.machine.steps).toBe(2);
    expect(st2.snap.breakpointLines).toEqual([3]);

    // 恢复后单步执行 ADD：65535 + 1 回绕为 0
    st2.stepOnce();
    expect(st2.snap.machine.regs[0]).toBe(0);
    expect(st2.snap.machine.pc).toBe(3);
  });

  it('身份指纹不一致时拒绝恢复', async () => {
    const st = new Studio();
    st.loadSource(WRAP_CHECK_SOURCE);
    const rec = await st.saveCurrent('x');
    expect(rec).not.toBeNull();
    // 直接篡改存档身份
    const all = await getAllSessions();
    const bad = all[0];
    bad.sourceHash = 'deadbeef';
    const { putSession } = await import('./storage');
    await putSession(bad);

    const st2 = new Studio();
    const r = await st2.restoreSession(rec!.id);
    expect(r).toBeNull();
    expect(st2.snap.notice?.kind).toBe('error');
  });

  it('删除存档', async () => {
    const st = new Studio();
    st.loadSource(WRAP_CHECK_SOURCE);
    const rec = await st.saveCurrent('to-delete');
    await deleteSession(rec!.id);
    await st.refreshSaves();
    expect(st.snap.saves.find((s) => s.id === rec!.id)).toBeUndefined();
  });

  it('旧版存档（无中断字段）恢复时安全回退为中断关闭，不影响机器态其余字段', async () => {
    const st = new Studio();
    st.loadSource(WRAP_CHECK_SOURCE);
    st.stepOnce();
    const rec = await st.saveCurrent('legacy');
    expect(rec).not.toBeNull();
    // 模拟升级前的存档记录：删除中断相关字段
    const legacy = { ...rec } as Record<string, unknown>;
    delete legacy.interruptPeriod;
    delete legacy.interruptHandler;
    delete legacy.interruptHandlerPc;
    const legacyMachine = { ...(rec!.machine as unknown as Record<string, unknown>) };
    delete legacyMachine.interrupt;
    delete legacyMachine.interruptError;
    legacy.machine = legacyMachine;
    const { putSession } = await import('./storage');
    await putSession(legacy as never);

    const st2 = new Studio();
    const restored = await st2.restoreSession(rec!.id);
    expect(restored).not.toBeNull();
    expect(st2.snap.machine.interrupt.enabled).toBe(false);
    expect(st2.snap.machine.interruptError).toBeNull();
    // 旧字段完整保留
    expect(st2.snap.machine.regs).toEqual([65535, 0, 0, 0]);
    expect(st2.snap.machine.pc).toBe(1);
  });

  it('处理态存档恢复：保存的主现场与连续次数还原，主态/处理态寄存器不串用', async () => {
    const st = new Studio();
    const src = [
      'MOV R0, 1',
      'STORE 8, R0',
      'LOAD R1, 9',
      'HALT',
      'LOAD R2, 9',
      'MOV R3, 1',
      'ADD R2, R3',
      'STORE 9, R2',
      'IRET',
      '',
    ].join('\n');
    st.loadSource(src, 'int-save');
    st.applyInterruptConfigWith(2, 4);
    // 3 个边界：MOV、STORE（到期）、进入处理例程
    st.stepOnce();
    st.stepOnce();
    st.stepOnce();
    expect(st.snap.machine.interrupt.mode).toBe('handler');
    expect(st.snap.machine.regs).toEqual([0, 0, 0, 0]);
    expect(st.snap.machine.interrupt.savedMain?.regs).toEqual([1, 0, 0, 0]);
    const rec = await st.saveCurrent('处理态现场');

    const st2 = new Studio();
    const restored = await st2.restoreSession(rec!.id);
    expect(restored).not.toBeNull();
    const rt = st2.snap.machine.interrupt;
    expect(rt.enabled).toBe(true);
    expect(rt.mode).toBe('handler');
    expect(rt.consecutive).toBe(1);
    expect(rt.savedMain?.regs).toEqual([1, 0, 0, 0]);
    expect(rt.savedMain?.pc).toBe(2);
    // 当前可见寄存器是处理例程的全零现场，不是主寄存器
    expect(st2.snap.machine.regs).toEqual([0, 0, 0, 0]);
    // 恢复后可以继续单步跑完处理例程并 IRET 返回
    for (let i = 0; i < 5; i++) st2.stepOnce();
    expect(st2.snap.machine.interrupt.mode).toBe('main');
    expect(st2.snap.machine.regs[0]).toBe(1); // 主 R0 恢复
  });
});
