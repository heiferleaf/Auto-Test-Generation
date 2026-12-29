import type { CdpAdapter, SerializedNode } from './contracts';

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
