import { shotToDataUrl } from '../script/io';
import type { Script } from '../types/step';

/** Each pending image belongs to one revision of one step, even when its ID is reused. */
class ImageRequest {
  private finish!: (image: string | undefined) => void;
  readonly result = new Promise<string | undefined>(resolve => { this.finish = resolve; });

  constructor(readonly forScript: boolean) {}

  settle(png?: string): void { this.finish(png); }
}

/** Releasing an obsolete request also frees all exports waiting for it, without waiting for the RPC. */
export class StepImageRequests {
  private active = new Map<string, ImageRequest>();

  has(id: string): boolean { return this.active.has(id); }
  keys(): IterableIterator<string> { return this.active.keys(); }

  begin(id: string, forScript: boolean): ImageRequest {
    this.delete(id);
    const request = new ImageRequest(forScript);
    this.active.set(id, request);
    return request;
  }

  current(id: string, request: ImageRequest): boolean { return this.active.get(id) === request; }

  complete(id: string, request: ImageRequest, png?: string): void {
    if (!this.current(id, request)) return;
    this.active.delete(id);
    request.settle(png);
  }

  delete(id: string): void {
    const request = this.active.get(id);
    if (request) this.complete(id, request);
  }

  clear(): void {
    for (const request of this.active.values()) request.settle();
    this.active.clear();
  }

  async forDownload(draft: Script): Promise<Script> {
    const pending = [...this.active].filter(([, request]) => request.forScript);
    if (!pending.length) return draft;

    // Copy the editable JSON, not the potentially much larger immutable image strings.
    const { shots, ...editable } = draft;
    const saved: Script = JSON.parse(JSON.stringify(editable));
    const images: Record<string, string> = Object.assign(Object.create(null), shots);
    await Promise.all(pending.map(async ([id, request]) => {
      const png = await request.result;
      const url = png && shotToDataUrl(png);
      if (url) images[id] = url;
    }));
    if (Object.keys(images).length) saved.shots = images;
    return saved;
  }
}
