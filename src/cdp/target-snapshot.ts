import type { CdpAdapter, SerializedNode } from './contracts';
import { validTextLocator } from '../types/step';

/** Both stdio and the shared bridge accept JSON. Never convert a bad scope into an unrestricted read. */
export async function readRegionSnapshot(
  adapter: Pick<CdpAdapter, 'snapshotRegion'>, targetId: unknown, locator: unknown,
): Promise<SerializedNode[]> {
  if (typeof targetId !== 'string' || !targetId.trim()) throw new Error('限定区域需要 app.list_targets 中的 targetId');
  if (!locator || typeof locator !== 'object' || Array.isArray(locator) ||
      !validTextLocator(locator as Record<string, unknown>)) throw new Error('locator 包含未知或无效的定位条件');
  if (!adapter.snapshotRegion) throw new Error('当前服务不支持限定区域读取控件，请更新服务');
  const nodes = await adapter.snapshotRegion(targetId, locator);
  if (!Array.isArray(nodes)) throw new Error('限定区域的控件清单无效');
  return nodes;
}

const pendingSnapshotReads = new WeakMap<CdpAdapter, Promise<void>>();

/** Legacy injected adapters may consult their selected target after an asynchronous operation. */
export async function readTargetSnapshot(adapter: CdpAdapter, id: unknown): Promise<SerializedNode[]> {
  if (typeof id !== 'string' || !id.trim()) throw new Error('目标界面 ID 必须是非空字符串');
  if (adapter.snapshotTarget) return adapter.snapshotTarget(id);
  const previous = pendingSnapshotReads.get(adapter) ?? Promise.resolve();
  const read = previous.then(async () => {
    await adapter.selectTarget(id);
    return adapter.snapshot();
  });
  const settled = read.then(() => {}, () => {});
  pendingSnapshotReads.set(adapter, settled);
  try { return await read; }
  finally {
    if (pendingSnapshotReads.get(adapter) === settled) pendingSnapshotReads.delete(adapter);
  }
}
