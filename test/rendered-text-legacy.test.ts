import { describe, expect, it } from 'vitest';
import type { CdpAdapter, SerializedNode } from '../src/cdp/adapter';
import { runAssertion } from '../src/executor/assert';
import type { Locator } from '../src/types/step';

function unexpectedCall(): never {
  throw new Error('Checking snapshot text must only read from the adapter');
}

function textCondition(nodes: SerializedNode[], value: string, locator?: Locator) {
  const adapter: CdpAdapter = {
    connect: unexpectedCall,
    disconnect: unexpectedCall,
    listTargets: unexpectedCall,
    selectTarget: unexpectedCall,
    click: unexpectedCall,
    fill: unexpectedCall,
    select: unexpectedCall,
    hover: unexpectedCall,
    wait: unexpectedCall,
    eval: async () => null,
    query: async () => null,
    snapshot: async () => nodes,
  };
  return runAssertion(adapter, { kind: 'textContains', value, locator });
}

describe('textContains on an older adapter that has only a semantic snapshot', () => {
  const locator = { testId: 'current' };
  const nodes: SerializedNode[] = [
    { ...locator, role: 'status', name: 'Handover approved', text: 'Checking', visible: true },
    { testId: 'other', text: 'Other counter approved' },
    { testId: 'pending', text: 'Hidden approval', visible: false },
  ];

  it.each(['Handover approved', 'status', 'Hidden approval'])('does not accept %s as page text', async value => {
    expect((await textCondition(nodes, value)).passed).toBe(false);
  });

  it('keeps visible and historical unflagged text eligible', async () => {
    expect((await textCondition(nodes, 'Checking', locator)).passed).toBe(true);
    expect((await textCondition(nodes, 'Other counter approved')).passed).toBe(true);
  });

  it('uses only eligible text for the selected area', async () => {
    expect((await textCondition(nodes, 'Handover approved', locator)).passed).toBe(false);
    expect((await textCondition(nodes, 'Hidden approval', { testId: 'pending' })).passed).toBe(false);
    expect((await textCondition(nodes, 'Other counter approved', { testId: 'absent' })).passed).toBe(false);
  });
});
