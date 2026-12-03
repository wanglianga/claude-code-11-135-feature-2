/**
 * Studio：与 React 无关的调试台控制器（可在 Node 测试中直接驱动）。
 *
 * 关键并发/语义保证：
 *  1. 编辑稿与已装载程序分离：loadSource 成功才替换 program/machine；
 *     装载失败只更新错误列表，当前执行不受影响。
 *  2. 代次令牌 generation + runToken：每次装载/重置都令旧异步运行循环失效，
 *     旧循环在每个指令边界检查令牌后退出，绝不可能推进新装载的程序
 *     （“旧运行回调不得推进新装载程序”）。
 *  3. 断点在“执行目标指令之前”暂停；从断点暂停点“继续”时，设置一次性
 *     bypassPc 绕过本次刚停的断点，该指令执行后立即清除，下一轮再次到达
 *     同一 PC（循环回边）时正常命中——不会永远停原处，也不会漏掉循环再到达。
 *  4. 连续运行带指令数预算；耗尽只进入 budget 暂停，不等于 HALT 或死循环证明。
 *  5. 两条执行路径共用 engine.applyDecoded 原子核心，逐条指令提交状态。
 */
import { compileBlocks, CompiledProgram } from './blocks';
import { runBenchmark, BenchResult } from './benchmark';
import { assemble } from './assembler';
import {
  createDisabledInterrupt,
  createInitialMachine,
  stepCompiled,
  stepDecode,
} from './engine';
import {
  advanceOnce,
  createEnabledInterrupt,
  validateInterruptConfig,
  type InterruptConfig,
} from './interrupt';
import { DEFAULT_PRESET } from './presets';
import {
  createSessionRecord,
  deleteSession,
  getAllSessions,
  getSession,
  putSession,
  sanitizeMachine,
  SavedSessionMeta,
  SavedSessionRecord,
} from './storage';
import {
  DebugState,
  EngineMode,
  LoadedProgram,
  MachineState,
  SourceError,
  TraceEvent,
} from './types';
import { clampInt, sleep, yieldToUi } from './util';

const EVENT_CAP = 400;
export const DEFAULT_BUDGET = 20000;
export const DEFAULT_SPEED_MS = 20;

export interface Notice {
  kind: 'info' | 'success' | 'error';
  text: string;
  nonce: number;
}

export interface StudioSnapshot {
  version: number;
  program: LoadedProgram | null;
  programName: string;
  loadErrors: SourceError[];
  machine: MachineState;
  debug: DebugState;
  breakpointLines: number[];
  mode: EngineMode;
  speedMs: number;
  budget: number;
  events: TraceEvent[];
  selectedAddr: number | null;
  bench: BenchResult | null;
  benchRunning: boolean;
  saves: SavedSessionMeta[];
  savesLoaded: boolean;
  notice: Notice | null;
  /** 定时中断配置草稿（面板输入，未“启用/应用”前不影响执行） */
  interruptDraftPeriod: string;
  interruptDraftHandler: string;
  /** 最近一次应用中断配置的校验错误（空字符串表示无错误） */
  interruptConfigError: string;
}

function initialSnapshot(): StudioSnapshot {
  return {
    version: 0,
    program: null,
    programName: DEFAULT_PRESET.name,
    loadErrors: [],
    machine: createInitialMachine(),
    debug: { status: 'ready', reason: null },
    breakpointLines: [],
    mode: 'decode',
    speedMs: DEFAULT_SPEED_MS,
    budget: DEFAULT_BUDGET,
    events: [],
    selectedAddr: null,
    bench: null,
    benchRunning: false,
    saves: [],
    savesLoaded: false,
    notice: null,
    interruptDraftPeriod: '2',
    interruptDraftHandler: '0',
    interruptConfigError: '',
  };
}

export type Unsubscribe = () => void;

export class Studio {
  snap: StudioSnapshot = initialSnapshot();

  private listeners = new Set<() => void>();
  private bpLines = new Set<number>();
  private compiled: CompiledProgram | null = null;

  /** 装载代次：每次成功/失败的装载尝试与重置都会 +1，旧循环据此退出。 */
  private generation = 0;
  /** 运行令牌：每次启动运行 +1；装载/重置也 +1 以取消在途循环。 */
  private runToken = 0;
  private cancelRequested = false;
  /** 从断点继续时一次性绕过的 PC。 */
  private bypassPc: number | null = null;
  private noticeNonce = 0;
  /** 当前生效的定时中断配置；null 表示中断关闭。 */
  private activeInterrupt: InterruptConfig | null = null;

  constructor() {
    // 启动即装载题目回绕用例，打开页面即可单步/运行
    this.loadSource(DEFAULT_PRESET.source, DEFAULT_PRESET.name);
  }

  subscribe(listener: () => void): Unsubscribe {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    this.snap = { ...this.snap, version: this.snap.version + 1 };
    this.listeners.forEach((l) => l());
  }

  private notify(kind: Notice['kind'], text: string): void {
    this.noticeNonce += 1;
    this.snap = { ...this.snap, notice: { kind, text, nonce: this.noticeNonce } };
    this.emit();
  }

  clearNotice(): void {
    if (this.snap.notice) {
      this.snap = { ...this.snap, notice: null };
      this.emit();
    }
  }

  // ---- 装载 / 重置 -------------------------------------------------------

  /**
   * 装载编辑稿。成功才替换只读程序并把机器态重置为装载初态（全零、PC=0），
   * 同时递增代次/令牌终止任何在途运行；失败仅记录行号错误，
   * 当前已装载程序、机器态乃至正在运行的循环都原样保留
   * （“编辑未装载不改变当前执行”）。
   */
  loadSource(source: string, name?: string): { ok: boolean; errors?: SourceError[]; program?: LoadedProgram } {
    // 先做装载前校验：失败时不触碰任何执行态与运行令牌
    const result = assemble(source, name ?? this.snap.programName);
    if (!result.ok) {
      this.snap = { ...this.snap, loadErrors: result.errors };
      this.emit();
      return { ok: false, errors: result.errors };
    }

    // 装载成功：让任何在途运行/旧回调立即失效，旧块随旧程序被丢弃
    this.generation += 1;
    this.runToken += 1;
    this.cancelRequested = true;
    this.bypassPc = null;

    const program = result.program;
    this.compiled = compileBlocks(program);
    // 重新装载后重新校验已选中断入口（指令数组可能已变化）；不合法则安全关闭中断
    const machine = this.buildInitialMachine(program.instructions.length);
    this.snap = {
      ...this.snap,
      program,
      programName: program.name,
      loadErrors: [],
      machine,
      debug: { status: 'ready', reason: null },
      events: [],
      breakpointLines: [...this.bpLines].sort((a, b) => a - b),
      bench: null,
      benchRunning: false,
    };
    this.emit();
    return { ok: true, program };
  }

  /**
   * 按当前生效的中断配置构造装载初态机器。
   * 入口在新程序中越界时自动关闭中断并记录提示，绝不带非法入口启动。
   */
  private buildInitialMachine(instructionCount: number): MachineState {
    const cfg = this.activeInterrupt;
    if (!cfg) {
      this.snap = { ...this.snap, interruptConfigError: '' };
      return createInitialMachine(createDisabledInterrupt());
    }
    const checked = validateInterruptConfig(cfg.period, cfg.handlerPc, instructionCount);
    if (!checked.ok) {
      this.activeInterrupt = null;
      this.snap = { ...this.snap, interruptConfigError: `新程序下原中断配置失效，已自动关闭：${checked.message}` };
      return createInitialMachine(createDisabledInterrupt());
    }
    this.snap = { ...this.snap, interruptConfigError: '' };
    return createInitialMachine(createEnabledInterrupt(checked.config));
  }

  /** 重置回“装载初态”：保留程序、断点、中断配置与设置，机器态全零、PC=0。 */
  reset(): void {
    if (!this.snap.program) return;
    this.generation += 1;
    this.runToken += 1;
    this.cancelRequested = true;
    this.bypassPc = null;
    const machine = this.buildInitialMachine(this.snap.program.instructions.length);
    this.snap = {
      ...this.snap,
      machine,
      debug: { status: 'ready', reason: null },
      events: [],
    };
    this.emit();
  }

  // ---- 定时中断配置 ------------------------------------------------------

  setInterruptDraftPeriod(value: string): void {
    this.snap = { ...this.snap, interruptDraftPeriod: value };
    this.emit();
  }

  setInterruptDraftHandler(value: string): void {
    this.snap = { ...this.snap, interruptDraftHandler: value };
    this.emit();
  }

  /**
   * 启用（或按新参数重新启用）定时中断：校验正整数周期与合法入口，
   * 成功后重置到装载初态并以新配置开始；失败只记录错误，不改变当前执行。
   */
  applyInterruptConfig(): { ok: boolean; message?: string } {
    const program = this.snap.program;
    if (!program) return { ok: false, message: '请先装载程序，再配置定时中断。' };
    const period = Number(this.snap.interruptDraftPeriod.trim());
    const handlerPc = Number(this.snap.interruptDraftHandler.trim());
    const checked = validateInterruptConfig(period, handlerPc, program.instructions.length);
    if (!checked.ok) {
      this.snap = { ...this.snap, interruptConfigError: checked.message };
      this.emit();
      return { ok: false, message: checked.message };
    }
    this.activeInterrupt = { ...checked.config };
    this.generation += 1;
    this.runToken += 1;
    this.cancelRequested = true;
    this.bypassPc = null;
    const machine = createInitialMachine(createEnabledInterrupt(checked.config));
    this.snap = {
      ...this.snap,
      machine,
      debug: { status: 'ready', reason: null },
      events: [],
      interruptConfigError: '',
    };
    this.emit();
    this.notify(
      'success',
      `定时中断已启用：周期 ${checked.config.period} 条主程序普通指令，处理例程入口 PC=${checked.config.handlerPc}（协议 B：连续第 1 次 IRET 后可立即补投，第 2 次返回后必须先让主程序推进一条）。`,
    );
    return { ok: true };
  }

  /** 关闭定时中断并重置到无中断装载初态。 */
  disableInterrupt(): void {
    if (!this.activeInterrupt && !this.snap.machine.interrupt.enabled) return;
    this.activeInterrupt = null;
    this.generation += 1;
    this.runToken += 1;
    this.cancelRequested = true;
    this.bypassPc = null;
    this.snap = {
      ...this.snap,
      machine: createInitialMachine(createDisabledInterrupt()),
      debug: { status: 'ready', reason: null },
      events: [],
      interruptConfigError: '',
    };
    this.emit();
    this.notify('info', '定时中断已关闭，机器态重置为无中断装载初态。');
  }

  /** 测试/编程入口：直接写入草稿并应用一次中断配置，返回应用结果。 */
  applyInterruptConfigWith(period: number, handlerPc: number): { ok: boolean; message?: string } {
    this.snap = {
      ...this.snap,
      interruptDraftPeriod: String(period),
      interruptDraftHandler: String(handlerPc),
    };
    return this.applyInterruptConfig();
  }

  // ---- 断点 / 设置 -------------------------------------------------------

  toggleBreakpoint(line: number): void {
    if (this.bpLines.has(line)) this.bpLines.delete(line);
    else this.bpLines.add(line);
    this.snap = { ...this.snap, breakpointLines: [...this.bpLines].sort((a, b) => a - b) };
    this.emit();
  }

  setMode(mode: EngineMode): void {
    if (this.snap.mode === mode) return;
    this.snap = { ...this.snap, mode };
    this.emit();
  }

  setSpeedMs(ms: number): void {
    this.snap = { ...this.snap, speedMs: clampInt(ms, 0, 200) };
    this.emit();
  }

  setBudget(n: number): void {
    this.snap = { ...this.snap, budget: clampInt(n, 1, 1_000_000) };
    this.emit();
  }

  selectAddr(addr: number | null): void {
    this.snap = { ...this.snap, selectedAddr: addr };
    this.emit();
  }

  // ---- 单步（永远走逐条参考解码，解释最完整） ------------------------------

  /**
   * 推进一步原子边界：中断关闭时按所选引擎走 stepDecode/stepCompiled；
   * 中断启用时统一走 advanceOnce 状态机（进入/返回本身也是原子边界，
   * 单步可以停在边界上，但永远看不到半保存的中间态）。
   */
  private advanceOne(): import('./interrupt').AdvanceOutcome {
    const program = this.snap.program!;
    const machine = this.snap.machine;
    if (machine.interrupt.enabled) {
      return advanceOnce(program, machine);
    }
    const result =
      this.snap.mode === 'blocks' && this.compiled
        ? stepCompiled(this.compiled, machine)
        : stepDecode(program, machine);
    if (result.kind === 'fetch') {
      return { terminal: true, stop: 'fetch', machine: result.machine, event: result.event };
    }
    return result.machine.halted
      ? { terminal: true, stop: 'halt', machine: result.machine, event: result.event }
      : { terminal: false, machine: result.machine, event: result.event };
  }

  /** 下一边界是否为“进入处理例程”（若是则断点门不拦截边界本身）。 */
  private nextIsEnterBoundary(machine: MachineState): boolean {
    const rt = machine.interrupt;
    return (
      rt.enabled &&
      rt.mode === 'main' &&
      !machine.halted &&
      !machine.interruptError &&
      rt.pending &&
      rt.consecutive < 2
    );
  }

  stepOnce(): void {
    const program = this.snap.program;
    if (!program) return;
    if (this.snap.debug.status === 'running') return;
    if (this.snap.debug.status === 'halted' || this.snap.debug.status === 'error') return;

    // 手动单步不消费断点绕过令牌；下一次 Continue 重新按断点检测
    this.bypassPc = null;
    const outcome = this.advanceOne();
    const events = appendEvent(this.snap.events, outcome.event);

    if (outcome.terminal) {
      this.applyTerminal(outcome, events, program.instructions.length);
      return;
    }
    this.snap = {
      ...this.snap,
      machine: outcome.machine,
      events,
      debug: { status: 'paused', reason: { kind: 'step', line: outcome.event.line || undefined, pc: outcome.event.pc } },
    };
    this.emit();
  }

  /** 把终结性边界（HALT/取指错误/中断错误）翻译为对应的停止/错误暂停。 */
  private applyTerminal(outcome: import('./interrupt').AdvanceOutcome, events: TraceEvent[], length: number): void {
    if (!outcome.terminal) return;
    if (outcome.stop === 'fetch') {
      this.snap = {
        ...this.snap,
        machine: outcome.machine,
        events,
        debug: { status: 'error', reason: { kind: 'fetch', pc: outcome.machine.pc, length } },
      };
    } else if (outcome.stop === 'halt') {
      this.snap = {
        ...this.snap,
        machine: outcome.machine,
        events,
        debug: { status: 'halted', reason: { kind: 'halt', line: outcome.event.line, pc: outcome.event.pc } },
      };
    } else {
      const err = outcome.machine.interruptError!;
      this.snap = {
        ...this.snap,
        machine: outcome.machine,
        events,
        debug: {
          status: 'error',
          reason: { kind: 'interrupt', interruptKind: err.kind, pc: err.pc, line: err.line, length: err.length },
        },
      };
    }
    this.emit();
  }

  // ---- 连续运行（Run / Continue 同一个入口） ------------------------------

  /** 请求暂停：循环在下一条指令边界停下，当前指令已原子提交。 */
  requestPause(): void {
    if (this.snap.debug.status === 'running') {
      this.cancelRequested = true;
    }
  }

  async run(): Promise<void> {
    const program = this.snap.program;
    if (!program) return;
    if (this.snap.debug.status === 'running') return;
    if (this.snap.debug.status === 'halted' || this.snap.debug.status === 'error') return;

    // 若当前停在断点上，Continue 必须绕过“本次刚停的那个 PC”一次
    if (this.snap.debug.reason?.kind === 'breakpoint') {
      this.bypassPc = this.snap.machine.pc;
    } else {
      this.bypassPc = null;
    }

    const gen = this.generation;
    const myToken = ++this.runToken;
    this.cancelRequested = false;
    const budget = clampInt(this.snap.budget, 1, 1_000_000);

    this.snap = { ...this.snap, debug: { status: 'running', reason: null } };
    this.emit();

    let remaining = budget;

    for (;;) {
      // 令牌/代次检查：装载新程序、重置或新一轮运行都会使本循环退出
      if (gen !== this.generation || myToken !== this.runToken) return;

      if (this.cancelRequested) {
        this.snap = { ...this.snap, debug: { status: 'paused', reason: { kind: 'user' } } };
        this.emit();
        return;
      }

      const machine = this.snap.machine;
      const length = program.instructions.length;

      // 断点门：在“目标指令执行前”暂停。进入处理例程的边界不取指当前 PC，跳过门；
      // 处理例程内指令（含 IRET）与主程序指令一样按源码行命中，且绕过令牌跨边界保留。
      if (!this.nextIsEnterBoundary(machine) && machine.pc >= 0 && machine.pc < length) {
        const line = program.instructions[machine.pc].line;
        if (this.bpLines.has(line) && this.bypassPc !== machine.pc) {
          this.bypassPc = null;
          this.snap = {
            ...this.snap,
            debug: { status: 'paused', reason: { kind: 'breakpoint', line, pc: machine.pc } },
          };
          this.emit();
          return;
        }
        // 一次性绕过已消费（无论本次是否命中都清空，与无中断路径一致）
        this.bypassPc = null;
      }

      // 推进一个原子边界：普通指令 / 进入处理例程 / IRET 返回 / 取指失败 / 中断错误
      const outcome = this.advanceOne();
      const events = appendEvent(this.snap.events, outcome.event);
      remaining -= 1;

      this.snap = { ...this.snap, machine: outcome.machine, events };
      this.emit();

      if (outcome.terminal) {
        this.applyTerminal(outcome, events, length);
        return;
      }

      if (remaining <= 0) {
        // 预算耗尽只是暂停：不代表 HALT，也不证明死循环
        this.snap = {
          ...this.snap,
          debug: { status: 'paused', reason: { kind: 'budget', budget, pc: outcome.machine.pc } },
        };
        this.emit();
        return;
      }

      // 速度控制；极速模式下每 64 个边界让出一次事件循环，保证取消/UI 可响应
      const delay = this.snap.speedMs;
      if (delay > 0) {
        await sleep(delay);
      } else if ((outcome.machine.steps & 63) === 0) {
        await yieldToUi();
      }
    }
  }

  // ---- 性能基准 ----------------------------------------------------------

  async runBenchmark(): Promise<BenchResult | null> {
    const program = this.snap.program;
    if (!program || this.snap.benchRunning) return null;
    const gen = this.generation;
    this.snap = { ...this.snap, benchRunning: true };
    this.emit();
    await yieldToUi(); // 让“基准运行中”状态先绘制
    try {
      const result = runBenchmark(program, 24);
      if (gen !== this.generation) return result; // 期间已装载/重置，结果不覆盖新工作台
      this.snap = { ...this.snap, bench: result, benchRunning: false };
      this.emit();
      return result;
    } catch (e) {
      if (gen === this.generation) {
        this.snap = { ...this.snap, benchRunning: false };
        this.notify('error', `基准运行失败：${(e as Error).message}`);
      }
      return null;
    }
  }

  // ---- IndexedDB 存档 / 恢复 ---------------------------------------------

  async refreshSaves(): Promise<void> {
    try {
      const all = await getAllSessions();
      this.snap = { ...this.snap, saves: all.map(toMeta), savesLoaded: true };
      this.emit();
    } catch (e) {
      this.snap = { ...this.snap, savesLoaded: true };
      this.notify('error', `读取 IndexedDB 存档失败：${(e as Error).message}`);
    }
  }

  async saveCurrent(name: string): Promise<SavedSessionRecord | null> {
    const program = this.snap.program;
    if (!program) {
      this.notify('error', '当前没有已装载程序，无法保存。');
      return null;
    }
    const cfg = this.activeInterrupt;
    const record = createSessionRecord({
      name: name.trim() || this.snap.programName,
      programId: program.id,
      sourceHash: program.sourceHash,
      source: program.source,
      programName: this.snap.programName,
      breakpoints: [...this.bpLines].sort((a, b) => a - b),
      mode: this.snap.mode,
      speedMs: this.snap.speedMs,
      budget: this.snap.budget,
      steps: this.snap.machine.steps,
      machine: this.snap.machine,
      debug: this.snap.debug,
      interruptPeriod: cfg ? cfg.period : null,
      interruptHandlerPc: cfg ? cfg.handlerPc : null,
    });
    try {
      await putSession(record);
      await this.refreshSaves();
      this.notify('success', `已保存存档“${record.name}”（程序身份 ${program.id}，已执行 ${record.machine.steps} 条）。`);
      return record;
    } catch (e) {
      this.notify('error', `保存失败：${(e as Error).message}`);
      return null;
    }
  }

  /**
   * 恢复存档：先取回记录，再用存档源码重新汇编（程序身份校验），
   * 然后回填完整机器态与调试态；装载代次 +1 会终止任何旧运行回调。
   */
  async restoreSession(id: string): Promise<SavedSessionRecord | null> {
    let record: SavedSessionRecord | undefined;
    try {
      record = await getSession(id);
    } catch (e) {
      this.notify('error', `读取存档失败：${(e as Error).message}`);
      return null;
    }
    if (!record) {
      this.notify('error', '存档不存在或已被删除。');
      return null;
    }

    const assembled = assemble(record.source, record.programName);
    if (!assembled.ok) {
      this.notify('error', `存档中的程序无法重新装载：第 ${assembled.errors[0]?.line ?? '?'} 行 ${assembled.errors[0]?.message ?? ''}`);
      return null;
    }
    if (assembled.program.id !== record.programId || assembled.program.sourceHash !== record.sourceHash) {
      this.notify('error', '程序身份校验失败：存档源码指纹与记录不一致，已拒绝恢复。');
      return null;
    }

    // 先按存档恢复中断配置，再 loadSource（其初态构造会用到它）；随后用存档机器态整体覆盖
    const instructionCount = assembled.program.instructions.length;
    const savedPeriod = record.interruptPeriod ?? null;
    const savedHandler = record.interruptHandlerPc ?? null;
    if (savedPeriod !== null && savedHandler !== null) {
      const checked = validateInterruptConfig(savedPeriod, savedHandler, instructionCount);
      this.activeInterrupt = checked.ok ? { ...checked.config } : null;
    } else {
      this.activeInterrupt = null;
    }

    // loadSource 会使旧循环失效并重置到初态，随后我们用存档机器态覆盖
    this.loadSource(record.source, record.programName);
    const restoredMachine = sanitizeMachine(record.machine, instructionCount);
    const machine: MachineState = restoredMachine ?? this.buildInitialMachine(instructionCount);

    // 生效配置以“清洗后实际可执行的中断运行时”为准，杜绝存档与现场不一致
    if (machine.interrupt.enabled) {
      this.activeInterrupt = { period: machine.interrupt.period, handlerPc: machine.interrupt.handlerPc };
    } else {
      this.activeInterrupt = null;
    }

    // 存档时若恰好在运行态（快照瞬间），恢复后转为“已恢复暂停”，由用户决定继续
    const debug: DebugState =
      record.debug && record.debug.status === 'running'
        ? { status: 'paused', reason: { kind: 'restored' } }
        : record.debug && record.debug.status
          ? record.debug
          : { status: 'ready', reason: null };

    this.bpLines = new Set((record.breakpoints ?? []).filter((l) => Number.isInteger(l) && l > 0));
    this.snap = {
      ...this.snap,
      machine,
      debug,
      breakpointLines: [...this.bpLines].sort((a, b) => a - b),
      mode: record.mode === 'blocks' ? 'blocks' : 'decode',
      speedMs: clampInt(record.speedMs ?? DEFAULT_SPEED_MS, 0, 200),
      budget: clampInt(record.budget ?? DEFAULT_BUDGET, 1, 1_000_000),
      events: [],
      notice: null,
      interruptDraftPeriod: this.activeInterrupt ? String(this.activeInterrupt.period) : this.snap.interruptDraftPeriod,
      interruptDraftHandler: this.activeInterrupt ? String(this.activeInterrupt.handlerPc) : this.snap.interruptDraftHandler,
      interruptConfigError: '',
    };
    this.emit();
    const rt = machine.interrupt;
    const interruptCopy = rt.enabled
      ? `；定时中断：周期 ${rt.period}、入口 PC=${rt.handlerPc}、模式=${rt.mode === 'handler' ? '处理例程' : '主程序'}、连续次数 ${rt.consecutive}`
      : '';
    this.notify('success', `已恢复存档“${record.name}”：PC=${machine.pc}，已执行 ${machine.steps} 条${interruptCopy}，可继续单步或运行。`);
    return record;
  }

  async removeSession(id: string): Promise<void> {
    try {
      await deleteSession(id);
      await this.refreshSaves();
      this.notify('info', '存档已删除。');
    } catch (e) {
      this.notify('error', `删除存档失败：${(e as Error).message}`);
    }
  }
}

function appendEvent(events: TraceEvent[], event: TraceEvent): TraceEvent[] {
  if (events.length < EVENT_CAP) return [...events, event];
  return [...events.slice(-(EVENT_CAP - 1)), event];
}

function toMeta(r: SavedSessionRecord): SavedSessionMeta {
  return {
    id: r.id,
    name: r.name,
    savedAt: r.savedAt,
    programId: r.programId,
    sourceHash: r.sourceHash,
    programName: r.programName,
    breakpoints: r.breakpoints,
    mode: r.mode,
    speedMs: r.speedMs,
    budget: r.budget,
    steps: r.steps,
    debug: r.debug,
    interruptPeriod: r.interruptPeriod,
    interruptHandlerPc: r.interruptHandlerPc,
  };
}
