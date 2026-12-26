import type { Page } from 'playwright';
import { expect } from 'vitest';

const names = ['readOrderQueue', 'readOrderPriority', 'readOrderApproval'] as const;
const prefix = 'order-read://fixture/';

export function orderCondition(name: typeof names[number]) {
  return { kind: 'expr', value: `(\n//# sourceURL=${prefix}${name}\nwindow.${name}())` };
}

/** Observe the real predicate in its own document without adding writes to it. */
export async function observeOrderReads<T>(page: Page, run: () => Promise<T>) {
  const observer = await page.context().newCDPSession(page);
  try {
    await observer.send('Debugger.enable');
    await observer.send('Profiler.enable');
    await observer.send('Profiler.startPreciseCoverage', { callCount: true, detailed: false });

    async function callsSinceLastSample() {
      // Taking coverage resets the counters. A double read in one interval must
      // never compensate for a skipped read in a later one.
      const { result } = await observer.send('Profiler.takePreciseCoverage');
      return result.flatMap(script => script.functions)
        .filter(fn => fn.ranges[0].count > 0 && names.some(name => name === fn.functionName))
        .map(fn => [fn.functionName, fn.ranges[0].count]);
    }

    async function confirmRead(name: string, contextId: number) {
      // Parsing only requests a sample. Publish nothing until the same renderer
      // has actually called this predicate once, including a throwing read.
      expect(await callsSinceLastSample(), `订单读取应单独发生一次 ${name}`).toEqual([[name, 1]]);
      const reply = await observer.send('Runtime.evaluate', {
        contextId, expression: `window.observeOrderRead("${name}")`,
      });
      expect(reply.exceptionDetails).toBeUndefined();
    }

    const observations: Promise<unknown>[] = [];
    // Attach after enable so scripts replayed from an earlier run are not counted.
    observer.on('Debugger.scriptParsed', ({ url, executionContextId }) => {
      const name = names.find(candidate => url === prefix + candidate);
      if (!name) return;
      observations.push(confirmRead(name, executionContextId).catch(error => error));
    });
    const result = await run();
    for (const error of await Promise.all(observations)) if (error !== undefined) throw error;
    expect(await callsSinceLastSample(), '不得漏记末尾的额外读取').toEqual([]);
    return result;
  } finally {
    await observer.detach();
  }
}
