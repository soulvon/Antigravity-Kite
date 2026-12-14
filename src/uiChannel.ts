/**
 * 统一 UI 通道：宿主侧提示与询问一律走侧栏 webview，不回退 VS Code 原生弹窗。
 */
export type UiStatus = 'success' | 'error' | 'warning' | 'info';
export interface UiAskOptions { title: string; meta?: string; message: string; okText?: string; cancelText?: string; linkUrl?: string; silent?: boolean; }
export interface UiPresenter { notify(status: UiStatus, message: string): void; ask(options: UiAskOptions): Promise<boolean>; }

let presenter: UiPresenter | undefined;
export const registerUiPresenter = (p: UiPresenter): void => { presenter = p; };
export const unregisterUiPresenter = (): void => { presenter = undefined; };

export function notifyUi(status: UiStatus, message: string): void {
  if (!presenter) { console.warn('[Kite-UI] 展示器未注册，提示未显示:', message); return; }
  presenter.notify(status, message);
}

export async function askUi(options: UiAskOptions): Promise<boolean> {
  if (!presenter) { console.warn('[Kite-UI] 展示器未注册，询问未显示:', options.title); return false; }
  return presenter.ask(options);
}
