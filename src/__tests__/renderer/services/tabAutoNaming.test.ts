/**
 * Tests for the shared tab auto-naming service.
 *
 * The naming spawn itself is covered in main/ipc/handlers/tabNaming.test.ts;
 * what matters here is the renderer-side contract every caller relies on:
 * which tabs may be named, which are left alone, and what the wizard's tabs
 * end up called. The wizard case is the reason this module exists as a
 * service - its tab is created with a placeholder name before anyone knows
 * the subject, so "has a name" is not the same question as "the user named it".
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
	collectNamingPrompt,
	isWizardTabAutoNameable,
	queuedItemNamingText,
	requestTabAutoName,
	requestTabAutoNameForMessage,
	requestWizardTabAutoName,
	WIZARD_TAB_NAME_PREFIX,
	WIZARD_TAB_PLACEHOLDER_NAME,
} from '../../../renderer/services/tabAutoNaming';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { renameHostedTab } from '../../../renderer/services/hostedTurns';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { createMockSession, createMockAITab } from '../../helpers';
import type { QueuedItem, Session } from '../../../renderer/types';

// A hosted tab's name reaches its host through this; hostedTurns.test.ts covers the wire.
vi.mock('../../../renderer/services/hostedTurns', () => ({ renameHostedTab: vi.fn() }));

const runtimeMocks = vi.hoisted(() => ({ isWebDesktop: vi.fn(() => false) }));
vi.mock('../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<object>()),
	...runtimeMocks,
}));

const generateTabName = vi.fn<(config: unknown) => Promise<string | null>>();

function seedStore(session: Session): void {
	useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
}

/** Let the fire-and-forget promise chain inside the service settle. */
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
	runtimeMocks.isWebDesktop.mockReturnValue(false);
	generateTabName.mockReset();
	generateTabName.mockResolvedValue('Ingest Pipeline');
	window.maestro = {
		...window.maestro,
		tabNaming: { generateTabName },
	} as typeof window.maestro;
	useSettingsStore.setState({ automaticTabNamingEnabled: true } as never);
});

describe('collectNamingPrompt', () => {
	it('joins prior messages ahead of the current one', () => {
		expect(collectNamingPrompt(['first', 'second'], 'third')).toBe('first\n\nsecond\n\nthird');
	});

	it('falls back to the current message when there is no history', () => {
		expect(collectNamingPrompt([], 'only message')).toBe('only message');
	});

	it('spends the budget on prior messages first', () => {
		// The oldest message establishes the topic; a truncated follow-up is a
		// better trade than dropping the message that says what this is about.
		const prompt = collectNamingPrompt(['a'.repeat(30)], 'b'.repeat(30), 40);
		expect(prompt).toBe(`${'a'.repeat(30)}\n\n${'b'.repeat(10)}`);
	});

	it('stops at the cap without emitting the current message', () => {
		const prompt = collectNamingPrompt(['a'.repeat(50)], 'ignored', 40);
		expect(prompt).toBe('a'.repeat(40));
	});
});

describe('requestTabAutoName', () => {
	it('names the target tab through its own provider and account', async () => {
		const tab = createMockAITab({ id: 'named-tab', tabProvider: 'claude-code' });
		const session = createMockSession({
			toolType: 'codex',
			aiTabs: [tab],
			customEnvVars: { CODEX_HOME: '/codex' },
			providerOverrides: {
				'claude-code': {
					customEnvVars: { CLAUDE_CONFIG_DIR: '/claude' },
					enableMaestroP: true,
					maestroPMode: 'interactive',
					maestroPPath: '/maestro-p',
				},
			},
		});
		seedStore(session);
		requestTabAutoName({ session, tabId: tab.id, prompt: 'wire up the ingest pipeline' });
		await flush();
		expect(generateTabName).toHaveBeenCalledWith(
			expect.objectContaining({
				agentType: 'claude-code',
				sessionCustomEnvVars: { CLAUDE_CONFIG_DIR: '/claude' },
				enableMaestroP: true,
				maestroPMode: 'interactive',
				maestroPPath: '/maestro-p',
			})
		);
	});

	it('names an unnamed tab from the agent response', async () => {
		const tab = createMockAITab({ id: 'tab-1', name: null });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestTabAutoName({ session, tabId: tab.id, prompt: 'wire up the ingest pipeline' });
		await flush();

		expect(generateTabName).toHaveBeenCalledTimes(1);
		expect(useSessionStore.getState().sessions[0].aiTabs[0].name).toBe('Ingest Pipeline');
		expect(useSessionStore.getState().sessions[0].aiTabs[0].isGeneratingName).toBe(false);
		// The same name goes to a hosted tab's host (a no-op for any other agent).
		expect(renameHostedTab).toHaveBeenCalledWith(
			expect.objectContaining({ id: session.id }),
			'tab-1',
			'Ingest Pipeline'
		);
	});

	it('sends a name generated in the browser to the desktop', async () => {
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		const requestRenameTab = vi.fn().mockResolvedValue({ success: true });
		window.maestro = {
			...window.maestro,
			web: { ...window.maestro.web, requestRenameTab },
		} as typeof window.maestro;
		const tab = createMockAITab({ id: 'tab-1', name: null });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestTabAutoName({ session, tabId: tab.id, prompt: 'wire up the ingest pipeline' });
		await flush();

		expect(requestRenameTab).toHaveBeenCalledWith(session.id, 'tab-1', 'Ingest Pipeline');
		expect(useSessionStore.getState().sessions[0].aiTabs[0]).toMatchObject({
			name: 'Ingest Pipeline',
			isGeneratingName: false,
		});
	});

	it('skips a tab that already has a name', () => {
		const tab = createMockAITab({ id: 'tab-1', name: 'My Tab' });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestTabAutoName({ session, tabId: tab.id, prompt: 'anything' });

		expect(generateTabName).not.toHaveBeenCalled();
	});

	it('leaves the name alone when the user renames the tab mid-flight', async () => {
		const tab = createMockAITab({ id: 'tab-1', name: null });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestTabAutoName({ session, tabId: tab.id, prompt: 'wire up the ingest pipeline' });
		// The user types their own name while the ephemeral namer is still running.
		useSessionStore.setState({
			sessions: [{ ...session, aiTabs: [{ ...tab, name: 'Mine', isGeneratingName: true }] }],
		});
		await flush();

		expect(useSessionStore.getState().sessions[0].aiTabs[0].name).toBe('Mine');
		// The spinner must still clear, or the tab keeps spinning forever.
		expect(useSessionStore.getState().sessions[0].aiTabs[0].isGeneratingName).toBe(false);
	});

	it('honors the automatic tab naming setting unless forced', () => {
		useSettingsStore.setState({ automaticTabNamingEnabled: false } as never);
		const tab = createMockAITab({ id: 'tab-1', name: null });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestTabAutoName({ session, tabId: tab.id, prompt: 'wire up the ingest pipeline' });
		expect(generateTabName).not.toHaveBeenCalled();

		// The rename modal's "Auto" button is an explicit ask - it runs anyway.
		requestTabAutoName({
			session,
			tabId: tab.id,
			prompt: 'wire up the ingest pipeline',
			force: true,
		});
		expect(generateTabName).toHaveBeenCalledTimes(1);
	});

	it('uses the pattern match instead of spawning an agent', () => {
		const tab = createMockAITab({ id: 'tab-1', name: null });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestTabAutoName({
			session,
			tabId: tab.id,
			prompt: 'look at https://github.com/RunMaestro/Maestro/pull/381',
		});

		expect(generateTabName).not.toHaveBeenCalled();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].name).toBe('PR #381');
	});

	it('does not start a second namer while one is in flight', () => {
		const tab = createMockAITab({ id: 'tab-1', name: null, isGeneratingName: true });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestTabAutoName({ session, tabId: tab.id, prompt: 'wire up the ingest pipeline' });

		expect(generateTabName).not.toHaveBeenCalled();
	});
});

describe('requestTabAutoName model', () => {
	it.each([
		{
			label: "the tab's model over the agent's",
			tabModel: 'gpt-5.5-mini',
			expected: 'gpt-5.5-mini',
		},
		{ label: "the agent's model when the tab has none", tabModel: undefined, expected: 'gpt-5.5' },
	])('sends the model the chat runs on: $label', async ({ tabModel, expected }) => {
		const tab = createMockAITab({ id: 'tab-1', name: null, customModel: tabModel });
		const session = createMockSession({
			toolType: 'codex',
			customModel: 'gpt-5.5',
			customArgs: '-c foo=1',
			aiTabs: [tab],
			activeTabId: tab.id,
		});
		seedStore(session);

		requestTabAutoName({ session, tabId: tab.id, prompt: 'wire up the ingest pipeline' });
		await flush();

		expect(generateTabName).toHaveBeenCalledWith(
			expect.objectContaining({
				agentType: 'codex',
				sessionCustomModel: expected,
				sessionCustomArgs: '-c foo=1',
			})
		);
	});
});

describe('requestWizardTabAutoName', () => {
	it('replaces the placeholder with a prefixed name', async () => {
		const tab = createMockAITab({ id: 'tab-1', name: WIZARD_TAB_PLACEHOLDER_NAME });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestWizardTabAutoName(session, tab.id, 'plan the ingest pipeline rewrite');
		await flush();

		expect(useSessionStore.getState().sessions[0].aiTabs[0].name).toBe(
			`${WIZARD_TAB_NAME_PREFIX}Ingest Pipeline`
		);
	});

	it('leaves a wizard tab the user renamed alone', () => {
		const tab = createMockAITab({ id: 'tab-1', name: 'My Plan' });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestWizardTabAutoName(session, tab.id, 'plan the ingest pipeline rewrite');

		expect(generateTabName).not.toHaveBeenCalled();
	});

	it('feeds earlier wizard turns into the prompt', async () => {
		const tab = createMockAITab({ id: 'tab-1', name: WIZARD_TAB_PLACEHOLDER_NAME });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestWizardTabAutoName(session, tab.id, 'and add retries', ['rewrite the ingest pipeline']);
		await flush();

		expect(generateTabName.mock.calls[0][0]).toMatchObject({
			userMessage: 'rewrite the ingest pipeline\n\nand add retries',
		});
	});

	it('treats the placeholder and no name as nameable, a real name as not', () => {
		expect(isWizardTabAutoNameable(createMockAITab({ name: WIZARD_TAB_PLACEHOLDER_NAME }))).toBe(
			true
		);
		expect(isWizardTabAutoNameable(createMockAITab({ name: null }))).toBe(true);
		expect(isWizardTabAutoNameable(createMockAITab({ name: 'wizard: Ingest Pipeline' }))).toBe(
			false
		);
	});
});

describe('requestTabAutoNameForMessage', () => {
	// Issue #1531: every path that hands a message to an AI tab (composer, queue
	// drain, remote dispatch) goes through this, so a tab fed only by
	// `maestro-cli dispatch` gets named the same way a typed one does.
	it('names an unnamed tab from its earlier user messages plus this one', async () => {
		const tab = createMockAITab({
			id: 'tab-1',
			name: null,
			logs: [
				{ id: 'l1', timestamp: 1, source: 'user', text: 'rewrite the ingest pipeline' },
				{ id: 'l2', timestamp: 2, source: 'stdout', text: 'sure' },
			],
		});
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestTabAutoNameForMessage(session, tab.id, 'and add retries');
		await flush();

		expect(generateTabName.mock.calls[0][0]).toMatchObject({
			userMessage: 'rewrite the ingest pipeline\n\nand add retries',
		});
		expect(useSessionStore.getState().sessions[0].aiTabs[0].name).toBe('Ingest Pipeline');
	});

	it('does not feed the message twice when it is already the newest log entry', async () => {
		// The dequeue path appends the user entry before processQueuedItem runs.
		const tab = createMockAITab({
			id: 'tab-1',
			name: null,
			logs: [{ id: 'l1', timestamp: 1, source: 'user', text: 'wire up the ingest pipeline' }],
		});
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestTabAutoNameForMessage(session, tab.id, 'wire up the ingest pipeline');
		await flush();

		expect(generateTabName.mock.calls[0][0]).toMatchObject({
			userMessage: 'wire up the ingest pipeline',
		});
	});

	it('leaves a named tab, an empty message, and a disabled setting alone', () => {
		const named = createMockAITab({ id: 'tab-1', name: 'My Tab' });
		const unnamed = createMockAITab({ id: 'tab-2', name: null });
		const session = createMockSession({ aiTabs: [named, unnamed], activeTabId: named.id });
		seedStore(session);

		requestTabAutoNameForMessage(session, named.id, 'anything');
		requestTabAutoNameForMessage(session, unnamed.id, '   ');
		useSettingsStore.setState({ automaticTabNamingEnabled: false } as never);
		requestTabAutoNameForMessage(session, unnamed.id, 'anything');

		expect(generateTabName).not.toHaveBeenCalled();
	});
	it('reads the live tab, so a stale snapshot cannot start a second namer', () => {
		// Remote dispatch holds the session it captured before awaiting the agent
		// config and system prompt. A namer another send started during that gap
		// is only visible in the store.
		const tab = createMockAITab({ id: 'tab-1', name: null });
		const staleSnapshot = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(staleSnapshot);

		requestTabAutoNameForMessage(staleSnapshot, tab.id, 'rewrite the ingest pipeline');
		requestTabAutoNameForMessage(staleSnapshot, tab.id, 'rewrite the ingest pipeline');

		expect(generateTabName).toHaveBeenCalledTimes(1);
	});

	it('leaves a tab closed or named since the snapshot alone', () => {
		const tab = createMockAITab({ id: 'tab-1', name: null });
		const staleSnapshot = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore({ ...staleSnapshot, aiTabs: [{ ...tab, name: 'Typed By User' }] });
		requestTabAutoNameForMessage(staleSnapshot, tab.id, 'rewrite the ingest pipeline');

		seedStore({ ...staleSnapshot, aiTabs: [] });
		requestTabAutoNameForMessage(staleSnapshot, tab.id, 'rewrite the ingest pipeline');

		expect(generateTabName).not.toHaveBeenCalled();
	});

	it('never names a consult tab', () => {
		// A consult tab already reads `↩ <Agent>`, and its text was written by the
		// asking agent.
		const tab = createMockAITab({
			id: 'tab-1',
			name: null,
			hidden: true,
			consultOrigin: { sourceSessionId: 'caller', sourceTabId: 'caller-tab' },
		});
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		requestTabAutoNameForMessage(session, tab.id, 'what does the schema look like?');

		expect(generateTabName).not.toHaveBeenCalled();
	});

	it('names a hidden hand-off tab (dispatch --new-tab) from its prompt', () => {
		// A hidden dispatch tab has no chip yet, but its name is what the
		// completion toast, History, and the chip (once opened) read.
		const visible = createMockAITab({ id: 'tab-visible', name: 'Mine' });
		const tab = createMockAITab({ id: 'tab-1', name: null, hidden: true });
		const session = createMockSession({ aiTabs: [visible, tab], activeTabId: visible.id });
		seedStore(session);

		requestTabAutoNameForMessage(session, tab.id, 'wire up the ingest pipeline');

		expect(generateTabName).toHaveBeenCalledTimes(1);
	});
	it('never throws into the send path, and does not leave the tab stuck mid-naming', () => {
		// The queue drain calls this right before spawning; a naming failure must
		// not cost the user the message.
		window.maestro = {
			...window.maestro,
			tabNaming: undefined,
		} as unknown as typeof window.maestro;
		const tab = createMockAITab({ id: 'tab-1', name: null });
		const session = createMockSession({ aiTabs: [tab], activeTabId: tab.id });
		seedStore(session);

		expect(() =>
			requestTabAutoNameForMessage(session, tab.id, 'rewrite the ingest pipeline')
		).not.toThrow();
		expect(useSessionStore.getState().sessions[0].aiTabs[0].isGeneratingName).toBe(false);
	});
});

describe('queuedItemNamingText', () => {
	const item = (overrides: Partial<QueuedItem> = {}): QueuedItem => ({
		id: 'q1',
		timestamp: 1,
		tabId: 't1',
		type: 'message',
		text: 'fix the login bug',
		...overrides,
	});

	it("names from a message's text, the same rule for the local drain and a hosted hand-off", () => {
		expect(queuedItemNamingText(item())).toBe('fix the login bug');
	});

	it('names nothing from a command, a consult note, a turn waiting on a consult, or blank text', () => {
		expect(
			queuedItemNamingText(item({ type: 'command', text: undefined, command: '/commit' }))
		).toBeUndefined();
		expect(queuedItemNamingText(item({ agentContext: 'Docs replied' }))).toBeUndefined();
		expect(
			queuedItemNamingText(item({ awaitingConsult: { pending: [], replies: [] } }))
		).toBeUndefined();
		expect(queuedItemNamingText(item({ text: '   ' }))).toBeUndefined();
	});
});
