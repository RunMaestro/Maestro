/**
 * Tests for writeClaudeInteractiveState - the one writer of an agent's
 * persisted `claudeInteractive` state, shared by the spawn write-back and the
 * quota replay. The replay used to compare the process id with the agent id
 * directly, so the limit state was never saved for a tab or Auto Run turn.
 */
import { describe, it, expect, vi } from 'vitest';
import { writeClaudeInteractiveState } from '../../../../../main/ipc/handlers/process/persist-claude-interactive-mode';

const AGENT = 'b9bc0d08-5be2-4fdf-93cd-5618a8d53b35';
const OTHER = 'a1111111-2222-3333-4444-555555555555';
const AUTO = { mode: 'interactive', modeReason: 'auto', lastUsageSnapshotKey: '/c' } as const;
const LIMIT = { mode: 'api', modeReason: 'limit', lastUsageSnapshotKey: '/c' } as const;

function makeStore(state: unknown = AUTO) {
	let sessions: any[] = [
		{ id: OTHER, name: 'other', claudeInteractive: AUTO },
		{ id: AGENT, name: 'agent', claudeInteractive: state },
	];
	const store = {
		get: vi.fn(() => sessions),
		set: vi.fn((_key: string, next: any[]) => {
			sessions = next;
		}),
	};
	return { store: store as any, read: () => sessions };
}

describe('writeClaudeInteractiveState', () => {
	it.each([
		['AI tab', `${AGENT}-ai-tab1`],
		['forced-parallel AI tab', `${AGENT}-ai-tab1-fp-1760000000000`],
		['Auto Run', `${AGENT}-batch-1760000000000`],
		['Cue assistant', `${AGENT}-cue-assist-1760000000000`],
		['bare agent', AGENT],
	])('saves the limit state on the agent that owns a %s process', (_label, processId) => {
		const { store, read } = makeStore();

		writeClaudeInteractiveState(store, processId, LIMIT);

		expect(read()).toEqual([
			{ id: OTHER, name: 'other', claudeInteractive: AUTO },
			{ id: AGENT, name: 'agent', claudeInteractive: LIMIT },
		]);
	});

	it('does not write when the state is already current', () => {
		const { store } = makeStore({ ...LIMIT });
		writeClaudeInteractiveState(store, `${AGENT}-ai-tab1`, LIMIT);
		expect(store.set).not.toHaveBeenCalled();
	});

	it('does not write when no agent owns the process', () => {
		const { store } = makeStore();
		writeClaudeInteractiveState(store, 'tab-naming-123', LIMIT);
		expect(store.set).not.toHaveBeenCalled();
	});
});
