/** A window command is explicit preparation, never part of a recorded business action. */
export type RestoreWindowRequest = { targetId: string; maximize?: boolean };
export type WindowState = { state: 'normal' | 'maximized'; changed: boolean };

export async function restoreTargetWindow(
  adapter: { restoreWindow?(request: RestoreWindowRequest): Promise<WindowState> }, raw: unknown,
): Promise<WindowState> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('恢复窗口参数须为对象');
  const { targetId, maximize } = raw as Record<string, unknown>;
  if (typeof targetId !== 'string' || !targetId.trim()) throw new Error('targetId 须为当前普通页面标识');
  if (Object.keys(raw).some(key => key !== 'targetId' && key !== 'maximize')) throw new Error('恢复窗口参数含未知字段');
  if (maximize !== undefined && typeof maximize !== 'boolean') throw new Error('maximize 参数须为布尔值');
  if (!adapter.restoreWindow) throw new Error('当前连接不支持恢复窗口');
  const result = await adapter.restoreWindow({ targetId, ...(maximize === undefined ? {} : { maximize }) });
  if ((result?.state !== 'normal' && result?.state !== 'maximized') || typeof result.changed !== 'boolean'
      || (maximize && result.state !== 'maximized')) {
    throw new Error('窗口状态未经确认，请重新观察后再操作');
  }
  return result;
}
