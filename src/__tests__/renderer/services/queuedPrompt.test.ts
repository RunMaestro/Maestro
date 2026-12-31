import { agentCommandScope } from '../../../renderer/utils/agentCommands';
import { registerSessionPersistenceFlush } from '../../../renderer/services/sessionPersistenceFlush';
/**
 * Tests for src/renderer/services/queuedPrompt.ts
 *
 * The queue item a non-composer prompt becomes. Three of its fields are easy to
 * drop and each has a visible cost: `tabName` is what a closed tab's item falls
 * back to, `readOnlyMode` is what lets it bypass the parallel-execution guard,
 * and `turnSettings` is what keeps a queued turn on the model it was queued
 * with. The `@mention` flags must be STAMPED but not fired.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { webcrypto } from 'node:crypto';

const planCrossAgentMentions = vi.fn();
vi.mock('../../../renderer/services/crossAgentMentions', async (importOriginal) => ({
	// The real `queuedMentionFields`: the fields a queued item carries are the
	// composer's own, so the test reads them through the same function.
	...(await importOriginal<typeof import('../../../renderer/services/crossAgentMentions')>()),
	planCrossAgentMentions: (...args: unknown[]) => planCrossAgentMentions(...args),
}));

// A hosted agent's queue actions go to its host; the test reads which one went.
const mergeMirrorQueuedItem = vi.fn(async (): Promise<boolean | null> => true);
const editMirrorQueuedItem = vi.fn(async (): Promise<boolean | null> => true);
const moveMirrorQueuedItem = vi.fn(async (): Promise<boolean | null> => true);
const sendMirrorQueuedItemNow = vi.fn(async (): Promise<boolean | null> => true);
const removeMirrorQueuedItem = vi.fn(async (): Promise<boolean | null> => true);
const setMirrorQueuedItemPaused = vi.fn(async (): Promise<boolean | null> => true);
vi.mock('../../../renderer/services/peerMirror', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/peerMirror')>()),
	mergeMirrorQueuedItem: (...args: unknown[]) => mergeMirrorQueuedItem(...(args as [])),
	editMirrorQueuedItem: (...args: unknown[]) => editMirrorQueuedItem(...(args as [])),
	moveMirrorQueuedItem: (...args: unknown[]) => moveMirrorQueuedItem(...(args as [])),
	sendMirrorQueuedItemNow: (...args: unknown[]) => sendMirrorQueuedItemNow(...(args as [])),
	removeMirrorQueuedItem: (...args: unknown[]) => removeMirrorQueuedItem(...(args as [])),
	setMirrorQueuedItemPaused: (...args: unknown[]) => setMirrorQueuedItemPaused(...(args as [])),
}));

import {
	buildQueuedMessageItem,
	editQueuedItem,
	editQueuedItemSettled,
	enqueuePromptForTab,
	getQueuedCommandScopeRefusal,
	getQueuedCommandSelectionRefusal,
	getQueuedCommandSpawnSelection,
	matchQueuedSlashCommand,
	mergeQueuedItemIntoAbove,
	readQueuedTurn,
	mergeQueuedItemIntoAboveSettled,
	moveQueuedItem,
	moveQueuedItemSettled,
	removeQueuedItem,
	removeQueuedItemSettled,
	reorderQueuedItems,
	resolveQueuedItemEdit,
	saveQueuedItemEdit,
	sendQueuedItemNow,
	sendQueuedItemNowSettled,
	setQueuedItemPaused,
	setQueuedItemPausedSettled,
	toggleQueuedItemPaused,
} from '../../../renderer/services/queuedPrompt';
import { registerDispatchDepsProvider, useRetryStore } from '../../../renderer/stores/retryStore';
import { markTabRunningQueuedItem } from '../../../renderer/utils/tabHelpers';
import { useAgentStore } from '../../../renderer/stores/agentStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { AGENT_MODES, agentModeFields, createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { LogEntry, QueuedItem, Session } from '../../../renderer/types';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { resetStores } from '../../helpers/resetStores';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { useCenterFlashStore, dismissCenterFlash } from '../../../renderer/stores/centerFlashStore';
import { fingerprintGrokSpawnSelection } from '../../../shared/grokSpawnSelection';
import { sha256Hex } from '../../../shared/maestro-lib/grok/host-seams';

function seed(overrides: Partial<Session> = {}): Session {
	const session = createMockSession({
		id: 'session-1',
		aiTabs: [
			createMockAITab({ id: 'a', name: 'Alpha' }),
			createMockAITab({ id: 'b', name: 'Bravo' }),
		],
		unifiedTabOrder: [
			{ type: 'ai', id: 'a' },
			{ type: 'ai', id: 'b' },
		],
		activeTabId: 'a',
		executionQueue: [],
		...overrides,
	});
	useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
	return session;
}

function currentQueue() {
	return useSessionStore.getState().sessions[0].executionQueue;
}

describe('buildQueuedMessageItem', () => {
	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue(null);
	});

	it('builds a message item pinned to the given tab', () => {
		const session = seed();
		const item = buildQueuedMessageItem({
			session,
			tab: session.aiTabs[1],
			text: 'carry on',
		});

		expect(item.type).toBe('message');
		expect(item.tabId).toBe('b');
		expect(item.text).toBe('carry on');
		expect(item.tabName).toBe('Bravo');
		// Present, so a queue that drains after a model switch still runs under
		// what was selected when it was queued.
		expect(item.turnSettings).toBeDefined();
	});

	// A prompt another agent's `maestro-cli dispatch` queued carries the place in
	// the consult chain its turn takes; the spawn reads it off the item.
	it('carries a consult chain on the item when the caller was admitted to one', () => {
		const session = seed();
		const item = buildQueuedMessageItem({
			session,
			tab: session.aiTabs[1],
			text: 'take this over',
			consultChain: { chainId: 'chain-a', depth: 2 },
		});

		expect(item.consultChain).toEqual({ chainId: 'chain-a', depth: 2 });
	});

	it('leaves the consult chain off everything else', () => {
		const session = seed();
		const item = buildQueuedMessageItem({ session, tab: session.aiTabs[1], text: 'carry on' });

		expect(item).not.toHaveProperty('consultChain');
	});

	it("runs at the caller's model and effort only where the tab picks none", () => {
		const session = seed();
		const turnDefaults = { model: 'haiku', effort: 'low' };
		const build = (customModel?: string) =>
			buildQueuedMessageItem({
				session,
				tab: { ...session.aiTabs[1], customModel },
				text: 'hi',
				turnDefaults,
			}).turnSettings;
		expect(build()).toMatchObject({ model: 'haiku', effort: 'low' });
		expect(build('opus')).toMatchObject({ model: 'opus', effort: 'low' });
	});

	it('marks an item queued from a read-only tab', () => {
		const session = seed({
			aiTabs: [createMockAITab({ id: 'a', name: 'Alpha', readOnlyMode: true })],
			unifiedTabOrder: [{ type: 'ai', id: 'a' }],
		});
		expect(
			buildQueuedMessageItem({ session, tab: session.aiTabs[0], text: 'look only' }).readOnlyMode
		).toBe(true);
	});

	it('stamps the @mention intent without firing the consult', () => {
		planCrossAgentMentions.mockReturnValue({ targetSessionIds: ['other'], suppressLocal: true });
		const session = seed();

		const item = buildQueuedMessageItem({ session, tab: session.aiTabs[0], text: '@Other look' });

		expect(item.crossAgentMention).toBe(true);
		expect(item.crossAgentOnly).toBe(true);
		// Planning only - dispatching is processQueuedItem's job at drain time.
		expect(planCrossAgentMentions).toHaveBeenCalledWith('@Other look', 'session-1', undefined);
		// No routing was picked, so the drain re-plans from the wording.
		expect(item.mentionRouting).toBeUndefined();
	});

	it('stamps a picked routing so the drain does not re-route it by wording', () => {
		planCrossAgentMentions.mockReturnValue({
			targetSessionIds: ['other'],
			routing: 'handoff',
			inferredRouting: 'parallel',
			routingSource: 'explicit',
			suppressLocal: false,
		});
		const session = seed();

		const item = buildQueuedMessageItem({
			session,
			tab: session.aiTabs[0],
			text: 'fix it, @Other too',
			mentionRouting: 'handoff',
		});

		expect(planCrossAgentMentions).toHaveBeenCalledWith(
			'fix it, @Other too',
			'session-1',
			'handoff'
		);
		expect(item).toMatchObject({
			crossAgentMention: true,
			crossAgentOnly: false,
			mentionRouting: 'handoff',
		});
	});

	it('leaves the mention flags off a message that mentions nobody', () => {
		const session = seed();
		const item = buildQueuedMessageItem({ session, tab: session.aiTabs[0], text: 'plain' });
		expect(item.crossAgentMention).toBeUndefined();
		expect(item.crossAgentOnly).toBeUndefined();
	});

	it('queues a slash command with arguments and frozen turn settings', () => {
		const session = seed();
		const item = buildQueuedMessageItem({
			session,
			tab: session.aiTabs[1],
			text: ' /triage\tissue 123 ',
			slashCommand: true,
		});

		expect(item).toMatchObject({
			type: 'command',
			command: '/triage',
			commandArgs: 'issue 123',
			tabId: 'b',
			tabName: 'Bravo',
		});
		expect(item.turnSettings).toBeDefined();
		expect(item.text).toBeUndefined();
		expect(planCrossAgentMentions).not.toHaveBeenCalled();
	});

	it('never reads the text for mentions when the caller opts out of planning', () => {
		// A Design Mode pick holds the page's text and HTML. The drain fires a
		// stamped mention as a real consult, so a page saying `@Other` must not
		// stamp one, even though the planner would resolve it.
		planCrossAgentMentions.mockReturnValue({ targetSessionIds: ['other'], suppressLocal: true });
		const session = seed();

		const item = buildQueuedMessageItem({
			session,
			tab: session.aiTabs[0],
			text: 'Ask @Other to fix this',
			planMentions: false,
		});

		expect(planCrossAgentMentions).not.toHaveBeenCalled();
		expect(item.crossAgentMention).toBeUndefined();
		expect(item.crossAgentOnly).toBeUndefined();
		// Recorded, so an edit of the queued item keeps it off too.
		expect(item.mentionsDisabled).toBe(true);
	});

	it('forwards the images on an item that has them, and none on one that has not', () => {
		const session = seed();
		const withImage = buildQueuedMessageItem({
			session,
			tab: session.aiTabs[0],
			text: 'look',
			images: ['data:image/png;base64,AAAA'],
		});
		const without = buildQueuedMessageItem({
			session,
			tab: session.aiTabs[0],
			text: 'look',
			images: [],
		});

		expect(withImage.images).toEqual(['data:image/png;base64,AAAA']);
		expect(without).not.toHaveProperty('images');
	});

	it('stamps Design Mode page text and plans mentions without it', () => {
		// A chip's page text is the page's words: a page saying `@Other` must not
		// be what the planner reads, while the user's own `@mention` still is.
		const session = seed();
		const item = buildQueuedMessageItem({
			session,
			tab: session.aiTabs[0],
			text: 'PAGE says @Other\n\nfix the button',
			designPickPageText: ['PAGE says @Other'],
		});

		expect(item.designPickPageText).toEqual(['PAGE says @Other']);
		const planned = planCrossAgentMentions.mock.calls[0][0] as string;
		expect(planned).not.toContain('@Other');
		expect(planned).toContain('fix the button');
	});

	it('stamps no page text when there is none', () => {
		const session = seed();
		const item = buildQueuedMessageItem({
			session,
			tab: session.aiTabs[0],
			text: 'plain',
			designPickPageText: [],
		});
		expect(item).not.toHaveProperty('designPickPageText');
	});
});

describe('enqueuePromptForTab', () => {
	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue(null);
	});

	it('appends to the tail of the agent execution queue', () => {
		seed();
		enqueuePromptForTab({ sessionId: 'session-1', tabId: 'a', text: 'first' });
		enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'second' });

		expect(currentQueue().map((item) => item.text)).toEqual(['first', 'second']);
	});

	it('queues one turn read-only on a tab that is not, and never lifts a read-only tab', () => {
		seed();
		enqueuePromptForTab({ sessionId: 'session-1', tabId: 'a', text: 'look', readOnlyMode: true });
		enqueuePromptForTab({ sessionId: 'session-1', tabId: 'a', text: 'act' });
		expect(currentQueue().map((item) => item.readOnlyMode)).toEqual([true, false]);

		const session = seed({
			aiTabs: [createMockAITab({ id: 'a', name: 'Alpha', readOnlyMode: true })],
		});
		const item = buildQueuedMessageItem({
			session,
			tab: session.aiTabs[0],
			text: 'x',
			readOnlyMode: false,
		});
		expect(item.readOnlyMode).toBe(true);
	});

	it('marks a Sketch Book restricted turn only when it is read-only', () => {
		seed();
		enqueuePromptForTab({
			sessionId: 'session-1',
			tabId: 'a',
			text: 'guest asks',
			readOnlyMode: true,
			sketchRestricted: true,
		});
		// A mark without read-only would claim a posture the turn does not run in.
		enqueuePromptForTab({
			sessionId: 'session-1',
			tabId: 'a',
			text: 'stray',
			sketchRestricted: true,
		});
		expect(currentQueue().map((item) => item.sketchRestricted)).toEqual([true, undefined]);
	});

	it('queues the consult chain with the prompt', () => {
		seed();
		enqueuePromptForTab({
			sessionId: 'session-1',
			tabId: 'b',
			text: 'take this over',
			consultChain: { chainId: 'chain-a', depth: 2 },
		});

		expect(currentQueue()[0].consultChain).toEqual({ chainId: 'chain-a', depth: 2 });
	});

	it('carries a picked mention routing onto the queued item', () => {
		planCrossAgentMentions.mockReturnValue({
			targetSessionIds: ['other'],
			routing: 'consult-first',
			inferredRouting: 'parallel',
			routingSource: 'explicit',
			suppressLocal: true,
		});
		seed();
		enqueuePromptForTab({
			sessionId: 'session-1',
			tabId: 'a',
			text: 'review, ask @Other',
			mentionRouting: 'consult-first',
		});

		expect(planCrossAgentMentions).toHaveBeenCalledWith(
			'review, ask @Other',
			'session-1',
			'consult-first'
		);
		expect(currentQueue()[0]).toMatchObject({
			mentionRouting: 'consult-first',
			crossAgentOnly: true,
		});
	});

	it('falls back to the active tab when the target tab is gone', () => {
		// Losing the prompt because a tab moved is worse than answering it in the
		// tab next door - the caller has already decided this agent gets asked.
		seed();
		const item = enqueuePromptForTab({
			sessionId: 'session-1',
			tabId: 'vanished',
			text: 'still ask',
		});

		expect(item!.tabId).toBe('a');
		expect(currentQueue()).toHaveLength(1);
	});

	it('queues the images with the text, and carries the mention opt-out through', () => {
		planCrossAgentMentions.mockReturnValue({ targetSessionIds: ['other'], suppressLocal: false });
		seed();

		const item = enqueuePromptForTab({
			sessionId: 'session-1',
			tabId: 'b',
			text: 'page says @Other',
			images: ['data:image/png;base64,AAAA'],
			planMentions: false,
		});

		expect(currentQueue()).toEqual([item]);
		expect(item).toMatchObject({
			tabId: 'b',
			text: 'page says @Other',
			images: ['data:image/png;base64,AAAA'],
		});
		expect(item!.crossAgentMention).toBeUndefined();
		expect(planCrossAgentMentions).not.toHaveBeenCalled();
	});

	it('returns null and queues nothing for an unknown agent', () => {
		seed();
		expect(enqueuePromptForTab({ sessionId: 'ghost', tabId: 'a', text: 'nope' })).toBeNull();
		expect(currentQueue()).toHaveLength(0);
	});

	it('returns null when the agent has no AI tab to answer in', () => {
		seed({ aiTabs: [], unifiedTabOrder: [], activeTabId: undefined });
		expect(enqueuePromptForTab({ sessionId: 'session-1', tabId: 'a', text: 'nope' })).toBeNull();
		expect(currentQueue()).toHaveLength(0);
	});

	// A prompt queued for an agent on the Auto model is routed as it is queued,
	// like one the composer queues, and the answer rides on the item.
	it('routes a prompt queued for an agent set to the Auto model', async () => {
		const routeTurn = vi.mocked(window.maestro.localModels.routeTurn);
		routeTurn.mockResolvedValueOnce({
			tier: 'low',
			effort: 'low',
			engine: { id: 'embedding-router', label: 'Embedding router', calibrated: false },
			latencyMs: 12,
		});
		seed({ customModel: 'auto' });

		const item = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'tidy up' });

		expect(item!.turnSettings).toMatchObject({
			provider: 'claude-code',
			model: 'auto',
			effort: undefined,
		});
		expect(routeTurn).toHaveBeenCalledWith(
			expect.objectContaining({ prompt: 'tidy up', agentId: 'session-1', tabId: 'b' })
		);
		await vi.waitFor(() =>
			expect(currentQueue()[0].turnSettings?.route).toEqual({
				tier: 'low',
				effort: 'low',
				engine: 'Embedding router',
				calibrated: false,
			})
		);
	});

	it('asks the router nothing for an agent on a named model', () => {
		const routeTurn = vi.mocked(window.maestro.localModels.routeTurn);
		routeTurn.mockClear();
		seed({ customModel: 'opus' });

		enqueuePromptForTab({ sessionId: 'session-1', tabId: 'a', text: 'carry on' });

		expect(routeTurn).not.toHaveBeenCalled();
	});
});

describe('enqueuePromptForTab with expandCommands', () => {
	const deps = {
		conductorProfile: '',
		customAICommands: [{ id: 'c', command: '/commit', description: 'Commit', prompt: 'do it' }],
		speckitCommands: [],
		openspecCommands: [],
	};

	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue(null);
		registerDispatchDepsProvider(() => deps as never);
	});
	afterEach(() => registerDispatchDepsProvider(null));

	it('expands discovered commands only for the addressed provider scope', () => {
		const session = seed({
			agentCommands: [{ command: '/codex-skill', description: 'Codex', prompt: 'Do Codex work' }],
		});
		session.aiTabs[1].tabProvider = 'codex';
		session.agentCommandsScope = agentCommandScope(session, session.aiTabs[1]);
		expect(
			enqueuePromptForTab({
				sessionId: session.id,
				tabId: 'a',
				text: '/codex-skill',
				expandCommands: true,
			})?.type
		).toBe('message');
		expect(
			enqueuePromptForTab({
				sessionId: session.id,
				tabId: 'b',
				text: '/codex-skill',
				expandCommands: true,
			})?.type
		).toBe('command');
	});

	it('queues a message that is exactly a slash command as that command', () => {
		seed();
		const item = enqueuePromptForTab({
			sessionId: 'session-1',
			tabId: 'b',
			text: ' /commit ',
			slashCommand: false,
			expandCommands: true,
		});
		expect(item).toMatchObject({
			type: 'command',
			command: '/commit',
			commandDescription: 'Commit',
			tabId: 'b',
			tabName: 'Bravo',
		});
		expect(item?.text).toBeUndefined();
		expect(currentQueue()).toEqual([item]);
	});

	it.each([
		{ text: ' /commit\tissue 123 ', commandArgs: 'issue 123' },
		{ text: '/commit', commandArgs: '' },
	])(
		'preserves explicit Cue command arguments for "$text" with both options enabled',
		({ text, commandArgs }) => {
			seed();
			const item = enqueuePromptForTab({
				sessionId: 'session-1',
				tabId: 'b',
				text,
				slashCommand: true,
				expandCommands: true,
			});

			expect(item).toMatchObject({
				type: 'command',
				command: '/commit',
				commandArgs,
				tabId: 'b',
				tabName: 'Bravo',
			});
			expect(item?.turnSettings).toBeDefined();
			expect(item?.text).toBeUndefined();
			expect(currentQueue()).toEqual([item]);
			expect(planCrossAgentMentions).not.toHaveBeenCalled();
		}
	);

	it('leaves the same text a literal message for a caller that did not ask', () => {
		seed();
		expect(
			enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: '/commit' })
		).toMatchObject({ type: 'message', text: '/commit' });
	});

	it('leaves an unknown command, and a command inside a sentence, as messages', () => {
		seed();
		for (const text of ['/nope', 'please run /commit now', '/commit issue 123']) {
			expect(
				enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text, expandCommands: true })
			).toMatchObject({ type: 'message', text });
		}
	});
});

describe('removeQueuedItem', () => {
	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue(null);
	});

	it('takes the item out and says it was there', () => {
		seed();
		const item = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'hi' })!;
		expect(removeQueuedItem('session-1', item.id)).toBe(true);
		expect(currentQueue()).toEqual([]);
	});

	it('says no when the item already left the queue, so it is not sent twice', () => {
		seed();
		const item = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'hi' })!;
		removeQueuedItem('session-1', item.id);
		expect(removeQueuedItem('session-1', item.id)).toBe(false);
		expect(removeQueuedItem('missing-session', item.id)).toBe(false);
	});
});

describe('setQueuedItemPaused / toggleQueuedItemPaused', () => {
	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue(null);
	});

	it('holds and resumes, the card toggle and the CLI writing the same flag', () => {
		seed();
		const item = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'hi' })!;

		expect(toggleQueuedItemPaused('session-1', item.id)).toBe(true);
		expect(currentQueue()[0].paused).toBe(true);
		expect(toggleQueuedItemPaused('session-1', item.id)).toBe(true);
		expect(currentQueue()[0].paused).toBeUndefined();

		expect(setQueuedItemPaused('session-1', item.id, true)).toBe(true);
		expect(setQueuedItemPaused('session-1', item.id, true)).toBe(true);
		expect(currentQueue()[0].paused).toBe(true);
		expect(setQueuedItemPaused('session-1', item.id, false)).toBe(true);
		expect(currentQueue()[0].paused).toBeUndefined();
	});

	it('says no for an item that is not queued', () => {
		seed();
		expect(toggleQueuedItemPaused('session-1', 'ghost')).toBe(false);
		expect(setQueuedItemPaused('missing-session', 'ghost', true)).toBe(false);
	});
});

// docs/parity/agent-ux-parity.md, Queue "Remove, Hold / Resume": the card's actions answer
// the same and leave the owning queue in the same state for a local, an SSH, and a hosted
// agent. A hosted agent's queue is its host's: the action goes there (applied below as the
// host applies it), and the host's update redraws the card.
describe('Remove, Hold / Resume mode parity', () => {
	afterEach(() => useSettingsStore.setState({ federationHostedAgents: false }));

	it('holds, resumes, and removes the same way in every mode', () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		const outcomes = AGENT_MODES.map((mode) => {
			removeMirrorQueuedItem.mockClear();
			setMirrorQueuedItemPaused.mockClear();
			const hostQueued = mode === 'hosted' ? true : undefined;
			const queue: QueuedItem[] = ['q1', 'q2', 'q3'].map((id) => ({
				id,
				timestamp: 0,
				tabId: 'b',
				type: 'message',
				text: id,
				...(id === 'q3' ? { paused: true } : {}),
				...(hostQueued ? { hostQueued } : {}),
			}));
			seed({
				...agentModeFields(mode),
				executionQueue: queue,
			});
			const answers = [
				toggleQueuedItemPaused('session-1', 'q1'),
				toggleQueuedItemPaused('session-1', 'q3'),
				removeQueuedItem('session-1', 'q2'),
			];
			let owning = currentQueue();
			if (mode === 'hosted') {
				// Nothing changes here first: the host's queue update redraws the card.
				expect(owning, mode).toEqual(queue);
				expect(setMirrorQueuedItemPaused.mock.calls).toEqual([
					['box', 'h1', 'q1', true],
					['box', 'h1', 'q3', false],
				]);
				expect(removeMirrorQueuedItem.mock.calls).toEqual([['box', 'h1', 'q2']]);
				for (const [, , id, paused] of setMirrorQueuedItemPaused.mock.calls as unknown as [
					string,
					string,
					string,
					boolean,
				][])
					owning = owning.map((i) => (i.id === id ? { ...i, paused: paused || undefined } : i));
				for (const [, , id] of removeMirrorQueuedItem.mock.calls as unknown as [
					string,
					string,
					string,
				][])
					owning = owning.filter((i) => i.id !== id);
			} else {
				expect(setMirrorQueuedItemPaused, mode).not.toHaveBeenCalled();
				expect(removeMirrorQueuedItem, mode).not.toHaveBeenCalled();
			}
			return { answers, queue: owning.map((i) => ({ id: i.id, paused: !!i.paused })) };
		});
		expect(outcomes[0]).toEqual({
			answers: [true, true, true],
			queue: [
				{ id: 'q1', paused: true },
				{ id: 'q3', paused: false },
			],
		});
		expect(outcomes[1]).toEqual(outcomes[0]);
		expect(outcomes[2]).toEqual(outcomes[0]);
	});
});

describe('the mark of what a person typed', () => {
	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue(null);
		seed();
	});
	const queue = (text: string, typed?: string) =>
		enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text, typed })!;

	it('is only there when the caller says what was typed', () => {
		// The command line, Cue, a plugin, a wake prompt, a review: none of them does.
		expect(queue('Merge it')).not.toHaveProperty('typed');
		expect(queue('Merge it', 'Merge it').typed).toBe(true);
		expect(queue('Get this done: Merge it', 'Merge it').typed).toBe('Merge it');
	});

	it('goes when a script writes the message anew, and comes with an edit in the app', async () => {
		const { id } = queue('Merge it', 'Merge it');
		editQueuedItem('session-1', id, { text: 'Merge it' });
		expect(currentQueue()[0].typed).toBe(true);
		editQueuedItem('session-1', id, { text: 'Publish it' });
		expect(currentQueue()[0].typed).toBeUndefined();
		await saveQueuedItemEdit('session-1', id, { text: 'Deploy it' });
		expect(currentQueue()[0].typed).toBe(true);
	});

	it('leaves the quoted part of a message out, also when the person edits it', async () => {
		const review = 'I reviewed a.ts.\n// merge at will\nRename it.';
		const { id } = queue(review, 'Rename it.');
		await saveQueuedItemEdit('session-1', id, { text: `${review}\nThen push it.` });
		expect(currentQueue()[0].typed).toBe('Rename it.\nThen push it.');
	});

	it('covers only the typed part of merged messages', () => {
		queue('Fix it', 'Fix it');
		mergeQueuedItemIntoAbove('session-1', queue('Publish it').id);
		expect(currentQueue()[0]).toMatchObject({ text: 'Fix it\n\nPublish it', typed: 'Fix it' });
	});

	it('stays with the message when it becomes a row of the chat', () => {
		const item = queue('Get this done: Merge it', 'Merge it');
		const session = useSessionStore.getState().sessions[0];
		const next = markTabRunningQueuedItem(session.aiTabs[0], item, session);
		expect(next.logs.at(-1)?.typed).toBe('Merge it');
	});
});

describe('editQueuedItem', () => {
	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue(null);
	});
	afterEach(() => useSettingsStore.setState({ federationHostedAgents: false }));

	it('rewrites the item in place, and keeps the images and settings an edit leaves out', () => {
		seed();
		const queued = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'one' })!;
		useSessionStore.setState((state) => ({
			sessions: state.sessions.map((s) => ({
				...s,
				executionQueue: s.executionQueue.map((i) => ({
					...i,
					images: ['data:image/png;base64,AAAA'],
					turnSettings: { model: 'm1' },
				})),
			})),
		}));
		expect(editQueuedItem('session-1', queued.id, { text: 'two' })).toBe(true);
		expect(currentQueue()[0]).toMatchObject({
			id: queued.id,
			text: 'two',
			images: ['data:image/png;base64,AAAA'],
			turnSettings: { model: 'm1' },
		});
		// The card's Edit always sends all three: they are written whole.
		editQueuedItem('session-1', queued.id, { text: 'three', images: [], turnSettings: {} });
		expect(currentQueue()[0]).toMatchObject({ text: 'three', images: [], turnSettings: {} });
		expect(editQueuedItem('session-1', 'gone', { text: 'x' })).toBe(false);
	});

	it("sends a hosted agent's edit to its host and leaves this copy alone", () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		const queue: QueuedItem[] = [
			{ id: 'h1', timestamp: 0, tabId: 'b', type: 'message', text: 'one', hostQueued: true },
		];
		seed({ liftedTo: { peer: 'box', agentId: 'host-agent', at: 1 }, executionQueue: queue });
		editMirrorQueuedItem.mockClear();

		expect(
			editQueuedItem('session-1', 'h1', { text: 'two', images: [], turnSettings: { model: 'm' } })
		).toBe(true);
		// The card holds the host item's images, so an empty list clears them, as it does locally.
		expect(editMirrorQueuedItem).toHaveBeenCalledWith('box', 'host-agent', 'h1', {
			text: 'two',
			turnSettings: { model: 'm' },
			images: [],
		});
		// No list at all (a script that only rewrites the text): the host keeps its own.
		editQueuedItem('session-1', 'h1', { text: 'two' });
		expect(editMirrorQueuedItem).toHaveBeenLastCalledWith('box', 'host-agent', 'h1', {
			text: 'two',
		});
		editQueuedItem('session-1', 'h1', {
			text: 'two',
			images: ['data:image/png;base64,AAAA'],
			turnSettings: {},
		});
		expect(editMirrorQueuedItem).toHaveBeenLastCalledWith('box', 'host-agent', 'h1', {
			text: 'two',
			turnSettings: {},
			images: ['data:image/png;base64,AAAA'],
		});
		// The host's queue update redraws the card; nothing changes here first.
		expect(currentQueue()).toEqual(queue);
	});
});

describe('mergeQueuedItemIntoAbove', () => {
	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue(null);
	});
	afterEach(() => useSettingsStore.setState({ federationHostedAgents: false }));

	it('folds the item into the message above it and returns that id', () => {
		seed();
		const first = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'one' })!;
		const second = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'two' })!;
		expect(mergeQueuedItemIntoAbove('session-1', second.id)).toBe(first.id);
		expect(currentQueue()).toHaveLength(1);
		expect(currentQueue()[0]).toMatchObject({ id: first.id, text: 'one\n\ntwo' });
	});

	it('returns null and leaves the queue alone when nothing is above it', () => {
		seed();
		const only = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'one' })!;
		expect(mergeQueuedItemIntoAbove('session-1', only.id)).toBeNull();
		expect(currentQueue()).toHaveLength(1);
		expect(mergeQueuedItemIntoAbove('missing-session', only.id)).toBeNull();
	});

	it("sends a hosted agent's merge to its host, by the same rule, and leaves this copy alone", () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		const hostItem = (id: string, tabId: string, text: string): QueuedItem => ({
			id,
			timestamp: 0,
			tabId,
			type: 'message',
			text,
			hostQueued: true,
		});
		const queue = [
			hostItem('h1', 'b', 'one'),
			hostItem('h2', 'a', 'other'),
			hostItem('h3', 'b', 'two'),
		];
		seed({ liftedTo: { peer: 'box', agentId: 'host-agent', at: 1 }, executionQueue: queue });
		mergeMirrorQueuedItem.mockClear();

		expect(mergeQueuedItemIntoAbove('session-1', 'h3')).toBe('h1');
		expect(mergeMirrorQueuedItem).toHaveBeenCalledWith('box', 'host-agent', 'h3');
		// The host's queue update redraws the cards; nothing changes here first.
		expect(currentQueue()).toEqual(queue);

		mergeMirrorQueuedItem.mockClear();
		expect(mergeQueuedItemIntoAbove('session-1', 'h1')).toBeNull();
		expect(mergeMirrorQueuedItem).not.toHaveBeenCalled();
	});
});

describe('reorderQueuedItems / moveQueuedItem', () => {
	afterEach(() => useSettingsStore.setState({ federationHostedAgents: false }));

	const queued = (id: string, tabId: string, hostQueued?: boolean): QueuedItem => ({
		id,
		timestamp: 0,
		tabId,
		type: 'message',
		text: id,
		...(hostQueued ? { hostQueued } : {}),
	});

	it('moves within a tab and keeps the other tabs in their slots', () => {
		seed({ executionQueue: [queued('a1', 'a'), queued('x', 'b'), queued('a2', 'a')] });
		expect(reorderQueuedItems('session-1', 1, 0, 'a')).toBe(true);
		expect(currentQueue().map((i) => i.id)).toEqual(['a2', 'x', 'a1']);
		// By id, as the CLI and a client's hosted card reach this desktop.
		expect(moveQueuedItem('session-1', 'a1', 0)).toBe(true);
		expect(currentQueue().map((i) => i.id)).toEqual(['a1', 'a2', 'x']);
		// Already there, out of range, or gone.
		expect(moveQueuedItem('session-1', 'a1', 0)).toBe(true);
		expect(moveQueuedItem('session-1', 'a1', 5)).toBe(false);
		expect(moveQueuedItem('session-1', 'gone', 0)).toBe(false);
	});

	// The same drag reorders the same cards in every mode. A hosted agent's waiting messages are
	// its host's, so the move is made there, counted in the host's own queue.
	it.each(AGENT_MODES)('%s: dragging a waiting message onto another moves it there', (mode) => {
		useSettingsStore.setState({ federationHostedAgents: true });
		const isHost = mode === 'hosted';
		const queue = [queued('m1', 'a', isHost), queued('mx', 'b', isHost), queued('m2', 'a', isHost)];
		seed({ ...agentModeFields(mode), executionQueue: queue });
		moveMirrorQueuedItem.mockClear();

		expect(reorderQueuedItems('session-1', 1, 0, 'a')).toBe(true);
		if (isHost) {
			expect(moveMirrorQueuedItem).toHaveBeenCalledExactlyOnceWith('box', 'h1', 'm2', 0, 'a');
			// The host's queue update redraws the list; nothing changes here first.
			expect(currentQueue()).toEqual(queue);
		} else {
			expect(moveMirrorQueuedItem).not.toHaveBeenCalled();
			expect(currentQueue().map((i) => i.id)).toEqual(['m2', 'mx', 'm1']);
		}
	});

	it("sends a hosted agent's move to its host, counted in the host's own queue", () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		const queue = [queued('h1', 'a', true), queued('hx', 'b', true), queued('h2', 'a', true)];
		seed({ liftedTo: { peer: 'box', agentId: 'host-agent', at: 1 }, executionQueue: queue });
		moveMirrorQueuedItem.mockClear();

		// The Execution Queue's whole-queue indices: h2 onto hx's place is host index 1.
		expect(reorderQueuedItems('session-1', 2, 1)).toBe(true);
		expect(moveMirrorQueuedItem).toHaveBeenLastCalledWith('box', 'host-agent', 'h2', 1, undefined);
	});

	// Turns go to the host as they are queued, so the only cards this machine holds for a hosted
	// agent are sends the host refused, held until Resume sends them to the end of its line. They
	// move among themselves; a move between the two lines is refused, and says so.
	it('hosted: held cards move among themselves, and a move across the host line is refused aloud', () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		useNotificationStore.setState({ toasts: [] });
		const held = (id: string) => ({ ...queued(id, 'a'), paused: true });
		const queue = [held('l1'), queued('h1', 'a', true), held('l2')];
		seed({ liftedTo: { peer: 'box', agentId: 'host-agent', at: 1 }, executionQueue: queue });
		moveMirrorQueuedItem.mockClear();

		expect(reorderQueuedItems('session-1', 0, 1, 'a')).toBe(false);
		expect(reorderQueuedItems('session-1', 1, 2, 'a')).toBe(false);
		expect(moveMirrorQueuedItem).not.toHaveBeenCalled();
		expect(currentQueue()).toEqual(queue);
		const toasts = useNotificationStore.getState().toasts;
		expect(toasts).toHaveLength(2);
		expect(toasts[0]).toMatchObject({ title: 'Cannot move it there' });
		expect(toasts[0].message).toContain('box');

		// With in-app toasts off, the refused drag still says why: a Center Flash.
		const toastSeconds = useNotificationStore.getState().config.defaultDuration;
		useNotificationStore.getState().setDefaultDuration(-1);
		expect(reorderQueuedItems('session-1', 0, 1, 'a')).toBe(false);
		expect(useCenterFlashStore.getState().active).toMatchObject({
			message: 'Cannot move it there',
		});
		dismissCenterFlash();
		useNotificationStore.getState().setDefaultDuration(toastSeconds);

		expect(reorderQueuedItems('session-1', 2, 0, 'a')).toBe(true);
		expect(currentQueue().map((i) => i.id)).toEqual(['l2', 'l1', 'h1']);
		expect(moveMirrorQueuedItem).not.toHaveBeenCalled();
	});
});

describe('sendQueuedItemNow', () => {
	afterEach(() => useSettingsStore.setState({ federationHostedAgents: false }));

	it("sends a hosted agent's Force Send to its host by the same rule", () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		const host: QueuedItem = {
			id: 'h1',
			timestamp: 0,
			tabId: 'b',
			type: 'message',
			text: 'hi',
			hostQueued: true,
		};
		seed({ liftedTo: { peer: 'box', agentId: 'host-agent', at: 1 }, executionQueue: [host] });
		sendMirrorQueuedItemNow.mockClear();
		const dispatch = vi.fn().mockResolvedValue(true);

		expect(sendQueuedItemNow('session-1', 'h1', dispatch)).toBe(true);
		expect(sendMirrorQueuedItemNow).toHaveBeenCalledWith('box', 'host-agent', 'h1');
		// The host runs it; this copy does not.
		expect(dispatch).not.toHaveBeenCalled();
		expect(currentQueue()).toEqual([host]);

		// Its tab mid-turn: refused here as a local Force Send is.
		useSessionStore.setState({
			sessions: useSessionStore.getState().sessions.map((s) => ({
				...s,
				aiTabs: s.aiTabs.map((t) => (t.id === 'b' ? { ...t, state: 'busy' as const } : t)),
			})),
		});
		expect(sendQueuedItemNow('session-1', 'h1', dispatch)).toBe(false);
		expect(sendMirrorQueuedItemNow).toHaveBeenCalledTimes(1);
	});

	it('keeps technical admission held across user resume and force send', () => {
		const held = {
			id: 'held',
			timestamp: 0,
			tabId: 'b',
			type: 'message' as const,
			text: 'hi',
			paused: true,
			pendingAdmissionId: 'dispatch-1',
		};
		seed({ executionQueue: [held] });
		const dispatch = vi.fn().mockResolvedValue(true);
		expect(setQueuedItemPaused('session-1', held.id, false)).toBe(true);
		expect(currentQueue()[0]).toMatchObject({ pendingAdmissionId: 'dispatch-1' });
		expect(sendQueuedItemNow('session-1', held.id, dispatch)).toBe(false);
		expect(dispatch).not.toHaveBeenCalled();
		expect(currentQueue()).toHaveLength(1);
	});
	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue(null);
	});

	function setTabState(tabId: string, state: 'idle' | 'busy') {
		useSessionStore.setState({
			sessions: useSessionStore.getState().sessions.map((s) => ({
				...s,
				aiTabs: s.aiTabs.map((t) => (t.id === tabId ? { ...t, state } : t)),
			})),
		});
	}

	// F11: Force Send on a queued card (and `dispatch --force` of a slash command) must
	// not start a turn on an agent coming home from a host: main refuses it and the
	// prompt would be lost. The item stays queued for the drain.
	it('leaves the item queued while its agent is coming home from a host', () => {
		useSettingsStore.setState({ federationHostedAgents: false } as any);
		seed({ liftedTo: { peer: 'build-box', agentId: 'host-1', at: 1 } } as any);
		const item = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'hi' })!;
		const dispatch = vi.fn().mockResolvedValue(true);

		expect(sendQueuedItemNow('session-1', item.id, dispatch)).toBe(false);
		expect(dispatch).not.toHaveBeenCalled();
		expect(currentQueue()).toHaveLength(1);
	});

	it('dequeues the item, marks its tab running, and dispatches it', () => {
		seed();
		const item = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'hi' })!;
		const dispatch = vi.fn().mockResolvedValue(true);

		expect(sendQueuedItemNow('session-1', item.id, dispatch)).toBe(true);
		expect(currentQueue()).toEqual([]);
		const target = useSessionStore.getState().sessions[0].aiTabs[1];
		expect(target.state).toBe('busy');
		expect(target.logs.at(-1)).toMatchObject({ source: 'user', text: 'hi', queuedItemId: item.id });
		expect(dispatch).toHaveBeenCalledWith('session-1', item);
	});

	it('never runs over a turn already in flight on the same tab', () => {
		seed();
		const item = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'hi' })!;
		setTabState('b', 'busy');
		const dispatch = vi.fn().mockResolvedValue(true);

		expect(sendQueuedItemNow('session-1', item.id, dispatch)).toBe(false);
		expect(currentQueue()).toEqual([item]);
		expect(dispatch).not.toHaveBeenCalled();
	});

	it('stamps forceParallel when another tab of the agent is mid-turn', () => {
		seed();
		const item = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'hi' })!;
		setTabState('a', 'busy');
		const dispatch = vi.fn().mockResolvedValue(true);

		sendQueuedItemNow('session-1', item.id, dispatch);
		expect(dispatch).toHaveBeenCalledWith('session-1', { ...item, forceParallel: true });
	});

	it('leaves the item queued when nothing could run it yet', () => {
		seed();
		const item = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'hi' })!;
		// No dispatch deps are registered before the app's queue hook mounts.
		registerDispatchDepsProvider(null);
		expect(sendQueuedItemNow('session-1', item.id)).toBe(false);
		expect(currentQueue()).toEqual([item]);
	});

	it('owns a failed dispatch so it is not an unhandled rejection', async () => {
		seed();
		const item = enqueuePromptForTab({ sessionId: 'session-1', tabId: 'b', text: 'hi' })!;
		const dispatch = vi.fn().mockRejectedValue(new Error('spawn failed'));
		expect(sendQueuedItemNow('session-1', item.id, dispatch)).toBe(true);
		await Promise.resolve();
	});

	it('refuses a message held on a translation review aloud, and leaves it held', async () => {
		// A forced send went back through the same translation gate, was held again, and said
		// nothing: the card looked like a dead Force Send button.
		const held: QueuedItem = {
			id: 'held',
			timestamp: 0,
			tabId: 'b',
			type: 'message',
			text: 'hi',
			paused: true,
			translationHold: { provider: 'claude-code', reason: 'instruction-conflict: resolve it.' },
		};
		seed({ executionQueue: [held] });
		useNotificationStore.setState({ toasts: [] });
		const dispatch = vi.fn().mockResolvedValue(true);

		expect(sendQueuedItemNow('session-1', held.id, dispatch)).toBe(false);
		expect(dispatch).not.toHaveBeenCalled();
		expect(currentQueue()).toEqual([held]);
		expect(useNotificationStore.getState().toasts).toEqual([
			expect.objectContaining({
				title: 'Review the context translation first',
				message: expect.stringContaining('instruction-conflict: resolve it.'),
				clickAction: {
					kind: 'review-translation',
					sessionId: 'session-1',
					tabId: 'b',
					provider: 'claude-code',
				},
			}),
		]);
		// `maestro-cli queue send-now` asks the same rule and is refused (NOT_SENT).
		expect(await sendQueuedItemNowSettled('session-1', held.id)).toBe(false);
		expect(currentQueue()).toEqual([held]);
	});
});

it('preserves a submitted provider capture across asynchronous queueing', () => {
	seed({ customModel: 'opus' });
	const settings = {
		provider: 'codex' as const,
		model: 'gpt-frozen',
		runOn: { type: 'provider' as const },
	};
	const item = enqueuePromptForTab({
		sessionId: 'session-1',
		tabId: 'b',
		text: 'keep this capture',
		turnSettings: settings,
	});
	expect(item?.turnSettings).toBe(settings);
});

describe('readQueuedTurn', () => {
	const log = (id: string, source: LogEntry['source'], text: string, extra = {}): LogEntry => ({
		id,
		timestamp: 1,
		source,
		text,
		...extra,
	});

	beforeEach(() => {
		useRetryStore.setState({ retries: {} });
	});

	it('is queued while the item waits, and held while a recovery parks it', () => {
		const session = seed({
			executionQueue: [{ id: 'item-1', timestamp: 1, tabId: 'a', type: 'message', text: 'x' }],
		});
		expect(readQueuedTurn(session, 'a', 'item-1')).toEqual({ phase: 'queued' });

		useRetryStore.setState({
			retries: { 'session-1:a': { heldItemId: 'item-1' } as never },
		});
		expect(readQueuedTurn(session, 'a', 'item-1')).toEqual({ phase: 'held' });
	});

	it('is gone without the agent or the tab', () => {
		expect(readQueuedTurn(undefined, 'a', 'item-1')).toEqual({ phase: 'gone' });
		expect(readQueuedTurn(seed(), 'missing', 'item-1')).toEqual({ phase: 'gone' });
	});

	it('is starting with a busy tab and no card, unseen with an idle one', () => {
		const busy = seed({ aiTabs: [createMockAITab({ id: 'a', state: 'busy' })] });
		expect(readQueuedTurn(busy, 'a', 'item-1').phase).toBe('starting');
		const idle = seed({ aiTabs: [createMockAITab({ id: 'a', state: 'idle' })] });
		expect(readQueuedTurn(idle, 'a', 'item-1').phase).toBe('unseen');
	});

	it("returns the turn's logs, up to the next message sent to the tab", () => {
		const logs = [
			log('old', 'stdout', 'earlier answer'),
			log('card', 'user', 'question', { queuedItemId: 'item-1' }),
			log('r1', 'stdout', 'the answer'),
			log('next', 'user', 'follow-up'),
			log('r2', 'stdout', 'another answer'),
		];
		const session = seed({ aiTabs: [createMockAITab({ id: 'a', state: 'busy', logs })] });
		const state = readQueuedTurn(session, 'a', 'item-1');
		expect(state.phase).toBe('done');
		expect(state.phase === 'done' && state.logs.map((entry) => entry.id)).toEqual(['r1']);
	});

	it('is running while the tab is busy or a retry counts down, done once idle', () => {
		const logs = [log('card', 'user', 'q', { queuedItemId: 'item-1' }), log('r', 'stdout', 'a')];
		const busy = seed({ aiTabs: [createMockAITab({ id: 'a', state: 'busy', logs })] });
		expect(readQueuedTurn(busy, 'a', 'item-1').phase).toBe('running');

		const idle = seed({ aiTabs: [createMockAITab({ id: 'a', state: 'idle', logs })] });
		expect(readQueuedTurn(idle, 'a', 'item-1').phase).toBe('done');
		useRetryStore.setState({ retries: { 'session-1:a': { status: 'scheduled' } as never } });
		expect(readQueuedTurn(idle, 'a', 'item-1').phase).toBe('running');
	});

	it('follows a tab closed while it was still replying', () => {
		const logs = [log('card', 'user', 'q', { queuedItemId: 'item-1' }), log('r', 'stdout', 'a')];
		const session = seed({
			aiTabs: [],
			orphanedThinkingTabs: [createMockAITab({ id: 'a', state: 'idle', logs })],
		});
		expect(readQueuedTurn(session, 'a', 'item-1').phase).toBe('done');
	});
});

describe('settled queue actions (maestro-cli queue, a hosted card reaching its host)', () => {
	it('does not acknowledge a send returned to the queue for translation review', async () => {
		const queued: QueuedItem = {
			id: 'held',
			timestamp: 0,
			tabId: 'b',
			type: 'message',
			text: 'continue',
		};
		seed({ executionQueue: [queued] });
		registerDispatchDepsProvider(() => ({}) as never);
		let finish!: () => void;
		const dispatch = vi
			.spyOn(useAgentStore.getState(), 'processQueuedItem')
			.mockImplementation(async () => {
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
				useSessionStore.getState().setSessions((sessions) =>
					sessions.map((session) => ({
						...session,
						executionQueue: [
							{
								...queued,
								paused: true,
							},
						],
					}))
				);
				return false;
			});
		try {
			let settled = false;
			const result = sendQueuedItemNowSettled('session-1', queued.id).then((sent) => {
				settled = true;
				return sent;
			});
			await Promise.resolve();
			expect(settled).toBe(false);
			finish();
			expect(await result).toBe(false);
			expect(currentQueue()).toEqual([{ ...queued, paused: true }]);
		} finally {
			dispatch.mockRestore();
			registerDispatchDepsProvider(null);
		}
	});

	const hostMocks = [
		mergeMirrorQueuedItem,
		editMirrorQueuedItem,
		moveMirrorQueuedItem,
		sendMirrorQueuedItemNow,
		removeMirrorQueuedItem,
		setMirrorQueuedItemPaused,
	];
	afterEach(() =>
		useSettingsStore.setState({ federationHostedAgents: false, forcedParallelExecution: false })
	);
	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue(null);
		for (const mock of hostMocks) mock.mockClear();
	});

	function seedMode(mode: (typeof AGENT_MODES)[number]) {
		useSettingsStore.setState({ federationHostedAgents: true });
		const hostQueued = mode === 'hosted' ? { hostQueued: true } : {};
		const queue: QueuedItem[] = ['q1', 'q2', 'q3'].map((id) => ({
			id,
			timestamp: 0,
			tabId: 'b',
			type: 'message',
			text: id,
			...hostQueued,
		}));
		seed({ ...agentModeFields(mode), executionQueue: queue });
	}

	async function runAll() {
		return [
			await editQueuedItemSettled('session-1', 'q1', { text: 'edited' }),
			await mergeQueuedItemIntoAboveSettled('session-1', 'q2'),
			await moveQueuedItemSettled('session-1', 'q3', 0),
			await setQueuedItemPausedSettled('session-1', 'q1', true),
			await removeQueuedItemSettled('session-1', 'q3'),
		];
	}

	it('answers the same in every mode once the action is done', async () => {
		const answers = [];
		for (const mode of AGENT_MODES) {
			seedMode(mode);
			answers.push(await runAll());
		}
		// Local and SSH act here; hosted waits for its host, which said yes.
		expect(answers[0]).toEqual([true, 'q1', true, true, true]);
		expect(answers[1]).toEqual(answers[0]);
		expect(answers[2]).toEqual(answers[0]);
		expect(editMirrorQueuedItem).toHaveBeenCalledWith('box', 'h1', 'q1', { text: 'edited' });
		expect(moveMirrorQueuedItem).toHaveBeenCalledWith('box', 'h1', 'q3', 0, undefined);
	});

	it('keeps the source a message froze through a wire edit, until the edit names the provider', async () => {
		seedMode('local');
		const source = { type: 'source' as const, endpointId: 'ep-ollama', model: 'qwen3:latest' };
		const frozen = { provider: 'claude-code' as const, model: 'opus', runOn: source };
		useSessionStore.setState((state) => ({
			sessions: state.sessions.map((s) => ({
				...s,
				executionQueue: s.executionQueue.map((i) => ({ ...i, turnSettings: frozen })),
			})),
		}));

		await editQueuedItemSettled('session-1', 'q1', {
			text: 'edited',
			turnSettings: { model: 'opus' },
		});
		expect(currentQueue()[0]).toMatchObject({ text: 'edited', turnSettings: frozen });

		await editQueuedItemSettled('session-1', 'q1', {
			text: 'edited',
			turnSettings: { model: 'sonnet', runOn: { type: 'provider' } },
		});
		expect(currentQueue()[0].turnSettings).toMatchObject({
			provider: 'claude-code',
			model: 'sonnet',
			runOn: { type: 'provider' },
		});
	});

	it("reports a hosted host's refusal instead of a false success", async () => {
		seedMode('hosted');
		for (const mock of hostMocks) {
			if (mock !== sendMirrorQueuedItemNow) mock.mockResolvedValueOnce(false);
		}
		expect(await runAll()).toEqual([false, null, false, false, false]);
	});

	it('reports the message the host merged into, not the one this machine saw above', async () => {
		seedMode('hosted');
		mergeMirrorQueuedItem.mockResolvedValueOnce('q0' as never);
		expect(await mergeQueuedItemIntoAboveSettled('session-1', 'q2')).toBe('q0');
		// A host that merged but named no target: the message above here is the answer.
		mergeMirrorQueuedItem.mockResolvedValueOnce(true);
		expect(await mergeQueuedItemIntoAboveSettled('session-1', 'q2')).toBe('q1');
	});

	it('fails with the reason when the host does not answer', async () => {
		seedMode('hosted');
		editMirrorQueuedItem.mockResolvedValueOnce(null);
		await expect(editQueuedItemSettled('session-1', 'q1', { text: 'x' })).rejects.toThrow(
			/did not answer/
		);
	});

	it('Send Now keeps the Forced Parallel Execution gate in every mode', async () => {
		for (const mode of AGENT_MODES) {
			seedMode(mode);
			useSessionStore.setState({
				sessions: useSessionStore.getState().sessions.map((s) => ({
					...s,
					aiTabs: s.aiTabs.map((t) => (t.id === 'a' ? { ...t, state: 'busy' as const } : t)),
				})),
			});
			useSettingsStore.setState({ forcedParallelExecution: false });
			expect(await sendQueuedItemNowSettled('session-1', 'q1'), mode).toBe(false);
			expect(
				currentQueue().map((i) => i.id),
				mode
			).toEqual(['q1', 'q2', 'q3']);
		}
		expect(sendMirrorQueuedItemNow).not.toHaveBeenCalled();

		useSettingsStore.setState({ forcedParallelExecution: true });
		expect(await sendQueuedItemNowSettled('session-1', 'q1')).toBe(true);
		expect(sendMirrorQueuedItemNow).toHaveBeenCalledWith('box', 'h1', 'q1');
	});
});

describe('Grok command ownership receipts', () => {
	const commandOptions = {
		sessionId: 'session-1',
		tabId: 'b',
		text: '/review raw',
		slashCommand: true,
	};
	const providerConfig = {
		customPath: '/fixtures/bin/grok',
		customEnvVars: { GROK_HOME: '/fixtures/a' },
	};
	const remote = {
		id: 'remote-a',
		name: 'Fixture',
		host: 'a.invalid',
		port: 22,
		username: 'fixture',
		privateKeyPath: '',
		enabled: true,
	};

	beforeEach(() => {
		resetStores(useSessionStore, useSettingsStore);
		vi.stubGlobal('crypto', webcrypto);
		vi.mocked(window.maestro.agents.getConfig).mockReset().mockResolvedValue(providerConfig);
		vi.mocked(window.maestro.settings.get).mockReset().mockResolvedValue({});
		vi.mocked(window.maestro.sshRemote.getConfigs)
			.mockReset()
			.mockResolvedValue({ success: true, configs: [remote] });
		seed({ toolType: 'grok', sessionSshRemoteConfig: { enabled: true, remoteId: remote.id } });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		resetStores(useSessionStore, useSettingsStore);
	});

	it.each([
		['account', { customEnvVars: { GROK_HOME: '/fixtures/b' } }],
		['cwd', { cwd: '/fixtures/other' }],
		['executable', { customPath: '/fixtures/other/grok' }],
		['provider', { toolType: 'codex' }],
		['host', { sessionSshRemoteConfig: { enabled: true, remoteId: 'remote-b' } }],
		['removed tab', { aiTabs: [createMockAITab({ id: 'a' })], activeTabId: 'a' }],
		['native identity', { aiTabs: [createMockAITab({ id: 'b', agentSessionId: 'other-native' })] }],
		['permission', { aiTabs: [createMockAITab({ id: 'b', permissionMode: 'readonly' })] }],
	] as [string, Partial<Session>][])(
		'refuses a queued %s change without retargeting',
		async (_label, patch) => {
			const item = enqueuePromptForTab(commandOptions)!;
			await expect(getQueuedCommandScopeRefusal('session-1', item)).resolves.toBeUndefined();
			useSessionStore.getState().updateSession('session-1', patch);
			expect(getQueuedCommandSelectionRefusal('session-1', item)).toContain('ownership');
			await expect(getQueuedCommandSpawnSelection('session-1', item)).resolves.toBeNull();
			expect(currentQueue()).toEqual([item]);
			expect(item.tabId).toBe('b');
		}
	);

	it.each(['spread', 'cloned scope', 'persisted', 'changed id', 'legacy'] as const)(
		'accepts only retained receipt identity: %s',
		async (kind) => {
			const item = enqueuePromptForTab(commandOptions)!;
			await expect(getQueuedCommandScopeRefusal('session-1', item)).resolves.toBeUndefined();
			const copy: QueuedItem =
				kind === 'persisted' ? JSON.parse(JSON.stringify(item)) : { ...item };
			if (kind === 'cloned scope') copy.commandScope = { ...item.commandScope! };
			if (kind === 'changed id') copy.id = 'another-item';
			if (kind === 'legacy') delete copy.commandScope;
			const refusal = await getQueuedCommandScopeRefusal('session-1', copy);
			if (kind === 'spread') expect(refusal).toBeUndefined();
			else expect(refusal).toContain('ownership');
		}
	);

	it.each([
		[
			'inherited account',
			{ ...providerConfig, customEnvVars: { GROK_HOME: '/fixtures/b' } },
			{},
			remote,
		],
		['executable', { ...providerConfig, customPath: '/fixtures/other/grok' }, {}, remote],
		['arguments', { ...providerConfig, customArgs: '--fixture' }, {}, remote],
		['absent environment', { customPath: providerConfig.customPath }, {}, remote],
		['empty environment', { ...providerConfig, customEnvVars: {} }, {}, remote],
		['blank environment', { ...providerConfig, customEnvVars: { GROK_HOME: ' ' } }, {}, remote],
		['global environment', providerConfig, { GROK_HOME: '/fixtures/b' }, remote],
		['same-ID host', providerConfig, {}, { ...remote, host: 'b.invalid' }],
		[
			'remote environment',
			providerConfig,
			{},
			{ ...remote, remoteEnv: { GROK_HOME: '/fixtures/b' } },
		],
	] as const)(
		'refuses changed %s and forwards only the original fingerprint',
		async (_label, config, env, endpoint) => {
			const item = enqueuePromptForTab(commandOptions)!;
			const captured = await getQueuedCommandSpawnSelection('session-1', item);
			expect(captured).toMatch(/^grok-spawn-selection-v1:[a-f0-9]{64}$/);
			vi.mocked(window.maestro.agents.getConfig).mockResolvedValue(config);
			vi.mocked(window.maestro.settings.get).mockResolvedValue(env);
			vi.mocked(window.maestro.sshRemote.getConfigs).mockResolvedValue({
				success: true,
				configs: [endpoint],
			});
			await expect(getQueuedCommandScopeRefusal('session-1', item)).resolves.toContain(
				'configuration'
			);
			await expect(getQueuedCommandSpawnSelection('session-1', item)).resolves.toBe(captured);
			expect(currentQueue()).toEqual([item]);
		}
	);

	it('matches main hashing while ignoring key order, model/effort and remote display changes', async () => {
		const config = {
			...providerConfig,
			customArgs: "$& $$ $` $'",
			customEnvVars: { GROK_HOME: '/fixtures/a', EMPTY: '', BLANK: ' ' },
		};
		vi.mocked(window.maestro.agents.getConfig).mockResolvedValue(config);
		const item = enqueuePromptForTab(commandOptions)!;
		await expect(getQueuedCommandSpawnSelection('session-1', item)).resolves.toBe(
			fingerprintGrokSpawnSelection(
				{ providerConfig: config, shellEnvVars: {}, sshRemote: remote },
				sha256Hex
			)
		);
		vi.mocked(window.maestro.agents.getConfig).mockResolvedValue({
			...config,
			customEnvVars: { BLANK: ' ', EMPTY: '', GROK_HOME: '/fixtures/a' },
			model: 'other',
			effort: 'low',
		});
		vi.mocked(window.maestro.sshRemote.getConfigs).mockResolvedValue({
			success: true,
			configs: [{ ...remote, name: 'Renamed' }],
		});
		useSessionStore
			.getState()
			.updateSession('session-1', { activeTabId: 'a', customModel: 'other', customEffort: 'low' });
		await expect(getQueuedCommandScopeRefusal('session-1', item)).resolves.toBeUndefined();
		expect(item.commandScope).toEqual({ provider: 'grok' });
		expect(JSON.stringify(item)).not.toContain('/fixtures/a');
		expect(JSON.stringify(item)).not.toContain('grok-spawn-selection-v1:');
	});

	it.each([
		'missing provider',
		'invalid global env',
		'missing remote',
		'disabled remote',
		'rejected read',
	] as const)('holds unavailable evidence: %s', async (kind) => {
		if (kind === 'missing provider')
			vi.mocked(window.maestro.agents.getConfig).mockResolvedValue(undefined as never);
		if (kind === 'invalid global env')
			vi.mocked(window.maestro.settings.get).mockResolvedValue({ BAD: 7 });
		if (kind === 'missing remote')
			vi.mocked(window.maestro.sshRemote.getConfigs).mockResolvedValue({
				success: true,
				configs: [],
			});
		if (kind === 'disabled remote')
			vi.mocked(window.maestro.sshRemote.getConfigs).mockResolvedValue({
				success: true,
				configs: [{ ...remote, enabled: false }],
			});
		if (kind === 'rejected read')
			vi.mocked(window.maestro.agents.getConfig).mockRejectedValue(new Error('disconnected'));
		const item = enqueuePromptForTab(commandOptions)!;
		await expect(getQueuedCommandScopeRefusal('session-1', item)).resolves.toContain(
			'configuration'
		);
		await expect(getQueuedCommandSpawnSelection('session-1', item)).resolves.toBeNull();
	});

	it('bounds disconnected reads, clears deadlines and consumes a late rejection', async () => {
		vi.useFakeTimers();
		let rejectRead!: (reason: Error) => void;
		vi.mocked(window.maestro.agents.getConfig).mockReturnValue(
			new Promise((_, reject) => {
				rejectRead = reject;
			})
		);
		const item = enqueuePromptForTab(commandOptions)!;
		const pending = getQueuedCommandScopeRefusal('session-1', item);
		await vi.advanceTimersByTimeAsync(3_000);
		await expect(pending).resolves.toContain('configuration');
		expect(vi.getTimerCount()).toBe(0);
		rejectRead(new Error('late disconnect'));
		await Promise.resolve();
		await expect(getQueuedCommandSpawnSelection('session-1', item)).resolves.toBeNull();
	});

	it('refuses a missing Grok tab instead of borrowing the active tab', () => {
		expect(enqueuePromptForTab({ ...commandOptions, tabId: 'gone' })).toBeNull();
		expect(currentQueue()).toEqual([]);
	});
});

describe('managed queue mutation persistence', () => {
	afterEach(() => registerSessionPersistenceFlush(null));
	it.each(['remove', 'pause'] as const)(
		'flushes %s through the registered persistence owner immediately',
		async (action) => {
			const session = seed();
			const item = {
				...buildQueuedMessageItem({ session, tab: session.aiTabs[0], text: 'managed' }),
				pendingAdmissionId: 'dispatch',
			};
			seed({ executionQueue: [item] });
			const flush = vi.fn().mockResolvedValue(undefined);
			registerSessionPersistenceFlush(flush);
			if (action === 'remove') removeQueuedItem(session.id, item.id);
			else setQueuedItemPaused(session.id, item.id, true);
			expect(flush).toHaveBeenCalledOnce();
			expect(flush.mock.calls[0][0][0].executionQueue).toEqual(
				action === 'remove' ? [] : [{ ...item, paused: true }]
			);
		}
	);
});

describe('matchQueuedSlashCommand', () => {
	beforeEach(() => {
		registerDispatchDepsProvider(() => ({
			conductorProfile: '',
			customAICommands: [
				{ id: 'c1', command: '/commit', description: 'Commit and push', prompt: 'Commit it' },
			],
			speckitCommands: [],
			openspecCommands: [],
		}));
	});

	afterEach(() => {
		registerDispatchDepsProvider(null);
	});

	it('matches one of the user commands, with no arguments', () => {
		const session = seed();
		expect(matchQueuedSlashCommand(session, '  /commit ')).toEqual({
			command: '/commit',
			commandArgs: '',
			description: 'Commit and push',
		});
	});

	it('splits arguments off the command the way the composer does', () => {
		const session = seed();
		expect(matchQueuedSlashCommand(session, '/commit and tag it')).toMatchObject({
			command: '/commit',
			commandArgs: 'and tag it',
		});
	});

	it('splits at a tab or a newline as well as a space, as buildQueuedMessageItem does', () => {
		const session = seed();
		for (const text of ['/commit\tand tag it', '/commit\nand tag it']) {
			expect(matchQueuedSlashCommand(session, text), JSON.stringify(text)).toMatchObject({
				command: '/commit',
				commandArgs: 'and tag it',
			});
		}
	});

	it('matches an agent-discovered command only when it carries a prompt', () => {
		const session = seed({
			agentCommands: [
				{ command: '/review', description: 'Review', prompt: 'Review it' },
				{ command: '/compact', description: 'Compact' },
			],
		});
		expect(matchQueuedSlashCommand(session, '/review')?.command).toBe('/review');
		// A provider's own command stays a message and reaches the provider as typed.
		expect(matchQueuedSlashCommand(session, '/compact')).toBeNull();
	});

	it('is null for ordinary text, unknown commands, and before App wires the deps', () => {
		const session = seed();
		expect(matchQueuedSlashCommand(session, 'please /commit')).toBeNull();
		expect(matchQueuedSlashCommand(session, '/nope')).toBeNull();
		registerDispatchDepsProvider(null);
		expect(matchQueuedSlashCommand(session, '/commit')).toBeNull();
	});
});

describe('resolveQueuedItemEdit', () => {
	const patch = (text: string) => ({ text, images: [], turnSettings: {} });

	beforeEach(() => {
		planCrossAgentMentions.mockReset();
		planCrossAgentMentions.mockReturnValue({ suppressLocal: true });
		registerDispatchDepsProvider(() => ({
			conductorProfile: '',
			customAICommands: [{ id: 'c1', command: '/commit', description: 'Commit', prompt: 'x' }],
			speckitCommands: [],
			openspecCommands: [],
		}));
	});

	afterEach(() => {
		registerDispatchDepsProvider(null);
	});

	it('resolves a slash command and drops the mention flags', () => {
		const session = seed();
		const result = resolveQueuedItemEdit(session, 'q1', patch('/commit'));

		expect(result.slashCommand?.command).toBe('/commit');
		expect(result.crossAgent).toEqual({ crossAgentMention: false, crossAgentOnly: false });
		expect(planCrossAgentMentions).not.toHaveBeenCalled();
	});

	it('re-derives both mention flags for ordinary text', () => {
		const session = seed();
		const result = resolveQueuedItemEdit(session, 'q1', patch('@Codex do X'));

		expect(result.slashCommand).toBeUndefined();
		expect(result.crossAgent).toEqual({ crossAgentMention: true, crossAgentOnly: true });
		expect(planCrossAgentMentions).toHaveBeenCalledWith('@Codex do X', 'session-1', undefined);
	});

	it('keeps a routing the user picked when queuing the item', () => {
		const session = seed({
			executionQueue: [
				{
					id: 'q1',
					timestamp: 1,
					tabId: 'a',
					type: 'message',
					text: '@Codex do X',
					mentionRouting: 'consult-first',
				} as QueuedItem,
			],
		});
		planCrossAgentMentions.mockReturnValue({
			suppressLocal: false,
			routing: 'consult-first',
			routingSource: 'explicit',
		});

		const result = resolveQueuedItemEdit(session, 'q1', patch('@Codex do X, then Y'));

		expect(planCrossAgentMentions).toHaveBeenCalledWith(
			'@Codex do X, then Y',
			'session-1',
			'consult-first'
		);
		expect(result.crossAgent).toEqual({
			crossAgentMention: true,
			crossAgentOnly: false,
			mentionRouting: 'consult-first',
		});
	});

	it("plans the mentions without the item's Design Mode chip blocks", () => {
		const block = '```html\n<a>ping @Other</a>\n```';
		const session = seed({
			executionQueue: [
				{
					id: 'q1',
					timestamp: 1,
					tabId: 'a',
					type: 'message',
					text: `${block}\n\nask @Codex`,
					designPickPageText: [block],
				},
			],
		});

		resolveQueuedItemEdit(session, 'q1', patch(`${block}\n\nask @Codex now`));

		expect(planCrossAgentMentions).toHaveBeenCalledWith(
			'(Design Mode pick)\n\nask @Codex now',
			'session-1',
			undefined
		);
	});

	it('never plans mentions for an item queued with planMentions: false', () => {
		const session = seed({
			executionQueue: [
				{
					id: 'q1',
					timestamp: 1,
					tabId: 'a',
					type: 'message',
					text: 'page text',
					mentionsDisabled: true,
				},
			],
		});

		const result = resolveQueuedItemEdit(session, 'q1', patch('page text @Codex'));

		expect(result.crossAgent).toEqual({ crossAgentMention: false, crossAgentOnly: false });
		expect(planCrossAgentMentions).not.toHaveBeenCalled();
	});
});
