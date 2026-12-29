/**
 * @file quickChatEngineDaily.test.ts
 * @description Quick Chat's Daily tab mode in the engine: which tab a message
 * goes to (the day's tab, open, reopened, or created), and what happens when
 * the local day changes under a chat (roll over when the tab is idle, ask with
 * the new-day banner when it is not, never ask twice).
 *
 * The clock is faked (Date only, so the queue's timers still run). Times are
 * built as local wall-clock times, so the day names match in any zone; the
 * DST and zone-specific cases live in quickChatDaily.test.ts.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createMockAITab, createMockSession } from '../../helpers';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useAgentStore } from '../../../renderer/stores/agentStore';
import { registerDispatchDepsProvider } from '../../../renderer/stores/retryStore';
import {
	buildQuickChatSnapshot,
	resetQuickChatEngineForTests,
	runQuickChatCommand,
} from '../../../renderer/services/quickChatEngine';
import {
	DEFAULT_QUICK_CHAT_SETTINGS,
	summarizeQuickChatRecent,
	upsertQuickChatRecent,
	type QuickChatMessage,
	type QuickChatRecent,
} from '../../../shared/quickChat';
import { quickChatDailyTabName } from '../../../shared/quickChatDaily';
import type { AITab, ClosedTabEntry, Session } from '../../../renderer/types';

vi.mock('../../../renderer/services/agentNavigation', () => ({ jumpToAgent: vi.fn() }));
vi.mock('../../../renderer/services/quickChatRouter', () => ({
	routeQuickChatMessage: vi.fn(),
	reopenClosedConversation: vi.fn(),
	askRoutingModel: vi.fn(async () => null),
	FOLLOW_UP_MODEL_TIMEOUT_MS: 8_000,
}));
import { routeQuickChatMessage } from '../../../renderer/services/quickChatRouter';
vi.mock('../../../renderer/services/tabAutoNaming', async (original) => ({
	...(await original<typeof import('../../../renderer/services/tabAutoNaming')>()),
	requestTabAutoName: vi.fn(),
}));
import { requestTabAutoName } from '../../../renderer/services/tabAutoNaming';

/** A local wall-clock time. */
const at = (y: number, m: number, d: number, h = 0, min = 0) =>
	new Date(y, m - 1, d, h, min).getTime();

function agent(id: string, tabs: AITab[] = []): Session {
	const mainTab = createMockAITab({ id: `${id}-main`, name: 'Main' });
	const aiTabs = [mainTab, ...tabs];
	return createMockSession({
		id,
		name: `Agent ${id}`,
		aiTabs,
		activeTabId: mainTab.id,
		unifiedTabOrder: aiTabs.map((t) => ({ type: 'ai' as const, id: t.id })),
		executionQueue: [],
	});
}

const session = () => useSessionStore.getState().sessions.find((s) => s.id === 'a')!;
const tabNamed = (name: string) => session().aiTabs.filter((t) => t.name === name);
const sent = (messages: QuickChatMessage[] = buildQuickChatSnapshot().messages) =>
	messages.filter((m) => m.role === 'user');

function patchTab(tabId: string, patch: (tab: AITab) => Partial<AITab>): void {
	useSessionStore.setState({
		sessions: useSessionStore
			.getState()
			.sessions.map((s) =>
				s.id === 'a'
					? { ...s, aiTabs: s.aiTabs.map((t) => (t.id === tabId ? { ...t, ...patch(t) } : t)) }
					: s
			),
	});
}

/** The agent answers in a tab now, and its turn ends. Waits for the turn to start first. */
async function reply(tabId: string): Promise<void> {
	await vi.waitFor(() => expect(session().aiTabs.find((t) => t.id === tabId)?.state).toBe('busy'), {
		interval: 5,
	});
	patchTab(tabId, (t) => ({
		state: 'idle',
		thinkingStartTime: undefined,
		logs: [
			...t.logs,
			{ id: `out-${t.logs.length}`, timestamp: Date.now(), source: 'stdout', text: 'ok' },
		],
	}));
}

async function send(text: string) {
	const result = await runQuickChatCommand({ type: 'send', text });
	await vi.waitFor(() => expect(sent().at(-1)?.route?.status).not.toBe('searching'), {
		interval: 5,
	});
	return { result, route: sent().at(-1)!.route! };
}

beforeEach(() => {
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(at(2026, 12, 9, 10, 0));
	resetQuickChatEngineForTests();
	useSessionStore.setState({ sessions: [agent('a')], activeSessionId: 'a' });
	useSettingsStore.setState({
		quickChatSettings: { ...DEFAULT_QUICK_CHAT_SETTINGS, defaultTab: 'daily', persistent: false },
		defaultSaveToHistory: true,
		automaticTabNamingEnabled: true,
		primaryAgentId: null,
	});
	registerDispatchDepsProvider(() => ({
		conductorProfile: '',
		customAICommands: [],
		speckitCommands: [],
		openspecCommands: [],
	}));
	useAgentStore.setState({ processQueuedItem: vi.fn().mockResolvedValue(true) });
	(window.maestro.process as { interrupt?: unknown }).interrupt = vi.fn().mockResolvedValue(true);
	vi.mocked(requestTabAutoName).mockClear();
	vi.mocked(routeQuickChatMessage).mockReset().mockResolvedValue({ kind: 'new' });
});

afterEach(() => {
	registerDispatchDepsProvider(null);
	vi.useRealTimers();
});

describe('the day tab', () => {
	it("creates today's tab hidden and named, and never deletes it", async () => {
		expect(buildQuickChatSnapshot().next).toEqual({
			kind: 'daily',
			name: 'Quick Chat 2026-12-09',
		});
		const { route } = await send('hello');
		const [daily] = tabNamed('Quick Chat 2026-12-09');
		expect(route.tabId).toBe(daily.id);
		expect(route.origin).toBe('new');
		// No chip in the tab strip: the user did not ask for one.
		expect(daily.hidden).toBe(true);
		expect(daily.quickChat).toBe(true);
		expect(daily.saveToHistory).toBe(true);
		// Its name is the day: never handed to the namer.
		expect(requestTabAutoName).not.toHaveBeenCalled();
		// Not routed: the day decides.
		expect(routeQuickChatMessage).not.toHaveBeenCalled();
		await reply(daily.id);
		// Starting the next chat does not delete it: the chat does not own it.
		await runQuickChatCommand({ type: 'new' });
		expect(tabNamed('Quick Chat 2026-12-09')).toHaveLength(1);
		// And the next chat finds it, hidden as it is.
		await runQuickChatCommand({ type: 'setTab', choice: { kind: 'daily' } });
		expect((await send('again')).route.tabId).toBe(daily.id);
		expect(tabNamed('Quick Chat 2026-12-09')).toHaveLength(1);
	});

	it("shows the day's tab only when asked: keep shows it, un-keep hides it", async () => {
		const { route } = await send('hello');
		const daily = () => session().aiTabs.find((t) => t.id === route.tabId)!;
		expect(buildQuickChatSnapshot().persistent).toBe(false);
		const kept = await runQuickChatCommand({ type: 'setPersistent', persistent: true });
		expect(kept.snapshot.persistent).toBe(true);
		expect(daily()).toMatchObject({ hidden: false, saveToHistory: true });
		const hidden = await runQuickChatCommand({ type: 'setPersistent', persistent: false });
		expect(hidden.snapshot.persistent).toBe(false);
		expect(daily()).toMatchObject({ hidden: true, saveToHistory: true });
	});

	it("shows the day's tab when the user opens it, and leaves it shown for the next chat", async () => {
		const { route } = await send('hello');
		await runQuickChatCommand({ type: 'reveal' });
		expect(tabNamed('Quick Chat 2026-12-09')[0].hidden).toBe(false);
		await reply(route.tabId!);
		await runQuickChatCommand({ type: 'new' });
		await runQuickChatCommand({ type: 'setTab', choice: { kind: 'daily' } });
		expect((await send('again')).route.tabId).toBe(route.tabId);
		expect(tabNamed('Quick Chat 2026-12-09')[0].hidden).toBe(false);
	});

	it('creates a visible tab when new chats are kept as tabs', async () => {
		useSettingsStore.setState({
			quickChatSettings: { ...DEFAULT_QUICK_CHAT_SETTINGS, defaultTab: 'daily', persistent: true },
		});
		await send('hello');
		expect(tabNamed('Quick Chat 2026-12-09')[0].hidden).toBe(false);
	});

	it("sends a new chat to today's open tab instead of making a second one", async () => {
		const existing = createMockAITab({ id: 'today', name: 'Quick Chat 2026-12-09' });
		useSessionStore.setState({ sessions: [agent('a', [existing])] });
		const { route } = await send('hello');
		expect(route.tabId).toBe('today');
		expect(tabNamed('Quick Chat 2026-12-09')).toHaveLength(1);
	});

	it("reopens today's closed tab before creating a duplicate", async () => {
		const closedTab = createMockAITab({ id: 'closed-today', name: 'Quick Chat 2026-12-09' });
		const entry: ClosedTabEntry = { type: 'ai', tab: closedTab, unifiedIndex: 1, closedAt: 1 };
		useSessionStore.setState({
			sessions: [{ ...agent('a'), unifiedClosedTabHistory: [entry] }],
		});
		const { route } = await send('hello again');
		expect(route.origin).toBe('reopened');
		const open = tabNamed('Quick Chat 2026-12-09');
		expect(open).toHaveLength(1);
		expect(route.tabId).toBe(open[0].id);
		expect(session().unifiedClosedTabHistory).toHaveLength(0);
		// Reopened in the background: the agent's view stays where it was.
		expect(session().activeTabId).toBe('a-main');
		// And without its chip, which the user closed.
		expect(open[0]).toMatchObject({ hidden: true, quickChat: true });
	});

	it("runs beside the day's tab while it is mid-reply, and keeps the chat in it", async () => {
		const { route: first } = await send('one');
		const { route: second } = await send('two');
		expect(second).toMatchObject({ status: 'running', parallel: true });
		expect(second.tabId).not.toBe(first.tabId);

		await vi.waitFor(() =>
			expect(buildQuickChatSnapshot().next).toMatchObject({ tabId: first.tabId })
		);
		expect(buildQuickChatSnapshot().tabs.map((t) => t.id)).toContain(first.tabId);
		// One tab per day, whatever runs beside it.
		expect(tabNamed(quickChatDailyTabName(Date.now()))).toHaveLength(1);
	});

	it('lets a tab the user picks win over the day', async () => {
		await runQuickChatCommand({ type: 'setTab', choice: { kind: 'tab', tabId: 'a-main' } });
		const { route } = await send('hello');
		expect(route.tabId).toBe('a-main');
		expect(tabNamed('Quick Chat 2026-12-09')).toHaveLength(0);
	});
});

describe("yesterday's tab", () => {
	const YESTERDAY = { kind: 'daily', day: '2026-12-08' } as const;

	it('is offered only while it is open or can be reopened', () => {
		expect(buildQuickChatSnapshot().yesterdayTab).toBeNull();
		const closedTab = createMockAITab({ id: 'closed-8th', name: 'Quick Chat 2026-12-08' });
		const entry: ClosedTabEntry = { type: 'ai', tab: closedTab, unifiedIndex: 1, closedAt: 1 };
		useSessionStore.setState({ sessions: [{ ...agent('a'), unifiedClosedTabHistory: [entry] }] });
		expect(buildQuickChatSnapshot().yesterdayTab).toEqual({
			day: '2026-12-08',
			name: 'Quick Chat 2026-12-08',
		});
	});

	it('sends the next message to its open tab when picked', async () => {
		const open = createMockAITab({ id: 'the-8th', name: 'Quick Chat 2026-12-08' });
		useSessionStore.setState({ sessions: [agent('a', [open])] });
		const { ok } = await runQuickChatCommand({ type: 'setTab', choice: YESTERDAY });
		expect(ok).toBe(true);
		expect(buildQuickChatSnapshot().next).toEqual({
			kind: 'daily',
			name: 'Quick Chat 2026-12-08',
		});
		const { route } = await send('one more thing');
		expect(route.tabId).toBe('the-8th');
		// Picking yesterday never makes today's tab.
		expect(tabNamed('Quick Chat 2026-12-09')).toHaveLength(0);
	});

	it('reopens its closed tab when picked', async () => {
		const closedTab = createMockAITab({ id: 'closed-8th', name: 'Quick Chat 2026-12-08' });
		const entry: ClosedTabEntry = { type: 'ai', tab: closedTab, unifiedIndex: 1, closedAt: 1 };
		useSessionStore.setState({ sessions: [{ ...agent('a'), unifiedClosedTabHistory: [entry] }] });
		await runQuickChatCommand({ type: 'setTab', choice: YESTERDAY });
		const { route } = await send('picking up where we left off');
		expect(route.origin).toBe('reopened');
		expect(route.tabId).toBe(tabNamed('Quick Chat 2026-12-08')[0].id);
	});

	it('is refused when the agent has no tab for that day, and never created', async () => {
		const { ok, error } = await runQuickChatCommand({ type: 'setTab', choice: YESTERDAY });
		expect(ok).toBe(false);
		expect(error).toBe('No tab Quick Chat 2026-12-08 on Agent a');
		expect(buildQuickChatSnapshot().next).toEqual({ kind: 'daily', name: 'Quick Chat 2026-12-09' });
		expect(tabNamed('Quick Chat 2026-12-08')).toHaveLength(0);
	});
});

describe('when the day changes', () => {
	/** Start a chat in the 9th's tab at `start`, answered at once. */
	async function chatOnThe9th(start = at(2026, 12, 9, 23, 30)) {
		vi.setSystemTime(start);
		const { route } = await send('late night question');
		await reply(route.tabId!);
		return route.tabId!;
	}

	it("stays in the same day's tab on the same day", async () => {
		const tabId = await chatOnThe9th(at(2026, 12, 9, 9, 0));
		vi.setSystemTime(at(2026, 12, 9, 23, 59));
		expect(buildQuickChatSnapshot().dailyRollover).toBeNull();
		expect((await send('still today')).route.tabId).toBe(tabId);
	});

	it("rolls over to the new day's tab without asking when the old tab is idle an hour", async () => {
		const old = await chatOnThe9th(at(2026, 12, 9, 23, 0));
		// An hour and a minute after the answer (the faked clock still ticks a few ms).
		vi.setSystemTime(at(2026, 12, 10, 0, 1));
		const snapshot = buildQuickChatSnapshot();
		expect(snapshot.dailyRollover).toBeNull();
		expect(snapshot.next).toEqual({ kind: 'daily', name: 'Quick Chat 2026-12-10' });
		const { route } = await send('good morning');
		expect(route.tabId).not.toBe(old);
		expect(route.tabId).toBe(tabNamed('Quick Chat 2026-12-10')[0].id);
	});

	it('asks with the banner when the old conversation is active, and Enter keeps going', async () => {
		const old = await chatOnThe9th();
		vi.setSystemTime(at(2026, 12, 10, 0, 10));
		expect(buildQuickChatSnapshot().dailyRollover).toEqual({
			fromTabId: old,
			fromDay: '2026-12-09',
			toDay: '2026-12-10',
			toName: 'Quick Chat 2026-12-10',
		});
		// Sending without choosing keeps going: the banner's default.
		const { route } = await send('one more thing');
		expect(route.tabId).toBe(old);
		expect(tabNamed('Quick Chat 2026-12-10')).toHaveLength(0);
		// Answered: the chat does not ask again that day, even after a long pause.
		await reply(old);
		vi.setSystemTime(at(2026, 12, 10, 3, 0));
		expect(buildQuickChatSnapshot().dailyRollover).toBeNull();
		expect((await send('and another')).route.tabId).toBe(old);
	});

	it('asks while the old tab is still working, however long ago it started', async () => {
		const old = await chatOnThe9th(at(2026, 12, 9, 20, 0));
		patchTab(old, () => ({ state: 'busy' }));
		vi.setSystemTime(at(2026, 12, 10, 2, 0));
		expect(buildQuickChatSnapshot().dailyRollover?.fromTabId).toBe(old);
	});

	it("moves to the new day's tab when the user starts it from the banner", async () => {
		const old = await chatOnThe9th();
		vi.setSystemTime(at(2026, 12, 10, 0, 10));
		await runQuickChatCommand({ type: 'setTab', choice: { kind: 'daily' } });
		expect(buildQuickChatSnapshot().dailyRollover).toBeNull();
		const { route } = await send('new day');
		expect(route.tabId).not.toBe(old);
		expect(route.tabId).toBe(tabNamed('Quick Chat 2026-12-10')[0].id);
		// The chat now lives in the new day's tab.
		await reply(route.tabId!);
		expect((await send('follow-up')).route.tabId).toBe(route.tabId);
	});

	it('keeps going in the old tab when the user picks it from the banner', async () => {
		const old = await chatOnThe9th();
		vi.setSystemTime(at(2026, 12, 10, 0, 10));
		await runQuickChatCommand({ type: 'setTab', choice: { kind: 'tab', tabId: old } });
		expect(buildQuickChatSnapshot().dailyRollover).toBeNull();
		expect((await send('continuing')).route.tabId).toBe(old);
	});

	it('rolls across the year boundary', async () => {
		vi.setSystemTime(at(2026, 12, 31, 22, 0));
		const { route: first } = await send('last of the year');
		await reply(first.tabId!);
		expect(tabNamed('Quick Chat 2026-12-31')).toHaveLength(1);
		vi.setSystemTime(at(2027, 1, 1, 0, 20));
		expect(buildQuickChatSnapshot().dailyRollover).toBeNull();
		const { route } = await send('happy new year');
		expect(route.tabId).toBe(tabNamed(quickChatDailyTabName(Date.now()))[0].id);
		expect(quickChatDailyTabName(Date.now())).toBe('Quick Chat 2027-01-01');
	});

	it('never asks outside Daily tab mode', async () => {
		useSettingsStore.setState({
			quickChatSettings: { ...DEFAULT_QUICK_CHAT_SETTINGS, defaultTab: 'new' },
		});
		const daily = createMockAITab({ id: 'd9', name: 'Quick Chat 2026-12-09' });
		useSessionStore.setState({ sessions: [agent('a', [daily])] });
		await runQuickChatCommand({ type: 'setTab', choice: { kind: 'tab', tabId: 'd9' } });
		const { route } = await send('hi');
		await reply(route.tabId!);
		vi.setSystemTime(at(2026, 12, 10, 0, 1));
		expect(buildQuickChatSnapshot().dailyRollover).toBeNull();
		expect((await send('still here')).route.tabId).toBe('d9');
	});
});

describe('new chat in Daily tab mode', () => {
	const TODAY = 'Quick Chat 2026-12-09';

	beforeEach(() => {
		// The recent chats list as main keeps it: every saved chat, newest first.
		let recents: QuickChatRecent[] = [];
		vi.mocked(window.maestro.quickChat.saveRecent).mockImplementation((recent) => {
			recents = upsertQuickChatRecent(recents, recent);
		});
		vi.mocked(window.maestro.quickChat.getRecents).mockImplementation(async () =>
			recents.map(summarizeQuickChatRecent)
		);
		vi.mocked(window.maestro.quickChat.getRecent).mockImplementation(
			async (id) => recents.find((r) => r.id === id) ?? null
		);
	});

	afterEach(() => {
		vi.mocked(window.maestro.quickChat.saveRecent).mockReset();
		vi.mocked(window.maestro.quickChat.getRecents).mockReset().mockResolvedValue([]);
		vi.mocked(window.maestro.quickChat.getRecent).mockReset().mockResolvedValue(null);
	});

	const newChat = () => runQuickChatCommand({ type: 'new' });
	const shown = () => sent().map((m) => m.text);

	it("alternates today's chat and a new tab, starting from a blank window", async () => {
		const { route } = await send('morning notes');
		await reply(route.tabId!);
		const todaysTabId = route.tabId;

		// Leaving today's chat: the next chat starts in a new tab.
		await newChat();
		expect(shown()).toEqual([]);
		expect(buildQuickChatSnapshot().next).toEqual({ kind: 'new' });

		// From the new-tab chat: today's chat comes back.
		await newChat();
		expect(shown()).toEqual(['morning notes']);
		expect(buildQuickChatSnapshot().next).toMatchObject({ kind: 'tab', tabId: todaysTabId });

		// And on to a new tab again.
		await newChat();
		expect(buildQuickChatSnapshot().next).toEqual({ kind: 'new' });
	});

	it("opens today's chat from a blank window headed to today's tab", async () => {
		const { route } = await send('morning notes');
		await reply(route.tabId!);
		// Leaving the chat saves it to the recent chats list; the window then starts blank,
		// headed to today's tab.
		await newChat();
		resetQuickChatEngineForTests();
		expect(shown()).toEqual([]);
		expect(buildQuickChatSnapshot().next).toEqual({ kind: 'daily', name: TODAY });
		await newChat();
		expect(shown()).toEqual(['morning notes']);
	});

	it('goes back to today from a chat that went to a new tab', async () => {
		const { route } = await send('morning notes');
		await reply(route.tabId!);
		await newChat();
		const { route: other } = await send('a side question');
		await reply(other.tabId!);
		expect(other.tabId).not.toBe(route.tabId);
		await newChat();
		expect(shown()).toEqual(['morning notes']);
	});

	it("alternates a blank today's chat and a new tab when today's tab has no chat", async () => {
		expect(buildQuickChatSnapshot().next).toEqual({ kind: 'daily', name: TODAY });
		await newChat();
		expect(buildQuickChatSnapshot().next).toEqual({ kind: 'new' });
		await newChat();
		expect(buildQuickChatSnapshot().next).toEqual({ kind: 'daily', name: TODAY });
	});

	it('only starts a new chat outside Daily tab mode', async () => {
		useSettingsStore.setState({
			quickChatSettings: { ...DEFAULT_QUICK_CHAT_SETTINGS, defaultTab: 'auto' },
		});
		vi.mocked(window.maestro.quickChat.getRecents).mockClear();
		await newChat();
		expect(buildQuickChatSnapshot().next).toEqual({ kind: 'auto' });
		expect(window.maestro.quickChat.getRecents).not.toHaveBeenCalled();
	});
});
