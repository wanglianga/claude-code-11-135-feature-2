import { Studio } from '../vm/studio';
import { BACKLOG_PROTOCOL, MAX_CONSECUTIVE_ENTRIES } from '../vm/interrupt';
import { InterruptRuntime } from '../vm/types';
import { hex4 } from '../vm/util';

/**
 * 定时中断面板：
 *  - 上半部分是配置草稿（周期 / 处理入口）与启用、关闭操作；
 *  - 下半部分是实时运行时：当前模式、返回 PC、普通指令计数、待处理原因、连续处理次数、
 *    处理态下保存的主现场。协议 B 在此明确标识，学生无需切换协议。
 */
export function InterruptPanel({ studio }: { studio: Studio }) {
  const s = studio.snap;
  const rt = s.machine.interrupt;
  const enabled = rt.enabled;

  const pendingReason = describePending(rt);
  const progress = enabled ? rt.tickCount % rt.period : 0;

  return (
    <div className={`card interrupt-card ${enabled ? 'is-enabled' : ''}`}>
      <div className="card-head interrupt-head">
        <h2>
          定时中断 · IRET
          <span className="head-sub">虚构定时中断，独立于模块链接 · 积压投递协议 {BACKLOG_PROTOCOL}（固定）</span>
        </h2>
        <div className="interrupt-protocol" title="协议 B：连续第 1 次 IRET 返回后若仍有待处理位，下一拍立即补投一次；第 2 次返回后必须先让主程序成功提交一条普通指令才能再次进入。同一协议下单步、连续运行与存档恢复事件序列一致。">
          协议 {BACKLOG_PROTOCOL} · 连续进入上限 {MAX_CONSECUTIVE_ENTRIES}
        </div>
      </div>

      <div className="interrupt-body">
        <form
          className="interrupt-config"
          onSubmit={(e) => {
            e.preventDefault();
            studio.applyInterruptConfig();
          }}
        >
          <label className="field">
            <span>周期（正整数条普通指令）</span>
            <input
              type="text"
              inputMode="numeric"
              className="num-input int-input"
              value={s.interruptDraftPeriod}
              onChange={(e) => studio.setInterruptDraftPeriod(e.target.value)}
              aria-label="定时中断周期"
              placeholder="例如 2"
            />
          </label>
          <label className="field">
            <span>处理例程入口 PC（指令下标）</span>
            <input
              type="text"
              inputMode="numeric"
              className="num-input int-input"
              value={s.interruptDraftHandler}
              onChange={(e) => studio.setInterruptDraftHandler(e.target.value)}
              aria-label="处理例程入口下标"
              placeholder="例如 4"
            />
          </label>
          <div className="interrupt-actions">
            <button type="submit" className="btn btn-primary btn-sm" disabled={!s.program}>
              {enabled ? '按新参数启用并重置' : '启用定时中断并重置'}
            </button>
            <button type="button" className="btn btn-sm" onClick={() => studio.disableInterrupt()} disabled={!enabled}>
              关闭中断
            </button>
          </div>
          {s.interruptConfigError ? <div className="interrupt-config-error">{s.interruptConfigError}</div> : null}
        </form>

        <div className="interrupt-runtime" role="status" aria-live="polite">
          <div className={`int-mode int-mode-${enabled ? rt.mode : 'off'}`}>
            <span className="int-mode-label">当前模式</span>
            <b>
              {!enabled
                ? '中断关闭'
                : rt.mode === 'main'
                  ? '主程序'
                  : `处理例程（连续第 ${rt.savedMain?.entryNo ?? rt.consecutive} 次进入）`}
            </b>
          </div>

          <div className="int-stat">
            <span className="int-stat-label">返回 PC</span>
            <b>{rt.savedMain ? rt.savedMain.pc : '—'}</b>
            <em>{rt.savedMain ? `被打断指令提交后的 PC（第 ${rt.savedMain.atTick} 次计数时保存）` : '仅处理态有保存现场'}</em>
          </div>

          <div className="int-stat">
            <span className="int-stat-label">普通指令计数</span>
            <b>{rt.tickCount}</b>
            <em>{enabled ? `每 ${rt.period} 条到期一次（HALT/IRET/失败指令不计）` : '启用后开始计数'}</em>
            {enabled ? (
              <div className="int-progress" title={`本周期已提交 ${progress}/${rt.period} 条`}>
                <div className="int-progress-bar" style={{ width: `${(progress / rt.period) * 100}%` }} />
              </div>
            ) : null}
          </div>

          <div className={`int-stat ${rt.pending ? 'is-pending' : ''}`}>
            <span className="int-stat-label">待处理中断</span>
            <b>{rt.pending ? '有（1 个标志位）' : '无'}</b>
            <em>{pendingReason}</em>
          </div>

          <div className={`int-stat ${rt.consecutive >= MAX_CONSECUTIVE_ENTRIES ? 'is-capped' : ''}`}>
            <span className="int-stat-label">连续处理次数</span>
            <b>
              {rt.consecutive} / {MAX_CONSECUTIVE_ENTRIES}
            </b>
            <em>
              {rt.consecutive >= MAX_CONSECUTIVE_ENTRIES
                ? '已达上限：必须先让主程序成功提交一条普通指令，连续次数才清零'
                : '仅在主程序成功提交普通指令后清零'}
            </em>
          </div>

          <div className="int-stat int-saved">
            <span className="int-stat-label">保存的主现场</span>
            {rt.savedMain ? (
              <div className="int-saved-regs">
                {rt.savedMain.regs.map((v, i) => (
                  <span key={i} className="int-saved-reg">
                    R{i} <code>{hex4(v)}</code>
                  </span>
                ))}
                <em>IRET 时原样恢复；共享数据内存不回滚</em>
              </div>
            ) : (
              <em>{enabled ? '主态：寄存器即主程序现场' : '—'}</em>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 把待处理位翻译成学生可读的“为什么在等待”。 */
function describePending(rt: InterruptRuntime): string {
  if (!rt.enabled) return '定时中断未启用。';
  if (!rt.pending) {
    return rt.tickCount === 0 ? '尚无普通指令提交，计数从下一条主程序普通指令开始。' : '暂无到期；计数继续推进。';
  }
  const lastDue = Math.floor(rt.tickCount / rt.period) * rt.period;
  if (rt.mode === 'handler') {
    return `处理期间计数仍推进，第 ${lastDue} 次计数到期；处理不嵌套，多次到期折叠为这一位，等 IRET 后按协议 B 投递。`;
  }
  if (rt.consecutive >= MAX_CONSECUTIVE_ENTRIES) {
    return `第 ${lastDue} 次计数到期仍积压；已连续进入 ${MAX_CONSECUTIVE_ENTRIES} 次，主程序必须先成功提交一条普通指令。`;
  }
  return `第 ${lastDue} 次计数到期：下一个主态边界将原子进入处理例程并消费该位。`;
}
