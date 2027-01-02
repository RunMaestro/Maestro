/**
 * Tests for useInputKeyDown hook (Phase 2F)
 *
 * Tests keyboard handling for the main input area:
 * - Cmd+F output search
 * - Tab completion navigation (terminal mode)
 * - @ mention completion (AI mode)
 * - Slash command autocomplete
 * - Enter-to-send logic
 * - Escape focus management
 * - Command history (ArrowUp in terminal)
 * - Tab completion trigger
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import type React from 'react';
import {
	createMockInputContext,
	createMockKeyEvent,
	resetMockInputContext,
} from './helpers/inputHookTestHelpers';

const mockInputContext = createMockInputContext();

vi.mock('../../../renderer/contexts/InputContext', () => ({
	useInputContext: () => mockInputContext,
}));

import {
	useInputKeyDown,
	FORCED_PARALLEL_SEND_EVENT,
	HOLD_SEND_EVENT,
	requestHoldSend,
} from '../../../renderer/hooks/input/useInputKeyDown';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useVoiceUiStore } from '../../../renderer/stores/voiceUiStore';
import type { InputKeyDownDeps } from '../../../renderer/hooks/input/useInputKeyDown';
import { useAiCommandStore } from '../../../renderer/stores/aiCommandStore';
import { acceptAiCommand, dismissAiCommand } from '../../../renderer/services/aiCommand';
import { createMockAITab, createMockDesignPick } from '../../helpers/mockTab';

import {
	STEER_SEND_EVENT,
	steerNewestQueuedMessage,
} from '../../../renderer/services/chatSteering';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { useCenterFlashStore } from '../../../renderer/stores/centerFlashStore';
import { beginImeComposition } from '../../helpers/ime';

// The empty-draft steer is a service; assert the routing, not the steer.
vi.mock('../../../renderer/services/chatSteering', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/chatSteering')>()),
	steerNewestQueuedMessage: vi.fn().mockResolvedValue({ outcome: 'delivered' }),
}));

// The proposal card's two outcomes are services; assert the routing, not the run.
vi.mock('../../../renderer/services/aiCommand', () => ({
	acceptAiCommand: vi.fn(),
	dismissAiCommand: vi.fn((entry: { request: string }) => entry.request),
	requestAiCommand: vi.fn().mockResolvedValue(undefined),
}));

// ============================================================================
// Test Helpers & Shared Fixtures
// ============================================================================

type MockDepsOverrides = Partial<InputKeyDownDeps> & { inputValue?: string };

const TAB_SUGGESTIONS = [
	{ value: 'src/', type: 'folder' as const, label: 'src/' },
	{ value: 'package.json', type: 'file' as const, label: 'package.json' },
	{ value: 'README.md', type: 'file' as const, label: 'README.md' },
] as any;

const AT_MENTIONS = [
	{
		kind: 'file' as const,
		value: '@src/app.ts ',
		displayText: 'app.ts',
		fullPath: 'src/app.ts',
		score: 1,
	},
	{
		kind: 'file' as const,
		value: '@src/index.ts ',
		displayText: 'index.ts',
		fullPath: 'src/index.ts',
		score: 0.9,
	},
] as any;

const SLASH_COMMANDS = [
	{ command: '/help', description: 'Show help' },
	{ command: '/clear', description: 'Clear output' },
	{ command: '/run', description: 'Run command', aiOnly: true },
];

const STEER_CHORD = { metaKey: true, altKey: true, code: 'Enter' } as const;

const EMPTY_MASTERY_STATS = {
	usedShortcuts: [] as string[],
	currentLevel: 0,
	lastLevelUpTimestamp: 0,
	lastAcknowledgedLevel: 0,
};

// `inputValue` is a test convenience: the hook reads the live value via
// getInputValue() (the draft moved to useComposerInputStore for perf), so we
// translate the override into a getter and keep call sites unchanged.
function createMockDeps(overrides: MockDepsOverrides = {}): InputKeyDownDeps {
	const { inputValue = '', ...rest } = overrides;
	return {
		getInputValue: () => inputValue,
		setInputValue: vi.fn(),
		tabCompletionSuggestions: [],
		atMentionItems: [],
		allSlashCommands: [],
		syncFileTreeToTabCompletion: vi.fn(),
		processInput: vi.fn(),
		getTabCompletionSuggestions: vi.fn().mockReturnValue([]),
		getCommandMode: () => 'off',
		setCommandMode: vi.fn(),
		inputRef: { current: { focus: vi.fn(), blur: vi.fn() } } as any,
		terminalOutputRef: { current: { focus: vi.fn() } } as any,
		...rest,
	};
}

function pressKey(
	key: string,
	modifiers: Parameters<typeof createMockKeyEvent>[1] = {},
	depOverrides: MockDepsOverrides = {}
) {
	const deps = createMockDeps(depOverrides);
	const { result } = renderHook(() => useInputKeyDown(deps));
	const e = createMockKeyEvent(key, modifiers);
	act(() => {
		result.current.handleInputKeyDown(e);
	});
	return { deps, e, result };
}

function setActiveSession(overrides: Record<string, unknown> = {}) {
	useSessionStore.setState({
		sessions: [
			{
				id: 'session-1',
				inputMode: 'ai',
				isGitRepo: false,
				toolType: 'claude-code',
				...overrides,
			} as any,
		],
		activeSessionId: 'session-1',
	} as any);
}

function setShortcut(
	id: string,
	label: string,
	keys: string[],
	extraSettings: Record<string, unknown> = {}
) {
	useSettingsStore.setState({
		shortcuts: {
			...useSettingsStore.getState().shortcuts,
			[id]: { id, label, keys },
		},
		...extraSettings,
	} as any);
}

function setForcedParallelConfig(
	enabled = true,
	keys: string[] = ['Meta', 'Shift', 'Enter'],
	extraSettings: Record<string, unknown> = {}
) {
	setShortcut('forcedParallelSend', 'Forced Parallel Send', keys, {
		// recordShortcutUsage records nothing until settings have loaded.
		settingsLoaded: true,
		forcedParallelExecution: enabled,
		...extraSettings,
	});
}

function seedAiCommandCard(
	outcome: { command?: string; error?: string; choice?: 'cancel' } = {},
	sessionId = 'session-1',
	tabId = 'tab-1'
) {
	useAiCommandStore.setState({ entries: {} });
	const store = useAiCommandStore.getState();
	store.beginAiCommand({
		requestId: 'req-1',
		sessionId,
		tabId,
		request: 'what is eating disk space',
	});
	if (outcome.command) store.resolveAiCommand('req-1', outcome.command);
	if (outcome.error) store.failAiCommand('req-1', outcome.error);
	if (outcome.choice) store.setAiCommandChoice(`${sessionId}:${tabId}`, outcome.choice);
}

function seedPeerAgents(
	peers: Array<Record<string, unknown>>,
	options: { active?: Record<string, unknown>; groups?: Array<Record<string, unknown>> } = {}
) {
	const active = {
		id: 'active-sess',
		name: 'Active Agent',
		toolType: 'claude-code',
		inputMode: 'ai',
		...options.active,
	};
	useSessionStore.setState({
		sessions: [
			active as any,
			...peers.map((peer) => ({ toolType: 'claude-code', inputMode: 'ai', ...peer }) as any),
		],
		...(options.groups ? { groups: options.groups as any } : {}),
		activeSessionId: active.id,
	} as any);
}

function withSyncRaf(fn: () => void) {
	vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
		cb(0);
		return 1;
	});
	try {
		fn();
	} finally {
		vi.unstubAllGlobals();
	}
}

// ============================================================================
// Setup / Teardown
// ============================================================================

beforeEach(() => {
	vi.clearAllMocks();
	resetMockInputContext(mockInputContext);

	useSessionStore.setState({
		sessions: [{ id: 'sess-1', activeTabId: 'tab-1' }],
		activeSessionId: 'sess-1',
	} as any);

	useUIStore.setState({ outputSearchByKey: {} });
	useSettingsStore.setState({ enterToSendAI: true } as any);
});

afterEach(() => {
	cleanup();
});

// ============================================================================
// Cmd+F output search
// ============================================================================

describe('Cmd+F output search', () => {
	it.each([
		['Cmd+F', { metaKey: true }],
		['Ctrl+F', { ctrlKey: true }],
	])('opens output search on %s', (_label, modifiers) => {
		const { e } = pressKey('f', modifiers);

		expect(e.preventDefault).toHaveBeenCalled();
		expect(useUIStore.getState().outputSearchByKey['sess-1::tab-1']?.open).toBe(true);
	});
});

// ============================================================================
// Command history passthrough
// ============================================================================

describe('Command history passthrough', () => {
	it('returns early when commandHistoryOpen is true', () => {
		mockInputContext.commandHistoryOpen = true;
		const { deps, e } = pressKey('ArrowDown');

		expect(deps.setInputValue).not.toHaveBeenCalled();
		expect(e.preventDefault).not.toHaveBeenCalled();
	});
});

// ============================================================================
// Tab completion navigation (terminal mode)
// ============================================================================

describe('Tab completion navigation', () => {
	beforeEach(() => {
		mockInputContext.tabCompletionOpen = true;
		mockInputContext.selectedTabCompletionIndex = 0;
		setActiveSession({ inputMode: 'terminal' });
	});

	it.each([
		['navigates down with ArrowDown', 'ArrowDown', 0, 1],
		['navigates up with ArrowUp', 'ArrowUp', 2, 1],
		['clamps at bottom', 'ArrowDown', 2, 2],
		['clamps at top', 'ArrowUp', 0, 0],
	])('%s', (_label, key, startIndex, expectedIndex) => {
		mockInputContext.selectedTabCompletionIndex = startIndex;
		const { deps, e } = pressKey(key, {}, { tabCompletionSuggestions: TAB_SUGGESTIONS });

		expect(e.preventDefault).toHaveBeenCalled();
		expect(mockInputContext.setSelectedTabCompletionIndex).toHaveBeenCalledWith(expectedIndex);
		if (startIndex === 0 && key === 'ArrowDown') {
			expect(deps.syncFileTreeToTabCompletion).toHaveBeenCalledWith(TAB_SUGGESTIONS[1]);
		}
	});

	it('accepts selection on Enter', () => {
		mockInputContext.selectedTabCompletionIndex = 1;
		const { deps } = pressKey('Enter', {}, { tabCompletionSuggestions: TAB_SUGGESTIONS });

		expect(deps.setInputValue).toHaveBeenCalledWith('package.json');
		expect(deps.syncFileTreeToTabCompletion).toHaveBeenCalledWith(TAB_SUGGESTIONS[1]);
		expect(mockInputContext.setTabCompletionOpen).toHaveBeenCalledWith(false);
	});

	it('closes on Escape and focuses input', () => {
		const { deps } = pressKey('Escape', {}, { tabCompletionSuggestions: TAB_SUGGESTIONS });

		expect(mockInputContext.setTabCompletionOpen).toHaveBeenCalledWith(false);
		expect(deps.inputRef.current!.focus).toHaveBeenCalled();
	});

	it.each([
		['cycles filter types with Tab in git repos', 'all', false, 'history'],
		['cycles filter types backwards with Shift+Tab in git repos', 'history', true, 'all'],
	])('%s', (_label, initialFilter, shiftKey, expectedFilter) => {
		setActiveSession({ inputMode: 'terminal', isGitRepo: true });
		mockInputContext.tabCompletionFilter = initialFilter;
		pressKey('Tab', { shiftKey }, { tabCompletionSuggestions: TAB_SUGGESTIONS });

		expect(mockInputContext.setTabCompletionFilter).toHaveBeenCalledWith(expectedFilter);
		expect(mockInputContext.setSelectedTabCompletionIndex).toHaveBeenCalledWith(0);
	});

	it('accepts selection on Tab in non-git repos', () => {
		setActiveSession({ inputMode: 'terminal', isGitRepo: false });
		mockInputContext.selectedTabCompletionIndex = 0;
		const { deps } = pressKey('Tab', {}, { tabCompletionSuggestions: TAB_SUGGESTIONS });

		expect(deps.setInputValue).toHaveBeenCalledWith('src/');
		expect(mockInputContext.setTabCompletionOpen).toHaveBeenCalledWith(false);
	});

	it('does not activate in AI mode', () => {
		setActiveSession({ inputMode: 'ai' });
		pressKey('ArrowDown', {}, { tabCompletionSuggestions: TAB_SUGGESTIONS });

		// Should not call tab completion setters - falls through
		expect(mockInputContext.setSelectedTabCompletionIndex).not.toHaveBeenCalled();
	});
});

// ============================================================================
// @ mention completion (AI mode)
// ============================================================================

describe('@ mention completion', () => {
	beforeEach(() => {
		mockInputContext.atMentionOpen = true;
		mockInputContext.selectedAtMentionIndex = 0;
		mockInputContext.atMentionStartIndex = 6; // position of '@' in 'hello @app world'
		mockInputContext.atMentionFilter = 'app';
		setActiveSession({ inputMode: 'ai' });
	});

	it.each([
		['navigates down with ArrowDown', 'ArrowDown'],
		['navigates up with ArrowUp', 'ArrowUp'],
	])('%s', (_label, key) => {
		const { e } = pressKey(key, {}, { atMentionItems: AT_MENTIONS });

		expect(e.preventDefault).toHaveBeenCalled();
		expect(mockInputContext.setSelectedAtMentionIndex).toHaveBeenCalled();
	});

	it('accepts selection on Enter and replaces @filter', () => {
		const { deps } = pressKey(
			'Enter',
			{},
			{ inputValue: 'hello @app world', atMentionItems: AT_MENTIONS }
		);

		expect(deps.setInputValue).toHaveBeenCalledWith('hello @src/app.ts world');
		expect(mockInputContext.setAtMentionOpen).toHaveBeenCalledWith(false);
		expect(mockInputContext.setAtMentionFilter).toHaveBeenCalledWith('');
		expect(mockInputContext.setAtMentionStartIndex).toHaveBeenCalledWith(-1);
	});

	it('accepts selection on Tab', () => {
		const { deps } = pressKey(
			'Tab',
			{},
			{ inputValue: 'hello @app world', atMentionItems: AT_MENTIONS }
		);

		expect(deps.setInputValue).toHaveBeenCalled();
		expect(mockInputContext.setAtMentionOpen).toHaveBeenCalledWith(false);
	});

	it('closes on Escape and clears state', () => {
		const { deps } = pressKey('Escape', {}, { atMentionItems: AT_MENTIONS });

		expect(mockInputContext.setAtMentionOpen).toHaveBeenCalledWith(false);
		expect(mockInputContext.setAtMentionFilter).toHaveBeenCalledWith('');
		expect(mockInputContext.setAtMentionStartIndex).toHaveBeenCalledWith(-1);
		expect(deps.inputRef.current!.focus).toHaveBeenCalled();
	});

	it('does not activate in terminal mode', () => {
		setActiveSession({ inputMode: 'terminal' });
		pressKey('ArrowDown', {}, { atMentionItems: AT_MENTIONS });

		expect(mockInputContext.setSelectedAtMentionIndex).not.toHaveBeenCalled();
	});
});

// ============================================================================
// Slash command autocomplete
// ============================================================================

describe('Slash command autocomplete', () => {
	beforeEach(() => {
		mockInputContext.slashCommandOpen = true;
		mockInputContext.selectedSlashCommandIndex = 0;
	});

	it.each([
		['navigates down with ArrowDown', 'ArrowDown'],
		['navigates up with ArrowUp', 'ArrowUp'],
	])('%s', (_label, key) => {
		pressKey(key, {}, { inputValue: '/', allSlashCommands: SLASH_COMMANDS });
		expect(mockInputContext.setSelectedSlashCommandIndex).toHaveBeenCalled();
	});

	it.each(['Enter', 'Tab'])('fills command text with trailing space on %s', (key) => {
		setActiveSession({ inputMode: 'ai' });
		const { deps } = pressKey(key, {}, { inputValue: '/h', allSlashCommands: SLASH_COMMANDS });

		expect(deps.setInputValue).toHaveBeenCalledWith('/help ');
		expect(mockInputContext.setSlashCommandOpen).toHaveBeenCalledWith(false);
		expect(deps.inputRef.current!.focus).toHaveBeenCalled();
	});

	it('closes on Escape', () => {
		pressKey('Escape', {}, { inputValue: '/', allSlashCommands: SLASH_COMMANDS });
		expect(mockInputContext.setSlashCommandOpen).toHaveBeenCalledWith(false);
	});

	it.each([
		['filters out aiOnly commands in terminal mode', 'terminal', '/run', SLASH_COMMANDS],
		[
			'filters out terminalOnly commands in AI mode',
			'ai',
			'/s',
			[{ command: '/shell', description: 'Shell', terminalOnly: true }],
		],
	])('%s', (_label, inputMode, inputValue, allSlashCommands) => {
		setActiveSession({ inputMode });
		const { deps } = pressKey('Enter', {}, { inputValue, allSlashCommands });

		expect(deps.setInputValue).not.toHaveBeenCalled();
	});

	it('returns early after slash command handling (no enter-to-send)', () => {
		setActiveSession({ inputMode: 'ai' });
		const { deps } = pressKey('x', {}, { inputValue: '/xyz', allSlashCommands: SLASH_COMMANDS });

		expect(deps.processInput).not.toHaveBeenCalled();
	});
});

// ============================================================================
// Enter-to-send logic
// ============================================================================

describe('Enter-to-send', () => {
	beforeEach(() => {
		setActiveSession({ inputMode: 'ai' });
	});

	it.each([
		['sends on Enter when enterToSendAI is true (AI mode)', true, {}, true],
		['does not send on Enter+Shift when enterToSendAI is true', true, { shiftKey: true }, false],
		['sends on Cmd+Enter when enterToSendAI is false', false, { metaKey: true }, true],
		['sends on Ctrl+Enter when enterToSendAI is false', false, { ctrlKey: true }, true],
		['does not send on plain Enter when enterToSendAI is false', false, {}, false],
	])('%s', (_label, enterToSendAI, modifiers, shouldSend) => {
		useSettingsStore.setState({ enterToSendAI } as any);
		const { deps, e } = pressKey('Enter', modifiers);

		if (shouldSend) {
			expect(e.preventDefault).toHaveBeenCalled();
			expect(deps.processInput).toHaveBeenCalled();
		} else {
			expect(deps.processInput).not.toHaveBeenCalled();
		}
	});

	it('tab-level enterToSend=false overrides global enterToSendAI=true', () => {
		useSettingsStore.setState({ enterToSendAI: true } as any);
		setActiveSession({
			activeTabId: 'tab-1',
			aiTabs: [{ id: 'tab-1', enterToSend: false }],
		});
		const deps = createMockDeps();
		const { result } = renderHook(() => useInputKeyDown(deps));

		act(() => result.current.handleInputKeyDown(createMockKeyEvent('Enter')));
		expect(deps.processInput).not.toHaveBeenCalled();

		act(() => result.current.handleInputKeyDown(createMockKeyEvent('Enter', { metaKey: true })));
		expect(deps.processInput).toHaveBeenCalled();
	});

	it('tab-level enterToSend=true overrides global enterToSendAI=false', () => {
		useSettingsStore.setState({ enterToSendAI: false } as any);
		setActiveSession({
			activeTabId: 'tab-1',
			aiTabs: [{ id: 'tab-1', enterToSend: true }],
		});
		const { deps } = pressKey('Enter');

		expect(deps.processInput).toHaveBeenCalled();
	});
});

// ============================================================================
// Escape key
// ============================================================================

describe('Escape key', () => {
	it('blurs input and focuses terminal output', () => {
		setActiveSession({ inputMode: 'ai' });
		const { deps, e } = pressKey('Escape');

		expect(e.preventDefault).toHaveBeenCalled();
		expect(deps.inputRef.current!.blur).toHaveBeenCalled();
		expect(deps.terminalOutputRef.current!.focus).toHaveBeenCalled();
	});
});

// ============================================================================
// Command history (ArrowUp in terminal mode)
// ============================================================================

describe('Command history', () => {
	it('opens command history on ArrowUp in terminal mode', () => {
		setActiveSession({ inputMode: 'terminal' });
		const { e } = pressKey('ArrowUp', {}, { inputValue: 'git st' });

		expect(e.preventDefault).toHaveBeenCalled();
		expect(mockInputContext.setCommandHistoryOpen).toHaveBeenCalledWith(true);
		expect(mockInputContext.setCommandHistoryFilter).toHaveBeenCalledWith('git st');
		expect(mockInputContext.setCommandHistorySelectedIndex).toHaveBeenCalledWith(0);
	});

	it('does not open command history on ArrowUp in AI mode', () => {
		setActiveSession({ inputMode: 'ai' });
		pressKey('ArrowUp');

		expect(mockInputContext.setCommandHistoryOpen).not.toHaveBeenCalled();
	});
});

// ============================================================================
// Tab completion trigger
// ============================================================================

describe('Tab completion trigger', () => {
	it('prevents default Tab in all modes', () => {
		setActiveSession({ inputMode: 'ai' });
		const { e } = pressKey('Tab');
		expect(e.preventDefault).toHaveBeenCalled();
	});

	describe('while the voice HUD cycles its mode on Tab', () => {
		afterEach(() => {
			useVoiceUiStore.setState({ tabCyclesMode: false });
		});

		it('leaves Tab unclaimed in AI mode, where the composer only swallows it', () => {
			// The HUD's listener runs in the bubble phase and stands down for a key
			// that was already claimed. The AI composer has no use for Tab, so
			// claiming it here would make the HUD's Tab dead in the one place focus
			// usually is.
			useVoiceUiStore.setState({ tabCyclesMode: true });
			setActiveSession({ inputMode: 'ai' });
			const deps = createMockDeps();
			const { result } = renderHook(() => useInputKeyDown(deps));
			const e = createMockKeyEvent('Tab');

			act(() => {
				result.current.handleInputKeyDown(e);
			});

			expect(e.preventDefault).not.toHaveBeenCalled();
		});

		it('keeps Tab for a shell line, where completion is a real use of the key', () => {
			useVoiceUiStore.setState({ tabCyclesMode: true });
			setActiveSession({ inputMode: 'terminal' });
			const suggestions = [{ value: 'src/', type: 'folder' as const, label: 'src/' }] as any;
			const deps = createMockDeps({
				inputValue: 'sr',
				getTabCompletionSuggestions: vi.fn().mockReturnValue(suggestions),
			});
			const { result } = renderHook(() => useInputKeyDown(deps));
			const e = createMockKeyEvent('Tab');

			act(() => {
				result.current.handleInputKeyDown(e);
			});

			expect(e.preventDefault).toHaveBeenCalled();
			expect(deps.setInputValue).toHaveBeenCalledWith('src/');
		});
	});

	it('auto-completes single suggestion in terminal mode', () => {
		setActiveSession({ inputMode: 'terminal' });
		const suggestions = [{ value: 'src/', type: 'folder' as const, label: 'src/' }] as any;
		const { deps } = pressKey(
			'Tab',
			{},
			{ inputValue: 'sr', getTabCompletionSuggestions: vi.fn().mockReturnValue(suggestions) }
		);

		// Terminal mode passes commandMode=false, so completion resolves against
		// shellCwd and the shell history rather than the agent's cwd.
		expect(deps.getTabCompletionSuggestions).toHaveBeenCalledWith('sr', 'all', false);
		expect(deps.setInputValue).toHaveBeenCalledWith('src/');
	});

	it('opens dropdown for multiple suggestions', () => {
		setActiveSession({ inputMode: 'terminal' });
		const suggestions = [
			{ value: 'src/', type: 'folder', label: 'src/' },
			{ value: 'scripts/', type: 'folder', label: 'scripts/' },
		] as any;
		pressKey(
			'Tab',
			{},
			{ inputValue: 's', getTabCompletionSuggestions: vi.fn().mockReturnValue(suggestions) }
		);

		expect(mockInputContext.setSelectedTabCompletionIndex).toHaveBeenCalledWith(0);
		expect(mockInputContext.setTabCompletionFilter).toHaveBeenCalledWith('all');
		expect(mockInputContext.setTabCompletionOpen).toHaveBeenCalledWith(true);
	});

	it.each([
		['empty input', ''],
		['whitespace-only input', '   '],
	])('does nothing for %s', (_label, inputValue) => {
		setActiveSession({ inputMode: 'terminal' });
		const { deps } = pressKey('Tab', {}, { inputValue });

		expect(deps.getTabCompletionSuggestions).not.toHaveBeenCalled();
	});

	it('does nothing when no suggestions', () => {
		setActiveSession({ inputMode: 'terminal' });
		const { deps } = pressKey(
			'Tab',
			{},
			{ inputValue: 'zzz', getTabCompletionSuggestions: vi.fn().mockReturnValue([]) }
		);

		expect(deps.setInputValue).not.toHaveBeenCalled();
		expect(mockInputContext.setTabCompletionOpen).not.toHaveBeenCalled();
	});

	it('does not trigger in AI mode', () => {
		setActiveSession({ inputMode: 'ai' });
		const { deps } = pressKey(
			'Tab',
			{},
			{
				inputValue: 'src',
				getTabCompletionSuggestions: vi.fn().mockReturnValue([{ value: 'src/' }]),
			}
		);

		expect(deps.getTabCompletionSuggestions).not.toHaveBeenCalled();
	});

	it('does not trigger when slash command open', () => {
		setActiveSession({ inputMode: 'terminal' });
		mockInputContext.slashCommandOpen = true;
		const { deps } = pressKey(
			'Tab',
			{},
			{
				inputValue: '/he',
				allSlashCommands: [{ command: '/help', description: 'Help' }],
			}
		);

		expect(deps.getTabCompletionSuggestions).not.toHaveBeenCalled();
	});
});

// ============================================================================
// Forced parallel send shortcut
// ============================================================================

describe('Forced parallel send shortcut', () => {
	it.each([
		['Cmd+Shift+Enter', { metaKey: true, shiftKey: true }],
		['Ctrl+Shift+Enter', { ctrlKey: true, shiftKey: true }],
	])('%s calls processInput with forceParallel in AI mode', (_label, modifiers) => {
		setActiveSession({ inputMode: 'ai' });
		setForcedParallelConfig(true);
		// Non-empty input - empty input takes the `triggerForceSendQueued` event branch instead.
		const { deps, e } = pressKey('Enter', modifiers, { inputValue: 'hello' });

		expect(e.preventDefault).toHaveBeenCalled();
		expect(deps.processInput).toHaveBeenCalledWith(undefined, { forceParallel: true });
	});

	it('leaves the chord to the IME mid-composition (Safari keyCode 229)', () => {
		beginImeComposition();
		setActiveSession({ inputMode: 'ai' });
		setForcedParallelConfig(true);
		const { deps, e } = pressKey(
			'Enter',
			{
				metaKey: true,
				shiftKey: true,
				keyCode: 229,
				nativeEvent: { isComposing: false },
			},
			{ inputValue: 'hello' }
		);

		expect(e.preventDefault).not.toHaveBeenCalled();
		expect(deps.processInput).not.toHaveBeenCalled();
	});

	it.each([
		['when the shortcut fires', 'hello', true],
		['on empty-input force-send-queued path', '', false],
	])('records forcedParallelSend shortcut usage %s', (_label, inputValue, checkStatsMock) => {
		setActiveSession({ inputMode: 'ai' });
		setForcedParallelConfig(true, ['Meta', 'Shift', 'Enter'], {
			keyboardMasteryStats: { ...EMPTY_MASTERY_STATS, usedShortcuts: [] },
		});
		pressKey('Enter', { metaKey: true, shiftKey: true }, { inputValue });

		const used = useSettingsStore.getState().keyboardMasteryStats.usedShortcuts;
		expect(used).toContain('forcedParallelSend');
		if (checkStatsMock) {
			expect(vi.mocked(window.maestro.stats.recordShortcutUsage)).toHaveBeenCalledWith(
				expect.any(Number),
				'forcedParallelSend'
			);
		}
	});

	it('does NOT trigger forced parallel in terminal mode', () => {
		setActiveSession({ inputMode: 'terminal' });
		setForcedParallelConfig(true);
		const { deps } = pressKey('Enter', { metaKey: true, shiftKey: true });

		expect(deps.processInput).not.toHaveBeenCalled();
	});

	it('does NOT trigger forced parallel when feature is disabled', () => {
		setActiveSession({ inputMode: 'ai' });
		setForcedParallelConfig(false);
		const { deps } = pressKey('Enter', { metaKey: true, shiftKey: true });

		expect(deps.processInput).not.toHaveBeenCalledWith(undefined, { forceParallel: true });
	});

	it('runs from the window event when focus is outside the composer', () => {
		// The chord acts on the tab's queue, which is drawn in the transcript -
		// requiring focus in the textarea made it look broken from the one place
		// the user was looking at the thing it force-sends.
		setActiveSession({ inputMode: 'ai' });
		useSettingsStore.setState({ forcedParallelExecution: true } as any);
		const deps = createMockDeps({ inputValue: 'hello' });
		renderHook(() => useInputKeyDown(deps));

		act(() => {
			window.dispatchEvent(new CustomEvent(FORCED_PARALLEL_SEND_EVENT));
		});

		expect(deps.processInput).toHaveBeenCalledWith(undefined, { forceParallel: true });
	});

	it('force-sends the newest queued item from the window event on an empty draft', () => {
		setActiveSession({ inputMode: 'ai' });
		useSettingsStore.setState({ forcedParallelExecution: true } as any);
		const deps = createMockDeps({ inputValue: '' });
		renderHook(() => useInputKeyDown(deps));

		const queued = vi.fn();
		window.addEventListener('maestro:triggerForceSendQueued', queued);
		act(() => {
			window.dispatchEvent(new CustomEvent(FORCED_PARALLEL_SEND_EVENT));
		});
		window.removeEventListener('maestro:triggerForceSendQueued', queued);

		expect(queued).toHaveBeenCalledTimes(1);
		expect(deps.processInput).not.toHaveBeenCalled();
	});

	it.each([
		['Design Mode chips', { stagedDesignPicks: [createMockDesignPick()] }],
		['staged images', { stagedImages: ['data:image/png;base64,AAAA'] }],
	])(
		'sends a draft of only %s in parallel instead of force-sending the queue',
		(_label, staged) => {
			// No text, but the tab still holds a draft Enter would send, so the chord
			// sends that draft rather than reaching past it into the queue.
			const tab = createMockAITab({ id: 'tab-1', ...staged });
			setActiveSession({ inputMode: 'ai', aiTabs: [tab], activeTabId: tab.id });
			useSettingsStore.setState({ forcedParallelExecution: true } as any);
			const deps = createMockDeps({ inputValue: '' });
			renderHook(() => useInputKeyDown(deps));

			const queued = vi.fn();
			window.addEventListener('maestro:triggerForceSendQueued', queued);
			act(() => {
				window.dispatchEvent(new CustomEvent(FORCED_PARALLEL_SEND_EVENT));
			});
			window.removeEventListener('maestro:triggerForceSendQueued', queued);

			expect(queued).not.toHaveBeenCalled();
			expect(deps.processInput).toHaveBeenCalledWith(undefined, { forceParallel: true });
		}
	);

	it('ignores the window event when the feature is disabled or not in AI mode', () => {
		// Same gates as the keydown path - one runner, so they cannot drift.
		setActiveSession({ inputMode: 'ai' });
		useSettingsStore.setState({ forcedParallelExecution: false } as any);
		const deps = createMockDeps({ inputValue: 'hello' });
		renderHook(() => useInputKeyDown(deps));
		act(() => {
			window.dispatchEvent(new CustomEvent(FORCED_PARALLEL_SEND_EVENT));
		});
		expect(deps.processInput).not.toHaveBeenCalled();

		setActiveSession({ inputMode: 'terminal' });
		useSettingsStore.setState({ forcedParallelExecution: true } as any);
		const termDeps = createMockDeps({ inputValue: 'hello' });
		renderHook(() => useInputKeyDown(termDeps));
		act(() => {
			window.dispatchEvent(new CustomEvent(FORCED_PARALLEL_SEND_EVENT));
		});
		expect(termDeps.processInput).not.toHaveBeenCalled();
	});

	it('respects custom shortcut configuration', () => {
		setActiveSession({ inputMode: 'ai' });
		setForcedParallelConfig(true, ['Alt', 'Enter']);
		const deps = createMockDeps({ inputValue: 'hello' });
		const { result } = renderHook(() => useInputKeyDown(deps));

		// Default shortcut (Meta+Shift+Enter) should NOT trigger
		act(() => {
			result.current.handleInputKeyDown(
				createMockKeyEvent('Enter', { metaKey: true, shiftKey: true })
			);
		});
		expect(deps.processInput).not.toHaveBeenCalledWith(undefined, { forceParallel: true });

		// Custom shortcut (Alt+Enter) SHOULD trigger
		act(() => {
			result.current.handleInputKeyDown(createMockKeyEvent('Enter', { altKey: true }));
		});
		expect(deps.processInput).toHaveBeenCalledWith(undefined, { forceParallel: true });
	});
});

// ============================================================================
// Steer Running Turn shortcut
// ============================================================================

describe('Steer Running Turn shortcut', () => {
	beforeEach(() => {
		vi.mocked(steerNewestQueuedMessage).mockClear();
	});

	it('Opt+Cmd+Enter sends the draft flagged to steer', () => {
		setActiveSession({ inputMode: 'ai' });
		const { deps, e } = pressKey('Enter', STEER_CHORD, { inputValue: 'go left instead' });

		expect(e.preventDefault).toHaveBeenCalled();
		// Exactly once: the Enter rules below the chord must not also send it plain.
		expect(deps.processInput).toHaveBeenCalledTimes(1);
		expect(deps.processInput).toHaveBeenCalledWith(undefined, { steer: true });
		expect(steerNewestQueuedMessage).not.toHaveBeenCalled();
	});

	it('steers the newest queued message on the active tab when the draft is empty', () => {
		setActiveSession({ inputMode: 'ai', activeTabId: 'tab-7' });
		const { deps, e } = pressKey('Enter', STEER_CHORD, { inputValue: '   ' });

		expect(e.preventDefault).toHaveBeenCalled();
		expect(steerNewestQueuedMessage).toHaveBeenCalledWith('session-1', 'tab-7');
		expect(deps.processInput).not.toHaveBeenCalled();
	});

	it('treats staged images as a draft, never steering an older message instead', () => {
		// A steer does not ask first and cannot be taken back, so an image-only
		// draft must go down the send path (which then says images cannot steer).
		setActiveSession({
			inputMode: 'ai',
			activeTabId: 'tab-7',
			aiTabs: [{ id: 'tab-7', stagedImages: ['data:image/png;base64,AA'] }],
		});
		const { deps } = pressKey('Enter', STEER_CHORD, { inputValue: '' });

		expect(deps.processInput).toHaveBeenCalledWith(undefined, { steer: true });
		expect(steerNewestQueuedMessage).not.toHaveBeenCalled();
	});

	it('does nothing while a group chat covers the agent', () => {
		setActiveSession({ inputMode: 'ai' });
		useGroupChatStore.setState({ activeGroupChatId: 'room-1' } as any);
		const deps = createMockDeps({ inputValue: 'hello' });
		renderHook(() => useInputKeyDown(deps));

		try {
			act(() => {
				window.dispatchEvent(new CustomEvent(STEER_SEND_EVENT));
			});
			expect(deps.processInput).not.toHaveBeenCalled();
			expect(steerNewestQueuedMessage).not.toHaveBeenCalled();
		} finally {
			useGroupChatStore.setState({ activeGroupChatId: null } as any);
		}
	});

	it('ignores the chord while an IME is composing', () => {
		setActiveSession({ inputMode: 'ai' });
		const { deps } = pressKey(
			'Enter',
			{ ...STEER_CHORD, nativeEvent: { isComposing: true } },
			{ inputValue: 'hello' }
		);

		// Not steered, and not passed on to the Enter rules as a plain send either.
		expect(deps.processInput).not.toHaveBeenCalled();
	});

	it('needs no feature flag, unlike Forced Parallel Send', () => {
		setActiveSession({ inputMode: 'ai' });
		useSettingsStore.setState({ forcedParallelExecution: false } as any);
		const { deps } = pressKey('Enter', STEER_CHORD, { inputValue: 'hello' });

		expect(deps.processInput).toHaveBeenCalledWith(undefined, { steer: true });
	});

	it('records steerSend shortcut usage', () => {
		setActiveSession({ inputMode: 'ai' });
		useSettingsStore.setState({
			keyboardMasteryStats: { ...EMPTY_MASTERY_STATS, usedShortcuts: [] },
		} as any);
		pressKey('Enter', STEER_CHORD, { inputValue: 'hello' });

		expect(useSettingsStore.getState().keyboardMasteryStats.usedShortcuts).toContain('steerSend');
	});

	it('does nothing in terminal mode', () => {
		setActiveSession({ inputMode: 'terminal' });
		const { deps } = pressKey('Enter', STEER_CHORD, { inputValue: 'ls' });

		expect(deps.processInput).not.toHaveBeenCalledWith(undefined, { steer: true });
		expect(steerNewestQueuedMessage).not.toHaveBeenCalled();
	});

	it('is off when the binding is cleared', () => {
		// "Optional": an empty binding turns the chord off, and the keystroke falls
		// through to the ordinary Enter rules.
		setActiveSession({ inputMode: 'ai' });
		setShortcut('steerSend', 'Steer Running Turn', []);
		const { deps } = pressKey('Enter', STEER_CHORD, { inputValue: 'hello' });

		expect(deps.processInput).not.toHaveBeenCalledWith(undefined, { steer: true });
	});

	it('honors a rebind to a key that is not Enter', () => {
		setActiveSession({ inputMode: 'ai' });
		setShortcut('steerSend', 'Steer Running Turn', ['Meta', 'Shift', 'u']);
		const { deps } = pressKey('u', { metaKey: true, shiftKey: true }, { inputValue: 'hello' });

		expect(deps.processInput).toHaveBeenCalledWith(undefined, { steer: true });
	});

	it('runs from the window event, for the global handler and the palette', () => {
		setActiveSession({ inputMode: 'ai', activeTabId: 'tab-7' });
		const deps = createMockDeps({ inputValue: 'hello' });
		renderHook(() => useInputKeyDown(deps));

		act(() => {
			window.dispatchEvent(new CustomEvent(STEER_SEND_EVENT));
		});
		expect(deps.processInput).toHaveBeenCalledWith(undefined, { steer: true });

		const emptyDeps = createMockDeps({ inputValue: '' });
		renderHook(() => useInputKeyDown(emptyDeps));
		act(() => {
			window.dispatchEvent(new CustomEvent(STEER_SEND_EVENT));
		});
		expect(steerNewestQueuedMessage).toHaveBeenCalledWith('session-1', 'tab-7');
		expect(emptyDeps.processInput).not.toHaveBeenCalled();
	});
});

describe('Queue Held (window event)', () => {
	it('queues the draft held', () => {
		setActiveSession({ inputMode: 'ai', activeTabId: 'tab-7' });
		const deps = createMockDeps({ inputValue: 'hello' });
		renderHook(() => useInputKeyDown(deps));
		act(() => {
			window.dispatchEvent(new CustomEvent(HOLD_SEND_EVENT));
		});
		expect(deps.processInput).toHaveBeenCalledWith(undefined, { hold: true });
	});

	it('says there is nothing to hold with an empty draft', () => {
		setActiveSession({ inputMode: 'ai', activeTabId: 'tab-7' });
		useCenterFlashStore.getState().setActive(null);
		const deps = createMockDeps({ inputValue: '   ' });
		renderHook(() => useInputKeyDown(deps));
		act(() => {
			requestHoldSend();
		});
		expect(deps.processInput).not.toHaveBeenCalled();
		expect(useCenterFlashStore.getState().active?.message).toBe('Nothing to hold');
	});
});

// ============================================================================
// Edge cases
// ============================================================================

describe('Edge cases', () => {
	it('handles missing activeSession gracefully', () => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' } as any);
		const { deps } = pressKey('Enter');

		// With no active session, enterToSendAI applies (undefined check)
		expect(deps.processInput).toHaveBeenCalled();
	});

	it('handles null inputRef gracefully', () => {
		setActiveSession({ inputMode: 'ai' });
		const { e } = pressKey('Escape', {}, { inputRef: { current: null } as any });

		expect(e.preventDefault).toHaveBeenCalled();
	});
});

// ============================================================================
// Additional coverage - Tab completion navigation
// ============================================================================

describe('Tab completion navigation - additional', () => {
	beforeEach(() => {
		mockInputContext.tabCompletionOpen = true;
		mockInputContext.selectedTabCompletionIndex = 0;
		setActiveSession({ inputMode: 'terminal' });
	});

	it('Enter with out-of-bounds index closes dropdown without setting input', () => {
		mockInputContext.selectedTabCompletionIndex = 10;
		const { deps } = pressKey('Enter', {}, { tabCompletionSuggestions: TAB_SUGGESTIONS });

		expect(deps.setInputValue).not.toHaveBeenCalled();
		expect(mockInputContext.setTabCompletionOpen).toHaveBeenCalledWith(false);
	});

	it('ArrowDown with single suggestion clamps to 0', () => {
		const singleSuggestion = [{ value: 'only/', type: 'folder' as const, label: 'only/' }] as any;
		mockInputContext.selectedTabCompletionIndex = 0;
		pressKey('ArrowDown', {}, { tabCompletionSuggestions: singleSuggestion });

		expect(mockInputContext.setSelectedTabCompletionIndex).toHaveBeenCalledWith(0);
	});

	it('Shift+Tab in git repo wraps backwards from all to file', () => {
		setActiveSession({ inputMode: 'terminal', isGitRepo: true });
		mockInputContext.tabCompletionFilter = 'all';
		pressKey('Tab', { shiftKey: true }, { tabCompletionSuggestions: TAB_SUGGESTIONS });

		expect(mockInputContext.setTabCompletionFilter).toHaveBeenCalledWith('file');
		expect(mockInputContext.setSelectedTabCompletionIndex).toHaveBeenCalledWith(0);
	});
});

// ============================================================================
// Additional coverage - @ mention completion
// ============================================================================

describe('@ mention completion - additional', () => {
	beforeEach(() => {
		mockInputContext.atMentionOpen = true;
		mockInputContext.selectedAtMentionIndex = 0;
		setActiveSession({ inputMode: 'ai' });
	});

	it('Tab/Enter with out-of-bounds index still closes and clears state', () => {
		mockInputContext.selectedAtMentionIndex = 10;
		mockInputContext.atMentionStartIndex = 5;
		mockInputContext.atMentionFilter = 'xyz';
		const { deps } = pressKey(
			'Enter',
			{},
			{ atMentionItems: AT_MENTIONS, inputValue: 'test @xyz' }
		);

		expect(deps.setInputValue).not.toHaveBeenCalled();
		expect(mockInputContext.setAtMentionOpen).toHaveBeenCalledWith(false);
		expect(mockInputContext.setAtMentionFilter).toHaveBeenCalledWith('');
		expect(mockInputContext.setAtMentionStartIndex).toHaveBeenCalledWith(-1);
	});

	it.each([
		[
			'accept with empty atMentionFilter (just "@" typed)',
			'Enter',
			'',
			6,
			'hello @ world',
			'hello @src/app.ts world',
		],
		[
			'accept when atMentionStartIndex is at start of input (0)',
			'Tab',
			'app',
			0,
			'@app rest',
			'@src/app.ts rest',
		],
	])('%s', (_label, key, filter, startIndex, inputValue, expected) => {
		mockInputContext.atMentionFilter = filter;
		mockInputContext.atMentionStartIndex = startIndex;
		const { deps } = pressKey(key, {}, { atMentionItems: AT_MENTIONS, inputValue });

		expect(deps.setInputValue).toHaveBeenCalledWith(expected);
	});
});

// ============================================================================
// Additional coverage - Slash command autocomplete
// ============================================================================

describe('Slash command autocomplete - additional', () => {
	beforeEach(() => {
		mockInputContext.slashCommandOpen = true;
		mockInputContext.selectedSlashCommandIndex = 0;
	});

	it.each([
		['ArrowDown clamps at bottom of filtered command list', 'ArrowDown', 2],
		['ArrowUp clamps at top (0)', 'ArrowUp', 0],
	])('%s', (_label, key, index) => {
		setActiveSession({ inputMode: 'ai' });
		mockInputContext.selectedSlashCommandIndex = index;
		pressKey(key, {}, { inputValue: '/', allSlashCommands: SLASH_COMMANDS });

		expect(mockInputContext.setSelectedSlashCommandIndex).toHaveBeenCalled();
	});

	it('Enter with out-of-bounds selectedSlashCommandIndex does not set input', () => {
		setActiveSession({ inputMode: 'ai' });
		mockInputContext.selectedSlashCommandIndex = 99;
		const { deps } = pressKey(
			'Enter',
			{},
			{ inputValue: '/xyz', allSlashCommands: SLASH_COMMANDS }
		);

		expect(deps.setInputValue).not.toHaveBeenCalled();
	});

	it('filtering is case-insensitive', () => {
		setActiveSession({ inputMode: 'ai' });
		const { deps } = pressKey(
			'Enter',
			{},
			{ inputValue: '/HEL', allSlashCommands: SLASH_COMMANDS }
		);

		expect(deps.setInputValue).toHaveBeenCalledWith('/help ');
	});

	it('regular key during slashCommandOpen returns early without reaching enter-to-send', () => {
		setActiveSession({ inputMode: 'ai' });
		const { deps } = pressKey('l', {}, { inputValue: '/he', allSlashCommands: SLASH_COMMANDS });

		expect(deps.processInput).not.toHaveBeenCalled();
		expect(deps.setInputValue).not.toHaveBeenCalled();
	});
});

// ============================================================================
// Additional coverage - Enter-to-send
// ============================================================================

describe('Enter-to-send - additional', () => {
	it('Enter+Meta when enterToSendAI=true also sends', () => {
		setActiveSession({ inputMode: 'ai' });
		useSettingsStore.setState({ enterToSendAI: true } as any);
		const { deps } = pressKey('Enter', { metaKey: true });

		expect(deps.processInput).toHaveBeenCalled();
	});

	it('no active session uses undefined inputMode, falls to AI enterToSend setting', () => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' } as any);
		useSettingsStore.setState({ enterToSendAI: false } as any);
		const deps = createMockDeps();
		const { result } = renderHook(() => useInputKeyDown(deps));

		act(() => result.current.handleInputKeyDown(createMockKeyEvent('Enter')));
		expect(deps.processInput).not.toHaveBeenCalled();

		act(() => result.current.handleInputKeyDown(createMockKeyEvent('Enter', { metaKey: true })));
		expect(deps.processInput).toHaveBeenCalled();
	});
});

// ============================================================================
// Additional coverage - Escape key
// ============================================================================

describe('Escape key - additional', () => {
	it('does not crash when terminalOutputRef is null', () => {
		setActiveSession({ inputMode: 'ai' });
		const { deps, e } = pressKey('Escape', {}, { terminalOutputRef: { current: null } as any });

		expect(e.preventDefault).toHaveBeenCalled();
		expect(deps.inputRef.current!.blur).toHaveBeenCalled();
	});

	it('does not crash when both inputRef and terminalOutputRef are null', () => {
		setActiveSession({ inputMode: 'ai' });
		const { e } = pressKey(
			'Escape',
			{},
			{ inputRef: { current: null } as any, terminalOutputRef: { current: null } as any }
		);

		expect(e.preventDefault).toHaveBeenCalled();
	});
});

// ============================================================================
// Additional coverage - Command history
// ============================================================================

describe('Command history - additional', () => {
	it('opens with empty filter when inputValue is empty in terminal mode', () => {
		setActiveSession({ inputMode: 'terminal' });
		pressKey('ArrowUp', {}, { inputValue: '' });

		expect(mockInputContext.setCommandHistoryOpen).toHaveBeenCalledWith(true);
		expect(mockInputContext.setCommandHistoryFilter).toHaveBeenCalledWith('');
		expect(mockInputContext.setCommandHistorySelectedIndex).toHaveBeenCalledWith(0);
	});
});

// ============================================================================
// Additional coverage - General edge cases
// ============================================================================

describe('General edge cases - additional', () => {
	it('ArrowDown with no active session and no dropdowns open is a no-op', () => {
		useSessionStore.setState({ sessions: [], activeSessionId: '' } as any);
		const { deps, e } = pressKey('ArrowDown');

		expect(e.preventDefault).not.toHaveBeenCalled();
		expect(deps.setInputValue).not.toHaveBeenCalled();
		expect(deps.processInput).not.toHaveBeenCalled();
	});

	it.each([
		['regular letter key press falls through all handlers without action', 'a'],
		['Backspace key falls through without action', 'Backspace'],
	])('%s', (_label, key) => {
		setActiveSession({ inputMode: 'ai' });
		const { deps, e } = pressKey(key);

		expect(e.preventDefault).not.toHaveBeenCalled();
		expect(deps.processInput).not.toHaveBeenCalled();
		expect(deps.setInputValue).not.toHaveBeenCalled();
	});

	describe('command mode exit', () => {
		// The `!` gesture consumes the bang, so there is no character left to
		// delete. Escape and Backspace on an empty command line are the way out.
		const commandModeOverrides = (overrides: MockDepsOverrides = {}): MockDepsOverrides => ({
			getCommandMode: () => 'shell',
			...overrides,
		});

		it.each(['Escape', 'Backspace'])('exits on %s when the line is empty', (key) => {
			setActiveSession({ inputMode: 'ai' });
			const { deps, e } = pressKey(key, {}, commandModeOverrides({ inputValue: '' }));

			expect(deps.setCommandMode).toHaveBeenCalledWith('off');
			expect(e.preventDefault).toHaveBeenCalled();
		});

		it.each(['Escape', 'Backspace'])(
			'does NOT exit on composing %s when the line is empty',
			(key) => {
				beginImeComposition();
				for (const ime of [
					{ nativeEvent: { isComposing: true }, keyCode: 229 },
					{ nativeEvent: { isComposing: false }, keyCode: 229 },
				]) {
					setActiveSession({ inputMode: 'ai' });
					const { deps, e } = pressKey(key, ime, commandModeOverrides({ inputValue: '' }));

					expect(deps.setCommandMode).not.toHaveBeenCalled();
					expect(e.preventDefault).not.toHaveBeenCalled();
				}
			}
		);

		it.each(['Escape', 'Backspace'])('does NOT exit on %s with a half-typed command', (key) => {
			setActiveSession({ inputMode: 'ai' });
			const { deps } = pressKey(key, {}, commandModeOverrides({ inputValue: 'git pu' }));

			expect(deps.setCommandMode).not.toHaveBeenCalled();
		});

		it('leaves Escape alone outside command mode', () => {
			setActiveSession({ inputMode: 'ai' });
			const { deps } = pressKey('Escape', {}, { inputValue: '' });

			expect(deps.setCommandMode).not.toHaveBeenCalled();
			expect(deps.inputRef.current!.blur).toHaveBeenCalled();
		});

		it('does not hijack Backspace in a terminal tab', () => {
			setActiveSession({ inputMode: 'terminal' });
			const { deps } = pressKey('Backspace', {}, commandModeOverrides({ inputValue: '' }));

			expect(deps.setCommandMode).not.toHaveBeenCalled();
		});

		it('stops the event so the window Escape handler cannot steal focus', () => {
			// `useKeyboardNavigation.handleEscapeInMain` is a WINDOW-level keydown
			// listener that blurs the composer on any Escape pressed while it has focus.
			// Stopping propagation prevents that listener from undoing focus.
			setActiveSession({ inputMode: 'ai' });
			const { deps, e } = pressKey('Escape', {}, commandModeOverrides({ inputValue: '' }));

			expect(deps.setCommandMode).toHaveBeenCalledWith('off');
			expect(e.stopPropagation).toHaveBeenCalled();
			expect(deps.inputRef.current!.focus).toHaveBeenCalled();
			expect(deps.inputRef.current!.blur).not.toHaveBeenCalled();
			expect(deps.terminalOutputRef.current!.focus).not.toHaveBeenCalled();
		});

		it('exits on Escape when the line is only whitespace', () => {
			setActiveSession({ inputMode: 'ai' });
			const { deps } = pressKey('Escape', {}, commandModeOverrides({ inputValue: '   ' }));

			expect(deps.setCommandMode).toHaveBeenCalledWith('off');
			expect(deps.inputRef.current!.focus).toHaveBeenCalled();
			expect(deps.inputRef.current!.blur).not.toHaveBeenCalled();
		});

		it('does NOT exit on Backspace over whitespace - that is an edit', () => {
			setActiveSession({ inputMode: 'ai' });
			const { deps } = pressKey('Backspace', {}, commandModeOverrides({ inputValue: '   ' }));

			expect(deps.setCommandMode).not.toHaveBeenCalled();
		});

		it('opens completion on Tab for an EMPTY command line', () => {
			setActiveSession({ inputMode: 'ai' });
			const getTabCompletionSuggestions = vi.fn().mockReturnValue([
				{ value: 'git status', displayText: 'git status', type: 'history' },
				{ value: 'npm test', displayText: 'npm test', type: 'history' },
			]);
			pressKey('Tab', {}, commandModeOverrides({ inputValue: '', getTabCompletionSuggestions }));

			expect(getTabCompletionSuggestions).toHaveBeenCalledWith('', 'all', true);
		});
	});

	it('handleInputKeyDown return value is stable across re-renders', () => {
		const deps = createMockDeps();
		const { result, rerender } = renderHook(() => useInputKeyDown(deps));
		const first = result.current.handleInputKeyDown;
		rerender();
		expect(result.current.handleInputKeyDown).toBe(first);
	});
});

// ============================================================================
// AI command mode
// ============================================================================

describe('useInputKeyDown - AI command mode', () => {
	const SESSION_ID = 'session-1';
	const TAB_ID = 'tab-1';
	const ENTRY_KEY = `${SESSION_ID}:${TAB_ID}`;

	const aiModeOverrides = (overrides: MockDepsOverrides = {}): MockDepsOverrides => ({
		getCommandMode: () => 'ai',
		...overrides,
	});

	beforeEach(() => {
		useAiCommandStore.setState({ entries: {} });
		setActiveSession({ activeTabId: TAB_ID });
	});

	describe('the ladder', () => {
		it('Escape on an empty AI command line steps back to command mode', () => {
			const { deps, e } = pressKey('Escape', {}, aiModeOverrides({ inputValue: '' }));

			expect(deps.setCommandMode).toHaveBeenCalledWith('shell');
			expect(e.stopPropagation).toHaveBeenCalled();
		});
	});

	describe('answering a proposal', () => {
		it('arrow keys move between Run and Cancel', () => {
			seedAiCommandCard({ command: 'du -sh *' });
			const deps = createMockDeps(aiModeOverrides());
			const { result } = renderHook(() => useInputKeyDown(deps));

			act(() => result.current.handleInputKeyDown(createMockKeyEvent('ArrowRight')));
			expect(useAiCommandStore.getState().entries[ENTRY_KEY].choice).toBe('cancel');

			act(() => result.current.handleInputKeyDown(createMockKeyEvent('ArrowLeft')));
			expect(useAiCommandStore.getState().entries[ENTRY_KEY].choice).toBe('run');
		});

		it('defaults to Run, so Enter runs the proposed command', () => {
			seedAiCommandCard({ command: 'du -sh *' });
			pressKey('Enter', {}, aiModeOverrides());

			expect(acceptAiCommand).toHaveBeenCalledTimes(1);
			expect(vi.mocked(acceptAiCommand).mock.calls[0][1]).toMatchObject({ command: 'du -sh *' });
		});

		it('Enter on Cancel declines and hands the request back for editing', () => {
			seedAiCommandCard({ command: 'du -sh *', choice: 'cancel' });
			const { deps } = pressKey('Enter', {}, aiModeOverrides());

			expect(acceptAiCommand).not.toHaveBeenCalled();
			expect(deps.setInputValue).toHaveBeenCalledWith('what is eating disk space');
		});

		it('y and n answer without touching the arrows', () => {
			seedAiCommandCard({ command: 'du -sh *' });
			const deps = createMockDeps(aiModeOverrides());
			const { result } = renderHook(() => useInputKeyDown(deps));

			act(() => result.current.handleInputKeyDown(createMockKeyEvent('n')));
			expect(acceptAiCommand).not.toHaveBeenCalled();
			expect(deps.setInputValue).toHaveBeenCalledWith('what is eating disk space');

			seedAiCommandCard({ command: 'du -sh *' });
			act(() => result.current.handleInputKeyDown(createMockKeyEvent('y')));
			expect(acceptAiCommand).toHaveBeenCalledTimes(1);
		});

		it('Escape declines rather than stepping down a rung', () => {
			seedAiCommandCard({ command: 'du -sh *' });
			const { deps, e } = pressKey('Escape', {}, aiModeOverrides());

			expect(deps.setCommandMode).not.toHaveBeenCalled();
			expect(deps.setInputValue).toHaveBeenCalledWith('what is eating disk space');
			expect(e.stopPropagation).toHaveBeenCalled();
		});

		it('Enter while still thinking runs nothing', () => {
			seedAiCommandCard();
			const { deps } = pressKey('Enter', {}, aiModeOverrides());

			expect(acceptAiCommand).not.toHaveBeenCalled();
			expect(deps.processInput).not.toHaveBeenCalled();
		});

		it('Escape while still thinking abandons the request', () => {
			seedAiCommandCard();
			const { deps } = pressKey('Escape', {}, aiModeOverrides());

			expect(dismissAiCommand).toHaveBeenCalledTimes(1);
			expect(deps.setCommandMode).not.toHaveBeenCalled();
		});

		it('Enter after a failure hands the request back so it can be retried', () => {
			seedAiCommandCard({ error: 'the model returned nothing' });
			const { deps } = pressKey('Enter', {}, aiModeOverrides());

			expect(deps.setInputValue).toHaveBeenCalledWith('what is eating disk space');
			expect(acceptAiCommand).not.toHaveBeenCalled();
		});

		it('Backspace cannot sneak past the card by stepping down a rung', () => {
			seedAiCommandCard({ command: 'du -sh *' });
			const { deps } = pressKey('Backspace', {}, aiModeOverrides({ inputValue: '' }));

			expect(deps.setCommandMode).not.toHaveBeenCalled();
		});

		it('leaves a proposal parked on another tab alone', () => {
			seedAiCommandCard({ command: 'du -sh *' });
			setActiveSession({ activeTabId: 'tab-2' });
			const { deps } = pressKey('Escape', {}, aiModeOverrides({ inputValue: '' }));

			expect(deps.setCommandMode).toHaveBeenCalledWith('shell');
		});
	});
});

// ============================================================================
// IME composition: the AI composer's own popovers and key branches
// ============================================================================

describe('IME composition leaves the AI composer branches alone', () => {
	/** Chromium mid-composition, and Safari's confirming Enter after compositionend. */
	const COMPOSING_SHAPES = [
		['isComposing', { nativeEvent: { isComposing: true } }],
		['keyCode 229', { keyCode: 229, nativeEvent: { isComposing: false } }],
	] as const;

	// keyCode 229 counts as IME only while a composition is tracked.
	beforeEach(() => {
		beginImeComposition();
	});

	describe('command proposal card', () => {
		const ENTRY_KEY = 'session-1:tab-1';

		function renderCardHook() {
			const deps = createMockDeps({ getCommandMode: () => 'ai' });
			const { result } = renderHook(() => useInputKeyDown(deps));
			return { deps, press: (e: React.KeyboardEvent) => result.current.handleInputKeyDown(e) };
		}

		beforeEach(() => {
			useAiCommandStore.setState({ entries: {} });
			setActiveSession({ activeTabId: 'tab-1' });
		});

		it.each(COMPOSING_SHAPES)(
			'a composing Enter (%s) does not run, then Enter runs',
			(_, shape) => {
				seedAiCommandCard({ command: 'du -sh *' });
				const { deps, press } = renderCardHook();

				const composing = createMockKeyEvent('Enter', shape);
				act(() => press(composing));
				expect(acceptAiCommand).not.toHaveBeenCalled();
				expect(deps.setInputValue).not.toHaveBeenCalled();
				expect(deps.processInput).not.toHaveBeenCalled();
				expect(composing.preventDefault).not.toHaveBeenCalled();

				const plain = createMockKeyEvent('Enter');
				act(() => press(plain));
				expect(acceptAiCommand).toHaveBeenCalledTimes(1);
				expect(plain.preventDefault).toHaveBeenCalled();
			}
		);

		it.each(COMPOSING_SHAPES)(
			'a composing Enter (%s) on Cancel does not decline, then Enter declines',
			(_, shape) => {
				seedAiCommandCard({ command: 'du -sh *', choice: 'cancel' });
				const { deps, press } = renderCardHook();

				act(() => press(createMockKeyEvent('Enter', shape)));
				expect(dismissAiCommand).not.toHaveBeenCalled();
				expect(deps.setInputValue).not.toHaveBeenCalled();

				act(() => press(createMockKeyEvent('Enter')));
				expect(acceptAiCommand).not.toHaveBeenCalled();
				expect(deps.setInputValue).toHaveBeenCalledWith('what is eating disk space');
			}
		);

		it.each(COMPOSING_SHAPES)(
			'a composing Enter (%s) on an error does not hand the request back, then Enter does',
			(_, shape) => {
				seedAiCommandCard({ error: 'model unavailable' });
				const { deps, press } = renderCardHook();

				act(() => press(createMockKeyEvent('Enter', shape)));
				expect(dismissAiCommand).not.toHaveBeenCalled();

				act(() => press(createMockKeyEvent('Enter')));
				expect(deps.setInputValue).toHaveBeenCalledWith('what is eating disk space');
			}
		);

		it('a composing arrow or Escape neither moves the choice nor declines', () => {
			seedAiCommandCard({ command: 'du -sh *' });
			const { deps, press } = renderCardHook();

			act(() => press(createMockKeyEvent('ArrowRight', { nativeEvent: { isComposing: true } })));
			expect(useAiCommandStore.getState().entries[ENTRY_KEY].choice).toBe('run');

			const escape = createMockKeyEvent('Escape', { keyCode: 229 });
			act(() => press(escape));
			expect(dismissAiCommand).not.toHaveBeenCalled();
			expect(deps.setInputValue).not.toHaveBeenCalled();
			expect(escape.preventDefault).not.toHaveBeenCalled();
			expect(escape.stopPropagation).toHaveBeenCalled();
		});
	});

	describe('shell tab completion', () => {
		const suggestions = TAB_SUGGESTIONS.slice(0, 2);

		beforeEach(() => {
			mockInputContext.tabCompletionOpen = true;
			mockInputContext.selectedTabCompletionIndex = 0;
			setActiveSession({ inputMode: 'terminal' });
		});

		it.each(COMPOSING_SHAPES)(
			'a composing Enter (%s) does not accept, then Enter accepts',
			(_, shape) => {
				const deps = createMockDeps({ tabCompletionSuggestions: suggestions });
				const { result } = renderHook(() => useInputKeyDown(deps));

				const composing = createMockKeyEvent('Enter', shape);
				act(() => result.current.handleInputKeyDown(composing));
				expect(deps.setInputValue).not.toHaveBeenCalled();
				expect(mockInputContext.setTabCompletionOpen).not.toHaveBeenCalled();
				expect(deps.processInput).not.toHaveBeenCalled();
				expect(composing.preventDefault).not.toHaveBeenCalled();

				act(() => result.current.handleInputKeyDown(createMockKeyEvent('Enter')));
				expect(deps.setInputValue).toHaveBeenCalledWith('src/');
				expect(mockInputContext.setTabCompletionOpen).toHaveBeenCalledWith(false);
			}
		);

		it('composing arrows, Tab and Escape leave the dropdown as it is', () => {
			const deps = createMockDeps({ tabCompletionSuggestions: suggestions });
			const { result } = renderHook(() => useInputKeyDown(deps));

			for (const key of ['ArrowDown', 'ArrowUp', 'Tab', 'Escape']) {
				const e = createMockKeyEvent(key, { keyCode: 229 });
				act(() => result.current.handleInputKeyDown(e));
				expect(e.preventDefault).not.toHaveBeenCalled();
			}
			expect(mockInputContext.setSelectedTabCompletionIndex).not.toHaveBeenCalled();
			expect(mockInputContext.setTabCompletionFilter).not.toHaveBeenCalled();
			expect(mockInputContext.setTabCompletionOpen).not.toHaveBeenCalled();
			expect(deps.setInputValue).not.toHaveBeenCalled();
		});
	});

	describe('slash command popover', () => {
		const commands = SLASH_COMMANDS.slice(0, 2);

		beforeEach(() => {
			mockInputContext.slashCommandOpen = true;
			mockInputContext.selectedSlashCommandIndex = 0;
			setActiveSession({ inputMode: 'ai' });
		});

		it.each(COMPOSING_SHAPES)(
			'a composing Enter (%s) does not accept, then Enter accepts',
			(_, shape) => {
				const deps = createMockDeps({ inputValue: '/h', allSlashCommands: commands });
				const { result } = renderHook(() => useInputKeyDown(deps));

				const composing = createMockKeyEvent('Enter', shape);
				act(() => result.current.handleInputKeyDown(composing));
				expect(deps.setInputValue).not.toHaveBeenCalled();
				expect(mockInputContext.setSlashCommandOpen).not.toHaveBeenCalled();
				expect(deps.processInput).not.toHaveBeenCalled();
				expect(composing.preventDefault).not.toHaveBeenCalled();

				act(() => result.current.handleInputKeyDown(createMockKeyEvent('Enter')));
				expect(deps.setInputValue).toHaveBeenCalledWith('/help ');
				expect(mockInputContext.setSlashCommandOpen).toHaveBeenCalledWith(false);
			}
		);

		it('composing arrows, Tab and Escape leave the popover open and the selection put', () => {
			const deps = createMockDeps({ inputValue: '/', allSlashCommands: commands });
			const { result } = renderHook(() => useInputKeyDown(deps));

			const escape = createMockKeyEvent('Escape', { nativeEvent: { isComposing: true } });
			for (const e of [
				createMockKeyEvent('ArrowDown', { keyCode: 229 }),
				createMockKeyEvent('ArrowUp', { keyCode: 229 }),
				createMockKeyEvent('Tab', { keyCode: 229 }),
				escape,
			]) {
				act(() => result.current.handleInputKeyDown(e));
				expect(e.preventDefault).not.toHaveBeenCalled();
			}
			expect(escape.stopPropagation).toHaveBeenCalled();
			expect(mockInputContext.setSelectedSlashCommandIndex).not.toHaveBeenCalled();
			expect(mockInputContext.setSlashCommandOpen).not.toHaveBeenCalled();
			expect(deps.setInputValue).not.toHaveBeenCalled();
		});
	});

	describe('history recall and the Tab trigger', () => {
		it.each(COMPOSING_SHAPES)(
			'a composing ArrowUp (%s) in a terminal does not open history, then ArrowUp does',
			(_, shape) => {
				setActiveSession({ inputMode: 'terminal' });
				const deps = createMockDeps({ inputValue: 'git' });
				const { result } = renderHook(() => useInputKeyDown(deps));

				act(() => result.current.handleInputKeyDown(createMockKeyEvent('ArrowUp', shape)));
				expect(mockInputContext.setCommandHistoryOpen).not.toHaveBeenCalled();

				act(() => result.current.handleInputKeyDown(createMockKeyEvent('ArrowUp')));
				expect(mockInputContext.setCommandHistoryOpen).toHaveBeenCalledWith(true);
			}
		);

		it.each(COMPOSING_SHAPES)(
			'a composing Tab (%s) in AI chat reaches the IME, then Tab is prevented as before',
			(_, shape) => {
				setActiveSession({ inputMode: 'ai' });
				const deps = createMockDeps({ inputValue: 'hello' });
				const { result } = renderHook(() => useInputKeyDown(deps));

				const composing = createMockKeyEvent('Tab', shape);
				act(() => result.current.handleInputKeyDown(composing));
				expect(composing.preventDefault).not.toHaveBeenCalled();

				const plain = createMockKeyEvent('Tab');
				act(() => result.current.handleInputKeyDown(plain));
				expect(plain.preventDefault).toHaveBeenCalled();
			}
		);

		it('a composing Tab in a terminal does not open completion, then Tab does', () => {
			setActiveSession({ inputMode: 'terminal' });
			const deps = createMockDeps({
				inputValue: 'gi',
				getTabCompletionSuggestions: vi.fn().mockReturnValue([
					{ value: 'git', type: 'history', label: 'git' },
					{ value: 'gist', type: 'history', label: 'gist' },
				]),
			});
			const { result } = renderHook(() => useInputKeyDown(deps));

			act(() => result.current.handleInputKeyDown(createMockKeyEvent('Tab', { keyCode: 229 })));
			expect(deps.getTabCompletionSuggestions).not.toHaveBeenCalled();
			expect(mockInputContext.setTabCompletionOpen).not.toHaveBeenCalled();

			act(() => result.current.handleInputKeyDown(createMockKeyEvent('Tab')));
			expect(mockInputContext.setTabCompletionOpen).toHaveBeenCalledWith(true);
		});

		it.each([
			[
				'completes a single matching agent when Tab is pressed on a partial @name',
				[{ id: 'peer-sess', name: 'Codex', toolType: 'codex' }],
				'ask @co',
				undefined,
				'ask @Codex ',
			],
			[
				'completes quoted partial mention on single match with caret at end',
				[{ id: 'peer-alice', name: 'Alice Bob' }],
				'ask @"Alice B',
				undefined,
				'ask @Alice-Bob ',
			],
			[
				'completes quoted partial mention on single match with caret mid-token',
				[{ id: 'peer-alice', name: 'Alice Bob' }],
				'ask @"Alice B" and more',
				11,
				'ask @Alice-Bob and more',
			],
			[
				'completes a dotted agent name with the caret mid-token',
				[{ id: 'peer-dot', name: 'RunMaestro.ai', toolType: 'codex' }],
				'ask @RunMaestr.ai',
				14,
				'ask @RunMaestro.ai ',
			],
			[
				'keeps the sentence full stop when completing a dotted name',
				[{ id: 'peer-dot', name: 'RunMaestro.ai', toolType: 'codex' }],
				'ask @RunMaestro.ai.',
				undefined,
				'ask @RunMaestro.ai .',
			],
		])('%s', (_label, peers, inputValue, caretPos, expected) => {
			seedPeerAgents(peers);
			const depOverrides: MockDepsOverrides = { inputValue };
			if (caretPos !== undefined) {
				const textarea = document.createElement('textarea');
				textarea.value = inputValue;
				textarea.selectionStart = textarea.selectionEnd = caretPos;
				depOverrides.inputRef = { current: textarea };
			}
			const { deps, e } = pressKey('Tab', {}, depOverrides);

			expect(e.preventDefault).toHaveBeenCalled();
			expect(deps.setInputValue).toHaveBeenCalledWith(expected);
		});

		it.each([
			[
				'opens the picker filtered to the partial term when multiple agents match',
				[
					{ id: 'peer-1', name: 'Codex', toolType: 'codex' },
					{ id: 'peer-2', name: 'Copilot', toolType: 'codex' },
				],
				'ask @co',
				'co',
			],
			[
				'opens picker with raw filter on multiple matches for quoted partial mention',
				[
					{ id: 'peer-alice1', name: 'Alice Bob' },
					{ id: 'peer-alice2', name: 'Alice Brown' },
				],
				'ask @"Alice B',
				'"Alice B',
			],
		])('%s', (_label, peers, inputValue, expectedFilter) => {
			seedPeerAgents(peers);
			const { deps, e } = pressKey('Tab', {}, { inputValue });

			expect(e.preventDefault).toHaveBeenCalled();
			expect(mockInputContext.setAtMentionOpen).toHaveBeenCalledWith(true);
			expect(mockInputContext.setAtMentionFilter).toHaveBeenCalledWith(expectedFilter);
			expect(mockInputContext.setAtMentionStartIndex).toHaveBeenCalledWith(4);
			expect(mockInputContext.setSelectedAtMentionIndex).toHaveBeenCalledWith(0);
			expect(mockInputContext.setAtMentionCategory).toHaveBeenCalledWith('agents');
			expect(deps.setInputValue).not.toHaveBeenCalled();
		});

		it('does not complete or open picker for a group name target', () => {
			seedPeerAgents([{ id: 'peer-1', name: 'Peer Agent', groupId: 'grp-core' }], {
				groups: [{ id: 'grp-core', name: 'Core-Team' }],
			});
			const { deps, e } = pressKey('Tab', {}, { inputValue: 'ask @Core' });

			expect(e.preventDefault).toHaveBeenCalled();
			expect(deps.setInputValue).not.toHaveBeenCalled();
			expect(mockInputContext.setAtMentionOpen).not.toHaveBeenCalled();
		});

		it('excludes the active agent itself from Tab completion matches', () => {
			seedPeerAgents([], { active: { name: 'Codex', toolType: 'codex' } });
			const { deps, e } = pressKey('Tab', {}, { inputValue: 'ask @co' });

			expect(e.preventDefault).toHaveBeenCalled();
			expect(deps.setInputValue).not.toHaveBeenCalled();
			expect(mockInputContext.setAtMentionOpen).not.toHaveBeenCalled();
		});

		it('places the caret after the accepted token when the picker accepts mid-text', () => {
			setActiveSession({ inputMode: 'ai' });
			mockInputContext.atMentionOpen = true;
			mockInputContext.selectedAtMentionIndex = 0;
			mockInputContext.atMentionStartIndex = 6;
			mockInputContext.atMentionFilter = 'app';

			const textarea = document.createElement('textarea');
			textarea.value = 'hello @app world';
			const setInputValue = vi.fn((value: string) => {
				textarea.value = value;
			});

			withSyncRaf(() => {
				pressKey(
					'Enter',
					{},
					{
						inputValue: 'hello @app world',
						atMentionItems: [AT_MENTIONS[0]],
						inputRef: { current: textarea },
						setInputValue,
					}
				);
			});

			expect(setInputValue).toHaveBeenCalledWith('hello @src/app.ts world');
			expect(textarea.selectionStart).toBe('hello @src/app.ts '.length);
			expect(textarea.selectionEnd).toBe(textarea.selectionStart);
		});

		it('places the caret after a Tab-completed agent with text after it', () => {
			seedPeerAgents([{ id: 'peer-alice', name: 'Alice Bob' }]);

			const textarea = document.createElement('textarea');
			textarea.value = 'ask @"Alice B" and more';
			textarea.selectionStart = textarea.selectionEnd = 11;
			const setInputValue = vi.fn((value: string) => {
				textarea.value = value;
			});

			withSyncRaf(() => {
				pressKey(
					'Tab',
					{},
					{
						inputValue: 'ask @"Alice B" and more',
						inputRef: { current: textarea },
						setInputValue,
					}
				);
			});

			expect(setInputValue).toHaveBeenCalledWith('ask @Alice-Bob and more');
			expect(textarea.selectionStart).toBe('ask @Alice-Bob '.length);
		});

		it('never completes or counts a dormant Pianola agent', () => {
			useSettingsStore.setState({
				encoreFeatures: {
					...useSettingsStore.getState().encoreFeatures,
					pianola: false,
				},
			} as any);
			seedPeerAgents([
				{ id: 'peer-live', name: 'Pia', toolType: 'codex' },
				{ id: 'peer-dormant', name: 'Pianola', toolType: 'codex', isPianola: true },
			]);
			const { deps, e } = pressKey('Tab', {}, { inputValue: 'ask @pia' });

			expect(e.preventDefault).toHaveBeenCalled();
			expect(deps.setInputValue).toHaveBeenCalledWith('ask @Pia ');
			expect(mockInputContext.setAtMentionOpen).not.toHaveBeenCalled();
		});
	});
});
