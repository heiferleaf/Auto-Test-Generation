import { describe, expect, it } from 'vitest';
import { dispatchTool } from '../src/mcp/dispatch';
import { createLiveSession } from '../src/mcp/session';
import type { InteractionEvent } from '../src/recorder/recorder';
import { SCRIPT_SCHEMA, type Script, type Step } from '../src/types/step';

function recordingSession(device: { captured: InteractionEvent[] } = { captured: [] }) {
  const session = createLiveSession();
  // Supply only what a recorder returns on stop. The production session owns the recording and its step identities.
  session.adapter.startRecording = () => { device.captured = []; };
  session.adapter.stopRecording = async () => structuredClone(device.captured);
  async function call<T>(name: string, args = {}): Promise<T> {
    const result = await dispatchTool(name, args, session);
    if (!result.ok) throw new Error(result.error);
    return JSON.parse(JSON.stringify(result.data));
  }
  return {
    call, close: session.dispose,
    async record(events: InteractionEvent[], whileRecording?: () => Promise<void>) {
      await call('record.start');
      device.captured = events;
      await whileRecording?.();
      const stopped = await call<{ events: InteractionEvent[] }>('record.stop');
      expect(stopped.events).toEqual(events);
    },
    async read() { return (await call<{ steps: Step[] }>('record.get_steps')).steps; },
  };
}

const click = (name: string): InteractionEvent => ({
  type: 'click', target: 'plain-form', locator: { role: 'button', name },
});

describe('公开 MCP 读取最近一次已完成录制', () => {
  it('重复同一动作也有独立身份，首次导出稿的备注可按再次读取的 ID 对应到原步骤', async () => {
    const session = recordingSession();
    try {
      const enter: InteractionEvent = {
        type: 'fill', target: 'plain-form', locator: { role: 'textbox', name: 'Memo' }, params: { value: 'public sample' },
      };
      await session.record([click('Add item'), click('Add item'), enter]);
      const first = await session.read();
      expect(first).toHaveLength(3);
      expect(first.map(step => step.type)).toEqual(['click', 'click', 'fill']);
      expect(first.map(step => step.locator?.name)).toEqual(['Add item', 'Add item', 'Memo']);
      expect(first[2].params?.value).toBe('public sample');
      expect(first.every(step => typeof step.id === 'string' && step.id.length > 0)).toBe(true);
      expect(new Set(first.map(step => step.id)).size).toBe(3);

      const notes = ['Add the first item', 'Add the second item', 'Describe the items'];
      const draft: Script = {
        schema: SCRIPT_SCHEMA, app: { name: 'Public sample form' },
        steps: first.map((step, index) => ({ ...step, meta: { note: notes[index] } })),
      };
      const { json } = await session.call<{ json: string }>('script.export', { script: draft });
      const imported = await session.call<Script>('script.import', { json });
      expect(imported.steps).toEqual(draft.steps);

      const reread = await session.read();
      expect.soft(reread).toEqual(first);
      const noteById = new Map(imported.steps.map(step => [step.id, step.meta?.note]));
      expect(reread.map(step => noteById.get(step.id))).toEqual(notes);
    } finally { await session.close(); }
  });

  it('新非空轮和零步轮逐次替换本会话结果，另一会话始终保有自己的录制', async () => {
    const main = recordingSession();
    const other = recordingSession();
    const readNames = async (session: ReturnType<typeof recordingSession>) =>
      (await session.read()).map(step => step.locator?.name);
    try {
      expect(await main.read()).toEqual([]);
      expect(await other.read()).toEqual([]);
      await main.record([click('First'), click('First')]);
      expect(await other.read()).toEqual([]);
      await other.record([click('Other session')]);
      expect(await readNames(main)).toEqual(['First', 'First']);
      await main.record([click('Replacement')], async () => {
        expect(await readNames(main)).toEqual(['First', 'First']);
        expect(await readNames(other)).toEqual(['Other session']);
      });
      expect(await readNames(main)).toEqual(['Replacement']);
      expect(await readNames(other)).toEqual(['Other session']);
      await main.record([]);
      expect(await main.read()).toEqual([]);
      expect(await readNames(other)).toEqual(['Other session']);
    } finally {
      await Promise.all([main.close(), other.close()]);
    }
  });

  it('空闲时重复停录保有原 ID，真正新录一轮相同动作时分配新 ID', async () => {
    const session = recordingSession();
    const actions = [click('Add item'), click('Add item')];
    try {
      await session.record(actions);
      const original = await session.read();
      const firstIds = new Set(original.map(step => step.id));
      expect(firstIds.size).toBe(2);
      const idleStop = await session.call<{ events: InteractionEvent[] }>('record.stop');
      expect(idleStop.events).toEqual(actions);
      expect.soft(await session.read()).toEqual(original);

      await session.record(actions);
      const next = await session.read();
      expect(next.map(step => step.locator?.name)).toEqual(['Add item', 'Add item']);
      expect(new Set(next.map(step => step.id)).size).toBe(2);
      expect(next.every(step => !firstIds.has(step.id))).toBe(true);
    } finally { await session.close(); }
  });

  it('两个 MCP 会话连接同一工作台时，空闲停录只返回各自已完成的录制', async () => {
    const workbench = { captured: [] as InteractionEvent[] };
    const first = recordingSession(workbench);
    const second = recordingSession(workbench);
    const firstEvents = [click('Add row')];
    const secondEvents = [click('Apply filter')];
    try {
      await first.record(firstEvents);
      const firstSteps = await first.read();
      expect(await second.read()).toEqual([]);

      const unstarted = await second.call<{ events: InteractionEvent[] }>('record.stop');
      expect.soft(unstarted.events).toEqual([]);
      expect.soft(await second.read()).toEqual([]);
      expect.soft(await first.read()).toEqual(firstSteps);

      await second.record(secondEvents);
      const secondSteps = await second.read();
      expect(secondSteps.map(step => step.locator?.name)).toEqual(['Apply filter']);
      const idleFirst = await first.call<{ events: InteractionEvent[] }>('record.stop');
      expect.soft(idleFirst.events).toEqual(firstEvents);
      expect.soft(await first.read()).toEqual(firstSteps);
      expect.soft(await second.read()).toEqual(secondSteps);
    } finally {
      await Promise.all([first.close(), second.close()]);
    }
  });
});
