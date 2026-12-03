/**
 * IndexedDB 存档：保存“程序身份 + 精确源码 + 断点/设置 + 完整机器态/调试态”。
 * 恢复时用存档源码重新汇编并校验程序身份，再回填机器态，
 * 因此刷新页面后仍可回到当时的 PC、寄存器、内存与暂停原因继续调试。
 */
import { DebugState, EngineMode, InterruptRuntime, MachineState } from './types';
import { newId } from './util';

const DB_NAME = 'asm-studio-db';
const DB_VERSION = 1;
const STORE = 'sessions';

export interface SavedSessionRecord {
  /** 存档记录自身 id */
  id: string;
  /** 用户可读的存档名 */
  name: string;
  savedAt: number;
  /** 程序身份：内容哈希 id 与源码指纹 */
  programId: string;
  sourceHash: string;
  /** 装载时的精确源码（恢复后重新汇编） */
  source: string;
  programName: string;
  /** 断点源码行（1-based） */
  breakpoints: number[];
  mode: EngineMode;
  speedMs: number;
  budget: number;
  /** 保存时已执行指令数（列表展示用，完整机器态在 machine 中） */
  steps: number;
  /** 完整机器态（含定时中断运行时与处理态保存现场） */
  machine: MachineState;
  /** 调试器状态/暂停原因 */
  debug: DebugState;
  /** 保存时生效的定时中断配置；未启用为 null（恢复时据此回填面板与运行时） */
  interruptPeriod: number | null;
  interruptHandlerPc: number | null;
}

/** 列表用的轻量元信息（不含大数组也无妨，记录本身不大）。 */
export type SavedSessionMeta = Omit<SavedSessionRecord, 'source' | 'machine'>;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('当前环境不支持 IndexedDB'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) {
        const store = db.createObjectStore(STORE, { keyPath: 'id' });
        store.createIndex('savedAt', 'savedAt');
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('打开 IndexedDB 失败'));
  });
}

function tx<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return openDb().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const transaction = db.transaction(STORE, mode);
        const store = transaction.objectStore(STORE);
        const request = run(store);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error ?? new Error('IndexedDB 请求失败'));
        transaction.oncomplete = () => db.close();
        transaction.onerror = () => {
          db.close();
          reject(transaction.error ?? new Error('IndexedDB 事务失败'));
        };
      }),
  );
}

export async function putSession(record: SavedSessionRecord): Promise<SavedSessionRecord> {
  await tx('readwrite', (store) => store.put(record));
  return record;
}

export async function getSession(id: string): Promise<SavedSessionRecord | undefined> {
  return tx<SavedSessionRecord | undefined>('readonly', (store) => store.get(id) as IDBRequest<SavedSessionRecord | undefined>);
}

export async function getAllSessions(): Promise<SavedSessionRecord[]> {
  const all = await tx<SavedSessionRecord[]>('readonly', (store) => store.getAll() as IDBRequest<SavedSessionRecord[]>);
  return all.sort((a, b) => b.savedAt - a.savedAt);
}

export async function deleteSession(id: string): Promise<void> {
  await tx('readwrite', (store) => store.delete(id));
}

export function createSessionRecord(input: Omit<SavedSessionRecord, 'id' | 'savedAt'>): SavedSessionRecord {
  return { ...input, id: newId('sess'), savedAt: Date.now() };
}

/**
 * 校验/清洗从 IndexedDB 读出的机器态，防止损坏数据导致渲染或执行异常。
 * 不合法时返回 null（调用方回退到装载初态）。
 * 中断运行时随机器态一起校验：旧存档没有 interrupt 字段时回退为“中断关闭”，
 * 保证历史存档仍可恢复；中断字段损坏时同样安全回退而不是拒绝整份存档。
 */
export function sanitizeMachine(raw: unknown, instructionCount: number): MachineState | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Partial<MachineState>;
  if (!Array.isArray(m.regs) || m.regs.length !== 4) return null;
  if (!m.regs.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 65535)) return null;
  if (!Array.isArray(m.mem) || m.mem.length !== 256) return null;
  if (!m.mem.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 65535)) return null;
  if (typeof m.pc !== 'number' || !Number.isInteger(m.pc) || m.pc < 0 || m.pc > instructionCount) return null;
  if (typeof m.steps !== 'number' || !Number.isInteger(m.steps) || m.steps < 0) return null;
  const fetchError =
    m.fetchError &&
    typeof m.fetchError === 'object' &&
    typeof (m.fetchError as { pc?: unknown }).pc === 'number' &&
    typeof (m.fetchError as { length?: unknown }).length === 'number'
      ? { pc: (m.fetchError as { pc: number }).pc, length: (m.fetchError as { length: number }).length }
      : null;

  const interrupt = sanitizeInterrupt(m.interrupt, instructionCount);
  const interruptError = sanitizeInterruptError(m.interruptError, instructionCount);

  return {
    regs: m.regs.slice(),
    mem: m.mem.slice(),
    pc: m.pc,
    steps: m.steps,
    halted: Boolean(m.halted),
    fetchError,
    interrupt,
    interruptError,
  };
}

/** 校验中断运行时；任何字段非法都安全回退到关闭态（不拖垮整份存档恢复）。 */
function sanitizeInterrupt(raw: unknown, instructionCount: number): InterruptRuntime {
  const disabled: InterruptRuntime = {
    enabled: false,
    period: 1,
    handlerPc: 0,
    tickCount: 0,
    pending: false,
    mode: 'main',
    savedMain: null,
    consecutive: 0,
  };
  if (!raw || typeof raw !== 'object') return disabled;
  const rt = raw as Partial<InterruptRuntime>;
  if (typeof rt.enabled !== 'boolean') return disabled;
  if (!rt.enabled) return { ...disabled, enabled: false };
  if (typeof rt.period !== 'number' || !Number.isInteger(rt.period) || rt.period <= 0) return disabled;
  if (
    typeof rt.handlerPc !== 'number' ||
    !Number.isInteger(rt.handlerPc) ||
    rt.handlerPc < 0 ||
    rt.handlerPc >= instructionCount
  ) {
    return disabled;
  }
  if (typeof rt.tickCount !== 'number' || !Number.isInteger(rt.tickCount) || rt.tickCount < 0) return disabled;
  if (typeof rt.consecutive !== 'number' || ![0, 1, 2].includes(rt.consecutive)) return disabled;
  if (rt.mode !== 'main' && rt.mode !== 'handler') return disabled;

  let savedMain: InterruptRuntime['savedMain'] = null;
  if (rt.mode === 'handler') {
    const s = rt.savedMain;
    const savedValid =
      s &&
      typeof s.pc === 'number' &&
      Number.isInteger(s.pc) &&
      s.pc >= 0 &&
      s.pc <= instructionCount &&
      Array.isArray(s.regs) &&
      s.regs.length === 4 &&
      s.regs.every((v) => typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 65535) &&
      typeof s.atTick === 'number' &&
      Number.isInteger(s.atTick) &&
      s.atTick >= 0 &&
      (s.entryNo === 1 || s.entryNo === 2);
    if (!savedValid) {
      return disabled; // 处理态却没有合法保存现场：无法安全恢复，回退关闭态
    }
    savedMain = { pc: s.pc, regs: s.regs.slice(), atTick: s.atTick, entryNo: s.entryNo };
  }

  return {
    enabled: true,
    period: rt.period,
    handlerPc: rt.handlerPc,
    tickCount: rt.tickCount,
    pending: Boolean(rt.pending),
    mode: rt.mode,
    savedMain,
    consecutive: rt.consecutive,
  };
}

function sanitizeInterruptError(raw: unknown, instructionCount: number): MachineState['interruptError'] {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as { kind?: unknown; pc?: unknown; length?: unknown; line?: unknown };
  if (e.kind !== 'IRET_IN_MAIN' && e.kind !== 'HANDLER_HALT' && e.kind !== 'HANDLER_FETCH') return null;
  if (typeof e.pc !== 'number' || !Number.isInteger(e.pc) || e.pc < 0) return null;
  // IRET_IN_MAIN / HANDLER_HALT 的 PC 在数组内；HANDLER_FETCH 的 PC 可以恰为 length（越界点）
  if (e.kind !== 'HANDLER_FETCH' && e.pc >= instructionCount) return null;
  if (e.kind === 'HANDLER_FETCH' && e.pc > instructionCount) return null;
  if (typeof e.length !== 'number' || !Number.isInteger(e.length) || e.length <= 0) return null;
  return {
    kind: e.kind,
    pc: e.pc,
    length: e.length,
    line: typeof e.line === 'number' && Number.isInteger(e.line) && e.line > 0 ? e.line : undefined,
  };
}
