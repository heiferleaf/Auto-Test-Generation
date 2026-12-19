import { describe, expect, it, vi } from 'vitest';
import { PlaywrightCdpAdapter } from '../src/cdp/adapter';

describe('screenshot preserves target identity', () => {
  it.each(['missing', 'nested'])('does not silently replace target %s with the main page', async requested => {
    const adapter = new PlaywrightCdpAdapter();
    const screenshot = vi.fn(async () => Buffer.from('unrelated main page'));
    const main = { info: { id: 'main', type: 'page', isMain: true }, target: { evaluate: vi.fn(async () => true) }, page: { screenshot } };
    const nested = { info: { id: 'nested', type: 'webview' }, target: { evaluate: vi.fn(async () => true) } };
    Object.assign(adapter as any, { browser: {}, targets: [main, nested], current: main });
    await expect(adapter.screenshot({ target: requested })).rejects.toMatchObject({ code: requested === 'missing' ? 'CDP_TARGET_NOT_FOUND' : 'CDP_SCREENSHOT_WEBVIEW_UNSUPPORTED' });
    expect(screenshot).not.toHaveBeenCalled();
  });
});
