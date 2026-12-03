// @vitest-environment jsdom
import { createElement } from 'react';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from './App';

// 告知 React 测试环境支持 act（vitest 的 jsdom 环境不会自动设置）
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/**
 * 真实 React DOM 交互测试（jsdom）：
 * 通过点击实际按钮/断点槽驱动 App → Studio → 引擎的完整接线，
 * 验证首屏渲染、单步寄存器变化、连续运行到 HALT、断点命中与一次性绕过。
 * Canvas 2D 在 jsdom 中不可用，将 getContext 桩为 null（组件会安全跳过绘制）。
 */

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

function installBrowserShims(): void {
  (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
  let rafId = 0;
  const timers = new Map<number, ReturnType<typeof setTimeout>>();
  (globalThis as unknown as { requestAnimationFrame: (cb: FrameRequestCallback) => number }).requestAnimationFrame = (cb) => {
    const id = ++rafId;
    const t = setTimeout(() => {
      timers.delete(id);
      cb(performance.now());
    }, 0);
    timers.set(id, t);
    return id;
  };
  (globalThis as unknown as { cancelAnimationFrame: (id: number) => void }).cancelAnimationFrame = (id) => {
    const t = timers.get(id);
    if (t) clearTimeout(t);
    else clearTimeout(id);
    timers.delete(id);
  };
  HTMLCanvasElement.prototype.getContext = function getContextStub() {
    return null;
  } as unknown as typeof HTMLCanvasElement.prototype.getContext;
}

let root: Root | null = null;
let container: HTMLDivElement;

beforeEach(() => {
  installBrowserShims();
  document.body.innerHTML = '<div id="root"></div>';
  container = document.getElementById('root') as HTMLDivElement;
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
});

async function flush(ms = 80): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

function normalized(text: string): string {
  return text.replace(/\s+/g, '');
}

function findButton(text: string): HTMLButtonElement {
  const wanted = normalized(text);
  const buttons = Array.from(document.querySelectorAll('button'));
  const found = buttons.find((b) => normalized(b.textContent ?? '').includes(wanted));
  if (!found) {
    throw new Error(`未找到按钮「${text}」；当前按钮：${buttons.map((b) => (b.textContent ?? '').trim()).join(' | ')}`);
  }
  return found as HTMLButtonElement;
}

function clickButton(text: string): void {
  act(() => {
    findButton(text).click();
  });
}

/** 用原生 value setter 赋值，确保 React 受控输入的 onChange 在 jsdom 中触发。 */
function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  if (setter) setter.call(input, value);
  else input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

async function renderApp(): Promise<void> {
  await act(async () => {
    root!.render(createElement(App));
  });
  await flush(30);
}

describe('App DOM 交互（默认回绕程序）', () => {
  it('首屏就绪：四个寄存器为 0000，暂停横幅显示就绪', async () => {
    await renderApp();
    expect(document.body.textContent).toContain('已装载 · 就绪');
    const hexes = Array.from(document.querySelectorAll('.reg-hex')).map((el) => el.textContent);
    expect(hexes).toEqual(['0000', '0000', '0000', '0000']);
    expect(document.body.textContent).toContain('回绕检查（65535+1）');
  });

  it('点击单步：R0 变为 FFFF 并进入单步暂停', async () => {
    await renderApp();
    clickButton('单步');
    await flush(40);
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('FFFF');
    expect(document.body.textContent).toContain('单步暂停');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('1');
  });

  it('继续运行到 HALT：回绕后 R0=0000，步数 5，横幅为 HALT', async () => {
    await renderApp();
    clickButton('单步');
    await flush(40);
    clickButton('继续运行'); // 单步暂停后按钮文案为“继续运行”
    await flush(400); // 默认 20ms/步，剩余 4 条约 60ms
    expect(document.body.textContent).toContain('HALT · 程序正常停止');
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('0000');
    expect(document.querySelectorAll('.reg-hex')[1].textContent).toBe('0001');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('5');
    // HALT 后运行/单步按钮禁用
    expect(findButton('连续运行').disabled).toBe(true);
  });

  it('断点槽点击 → 运行在第 5 行 ADD 前命中 → 继续绕过一次后跑到 HALT', async () => {
    await renderApp();
    const bpBtn = document.querySelector<HTMLButtonElement>('button[aria-label="第 5 行断点切换"]');
    expect(bpBtn).not.toBeNull();
    act(() => bpBtn!.click());
    await flush(30);
    expect(bpBtn!.classList.contains('is-bp')).toBe(true);
    // 断点面板徽标出现
    expect(document.body.textContent).toContain('断点');

    clickButton('连续运行'); // 就绪态文案
    await flush(400); // 前两条 MOV 各 20ms，随后在 ADD（第 5 行）前暂停
    expect(document.body.textContent).toContain('断点命中');
    expect(document.body.textContent).toContain('第 5 行');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('2');
    // 断点目标 ADD 尚未执行：R0 仍为 FFFF、R1=0001
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('FFFF');
    expect(document.querySelectorAll('.reg-hex')[1].textContent).toBe('0001');

    clickButton('绕过本次断点'); // 断点暂停后的 Continue 文案
    await flush(500);
    expect(document.body.textContent).toContain('HALT · 程序正常停止');
    expect(document.querySelector('.step-counter b')?.textContent).toBe('5');
    expect(document.querySelectorAll('.reg-hex')[0].textContent).toBe('0000');
  });

  it('装载错误程序：错误行出现且不改变当前程序；点击错误可定位', async () => {
    await renderApp();
    // 选择“错误示例”预设会自动装载并产生行号错误
    const select = document.querySelector<HTMLSelectElement>('select[aria-label="选择内置程序"]');
    expect(select).not.toBeNull();
    await act(async () => {
      select!.value = 'error-demo';
      select!.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush(60);
    expect(document.body.textContent).toContain('第 2 行');
    expect(document.body.textContent).toContain('70000');
    // 当前已装载程序仍是回绕程序（身份徽标），失败装载没有改变执行态
    expect(document.querySelector('.identity-name')?.textContent).toContain('回绕检查');
  });

  it('定时中断：配置周期2/入口4并启用，单步可见进入处理例程、待处理位与连续次数', async () => {
    await renderApp();
    const presetSelect = document.querySelector<HTMLSelectElement>('select[aria-label="选择内置程序"]')!;
    await act(async () => {
      presetSelect.value = 'interrupt-timer';
      presetSelect.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await flush(40);

    const periodInput = document.querySelector<HTMLInputElement>('input[aria-label="定时中断周期"]')!;
    const handlerInput = document.querySelector<HTMLInputElement>('input[aria-label="处理例程入口下标"]')!;
    expect(periodInput).toBeTruthy();
    expect(handlerInput).toBeTruthy();
    await act(async () => {
      setInputValue(periodInput, '2');
      setInputValue(handlerInput, '4');
    });
    clickButton('启用定时中断并重置');
    await flush(40);
    // 面板标识协议 B 与上限
    expect(document.body.textContent).toContain('协议 B');
    expect(document.body.textContent).toContain('当前模式');

    // 前两条主程序普通指令：第 2 条后到期，第 3 个单步进入处理例程
    clickButton('单步');
    await flush(20);
    clickButton('单步');
    await flush(20);
    expect(document.body.textContent).toContain('有（1 个标志位）');
    clickButton('单步');
    await flush(20);
    expect(document.body.textContent).toContain('处理例程');
    // 进入时处理例程 R0–R3 全零
    expect(Array.from(document.querySelectorAll('.reg-hex')).map((el) => el.textContent)).toEqual([
      '0000',
      '0000',
      '0000',
      '0000',
    ]);
    // 连续处理次数显示 1 / 2
    expect(document.body.textContent).toContain('1 / 2');

    // 切到“执行日志”页签，确认进入边界事件被渲染为 INT-ENTER
    clickButton('执行日志');
    await flush(20);
    expect(document.body.textContent).toContain('INT-ENTER');
    expect(document.body.textContent).toContain('进入定时中断处理例程');
  });
});
