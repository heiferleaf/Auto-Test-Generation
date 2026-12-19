import { describe, expect, it } from 'vitest';
import { mergeRecordingEvent, type InteractionEvent } from '../src/recorder/recorder';
import { ScriptEditor } from '../src/editor/editor';
import type { Script } from '../src/types/step';

describe('recording and editing preserve separate operations', () => {
  it('never merges fills from different targets even when their locators match', () => {
    const a: InteractionEvent = { type: 'fill', target: 'a', locator: { testId: 'editor' }, params: { value: 'one' } };
    const b: InteractionEvent = { ...a, target: 'b', params: { value: 'two' } };
    expect(mergeRecordingEvent([a], b)).toEqual([a, b]);
  });
  it('still collapses consecutive fills in the same target and field', () => {
    const a: InteractionEvent = { type: 'fill', target: 'a', locator: { testId: 'editor' }, params: { value: 'o' } };
    expect(mergeRecordingEvent([a], { ...a, params: { value: 'one' } })).toEqual([{ ...a, params: { value: 'one' } }]);
  });
  const script: Script = { schema: 'electron-auto-test/step/v2', app: { name: 'controlled' }, steps: [
    { id: 'parent', type: 'wait', source: 'manual', control: { kind: 'sequence' }, children: [
      { id: 'child', type: 'click', source: 'manual', locator: { testId: 'button' } },
    ] },
    { id: 'untouched', type: 'wait', source: 'manual', params: { durationMs: 1 } },
  ] };
  it('removes the selected nested node and keeps unrelated content and the input immutable', () => {
    const result = ScriptEditor.remove(script, 'child');
    expect(result.steps[0].children).toEqual([]);
    expect(result.steps[1]).toEqual(script.steps[1]);
    expect(script.steps[0].children).toHaveLength(1);
  });
  it('rejects dragging a parent onto its descendant without deleting either', () => {
    expect(ScriptEditor.relocate(script, 'parent', 'child')).toEqual(script);
  });
});
