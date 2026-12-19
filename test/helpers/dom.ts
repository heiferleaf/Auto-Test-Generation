import { createRequire } from 'node:module';

// jsdom is already a project dependency; describe only the browser surface used by isolated tests.
export type TestDom = { window: Window & typeof globalThis };
export const JSDOM = createRequire(import.meta.url)('jsdom').JSDOM as new (
  html: string, options: { runScripts: 'outside-only' },
) => TestDom;
