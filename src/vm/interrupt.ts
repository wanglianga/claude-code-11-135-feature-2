/**
 * 定时中断状态机（与模块链接/汇编装载独立：只依赖已装载的只读指令数组）。
 *
 * 题目语义的唯一权威实现，单步与连续运行都调用同一个 advanceOnce，
 * 因此同一配置下连续运行、单步、保存恢复后的事件序列严格一致。
 *
 * 计数与投递规则：
 *  1. 每成功提交一条“普通指令”（MOV/ADD/LOAD/STORE/JNZ）都推进 tickCount，
 *     主程序与处理例程内的普通指令都算；只有 HALT、IRET 与取指失败不计。
 *     因此处理例程长于周期时，处理期间计数仍推进、到期会积压在同一个待处理位上。
 *  2. 每满足 tickCount % period === 0 就把 pending 置 true；处理例程长于周期时
 *     期间的多次到期全部折叠为这一个布尔位，每次进入处理例程时原子消费（清零）。
 *  3. 主程序成功提交普通指令后（下一拍的主态边界），若 pending 且未停止且连续进入
 *     次数 < 2，则进入处理例程；处理态下即使到期也只置 pending，不嵌套、不立即重入。
 *  4. 处理期间不嵌套：处理态下周期再次到期只置 pending。
 *  5. 进入处理例程时原子保存主 PC（被打断指令正常提交后的 PC）与 R0–R3，
 *     处理例程看到的 R0–R3 全为零；IRET 原子恢复主寄存器与返回 PC，
 *     共享数据内存不回滚。
 *
 * 积压投递协议（实现者二选一，本实现固定协议 B，面板明示）：
 *  - 协议 A：每次 IRET 后都先让主程序提交一条普通指令再处理积压；
 *  - 协议 B（本实现）：连续次数为 1 的 IRET 恢复主态后，若仍 pending 则下一拍立即
 *    再进入一次（积压在返回后等待更短）；第二次返回后 consecutive=2，必须先让主程序
 *    成功提交一条普通指令（该提交同时把 consecutive 清零）才能再次进入。
 *    主态下“pending 且 consecutive<2 即进入”这一条规则同时表达了首次投递与协议 B
 *    的立即补投，不需要额外的排队标记。
 */
import { applyDecoded, decodeInstruction } from './engine';
import {
  ChangeSet,
  InterruptError,
  InterruptErrorKind,
  InterruptEventInfo,
  InterruptRuntime,
  LoadedProgram,
  MachineState,
  OpCode,
  TraceEvent,
} from './types';

/** 本调试台固定实现的积压投递协议名称（面板与存档均展示）。 */
export const BACKLOG_PROTOCOL = 'B' as const;
/** 连续进入处理例程的硬性上限：达到后必须等主程序成功提交一条普通指令。 */
export const MAX_CONSECUTIVE_ENTRIES = 2;

/** 参与定时计数的“普通指令”：HALT/IRET 不计，取指失败自然也不计。 */
const ORDINARY_OPS: ReadonlySet<OpCode> = new Set<OpCode>(['MOV', 'ADD', 'LOAD', 'STORE', 'JNZ']);

export interface InterruptConfig {
  /** 正整数周期 */
  period: number;
  /** 合法处理例程入口下标（0..length-1） */
  handlerPc: number;
}

/** 启用定时中断：从主态初态开始，period/handlerPc 已由调用方校验为合法。 */
export function createEnabledInterrupt(config: InterruptConfig): InterruptRuntime {
  return {
    enabled: true,
    period: config.period,
    handlerPc: config.handlerPc,
    tickCount: 0,
    pending: false,
    mode: 'main',
    savedMain: null,
    consecutive: 0,
  };
}

/** 配置校验：周期必须是正整数，入口必须落在指令数组内。 */
export function validateInterruptConfig(
  periodInput: number,
  handlerPcInput: number,
  instructionCount: number,
): { ok: true; config: InterruptConfig } | { ok: false; message: string } {
  if (!Number.isInteger(periodInput) || periodInput <= 0) {
    return { ok: false, message: '定时周期必须是正整数（每多少条主程序普通指令到期一次）。' };
  }
  if (!Number.isInteger(handlerPcInput) || handlerPcInput < 0 || handlerPcInput >= instructionCount) {
    return {
      ok: false,
      message: `处理例程入口必须是 0..${instructionCount - 1} 之间的合法指令下标（当前指令数组长度 ${instructionCount}）。`,
    };
  }
  return { ok: true, config: { period: periodInput, handlerPc: handlerPcInput } };
}

export type AdvanceOutcome =
  | { terminal: false; machine: MachineState; event: TraceEvent }
  | { terminal: true; machine: MachineState; event: TraceEvent; stop: 'halt' | 'fetch' | 'interrupt' };

/** 深拷贝中断运行时（savedMain 一并复制），保证每次转移都返回全新快照。 */
function cloneInterrupt(rt: InterruptRuntime): InterruptRuntime {
  return {
    ...rt,
    savedMain: rt.savedMain ? { ...rt.savedMain, regs: rt.savedMain.regs.slice() } : null,
  };
}

function regChanges(from: number[], to: number[]): ChangeSet['regs'] {
  const out: ChangeSet['regs'] = [];
  for (let i = 0; i < 4; i++) {
    if (from[i] !== to[i]) out.push({ index: i as 0 | 1 | 2 | 3, from: from[i], to: to[i] });
  }
  return out;
}

function makeEnterEvent(machine: MachineState, entryNo: number, pcFrom: number): TraceEvent {
  const rt = machine.interrupt;
  const info: InterruptEventInfo = {
    type: 'enter',
    returnPc: rt.savedMain?.pc,
    entryNo,
    tickCount: rt.tickCount,
  };
  return {
    seq: machine.steps,
    kind: 'interrupt-enter',
    line: 0,
    pc: rt.handlerPc,
    op: null,
    text: `进入定时中断处理例程（PC=${rt.handlerPc}）`,
    explanation:
      `主程序第 ${rt.tickCount} 条普通指令提交后定时到期（周期 ${rt.period}），原子保存主程序现场：返回 PC=${rt.savedMain?.pc}、` +
      `R0–R3=[${rt.savedMain?.regs.join(', ')}]；待处理位已消费清零，R0–R3 以全零进入处理例程（连续第 ${entryNo} 次进入，处理期间不嵌套）。`,
    changes: {
      regs: regChanges(rt.savedMain?.regs ?? machine.regs, machine.regs),
      mem: [],
      pcFrom,
      pcTo: rt.handlerPc,
    },
    interrupt: info,
  };
}

function makeReturnEvent(machine: MachineState, iretPc: number, line: number, restoredFrom: number[]): TraceEvent {
  const rt = machine.interrupt;
  const info: InterruptEventInfo = {
    type: 'return',
    returnPc: machine.pc,
    entryNo: rt.consecutive,
    tickCount: rt.tickCount,
  };
  return {
    seq: machine.steps,
    kind: 'interrupt-return',
    line,
    pc: machine.pc,
    op: 'IRET',
    text: 'IRET 原子返回主程序',
    explanation:
      `IRET 完整恢复主程序现场：R0–R3=[${machine.regs.join(', ')}]、返回 PC=${machine.pc}；共享数据内存不回滚。` +
      (rt.pending
        ? rt.consecutive < MAX_CONSECUTIVE_ENTRIES
          ? `仍有待处理中断且当前为连续第 ${rt.consecutive} 次返回，按协议 B 下一拍立即补投一次处理例程。`
          : `仍有待处理中断但已连续进入 ${MAX_CONSECUTIVE_ENTRIES} 次，必须先让主程序成功提交一条普通指令（连续次数随之清零）才能再次进入。`
        : '没有待处理中断，主程序继续顺序执行。'),
    changes: { regs: regChanges(restoredFrom, machine.regs), mem: [], pcFrom: iretPc, pcTo: machine.pc },
    interrupt: info,
  };
}

function makeInterruptErrorEvent(machine: MachineState, err: InterruptError, text: string, explanation: string): TraceEvent {
  const info: InterruptEventInfo = { type: 'error', errorKind: err.kind, tickCount: machine.interrupt.tickCount };
  return {
    seq: machine.steps,
    kind: 'interrupt-error',
    line: err.line ?? 0,
    pc: err.pc,
    op: null,
    text,
    explanation,
    changes: { regs: [], mem: [], pcFrom: err.pc, pcTo: err.pc },
    interrupt: info,
  };
}

function makeFetchEvent(machine: MachineState, length: number): TraceEvent {
  const pc = machine.pc;
  return {
    seq: machine.steps,
    kind: 'fetch',
    line: 0,
    pc,
    op: null,
    text: `取指失败：PC=${pc}`,
    explanation: `下一次取指的 PC=${pc} 已经超出只读指令数组（长度 ${length}，合法下标 0..${length - 1}）。本次取指没有执行任何指令，寄存器、内存、PC 均保持不变。`,
    changes: { regs: [], mem: [], pcFrom: pc, pcTo: pc },
  };
}

/** 进入明确中断错误暂停：机器态停在出错边界，写入 interruptError，不回滚已提交的共享内存。 */
function failWithInterruptError(machine: MachineState, err: InterruptError, text: string, explanation: string): AdvanceOutcome {
  const next: MachineState = { ...machine, interrupt: cloneInterrupt(machine.interrupt), interruptError: err };
  return { terminal: true, stop: 'interrupt', machine: next, event: makeInterruptErrorEvent(next, err, text, explanation) };
}

/**
 * 推进一步（一个“原子边界”）：可能是一条普通指令提交、一次进入处理例程、
 * 一次 IRET 返回、一次取指失败或一次明确中断错误。
 * 纯函数：不修改入参，返回全新 MachineState。
 */
export function advanceOnce(program: LoadedProgram, input: MachineState): AdvanceOutcome {
  const length = program.instructions.length;
  const rt = input.interrupt;

  // 中断关闭：保持与无中断引擎完全一致的普通取指/执行语义。
  if (!rt.enabled) {
    return advancePlain(program, input);
  }

  // ---- 取指边界优先：主程序越界仍是取指错误，处理例程越界是明确中断错误 ----
  // （失败取指不是“成功提交普通指令”，不能用中断投递掩盖主程序自身的越界）
  if (input.pc < 0 || input.pc >= length) {
    if (rt.mode === 'handler') {
      const err: InterruptError = { kind: 'HANDLER_FETCH', pc: input.pc, length };
      return failWithInterruptError(
        input,
        err,
        '处理例程取指越界（中断错误）',
        `处理例程下一次取指 PC=${input.pc} 越出指令数组（长度 ${length}）。处理例程必须以 IRET 正常返回；此处进入明确中断错误暂停，不当作正常主程序完成，已写入的共享内存保留。`,
      );
    }
    const next: MachineState = { ...input, interrupt: cloneInterrupt(rt), fetchError: { pc: input.pc, length } };
    return { terminal: true, stop: 'fetch', machine: next, event: makeFetchEvent(next, length) };
  }

  // ---- 投递边界：主态、未停止、有待处理位且未达连续上限，即原子进入处理例程 ----
  if (rt.mode === 'main' && !input.halted && !input.interruptError && rt.pending && rt.consecutive < MAX_CONSECUTIVE_ENTRIES) {
    return enterHandler(input);
  }

  const ins = program.instructions[input.pc];
  const op = decodeInstruction(ins, program);

  // ---- 主程序执行 IRET：明确中断错误 ----
  if (op.kind === 'IRET' && rt.mode === 'main') {
    const err: InterruptError = { kind: 'IRET_IN_MAIN', pc: input.pc, length, line: ins.line };
    return failWithInterruptError(
      input,
      err,
      '主程序中执行 IRET（中断错误）',
      `第 ${ins.line} 行的 IRET 出现在主程序中：没有可恢复的已保存主现场。IRET 只允许出现在定时中断处理例程末尾；机器进入明确中断错误暂停，不当作正常主程序完成。`,
    );
  }

  // ---- 处理例程执行 HALT：明确中断错误 ----
  if (op.kind === 'HALT' && rt.mode === 'handler') {
    const err: InterruptError = { kind: 'HANDLER_HALT', pc: input.pc, length, line: ins.line };
    return failWithInterruptError(
      input,
      err,
      '处理例程执行 HALT（中断错误）',
      `处理例程第 ${ins.line} 行执行了 HALT：处理例程必须以 IRET 返回主程序，不能自行停机。机器进入明确中断错误暂停，不当作正常主程序完成，已写入的共享内存保留。`,
    );
  }

  // ---- IRET：原子恢复主现场 ----
  if (op.kind === 'IRET' && rt.mode === 'handler') {
    return returnFromHandler(input, ins.line);
  }

  // ---- 普通指令原子提交（主程序与处理例程共用同一核心） ----
  const { machine: applied, changes } = applyDecoded(input, op);
  const nextRt = cloneInterrupt(rt);
  let machine: MachineState = { ...applied, interrupt: nextRt, interruptError: null };

  if (ORDINARY_OPS.has(op.kind)) {
    // 普通指令在主程序与处理例程中都推进定时计数（处理期间计数仍推进、不嵌套）；
    // 到期折叠为一个布尔位，处理态下置位后等 IRET 再投递。
    nextRt.tickCount += 1;
    if (nextRt.tickCount % nextRt.period === 0) {
      nextRt.pending = true;
    }
    if (rt.mode === 'main') {
      // 连续进入计数只在“主程序成功提交普通指令”后清零，这是解除投递上限的唯一途径
      nextRt.consecutive = 0;
    }
  }

  const event: TraceEvent = {
    seq: machine.steps,
    kind: 'instruction',
    line: op.line,
    pc: op.pc,
    op: op.kind,
    text: op.text,
    explanation: op.explain,
    changes,
  };

  if (machine.halted) {
    return { terminal: true, stop: 'halt', machine, event };
  }
  return { terminal: false, machine, event };
}

/** 中断关闭时的普通推进：与 engine.stepDecode 的转移/事件保持同构。 */
function advancePlain(program: LoadedProgram, input: MachineState): AdvanceOutcome {
  const length = program.instructions.length;
  if (input.pc < 0 || input.pc >= length) {
    const next: MachineState = { ...input, interrupt: cloneInterrupt(input.interrupt), fetchError: { pc: input.pc, length } };
    return { terminal: true, stop: 'fetch', machine: next, event: makeFetchEvent(next, length) };
  }
  const op = decodeInstruction(program.instructions[input.pc], program);
  const { machine: applied, changes } = applyDecoded(input, op);
  const machine: MachineState = { ...applied, interrupt: cloneInterrupt(input.interrupt), interruptError: null };
  const event: TraceEvent = {
    seq: machine.steps,
    kind: 'instruction',
    line: op.line,
    pc: op.pc,
    op: op.kind,
    text: op.text,
    explanation: op.explain,
    changes,
  };
  return machine.halted
    ? { terminal: true, stop: 'halt', machine, event }
    : { terminal: false, machine, event };
}

/** 原子进入处理例程：保存主现场 → 清零待处理位 → R0–R3 置零 → PC 指向入口。 */
function enterHandler(input: MachineState): AdvanceOutcome {
  const rt = cloneInterrupt(input.interrupt);
  const mainRegs = input.regs.slice();
  const mainPc = input.pc; // 被打断主程序指令“正常提交后”的 PC
  const entryNo = rt.consecutive + 1;

  rt.savedMain = { pc: mainPc, regs: mainRegs, atTick: rt.tickCount, entryNo };
  rt.pending = false; // 原子消费待处理位（多个到期已折叠为这一位）
  rt.mode = 'handler';
  rt.consecutive = entryNo;

  const regs = [0, 0, 0, 0];
  const machine: MachineState = {
    ...input,
    regs,
    pc: rt.handlerPc,
    steps: input.steps + 1, // 进入边界占用一个原子序号，单步可停在这个边界
    halted: false,
    fetchError: null,
    interruptError: null,
    interrupt: rt,
  };
  return { terminal: false, machine, event: makeEnterEvent(machine, entryNo, mainPc) };
}

/** IRET 原子返回：恢复主寄存器与返回 PC，共享内存原样保留。 */
function returnFromHandler(input: MachineState, line: number): AdvanceOutcome {
  const rt = cloneInterrupt(input.interrupt);
  const saved = rt.savedMain;
  if (!saved) {
    // 理论不可达：handler 模式必有 savedMain；兜底按中断错误处理
    const err: InterruptError = { kind: 'IRET_IN_MAIN', pc: input.pc, length: input.pc + 1, line };
    return failWithInterruptError(input, err, 'IRET 缺少已保存主现场（中断错误）', '内部状态不一致：处理态没有可恢复的主现场。');
  }
  const iretPc = input.pc;
  const handlerRegs = input.regs.slice();
  const regs = saved.regs.slice();
  const returnPc = saved.pc;

  rt.mode = 'main';
  rt.savedMain = null;
  // pending/consecutive 原样保留：
  //  - 仍 pending 且 consecutive=1 → 下一拍按协议 B 立即补投；
  //  - 仍 pending 且 consecutive=2 → 下一拍主态边界判定不放行，等主程序提交普通指令。

  const machine: MachineState = {
    ...input,
    regs,
    pc: returnPc,
    steps: input.steps + 1, // 返回边界占用一个原子序号，单步可停在这个边界
    halted: false,
    fetchError: null,
    interruptError: null,
    interrupt: rt,
  };
  return { terminal: false, machine, event: makeReturnEvent(machine, iretPc, line, handlerRegs) };
}

/** 中断错误的中文标题（面板/暂停横幅共用）。 */
export function interruptErrorTitle(kind: InterruptErrorKind): string {
  switch (kind) {
    case 'IRET_IN_MAIN':
      return '主程序执行 IRET · 中断错误';
    case 'HANDLER_HALT':
      return '处理例程执行 HALT · 中断错误';
    case 'HANDLER_FETCH':
      return '处理例程取指越界 · 中断错误';
  }
}

/** 中断错误的详细说明（暂停横幅共用）。 */
export function interruptErrorDetail(kind: InterruptErrorKind): string {
  switch (kind) {
    case 'IRET_IN_MAIN':
      return 'IRET 只能用于从定时中断处理例程返回；主程序没有可恢复的已保存现场。该状态不是正常 HALT 完成，请修改程序后重新装载。';
    case 'HANDLER_HALT':
      return '处理例程必须以 IRET 返回主程序，不能执行 HALT 自行停机。已提交的共享内存写入保留，但主程序不会再被调度。';
    case 'HANDLER_FETCH':
      return '处理例程的 PC 越出了指令数组（通常是缺少 IRET 或跳转目标非法）。主程序现场仍保存在中断上下文中，但已进入错误暂停。';
  }
}
