import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	buildDelegationLogEntry,
	recordAgentDelegation,
	resolveDelegationSourceTab,
	settleAgentDelegation,
} from '../../../renderer/services/agentDelegation';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { isSelfContainedCard } from '../../../renderer/utils/logEntries';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { AgentDelegationNotice } from '../../../shared/agentDelegation';

const proxmox = () =>
	createMockSession({ id: 'proxmox', name: '🖥 Proxmox', toolType: 'claude-code' });

const maestro = () =>
	createMockSession({
		id: 'maestro',
		name: 'Maestro',
		aiTabs: [
			// Mid-turn: a delegation only counts while the stamped tab's turn runs.
			createMockAITab({ id: 'caller-tab', state: 'busy', logs: [] }),
			createMockAITab({ id: 'other-tab', state: 'busy', logs: [] }),
		],
		activeTabId: 'other-tab',
	});

const notice = (overrides: Partial<AgentDelegationNotice> = {}): AgentDelegationNotice => ({
	kind: 'dispatch',
	fromSessionId: 'maestro',
	fromTabId: 'caller-tab',
	targetSessionId: 'proxmox',
	prompt: 'Fix the advisory recovery bug',
	...overrides,
});

const logsOf = (sessionId: string, tabId: string) =>
	useSessionStore
		.getState()
		.sessions.find((s) => s.id === sessionId)!
		.aiTabs.find((t) => t.id === tabId)!.logs;

describe('resolveDelegationSourceTab', () => {
	it('uses the tab the spawn named', () => {
		expect(resolveDelegationSourceTab(maestro(), 'caller-tab')?.id).toBe('caller-tab');
	});

	it('keeps a tab closed mid-turn while its turn runs', () => {
		const session = maestro();
		const [closed, ...open] = session.aiTabs;
		const parked = { ...session, aiTabs: open, orphanedThinkingTabs: [closed] };
		expect(resolveDelegationSourceTab(parked, 'caller-tab')?.id).toBe('caller-tab');
	});

	it('refuses to guess another tab when the named one has closed', () => {
		expect(resolveDelegationSourceTab(maestro(), 'closed-tab')).toBeUndefined();
	});

	it('refuses to guess a tab when the spawn named none (a Cue run, a bare --from)', () => {
		expect(resolveDelegationSourceTab(maestro())).toBeUndefined();
	});

	it('ignores a stamp from a process that outlived its turn (the named tab is idle)', () => {
		const session = maestro();
		session.aiTabs[0] = { ...session.aiTabs[0], state: 'idle' };
		expect(resolveDelegationSourceTab(session, 'caller-tab')).toBeUndefined();
	});
});

describe('buildDelegationLogEntry', () => {
	it('uses the running owner for a live dispatch and the selected owner for queued work', () => {
		const target = createMockSession({
			id: 'proxmox',
			toolType: 'claude-code',
			aiTabs: [
				createMockAITab({
					id: 'dest',
					state: 'busy',
					tabProvider: 'codex',
					turnProvider: 'claude-code',
				}),
			],
		});
		expect(
			buildDelegationLogEntry(notice({ targetTabId: 'dest' }), target).delegation?.toToolType
		).toBe('claude-code');
		expect(
			buildDelegationLogEntry(notice({ targetTabId: 'dest', queued: true }), target).delegation
				?.toToolType
		).toBe('codex');
	});
	it('uses the destination tab provider and accepts a captured launch owner', () => {
		const target = createMockSession({
			id: 'proxmox',
			toolType: 'claude-code',
			activeTabId: 'active',
			aiTabs: [
				createMockAITab({ id: 'active' }),
				createMockAITab({ id: 'dest', tabProvider: 'codex' }),
			],
		});
		expect(
			buildDelegationLogEntry(notice({ targetTabId: 'dest' }), target).delegation?.toToolType
		).toBe('codex');
		expect(
			buildDelegationLogEntry(
				notice({ targetTabId: 'dest', targetProvider: 'claude-code' }),
				target
			).delegation?.toToolType
		).toBe('claude-code');
	});

	it('uses the active destination for a dispatch, and the target default for a new consult', () => {
		const target = createMockSession({
			id: 'proxmox',
			toolType: 'claude-code',
			activeTabId: 'active',
			aiTabs: [createMockAITab({ id: 'active', tabProvider: 'codex' })],
		});
		expect(buildDelegationLogEntry(notice(), target).delegation?.toToolType).toBe('codex');
		expect(buildDelegationLogEntry(notice({ kind: 'ask' }), target).delegation?.toToolType).toBe(
			'claude-code'
		);
		expect(buildDelegationLogEntry(notice({ newTab: true }), target).delegation?.toToolType).toBe(
			'claude-code'
		);
	});
	it('builds a self-contained card with a one-line subject', () => {
		const entry = buildDelegationLogEntry(
			notice({ targetTabId: 'queued-tab', prompt: 'Fix the\n\n advisory   bug', queued: true }),
			proxmox()
		);
		expect(entry.delegation).toEqual({
			kind: 'dispatch',
			toSessionId: 'proxmox',
			toTabId: 'queued-tab',
			toAgentName: '🖥 Proxmox',
			toToolType: 'claude-code',
			subject: 'Fix the advisory bug',
			queued: true,
		});
		expect(entry.text).toBe('Delegated to 🖥 Proxmox: Fix the advisory bug');
		expect(isSelfContainedCard(entry)).toBe(true);
	});

	it('cuts a long prompt down to one line', () => {
		const entry = buildDelegationLogEntry(notice({ prompt: 'x'.repeat(500) }), proxmox());
		expect(entry.delegation!.subject.length).toBeLessThanOrEqual(120);
		expect(entry.delegation!.subject.endsWith('…')).toBe(true);
	});

	it('words an ask as a question', () => {
		const entry = buildDelegationLogEntry(
			notice({ kind: 'ask', prompt: 'Which branch?' }),
			proxmox()
		);
		expect(entry.text).toBe('Asked 🖥 Proxmox: Which branch?');
	});
});

describe('recordAgentDelegation / settleAgentDelegation', () => {
	beforeEach(() => {
		useSessionStore.setState({ sessions: [proxmox(), maestro()] } as never);
	});

	it('appends the pill to the delegating tab only', () => {
		const ref = recordAgentDelegation(notice());

		expect(ref).toEqual({ sessionId: 'maestro', tabId: 'caller-tab', entryId: expect.any(String) });
		expect(logsOf('maestro', 'caller-tab')).toHaveLength(1);
		expect(logsOf('maestro', 'caller-tab')[0].delegation?.toAgentName).toBe('🖥 Proxmox');
		expect(logsOf('maestro', 'other-tab')).toHaveLength(0);
	});

	it('records nothing when a leftover daemon dispatches from an idle tab', () => {
		const session = maestro();
		session.aiTabs[0] = { ...session.aiTabs[0], state: 'idle' };
		useSessionStore.setState({ sessions: [proxmox(), session] } as never);

		expect(recordAgentDelegation(notice({ targetSessionId: 'maestro', newTab: true }))).toBeNull();
		expect(logsOf('maestro', 'caller-tab')).toHaveLength(0);
	});

	it('records nothing when the target or the caller is gone', () => {
		expect(recordAgentDelegation(notice({ targetSessionId: 'deleted' }))).toBeNull();
		expect(recordAgentDelegation(notice({ fromSessionId: 'deleted' }))).toBeNull();
		expect(logsOf('maestro', 'caller-tab')).toHaveLength(0);
	});

	it('settles a pending ask pill in place', () => {
		const ref = recordAgentDelegation(notice({ kind: 'ask' }), { pending: true })!;
		expect(logsOf('maestro', 'caller-tab')[0].delegation?.status).toBe('pending');

		settleAgentDelegation(ref, {
			status: 'error',
			error: 'timed out',
			toTabId: 'consult-1',
			toToolType: 'codex',
		});

		expect(logsOf('maestro', 'caller-tab')).toHaveLength(1);
		expect(logsOf('maestro', 'caller-tab')[0].delegation).toMatchObject({
			status: 'error',
			error: 'timed out',
			toTabId: 'consult-1',
			toToolType: 'codex',
		});
	});

	it('stores a dispatch at once and an ask when it settles, under the provider session', () => {
		const save = vi.mocked(window.maestro.agentSessions.saveHandoffRows);
		save.mockClear();
		const session = maestro();
		session.aiTabs[0] = { ...session.aiTabs[0], agentSessionId: 'provider-1' };
		useSessionStore.setState({ sessions: [proxmox(), session] } as never);

		recordAgentDelegation(notice());
		expect(save).toHaveBeenCalledWith('provider-1', [logsOf('maestro', 'caller-tab')[0]]);

		save.mockClear();
		const ref = recordAgentDelegation(notice({ kind: 'ask' }), { pending: true })!;
		expect(save).not.toHaveBeenCalled();
		settleAgentDelegation(ref, { status: 'done' });
		expect(save).toHaveBeenCalledWith('provider-1', [logsOf('maestro', 'caller-tab')[1]]);
	});

	it('settling is a no-op once the entry is gone', () => {
		const ref = recordAgentDelegation(notice({ kind: 'ask' }), { pending: true })!;
		useSessionStore.setState({ sessions: [proxmox(), maestro()] } as never);

		settleAgentDelegation(ref, { status: 'done' });

		expect(logsOf('maestro', 'caller-tab')).toHaveLength(0);
	});
});
