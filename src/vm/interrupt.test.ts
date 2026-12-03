import { describe, expect, it } from 'vitest';
import { assemble } from './assembler';
import { createInitialMachine } from './engine';
import {
  advanceOnce,
  createEnabledInterrupt,
  MAX_CONSECUTIVE_ENTRIES,
  validateInterruptConfig,
} from './interrupt';
import { INTERRUPT_SAVE_RESTORE_PRESET } from './presets';
import { Studio } from './studio';
import { LoadedProgram, MachineState, TraceEvent } from './types';

/** 题目指定的周期 2 样例（与 INTERRUPT_TIMER_PRESET 同构，直接内联便于断言下标）。 */
const SPEC_SOURCE = [
  'MOV R0, 1', // pc 0
  'STORE 8, R0', // pc 1
  'LOAD R1, 9', // pc 2
  'HALT', // pc 3
  'LOAD R2, 9', // pc 4 处理例程入口
  'MOV R3, 1', // pc 5
  'ADD R2, R3', // pc 6
  'STORE 9, R2', // pc 7
  'IRET', // pc 8
  '',
].join('\n');

function load(source: string): LoadedProgram {
  const r = assemble(source, 't');
  if (!r.ok) throw new Error(r.errors.map((e) => e.message).join('; '));
  return r.program;
}

function drive(program: LoadedProgram, first: MachineState, max = 500) {
  let machine = first;
  const events: TraceEvent[] = [];
  for (let i = 0; i < max; i++) {
    const out = advanceOnce(program, machine);
    machine = out.machine;
    events.push(out.event);
    if (out.terminal) {
      return { machine, events, stop: out.stop };
    }
  }
  throw new Error('预算内未终结');
}

function eventKinds(events: TraceEvent[]): Array<string> {
  return events.map((e) => e.kind);
}

describe('定时中断 · 题目周期 2 样例的精确时序（协议 B）', () => {
  const program = load(SPEC_SOURCE);

  it('首次 IRET 返回时普通指令恰为 6 条且仍有待处理位', () => {
    const { events } = drive(program, createInitialMachine(createEnabledInterrupt({ period: 2, handlerPc: 4 })));
    const firstReturn = events.findIndex((e) => e.kind === 'interrupt-return');
    expect(firstReturn).toBeGreaterThan(-1);

    // 重放到首次返回边界
    let m = createInitialMachine(createEnabledInterrupt({ period: 2, handlerPc: 4 }));
    for (let i = 0; i <= firstReturn; i++) m = advanceOnce(program, m).machine;
    // 6 条普通指令 = 主 2 条 + 处理例程 4 条；IRET 本身不计数
    expect(m.interrupt.tickCount).toBe(6);
    expect(m.interrupt.pending).toBe(true); // 处理期间 tick=4、6 两次到期折叠为一位
    expect(m.interrupt.mode).toBe('main');
    expect(m.interrupt.consecutive).toBe(1);
    // IRET 已恢复主寄存器与返回 PC（被打断的 STORE 提交后的 PC=2）
    expect(m.regs).toEqual([1, 0, 0, 0]);
    expect(m.pc).toBe(2);
    expect(m.mem[9]).toBe(1);
  });

  it('协议 B：第一次返回后立即补投一次，主 LOAD 在第 11 条普通指令读得 R1=2', () => {
    const { events, machine } = drive(program, createInitialMachine(createEnabledInterrupt({ period: 2, handlerPc: 4 })));
    const kinds = eventKinds(events);

    // 边界 8（首次返回）之后紧跟边界 9（再次进入），中间没有主程序指令
    const firstReturn = kinds.indexOf('interrupt-return');
    expect(kinds[firstReturn + 1]).toBe('interrupt-enter');
    expect(events[firstReturn + 1].interrupt?.entryNo).toBe(2);

    // 主程序 LOAD R1,9 发生在 tickCount=11（第 11 条普通指令）且读到 2
    const mainLoad = events.find(
      (e) => e.kind === 'instruction' && e.op === 'LOAD' && e.pc === 2,
    )!;
    expect(mainLoad).toBeTruthy();
    expect(mainLoad.interrupt).toBeUndefined();
    // 重放到该事件后核对计数与 R1
    let m = createInitialMachine(createEnabledInterrupt({ period: 2, handlerPc: 4 }));
    const idx = events.indexOf(mainLoad);
    for (let i = 0; i <= idx; i++) m = advanceOnce(program, m).machine;
    expect(m.interrupt.tickCount).toBe(11);
    expect(m.regs[1]).toBe(2);
    expect(m.mem[9]).toBe(2);

    // 最终主程序正常 HALT（中断错误不会误判为完成）
    expect(machine.halted).toBe(true);
    expect(machine.interruptError).toBeNull();
    expect(machine.regs[1]).toBe(2);
  });

  it('连续两次进入后不得第三次：必须先让主程序成功提交一条普通指令', () => {
    let m = createInitialMachine(createEnabledInterrupt({ period: 2, handlerPc: 4 }));
    const seq: Array<{ kind: string; consec: number; pc: number }> = [];
    for (let i = 0; i < 16; i++) {
      const out = advanceOnce(program, m);
      m = out.machine;
      seq.push({ kind: out.event.kind, consec: m.interrupt.consecutive, pc: m.pc });
      if (out.terminal) break;
    }
    const returnIdx = seq.map((s) => s.kind).lastIndexOf('interrupt-return');
    // 取前 16 个边界内的“第二次返回”（第 14 个边界，0 下标 13）
    const allReturns = seq.map((s, i) => (s.kind === 'interrupt-return' ? i : -1)).filter((i) => i >= 0);
    const secondReturn = allReturns[1];
    expect(secondReturn).toBe(13);
    expect(returnIdx).toBe(secondReturn);
    expect(seq[secondReturn].consec).toBe(MAX_CONSECUTIVE_ENTRIES);
    // 下一个边界必须是主程序 LOAD 指令，而不是第三次进入
    expect(seq[secondReturn + 1].kind).toBe('instruction');
    expect(seq[secondReturn + 1].pc).toBe(3); // LOAD 提交后 PC=3
    // 主程序普通指令提交后连续次数清零，之后才允许再次进入
    expect(seq[secondReturn + 1].consec).toBe(0);
    expect(seq[secondReturn + 2].kind).toBe('interrupt-enter');
  });

  it('每次进入处理例程时 R0–R3 全零，且返回 PC 是被打断指令提交后的 PC', () => {
    let m = createInitialMachine(createEnabledInterrupt({ period: 2, handlerPc: 4 }));
    const entryReturnPcs: number[] = [];
    for (;;) {
      const out = advanceOnce(program, m);
      m = out.machine;
      if (out.event.kind === 'interrupt-enter') {
        expect(m.regs).toEqual([0, 0, 0, 0]);
        entryReturnPcs.push(m.interrupt.savedMain!.pc);
      }
      if (out.terminal) break;
    }
    // 前两次打断发生在主 STORE（pc1 提交后 pc=2）；主 LOAD 之后的打断返回 PC=3
    expect(entryReturnPcs.length).toBeGreaterThanOrEqual(3);
    expect(entryReturnPcs[0]).toBe(2);
    expect(entryReturnPcs[1]).toBe(2);
  });
});

describe('定时中断 · 现场保存/恢复与到期折叠', () => {
  it('处理例程把 R0 改 100 并写内存 9：IRET 后主 R0 恢复、内存保留 100，多次到期仅一位', () => {
    const program = load(INTERRUPT_SAVE_RESTORE_PRESET.source);
    const { machine, events } = drive(program, createInitialMachine(createEnabledInterrupt({ period: 1, handlerPc: 3 })));

    // 周期 1：处理例程每条普通指令都到期，但 pending 始终只是布尔位
    const handlerStores = events.filter((e) => e.kind === 'instruction' && e.op === 'STORE' && e.pc === 4);
    expect(handlerStores.length).toBeGreaterThanOrEqual(1);

    // 首次返回后主 R0 恢复为主程序写入的 7，而共享内存 9 保留 100
    const firstReturn = events.indexOf(events.find((e) => e.kind === 'interrupt-return')!);
    let m = createInitialMachine(createEnabledInterrupt({ period: 1, handlerPc: 3 }));
    for (let i = 0; i <= firstReturn; i++) m = advanceOnce(program, m).machine;
    expect(m.regs[0]).toBe(7);
    expect(m.mem[9]).toBe(100);
    expect(m.pc).toBe(1); // 主 MOV 提交后的 PC

    // 跑到 HALT：主 R0 始终是 7，内存 9 始终保留 100（不回滚）
    expect(machine.halted).toBe(true);
    expect(machine.regs[0]).toBe(7);
    expect(machine.mem[9]).toBe(100);
  });

  it('pending 是布尔折叠位而非计数器：处理期间反复到期不产生多个待处理事件', () => {
    const program = load(INTERRUPT_SAVE_RESTORE_PRESET.source);
    let m = createInitialMachine(createEnabledInterrupt({ period: 1, handlerPc: 3 }));
    let sawPendingTrueInHandler = false;
    for (;;) {
      const out = advanceOnce(program, m);
      m = out.machine;
      if (m.interrupt.mode === 'handler' && m.interrupt.pending) sawPendingTrueInHandler = true;
      expect(typeof m.interrupt.pending).toBe('boolean');
      if (out.terminal) break;
    }
    expect(sawPendingTrueInHandler).toBe(true);
  });
});

describe('定时中断 · 三类明确中断错误暂停', () => {
  it('主程序中执行 IRET → IRET_IN_MAIN，不当作正常完成', () => {
    const st = new Studio();
    st.loadSource('MOV R0, 1\nIRET\nHALT\n', 'err');
    st.applyInterruptConfigWith(10, 2);
    st.setSpeedMs(0);
    st.setBudget(100);
    return st.run().then(() => {
      expect(st.snap.debug.status).toBe('error');
      expect(st.snap.debug.reason?.kind).toBe('interrupt');
      expect(st.snap.debug.reason?.interruptKind).toBe('IRET_IN_MAIN');
      expect(st.snap.machine.halted).toBe(false);
      expect(st.snap.machine.interruptError?.kind).toBe('IRET_IN_MAIN');
    });
  });

  it('处理例程执行 HALT → HANDLER_HALT，共享内存写入保留', () => {
    const st = new Studio();
    st.loadSource('MOV R0, 1\nHALT\nMOV R1, 5\nSTORE 9, R1\nHALT\n', 'err');
    st.applyInterruptConfigWith(1, 2);
    st.setSpeedMs(0);
    st.setBudget(100);
    return st.run().then(() => {
      expect(st.snap.debug.status).toBe('error');
      expect(st.snap.debug.reason?.interruptKind).toBe('HANDLER_HALT');
      expect(st.snap.machine.interruptError?.pc).toBe(4);
    });
  });

  it('处理例程取指越界 → HANDLER_FETCH', () => {
    const st = new Studio();
    // 入口 pc=2 的“处理例程”只有一条普通指令就走到数组末尾，没有 IRET
    st.loadSource('MOV R0, 1\nHALT\nMOV R2, 3\n', 'err');
    st.applyInterruptConfigWith(1, 2);
    st.setSpeedMs(0);
    st.setBudget(100);
    return st.run().then(() => {
      expect(st.snap.debug.status).toBe('error');
      expect(st.snap.debug.reason?.interruptKind).toBe('HANDLER_FETCH');
      expect(st.snap.machine.interrupt.savedMain).not.toBeNull(); // 主现场仍保存
    });
  });

  it('配置校验：周期必须正整数、入口必须在指令数组内', () => {
    expect(validateInterruptConfig(0, 0, 5).ok).toBe(false);
    expect(validateInterruptConfig(-2, 0, 5).ok).toBe(false);
    expect(validateInterruptConfig(1.5, 0, 5).ok).toBe(false);
    expect(validateInterruptConfig(2, 5, 5).ok).toBe(false);
    expect(validateInterruptConfig(2, -1, 5).ok).toBe(false);
    const ok = validateInterruptConfig(2, 4, 5);
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.config).toEqual({ period: 2, handlerPc: 4 });
  });
});

describe('定时中断 · 计数口径', () => {
  it('HALT、IRET 与失败取指不推进计数；主程序与处理例程的普通指令都推进', () => {
    const program = load(SPEC_SOURCE);
    const { machine, events } = drive(program, createInitialMachine(createEnabledInterrupt({ period: 2, handlerPc: 4 })));
    // 终结前最后一条是 HALT：tickCount 停在 19（HALT 不计数）
    expect(machine.interrupt.tickCount).toBe(19);
    expect(events.filter((e) => e.op === 'HALT').length).toBe(1);
    // IRET 事件数 = 处理例程返回次数，均未出现在 tick 推进中（tick 序列里没有跳跃由 IRET 引起）
    const returns = events.filter((e) => e.kind === 'interrupt-return').length;
    expect(returns).toBeGreaterThan(0);
  });

  it('中断关闭时事件只有 instruction/fetch，机器态与无中断引擎一致', () => {
    const program = load(SPEC_SOURCE);
    const { events, stop, machine } = drive(program, createInitialMachine());
    expect(events.every((e) => e.kind === 'instruction' || e.kind === 'fetch')).toBe(true);
    expect(stop).toBe('halt');
    expect(machine.interrupt.enabled).toBe(false);
    expect(machine.regs[0]).toBe(1);
    expect(machine.steps).toBe(4); // 主程序 4 条指令正常 HALT，处理例程永不执行
  });
});

describe('定时中断 · 单步与连续运行事件序列一致', () => {
  it('同一配置下逐次 stepOnce 与一次 run 的事件种类/PC/机器态完全相同', async () => {
    const stepStudio = new Studio();
    stepStudio.loadSource(SPEC_SOURCE, 'spec');
    stepStudio.applyInterruptConfigWith(2, 4);
    stepStudio.setSpeedMs(0);
    stepStudio.setBudget(1000);
    while (stepStudio.snap.debug.status !== 'halted' && stepStudio.snap.debug.status !== 'error') {
      stepStudio.stepOnce();
    }

    const runStudio = new Studio();
    runStudio.loadSource(SPEC_SOURCE, 'spec');
    runStudio.applyInterruptConfigWith(2, 4);
    runStudio.setSpeedMs(0);
    runStudio.setBudget(1000);
    await runStudio.run();

    const a = stepStudio.snap.events.map((e) => `${e.kind}:${e.op ?? ''}:${e.pc}`);
    const b = runStudio.snap.events.map((e) => `${e.kind}:${e.op ?? ''}:${e.pc}`);
    expect(b).toEqual(a);
    expect(runStudio.snap.machine).toEqual(stepStudio.snap.machine);
    // 序列中确实包含进入/返回边界，且边界可被单步停住
    expect(a.some((x) => x.startsWith('interrupt-enter'))).toBe(true);
    expect(a.some((x) => x.startsWith('interrupt-return'))).toBe(true);
  });

  it('单步可以停在进入与返回边界，且看不到半保存状态（保存现场始终完整）', () => {
    const st = new Studio();
    st.loadSource(SPEC_SOURCE, 'spec');
    st.applyInterruptConfigWith(2, 4);
    let entered = false;
    let returned = false;
    for (let i = 0; i < 60 && st.snap.debug.status !== 'halted' && st.snap.debug.status !== 'error'; i++) {
      st.stepOnce();
      const rt = st.snap.machine.interrupt;
      const last = st.snap.events[st.snap.events.length - 1];
      if (last?.kind === 'interrupt-enter') {
        // 进入边界：处理例程看到的 R0–R3 必须全零，主现场已完整保存（无半保存态）
        entered = true;
        expect(rt.mode).toBe('handler');
        expect(st.snap.machine.regs).toEqual([0, 0, 0, 0]);
        expect(rt.savedMain).not.toBeNull();
        expect(rt.savedMain!.regs).toHaveLength(4);
        expect(rt.pending).toBe(false); // 待处理位已在进入时原子消费
      }
      if (rt.mode === 'handler' && last?.kind === 'instruction') {
        // 处理态内主现场始终完整保留，不与处理例程寄存器串用
        expect(rt.savedMain).not.toBeNull();
      }
      if (last?.kind === 'interrupt-return') {
        returned = true;
        expect(rt.mode).toBe('main');
        expect(rt.savedMain).toBeNull();
      }
    }
    expect(entered).toBe(true);
    expect(returned).toBe(true);
  });
});

describe('定时中断 · 重置、改周期与存档恢复', () => {
  it('重置回到启用中断的装载初态；关闭中断后回到无中断初态', () => {
    const st = new Studio();
    st.loadSource(SPEC_SOURCE, 'spec');
    st.applyInterruptConfigWith(2, 4);
    st.stepOnce();
    st.stepOnce();
    expect(st.snap.machine.interrupt.tickCount).toBe(2);
    st.reset();
    expect(st.snap.machine.interrupt.enabled).toBe(true);
    expect(st.snap.machine.interrupt.tickCount).toBe(0);
    expect(st.snap.machine.pc).toBe(0);
    st.disableInterrupt();
    expect(st.snap.machine.interrupt.enabled).toBe(false);
    expect(st.snap.machine).toMatchObject({ pc: 0, steps: 0, halted: false });
  });

  it('改周期重新装载：计数清零且按新周期到期', () => {
    const st = new Studio();
    st.loadSource(SPEC_SOURCE, 'spec');
    st.applyInterruptConfigWith(2, 4);
    st.stepOnce();
    expect(st.snap.machine.interrupt.period).toBe(2);
    st.setInterruptDraftPeriod('3');
    st.applyInterruptConfigWith(3, 4);
    expect(st.snap.machine.interrupt.period).toBe(3);
    expect(st.snap.machine.interrupt.tickCount).toBe(0);
    st.stepOnce();
    st.stepOnce();
    expect(st.snap.machine.interrupt.pending).toBe(false); // 3 条才到期
    st.stepOnce();
    expect(st.snap.machine.interrupt.pending).toBe(true);
  });

  it('保存后恢复处理态：主现场、待处理位与连续次数完整还原，不能借存档突破投递上限', async () => {
    const st = new Studio();
    st.loadSource(SPEC_SOURCE, 'spec');
    st.applyInterruptConfigWith(2, 4);
    st.setSpeedMs(0);
    st.setBudget(1000);

    // 推进到第二次 IRET 返回之后（consec=2、pending=true）但先不执行主 LOAD：
    // 直接跑到处理态内再保存更稳妥——这里推进 14 个边界（含两次返回）后停住
    for (let i = 0; i < 14; i++) st.stepOnce();
    expect(st.snap.machine.interrupt.consecutive).toBe(2);
    expect(st.snap.machine.interrupt.pending).toBe(true);
    expect(st.snap.machine.interrupt.mode).toBe('main');
    const rec = await st.saveCurrent('积压现场');
    expect(rec).not.toBeNull();
    expect(rec!.interruptPeriod).toBe(2);
    expect(rec!.interruptHandlerPc).toBe(4);

    const st2 = new Studio();
    const restored = await st2.restoreSession(rec!.id);
    expect(restored).not.toBeNull();
    expect(st2.snap.machine.interrupt.consecutive).toBe(2);
    expect(st2.snap.machine.interrupt.pending).toBe(true);

    // 恢复后下一拍仍受上限约束：先执行主 LOAD，不会第三次连续进入
    st2.stepOnce();
    expect(st2.snap.machine.pc).toBe(3);
    expect(st2.snap.machine.interrupt.consecutive).toBe(0);
    const lastEvent = st2.snap.events[0];
    expect(lastEvent.kind).toBe('instruction');
    expect(lastEvent.op).toBe('LOAD');

    // 继续单步：此后才再次进入处理例程
    st2.stepOnce();
    expect(st2.snap.machine.interrupt.mode).toBe('handler');
    expect(st2.snap.machine.interrupt.consecutive).toBe(1);
  });

  it('处理例程内断点命中、恢复后续跑与连续运行结果一致', async () => {
    const st = new Studio();
    st.loadSource(SPEC_SOURCE, 'spec');
    st.applyInterruptConfigWith(2, 4);
    st.setSpeedMs(0);
    st.setBudget(1000);
    // 处理例程 STORE 9,R2 在源码第 11 行（含注释/空行：按实际行号取）
    const storeLine = st.snap.program!.instructions.find((i) => i.index === 7)!.line;
    st.toggleBreakpoint(storeLine);
    await st.run();
    expect(st.snap.debug.reason?.kind).toBe('breakpoint');
    expect(st.snap.machine.interrupt.mode).toBe('handler');
    expect(st.snap.machine.pc).toBe(7);
    st.toggleBreakpoint(storeLine);
    await st.run();
    expect(st.snap.debug.status).toBe('halted');
    expect(st.snap.machine.mem[9]).toBeGreaterThan(0);
  });
});
