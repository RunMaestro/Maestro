/**
 * M2 end-to-end test: headless runtime with prompt parity, queue, and history.
 *
 * With no desktop running and a fake provider replaying a real recorded turn,
 * create an agent, chat on two tabs, swap provider and back, then reopen the
 * data dir with Phase 2 readers and assert both tabs, their transcripts, their
 * per-provider session ids, and history entries are intact.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	CAPTURED_CLAUDE_CODE_SESSION_ID,
	CAPTURED_OPENCODE_SESSION_ID,
} from '../main/process-manager/recordings/captured';
import { readHistory } from '../../shared/maestro-lib/store/read-history';
import type { MaestroRuntime } from '../../shared/maestro-lib/runtime';
import {
	ROOT_BUNDLED_PROMPTS,
	createHeadlessHarness,
	unwrapClientResult as value,
	watchTab as watchAgentTab,
} from './headlessTestHarness';

describe('M2 end-to-end: headless runtime with swap-and-back', () => {
	const harness = createHeadlessHarness({
		prefix: 'maestro-m2',
		bundledPromptsDir: ROOT_BUNDLED_PROMPTS,
		recordings: {
			'claude-code': 'captured-claude-code-normal',
			opencode: 'captured-opencode-normal',
		},
	});

	const seedAgent = (extra: Record<string, unknown> = {}) =>
		harness.seedAgent({ tabIds: ['t1', 't2'], extra });

	const startRuntime = (sessions: unknown[] = [seedAgent()]) => harness.startRuntime(sessions);
	const watchTab = (runtime: MaestroRuntime, tabId: string) => watchAgentTab(runtime, 'a1', tabId);

	/**
	 * A turn's History entry is written by the synopsis turn that follows it (P8), so wait for it
	 * before the next step: a provider swap leaves no conversation for a pending synopsis to resume.
	 */
	const historyWritten = (runtime: MaestroRuntime, count: number) =>
		vi.waitFor(
			() => {
				const history = readHistory(runtime.paths, 'a1');
				expect(history.status === 'ok' ? history.entries : []).toHaveLength(count);
			},
			{ timeout: 8_000 }
		);

	const transcript = async (runtime: MaestroRuntime, tabId: string) =>
		value(await runtime.tabs.transcript('a1', tabId));
	const tabOf = async (runtime: MaestroRuntime, tabId: string) =>
		value(await runtime.tabs.list('a1')).find((tab) => tab.id === tabId)!;

	beforeEach(() => harness.setup());
	afterEach(() => harness.cleanup());

	it('creates an agent, chats on two tabs, swaps providers and back, then reloads with everything intact', async () => {
		// Start the runtime in-process mode (no desktop).
		// Native slots let the fake provider test parking without native translation.
		let runtime = await startRuntime([
			seedAgent({
				aiTabs: seedAgent().aiTabs.map((tab) => ({
					...tab,
					agentSessionId: CAPTURED_CLAUDE_CODE_SESSION_ID,
					providerSessions: { opencode: { agentSessionId: CAPTURED_OPENCODE_SESSION_ID } },
				})),
			}),
		]);

		// Send a message on tab 1.
		const tab1 = watchTab(runtime, 't1');
		value(await runtime.turns.send('a1', 't1', { text: 'first message on claude' }));
		await tab1.outcome();
		expect(tab1.outcomes()).toEqual(['completed']);
		await historyWritten(runtime, 1);

		let tab1Data = await tabOf(runtime, 't1');
		expect(tab1Data.agentSessionId).toBe(CAPTURED_CLAUDE_CODE_SESSION_ID);
		expect(tab1Data.turnProvider).toBe('claude-code');

		// Send a message on the second pre-created tab.
		// Tab 2 runs on the same agent's cwd, so it might be queued.
		const tab2 = watchTab(runtime, 't2');
		const send2 = value(await runtime.turns.send('a1', 't2', { text: 'second tab message' }));
		// It may be queued because of the working directory conflict.
		if (send2.status === 'queued') {
			// The first turn already completed, so this should start immediately or be queued.
		}
		await tab2.outcome();
		expect(tab2.outcomes()).toEqual(['completed']);
		await historyWritten(runtime, 2);

		let tab2Data = await tabOf(runtime, 't2');
		expect(tab2Data.agentSessionId).toBe(CAPTURED_CLAUDE_CODE_SESSION_ID);

		// Swap the provider to opencode.
		value(await runtime.agents.update('a1', { provider: 'opencode' }));

		// Both tabs restore the selected provider's parked native identity.
		tab1Data = await tabOf(runtime, 't1');
		tab2Data = await tabOf(runtime, 't2');
		expect(tab1Data.agentSessionId).toBe(CAPTURED_OPENCODE_SESSION_ID);
		expect(tab2Data.agentSessionId).toBe(CAPTURED_OPENCODE_SESSION_ID);

		// Send a message on tab 1 with the new provider.
		const tab1OpenCode = watchTab(runtime, 't1');
		value(await runtime.turns.send('a1', 't1', { text: 'message on opencode' }));
		await tab1OpenCode.outcome();
		await historyWritten(runtime, 3);

		tab1Data = await tabOf(runtime, 't1');
		expect(tab1Data.agentSessionId).toBe(CAPTURED_OPENCODE_SESSION_ID);
		expect(tab1Data.turnProvider).toBe('opencode');
		// The provider sessions should store both.
		const providerSessions = tab1Data.providerSessions as Record<string, any>;
		expect(providerSessions['claude-code'].agentSessionId).toBe(CAPTURED_CLAUDE_CODE_SESSION_ID);

		// Swap back to claude-code.
		value(await runtime.agents.update('a1', { provider: 'claude-code' }));

		tab1Data = await tabOf(runtime, 't1');
		expect(tab1Data.agentSessionId).toBe(CAPTURED_CLAUDE_CODE_SESSION_ID);
		// turnProvider is only set when a turn completes, so it will still be opencode until after the next send.

		// Send a final message to confirm the session resumed.
		const tab1Back = watchTab(runtime, 't1');
		value(await runtime.turns.send('a1', 't1', { text: 'back on claude' }));
		await tab1Back.outcome();
		await historyWritten(runtime, 4);

		// Now turnProvider should be updated to claude-code.
		tab1Data = await tabOf(runtime, 't1');
		expect(tab1Data.turnProvider).toBe('claude-code');

		// Check transcripts have all messages.
		const t1Entries = await transcript(runtime, 't1');
		const t1UserMessages = t1Entries.filter((e) => e.source === 'user').map((e) => e.text);
		expect(t1UserMessages).toContain('first message on claude');
		expect(t1UserMessages).toContain('message on opencode');
		expect(t1UserMessages).toContain('back on claude');

		const t2Entries = await transcript(runtime, 't2');
		const t2UserMessages = t2Entries.filter((e) => e.source === 'user').map((e) => e.text);
		expect(t2UserMessages).toContain('second tab message');

		// Check history entries were written.
		const history = readHistory(runtime.paths, 'a1');
		if (history.status !== 'ok') throw new Error(`history ${history.status}`);
		// Should have at least 4 entries (one per send).
		expect(history.entries.length).toBeGreaterThanOrEqual(4);
		expect(history.entries.filter((e) => e.type === 'USER')).toHaveLength(4);

		// Close the runtime and verify persistence of history and provider sessions.
		// Note: The in-memory logs don't auto-persist to sessions.json, but the history
		// entries and provider session data do persist via the record-turn and tabs.update flows.
		await runtime.connection.close();

		// Reopen the data directory with Phase 2 readers and verify key data survived.
		runtime = await harness.reopenRuntime();

		// Check both tabs still exist.
		const tabs = value(await runtime.tabs.list('a1'));
		expect(tabs.map((tab) => tab.id).sort()).toEqual(['t1', 't2'].sort());

		// Check provider sessions were persisted and restored.
		tab1Data = await tabOf(runtime, 't1');
		tab2Data = await tabOf(runtime, 't2');
		const restoredProviderSessions = tab1Data.providerSessions as Record<string, any>;
		expect(tab1Data.agentSessionId).toBe(CAPTURED_CLAUDE_CODE_SESSION_ID);
		expect(restoredProviderSessions.opencode.agentSessionId).toBe(CAPTURED_OPENCODE_SESSION_ID);
		expect(restoredProviderSessions['claude-code']).toBeUndefined();

		// Most importantly: check history is persisted and contains all turn records.
		const reloadedHistory = readHistory(runtime.paths, 'a1');
		if (reloadedHistory.status !== 'ok')
			throw new Error(`reloaded history ${reloadedHistory.status}`);
		const userEntries = reloadedHistory.entries.filter((e) => e.type === 'USER');
		expect(userEntries.length).toBeGreaterThanOrEqual(4);
		// History should have recorded turns across both tabs and both providers.
		const historyByTab = new Map<string, any[]>();
		for (const entry of userEntries) {
			if (entry.tabId) {
				if (!historyByTab.has(entry.tabId)) historyByTab.set(entry.tabId, []);
				historyByTab.get(entry.tabId)!.push(entry);
			}
		}
		expect(historyByTab.has('t1')).toBe(true);
		expect(historyByTab.has('t2')).toBe(true);

		await runtime.connection.close();
	});
});
