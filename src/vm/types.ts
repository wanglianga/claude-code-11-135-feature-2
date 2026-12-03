/**
 * 虚构 16 位教学汇编虚拟机的核心类型。
 * 该虚拟机只存在于浏览器/测试进程中，绝不执行本机机器码。
 */

export const REG_COUNT = 4;
export const MEM_SIZE = 256;
export const WORD_MASK = 0xffff;
export const WORD_MAX = 65535;

/** 寄存器下标：R0..R3 */
export type RegIndex = 0 | 1 | 2 | 3;

/** 题目规定的全部指令助记符（IRET 为定时中断返回指令，仅允许出现在处理例程内） */
export type OpCode = 'MOV' | 'ADD' | 'LOAD' | 'STORE' | 'JNZ' | 'HALT' | 'IRET';

/** 汇编后、尚未解码为内部操作的一条源码指令 */
export interface SourceInstruction {
  /** 指令数组下标（PC 指向它） */
  index: number;
  /** 1-based 源码行号（错误定位、断点、PC 高亮都用它） */
  line: number;
  /** 该行去掉标签/注释后的指令原文 */
  raw: string;
  op: OpCode;
  /** 已通过类型/范围校验的操作数 */
  operands: {
    regs: RegIndex[];
    /** MOV 立即数（0..65535） */
    imm?: number;
    /** LOAD/STORE 字面地址（0..255） */
    addr?: number;
    /** JNZ 目标标签（已规范化为大写） */
    label?: string;
  };
  /** 规范化展示文本，例如 "MOV R0, 65535" */
  text: string;
}

export interface LabelDef {
  /** 规范化标签名（大写） */
  name: string;
  /** 标签声明所在源码行（1-based） */
  line: number;
  /** 标签指向的下一条指令下标 */
  pc: number;
}

/** 装载成功后的只读程序：独立指令数组 + 标签表 + 程序身份 */
export interface LoadedProgram {
  /** 程序身份 id：内容哈希派生，用于存档身份校验 */
  id: string;
  /** 装载源码的 FNV-1a 哈希 */
  sourceHash: string;
  /** 精确的装载源码（编辑稿与它分离） */
  source: string;
  name: string;
  instructions: SourceInstruction[];
  labels: Record<string, LabelDef>;
  /** 源码总行数（含空行/注释） */
  lineCount: number;
}

export type ErrorCode =
  | 'UNKNOWN_OPCODE'
  | 'BAD_OPERAND_COUNT'
  | 'BAD_REGISTER'
  | 'BAD_IMMEDIATE'
  | 'BAD_ADDRESS'
  | 'BAD_OPERAND_TYPE'
  | 'DUPLICATE_LABEL'
  | 'UNDEFINED_LABEL'
  | 'LABEL_OUT_OF_RANGE'
  | 'SYNTAX';

/** 装载前定位到源码行的错误 */
export interface SourceError {
  /** 1-based 行号 */
  line: number;
  /** 可选列号（1-based，尽量指向出错词元） */
  column?: number;
  message: string;
  code: ErrorCode;
}

export type AssembleResult =
  | { ok: true; program: LoadedProgram }
  | { ok: false; errors: SourceError[] };

/**
 * 定时中断的完整运行时（纯数据，随 MachineState 一起序列化到 IndexedDB）。
 *
 * 语义要点（详见 interrupt.ts）：
 *  - 只有“主程序成功提交的普通指令”推进 tickCount；HALT/IRET/失败取指不推进；
 *    处理例程执行期间计数照常推进，但处理例程内的普通指令不推进计数。
 *  - 每满足一次 tickCount % period === 0 就置 pending=true；多次到期折叠为这一个布尔位，
 *    每次进入处理例程时原子地消费（清零）该位。
 *  - mode='handler' 时 regs/pc 是处理例程现场，主程序现场保存在 savedMain；
 *    savedMain 为 null 一定是主态，主态下 regs/pc 即主程序现场，杜绝两套现场串用。
 *  - consecutive 是未被主程序普通指令打断的连续进入次数，上限 2。
 *    协议 B 的“IRET 后立即补投”无需独立标记：主态下只要 pending 且 consecutive<2 就进入；
 *    第 1 次返回后 consecutive=1，下一拍立即补投；第 2 次返回后 consecutive=2，
 *    必须等主程序成功提交一条普通指令把 consecutive 清零后才能再次进入。
 */
export interface InterruptRuntime {
  /** 是否启用定时中断（关闭时本对象的其他字段都不参与执行） */
  enabled: boolean;
  /** 正整数周期：每成功提交 period 条主程序普通指令到期一次 */
  period: number;
  /** 用户指定的处理例程入口指令下标（装载时校验在指令数组内） */
  handlerPc: number;
  /** 普通指令成功提交计数（主程序与处理例程内的普通指令都推进；HALT/IRET/失败指令不计） */
  tickCount: number;
  /** 待处理中断标志：多个到期折叠为一个布尔位 */
  pending: boolean;
  /** 当前执行模式：主程序 / 处理例程 */
  mode: 'main' | 'handler';
  /** 处理态下保存的主程序现场；主态恒为 null */
  savedMain: SavedMainContext | null;
  /** 未被主程序普通指令打断的连续进入处理次数（0..2） */
  consecutive: number;
}

/** 进入处理例程时原子保存的主程序现场（IRET 原样恢复，共享数据内存不在此列、不回滚） */
export interface SavedMainContext {
  /** 被打断主程序指令“正常提交后”的 PC */
  pc: number;
  /** 被打断时主程序的 R0..R3（进入处理时处理例程看到的 R0..R3 全为零） */
  regs: number[];
  /** 触发本次进入时主程序已成功提交的普通指令累计数（溯源用） */
  atTick: number;
  /** 这是连续第几次进入（1 或 2） */
  entryNo: number;
}

/** 明确的中断错误：进入即进入错误暂停，不当作正常主程序完成 */
export type InterruptErrorKind =
  | 'IRET_IN_MAIN' // 主程序中执行了 IRET
  | 'HANDLER_HALT' // 处理例程内执行了 HALT
  | 'HANDLER_FETCH'; // 处理例程取指越界（含入口/跳转越界）

export interface InterruptError {
  kind: InterruptErrorKind;
  /** 出错时的 PC（指令下标） */
  pc: number;
  /** 指令数组长度（取指越界时展示） */
  length: number;
  /** 触发错误的源码行（IRET/HALT 时有效） */
  line?: number;
}

/**
 * 完整机器态（纯数据，可结构化克隆 / JSON 序列化到 IndexedDB）。
 * 装载后 regs/mem 全零、pc=0、steps=0、未 halted、无取指错误。
 */
export interface MachineState {
  /** R0..R3，无符号 16 位；处理态下是处理例程寄存器（主寄存器在 interrupt.savedMain） */
  regs: number[];
  /** 0..255 地址的 16 位数据内存；主程序与处理例程共享，IRET 不回滚 */
  mem: number[];
  /** 指向指令下标的 PC；合法执行区间为 [0, instructions.length-1]；处理态下指向处理例程 */
  pc: number;
  /** 已原子执行的指令条数（不含取指失败的那次尝试；含处理例程指令与进入/返回边界事件） */
  steps: number;
  /** 是否已执行 HALT（HALT 后 PC 保持在 HALT 指令） */
  halted: boolean;
  /** 最近一次取指越界信息；非 null 时机器态字段本身未被该次取指改变 */
  fetchError: { pc: number; length: number } | null;
  /** 定时中断运行时；未启用时 enabled=false，其余字段为安全初值 */
  interrupt: InterruptRuntime;
  /** 中断错误暂停信息；非 null 时调试台进入 error 暂停，区别于普通取指错误 */
  interruptError: InterruptError | null;
}

export type DebugStatusKind = 'ready' | 'running' | 'paused' | 'halted' | 'error';

export type PauseReasonKind =
  | 'ready'
  | 'step'
  | 'breakpoint'
  | 'budget'
  | 'fetch'
  | 'halt'
  | 'user'
  | 'restored'
  | 'interrupt';

export interface PauseReason {
  kind: PauseReasonKind;
  /** 相关源码行 */
  line?: number;
  /** 相关指令下标 */
  pc?: number;
  /** 本次连续运行的指令预算 */
  budget?: number;
  /** 取指越界时指令数组长度 */
  length?: number;
  /** kind='interrupt' 时的明确中断错误类别 */
  interruptKind?: InterruptErrorKind;
}

export interface DebugState {
  status: DebugStatusKind;
  reason: PauseReason | null;
}

export type EngineMode = 'decode' | 'blocks';

/** 一条指令执行造成的状态差异（用于寄存器/内存差异展示） */
export interface ChangeSet {
  regs: Array<{ index: RegIndex; from: number; to: number }>;
  mem: Array<{ addr: number; from: number; to: number }>;
  pcFrom: number;
  pcTo: number;
}

/** 执行日志 / 逐条解码解释事件 */
export interface TraceEvent {
  /** 执行后的累计指令序号（= machine.steps；进入/返回边界事件也占用一个序号） */
  seq: number;
  /**
   * instruction=普通指令提交；fetch=取指越界（未提交）；
   * interrupt-enter=进入处理例程边界；interrupt-return=IRET 返回边界；
   * interrupt-error=明确中断错误（主程序 IRET / 处理例程 HALT / 处理例程取指越界）。
   */
  kind: 'instruction' | 'fetch' | 'interrupt-enter' | 'interrupt-return' | 'interrupt-error';
  line: number;
  pc: number;
  op: OpCode | null;
  text: string;
  /** 面向初学者的逐条解码解释 */
  explanation: string;
  changes: ChangeSet;
  /** 中断边界/错误事件的结构化信息（普通指令事件为 null） */
  interrupt?: InterruptEventInfo;
}

/** 中断类追踪事件的结构化信息（供日志图标与面板高亮使用） */
export interface InterruptEventInfo {
  type: 'enter' | 'return' | 'error';
  /** 进入/返回时的主程序返回 PC（savedMain.pc） */
  returnPc?: number;
  /** 本次是连续第几次进入（1 或 2） */
  entryNo?: number;
  /** 进入/返回瞬间的主程序普通指令计数 */
  tickCount?: number;
  /** 错误类别（type='error'） */
  errorKind?: InterruptErrorKind;
}

/** 解码后的内部执行操作（解码路径每步现造；块编译路径只造一次并复用） */
export type DecodedOp =
  | {
      kind: 'MOV';
      line: number;
      pc: number;
      rd: RegIndex;
      imm: number;
      text: string;
      explain: string;
    }
  | {
      kind: 'ADD';
      line: number;
      pc: number;
      rd: RegIndex;
      rs: RegIndex;
      text: string;
      explain: string;
    }
  | {
      kind: 'LOAD';
      line: number;
      pc: number;
      rd: RegIndex;
      addr: number;
      text: string;
      explain: string;
    }
  | {
      kind: 'STORE';
      line: number;
      pc: number;
      addr: number;
      rs: RegIndex;
      text: string;
      explain: string;
    }
  | {
      kind: 'JNZ';
      line: number;
      pc: number;
      rs: RegIndex;
      label: string;
      targetPc: number;
      text: string;
      explain: string;
    }
  | {
      kind: 'HALT';
      line: number;
      pc: number;
      text: string;
      explain: string;
    }
  | {
      kind: 'IRET';
      line: number;
      pc: number;
      text: string;
      explain: string;
    };

export interface StepResult {
  /** fetch = 取指越界，未执行任何指令、未改变机器态 */
  kind: 'fetch' | 'instruction';
  machine: MachineState;
  event: TraceEvent;
}
