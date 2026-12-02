import { describe, expect, it } from 'vitest';
import { agentRailActivity } from './agentRailActivity';

const agent = { id: 'smatchet', activity: 'Working' };

describe('agent rail activity label', () => {
  it.each([
    [['default'], 'default', 'Working'],
    [['a2a-hatchet'], 'default', 'Working · Background'],
    [['a2a-hatchet', 'default'], 'default', 'Working'],
    [['a2a-hatchet'], 'a2a-hatchet', 'Working'],
    [['child'], 'child', 'Working'],
    [['default'], 'child', 'Working · Background'],
    [undefined, 'default', 'Working'],
    [[], 'default', 'Working'],
    [['a2a-hatchet'], '', 'Working'],
  ])('compares actual working sessions %j against %s', (workingSessionIds, sessionId, label) => {
    expect(agentRailActivity({ ...agent, workingSessionIds }, sessionId)).toBe(label);
  });

  it.each(['Waiting', 'Idle', 'Unknown', 'Thinking', 'Streaming'])(
    'does not turn %s into working based on stale provenance',
    (activity) => {
      expect(
        agentRailActivity({ ...agent, activity, workingSessionIds: ['other'] }, 'default'),
      ).toBe(activity);
    },
  );

  it('follows session navigation immediately without replacing runtime activity', () => {
    const working = { ...agent, workingSessionIds: ['named'] };
    expect(agentRailActivity(working, 'default')).toBe('Working · Background');
    expect(agentRailActivity(working, 'named')).toBe('Working');
    expect(agentRailActivity(working, 'child')).toBe('Working · Background');
    expect(working.activity).toBe('Working');
  });

  it.each(['Idle', 'Waiting', 'Unknown'])(
    'keeps local session provenance ahead of an earlier %s poll',
    (activity) => {
      const local = [{ agentId: agent.id, sessionId: 'default' }];
      expect(agentRailActivity({ ...agent, activity }, 'default', local)).toBe('Working');
      expect(agentRailActivity({ ...agent, activity }, 'other', local)).toBe(
        'Working · Background',
      );
    },
  );

  it('lets local current-session work win over background-only runtime activity', () => {
    expect(
      agentRailActivity({ ...agent, workingSessionIds: ['a2a'] }, 'default', [
        { agentId: agent.id, sessionId: 'default' },
      ]),
    ).toBe('Working');
  });

  it('does not call an incomplete legacy working snapshot background-only based on local runs', () => {
    expect(agentRailActivity(agent, 'default', [{ agentId: agent.id, sessionId: 'other' }])).toBe(
      'Working',
    );
  });

  it('does not mix local sessions across agents or resurrect disabled identities', () => {
    const local = [{ agentId: 'hatchet', sessionId: 'default' }];
    expect(agentRailActivity({ ...agent, workingSessionIds: ['a2a'] }, 'default', local)).toBe(
      'Working · Background',
    );
    expect(agentRailActivity({ ...agent, activity: 'Idle' }, 'default', local)).toBe('Idle');
    expect(
      agentRailActivity({ ...agent, enabled: false, activity: 'Disabled' }, 'default', [
        { agentId: agent.id, sessionId: 'default' },
      ]),
    ).toBe('Disabled');
  });
});
