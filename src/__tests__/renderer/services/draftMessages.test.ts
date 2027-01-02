/**
 * Tests for src/renderer/services/draftMessages.ts
 *
 * The service behind the Draft Messages review and `maestro-cli drafts`. What
 * it owes both callers: list only drafts that are messages for the agent (never
 * a shell command line), read the composer's live text for the tab on screen,
 * queue each draft exactly as the composer would on Enter, and leave the
 * composers it sent from or deleted empty, including the one on screen.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../../../renderer/services/crossAgentMentions', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/crossAgentMentions')>()),
	planCrossAgentMentions: () => null,
}));

const handQueuedItemToHost = vi.hoisted(() => vi.fn());
vi.mock('../../../renderer/services/hostedQueuedTurn', () => ({ handQueuedItemToHost }));

import {
	attachStationFilesToDraft,
	collectDraftMessages,
	deleteDraftMessages,
	editDraftMessage,
	runRemoteDraftCommand,
	sendDraftMessages,
} from '../../../renderer/services/draftMessages';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useComposerInputStore } from '../../../renderer/stores/composerInputStore';
import { registerDispatchDepsProvider } from '../../../renderer/stores/retryStore';
import { clearLiveDraft, getLiveDraft, setLiveDraft } from '../../../renderer/utils/liveDraftStore';
import { createMockSession } from '../../helpers/mockSession';
import { createMockAITab } from '../../helpers/mockTab';
import type { AITab, Session, StagedDesignPick } from '../../../renderer/types';

const chip: StagedDesignPick = {
	id: 'pick-1',
	kind: 'element',
	label: 'button.cta',
	url: 'https://example.com',
	note: '',
	text: 'PAGE BLOCK',
	screenshot: 'data:image/png;base64,SHOT',
	createdAt: 0,
};

function tab(id: string, overrides: Partial<AITab> = {}): AITab {
	return createMockAITab({
		id,
		name: id.toUpperCase(),
		inputValue: '',
		stagedImages: [],
		...overrides,
	});
}

function agent(id: string, aiTabs: AITab[], overrides: Partial<Session> = {}): Session {
	return createMockSession({
		id,
		name: `Agent ${id}`,
		aiTabs,
		activeTabId: aiTabs[0]?.id,
		unifiedTabOrder: aiTabs.map((t) => ({ type: 'ai' as const, id: t.id })),
		executionQueue: [],
		state: 'idle',
		...overrides,
	});
}

function seed(...sessions: Session[]) {
	useSessionStore.setState({ sessions, activeSessionId: sessions[0]?.id ?? null });
}

const liveSession = (id: string) => useSessionStore.getState().sessions.find((s) => s.id === id)!;
const liveTab = (sessionId: string, tabId: string) =>
	liveSession(sessionId).aiTabs.find((t) => t.id === tabId)!;

beforeEach(() => {
	useComposerInputStore.setState({ aiValue: '', aiValueTabId: null, aiCommandMode: 'off' });
	for (const id of ['a', 'b', 'c', 'd', 'e', 'f']) clearLiveDraft(id);
});

it('leaves a draft unsent while a station attachment is uploading', async () => {
	seed(agent('s1', [tab('a', { inputValue: 'Review' })]));
	let finishUpload!: () => void;
	vi.mocked(window.maestro.attachments.uploadToStation).mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finishUpload = () => resolve({ paths: ['/station/report.pdf'], errors: [] });
			})
	);
	const upload = attachStationFilesToDraft({
		sessionId: 's1',
		tabId: 'a',
		files: ['/local/report.pdf'],
		placement: 'temporary',
	});
	expect(sendDraftMessages(['a'], 's1')).toEqual({ drafts: [], missing: ['a'] });
	expect(liveSession('s1').executionQueue).toEqual([]);
	finishUpload();
	await expect(upload).resolves.toMatchObject({ success: true });
	expect(liveTab('s1', 'a').inputValue).toBe('Review @/station/report.pdf ');
	expect(sendDraftMessages(['a'], 's1').drafts).toHaveLength(1);
});

describe('collectDraftMessages', () => {
	it('lists text, image-only and chip-only drafts in agent then tab order', () => {
		seed(
			agent('s1', [
				tab('a', { inputValue: 'hello' }),
				tab('b'),
				tab('c', { stagedImages: ['data:image/png;base64,A'] }),
			]),
			agent('s2', [tab('d', { stagedDesignPicks: [chip] })])
		);

		const drafts = collectDraftMessages(useSessionStore.getState().sessions);

		expect(drafts.map((d) => d.tabId)).toEqual(['a', 'c', 'd']);
		expect(drafts[0]).toMatchObject({ agentName: 'Agent s1', tabName: 'A', text: 'hello' });
		expect(drafts[1]).toMatchObject({ imageCount: 1, designPickCount: 0 });
		expect(drafts[2]).toMatchObject({ imageCount: 0, designPickCount: 1 });
	});

	it('never lists shell or AI-command drafts, hidden tabs, or wizard tabs', () => {
		seed(
			agent('s1', [
				tab('a', { inputValue: 'ls -la', commandMode: 'shell' }),
				tab('b', { inputValue: 'list big files', commandMode: 'ai' }),
				tab('c', { inputValue: 'secret', hidden: true }),
				tab('d', {
					inputValue: 'plan this',
					wizardState: { isActive: true } as AITab['wizardState'],
				}),
				tab('e', { inputValue: 'a real message' }),
			])
		);

		expect(collectDraftMessages(useSessionStore.getState().sessions).map((d) => d.tabId)).toEqual([
			'e',
		]);
	});

	it('reads the live text and command mode of the tab the composer drafts for', () => {
		seed(agent('s1', [tab('a', { inputValue: 'stale' }), tab('b', { inputValue: 'msg' })]));
		setLiveDraft('a', 'typed just now');
		useComposerInputStore.setState({ aiValue: 'typed just now', aiValueTabId: 'a' });

		const drafts = collectDraftMessages(useSessionStore.getState().sessions);
		expect(drafts.find((d) => d.tabId === 'a')?.text).toBe('typed just now');

		// The on-screen composer switched to shell mode before its flush: not a message.
		useComposerInputStore.setState({ aiCommandMode: 'shell' });
		expect(collectDraftMessages(useSessionStore.getState().sessions).map((d) => d.tabId)).toEqual([
			'b',
		]);
	});

	it('marks a draft that will queue behind a busy agent or queued work', () => {
		seed(
			agent('s1', [tab('a', { inputValue: 'x' })], { state: 'busy' }),
			agent('s2', [tab('b', { inputValue: 'y' })])
		);
		const [busy, idle] = collectDraftMessages(useSessionStore.getState().sessions);
		expect(busy.waits).toBe(true);
		expect(idle.waits).toBe(false);
	});

	it('scopes to one agent', () => {
		seed(
			agent('s1', [tab('a', { inputValue: 'x' })]),
			agent('s2', [tab('b', { inputValue: 'y' })])
		);
		expect(
			collectDraftMessages(useSessionStore.getState().sessions, 's2').map((d) => d.tabId)
		).toEqual(['b']);
	});
});

describe('sendDraftMessages', () => {
	afterEach(() => registerDispatchDepsProvider(null));

	it('queues each draft on its own tab and empties the composers it sent from', () => {
		seed(
			agent('s1', [
				tab('a', { inputValue: 'first', stagedImages: ['data:image/png;base64,A'] }),
				tab('b', { inputValue: 'second' }),
			]),
			agent('s2', [tab('c', { inputValue: 'third' })])
		);

		const outcome = sendDraftMessages(['a', 'c']);

		expect(outcome.drafts.map((d) => d.tabId)).toEqual(['a', 'c']);
		expect(outcome.missing).toEqual([]);
		expect(liveSession('s1').executionQueue).toEqual([
			expect.objectContaining({
				type: 'message',
				tabId: 'a',
				text: 'first',
				images: ['data:image/png;base64,A'],
			}),
		]);
		expect(liveSession('s2').executionQueue).toEqual([
			expect.objectContaining({ type: 'message', tabId: 'c', text: 'third' }),
		]);
		expect(liveTab('s1', 'a')).toMatchObject({ inputValue: '', stagedImages: [] });
		// Not asked for, so left alone.
		expect(liveTab('s1', 'b').inputValue).toBe('second');
	});

	it('says who sent it: a script sending an unsent draft says nothing in the name of the person', () => {
		const typed = (byPerson?: boolean) => {
			seed(agent('s1', [tab('a', { inputValue: 'Merge it' })]));
			sendDraftMessages(['a'], undefined, byPerson);
			return liveSession('s1').executionQueue[0].typed;
		};
		expect(typed()).toBeUndefined();
		expect(typed(true)).toBe(true);
	});

	it("hands each queued draft to its agent's host, as the composer does on Enter", () => {
		handQueuedItemToHost.mockClear();
		seed(
			agent('s1', [tab('a', { inputValue: 'first' })]),
			agent('s2', [tab('c', { inputValue: 'x' })])
		);

		sendDraftMessages(['a', 'c']);

		const queuedA = liveSession('s1').executionQueue[0];
		const queuedC = liveSession('s2').executionQueue[0];
		expect(handQueuedItemToHost.mock.calls).toEqual([
			['s1', queuedA.id],
			['s2', queuedC.id],
		]);
	});

	it('reports tabs that hold no sendable draft and queues nothing for them', () => {
		seed(agent('s1', [tab('a'), tab('b', { inputValue: 'ls', commandMode: 'shell' })]));

		const outcome = sendDraftMessages(['a', 'b', 'ghost']);

		expect(outcome.drafts).toEqual([]);
		expect(outcome.missing).toEqual(['a', 'b', 'ghost']);
		expect(liveSession('s1').executionQueue).toEqual([]);
		// A shell draft is never touched.
		expect(liveTab('s1', 'b').inputValue).toBe('ls');
	});

	it('expands Design Mode chips the way the composer does, and takes them off the tab', () => {
		seed(agent('s1', [tab('a', { inputValue: 'fix it', stagedDesignPicks: [chip] })]));

		sendDraftMessages(['a']);

		const [queued] = liveSession('s1').executionQueue;
		expect(queued.text).toContain('PAGE BLOCK');
		expect(queued.text).toContain('fix it');
		expect(queued.images).toEqual(['data:image/png;base64,SHOT']);
		expect(queued.designPickPageText).toEqual(['PAGE BLOCK']);
		expect(liveTab('s1', 'a').stagedDesignPicks).toEqual([]);
	});

	it("queues a draft that is one of the user's slash commands as that command", () => {
		registerDispatchDepsProvider(() => ({
			conductorProfile: '',
			customAICommands: [{ id: 'c1', command: '/commit', description: 'Commit', prompt: 'Commit' }],
			speckitCommands: [],
			openspecCommands: [],
		}));
		seed(agent('s1', [tab('a', { inputValue: '/commit the auth fix' })]));

		sendDraftMessages(['a']);

		expect(liveSession('s1').executionQueue[0]).toMatchObject({
			type: 'command',
			command: '/commit',
			commandArgs: 'the auth fix',
		});
	});

	it('sends a slash command without its attachments, which stay staged', () => {
		registerDispatchDepsProvider(() => ({
			conductorProfile: '',
			customAICommands: [{ id: 'c1', command: '/commit', description: 'Commit', prompt: 'Commit' }],
			speckitCommands: [],
			openspecCommands: [],
		}));
		const image = 'data:image/png;base64,A';
		seed(
			agent('s1', [
				tab('a', { inputValue: '/commit', stagedImages: [image], stagedDesignPicks: [chip] }),
			])
		);

		sendDraftMessages(['a']);

		const [queued] = liveSession('s1').executionQueue;
		expect(queued).toMatchObject({ type: 'command', command: '/commit' });
		expect(queued.images).toBeUndefined();
		expect(liveTab('s1', 'a')).toMatchObject({
			inputValue: '',
			stagedImages: [image],
			stagedDesignPicks: [chip],
		});
	});

	it("never queues Maestro's own commands as messages", () => {
		seed(
			agent(
				's1',
				[
					tab('a', { inputValue: '/history' }),
					tab('b', { inputValue: '/wizard plan this' }),
					tab('c', { inputValue: '/wizardry is a word' }),
				],
				{ toolType: 'claude-code' }
			)
		);

		const { missing } = sendDraftMessages(['a', 'b', 'c']);

		expect(missing).toEqual(['a', 'b']);
		expect(liveSession('s1').executionQueue.map((i) => i.text)).toEqual(['/wizardry is a word']);
		expect(liveTab('s1', 'a').inputValue).toBe('/history');
	});

	it('adds what was typed to up-arrow recall, never the expanded picks', () => {
		seed(
			agent(
				's1',
				[
					tab('a', { inputValue: ' fix it ', stagedDesignPicks: [chip] }),
					tab('b', { inputValue: 'fix it' }),
					tab('c', { stagedImages: ['data:image/png;base64,A'] }),
				],
				{ aiCommandHistory: ['older'] }
			)
		);

		sendDraftMessages(['a', 'b', 'c']);

		expect(liveSession('s1').aiCommandHistory).toEqual(['older', 'fix it']);
	});

	it('unwraps the composer escape for a literal leading !', () => {
		seed(agent('s1', [tab('a', { inputValue: '\\!important' })]));

		sendDraftMessages(['a']);

		expect(liveSession('s1').executionQueue[0].text).toBe('!important');
	});

	it('clears the on-screen composer, not just the saved draft', () => {
		seed(agent('s1', [tab('a', { inputValue: '' })]));
		setLiveDraft('a', 'on screen');
		useComposerInputStore.setState({ aiValue: 'on screen', aiValueTabId: 'a' });

		sendDraftMessages(['a']);

		expect(liveSession('s1').executionQueue[0]).toMatchObject({ text: 'on screen' });
		expect(useComposerInputStore.getState().aiValue).toBe('');
		expect(getLiveDraft('a')).toBe('');
	});
});

describe('deleteDraftMessages', () => {
	it('empties the drafts without queueing anything', () => {
		seed(
			agent('s1', [
				tab('a', { inputValue: 'gone', stagedImages: ['img'], stagedDesignPicks: [chip] }),
			])
		);
		setLiveDraft('a', 'stale live copy');

		const outcome = deleteDraftMessages(['a']);

		expect(outcome.drafts.map((d) => d.tabId)).toEqual(['a']);
		expect(liveSession('s1').executionQueue).toEqual([]);
		expect(liveTab('s1', 'a')).toMatchObject({
			inputValue: '',
			stagedImages: [],
			stagedDesignPicks: [],
		});
		// A stale live entry would keep the draft marker on the tab.
		expect(getLiveDraft('a')).toBeUndefined();
	});
});

describe('editDraftMessage', () => {
	it('replaces the text and keeps the attachments', () => {
		seed(agent('s1', [tab('a', { inputValue: 'old', stagedImages: ['img'] })]));

		const draft = editDraftMessage('a', 'new text');

		expect(draft).toMatchObject({ tabId: 'a', text: 'new text', imageCount: 1 });
		expect(liveTab('s1', 'a')).toMatchObject({ inputValue: 'new text', stagedImages: ['img'] });
	});

	it('writes the on-screen composer for the tab it drafts for', () => {
		seed(agent('s1', [tab('a', { inputValue: 'old' })]));
		useComposerInputStore.setState({ aiValue: 'old', aiValueTabId: 'a' });

		editDraftMessage('a', 'rewritten');

		expect(useComposerInputStore.getState().aiValue).toBe('rewritten');
	});

	it('returns null for a tab with no draft', () => {
		seed(agent('s1', [tab('a')]));
		expect(editDraftMessage('a', 'x')).toBeNull();
	});
});

describe('runRemoteDraftCommand', () => {
	it('lists drafts, scoped to an agent when asked', () => {
		seed(
			agent('s1', [tab('a', { inputValue: 'x' })]),
			agent('s2', [tab('b', { inputValue: 'y' })])
		);

		expect(runRemoteDraftCommand({ action: 'list' }).drafts?.map((d) => d.tabId)).toEqual([
			'a',
			'b',
		]);
		expect(
			runRemoteDraftCommand({ action: 'list', sessionId: 's2' }).drafts?.map((d) => d.tabId)
		).toEqual(['b']);
	});

	it('sends every draft of one agent for an explicit all', () => {
		seed(
			agent('s1', [tab('a', { inputValue: 'x' }), tab('b', { inputValue: 'y' })]),
			agent('s2', [tab('c', { inputValue: 'z' })])
		);

		const result = runRemoteDraftCommand({ action: 'send', sessionId: 's1', all: true });

		expect(result.success).toBe(true);
		expect(result.drafts?.map((d) => d.tabId)).toEqual(['a', 'b']);
		expect(liveSession('s2').executionQueue).toEqual([]);
	});

	it('refuses a send that names nothing', () => {
		seed(agent('s1', [tab('a', { inputValue: 'x' })]));
		expect(runRemoteDraftCommand({ action: 'send' })).toMatchObject({ success: false });
		expect(liveSession('s1').executionQueue).toEqual([]);
	});

	it('scopes named tabs to the request agent and reports the rest missing', () => {
		seed(
			agent('s1', [tab('a', { inputValue: 'x' })]),
			agent('s2', [tab('b', { inputValue: 'y' })])
		);

		const result = runRemoteDraftCommand({ action: 'delete', sessionId: 's1', tabIds: ['a', 'b'] });

		expect(result.drafts?.map((d) => d.tabId)).toEqual(['a']);
		expect(result.missing).toEqual(['b']);
		expect(liveTab('s2', 'b').inputValue).toBe('y');
	});

	it('edits one draft and answers a miss as a failure', () => {
		seed(agent('s1', [tab('a', { inputValue: 'x' })]));
		expect(runRemoteDraftCommand({ action: 'edit', tabIds: ['a'], text: 'y' })).toMatchObject({
			success: true,
			drafts: [expect.objectContaining({ text: 'y' })],
		});
		expect(runRemoteDraftCommand({ action: 'edit', tabIds: ['zz'], text: 'y' })).toMatchObject({
			success: false,
		});
	});
});
