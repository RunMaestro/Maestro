import type { Session, SessionState } from '../../../../renderer/types';
import type { PianolaDecisionRecord } from '../../../../shared/pianola/storage';

export function session(over: Partial<Session> & { id: string }): Session {
	return {
		cwd: '/repo/' + over.id,
		name: over.id,
		state: 'idle' as SessionState,
		aiTabs: [],
		activeTabId: '',
		...over,
	} as Session;
}

let seq = 0;

/** An untracked escalation, one second after the previous one. */
export function decision(
	agentId: string,
	topic: string,
	over: Partial<PianolaDecisionRecord> = {}
): PianolaDecisionRecord {
	seq += 1;
	return {
		id: `d${seq}`,
		timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, seq)).toISOString(),
		tabId: `tab-${agentId}`,
		agentId,
		classification: {
			kind: 'question',
			risk: 'low',
			topic,
			confidence: 'high',
			evidence: { messageId: `m${seq}`, reason: 'asked', structured: false },
		},
		decision: {
			action: 'escalate',
			matchedRuleId: null,
			reason: 'no matching rule; escalating by default',
		},
		dispatched: false,
		dryRun: false,
		...over,
	};
}

type Lifecycle = NonNullable<PianolaDecisionRecord['lifecycle']>;

/** The lifecycle of an ask that still waits on the human, with overrides. */
export function lifecycle(over: Partial<Lifecycle> = {}): Lifecycle {
	return {
		status: 'waiting_human',
		nextActor: 'human',
		phase: 'none',
		delivery: 'not_sent',
		updatedAt: '2026-01-01T00:00:00.000Z',
		source: { kind: 'unknown' },
		guard: {},
		...over,
	} as Lifecycle;
}
