import { renderHook, act } from '@testing-library/react';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import { useMainKeyboardHandler } from '../../../renderer/hooks/keyboard/useMainKeyboardHandler';
import { useKeyboardShortcutHelpers } from '../../../renderer/hooks/keyboard/useKeyboardShortcutHelpers';
import { DEFAULT_SHORTCUTS, TAB_SHORTCUTS } from '../../../renderer/constants/shortcuts';
import type { Shortcut } from '../../../renderer/types';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { buildTipOrder } from '../../../shared/didYouKnow';
import { FONT_ZOOM_MAX, FONT_ZOOM_MIN } from '../../../shared/typography';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useThroughputGaugeStore } from '../../../renderer/stores/throughputGaugeStore';
import { useNotificationStore } from '../../../renderer/stores/notificationStore';
import { groupChatOutputSearchKey } from '../../../renderer/utils/outputSearch';
import { useGroupChatStore } from '../../../renderer/stores/groupChatStore';
import { STEER_SEND_EVENT } from '../../../renderer/services/chatSteering';
import { OPEN_STAGED_IMAGES_ORGANIZER_EVENT } from '../../../renderer/services/stagedImagesOrganizer';
import { FORCED_PARALLEL_SEND_EVENT } from '../../../renderer/hooks/input/useInputKeyDown';
import {
	clearDesktopAiTabSelections,
	startDesktopAiTabSelectionSync,
	consumeDesktopAiTabSelection,
} from '../../../renderer/utils/desktopTabSelectionSync';

vi.mock('../../../renderer/services/chatRawTextMode', () => ({
	toggleChatRawTextMode: vi.fn(),
}));
import { toggleChatRawTextMode } from '../../../renderer/services/chatRawTextMode';

// Cmd+Shift+J delegates to the shared tile action. Mocked so the test asserts the
// wiring rather than re-running the layout transform (covered in tileNewTab.test).
const { mockTileNewTabInSession } = vi.hoisted(() => ({ mockTileNewTabInSession: vi.fn() }));
vi.mock('../../../renderer/services/tileNewTabAction', () => ({
	tileNewTabInSession: (...args: unknown[]) => mockTileNewTabInSession(...args),
}));
// Opt+Cmd+K creates a sketch through the shared service. Mocked so the test
// asserts the gating and wiring; the create path is covered in sketchTabs.test.
const { mockCreateSketchInSession } = vi.hoisted(() => ({
	mockCreateSketchInSession: vi.fn(),
}));
vi.mock('../../../renderer/services/sketchTabs', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../renderer/services/sketchTabs')>()),
	createSketchInSession: (...args: unknown[]) => mockCreateSketchInSession(...args),
}));
// Cmd+Shift+K cycles thinking through the shared write (covered in tabThinkingMode.test), which
// also tells a hosted agent's host. Mocked so the test asserts the wiring.
const { mockCycleTabThinkingMode } = vi.hoisted(() => ({ mockCycleTabThinkingMode: vi.fn() }));
vi.mock('../../../renderer/services/tabThinkingMode', () => ({
	cycleTabThinkingMode: (...args: unknown[]) => mockCycleTabThinkingMode(...args),
}));
const { mockToggleWizardThinking } = vi.hoisted(() => ({ mockToggleWizardThinking: vi.fn() }));
vi.mock('../../../renderer/services/wizardControl', () => ({
	toggleWizardThinking: (...args: unknown[]) => mockToggleWizardThinking(...args),
}));
import { eventMatchesShortcutKeys } from '../../../renderer/utils/shortcutMatch';
import { publishGitShortcutActions } from '../../../renderer/services/gitShortcutActions';
import { getSidebarRevealToken } from '../../../renderer/utils/sidebarReveal';
import { AGENT_MODES, createMockAITab, createModeSession, type AgentMode } from '../../helpers';

/**
 * Creates a minimal mock context with all required handler functions.
 * The keyboard handler requires these functions to be present to avoid
 * "is not a function" errors when processing keyboard events.
 *
 * Active Session is resolved at event time via selectActiveSession(getState()).
 * Passing `activeSession` (or `sessions`) seeds useSessionStore; it is not
 * kept on the keyboardHandlerRef context object.
 */
function createMockContext(overrides: Record<string, unknown> = {}) {
	const { activeSession: activeSessionOverride, ...rest } = overrides;

	// Seed the store for event-time Session reads. Only sync when the test
	// explicitly provides `sessions` or `activeSession` so suites that
	// pre-seed the store (e.g. output-search Cmd+F) are not wiped.
	// When both are provided, merge activeSession into the matching list entry
	// so thin `sessions` arrays (used for length gates) do not wipe chrome fields
	// like inputMode that shortcuts read via selectActiveSession.
	if ('sessions' in rest) {
		const sessions = Array.isArray(rest.sessions) ? [...rest.sessions] : [];
		if (
			activeSessionOverride &&
			typeof activeSessionOverride === 'object' &&
			activeSessionOverride !== null
		) {
			const session = activeSessionOverride as { id: string };
			const idx = sessions.findIndex(
				(s) => s && typeof s === 'object' && (s as { id?: string }).id === session.id
			);
			if (idx >= 0) {
				sessions[idx] = { ...(sessions[idx] as object), ...session };
			} else {
				sessions.push(session);
			}
		}
		const activeSessionId =
			'activeSessionId' in rest
				? (rest.activeSessionId as string)
				: activeSessionOverride &&
					  typeof activeSessionOverride === 'object' &&
					  activeSessionOverride !== null &&
					  'id' in activeSessionOverride
					? String((activeSessionOverride as { id: string }).id)
					: undefined;
		useSessionStore.setState({
			sessions: sessions as never,
			...(activeSessionId !== undefined ? { activeSessionId } : {}),
		});
	} else if (
		activeSessionOverride &&
		typeof activeSessionOverride === 'object' &&
		activeSessionOverride !== null
	) {
		const session = activeSessionOverride as { id: string };
		useSessionStore.setState({
			sessions: [session] as never,
			activeSessionId: 'activeSessionId' in rest ? (rest.activeSessionId as string) : session.id,
		});
	} else if (activeSessionOverride === null) {
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	}

	return {
		hasOpenLayers: () => false,
		hasOpenModal: () => false,
		editingSessionId: null,
		editingGroupId: null,
		handleSidebarNavigation: vi.fn().mockReturnValue(false),
		handleEnterToActivate: vi.fn().mockReturnValue(false),
		handleTabNavigation: vi.fn().mockReturnValue(false),
		handleEscapeInMain: vi.fn().mockReturnValue(false),
		isShortcut: () => false,
		isTabShortcut: () => false,
		handleNewTab: vi.fn(),
		// Ctrl+Cmd pane family - reached (and called) whenever the active session has
		// a tiled group, so it must exist even for tests that only care about a
		// non-pane shortcut.
		isPaneShortcut: () => false,
		// Same reason: a shortcut that moves focus as part of its action calls this
		// on the way through, so it has to exist even for tests that only assert on
		// what the action changed. Missing, it throws inside the dispatched
		// listener - which jsdom turns into an uncaught exception rather than a
		// failure, so the test still reports pass while the rest of the handler
		// (the trackShortcut call) silently never runs.
		setActiveFocus: vi.fn(),
		recordShortcutUsage: vi.fn().mockReturnValue({ newLevel: null }),
		sessions: [],
		activeSessionId: '',
		activeGroupChatId: null,
		...rest,
	};
}

const matchShortcut = (actionId: string) => (_e: KeyboardEvent, id: string) => id === actionId;

function dispatchKey(keyInit: KeyboardEventInit | string, type: 'keydown' | 'keyup' = 'keydown') {
	const init: KeyboardEventInit =
		typeof keyInit === 'string' ? { key: keyInit, bubbles: true } : { bubbles: true, ...keyInit };
	const event = new KeyboardEvent(type, init);
	const preventDefaultSpy = vi.spyOn(event, 'preventDefault');
	act(() => {
		window.dispatchEvent(event);
	});
	return { event, preventDefaultSpy };
}

function mountKeyboard(ctxOverrides?: Record<string, unknown>) {
	const hook = renderHook(() => useMainKeyboardHandler());
	if (ctxOverrides !== undefined) {
		hook.result.current.keyboardHandlerRef.current = createMockContext(ctxOverrides);
	}
	return hook;
}

function pressKey(
	keyInit: KeyboardEventInit | string,
	ctxOverrides: Record<string, unknown> = {},
	type: 'keydown' | 'keyup' = 'keydown'
) {
	const hook = mountKeyboard(ctxOverrides);
	const dispatched = dispatchKey(keyInit, type);
	return { ...hook, ...dispatched };
}

function mountWith(ctx: ReturnType<typeof createMockContext>) {
	const hook = renderHook(() => useMainKeyboardHandler());
	hook.result.current.keyboardHandlerRef.current = ctx;
	return hook;
}

function pressWith(
	keyInit: KeyboardEventInit | string,
	ctx: ReturnType<typeof createMockContext>,
	type: 'keydown' | 'keyup' = 'keydown'
) {
	const hook = renderHook(() => useMainKeyboardHandler());
	hook.result.current.keyboardHandlerRef.current = ctx;
	const dispatched = dispatchKey(keyInit, type);
	return { ...hook, ...dispatched };
}

describe('useMainKeyboardHandler', () => {
	// Track event listeners for cleanup
	let addedListeners: { type: string; handler: EventListener }[] = [];
	let originalMaestro: unknown;
	const originalAddEventListener = window.addEventListener;
	const originalRemoveEventListener = window.removeEventListener;

	let stopSelectionSync: () => void;

	beforeEach(() => {
		addedListeners = [];
		clearDesktopAiTabSelections();
		stopSelectionSync = startDesktopAiTabSelectionSync();
		// Hoisted module mocks survive across tests in this file, so a "did NOT
		// fire" assertion would otherwise read calls left by an earlier case.
		mockTileNewTabInSession.mockClear();
		originalMaestro = (window as any).maestro;
		const maestroObj = ((window as any).maestro ?? {}) as Record<string, unknown>;
		const processObj = ((maestroObj.process as Record<string, unknown> | undefined) ??
			{}) as Record<string, unknown>;
		(window as any).maestro = {
			...maestroObj,
			process: {
				...processObj,
				write: vi.fn(),
			},
		};
		window.addEventListener = vi.fn((type, handler) => {
			addedListeners.push({ type, handler: handler as EventListener });
			originalAddEventListener.call(window, type, handler as EventListener);
		});
		window.removeEventListener = vi.fn((type, handler) => {
			addedListeners = addedListeners.filter((l) => !(l.type === type && l.handler === handler));
			originalRemoveEventListener.call(window, type, handler as EventListener);
		});
		// Reset modal store so draft/wizard confirmation tests start clean
		useModalStore.getState().closeModal('confirm');
		useModalStore.getState().closeModal('promptComposer');
		useSessionStore.setState({ sessions: [], activeSessionId: '' });
	});

	afterEach(() => {
		stopSelectionSync();
		window.addEventListener = originalAddEventListener;
		window.removeEventListener = originalRemoveEventListener;
		(window as any).maestro = originalMaestro;
	});

	it.each([
		['goToHistory', 'history'],
		['goToAutoRun', 'autorun'],
	])('%s asks its view for the focus even when its tab is already active', (id, view) => {
		const focusView = vi.fn();
		const { result } = renderHook(() => useMainKeyboardHandler());
		result.current.keyboardHandlerRef.current = createMockContext({
			isShortcut: (_e: KeyboardEvent, shortcutId: string) => shortcutId === id,
			activeRightTab: view,
			setRightPanelOpen: vi.fn(),
			handleSetActiveRightTab: vi.fn(),
			setActiveFocus: vi.fn(),
			rightPanelRef: { current: { focusView } },
		}) as never;
		dispatchKey({ key: 'F8', cancelable: true });
		expect(focusView).toHaveBeenCalledExactlyOnceWith(view);
	});

	describe('hook initialization', () => {
		it('should return keyboardHandlerRef and showSessionJumpNumbers', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());

			expect(result.current.keyboardHandlerRef).toBeDefined();
			expect(result.current.keyboardHandlerRef.current).toBeNull();
			expect(result.current.showSessionJumpNumbers).toBe(false);
		});

		it('should attach keydown, keyup, and blur listeners', () => {
			renderHook(() => useMainKeyboardHandler());

			const listenerTypes = addedListeners.map((l) => l.type);
			expect(listenerTypes).toContain('keydown');
			expect(listenerTypes).toContain('keyup');
			expect(listenerTypes).toContain('blur');
		});

		it('should remove listeners on unmount', () => {
			const { unmount } = renderHook(() => useMainKeyboardHandler());
			unmount();

			// After unmount, window.removeEventListener should have been called
			expect(window.removeEventListener).toHaveBeenCalled();
		});
	});

	describe('browser refresh blocking', () => {
		it('should prevent Cmd+R', () => {
			// Set up context with all required handlers
			const { preventDefaultSpy } = pressKey({ key: 'r', metaKey: true });

			expect(preventDefaultSpy).toHaveBeenCalled();
		});

		it('should prevent Ctrl+R', () => {
			const { preventDefaultSpy } = pressKey({ key: 'R', ctrlKey: true });

			expect(preventDefaultSpy).toHaveBeenCalled();
		});
	});

	describe('Prompt Composer shortcut', () => {
		it('flushes the active group chat draft before opening the composer', () => {
			const flushGroupChatDraft = vi.fn(() => {
				expect(useModalStore.getState().isOpen('promptComposer')).toBe(false);
			});

			pressKey(
				{ key: 'p', metaKey: true },
				{
					isShortcut: matchShortcut('openPromptComposer'),
					activeSession: { id: 'session-1', inputMode: 'ai' },
					activeGroupChatId: 'group-chat-1',
					flushGroupChatDraft,
				}
			);

			expect(flushGroupChatDraft).toHaveBeenCalledOnce();
			expect(useModalStore.getState().isOpen('promptComposer')).toBe(true);
		});
	});

	describe('Tab Cleanup Suggestions shortcut', () => {
		// The id ships unbound, so nothing fires it by default. This pins that a
		// chord a user binds to it opens the modal, the same one the palette and
		// the menu open.
		it('opens the modal once a chord is bound to it', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				isShortcut: (_e: KeyboardEvent, actionId: string) => actionId === 'tabCleanupSuggestions',
			});

			try {
				act(() => {
					window.dispatchEvent(
						new KeyboardEvent('keydown', { key: 'k', altKey: true, metaKey: true, bubbles: true })
					);
				});

				expect(useModalStore.getState().isOpen('tabCleanup')).toBe(true);
			} finally {
				useModalStore.getState().closeModal('tabCleanup');
			}
		});
	});

	describe('Voice Setup shortcut', () => {
		const press = (aCappella: boolean) => {
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				encoreFeatures: { aCappella },
				isShortcut: (_e: KeyboardEvent, actionId: string) => actionId === 'openVoiceSetup',
			});
			act(() => {
				window.dispatchEvent(
					new KeyboardEvent('keydown', { key: 'k', altKey: true, metaKey: true, bubbles: true })
				);
			});
		};
		afterEach(() => useModalStore.getState().closeModal('voiceSetup'));

		it('opens the modal once a chord is bound to it', () => {
			press(true);
			expect(useModalStore.getState().isOpen('voiceSetup')).toBe(true);
		});

		it('does nothing while A Cappella is off', () => {
			press(false);
			expect(useModalStore.getState().isOpen('voiceSetup')).toBe(false);
		});
	});

	describe('Delegation Graph shortcut', () => {
		// The id ships unbound: which chord the graph gets is not decided. This
		// pins that a chord a user binds to it opens the graph, the same modal the
		// palette and the menu open.
		it('opens the graph once a chord is bound to it', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				isShortcut: (_e: KeyboardEvent, actionId: string) => actionId === 'openDelegationGraph',
			});

			try {
				act(() => {
					window.dispatchEvent(
						new KeyboardEvent('keydown', { key: 'y', altKey: true, metaKey: true, bubbles: true })
					);
				});

				expect(useModalStore.getState().isOpen('delegationGraph')).toBe(true);
			} finally {
				useModalStore.getState().closeModal('delegationGraph');
			}
		});

		it('still opens the graph while another full-window surface is up', () => {
			// The window handler blocks most shortcuts under a modal. A destination
			// shortcut is let through, so two surfaces switch in both directions.
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				hasOpenLayers: () => true,
				hasOpenModal: () => true,
				isShortcut: (_e: KeyboardEvent, actionId: string) => actionId === 'openDelegationGraph',
			});

			try {
				act(() => {
					window.dispatchEvent(
						new KeyboardEvent('keydown', { key: 'y', altKey: true, metaKey: true, bubbles: true })
					);
				});

				expect(useModalStore.getState().isOpen('delegationGraph')).toBe(true);
			} finally {
				useModalStore.getState().closeModal('delegationGraph');
			}
		});
	});

	describe('refresh files, git, history', () => {
		it('runs the same refresh handler the palette entry uses', () => {
			const mockRefresh = vi.fn().mockResolvedValue(undefined);
			const { preventDefaultSpy } = pressKey(
				{ key: 'r', altKey: true, metaKey: true },
				{
					isShortcut: (e: KeyboardEvent, actionId: string) =>
						actionId === 'refreshGitFileState' && e.altKey && e.metaKey && e.key === 'r',
					sessions: [{ id: 'test' }],
					handleQuickActionsRefreshGitFileState: mockRefresh,
				}
			);

			expect(mockRefresh).toHaveBeenCalled();
			expect(preventDefaultSpy).toHaveBeenCalled();
		});
	});

	describe('showSessionJumpNumbers state', () => {
		it('should show badges when Alt+Cmd are pressed together', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());

			expect(result.current.showSessionJumpNumbers).toBe(false);

			dispatchKey({ key: 'Alt', altKey: true, metaKey: true });

			expect(result.current.showSessionJumpNumbers).toBe(true);
		});

		it('should hide badges when Alt is released', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());

			// First, show the badges
			dispatchKey({ key: 'Alt', altKey: true, metaKey: true });

			expect(result.current.showSessionJumpNumbers).toBe(true);

			// Release Alt key
			dispatchKey({ key: 'Alt', altKey: false, metaKey: true }, 'keyup');

			expect(result.current.showSessionJumpNumbers).toBe(false);
		});

		it('should hide badges when Cmd is released', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());

			// First, show the badges
			dispatchKey({ key: 'Alt', altKey: true, metaKey: true });

			expect(result.current.showSessionJumpNumbers).toBe(true);

			// Release Meta key
			dispatchKey({ key: 'Meta', altKey: true, metaKey: false }, 'keyup');

			expect(result.current.showSessionJumpNumbers).toBe(false);
		});

		it('should hide badges on window blur', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());

			// First, show the badges
			dispatchKey({ key: 'Alt', altKey: true, metaKey: true });

			expect(result.current.showSessionJumpNumbers).toBe(true);

			// Blur window
			act(() => {
				window.dispatchEvent(new FocusEvent('blur'));
			});

			expect(result.current.showSessionJumpNumbers).toBe(false);
		});
	});

	describe('modal/layer interaction', () => {
		const MODAL_OPEN = { hasOpenLayers: () => true, hasOpenModal: () => true };
		const OVERLAY_ONLY = { hasOpenLayers: () => true, hasOpenModal: () => false };
		const baseOverlaySession = {
			id: 'test-session',
			name: 'Test',
			inputMode: 'ai',
			aiTabs: [],
			activeTabId: 'tab-1',
			unifiedTabOrder: [],
		};

		it.each<[string, Record<string, unknown>]>([
			['editing session name', { editingSessionId: 'session-123' }],
			['editing group name', { editingGroupId: 'group-123' }],
		])('should skip shortcut handling when %s', (_label, editField) => {
			const mockToggleSidebar = vi.fn();
			pressKey(
				{ key: 'b', metaKey: true },
				{
					...editField,
					isShortcut: () => true,
					setLeftSidebarOpen: mockToggleSidebar,
					sessions: [{ id: 'test' }],
				}
			);
			expect(mockToggleSidebar).not.toHaveBeenCalled();
		});

		it('should allow Tab when layers are open for accessibility', () => {
			const mockTabNav = vi.fn().mockReturnValue(true);
			pressKey({ key: 'Tab' }, { ...MODAL_OPEN, handleTabNavigation: mockTabNav });
		});

		it.each<[string, boolean, boolean]>([
			['keeps the Concerto keys live while a modal is open', true, true],
			['still blocks the Concerto keys when the Encore Feature is off', false, false],
		])('%s', (_label, enabled, expectedOpen) => {
			useModalStore.getState().closeModal('concertoStage');
			mountKeyboard({
				...MODAL_OPEN,
				encoreFeatures: { concerto: enabled },
				isShortcut: (e: KeyboardEvent, actionId: string) =>
					actionId === 'toggleConcerto' && e.altKey && e.code === 'KeyC',
			});
			expect(useModalStore.getState().isOpen('concertoStage')).toBe(false);
			dispatchKey({ key: 'ç', code: 'KeyC', altKey: true });
			expect(useModalStore.getState().isOpen('concertoStage')).toBe(expectedOpen);
		});

		it.each<
			[
				string,
				KeyboardEventInit,
				string,
				string,
				(e: KeyboardEvent) => boolean,
				Record<string, unknown>?,
			]
		>([
			[
				'should allow layout shortcuts (Alt+Cmd+Arrow) when modals are open',
				{ key: 'ArrowLeft', altKey: true, metaKey: true },
				'toggleSidebar',
				'setLeftSidebarOpen',
				(e) => e.altKey && e.metaKey && e.key === 'ArrowLeft',
				{ leftSidebarOpen: true },
			],
			[
				'should allow next-unread when modals are open, at whatever key it is bound to',
				{ key: 'u', metaKey: true, shiftKey: true },
				'nextUnreadTab',
				'goToNextUnreadTab',
				(e) => e.shiftKey && e.metaKey && e.key === 'u',
			],
			[
				'should allow previous-unread when modals are open, at whatever key it is bound to',
				{ key: 'i', metaKey: true, shiftKey: true },
				'previousUnreadTab',
				'goToPreviousUnreadTab',
				(e) => e.shiftKey && e.metaKey && e.key === 'i',
			],
		])('%s', (_label, keyInit, action, spyProp, predicate, extra) => {
			const spy = vi.fn();
			pressKey(keyInit, {
				...MODAL_OPEN,
				isShortcut: (e: KeyboardEvent, actionId: string) => actionId === action && predicate(e),
				sessions: [{ id: 'test' }],
				[spyProp]: spy,
				...extra,
			});
			expect(spy).toHaveBeenCalled();
		});

		it('escalates a second Focus Active Tab press to previous-unread', () => {
			const mockGoToPreviousUnreadTab = vi.fn();
			const focusActiveTab = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
			mountKeyboard({
				isShortcut: (e: KeyboardEvent, actionId: string) =>
					actionId === 'focusActiveTab' && e.altKey && e.metaKey && e.key === 'ArrowUp',
				sessions: [{ id: 'test' }],
				mainPanelRef: { current: { focusActiveTab } },
				goToPreviousUnreadTab: mockGoToPreviousUnreadTab,
			});

			dispatchKey({ key: 'ArrowUp', metaKey: true, altKey: true });
			expect(focusActiveTab).toHaveBeenCalledTimes(1);
			expect(mockGoToPreviousUnreadTab).not.toHaveBeenCalled();

			dispatchKey({ key: 'ArrowUp', metaKey: true, altKey: true });
			expect(focusActiveTab).toHaveBeenCalledTimes(2);
			expect(mockGoToPreviousUnreadTab).toHaveBeenCalledTimes(1);
		});

		it('should allow tab management shortcuts (Cmd+T) when only overlays are open', () => {
			const handleNewTab = vi.fn();
			const setActiveFocus = vi.fn();
			pressKey(
				{ key: 't', metaKey: true },
				{
					...OVERLAY_ONLY,
					isTabShortcut: matchShortcut('newTab'),
					activeSessionId: 'test-session',
					activeSession: baseOverlaySession,
					handleNewTab,
					setActiveFocus,
					inputRef: { current: { focus: vi.fn() } },
					defaultSaveToHistory: true,
					defaultShowThinking: 'on',
				}
			);
			expect(handleNewTab).toHaveBeenCalledOnce();
			expect(setActiveFocus).toHaveBeenCalledWith('main');
		});

		it('should allow tab switcher shortcut (Alt+Cmd+T) when only overlays are open', () => {
			const setTabSwitcherOpen = vi.fn();
			pressKey(
				{ key: 't', code: 'KeyT', altKey: true, metaKey: true },
				{
					...OVERLAY_ONLY,
					isTabShortcut: matchShortcut('tabSwitcher'),
					activeSessionId: 'test-session',
					activeSession: baseOverlaySession,
					setTabSwitcherOpen,
				}
			);
			expect(setTabSwitcherOpen).toHaveBeenCalledWith(true);
		});

		it('should allow reopen closed tab shortcut (Cmd+Shift+T) when only overlays are open', () => {
			const setSessions = vi.fn();
			const reopenUnifiedClosedTab = vi.fn().mockReturnValue({
				session: { id: 'test-session', unifiedClosedTabHistory: [] },
				type: 'file',
				tab: { id: 'restored-tab' },
			});
			const activeSession = {
				id: 'test-session',
				name: 'Test',
				inputMode: 'ai',
				aiTabs: [],
				unifiedClosedTabHistory: [{ type: 'file', tab: { id: 'closed-tab' } }],
			};
			pressKey(
				{ key: 't', shiftKey: true, metaKey: true },
				{
					...OVERLAY_ONLY,
					isTabShortcut: matchShortcut('reopenClosedTab'),
					activeSessionId: 'test-session',
					activeSession,
					reopenUnifiedClosedTab,
					setSessions,
				}
			);
			expect(reopenUnifiedClosedTab).toHaveBeenCalledWith(activeSession);
			expect(setSessions).toHaveBeenCalled();
		});

		it('should allow toggleMode shortcut (Cmd+J) when only overlays are open', () => {
			vi.useFakeTimers();
			const handleOpenTerminalTab = vi.fn();
			pressKey(
				{ key: 'j', metaKey: true },
				{
					...OVERLAY_ONLY,
					isShortcut: matchShortcut('toggleMode'),
					activeSessionId: 'test-session',
					activeSession: {
						id: 'test-session',
						name: 'Test',
						inputMode: 'ai',
						aiTabs: [{ id: 'tab-1', name: 'Tab 1', logs: [] }],
						activeTabId: 'tab-1',
						filePreviewTabs: [{ id: 'file-tab-1', path: '/test.ts' }],
						activeFileTabId: 'file-tab-1',
					},
					handleOpenTerminalTab,
				}
			);
			expect(handleOpenTerminalTab).toHaveBeenCalled();
		});

		it('tiles a new terminal below on tileTerminalBelow (Ctrl+Cmd+J)', () => {
			const handleOpenTerminalTab = vi.fn();
			pressKey(
				{ key: 'j', metaKey: true, ctrlKey: true },
				{
					isPaneShortcut: matchShortcut('tileTerminalBelow'),
					activeSessionId: 'test-session',
					activeSession: { id: 'test-session', name: 'Test', inputMode: 'ai', aiTabs: [] },
					handleOpenTerminalTab,
				}
			);
			expect(mockTileNewTabInSession).toHaveBeenCalledWith('test-session', 'terminal');
			expect(handleOpenTerminalTab).not.toHaveBeenCalled();
		});

		it.each([
			['tileAiBelow', 'ai', 't'],
			['tileBrowserBelow', 'browser', 'b'],
			['tileFileBelow', 'file', 'f'],
		])('tiles a new %s tab on its Ctrl+Cmd chord', (shortcutId, kind, key) => {
			pressKey(
				{ key, metaKey: true, ctrlKey: true },
				{
					isPaneShortcut: matchShortcut(shortcutId),
					activeSessionId: 'test-session',
					activeSession: { id: 'test-session', name: 'Test', inputMode: 'ai', aiTabs: [] },
				}
			);
			expect(mockTileNewTabInSession).toHaveBeenCalledWith('test-session', kind);
		});

		it('does not tile when only the general matcher would fire (plain Cmd+T)', () => {
			pressKey(
				{ key: 't', metaKey: true },
				{
					isShortcut: matchShortcut('tileAiBelow'),
					isPaneShortcut: () => false,
					activeSessionId: 'test-session',
					activeSession: { id: 'test-session', name: 'Test', inputMode: 'ai', aiTabs: [] },
				}
			);
			expect(mockTileNewTabInSession).not.toHaveBeenCalled();
		});

		it.each<[string, string, string, string]>([
			['brace characters', '}', 'nextTab', 'navigateToNextUnifiedTab'],
			['opening brace', '{', 'prevTab', 'navigateToPrevUnifiedTab'],
		])(
			'should allow tab cycle shortcut with %s when layers are open',
			(_label, key, shortcut, navProp) => {
				const mockSession = {
					id: 'test-session',
					name: 'Test',
					inputMode: 'ai',
					aiTabs: [{ id: 'ai-tab-1', name: 'Tab 1', logs: [] }],
					activeTabId: 'ai-tab-1',
					filePreviewTabs: [{ id: 'file-tab-1', path: '/test.ts', name: 'test', extension: '.ts' }],
					activeFileTabId: 'file-tab-1',
					unifiedTabOrder: ['ai-tab-1', 'file-tab-1'],
				};
				const navSpy = vi
					.fn()
					.mockReturnValue({ session: { ...mockSession, activeFileTabId: null } });
				const setSessions = vi.fn((updater: unknown) => {
					if (typeof updater === 'function')
						(updater as (prev: unknown[]) => unknown[])([mockSession]);
				});
				pressKey(
					{ key, metaKey: true, shiftKey: true },
					{
						...OVERLAY_ONLY,
						isTabShortcut: matchShortcut(shortcut),
						activeSessionId: 'test-session',
						activeSession: mockSession,
						[navProp]: navSpy,
						setSessions,
						showUnreadOnly: false,
					}
				);
				expect(setSessions).toHaveBeenCalled();
				expect(navSpy).toHaveBeenCalled();
			}
		);
	});

	describe('session cycle preventDefault', () => {
		it('should call preventDefault on cyclePrev (Cmd+[)', () => {
			const mockCycleSession = vi.fn();

			const { preventDefaultSpy } = pressKey(
				{ key: '[', metaKey: true },
				{
					isShortcut: matchShortcut('cyclePrev'),
					cycleSession: mockCycleSession,
				}
			);

			expect(preventDefaultSpy).toHaveBeenCalled();
			expect(mockCycleSession).toHaveBeenCalledWith('prev');
		});

		it('should call preventDefault on cycleNext (Cmd+])', () => {
			const mockCycleSession = vi.fn();

			const { preventDefaultSpy } = pressKey(
				{ key: ']', metaKey: true },
				{
					isShortcut: matchShortcut('cycleNext'),
					cycleSession: mockCycleSession,
				}
			);

			expect(preventDefaultSpy).toHaveBeenCalled();
			expect(mockCycleSession).toHaveBeenCalledWith('next');
		});
	});

	describe('navigation handlers delegation', () => {
		it('should delegate to handleSidebarNavigation', () => {
			const mockSidebarNav = vi.fn().mockReturnValue(true);
			pressKey(
				{ key: 'ArrowDown' },
				{
					handleSidebarNavigation: mockSidebarNav,
				}
			);

			expect(mockSidebarNav).toHaveBeenCalled();
		});

		it('should delegate to handleEnterToActivate', () => {
			const mockEnterActivate = vi.fn().mockReturnValue(true);
			pressKey(
				{ key: 'Enter' },
				{
					handleEnterToActivate: mockEnterActivate,
				}
			);

			expect(mockEnterActivate).toHaveBeenCalled();
		});
	});

	describe('session jump shortcuts', () => {
		it('should jump to session by number (Alt+Cmd+1)', () => {
			const mockSetActiveSessionId = vi.fn();
			const mockSetLeftSidebarOpen = vi.fn();
			const visibleSessions = [{ id: 'session-1' }, { id: 'session-2' }, { id: 'session-3' }];

			pressKey(
				{ key: '1', code: 'Digit1', altKey: true, metaKey: true },
				{
					visibleSessions,
					setActiveSessionId: mockSetActiveSessionId,
					leftSidebarOpen: true,
					setLeftSidebarOpen: mockSetLeftSidebarOpen,
				}
			);

			expect(mockSetActiveSessionId).toHaveBeenCalledWith('session-1');
		});

		it('asks the Left Bar to scroll the jumped-to agent into view', () => {
			// Target is already active: no switch for the Left Bar to observe.
			mountKeyboard({
				visibleSessions: [{ id: 'session-1' }],
				setActiveSessionId: vi.fn(),
				leftSidebarOpen: true,
				setLeftSidebarOpen: vi.fn(),
			});
			const before = getSidebarRevealToken();

			dispatchKey({ key: '1', code: 'Digit1', altKey: true, metaKey: true });

			expect(getSidebarRevealToken()).toBe(before + 1);
		});

		it('should expand sidebar when jumping to session', () => {
			const mockSetActiveSessionId = vi.fn();
			const mockSetLeftSidebarOpen = vi.fn();
			const visibleSessions = [{ id: 'session-1' }];

			pressKey(
				{ key: '1', code: 'Digit1', altKey: true, metaKey: true },
				{
					visibleSessions,
					setActiveSessionId: mockSetActiveSessionId,
					leftSidebarOpen: false, // Sidebar is closed
					setLeftSidebarOpen: mockSetLeftSidebarOpen,
				}
			);

			expect(mockSetLeftSidebarOpen).toHaveBeenCalledWith(true);
		});

		it('should use 0 as 10th session', () => {
			const mockSetActiveSessionId = vi.fn();
			const visibleSessions = Array.from({ length: 10 }, (_, i) => ({
				id: `session-${i + 1}`,
			}));

			pressKey(
				{ key: '0', code: 'Digit0', altKey: true, metaKey: true },
				{
					visibleSessions,
					setActiveSessionId: mockSetActiveSessionId,
					leftSidebarOpen: true,
					setLeftSidebarOpen: vi.fn(),
				}
			);

			expect(mockSetActiveSessionId).toHaveBeenCalledWith('session-10');
		});
	});

	describe('wizard tab restrictions', () => {
		it('should allow toggleMode (Cmd+J) for wizard tabs to open a new terminal tab', () => {
			vi.useFakeTimers();

			const mockHandleOpenTerminalTab = vi.fn();
			const wizardTab = {
				id: 'tab-1',
				name: 'Wizard',
				wizardState: { isActive: true },
				logs: [],
			};

			pressKey(
				{ key: 'j', metaKey: true },
				{
					isShortcut: matchShortcut('toggleMode'),
					activeSession: {
						id: 'session-1',
						aiTabs: [wizardTab],
						activeTabId: 'tab-1',
						inputMode: 'ai',
					},
					activeSessionId: 'session-1',
					handleOpenTerminalTab: mockHandleOpenTerminalTab,
				}
			);

			// Cmd+J opens a new terminal tab - safe in wizard tabs since it doesn't
			// touch the wizard tab's input/state.
			expect(mockHandleOpenTerminalTab).toHaveBeenCalled();
		});

		it('should allow toggleMode (Cmd+J) for regular tabs', () => {
			vi.useFakeTimers();

			const mockHandleOpenTerminalTab = vi.fn();
			const regularTab = {
				id: 'tab-1',
				name: 'Regular Tab',
				logs: [],
				// No wizardState
			};

			pressKey(
				{ key: 'j', metaKey: true },
				{
					isShortcut: matchShortcut('toggleMode'),
					activeSession: {
						id: 'session-1',
						aiTabs: [regularTab],
						activeTabId: 'tab-1',
						inputMode: 'ai',
					},
					activeSessionId: 'session-1',
					handleOpenTerminalTab: mockHandleOpenTerminalTab,
				}
			);

			// handleOpenTerminalTab SHOULD be called for regular tabs
			expect(mockHandleOpenTerminalTab).toHaveBeenCalled();
		});

		it('should allow toggleMode when wizardState exists but isActive is false', () => {
			vi.useFakeTimers();

			const mockHandleOpenTerminalTab = vi.fn();
			const completedWizardTab = {
				id: 'tab-1',
				name: 'Completed Wizard',
				wizardState: { isActive: false }, // Wizard completed
				logs: [],
			};

			pressKey(
				{ key: 'j', metaKey: true },
				{
					isShortcut: matchShortcut('toggleMode'),
					activeSession: {
						id: 'session-1',
						aiTabs: [completedWizardTab],
						activeTabId: 'tab-1',
						inputMode: 'ai',
					},
					activeSessionId: 'session-1',
					handleOpenTerminalTab: mockHandleOpenTerminalTab,
				}
			);

			// handleOpenTerminalTab SHOULD be called when wizard is not active
			expect(mockHandleOpenTerminalTab).toHaveBeenCalled();
		});
	});

	describe('unified tab shortcuts - file tab vs AI tab context', () => {
		/**
		 * Helper to create a session context with both AI tabs and file tabs.
		 * Uses unifiedTabOrder to establish combined ordering.
		 */
		function createUnifiedTabContext(overrides: Record<string, unknown> = {}) {
			const aiTab1 = { id: 'ai-tab-1', name: 'AI Tab 1', logs: [] };
			const aiTab2 = { id: 'ai-tab-2', name: 'AI Tab 2', logs: [] };
			const fileTab1 = {
				id: 'file-tab-1',
				path: '/test/file1.ts',
				name: 'file1',
				extension: '.ts',
			};
			const fileTab2 = {
				id: 'file-tab-2',
				path: '/test/file2.ts',
				name: 'file2',
				extension: '.ts',
			};

			return createMockContext({
				activeSession: {
					id: 'session-1',
					aiTabs: [aiTab1, aiTab2],
					activeTabId: 'ai-tab-1',
					filePreviewTabs: [fileTab1, fileTab2],
					activeFileTabId: null,
					unifiedTabOrder: ['ai-tab-1', 'file-tab-1', 'ai-tab-2', 'file-tab-2'],
					unifiedClosedTabHistory: [],
					inputMode: 'ai',
				},
				activeSessionId: 'session-1',
				showUnreadOnly: false,
				...overrides,
			});
		}

		describe('Cmd+W (closeTab)', () => {
			it('should close file tab when a file tab is active', () => {
				const mockHandleCloseCurrentTab = vi.fn().mockReturnValue({ type: 'file' });
				const mockSetSessions = vi.fn();

				pressWith(
					{ key: 'w', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('closeTab'),
						handleCloseCurrentTab: mockHandleCloseCurrentTab,
						setSessions: mockSetSessions,
						activeSession: {
							id: 'session-1',
							aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
							activeTabId: 'ai-tab-1',
							filePreviewTabs: [
								{ id: 'file-tab-1', path: '/test/file.ts', name: 'file', extension: '.ts' },
							],
							activeFileTabId: 'file-tab-1', // File tab is active
							unifiedTabOrder: ['ai-tab-1', 'file-tab-1'],
							inputMode: 'ai',
						},
					})
				);

				expect(mockHandleCloseCurrentTab).toHaveBeenCalled();
			});

			it('should close AI tab when no file tab is active', () => {
				const mockHandleCloseCurrentTab = vi.fn().mockReturnValue({
					type: 'ai',
					tabId: 'ai-tab-2',
					isWizardTab: false,
				});
				const mockPerformTabClose = vi.fn();

				pressWith(
					{ key: 'w', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('closeTab'),
						handleCloseCurrentTab: mockHandleCloseCurrentTab,
						performTabClose: mockPerformTabClose,
						activeSession: {
							id: 'session-1',
							aiTabs: [
								{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] },
								{ id: 'ai-tab-2', name: 'AI Tab 2', logs: [] },
							],
							activeTabId: 'ai-tab-2',
							filePreviewTabs: [],
							activeFileTabId: null, // No file tab active
							unifiedTabOrder: ['ai-tab-1', 'ai-tab-2'],
							inputMode: 'ai',
						},
					})
				);

				expect(mockHandleCloseCurrentTab).toHaveBeenCalled();
				// Now uses performTabClose which adds to unifiedClosedTabHistory for Cmd+Shift+T
				expect(mockPerformTabClose).toHaveBeenCalledWith('ai-tab-2');
			});

			it('should show confirmation modal when tab has unsent draft', () => {
				const mockHandleCloseCurrentTab = vi.fn().mockReturnValue({
					type: 'ai',
					tabId: 'ai-tab-2',
					isWizardTab: false,
					hasDraft: true,
				});
				const mockPerformTabClose = vi.fn();

				pressWith(
					{ key: 'w', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('closeTab'),
						handleCloseCurrentTab: mockHandleCloseCurrentTab,
						performTabClose: mockPerformTabClose,
						activeSession: {
							id: 'session-1',
							aiTabs: [
								{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] },
								{ id: 'ai-tab-2', name: 'AI Tab 2', logs: [] },
							],
							activeTabId: 'ai-tab-2',
							filePreviewTabs: [],
							activeFileTabId: null,
							unifiedTabOrder: ['ai-tab-1', 'ai-tab-2'],
							inputMode: 'ai',
						},
					})
				);

				// Should NOT close directly - should show confirmation modal
				expect(mockPerformTabClose).not.toHaveBeenCalled();
				expect(useModalStore.getState().isOpen('confirm')).toBe(true);
				const modal = useModalStore.getState().modals.get('confirm');
				expect((modal?.data as any)?.message).toContain('unsent draft');
			});

			it('should prevent closing when it is the last AI tab', () => {
				const mockHandleCloseCurrentTab = vi.fn().mockReturnValue({ type: 'prevented' });
				const mockPerformTabClose = vi.fn();

				pressWith(
					{ key: 'w', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('closeTab'),
						handleCloseCurrentTab: mockHandleCloseCurrentTab,
						performTabClose: mockPerformTabClose,
						activeSession: {
							id: 'session-1',
							aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
							activeTabId: 'ai-tab-1',
							filePreviewTabs: [],
							activeFileTabId: null,
							unifiedTabOrder: ['ai-tab-1'],
							inputMode: 'ai',
						},
					})
				);

				// performTabClose should NOT be called when it's the last AI tab
				expect(mockPerformTabClose).not.toHaveBeenCalled();
			});
		});

		describe('Cmd+Shift+[ and Cmd+Shift+] (tab cycling)', () => {
			it('records desktop selection intent when cycling onto an AI tab', () => {
				const mockSession = {
					id: 'session-1',
					aiTabs: [
						{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] },
						{ id: 'ai-tab-2', name: 'AI Tab 2', logs: [] },
					],
					activeTabId: 'ai-tab-1',
					filePreviewTabs: [],
					activeFileTabId: null,
					unifiedTabOrder: ['ai-tab-1', 'ai-tab-2'],
					inputMode: 'ai',
				};
				const mockNavigateToNextUnifiedTab = vi.fn().mockReturnValue({
					type: 'ai',
					id: 'ai-tab-2',
					session: { ...mockSession, activeTabId: 'ai-tab-2' },
				});
				const mockSetSessions = vi.fn((updater: unknown) => {
					if (typeof updater === 'function') {
						(updater as (prev: unknown[]) => unknown[])([mockSession]);
					}
				});

				pressWith(
					{ key: ']', metaKey: true, shiftKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('nextTab'),
						navigateToNextUnifiedTab: mockNavigateToNextUnifiedTab,
						setSessions: mockSetSessions,
						activeSession: mockSession,
					})
				);

				expect(consumeDesktopAiTabSelection('session-1', 'ai-tab-2')).toBe(true);
			});

			it('should navigate to next tab in unified order (Cmd+Shift+])', () => {
				const mockSession = {
					id: 'session-1',
					aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
					activeTabId: 'ai-tab-1',
					filePreviewTabs: [
						{ id: 'file-tab-1', path: '/test/file1.ts', name: 'file1', extension: '.ts' },
					],
					activeFileTabId: null,
					unifiedTabOrder: ['ai-tab-1', 'file-tab-1'],
					inputMode: 'ai',
				};
				const mockNavigateToNextUnifiedTab = vi.fn().mockReturnValue({
					session: { ...mockSession, activeFileTabId: 'file-tab-1' },
				});
				// setSessions invokes the updater so navigation runs inside it
				const mockSetSessions = vi.fn((updater: unknown) => {
					if (typeof updater === 'function') {
						(updater as (prev: unknown[]) => unknown[])([mockSession]);
					}
				});

				pressWith(
					{ key: ']', metaKey: true, shiftKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('nextTab'),
						navigateToNextUnifiedTab: mockNavigateToNextUnifiedTab,
						setSessions: mockSetSessions,
						activeSession: mockSession,
					})
				);

				expect(mockSetSessions).toHaveBeenCalled();
				expect(mockNavigateToNextUnifiedTab).toHaveBeenCalledWith(mockSession, false);
			});

			it('should navigate to previous tab in unified order (Cmd+Shift+[)', () => {
				const mockSession = {
					id: 'session-1',
					aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
					activeTabId: 'ai-tab-1',
					filePreviewTabs: [
						{ id: 'file-tab-1', path: '/test/file1.ts', name: 'file1', extension: '.ts' },
					],
					activeFileTabId: null,
					unifiedTabOrder: ['ai-tab-1', 'file-tab-1'],
					inputMode: 'ai',
				};
				const mockNavigateToPrevUnifiedTab = vi.fn().mockReturnValue({
					session: { ...mockSession, activeFileTabId: 'file-tab-1' },
				});
				const mockSetSessions = vi.fn((updater: unknown) => {
					if (typeof updater === 'function') {
						(updater as (prev: unknown[]) => unknown[])([mockSession]);
					}
				});

				pressWith(
					{ key: '[', metaKey: true, shiftKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('prevTab'),
						navigateToPrevUnifiedTab: mockNavigateToPrevUnifiedTab,
						setSessions: mockSetSessions,
						activeSession: mockSession,
					})
				);

				expect(mockSetSessions).toHaveBeenCalled();
				expect(mockNavigateToPrevUnifiedTab).toHaveBeenCalledWith(mockSession, false);
			});

			it('should pass showUnreadOnly filter to navigation', () => {
				const mockSession = {
					id: 'session-1',
					aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
					activeTabId: 'ai-tab-1',
					filePreviewTabs: [],
					activeFileTabId: null,
					unifiedTabOrder: ['ai-tab-1'],
					inputMode: 'ai',
				};
				const mockNavigateToNextUnifiedTab = vi.fn().mockReturnValue({
					session: { id: 'session-1' },
				});
				const mockSetSessions = vi.fn((updater: unknown) => {
					if (typeof updater === 'function') {
						(updater as (prev: unknown[]) => unknown[])([mockSession]);
					}
				});

				pressWith(
					{ key: ']', metaKey: true, shiftKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('nextTab'),
						navigateToNextUnifiedTab: mockNavigateToNextUnifiedTab,
						setSessions: mockSetSessions,
						showUnreadOnly: true, // Filter is active
						activeSession: mockSession,
					})
				);

				expect(mockNavigateToNextUnifiedTab).toHaveBeenCalledWith(
					mockSession,
					true // showUnreadOnly passed
				);
			});

			it('should use current session from setSessions updater, not a stale snapshot (stale-state safety)', () => {
				const staleSession = {
					id: 'session-1',
					aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
					activeTabId: 'ai-tab-1',
					filePreviewTabs: [],
					activeFileTabId: null,
					unifiedTabOrder: ['ai-tab-1'],
					inputMode: 'ai',
				};
				const freshSession = {
					...staleSession,
					activeFileTabId: 'file-tab-1', // Updated by a concurrent operation
				};
				const mockNavigateToNextUnifiedTab = vi.fn().mockReturnValue({
					session: { ...freshSession, activeTabId: 'ai-tab-2' },
				});
				const mockSetSessions = vi.fn((updater: unknown) => {
					if (typeof updater === 'function') {
						// The updater receives the FRESH sessions from the store
						(updater as (prev: unknown[]) => unknown[])([freshSession]);
					}
				});

				// Seed store with stale snapshot so event-time selectActiveSession passes
				// the outer gate; navigation must still read freshness from setSessions(prev).
				pressWith(
					{ key: ']', metaKey: true, shiftKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('nextTab'),
						navigateToNextUnifiedTab: mockNavigateToNextUnifiedTab,
						setSessions: mockSetSessions,
						activeSession: staleSession,
					})
				);

				// Navigation should use the FRESH session from the setSessions updater, not the seed
				expect(mockNavigateToNextUnifiedTab).toHaveBeenCalledWith(freshSession, false);
			});
		});

		describe('Cmd+1-9 (tab jumping by index)', () => {
			it('should jump to AI tab at index 0 with Cmd+1', () => {
				const mockSession = {
					id: 'session-1',
					aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
					activeTabId: 'ai-tab-1',
					filePreviewTabs: [
						{ id: 'file-tab-1', path: '/test/file1.ts', name: 'file1', extension: '.ts' },
					],
					activeFileTabId: null,
					unifiedTabOrder: ['ai-tab-1', 'file-tab-1'],
					inputMode: 'ai',
				};
				const mockNavigateToUnifiedTabByIndex = vi.fn().mockReturnValue({
					session: { ...mockSession, activeTabId: 'ai-tab-1', activeFileTabId: null },
				});
				const mockSetSessions = vi.fn((updater: unknown) => {
					if (typeof updater === 'function') {
						(updater as (prev: unknown[]) => unknown[])([mockSession]);
					}
				});

				pressWith(
					{ key: '1', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('goToTab1'),
						navigateToUnifiedTabByIndex: mockNavigateToUnifiedTabByIndex,
						setSessions: mockSetSessions,
						activeSession: mockSession,
					})
				);

				expect(mockNavigateToUnifiedTabByIndex).toHaveBeenCalledWith(
					mockSession,
					0, // index 0 for Cmd+1
					false // showUnreadOnly
				);
			});

			it('should jump to file tab at index 1 with Cmd+2', () => {
				const mockSession = {
					id: 'session-1',
					aiTabs: [
						{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] },
						{ id: 'ai-tab-2', name: 'AI Tab 2', logs: [] },
					],
					activeTabId: 'ai-tab-1',
					filePreviewTabs: [
						{ id: 'file-tab-1', path: '/test/file1.ts', name: 'file1', extension: '.ts' },
					],
					activeFileTabId: null,
					unifiedTabOrder: ['ai-tab-1', 'file-tab-1', 'ai-tab-2'],
					inputMode: 'ai',
				};
				const mockNavigateToUnifiedTabByIndex = vi.fn().mockReturnValue({
					session: { ...mockSession, activeTabId: 'ai-tab-1', activeFileTabId: 'file-tab-1' },
				});
				const mockSetSessions = vi.fn((updater: unknown) => {
					if (typeof updater === 'function') {
						(updater as (prev: unknown[]) => unknown[])([mockSession]);
					}
				});

				pressWith(
					{ key: '2', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('goToTab2'),
						navigateToUnifiedTabByIndex: mockNavigateToUnifiedTabByIndex,
						setSessions: mockSetSessions,
						activeSession: mockSession,
					})
				);

				expect(mockNavigateToUnifiedTabByIndex).toHaveBeenCalledWith(
					mockSession,
					1, // index 1 for Cmd+2
					false // showUnreadOnly
				);
			});

			it('forwards showUnreadOnly so Cmd+1 jumps to the Nth visible tab when filter is on', () => {
				const mockSession = {
					id: 'session-1',
					aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
					activeTabId: 'ai-tab-1',
					unifiedTabOrder: ['ai-tab-1'],
					inputMode: 'ai',
				};
				const mockNavigateToUnifiedTabByIndex = vi.fn().mockReturnValue({
					session: mockSession,
				});
				const mockSetSessions = vi.fn((updater: unknown) => {
					if (typeof updater === 'function') {
						(updater as (prev: unknown[]) => unknown[])([mockSession]);
					}
				});

				pressWith(
					{ key: '1', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('goToTab1'),
						navigateToUnifiedTabByIndex: mockNavigateToUnifiedTabByIndex,
						setSessions: mockSetSessions,
						activeSession: mockSession,
						showUnreadOnly: true,
					})
				);

				expect(mockNavigateToUnifiedTabByIndex).toHaveBeenCalledWith(mockSession, 0, true);
			});
		});

		describe('Cmd+0 jumps to last tab, Cmd+Shift+0 resets font size', () => {
			it('should jump to last tab on Cmd+0', () => {
				// Set font size to non-default to verify it does NOT reset
				useSettingsStore.setState({ fontSize: 20 });

				const mockNavigateToLastUnifiedTab = vi.fn().mockReturnValue({
					session: { id: 'session-1' },
				});

				const mockSetSessions = vi.fn();

				pressWith(
					{ key: '0', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('goToLastTab'),
						navigateToLastUnifiedTab: mockNavigateToLastUnifiedTab,
						setSessions: mockSetSessions,
					})
				);

				// Cmd+0 should trigger tab navigation, NOT reset font size
				expect(mockSetSessions).toHaveBeenCalled();
				expect(useSettingsStore.getState().fontSize).toBe(20);
			});

			it('should reset the font zoom on Cmd+Shift+0', () => {
				// The shortcut resets the zoom multiplier, not the stored sizes.
				useSettingsStore.setState({ fontSize: 20, fontZoom: 1.5 });

				pressWith(
					{ key: ')', metaKey: true, shiftKey: true },
					createUnifiedTabContext({
						isShortcut: matchShortcut('fontSizeReset'),
					})
				);

				expect(useSettingsStore.getState().fontZoom).toBe(1);
				expect(useSettingsStore.getState().fontSize).toBe(20);
			});
		});

		describe('Cmd+Shift+T (reopen closed tab)', () => {
			it('should reopen from unified closed tab history', () => {
				const mockReopenUnifiedClosedTab = vi.fn().mockReturnValue({
					session: { id: 'session-1' },
					tab: { id: 'reopened-tab' },
					wasFile: true,
				});
				const mockSetSessions = vi.fn();

				pressWith(
					{ key: 't', metaKey: true, shiftKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('reopenClosedTab'),
						reopenUnifiedClosedTab: mockReopenUnifiedClosedTab,
						setSessions: mockSetSessions,
					})
				);

				expect(mockReopenUnifiedClosedTab).toHaveBeenCalled();
				expect(mockSetSessions).toHaveBeenCalled();
			});

			it('should not update sessions when no closed tab to reopen', () => {
				const mockReopenUnifiedClosedTab = vi.fn().mockReturnValue(null);
				const mockSetSessions = vi.fn();

				pressWith(
					{ key: 't', metaKey: true, shiftKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('reopenClosedTab'),
						reopenUnifiedClosedTab: mockReopenUnifiedClosedTab,
						setSessions: mockSetSessions,
					})
				);

				expect(mockReopenUnifiedClosedTab).toHaveBeenCalled();
				expect(mockSetSessions).not.toHaveBeenCalled();
			});
		});

		describe('tab shortcuts disabled in group chat', () => {
			it('should not execute tab shortcuts when group chat is active', () => {
				const mockHandleNewTab = vi.fn();

				pressWith(
					{ key: 't', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('newTab'),
						handleNewTab: mockHandleNewTab,
						activeGroupChatId: 'group-chat-123', // Group chat is active
					})
				);

				// Tab shortcuts should be disabled in group chat mode
				expect(mockHandleNewTab).not.toHaveBeenCalled();
			});
		});

		describe('tab shortcuts in terminal mode', () => {
			it('Cmd+T creates a new AI tab even when in terminal mode', () => {
				vi.useFakeTimers();

				const mockHandleNewTab = vi.fn();
				const mockSetActiveFocus = vi.fn();
				const mockFocus = vi.fn();

				pressWith(
					{ key: 't', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('newTab'),
						handleNewTab: mockHandleNewTab,
						setActiveFocus: mockSetActiveFocus,
						inputRef: { current: { focus: mockFocus } },
						activeSession: {
							id: 'session-1',
							aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
							activeTabId: 'ai-tab-1',
							filePreviewTabs: [],
							activeFileTabId: null,
							unifiedTabOrder: ['ai-tab-1'],
							inputMode: 'terminal',
						},
					})
				);

				// Cmd+T should work regardless of inputMode
				expect(mockHandleNewTab).toHaveBeenCalledOnce();

				// setActiveFocus should switch focus to main
				expect(mockSetActiveFocus).toHaveBeenCalledWith('main');

				// Input should be focused after the render delay
				act(() => {
					vi.advanceTimersByTime(50);
				});
				expect(mockFocus).toHaveBeenCalled();

				vi.useRealTimers();
			});
		});

		describe('AI-tab metadata toggles gated to AI chat tabs', () => {
			const aiSessionBase = {
				id: 'session-1',
				aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
				activeTabId: 'ai-tab-1',
				filePreviewTabs: [],
				activeFileTabId: null,
				unifiedTabOrder: ['ai-tab-1'],
				inputMode: 'ai',
			};

			it.each<[string, Record<string, unknown>, boolean]>([
				['toggles save-to-history when an AI chat tab is active', {}, true],
				[
					'does NOT toggle save-to-history when a file tab is active',
					{
						filePreviewTabs: [
							{ id: 'file-tab-1', path: '/test/file.ts', name: 'file', extension: '.ts' },
						],
						activeFileTabId: 'file-tab-1',
						unifiedTabOrder: ['ai-tab-1', 'file-tab-1'],
					},
					false,
				],
				[
					'does NOT toggle save-to-history when a browser tab is active',
					{
						browserTabs: [{ id: 'browser-tab-1', url: 'https://example.com' }],
						activeBrowserTabId: 'browser-tab-1',
						unifiedTabOrder: ['ai-tab-1', 'browser-tab-1'],
					},
					false,
				],
			])('Cmd+S %s', (_label, sessionOverrides, shouldMutate) => {
				const setSessions = vi.fn();
				pressWith(
					{ key: 's', metaKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('toggleSaveToHistory'),
						setSessions,
						activeSession: { ...aiSessionBase, ...sessionOverrides },
					})
				);
				if (shouldMutate) expect(setSessions).toHaveBeenCalled();
				else expect(setSessions).not.toHaveBeenCalled();
			});

			it('Cmd+Shift+K cycles thinking through the shared write in every mode (mode parity)', () => {
				const calls = AGENT_MODES.map((mode: AgentMode) => {
					mockCycleTabThinkingMode.mockClear();
					const setSessions = vi.fn();
					const { unmount } = pressWith(
						{ key: 'k', metaKey: true, shiftKey: true },
						createUnifiedTabContext({
							isTabShortcut: matchShortcut('toggleShowThinking'),
							setSessions,
							activeSession: {
								...createModeSession(mode, { id: 'session-1', inputMode: 'ai' }),
								...aiSessionBase,
								aiTabs: [createMockAITab({ id: 'ai-tab-1', showThinking: 'on' })],
							},
						})
					);
					expect(setSessions).not.toHaveBeenCalled();
					const seen = [...mockCycleTabThinkingMode.mock.calls];
					unmount();
					return seen;
				});
				expect(calls[0]).toEqual([['session-1', 'ai-tab-1']]);
				expect(calls[1]).toEqual(calls[0]);
				expect(calls[2]).toEqual(calls[0]);
			});

			it('Cmd+Shift+K in a wizard tab flips the wizard thinking and leaves the tab mode alone', () => {
				mockCycleTabThinkingMode.mockClear();
				mockToggleWizardThinking.mockClear();
				const setSessions = vi.fn();
				const tab = createMockAITab({
					id: 'ai-tab-1',
					showThinking: 'off',
					wizardState: { isActive: true, showWizardThinking: false, thinkingContent: 'x' },
				} as never);
				const session = {
					...createModeSession('hosted', { id: 'session-1', inputMode: 'ai' }),
					...aiSessionBase,
					aiTabs: [tab],
				};
				pressWith(
					{ key: 'k', metaKey: true, shiftKey: true },
					createUnifiedTabContext({
						isTabShortcut: matchShortcut('toggleShowThinking'),
						setSessions,
						activeSession: session,
					})
				);
				expect(mockCycleTabThinkingMode).not.toHaveBeenCalled();
				expect(setSessions).not.toHaveBeenCalled();
				expect(mockToggleWizardThinking.mock.calls).toEqual([['session-1', 'ai-tab-1']]);
			});

			it.each<[string, string | null, boolean]>([
				['toggles tab star and counts as used outside a group chat', null, true],
				['does not toggle tab star or count as used inside a group chat room', 'chat-1', false],
			])('Cmd+Shift+S %s', (_label, activeGroupChatId, shouldFire) => {
				const toggleTabStar = vi.fn();
				const recordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
				pressWith(
					{ key: 's', metaKey: true, shiftKey: true },
					createUnifiedTabContext({
						isShortcut: matchShortcut('toggleTabStar'),
						toggleTabStar,
						recordShortcutUsage,
						activeGroupChatId,
					})
				);
				if (shouldFire) {
					expect(toggleTabStar).toHaveBeenCalledTimes(1);
					expect(recordShortcutUsage).toHaveBeenCalledWith('toggleTabStar');
				} else {
					expect(toggleTabStar).not.toHaveBeenCalled();
					expect(recordShortcutUsage).not.toHaveBeenCalled();
				}
			});
		});

		// Unified tab shortcuts in terminal mode - verifies that tab navigation and
		// management shortcuts work identically whether AI, file, or terminal tabs are active.
		// The keyboard handler uses a single unified block for all tab types; these tests
		// confirm terminal mode is NOT excluded. Prior regressions:
		// - commit e845532a7: Cmd+W stolen by macOS native menu { role: 'close' }
		// - inputMode === 'ai' guard excluded terminal tabs from all tab shortcuts
		describe('terminal tab shortcuts (unified)', () => {
			function createTerminalTabContext(overrides: Record<string, unknown> = {}) {
				return createMockContext({
					activeSession: {
						id: 'session-1',
						inputMode: 'terminal',
						aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
						activeTabId: 'ai-tab-1',
						terminalTabs: [
							{ id: 'term-1', name: 'Terminal 1' },
							{ id: 'term-2', name: 'Terminal 2' },
							{ id: 'term-3', name: 'Terminal 3' },
						],
						activeTerminalTabId: 'term-1',
					},
					activeSessionId: 'session-1',
					setSessions: vi.fn(),
					...overrides,
				});
			}

			const pressTerminal = (keyInit: KeyboardEventInit, overrides: Record<string, unknown> = {}) =>
				pressWith(keyInit, createTerminalTabContext(overrides));

			it('Cmd+W closes the active terminal tab via unified handleCloseCurrentTab', () => {
				const handleCloseTerminalTab = vi.fn();
				const handleCloseCurrentTab = vi
					.fn()
					.mockReturnValue({ type: 'terminal', tabId: 'term-1' });
				pressTerminal(
					{ key: 'w', metaKey: true },
					{
						isTabShortcut: matchShortcut('closeTab'),
						handleCloseCurrentTab,
						handleCloseTerminalTab,
					}
				);
				expect(handleCloseCurrentTab).toHaveBeenCalled();
				expect(handleCloseTerminalTab).toHaveBeenCalledWith('term-1');
			});

			it('Cmd+W does NOT close when handleCloseCurrentTab returns prevented', () => {
				const handleCloseTerminalTab = vi.fn();
				const handleCloseCurrentTab = vi.fn().mockReturnValue({ type: 'prevented' });
				pressTerminal(
					{ key: 'w', metaKey: true },
					{
						isTabShortcut: matchShortcut('closeTab'),
						handleCloseCurrentTab,
						handleCloseTerminalTab,
						activeSession: {
							id: 'session-1',
							inputMode: 'terminal',
							aiTabs: [],
							activeTabId: null,
							terminalTabs: [{ id: 'term-1', name: 'Terminal 1' }],
							activeTerminalTabId: 'term-1',
						},
					}
				);
				expect(handleCloseTerminalTab).not.toHaveBeenCalled();
			});

			it.each<[string, string, string, KeyboardEventInit, string]>([
				[
					'Cmd+Shift+] navigates to next tab via unified navigateToNextUnifiedTab',
					'nextTab',
					'navigateToNextUnifiedTab',
					{ key: '}', metaKey: true, shiftKey: true },
					'term-2',
				],
				[
					'Cmd+Shift+[ navigates to previous tab via unified navigateToPrevUnifiedTab',
					'prevTab',
					'navigateToPrevUnifiedTab',
					{ key: '{', metaKey: true, shiftKey: true },
					'term-3',
				],
				[
					'Cmd+2 jumps to tab by index via unified navigateToUnifiedTabByIndex',
					'goToTab2',
					'navigateToUnifiedTabByIndex',
					{ key: '2', metaKey: true },
					'term-2',
				],
				[
					'Cmd+0 jumps to last tab via unified navigateToLastUnifiedTab',
					'goToLastTab',
					'navigateToLastUnifiedTab',
					{ key: '0', metaKey: true },
					'term-3',
				],
			])('%s', (_label, shortcutId, navProp, keyInit, nextTabId) => {
				const setSessions = vi.fn();
				pressTerminal(keyInit, {
					isTabShortcut: matchShortcut(shortcutId),
					setSessions,
					[navProp]: vi.fn().mockReturnValue({
						session: { id: 'session-1', inputMode: 'terminal', activeTerminalTabId: nextTabId },
					}),
					showUnreadOnly: false,
				});
				expect(setSessions).toHaveBeenCalled();
			});

			it('tab shortcuts are disabled in group chat mode', () => {
				const handleCloseCurrentTab = vi.fn();
				const setSessions = vi.fn();
				pressWith(
					{ key: 'w', metaKey: true },
					createTerminalTabContext({
						isTabShortcut: (_e: KeyboardEvent, actionId: string) =>
							actionId === 'closeTab' || actionId === 'nextTab',
						handleCloseCurrentTab,
						setSessions,
						activeGroupChatId: 'group-1',
						setRightPanelOpen: vi.fn(),
						setGroupChatRightTab: vi.fn(),
						setActiveFocus: vi.fn(),
					})
				);
				dispatchKey({ key: '}', metaKey: true, shiftKey: true });
				expect(handleCloseCurrentTab).not.toHaveBeenCalled();
				expect(setSessions).not.toHaveBeenCalled();
			});

			it('Opt+Cmd+T opens tab switcher from terminal mode', () => {
				const setTabSwitcherOpen = vi.fn();
				pressTerminal(
					{ key: 't', metaKey: true, altKey: true },
					{ isTabShortcut: matchShortcut('tabSwitcher'), setTabSwitcherOpen }
				);
				expect(setTabSwitcherOpen).toHaveBeenCalledWith(true);
			});

			it('Cmd+. focuses terminal in terminal mode', () => {
				const focusActiveTerminal = vi.fn();
				pressTerminal(
					{ key: '.', metaKey: true },
					{
						isShortcut: matchShortcut('focusInput'),
						mainPanelRef: { current: { focusActiveTerminal } },
					}
				);
				expect(focusActiveTerminal).toHaveBeenCalled();
			});

			it('Cmd+K opens command palette in terminal mode (not clear terminal)', () => {
				const clearActiveTerminal = vi.fn();
				const setQuickActionOpen = vi.fn();
				pressTerminal(
					{ key: 'k', metaKey: true },
					{
						isShortcut: matchShortcut('quickAction'),
						sessions: [{ id: 'session-1' }],
						mainPanelRef: { current: { clearActiveTerminal } },
						setQuickActionOpen,
					}
				);
				expect(setQuickActionOpen).toHaveBeenCalledWith(true, 'main');
				expect(clearActiveTerminal).not.toHaveBeenCalled();
			});

			it('Cmd+Shift+K clears terminal in terminal mode', () => {
				const clearActiveTerminal = vi.fn();
				pressTerminal(
					{ key: 'k', metaKey: true, shiftKey: true },
					{
						isShortcut: matchShortcut('clearTerminal'),
						sessions: [{ id: 'session-1' }],
						mainPanelRef: { current: { clearActiveTerminal } },
					}
				);
				expect(clearActiveTerminal).toHaveBeenCalled();
			});

			it('Cmd+Shift+K does not clear terminal or count as used in a group chat room', () => {
				const clearActiveTerminal = vi.fn();
				const recordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
				pressTerminal(
					{ key: 'k', metaKey: true, shiftKey: true },
					{
						isShortcut: matchShortcut('clearTerminal'),
						sessions: [{ id: 'session-1' }],
						activeGroupChatId: 'chat-1',
						mainPanelRef: { current: { clearActiveTerminal } },
						recordShortcutUsage,
					}
				);
				expect(clearActiveTerminal).not.toHaveBeenCalled();
				expect(recordShortcutUsage).not.toHaveBeenCalled();
			});

			it('Cmd+Shift+R opens rename modal for terminal tab', () => {
				const setRenameTabId = vi.fn();
				const setRenameTabInitialName = vi.fn();
				const setRenameTabModalOpen = vi.fn();
				pressTerminal(
					{ key: 'R', metaKey: true, shiftKey: true },
					{
						isTabShortcut: matchShortcut('renameTab'),
						setRenameTabId,
						setRenameTabInitialName,
						setRenameTabModalOpen,
					}
				);
				expect(setRenameTabId).toHaveBeenCalledWith('term-1');
				expect(setRenameTabInitialName).toHaveBeenCalledWith('Terminal 1');
				expect(setRenameTabModalOpen).toHaveBeenCalledWith(true);
			});

			it('Cmd+U toggles unread filter from terminal mode', () => {
				const toggleUnreadFilter = vi.fn();
				pressTerminal(
					{ key: 'u', metaKey: true },
					{ isTabShortcut: matchShortcut('filterUnreadTabs'), toggleUnreadFilter }
				);
				expect(toggleUnreadFilter).toHaveBeenCalled();
			});

			it('Cmd+Shift+U toggles tab unread from terminal mode', () => {
				const toggleTabUnread = vi.fn();
				pressTerminal(
					{ key: 'u', metaKey: true, shiftKey: true },
					{ isTabShortcut: matchShortcut('toggleTabUnread'), toggleTabUnread }
				);
				expect(toggleTabUnread).toHaveBeenCalled();
			});
		});
	});

	// File preview tabs keep inputMode 'ai' but outrank the AI tab in render
	// precedence, so Cmd+Shift+R must rename the visible file tab rather than
	// the hidden AI tab behind it.
	describe('rename tab precedence (file preview tabs)', () => {
		function createFileTabRenameContext(overrides: Record<string, unknown> = {}) {
			return createMockContext({
				activeSession: {
					id: 'session-1',
					inputMode: 'ai',
					aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
					activeTabId: 'ai-tab-1',
					filePreviewTabs: [{ id: 'file-tab-1', path: '/test.ts', customName: 'My File' }],
					activeFileTabId: 'file-tab-1',
				},
				activeSessionId: 'session-1',
				setSessions: vi.fn(),
				isTabShortcut: matchShortcut('renameTab'),
				...overrides,
			});
		}

		function pressRenameShortcut() {
			dispatchKey({ key: 'R', metaKey: true, shiftKey: true });
		}

		it('Cmd+Shift+R renames the active file preview tab, not the AI tab behind it', () => {
			const mockSetRenameTabId = vi.fn();
			const mockSetRenameTabInitialName = vi.fn();
			const mockSetRenameTabModalOpen = vi.fn();
			const mockGetActiveTab = vi.fn();

			mountWith(
				createFileTabRenameContext({
					setRenameTabId: mockSetRenameTabId,
					setRenameTabInitialName: mockSetRenameTabInitialName,
					setRenameTabModalOpen: mockSetRenameTabModalOpen,
					getActiveTab: mockGetActiveTab,
				})
			);

			pressRenameShortcut();

			expect(mockSetRenameTabId).toHaveBeenCalledWith('file-tab-1');
			expect(mockSetRenameTabInitialName).toHaveBeenCalledWith('My File');
			expect(mockSetRenameTabModalOpen).toHaveBeenCalledWith(true);
			expect(mockGetActiveTab).not.toHaveBeenCalled();
		});

		it('seeds an empty initial name when the file tab has no custom name', () => {
			const mockSetRenameTabInitialName = vi.fn();

			mountWith(
				createFileTabRenameContext({
					activeSession: {
						id: 'session-1',
						inputMode: 'ai',
						aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
						activeTabId: 'ai-tab-1',
						filePreviewTabs: [{ id: 'file-tab-1', path: '/test.ts' }],
						activeFileTabId: 'file-tab-1',
					},
					setRenameTabId: vi.fn(),
					setRenameTabInitialName: mockSetRenameTabInitialName,
					setRenameTabModalOpen: vi.fn(),
				})
			);

			pressRenameShortcut();

			expect(mockSetRenameTabInitialName).toHaveBeenCalledWith('');
		});

		it('falls back to the AI tab when no file preview tab is active', () => {
			const mockSetRenameTabId = vi.fn();
			const mockSetRenameTabInitialName = vi.fn();

			mountWith(
				createFileTabRenameContext({
					activeSession: {
						id: 'session-1',
						inputMode: 'ai',
						aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
						activeTabId: 'ai-tab-1',
						filePreviewTabs: [],
						activeFileTabId: null,
					},
					setRenameTabId: mockSetRenameTabId,
					setRenameTabInitialName: mockSetRenameTabInitialName,
					setRenameTabModalOpen: vi.fn(),
				})
			);

			pressRenameShortcut();

			expect(mockSetRenameTabId).toHaveBeenCalledWith('ai-tab-1');
			expect(mockSetRenameTabInitialName).toHaveBeenCalledWith('AI Tab 1');
		});
	});

	// A tiled group takes over the panel, so a tab-scoped rename must follow the
	// group's FOCUSED PANE. Before this, Cmd+Shift+R renamed the AI tab hidden
	// behind the group, so renaming a Terminal tile silently did nothing visible.
	describe('rename tab precedence (tiled groups)', () => {
		function createTiledGroupRenameContext(overrides: Record<string, unknown> = {}) {
			return createMockContext({
				activeSession: {
					id: 'session-1',
					inputMode: 'ai',
					aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
					activeTabId: 'ai-tab-1',
					terminalTabs: [{ id: 'term-1', name: null }],
					filePreviewTabs: [],
					browserTabs: [],
					activeGroupId: 'group-1',
					tabGroups: [
						{
							id: 'group-1',
							name: 'Group: Terminal 1',
							focusedPaneId: 'leaf-term',
							layout: {
								kind: 'split',
								id: 'split-1',
								direction: 'row',
								sizes: [0.5, 0.5],
								children: [
									{ kind: 'leaf', id: 'leaf-ai', tab: { type: 'ai', id: 'ai-tab-1' } },
									{ kind: 'leaf', id: 'leaf-term', tab: { type: 'terminal', id: 'term-1' } },
								],
							},
						},
					],
				},
				activeSessionId: 'session-1',
				setSessions: vi.fn(),
				isTabShortcut: matchShortcut('renameTab'),
				...overrides,
			});
		}

		function pressRenameShortcut() {
			dispatchKey({ key: 'R', metaKey: true, shiftKey: true });
		}

		it('Cmd+Shift+R renames the focused terminal pane, not the AI tab behind the group', () => {
			const mockSetRenameTabId = vi.fn();
			const mockSetRenameTabInitialName = vi.fn();
			const mockSetRenameTabModalOpen = vi.fn();

			mountWith(
				createTiledGroupRenameContext({
					setRenameTabId: mockSetRenameTabId,
					setRenameTabInitialName: mockSetRenameTabInitialName,
					setRenameTabModalOpen: mockSetRenameTabModalOpen,
				})
			);

			pressRenameShortcut();

			expect(mockSetRenameTabId).toHaveBeenCalledWith('term-1');
			// Unnamed terminal seeds empty, never the auto "Terminal 1" label.
			expect(mockSetRenameTabInitialName).toHaveBeenCalledWith('');
			expect(mockSetRenameTabModalOpen).toHaveBeenCalledWith(true);
		});

		it('does not open the modal when the focused pane references a dead tab', () => {
			const mockSetRenameTabModalOpen = vi.fn();

			mountWith(
				createTiledGroupRenameContext({
					activeSession: {
						id: 'session-1',
						inputMode: 'ai',
						aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
						activeTabId: 'ai-tab-1',
						terminalTabs: [],
						activeGroupId: 'group-1',
						tabGroups: [
							{
								id: 'group-1',
								name: 'Group',
								focusedPaneId: 'leaf-term',
								layout: {
									kind: 'leaf',
									id: 'leaf-term',
									tab: { type: 'terminal', id: 'term-gone' },
								},
							},
						],
					},
					setRenameTabId: vi.fn(),
					setRenameTabInitialName: vi.fn(),
					setRenameTabModalOpen: mockSetRenameTabModalOpen,
				})
			);

			pressRenameShortcut();

			expect(mockSetRenameTabModalOpen).not.toHaveBeenCalled();
		});

		it('renameTabGroup renames the active group itself, not its focused pane', () => {
			const mockSetRenameTabId = vi.fn();
			const mockSetRenameTabInitialName = vi.fn();
			const mockSetRenameTabModalOpen = vi.fn();

			mountWith(
				createTiledGroupRenameContext({
					isTabShortcut: matchShortcut('renameTabGroup'),
					setRenameTabId: mockSetRenameTabId,
					setRenameTabInitialName: mockSetRenameTabInitialName,
					setRenameTabModalOpen: mockSetRenameTabModalOpen,
				})
			);

			pressRenameShortcut();

			expect(mockSetRenameTabId).toHaveBeenCalledWith('group-1');
			expect(mockSetRenameTabInitialName).toHaveBeenCalledWith('Group: Terminal 1');
			expect(mockSetRenameTabModalOpen).toHaveBeenCalledWith(true);
		});

		it('renameTabGroup does nothing when no tab group is active', () => {
			const mockSetRenameTabModalOpen = vi.fn();

			mountWith(
				createTiledGroupRenameContext({
					activeSession: {
						id: 'session-1',
						inputMode: 'ai',
						aiTabs: [{ id: 'ai-tab-1', name: 'AI Tab 1', logs: [] }],
						activeTabId: 'ai-tab-1',
						terminalTabs: [],
						tabGroups: [],
					},
					isTabShortcut: matchShortcut('renameTabGroup'),
					setRenameTabId: vi.fn(),
					setRenameTabInitialName: vi.fn(),
					setRenameTabModalOpen: mockSetRenameTabModalOpen,
				})
			);

			pressRenameShortcut();

			expect(mockSetRenameTabModalOpen).not.toHaveBeenCalled();
		});
	});

	// The chat toggle ships unbound. These tests bind it (as a user would, and
	// onto Cmd+E, the worst case) to prove its guards still hold.
	describe('chat raw-text toggle (toggleChatRawText)', () => {
		const runRawTextToggle = (overrides: Record<string, unknown> = {}) => {
			vi.mocked(toggleChatRawTextMode).mockClear();
			pressKey(
				{ key: 'e', metaKey: true },
				{
					isShortcut: matchShortcut('toggleChatRawText'),
					activeFocus: 'main',
					activeRightTab: 'files',
					activeBatchRunState: null,
					activeSession: { id: 'session-1', activeFileTabId: null, inputMode: 'ai' },
					...overrides,
				}
			);
		};

		it.each<[string, Record<string, unknown>, number]>([
			[
				'does not toggle on toggleMarkdownMode (Cmd+E stays off the chat)',
				{ isShortcut: matchShortcut('toggleMarkdownMode') },
				0,
			],
			['toggles when on AI tab with no file tab', {}, 1],
			[
				'toggles even when a file tab exists in the session',
				{
					activeSession: {
						id: 'session-1',
						activeFileTabId: 'file-tab-1',
						filePreviewTabs: [{ id: 'file-tab-1', path: '/test.ts' }],
						inputMode: 'ai',
					},
				},
				1,
			],
			// With nothing focused, the Auto Run panel's own Cmd+E handler (on its
			// container) cannot fire, so a last-selected Auto Run tab must not make the
			// window handler stand down too: that left the chord answering to nobody.
			[
				'toggles when nothing is focused even if the right panel was last on Auto Run',
				{ activeFocus: 'right', activeRightTab: 'autorun' },
				1,
			],
			// The Auto Run lock guards the Auto Run DOCUMENT editor. The chat transcript
			// has nothing to do with it, so a running playbook must not kill Cmd+E there.
			[
				'toggles while Auto Run is running without a worktree',
				{ activeBatchRunState: { isRunning: true, worktreeActive: false } },
				1,
			],
			[
				'toggles even when a modal layer is open (Cmd+E passes through modals)',
				{ hasOpenLayers: () => true, hasOpenModal: () => true },
				1,
			],
			[
				'toggles when only overlay layers are open (Cmd+E passes through overlays)',
				{ hasOpenLayers: () => true, hasOpenModal: () => false },
				1,
			],
		])('%s', (_label, overrides, expectedCalls) => {
			runRawTextToggle(overrides);
			expect(toggleChatRawTextMode).toHaveBeenCalledTimes(expectedCalls);
		});

		// The old guard read `activeElement?.closest(...) !== null`, which is
		// `undefined !== null` when nothing is focused. That is TRUE, so an unfocused
		// document claimed the caret was in Auto Run and swallowed the toggle.
		it('toggles when nothing at all is focused', () => {
			const activeElement = vi
				.spyOn(document, 'activeElement', 'get')
				.mockReturnValue(null as unknown as Element);
			try {
				runRawTextToggle();
				expect(toggleChatRawTextMode).toHaveBeenCalledTimes(1);
			} finally {
				activeElement.mockRestore();
			}
		});

		// `activeFocus`/`activeRightTab` say which panel was last SELECTED, not where
		// the caret is. Reading the chat with the right panel parked on Auto Run must
		// not disable the toggle.
		it('toggles when the caret is in the chat but the right panel is parked on Auto Run', () => {
			const composer = document.createElement('textarea');
			document.body.appendChild(composer);
			const activeElement = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(composer);
			try {
				runRawTextToggle({ activeFocus: 'right', activeRightTab: 'autorun' });
				expect(toggleChatRawTextMode).toHaveBeenCalledTimes(1);
			} finally {
				activeElement.mockRestore();
				composer.remove();
			}
		});

		// The guard still has to do its job: the Auto Run editor owns Cmd+E.
		it('does not toggle when the caret really is inside the Auto Run panel', () => {
			const panel = document.createElement('div');
			panel.setAttribute('data-tour', 'autorun-panel');
			const editor = document.createElement('textarea');
			panel.appendChild(editor);
			document.body.appendChild(panel);
			const activeElement = vi.spyOn(document, 'activeElement', 'get').mockReturnValue(editor);
			try {
				// Deliberately the opposite of the DOM, to prove the DOM decides.
				runRawTextToggle();
				expect(toggleChatRawTextMode).not.toHaveBeenCalled();
			} finally {
				activeElement.mockRestore();
				panel.remove();
			}
		});
	});

	describe('font zoom shortcuts', () => {
		// Cmd+= / Cmd+- move `fontZoom`, a multiplier over every surface size,
		// rather than the interface size directly.
		beforeEach(() => {
			useSettingsStore.setState({ fontSize: 14, fontZoom: 1, terminalFontSize: 0 });
		});

		it.each<
			[
				string,
				KeyboardEventInit,
				{
					initial?: Partial<{ fontSize: number; terminalFontSize: number; fontZoom: number }>;
					ctx?: Record<string, unknown>;
					expectedZoom: number;
					expectedFontSize?: number;
					expectedTerminalFontSize?: number;
					expectPreventDefault?: boolean;
				},
			]
		>([
			[
				'should increase font size with Cmd+=',
				{ key: '=', metaKey: true },
				{ expectedZoom: 1.1, expectedFontSize: 14, expectPreventDefault: true },
			],
			['should increase font size with Cmd++', { key: '+', metaKey: true }, { expectedZoom: 1.1 }],
			[
				'should decrease font size with Cmd+-',
				{ key: '-', metaKey: true },
				{ expectedZoom: 0.9, expectPreventDefault: true },
			],
			[
				'should keep the proportions between surfaces while zooming',
				{ key: '=', metaKey: true },
				{
					initial: { fontSize: 16, terminalFontSize: 12, fontZoom: 1 },
					expectedZoom: 1.1,
					expectedFontSize: 16,
					expectedTerminalFontSize: 12,
				},
			],
			[
				'should reset the zoom with Cmd+Shift+0, keeping custom surface sizes',
				{ key: ')', metaKey: true, shiftKey: true },
				{
					initial: { fontSize: 20, terminalFontSize: 11, fontZoom: 1.5 },
					ctx: { isShortcut: matchShortcut('fontSizeReset') },
					expectedZoom: 1,
					expectedFontSize: 20,
					expectedTerminalFontSize: 11,
					expectPreventDefault: true,
				},
			],
			[
				'should not exceed the maximum zoom',
				{ key: '=', metaKey: true },
				{ initial: { fontZoom: FONT_ZOOM_MAX }, expectedZoom: FONT_ZOOM_MAX },
			],
			[
				'should not go below the minimum zoom',
				{ key: '-', metaKey: true },
				{ initial: { fontZoom: FONT_ZOOM_MIN }, expectedZoom: FONT_ZOOM_MIN },
			],
			[
				'should work when a modal is open (zoom is a benign viewing preference)',
				{ key: '=', metaKey: true },
				{ ctx: { hasOpenLayers: () => true, hasOpenModal: () => true }, expectedZoom: 1.1 },
			],
			[
				'should not trigger with Alt modifier (avoids conflict with session jump)',
				{ key: '=', metaKey: true, altKey: true },
				{ expectedZoom: 1, expectedFontSize: 14 },
			],
		])('%s', (_label, keyInit, spec) => {
			if (spec.initial) useSettingsStore.setState(spec.initial);
			const { preventDefaultSpy } = pressKey(keyInit, spec.ctx ?? {});
			if (spec.expectPreventDefault) expect(preventDefaultSpy).toHaveBeenCalled();
			const state = useSettingsStore.getState();
			expect(state.fontZoom).toBe(spec.expectedZoom);
			if (spec.expectedFontSize !== undefined) expect(state.fontSize).toBe(spec.expectedFontSize);
			if (spec.expectedTerminalFontSize !== undefined) {
				expect(state.terminalFontSize).toBe(spec.expectedTerminalFontSize);
			}
		});
	});

	describe('git branch-pill shortcuts', () => {
		/**
		 * The four chords read their actions from the module the bridge publishes
		 * to, so these tests publish a stub action set instead of rendering the
		 * whole git context.
		 */
		function publishStub(overrides: Record<string, unknown> = {}) {
			const actions = {
				isGitRepo: true,
				canCreatePR: true,
				pull: vi.fn(),
				push: vi.fn(),
				switchBranch: vi.fn(),
				createPR: vi.fn(),
				...overrides,
			};
			publishGitShortcutActions(actions as never);
			return actions;
		}

		function press(id: string, ctxOverrides: Record<string, unknown> = {}) {
			mountWith(
				createMockContext({
					isShortcut: (_e: KeyboardEvent, shortcutId: string) => shortcutId === id,
					activeSessionId: 'test-session',
					activeSession: { id: 'test-session', name: 'Test', inputMode: 'ai' },
					...ctxOverrides,
				})
			);
			act(() => {
				window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F8', bubbles: true }));
			});
		}

		afterEach(() => {
			publishGitShortcutActions(null);
		});

		it('fires pull, push, branch switch, and PR from their chords', () => {
			const pull = publishStub();
			press('gitPull');
			expect(pull.pull).toHaveBeenCalled();

			const push = publishStub();
			press('gitPush');
			expect(push.push).toHaveBeenCalled();

			const branch = publishStub();
			press('gitChangeBranch');
			expect(branch.switchBranch).toHaveBeenCalled();

			const pr = publishStub();
			press('gitCreatePR');
			expect(pr.createPR).toHaveBeenCalled();
		});

		it('does nothing on an agent that is not a git repo', () => {
			const actions = publishStub({ isGitRepo: false, canCreatePR: false });
			press('gitPull');
			press('gitPush');
			press('gitChangeBranch');
			press('gitCreatePR');

			expect(actions.pull).not.toHaveBeenCalled();
			expect(actions.push).not.toHaveBeenCalled();
			expect(actions.switchBranch).not.toHaveBeenCalled();
			expect(actions.createPR).not.toHaveBeenCalled();
		});

		it('withholds Create Pull Request when there is no branch to open it from', () => {
			// A repo with no resolved branch has no PR source - the same reason the
			// pill menu omits the row.
			const actions = publishStub({ canCreatePR: false });
			press('gitCreatePR');
			expect(actions.createPR).not.toHaveBeenCalled();
		});

		it('stays out of group chats, which have no repo of their own', () => {
			const actions = publishStub();
			press('gitPull', { activeGroupChatId: 'room-1' });
			expect(actions.pull).not.toHaveBeenCalled();
		});
	});

	describe('filterUnreadAgents shortcut', () => {
		it('should toggle unread agents filter on Opt+U', () => {
			const mockToggle = vi.fn();

			pressKey(
				{ key: 'u', altKey: true },
				{
					isShortcut: matchShortcut('filterUnreadAgents'),
					toggleShowUnreadAgentsOnly: mockToggle,
					activeSessionId: 'test-session',
					activeSession: { id: 'test-session', name: 'Test', inputMode: 'ai' },
				}
			);

			expect(mockToggle).toHaveBeenCalled();
		});
	});

	describe('toggleThroughputGauge shortcut', () => {
		const pressGaugeChord = () =>
			dispatchKey({ key: 'T', code: 'KeyT', altKey: true, metaKey: true, shiftKey: true });

		beforeEach(() => {
			useThroughputGaugeStore.setState({ placement: 'hidden' });
		});

		it('toggles the gauge on Opt+Cmd+Shift+T while the Encore Feature is on', () => {
			mountKeyboard({
				encoreFeatures: { throughputGauge: true },
				isShortcut: matchShortcut('toggleThroughputGauge'),
			});

			pressGaugeChord();
			expect(useThroughputGaugeStore.getState().placement).toBe('floating');
			pressGaugeChord();
			expect(useThroughputGaugeStore.getState().placement).toBe('hidden');
		});

		it('does nothing while the Encore Feature is off', () => {
			mountKeyboard({
				encoreFeatures: { throughputGauge: false },
				isShortcut: matchShortcut('toggleThroughputGauge'),
			});

			pressGaugeChord();
			expect(useThroughputGaugeStore.getState().placement).toBe('hidden');
		});
	});

	describe('newSketchBook shortcut', () => {
		const pressSketchChord = () =>
			act(() => {
				window.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: 'k',
						code: 'KeyK',
						altKey: true,
						metaKey: true,
						bubbles: true,
					})
				);
			});

		beforeEach(() => {
			mockCreateSketchInSession.mockReset();
		});

		it('creates a sketch for the active agent while Sketch Book is on', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				encoreFeatures: { sketchBook: true },
				activeSession: { id: 'agent-1', name: 'Planner' },
				isShortcut: (_e: KeyboardEvent, id: string) => id === 'newSketchBook',
				recordShortcutUsage: vi.fn().mockReturnValue({ newLevel: null }),
			});

			pressSketchChord();
			expect(mockCreateSketchInSession).toHaveBeenCalledWith('agent-1');
		});

		it('does nothing while the Encore Feature is off', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				encoreFeatures: { sketchBook: false },
				activeSession: { id: 'agent-1', name: 'Planner' },
				isShortcut: (_e: KeyboardEvent, id: string) => id === 'newSketchBook',
			});

			pressSketchChord();
			expect(mockCreateSketchInSession).not.toHaveBeenCalled();
		});

		it('does nothing while a group chat owns the main panel', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				encoreFeatures: { sketchBook: true },
				activeSession: { id: 'agent-1', name: 'Planner' },
				activeGroupChatId: 'room-1',
				isShortcut: (_e: KeyboardEvent, id: string) => id === 'newSketchBook',
			});

			pressSketchChord();
			expect(mockCreateSketchInSession).not.toHaveBeenCalled();
		});
	});

	describe('showSketchBooks shortcut', () => {
		const pressListChord = () =>
			act(() => {
				window.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: 'K',
						code: 'KeyK',
						altKey: true,
						metaKey: true,
						shiftKey: true,
						bubbles: true,
					})
				);
			});

		beforeEach(() => {
			useModalStore.getState().closeModal('sketchBooks');
		});

		it('opens the Sketch Books list while Sketch Book is on, with no agent needed', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				encoreFeatures: { sketchBook: true },
				activeSession: null,
				isShortcut: (_e: KeyboardEvent, id: string) => id === 'showSketchBooks',
				recordShortcutUsage: vi.fn().mockReturnValue({ newLevel: null }),
			});

			pressListChord();
			expect(useModalStore.getState().isOpen('sketchBooks')).toBe(true);
		});

		it('does nothing while the Encore Feature is off', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				encoreFeatures: { sketchBook: false },
				isShortcut: (_e: KeyboardEvent, id: string) => id === 'showSketchBooks',
			});

			pressListChord();
			expect(useModalStore.getState().isOpen('sketchBooks')).toBe(false);
		});
	});

	describe('openNotificationCenter shortcut', () => {
		// Unbound by default, so the test binds it through isShortcut.
		const press = () =>
			act(() => {
				window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
			});

		beforeEach(() => {
			useNotificationStore.getState().setNotificationCenterOpen(false);
		});

		afterEach(() => {
			useSettingsStore.setState({ notificationCenterEnabled: false });
		});

		it('opens the inbox while the notification center is enabled', () => {
			useSettingsStore.setState({ notificationCenterEnabled: true });
			mountKeyboard({
				isShortcut: matchShortcut('openNotificationCenter'),
			});

			press();
			expect(useNotificationStore.getState().notificationCenterOpen).toBe(true);
		});

		it('does nothing while the notification center is disabled', () => {
			useSettingsStore.setState({ notificationCenterEnabled: false });
			mountKeyboard({
				isShortcut: matchShortcut('openNotificationCenter'),
			});

			press();
			expect(useNotificationStore.getState().notificationCenterOpen).toBe(false);
		});
	});

	describe('jumpToTerminal shortcut', () => {
		it('should navigate to closest terminal tab on Opt+Cmd+J', () => {
			const mockSetSessions = vi.fn();
			const mockSession = { id: 'test-session', name: 'Test', inputMode: 'ai' as const };
			const mockResult = {
				type: 'terminal',
				id: 'term-1',
				session: { ...mockSession, inputMode: 'terminal' as const },
			};

			pressKey(
				{ key: 'j', altKey: true, metaKey: true },
				{
					isShortcut: matchShortcut('jumpToTerminal'),
					activeSessionId: 'test-session',
					activeSession: mockSession,
					navigateToClosestTerminalTab: vi.fn().mockReturnValue(mockResult),
					setSessions: mockSetSessions,
					mainPanelRef: { current: { focusActiveTerminal: vi.fn() } },
				}
			);

			expect(mockSetSessions).toHaveBeenCalled();
		});

		it('should create a new terminal tab when no terminal tabs exist', () => {
			const mockHandleOpenTerminalTab = vi.fn();
			const mockSession = { id: 'test-session', name: 'Test', inputMode: 'ai' as const };

			pressKey(
				{ key: 'j', altKey: true, metaKey: true },
				{
					isShortcut: matchShortcut('jumpToTerminal'),
					activeSessionId: 'test-session',
					activeSession: mockSession,
					navigateToClosestTerminalTab: vi.fn().mockReturnValue(null),
					setSessions: vi.fn(),
					handleOpenTerminalTab: mockHandleOpenTerminalTab,
					mainPanelRef: { current: { focusActiveTerminal: vi.fn() } },
				}
			);

			expect(mockHandleOpenTerminalTab).toHaveBeenCalled();
		});

		it('should not navigate in group chat mode', () => {
			const mockNavigate = vi.fn().mockReturnValue({ type: 'terminal', id: 'term-1', session: {} });

			pressKey(
				{ key: 'j', altKey: true, metaKey: true },
				{
					isShortcut: matchShortcut('jumpToTerminal'),
					activeSessionId: 'test-session',
					activeSession: { id: 'test-session', name: 'Test', inputMode: 'ai' },
					activeGroupChatId: 'group-1',
					navigateToClosestTerminalTab: mockNavigate,
					setSessions: vi.fn(),
					mainPanelRef: { current: { focusActiveTerminal: vi.fn() } },
				}
			);

			expect(mockNavigate).not.toHaveBeenCalled();
		});
	});

	describe('terminal search shortcut routing', () => {
		it('should open terminal search on Ctrl+F in terminal mode when event is not from xterm', () => {
			// Ctrl+F search is the Windows/Linux binding. On macOS the shortcut is
			// Cmd+F and a bare Ctrl+F is forwarded to xterm as a readline control
			// sequence, so this path only applies off-Mac. setup.ts defaults the
			// bridge platform to 'darwin'; override it for this case.
			(window as any).maestro = { ...(window as any).maestro, platform: 'linux' };
			const mockOpenTerminalSearch = vi.fn();

			pressKey(
				{ key: 'f', ctrlKey: true, cancelable: true },
				{
					activeSessionId: 'test-session',
					activeSession: {
						id: 'test-session',
						name: 'Test',
						inputMode: 'terminal',
						activeTerminalTabId: 'term-1',
					},
					mainPanelRef: { current: { openTerminalSearch: mockOpenTerminalSearch } },
					activeFocus: 'main',
				}
			);

			expect(mockOpenTerminalSearch).toHaveBeenCalledTimes(1);
		});

		it('should open terminal search on Ctrl+F even when xterm has focus', () => {
			// xterm's attachCustomKeyEventHandler intercepts Cmd/Ctrl+F and re-dispatches
			// a synthetic event on window so the app-level shortcut still fires while the
			// terminal textarea retains focus. The handler must open search in this case.
			const mockOpenTerminalSearch = vi.fn();

			mountKeyboard({
				activeSessionId: 'test-session',
				activeSession: {
					id: 'test-session',
					name: 'Test',
					inputMode: 'terminal',
					activeTerminalTabId: 'term-1',
				},
				mainPanelRef: { current: { openTerminalSearch: mockOpenTerminalSearch } },
				activeFocus: 'main',
			});

			const xtermInput = document.createElement('textarea');
			xtermInput.className = 'xterm-helper-textarea';
			document.body.appendChild(xtermInput);
			xtermInput.focus();

			act(() => {
				xtermInput.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: 'f',
						ctrlKey: true,
						bubbles: true,
						cancelable: true,
					})
				);
			});

			expect(mockOpenTerminalSearch).toHaveBeenCalledTimes(1);
			xtermInput.remove();
		});

		it('should not fire paneCyclePrev on German Option+5 ([ on Digit5) when xterm has focus, while non-editable targets still cycle', () => {
			const mockCyclePane = vi.fn();

			mountKeyboard({
				activeSessionId: 'test-session',
				activeSession: {
					id: 'test-session',
					name: 'Test',
					inputMode: 'terminal',
					activeTerminalTabId: 'term-1',
					activeGroupId: 'group-1',
					tabGroups: [{ id: 'group-1' }],
				},
				activeFocus: 'main',
				isShortcut: (e: KeyboardEvent, actionId: string) =>
					eventMatchesShortcutKeys(
						e,
						DEFAULT_SHORTCUTS[actionId as keyof typeof DEFAULT_SHORTCUTS]?.keys
					),
				tilingShortcuts: {
					cyclePane: mockCyclePane,
				},
			});

			const xtermInput = document.createElement('textarea');
			xtermInput.className = 'xterm-helper-textarea';
			document.body.appendChild(xtermInput);
			xtermInput.focus();

			act(() => {
				xtermInput.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: '[',
						code: 'Digit5',
						altKey: true,
						bubbles: true,
						cancelable: true,
					})
				);
			});

			expect(mockCyclePane).not.toHaveBeenCalled();
			xtermInput.remove();

			// Positive control: with an active tiled group and real matcher, a
			// non-editable target still cycles the pane on Alt+[.
			const nonEditable = document.createElement('div');
			document.body.appendChild(nonEditable);
			act(() => {
				nonEditable.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: '[',
						code: 'BracketLeft',
						altKey: true,
						bubbles: true,
						cancelable: true,
					})
				);
			});

			expect(mockCyclePane).toHaveBeenCalledWith('prev');
			nonEditable.remove();
		});
	});

	describe('terminal focus recovery does not intercept group chat input', () => {
		it('should not preventDefault on regular keystrokes in group chat even when session is in terminal mode', () => {
			const mockFocusActiveTerminal = vi.fn();

			pressKey(
				{ key: 'a' },
				{
					activeSessionId: 'test-session',
					activeSession: {
						id: 'test-session',
						name: 'Test',
						inputMode: 'terminal',
						activeTerminalTabId: 'term-1',
					},
					activeGroupChatId: 'group-1',
					mainPanelRef: { current: { focusActiveTerminal: mockFocusActiveTerminal } },
				}
			);

			// Terminal focus recovery should NOT fire when group chat is active
			expect(mockFocusActiveTerminal).not.toHaveBeenCalled();
		});

		it('should not intercept Backspace in group chat when session is in terminal mode', () => {
			const mockFocusActiveTerminal = vi.fn();

			pressKey(
				{ key: 'Backspace' },
				{
					activeSessionId: 'test-session',
					activeSession: {
						id: 'test-session',
						name: 'Test',
						inputMode: 'terminal',
						activeTerminalTabId: 'term-1',
					},
					activeGroupChatId: 'group-1',
					mainPanelRef: { current: { focusActiveTerminal: mockFocusActiveTerminal } },
				}
			);

			expect(mockFocusActiveTerminal).not.toHaveBeenCalled();
		});

		it('should not intercept Ctrl+key in group chat when session is in terminal mode (macOS)', () => {
			const mockFocusActiveTerminal = vi.fn();

			pressKey(
				{ key: 'c', ctrlKey: true },
				{
					activeSessionId: 'test-session',
					activeSession: {
						id: 'test-session',
						name: 'Test',
						inputMode: 'terminal',
						activeTerminalTabId: 'term-1',
					},
					activeGroupChatId: 'group-1',
					mainPanelRef: { current: { focusActiveTerminal: mockFocusActiveTerminal } },
				}
			);

			// Ctrl handler should NOT fire when group chat is active
			expect(mockFocusActiveTerminal).not.toHaveBeenCalled();
		});
	});

	describe('macOS Ctrl text-editing chords', () => {
		function pressCtrlK(target: HTMLElement) {
			const { result } = renderHook(() => useMainKeyboardHandler());
			const isShortcut = vi.fn().mockReturnValue(false);
			result.current.keyboardHandlerRef.current = createMockContext({ isShortcut });
			document.body.appendChild(target);
			act(() => {
				target.dispatchEvent(
					new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true })
				);
			});
			target.remove();
			return isShortcut;
		}

		it('never reach shortcut matching from a text field', () => {
			expect(pressCtrlK(document.createElement('textarea'))).not.toHaveBeenCalled();
		});

		it('still reach shortcut matching when no text field has focus', () => {
			expect(pressCtrlK(document.createElement('div'))).toHaveBeenCalled();
		});
	});

	describe('terminal focus recovery forwards lost terminal keys', () => {
		it('keeps navigation in the focused sidebar while the agent is in terminal mode', () => {
			const focusActiveTerminal = vi.fn();
			const handleSidebarNavigation = vi.fn().mockReturnValue(true);
			const { event } = pressKey(
				{ key: 'ArrowDown', cancelable: true },
				{
					activeSessionId: 'test-session',
					activeSession: {
						id: 'test-session',
						name: 'Test',
						inputMode: 'terminal',
						activeTerminalTabId: 'term-1',
					},
					activeFocus: 'sidebar',
					handleSidebarNavigation,
					mainPanelRef: { current: { focusActiveTerminal } },
				}
			);

			expect(handleSidebarNavigation).toHaveBeenCalledWith(event);
			expect(focusActiveTerminal).not.toHaveBeenCalled();
		});

		it('should refocus and consume ArrowUp without synthesizing PTY sequences', () => {
			const mockFocusActiveTerminal = vi.fn();

			const { preventDefaultSpy } = pressKey(
				{ key: 'ArrowUp', cancelable: true },
				{
					activeSessionId: 'test-session',
					activeSession: {
						id: 'test-session',
						name: 'Test',
						inputMode: 'terminal',
						activeTerminalTabId: 'term-1',
					},
					mainPanelRef: { current: { focusActiveTerminal: mockFocusActiveTerminal } },
				}
			);

			expect(mockFocusActiveTerminal).toHaveBeenCalled();
			expect(preventDefaultSpy).toHaveBeenCalled();
			expect((window as any).maestro.process.write).not.toHaveBeenCalled();
		});

		it('should not forward keys when typing in an editable input', () => {
			const mockFocusActiveTerminal = vi.fn();

			mountKeyboard({
				activeSessionId: 'test-session',
				activeSession: {
					id: 'test-session',
					name: 'Test',
					inputMode: 'terminal',
					activeTerminalTabId: 'term-1',
				},
				mainPanelRef: { current: { focusActiveTerminal: mockFocusActiveTerminal } },
			});

			const input = document.createElement('input');
			document.body.appendChild(input);
			input.focus();
			const event = new KeyboardEvent('keydown', {
				key: 'ArrowUp',
				bubbles: true,
				cancelable: true,
			});

			act(() => {
				input.dispatchEvent(event);
			});

			expect(mockFocusActiveTerminal).not.toHaveBeenCalled();
			expect((window as any).maestro.process.write).not.toHaveBeenCalled();
			input.remove();
		});
	});

	it('opens Quick Actions to link a station even with no agent rows', () => {
		const setQuickActionOpen = vi.fn();
		const previousHosting = useSettingsStore.getState().federationHostedAgents;
		useSettingsStore.setState({ federationHostedAgents: true });
		mountKeyboard({
			sessions: [],
			activeFocus: 'sidebar',
			isShortcut: (event: KeyboardEvent, actionId: string) =>
				actionId === 'quickAction' && event.metaKey && event.key === 'k',
			setQuickActionOpen,
		});
		try {
			act(() => {
				window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', metaKey: true }));
			});
			expect(setQuickActionOpen).toHaveBeenCalledWith(true, 'main');
		} finally {
			useSettingsStore.setState({ federationHostedAgents: previousHosting });
		}
	});

	describe('browser tab shortcut IPC forwarding', () => {
		const setupBrowserIpc = () => {
			let ipcCallback: ((input: Record<string, unknown>) => void) | null = null;
			(window as any).maestro = {
				...(window as any).maestro,
				app: {
					...((window as any).maestro?.app ?? {}),
					onBrowserTabShortcutKey: (cb: (input: Record<string, unknown>) => void) => {
						ipcCallback = cb;
						return () => {
							ipcCallback = null;
						};
					},
				},
			};
			const fire = (input: Record<string, unknown>) => {
				act(() => {
					ipcCallback!({ control: false, alt: false, shift: false, meta: true, ...input });
				});
			};
			const fireCapturingWindowKeys = (input: Record<string, unknown>) => {
				const dispatched: KeyboardEvent[] = [];
				const listener = (e: Event) => dispatched.push(e as KeyboardEvent);
				originalAddEventListener.call(window, 'keydown', listener);
				try {
					fire(input);
				} finally {
					originalRemoveEventListener.call(window, 'keydown', listener);
				}
				return dispatched;
			};
			return { getCallback: () => ipcCallback, fire, fireCapturingWindowKeys };
		};

		it('dispatches a keydown event on the window when IPC shortcut arrives', () => {
			const ipc = setupBrowserIpc();
			renderHook(() => useMainKeyboardHandler());
			expect(ipc.getCallback()).not.toBeNull();

			const dispatched = ipc.fireCapturingWindowKeys({
				key: ']',
				code: 'BracketRight',
				shift: true,
			});
			expect(dispatched.find((e) => e.key === ']' && e.metaKey && e.shiftKey)).toBeDefined();
		});

		it('blurs the active webview element before dispatching', () => {
			const ipc = setupBrowserIpc();
			renderHook(() => useMainKeyboardHandler());

			const fakeWebview = document.createElement('webview');
			fakeWebview.tabIndex = 0;
			const blurSpy = vi.spyOn(fakeWebview, 'blur');
			document.body.appendChild(fakeWebview);
			fakeWebview.focus();
			expect(document.activeElement).toBe(fakeWebview);

			ipc.fire({ key: '[', code: 'BracketLeft', shift: true });

			expect(blurSpy).toHaveBeenCalled();
			fakeWebview.remove();
		});

		it('unsubscribes from IPC on unmount', () => {
			const ipc = setupBrowserIpc();
			const { unmount } = renderHook(() => useMainKeyboardHandler());
			expect(ipc.getCallback()).not.toBeNull();

			unmount();
			expect(ipc.getCallback()).toBeNull();
		});

		it('routes forwarded Cmd+L to focusBrowserAddressBar without re-dispatching', () => {
			const ipc = setupBrowserIpc();
			const focusBrowserAddressBar = vi.fn();
			const openBrowserFind = vi.fn();
			mountKeyboard({
				activeSession: { id: 's1', activeBrowserTabId: 'b1' },
				isTabShortcut: matchShortcut('focusBrowserAddress'),
				mainPanelRef: { current: { focusBrowserAddressBar, openBrowserFind } },
			});

			const dispatched = ipc.fireCapturingWindowKeys({ key: 'l', code: 'KeyL' });

			expect(focusBrowserAddressBar).toHaveBeenCalledTimes(1);
			expect(openBrowserFind).not.toHaveBeenCalled();
			expect(dispatched.find((e) => e.key === 'l' && e.metaKey)).toBeUndefined();
		});

		it('routes forwarded Cmd+Shift+C to Design Mode and counts it for mastery', () => {
			const ipc = setupBrowserIpc();
			const toggleBrowserDesignMode = vi.fn();
			const recordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
			mountKeyboard({
				activeSession: { id: 's1', activeBrowserTabId: 'b1' },
				isTabShortcut: matchShortcut('toggleBrowserDesignMode'),
				mainPanelRef: { current: { toggleBrowserDesignMode } },
				recordShortcutUsage,
			});

			ipc.fire({ key: 'C', code: 'KeyC', shift: true });

			expect(toggleBrowserDesignMode).toHaveBeenCalledTimes(1);
			expect(recordShortcutUsage).toHaveBeenCalledWith('toggleBrowserDesignMode');
		});

		it('Cmd+Shift+C toggles Design Mode only while a browser tab is showing', () => {
			const toggleBrowserDesignMode = vi.fn();
			const recordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
			const baseCtx = {
				isTabShortcut: matchShortcut('toggleBrowserDesignMode'),
				mainPanelRef: { current: { toggleBrowserDesignMode } },
				recordShortcutUsage,
			};
			const { result } = mountKeyboard({
				...baseCtx,
				activeSession: { id: 's1', activeBrowserTabId: 'b1', inputMode: 'ai' },
			});
			dispatchKey({ key: 'C', metaKey: true, shiftKey: true });
			expect(toggleBrowserDesignMode).toHaveBeenCalledTimes(1);
			expect(recordShortcutUsage).toHaveBeenCalledWith('toggleBrowserDesignMode');

			result.current.keyboardHandlerRef.current = createMockContext({
				...baseCtx,
				activeSession: { id: 's1', activeBrowserTabId: null, inputMode: 'ai' },
			});
			dispatchKey({ key: 'C', metaKey: true, shiftKey: true });
			expect(toggleBrowserDesignMode).toHaveBeenCalledTimes(1);
		});

		it('routes forwarded Cmd+Left and Cmd+Right to browserBack/browserForward', () => {
			const ipc = setupBrowserIpc();
			const browserBack = vi.fn();
			const browserForward = vi.fn();
			const openBrowserFind = vi.fn();
			const focusBrowserAddressBar = vi.fn();
			mountKeyboard({
				activeSession: { id: 's1', activeBrowserTabId: 'b1' },
				mainPanelRef: {
					current: { focusBrowserAddressBar, openBrowserFind, browserBack, browserForward },
				},
			});

			ipc.fire({ key: 'ArrowLeft', code: 'ArrowLeft' });
			ipc.fire({ key: 'ArrowRight', code: 'ArrowRight' });

			expect(browserBack).toHaveBeenCalledTimes(1);
			expect(browserForward).toHaveBeenCalledTimes(1);
			expect(openBrowserFind).not.toHaveBeenCalled();
			expect(focusBrowserAddressBar).not.toHaveBeenCalled();
		});

		it('window Cmd+Left navigates browser back, but only when not in an input', () => {
			const browserBack = vi.fn();
			const browserForward = vi.fn();
			pressKey(
				{ key: 'ArrowLeft', metaKey: true, cancelable: true },
				{
					activeSessionId: 's1',
					activeSession: { id: 's1', activeBrowserTabId: 'b1' },
					mainPanelRef: { current: { browserBack, browserForward } },
				}
			);
			expect(browserBack).toHaveBeenCalledTimes(1);

			// Focused on an HTMLInputElement - must NOT navigate
			const input = document.createElement('input');
			document.body.appendChild(input);
			input.focus();
			act(() => {
				input.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: 'ArrowLeft',
						metaKey: true,
						bubbles: true,
						cancelable: true,
					})
				);
			});
			expect(browserBack).toHaveBeenCalledTimes(1);
			input.remove();

			dispatchKey({ key: 'ArrowRight', metaKey: true, cancelable: true });
			expect(browserForward).toHaveBeenCalledTimes(1);
		});

		it('routes forwarded Cmd+F to openBrowserFind', () => {
			const ipc = setupBrowserIpc();
			const openBrowserFind = vi.fn();
			const focusBrowserAddressBar = vi.fn();
			mountKeyboard({
				activeSession: { id: 's1', activeBrowserTabId: 'b1' },
				mainPanelRef: { current: { focusBrowserAddressBar, openBrowserFind } },
			});

			const dispatched = ipc.fireCapturingWindowKeys({ key: 'f', code: 'KeyF' });

			expect(openBrowserFind).toHaveBeenCalledTimes(1);
			expect(focusBrowserAddressBar).not.toHaveBeenCalled();
			expect(dispatched.find((e) => e.key === 'f' && e.metaKey)).toBeUndefined();
		});

		it('routes forwarded Cmd+Shift+, to handleNavBack without re-dispatching', () => {
			const ipc = setupBrowserIpc();
			const handleNavBack = vi.fn();
			const handleNavForward = vi.fn();
			mountKeyboard({
				activeSession: { id: 's1', activeBrowserTabId: 'b1' },
				isShortcut: matchShortcut('navBack'),
				handleNavBack,
				handleNavForward,
			});

			const dispatched = ipc.fireCapturingWindowKeys({ key: '<', code: 'Comma', shift: true });

			expect(handleNavBack).toHaveBeenCalledTimes(1);
			expect(handleNavForward).not.toHaveBeenCalled();
			expect(dispatched.find((e) => (e.key === '<' || e.key === ',') && e.metaKey)).toBeUndefined();
		});

		it('routes forwarded Cmd+Shift+. to handleNavForward without re-dispatching', () => {
			const ipc = setupBrowserIpc();
			const handleNavBack = vi.fn();
			const handleNavForward = vi.fn();
			mountKeyboard({
				activeSession: { id: 's1', activeBrowserTabId: 'b1' },
				isShortcut: matchShortcut('navForward'),
				handleNavBack,
				handleNavForward,
			});

			ipc.fire({ key: '>', code: 'Period', shift: true });

			expect(handleNavForward).toHaveBeenCalledTimes(1);
			expect(handleNavBack).not.toHaveBeenCalled();
		});
	});

	describe('output search find bar (Cmd+F refocus)', () => {
		let searchInput: HTMLInputElement;

		// Output search is scoped per agent+AI-tab; pin an active agent so the
		// handler's isActiveOutputSearchOpen() resolves to this window's slot.
		const SEARCH_KEY = 'kbd-sess::kbd-tab';

		beforeEach(() => {
			useSessionStore.setState({
				sessions: [{ id: 'kbd-sess', activeTabId: 'kbd-tab' }],
				activeSessionId: 'kbd-sess',
			} as any);
			// Mount a stand-in for the find bar's input so the handler's
			// querySelector('[data-output-search-input]') focus target exists
			// (shared by AI TerminalOutput and group chat).
			const container = document.createElement('div');
			container.className = 'terminal-output';
			searchInput = document.createElement('input');
			searchInput.setAttribute('data-output-search-input', '');
			container.appendChild(searchInput);
			document.body.appendChild(container);
			searchInput.blur();
		});

		afterEach(() => {
			useUIStore.getState().setOutputSearchOpen(SEARCH_KEY, false);
			searchInput.parentElement?.remove();
		});

		it('refocuses the find input on Cmd+F while output search is open', () => {
			useUIStore.getState().setOutputSearchOpen(SEARCH_KEY, true);

			const { preventDefaultSpy } = pressKey({ key: 'f', metaKey: true });

			expect(preventDefaultSpy).toHaveBeenCalled();
			expect(document.activeElement).toBe(searchInput);
		});

		it('does not steal Cmd+F back to Find when the Right Bar is focused', () => {
			useUIStore.getState().setOutputSearchOpen(SEARCH_KEY, true);
			const setFileTreeFilterOpen = vi.fn();

			pressKey(
				{ key: 'f', metaKey: true },
				{
					// Find overlay is registered while the bar is open.
					hasOpenLayers: () => true,
					activeFocus: 'right',
					activeRightTab: 'files',
					fileTreeFilterOpen: false,
					setFileTreeFilterOpen,
					fileTreeFilterInputRef: { current: null },
				}
			);

			expect(document.activeElement).not.toBe(searchInput);
			expect(setFileTreeFilterOpen).toHaveBeenCalledWith(true);
		});

		it('does not steal Cmd+F back to Find when the Left Bar is focused', () => {
			useUIStore.getState().setOutputSearchOpen(SEARCH_KEY, true);

			pressKey(
				{ key: 'f', metaKey: true },
				{
					hasOpenLayers: () => true,
					activeFocus: 'sidebar',
				}
			);

			expect(document.activeElement).not.toBe(searchInput);
		});

		it('does not steal Cmd+F focus when output search is closed', () => {
			useUIStore.getState().setOutputSearchOpen(SEARCH_KEY, false);

			pressKey({ key: 'f', metaKey: true });

			// The refocus path is gated on outputSearchOpen, so the find input
			// must not be focused when the bar is closed.
			expect(document.activeElement).not.toBe(searchInput);
		});

		it('ignores Cmd+Shift+F so it does not hijack other shortcuts', () => {
			useUIStore.getState().setOutputSearchOpen(SEARCH_KEY, true);

			pressKey({ key: 'f', metaKey: true, shiftKey: true });

			// Refocus is plain Cmd+F only; the shift variant must not be captured.
			expect(document.activeElement).not.toBe(searchInput);
		});
	});

	describe('agentSettings shortcut (Cmd+Opt+,)', () => {
		it('opens the moderator settings modal when a group chat is active', () => {
			const openModalSpy = vi
				.spyOn(useModalStore.getState(), 'openModal')
				.mockImplementation(() => {});
			const mockSetEditAgentSession = vi.fn();

			const { preventDefaultSpy } = pressKey(
				{ key: ',', metaKey: true, altKey: true },
				{
					isShortcut: matchShortcut('agentSettings'),
					activeGroupChatId: 'group-1',
					activeSession: { id: 'session-1', name: 'Test' },
					setEditAgentSession: mockSetEditAgentSession,
				}
			);

			expect(openModalSpy).toHaveBeenCalledWith('editGroupChat', { groupChatId: 'group-1' });
			expect(mockSetEditAgentSession).not.toHaveBeenCalled();
			expect(preventDefaultSpy).toHaveBeenCalled();

			openModalSpy.mockRestore();
		});

		it('opens agent settings for the active session when no group chat is active', () => {
			const openModalSpy = vi
				.spyOn(useModalStore.getState(), 'openModal')
				.mockImplementation(() => {});
			const mockSetEditAgentSession = vi.fn();
			const activeSession = { id: 'session-1', name: 'Test' };

			pressKey(
				{ key: ',', metaKey: true, altKey: true },
				{
					isShortcut: matchShortcut('agentSettings'),
					activeSession,
					setEditAgentSession: mockSetEditAgentSession,
				}
			);

			expect(mockSetEditAgentSession).toHaveBeenCalledWith(activeSession);
			expect(openModalSpy).not.toHaveBeenCalledWith('editGroupChat', expect.anything());

			openModalSpy.mockRestore();
		});
	});

	describe('Search (Opt+Cmd+F, shortcut id recall)', () => {
		const dispatchOptCmdF = () =>
			// macOS rewrites Alt+F
			dispatchKey({ key: 'ƒ', code: 'KeyF', altKey: true, metaKey: true });

		afterEach(() => {
			useModalStore.getState().closeModal('recall');
		});

		it('opens Search with every Encore Feature off: it is built in', () => {
			mountKeyboard({
				activeSession: undefined,
				encoreFeatures: {},
				isShortcut: matchShortcut('recall'),
			});

			dispatchOptCmdF();
			expect(useModalStore.getState().isOpen('recall')).toBe(true);
		});

		it('opens Search from a group chat too', () => {
			mountKeyboard({
				activeGroupChatId: 'gc1',
				isShortcut: matchShortcut('recall'),
			});

			dispatchOptCmdF();
			expect(useModalStore.getState().isOpen('recall')).toBe(true);
		});
	});

	describe('group chat Cmd+F vs Opt+Cmd+F', () => {
		const GROUP_ID = 'gc-find';
		const SEARCH_KEY = groupChatOutputSearchKey(GROUP_ID);

		afterEach(() => {
			useUIStore.getState().setOutputSearchOpen(SEARCH_KEY, false);
			useModalStore.getState().closeModal('recall');
		});

		it('opens group Find on Cmd+F', () => {
			pressKey(
				{ key: 'f', metaKey: true },
				{
					activeGroupChatId: GROUP_ID,
					activeFocus: 'main',
					isShortcut: () => false,
				}
			);

			expect(useUIStore.getState().outputSearchByKey[SEARCH_KEY]?.open).toBe(true);
		});

		it('does not open group Find on Opt+Cmd+F', () => {
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				activeGroupChatId: GROUP_ID,
				activeFocus: 'main',
				isShortcut: matchShortcut('recall'),
			});

			dispatchKey({ key: 'f', code: 'KeyF', altKey: true, metaKey: true });

			expect(useUIStore.getState().outputSearchByKey[SEARCH_KEY]?.open).toBeFalsy();
		});
	});
});

/**
 * Cmd+Shift+E - "Edit Last Queued Message".
 *
 * The defect these cover: the handler used to read the session snapshot that
 * `ctx` captured during the last App render. The pencil on a queued row reads
 * live props, so whenever that snapshot lagged the store the shortcut reported
 * "no queued message" while a queued card was on screen and clickable. The
 * handler now reads the session store at keypress time.
 */
describe('useMainKeyboardHandler - editLastQueuedMessage', () => {
	const TAB_A = 'tab-a';
	const TAB_B = 'tab-b';

	function session(overrides: Record<string, unknown> = {}) {
		return {
			id: 'agent-1',
			name: 'Maestro',
			activeTabId: TAB_A,
			activeFileTabId: null,
			activeTerminalTabId: null,
			activeBrowserTabId: null,
			inputMode: 'ai',
			aiTabs: [{ id: TAB_A }, { id: TAB_B }],
			executionQueue: [],
			...overrides,
		} as any;
	}

	function queued(overrides: Record<string, unknown> = {}) {
		return {
			id: 'q1',
			timestamp: 1,
			tabId: TAB_A,
			type: 'message',
			text: 'still not fixed',
			...overrides,
		} as any;
	}

	function press(ctxOverrides: Record<string, unknown>) {
		// These tests turn on the ctx snapshot DISAGREEING with the store, which is
		// the defect being covered. `createMockContext` mirrors whatever
		// `activeSession` it is handed back into the session store, so capture what
		// the test seeded and restore it after the context is built - otherwise the
		// helper would quietly make the two agree again and the stale-snapshot case
		// could never fail.
		const seeded = useSessionStore.getState();
		const { result } = renderHook(() => useMainKeyboardHandler());
		result.current.keyboardHandlerRef.current = createMockContext({
			isShortcut: matchShortcut('editLastQueuedMessage'),
			...ctxOverrides,
		});
		useSessionStore.setState({
			sessions: seeded.sessions,
			activeSessionId: seeded.activeSessionId,
		} as never);
		dispatchKey({ key: 'E', metaKey: true, shiftKey: true });
	}

	beforeEach(() => {
		useUIStore.getState().setEditingQueuedItemId(null);
	});

	afterEach(() => {
		useUIStore.getState().setEditingQueuedItemId(null);
		useSessionStore.setState({ sessions: [], activeSessionId: null } as any);
	});

	const seedQueue = (executionQueue: unknown[]) => {
		useSessionStore.setState({
			sessions: [session({ executionQueue })],
			activeSessionId: 'agent-1',
		} as any);
	};

	it.each<[string, unknown[], unknown[], string | null, string?]>([
		['opens the queued message even when the ctx snapshot is stale', [queued()], [], 'q1'],
		[
			'falls back to a message queued on another tab and switches to it',
			[queued({ id: 'q-other', tabId: TAB_B })],
			[queued({ id: 'q-other', tabId: TAB_B })],
			'q-other',
			TAB_B,
		],
		[
			'prefers the message on the tab already on screen',
			[
				queued({ id: 'q-active', tabId: TAB_A, timestamp: 1 }),
				queued({ id: 'q-other', tabId: TAB_B, timestamp: 2 }),
			],
			[],
			'q-active',
		],
		[
			'does not open anything when only commands are queued',
			[queued({ id: 'c1', type: 'command', text: '' })],
			[],
			null,
		],
		[
			'still finds the message when its tab is no longer open',
			[queued({ id: 'q-orphan', tabId: 'tab-gone' })],
			[queued({ id: 'q-orphan', tabId: 'tab-gone' })],
			'q-orphan',
		],
	])('%s', (_label, storeQueue, ctxQueue, expectedEditId, expectedTabId) => {
		seedQueue(storeQueue);
		press({ activeSession: session({ executionQueue: ctxQueue }) });
		expect(useUIStore.getState().editingQueuedItemId).toBe(expectedEditId);
		if (expectedTabId) {
			expect(useSessionStore.getState().sessions[0].activeTabId).toBe(expectedTabId);
		}
	});

	it('opens queued message and counts as used outside a group chat', () => {
		const item = queued();
		seedQueue([item]);
		const mockRecordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
		press({
			activeSession: session({ executionQueue: [item] }),
			recordShortcutUsage: mockRecordShortcutUsage,
		});
		expect(useUIStore.getState().editingQueuedItemId).toBe('q1');
		expect(mockRecordShortcutUsage).toHaveBeenCalledWith('editLastQueuedMessage');
	});

	it("opens the room's newest queued message inside a group chat room, never the agent's", () => {
		const item = queued();
		seedQueue([item]);
		useGroupChatStore.setState({
			activeGroupChatId: 'chat-1',
			groupChatQueues: {
				'chat-1': { items: [{ id: 'room-item', timestamp: 1, text: 'hi' }], paused: false },
			},
		} as any);
		const mockRecordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
		try {
			press({
				activeSession: session({ executionQueue: [item] }),
				activeGroupChatId: 'chat-1',
				recordShortcutUsage: mockRecordShortcutUsage,
			});
			expect(useUIStore.getState().editingQueuedItemId).toBe('room-item');
			expect(mockRecordShortcutUsage).toHaveBeenCalled();
		} finally {
			useGroupChatStore.setState({ activeGroupChatId: null, groupChatQueues: {} } as any);
		}
	});
});

describe('useMainKeyboardHandler - openPromptComposer', () => {
	function press(ctxOverrides: Record<string, unknown>) {
		pressKey(
			{ key: 'P', metaKey: true, shiftKey: true },
			{
				isShortcut: matchShortcut('openPromptComposer'),
				...ctxOverrides,
			}
		);
	}

	beforeEach(() => {
		useModalStore.setState({ modals: new Map() });
	});

	afterEach(() => {
		useModalStore.setState({ modals: new Map() });
	});

	it('opens the composer for an agent in AI mode', () => {
		press({ activeSession: { id: 'agent-1', inputMode: 'ai' } });

		expect(useModalStore.getState().isOpen('promptComposer')).toBe(true);
	});

	it('opens the composer in a group chat even when the last agent was in terminal mode', () => {
		// A room has no inputMode of its own - activeSession still points at the
		// agent selected before the room was opened, so gating on that alone made
		// the hotkey silently die in group chat.
		press({
			activeGroupChatId: 'chat-1',
			activeSession: { id: 'agent-1', inputMode: 'terminal' },
		});

		expect(useModalStore.getState().isOpen('promptComposer')).toBe(true);
	});

	it('stays closed for an agent in terminal mode with no room open', () => {
		press({ activeSession: { id: 'agent-1', inputMode: 'terminal' } });

		expect(useModalStore.getState().isOpen('promptComposer')).toBe(false);
	});
});

// =====================================================================});

// Group chat Right Bar: Cmd+Shift+[ / Cmd+Shift+]
// =====================================================================});

/**
 * Inside a room, Toggle Tab Unread flips the room's own Left Bar dot.
 */
describe('group chat unread toggle', () => {
	// Mounts ONE handler and returns a press function, so a second press does
	// not land on a second live listener (which would toggle twice).
	const mountToggleUnread = (overrides: Record<string, unknown>) => {
		const toggleTabUnread = vi.fn();
		mountKeyboard({
			isTabShortcut: matchShortcut('toggleTabUnread'),
			activeSessionId: 'agent-1',
			activeSession: { id: 'agent-1', name: 'Agent', inputMode: 'ai' },
			toggleTabUnread,
			...overrides,
		});
		const press = () => dispatchKey({ key: 'u', metaKey: true, shiftKey: true, cancelable: true });
		return { press, toggleTabUnread };
	};

	beforeEach(() => {
		useGroupChatStore.setState({ unreadGroupChatIds: new Set() } as never);
	});

	it('marks the open room unread, then read again, without touching the agent tab', () => {
		const { press, toggleTabUnread } = mountToggleUnread({ activeGroupChatId: 'chat-1' });
		press();
		expect(useGroupChatStore.getState().unreadGroupChatIds.has('chat-1')).toBe(true);
		expect(toggleTabUnread).not.toHaveBeenCalled();

		press();
		expect(useGroupChatStore.getState().unreadGroupChatIds.has('chat-1')).toBe(false);
	});

	it('leaves the chord to the agent tab when no room is open', () => {
		const { press, toggleTabUnread } = mountToggleUnread({ activeGroupChatId: null });
		press();
		expect(toggleTabUnread).toHaveBeenCalled();
		expect(useGroupChatStore.getState().unreadGroupChatIds.size).toBe(0);
	});
});

/**
 * A group chat has no AI tabs, so the tab-cycling chord is dead there. It walks
 * the Right Bar's two panels instead - the only two views a room has.
 */
describe('group chat right panel cycling', () => {
	const pressTabCycle = (shortcutId: 'nextTab' | 'prevTab', overrides: Record<string, unknown>) => {
		// The store is what the app itself reads back to persist the choice, so it
		// has to agree with the context object the handler is gated on.
		useGroupChatStore.setState({
			activeGroupChatId: (overrides.activeGroupChatId as string | null) ?? null,
		} as never);
		pressKey(
			{
				key: shortcutId === 'nextTab' ? ']' : '[',
				metaKey: true,
				shiftKey: true,
				cancelable: true,
			},
			{
				isTabShortcut: (_e: KeyboardEvent, actionId: string) => actionId === shortcutId,
				activeSessionId: 'agent-1',
				activeSession: { id: 'agent-1', name: 'Agent', inputMode: 'ai' },
				...overrides,
			}
		);
	};

	beforeEach(() => {
		useGroupChatStore.setState({ groupChatRightTab: 'participants' } as never);
		useUIStore.setState({ rightPanelOpen: true } as never);
	});

	it('switches Participants -> History on Cmd+Shift+]', () => {
		pressTabCycle('nextTab', { activeGroupChatId: 'chat-1' });

		expect(useGroupChatStore.getState().groupChatRightTab).toBe('history');
	});

	it('switches back on Cmd+Shift+[ - two panels, so either direction flips', () => {
		useGroupChatStore.setState({ groupChatRightTab: 'history' } as never);

		pressTabCycle('prevTab', { activeGroupChatId: 'chat-1' });

		expect(useGroupChatStore.getState().groupChatRightTab).toBe('participants');
	});

	it('remembers the panel for that chat', () => {
		pressTabCycle('nextTab', { activeGroupChatId: 'chat-1' });

		expect(window.maestro.settings.set).toHaveBeenCalledWith('groupChatRightTab:chat-1', 'history');
	});

	it('moves focus with the panel, so it answers the arrows straight away', () => {
		const setActiveFocus = vi.fn();

		pressTabCycle('nextTab', { activeGroupChatId: 'chat-1', setActiveFocus });

		expect(setActiveFocus).toHaveBeenCalledWith('right');
	});

	it('opens the Right Bar when it is closed - a hidden switch reads as a dead key', () => {
		useUIStore.setState({ rightPanelOpen: false } as never);

		pressTabCycle('nextTab', { activeGroupChatId: 'chat-1' });

		expect(useUIStore.getState().rightPanelOpen).toBe(true);
		expect(useGroupChatStore.getState().groupChatRightTab).toBe('history');
	});

	it('leaves the chord to the agent tabs when no room is open', () => {
		const navigateToNextUnifiedTab = vi.fn().mockReturnValue(null);

		pressTabCycle('nextTab', {
			setSessions: vi.fn((updater: unknown) =>
				typeof updater === 'function'
					? (updater as (p: unknown[]) => unknown)([{ id: 'agent-1' }])
					: undefined
			),
			navigateToNextUnifiedTab,
		});

		expect(navigateToNextUnifiedTab).toHaveBeenCalled();
		expect(useGroupChatStore.getState().groupChatRightTab).toBe('participants');
	});
});

/**
 * Switching between full-window destination surfaces by hotkey.
 *
 * The modal guard blocks most shortcuts while a modal is up. It used to consult
 * a hardcoded chord test (Alt+Cmd plus l/p/u/s), which allowlisted exactly
 * three destinations - so Director's Notes -> Usage Dashboard worked and the
 * way back did nothing.
 */
describe('useMainKeyboardHandler - destination surface switching', () => {
	const originalAddEventListener = window.addEventListener;
	const originalRemoveEventListener = window.removeEventListener;

	afterEach(() => {
		window.addEventListener = originalAddEventListener;
		window.removeEventListener = originalRemoveEventListener;
	});

	/** Bind `shortcutId` to `chord` and press it, with or without a modal up. */
	function pressShortcut(
		shortcutId: string,
		chord: KeyboardEventInit,
		extra: Record<string, unknown> = {},
		modalOpen = true
	) {
		const matches = (e: KeyboardEvent) =>
			!!e.metaKey === !!chord.metaKey &&
			!!e.shiftKey === !!chord.shiftKey &&
			!!e.altKey === !!chord.altKey &&
			e.key === chord.key;

		mountKeyboard({
			hasOpenLayers: () => modalOpen,
			hasOpenModal: () => modalOpen,
			isShortcut: (e: KeyboardEvent, actionId: string) => actionId === shortcutId && matches(e),
			encoreFeatures: { usageStats: true, directorNotes: true, symphony: true, maestroCue: true },
			sessions: [{ id: 'test' }],
			...extra,
		});

		act(() => {
			window.dispatchEvent(new KeyboardEvent('keydown', { ...chord, bubbles: true }));
		});
	}

	it("opens Director's Notes from an open modal (the direction that was dead)", () => {
		const setDirectorNotesOpen = vi.fn();
		pressShortcut(
			'directorNotes',
			{ key: 'o', metaKey: true, shiftKey: true },
			{ setDirectorNotesOpen }
		);

		expect(setDirectorNotesOpen).toHaveBeenCalledWith(true);
	});

	describe('Computer History (a Ctrl+Cmd chord)', () => {
		const withHistory = { usageStats: true, computerHistory: true };

		afterEach(() => {
			useModalStore.getState().closeModal('computerHistory');
		});

		it('opens on Ctrl+Cmd+H', () => {
			// Both matchers accept the full chord; the folded one is what lets it
			// through the open-modal guard as a destination shortcut.
			pressShortcut(
				'computerHistory',
				{ key: 'h', metaKey: true, ctrlKey: true },
				{
					encoreFeatures: withHistory,
					isPaneShortcut: matchShortcut('computerHistory'),
				}
			);

			expect(useModalStore.getState().isOpen('computerHistory')).toBe(true);
		});

		it('does not open on plain Cmd+H, which the general matcher would accept', () => {
			// isShortcut folds Ctrl and Cmd into one modifier, so it reports this
			// binding as matched on a bare Cmd+H (macOS Hide) or Ctrl+H.
			pressShortcut(
				'computerHistory',
				{ key: 'h', metaKey: true },
				{ encoreFeatures: withHistory, isPaneShortcut: () => false }
			);

			expect(useModalStore.getState().isOpen('computerHistory')).toBe(false);
		});
	});

	it('still opens the Usage Dashboard from an open modal', () => {
		const setUsageDashboardOpen = vi.fn();
		pressShortcut(
			'usageDashboard',
			{ key: 'u', metaKey: true, altKey: true },
			{ setUsageDashboardOpen }
		);

		expect(setUsageDashboardOpen).toHaveBeenCalledWith(true);
	});

	it('opens Symphony from an open modal', () => {
		const setSymphonyModalOpen = vi.fn();
		pressShortcut(
			'openSymphony',
			{ key: 'y', metaKey: true, altKey: true },
			{ setSymphonyModalOpen }
		);

		expect(setSymphonyModalOpen).toHaveBeenCalledWith(true);
	});

	it('opens Maestro Cue from an open modal', () => {
		const setCueModalOpen = vi.fn();
		pressShortcut('openCue', { key: 'q', altKey: true }, { setCueModalOpen });

		expect(setCueModalOpen).toHaveBeenCalledWith(true);
	});

	it('honors a REBOUND destination shortcut', () => {
		// The old chord test could only ever recognize the factory keys, so
		// rebinding a surface silently removed it from the guard.
		const setDirectorNotesOpen = vi.fn();
		pressShortcut('directorNotes', { key: 'F9' }, { setDirectorNotesOpen });

		expect(setDirectorNotesOpen).toHaveBeenCalledWith(true);
	});

	it('still blocks a non-destination shortcut while a modal is open', () => {
		const chord = { key: 'b', metaKey: true, shiftKey: true };

		// Positive control: with nothing open, the same press reaches its branch.
		// Without this the assertion below would pass even if the chord never
		// matched anything.
		const reachedWithNoModal = vi.fn();
		pressShortcut(
			'openBatchRunner',
			chord,
			{ handleOpenBatchRunner: reachedWithNoModal, activeSession: { id: 'test' } },
			false
		);
		expect(reachedWithNoModal).toHaveBeenCalled();

		const blockedWithModal = vi.fn();
		pressShortcut('openBatchRunner', chord, {
			handleOpenBatchRunner: blockedWithModal,
			activeSession: { id: 'test' },
		});
		expect(blockedWithModal).not.toHaveBeenCalled();
	});
});

/**
 * Steer Running Turn from outside the composer. The composer answers the chord
 * itself while the caret is in it; everywhere else the window handler asks for it
 * by event, because the queued message it steers is drawn in the transcript.
 */
describe('useMainKeyboardHandler - steerSend', () => {
	function press(ctxOverrides: Record<string, unknown>, target?: HTMLElement): number {
		const heard = vi.fn();
		window.addEventListener(STEER_SEND_EVENT, heard);
		mountKeyboard({
			isShortcut: matchShortcut('steerSend'),
			...ctxOverrides,
		});
		act(() => {
			(target ?? window).dispatchEvent(
				new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, altKey: true, bubbles: true })
			);
		});
		window.removeEventListener(STEER_SEND_EVENT, heard);
		return heard.mock.calls.length;
	}

	it('asks the composer to steer when the chord is pressed outside it', () => {
		expect(press({})).toBe(1);
	});

	it('leaves the chord to the composer when the caret is inside it', () => {
		// The composer already ran it on its own keydown; firing the event too
		// would send the draft twice.
		const textarea = document.createElement('textarea');
		document.body.appendChild(textarea);
		try {
			expect(press({ inputRef: { current: textarea } }, textarea)).toBe(0);
		} finally {
			textarea.remove();
		}
	});

	it('asks the room composer to steer while a group chat is on screen', () => {
		// The room composer answers the event; its own chord stops at the composer.
		expect(press({ activeGroupChatId: 'group-chat-1' })).toBe(1);
	});
});

describe('group chat chords that must act on the room', () => {
	const ROOM_ID = 'room-keys';
	const aiTab = { id: 'ai-tab-1', name: 'Tab 1', logs: [], readOnlyMode: false };
	const hiddenSession = {
		id: 'agent-1',
		name: 'Agent',
		inputMode: 'ai',
		aiTabs: [aiTab],
		activeTabId: 'ai-tab-1',
	};

	// Real binding lookup over the shipped maps, with per-test rebinding, so the
	// handler is exercised against the same matcher App gives it.
	function matchers(rebound: Record<string, string[]> = {}) {
		const shortcuts: Record<string, Shortcut> = { ...DEFAULT_SHORTCUTS };
		const tabShortcuts: Record<string, Shortcut> = { ...TAB_SHORTCUTS };
		for (const [id, keys] of Object.entries(rebound)) {
			const target = id in tabShortcuts ? tabShortcuts : shortcuts;
			target[id] = { ...target[id], keys };
		}
		const { result } = renderHook(() => useKeyboardShortcutHelpers({ shortcuts, tabShortcuts }));
		return { isShortcut: result.current.isShortcut, isTabShortcut: result.current.isTabShortcut };
	}

	function mountRoom(overrides: Record<string, unknown> = {}) {
		const { result } = renderHook(() => useMainKeyboardHandler());
		const setSessions = vi.fn();
		const handleSetLightboxImage = vi.fn();
		result.current.keyboardHandlerRef.current = createMockContext({
			activeSession: hiddenSession,
			activeGroupChatId: ROOM_ID,
			setSessions,
			handleSetLightboxImage,
			mainPanelRef: { current: { reloadBrowserTab: vi.fn() } },
			...matchers(),
			...overrides,
		});
		return { setSessions, handleSetLightboxImage };
	}

	function press(init: KeyboardEventInit) {
		const { event } = dispatchKey({ cancelable: true, ...init });
		return event;
	}

	beforeEach(() => {
		useGroupChatStore.setState({ groupChatReadOnlyMode: false });
	});

	it('toggles the room read-only flag on the default chord and leaves the AI tab alone', () => {
		const { setSessions } = mountRoom();

		const event = press({ key: 'r', code: 'KeyR', metaKey: true });

		expect(event.defaultPrevented).toBe(true);
		expect(useGroupChatStore.getState().groupChatReadOnlyMode).toBe(true);
		expect(setSessions).not.toHaveBeenCalled();

		press({ key: 'r', code: 'KeyR', metaKey: true });
		expect(useGroupChatStore.getState().groupChatReadOnlyMode).toBe(false);
	});

	it('follows a rebound read-only chord and ignores the old one', () => {
		const { setSessions } = mountRoom(matchers({ toggleReadOnlyMode: ['Alt', 'Meta', 'x'] }));

		press({ key: 'r', code: 'KeyR', metaKey: true });
		expect(useGroupChatStore.getState().groupChatReadOnlyMode).toBe(false);

		press({ key: 'x', code: 'KeyX', metaKey: true, altKey: true });
		expect(useGroupChatStore.getState().groupChatReadOnlyMode).toBe(true);
		expect(setSessions).not.toHaveBeenCalled();
	});

	it('opens the room staged images on the default carousel chord', () => {
		const images = ['data:image/png;base64,a', 'data:image/png;base64,b'];
		const { handleSetLightboxImage } = mountRoom({
			groupChatStagedImages: images,
			stagedImages: ['data:image/png;base64,ai'],
		});

		press({ key: 'y', code: 'KeyY', metaKey: true });

		expect(handleSetLightboxImage).toHaveBeenCalledTimes(1);
		expect(handleSetLightboxImage).toHaveBeenCalledWith(images[0], images, 'staged');
	});

	it('opens the room staged images on a rebound carousel chord only', () => {
		const images = ['data:image/png;base64,a'];
		const { handleSetLightboxImage } = mountRoom({
			groupChatStagedImages: images,
			...matchers({ openImageCarousel: ['Alt', 'Meta', 'o'] }),
		});

		press({ key: 'y', code: 'KeyY', metaKey: true });
		expect(handleSetLightboxImage).not.toHaveBeenCalled();

		press({ key: 'o', code: 'KeyO', metaKey: true, altKey: true });
		expect(handleSetLightboxImage).toHaveBeenCalledWith(images[0], images, 'staged');
	});

	describe('focus input toggle', () => {
		const CHORD = { key: '.', code: 'Period', metaKey: true };
		const terminalSession = { ...hiddenSession, inputMode: 'terminal' };
		let roomInput: HTMLTextAreaElement;
		let aiInput: HTMLTextAreaElement;
		let aiOutput: HTMLDivElement;

		beforeEach(() => {
			vi.useFakeTimers();
			roomInput = document.createElement('textarea');
			aiInput = document.createElement('textarea');
			aiOutput = document.createElement('div');
			aiOutput.tabIndex = 0;
			document.body.append(roomInput, aiInput, aiOutput);
		});

		afterEach(() => {
			vi.useRealTimers();
			roomInput.remove();
			aiInput.remove();
			aiOutput.remove();
		});

		function mountFocusRoom(overrides: Record<string, unknown> = {}) {
			const roomMessages = { scrollToMessage: vi.fn(), focus: vi.fn() };
			const focusActiveTerminal = vi.fn();
			mountRoom({
				activeSession: terminalSession,
				groupChatInputRef: { current: roomInput },
				groupChatMessagesRef: { current: roomMessages },
				inputRef: { current: aiInput },
				terminalOutputRef: { current: aiOutput },
				mainPanelRef: { current: { focusActiveTerminal } },
				...overrides,
			});
			return { roomMessages, focusActiveTerminal };
		}

		it('moves from the room composer to the room transcript, even with a terminal-mode agent underneath', () => {
			const { roomMessages, focusActiveTerminal } = mountFocusRoom();
			roomInput.focus();

			press(CHORD);
			vi.runAllTimers();

			expect(document.activeElement).not.toBe(roomInput);
			expect(roomMessages.focus).toHaveBeenCalledTimes(1);
			expect(focusActiveTerminal).not.toHaveBeenCalled();
			expect(document.activeElement).not.toBe(aiOutput);
		});

		it('moves from elsewhere in the room to the room composer, not the hidden xterm', () => {
			const { roomMessages, focusActiveTerminal } = mountFocusRoom();

			press(CHORD);
			vi.runAllTimers();

			expect(document.activeElement).toBe(roomInput);
			expect(roomMessages.focus).not.toHaveBeenCalled();
			expect(focusActiveTerminal).not.toHaveBeenCalled();
		});

		it('keeps the AI composer and transcript pair in regular chat', () => {
			mountFocusRoom({ activeGroupChatId: null, activeSession: hiddenSession });

			press(CHORD);
			vi.runAllTimers();
			expect(document.activeElement).toBe(aiInput);

			press(CHORD);
			vi.runAllTimers();
			expect(document.activeElement).toBe(aiOutput);
		});

		it('keeps focusing the xterm for a terminal-mode agent in regular chat', () => {
			const { focusActiveTerminal } = mountFocusRoom({ activeGroupChatId: null });

			press(CHORD);

			expect(focusActiveTerminal).toHaveBeenCalledTimes(1);
		});
	});

	describe('forced parallel send', () => {
		const CHORD = { key: 'Enter', code: 'Enter', metaKey: true, shiftKey: true };
		let forcedSends: ReturnType<typeof vi.fn>;
		let previousSetting: boolean;

		beforeEach(() => {
			previousSetting = useSettingsStore.getState().forcedParallelExecution;
			useSettingsStore.setState({ forcedParallelExecution: true });
			forcedSends = vi.fn();
			window.addEventListener(FORCED_PARALLEL_SEND_EVENT, forcedSends);
		});

		afterEach(() => {
			window.removeEventListener(FORCED_PARALLEL_SEND_EVENT, forcedSends);
			useSettingsStore.setState({ forcedParallelExecution: previousSetting });
		});

		it('does not reach the hidden agent while a room is open', () => {
			mountRoom();

			const event = press(CHORD);

			expect(forcedSends).not.toHaveBeenCalled();
			expect(event.defaultPrevented).toBe(false);
		});

		it('still fires from outside the composer in regular chat', () => {
			mountRoom({ activeGroupChatId: null, inputRef: { current: null } });

			const event = press(CHORD);

			expect(forcedSends).toHaveBeenCalledTimes(1);
			expect(event.defaultPrevented).toBe(true);
		});
	});

	describe('image organizer', () => {
		const ROOM_IMAGES = ['data:image/png;base64,a', 'data:image/png;base64,b'];
		const AI_IMAGES = ['data:image/png;base64,c', 'data:image/png;base64,d'];
		const DEFAULT_CHORD = { key: 'Y', code: 'KeyY', metaKey: true, shiftKey: true };
		let organizerRequests: ReturnType<typeof vi.fn>;

		beforeEach(() => {
			organizerRequests = vi.fn();
			window.addEventListener(OPEN_STAGED_IMAGES_ORGANIZER_EVENT, organizerRequests);
		});

		afterEach(() => {
			window.removeEventListener(OPEN_STAGED_IMAGES_ORGANIZER_EVENT, organizerRequests);
		});

		it('opens the organizer for 2+ room images even when the AI tab holds none', () => {
			const recordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
			mountRoom({ groupChatStagedImages: ROOM_IMAGES, stagedImages: [], recordShortcutUsage });

			const event = press(DEFAULT_CHORD);

			expect(event.defaultPrevented).toBe(true);
			expect(organizerRequests).toHaveBeenCalledTimes(1);
			expect(recordShortcutUsage).toHaveBeenCalledWith('openImageOrganizer');
		});

		it('is an untracked no-op with fewer than 2 room images, whatever the AI tab holds', () => {
			const recordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
			mountRoom({
				groupChatStagedImages: [ROOM_IMAGES[0]],
				stagedImages: AI_IMAGES,
				recordShortcutUsage,
			});

			press(DEFAULT_CHORD);

			expect(organizerRequests).not.toHaveBeenCalled();
			expect(recordShortcutUsage).not.toHaveBeenCalled();
		});

		it('follows a rebound organizer chord in a room', () => {
			mountRoom({
				groupChatStagedImages: ROOM_IMAGES,
				...matchers({ openImageOrganizer: ['Alt', 'Meta', 'k'] }),
			});

			press(DEFAULT_CHORD);
			expect(organizerRequests).not.toHaveBeenCalled();

			press({ key: 'k', code: 'KeyK', metaKey: true, altKey: true });
			expect(organizerRequests).toHaveBeenCalledTimes(1);
		});

		it('still reads the AI composer images in regular chat', () => {
			const recordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
			mountRoom({
				activeGroupChatId: null,
				stagedImages: AI_IMAGES,
				groupChatStagedImages: [],
				recordShortcutUsage,
			});

			press(DEFAULT_CHORD);
			expect(organizerRequests).toHaveBeenCalledTimes(1);
			expect(recordShortcutUsage).toHaveBeenCalledWith('openImageOrganizer');
		});

		it('is an untracked no-op in regular chat with fewer than 2 AI images', () => {
			const recordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
			mountRoom({
				activeGroupChatId: null,
				stagedImages: [AI_IMAGES[0]],
				groupChatStagedImages: ROOM_IMAGES,
				recordShortcutUsage,
			});

			press(DEFAULT_CHORD);
			expect(organizerRequests).not.toHaveBeenCalled();
			expect(recordShortcutUsage).not.toHaveBeenCalled();
		});
	});
});

/**
 * docs/parity/agent-ux-parity.md, "Keyboard shortcuts": every shipped chord does the
 * same thing whether the active agent is local, SSH, or hosted. The handler reads no
 * mode field; this presses each chord once per mode and compares what it did.
 */
describe('useMainKeyboardHandler - mode parity (local, SSH, hosted)', () => {
	/** Mode fields stripped so a recorded session compares across modes. */
	const MODE_FIELDS = ['sshRemoteId', 'sessionSshRemoteConfig', 'liftedTo'];

	function modeAgent(mode: AgentMode) {
		const tab = createMockAITab({ id: 'tab-1', name: 'Tab 1', createdAt: 0 });
		return createModeSession(mode, {
			id: 'agent-1',
			aiTabs: [tab],
			activeTabId: tab.id,
			unifiedTabOrder: [{ type: 'ai', id: tab.id }],
		});
	}

	function comparable(value: unknown): string {
		return JSON.stringify(value, (key, v) =>
			MODE_FIELDS.includes(key) || typeof v === 'function' ? undefined : v
		);
	}

	/**
	 * Presses one chord with `mode` active. Every ctx handler is a recorder, so the
	 * result is the list of handlers the chord reached (with their arguments), the
	 * session list a `setSessions` updater produced, and the store state after.
	 */
	function pressIn(mode: AgentMode, id: string): string {
		const agent = modeAgent(mode);
		const calls: string[] = [];
		const RETURNS: Record<string, unknown> = {
			handleSidebarNavigation: false,
			handleEnterToActivate: false,
			handleTabNavigation: false,
			handleEscapeInMain: false,
			hasActiveSessionCapability: true,
			recordShortcutUsage: { newLevel: null },
			handleCloseCurrentTab: { type: 'ai', tabId: 'tab-1' },
		};
		const recorder = (name: string) =>
			vi.fn((...args: unknown[]) => {
				const shown = args.map((arg) =>
					typeof arg === 'function' && name === 'setSessions'
						? comparable((arg as (s: unknown[]) => unknown)([agent]))
						: comparable(arg)
				);
				calls.push(`${name}(${shown.join(', ')})`);
				return RETURNS[name];
			});
		const base = createMockContext({
			activeSession: agent,
			sessions: [agent],
			visibleSessions: [agent],
			isShortcut: (_e: KeyboardEvent, shortcutId: string) =>
				shortcutId === id && id in DEFAULT_SHORTCUTS,
			isTabShortcut: (_e: KeyboardEvent, shortcutId: string) =>
				shortcutId === id && id in TAB_SHORTCUTS,
			activeFocus: 'main',
			activeRightTab: 'files',
			leftSidebarOpen: true,
			encoreFeatures: {},
			stagedImages: [],
			groupChatStagedImages: [],
			inputRef: { current: null },
			logsEndRef: { current: null },
			mainPanelRef: { current: null },
			rightPanelRef: { current: null },
			sidebarContainerRef: { current: null },
			terminalOutputRef: { current: null },
			fileTreeFilterInputRef: { current: null },
		});
		const ctx = new Proxy(base, {
			get(target, key: string) {
				if (
					key in RETURNS ||
					/^(handle|set|toggle|navigate|goTo|open|perform|reopen|delete|cycle|flush|on)[A-Z]/.test(
						key
					)
				) {
					if (!(key in recorders)) recorders[key] = recorder(key);
					return recorders[key];
				}
				return (target as Record<string, unknown>)[key];
			},
		});
		const recorders: Record<string, ReturnType<typeof recorder>> = {};

		const { result, unmount } = renderHook(() => useMainKeyboardHandler());
		result.current.keyboardHandlerRef.current = ctx as never;
		const { event } = dispatchKey({ key: 'F8', cancelable: true });
		unmount();

		const store = useSessionStore.getState();
		return comparable({
			prevented: event.defaultPrevented,
			calls,
			sessions: store.sessions,
			activeSessionId: store.activeSessionId,
			modal: useModalStore.getState(),
			ui: useUIStore.getState(),
		});
	}

	const SHORTCUT_IDS = [...Object.keys(DEFAULT_SHORTCUTS), ...Object.keys(TAB_SHORTCUTS)];
	let initial: { modal: unknown; ui: unknown; settings: unknown };

	beforeEach(() => {
		initial = {
			modal: useModalStore.getState(),
			ui: useUIStore.getState(),
			settings: useSettingsStore.getState(),
		};
		publishGitShortcutActions({
			isGitRepo: true,
			canCreatePR: true,
			pull: vi.fn(),
			push: vi.fn(),
			switchBranch: vi.fn(),
			createPR: vi.fn(),
		} as never);
	});

	afterEach(() => {
		publishGitShortcutActions(null);
	});

	function resetStores() {
		useModalStore.setState(initial.modal as never, true);
		useUIStore.setState(initial.ui as never, true);
		useSettingsStore.setState(initial.settings as never, true);
	}

	it('presses every shipped chord to the same effect in all three modes', () => {
		expect(SHORTCUT_IDS.length).toBeGreaterThan(50);
		for (const id of SHORTCUT_IDS) {
			const outcomes = AGENT_MODES.map((mode) => {
				resetStores();
				return pressIn(mode, id);
			});
			expect({ id, ssh: outcomes[1] }).toEqual({ id, ssh: outcomes[0] });
			expect({ id, hosted: outcomes[2] }).toEqual({ id, hosted: outcomes[0] });
		}
		resetStores();
	});
});

describe('useMainKeyboardHandler - didYouKnow', () => {
	const initialSettings = useSettingsStore.getState();

	afterEach(() => {
		useModalStore.getState().closeModal('didYouKnow');
		useSettingsStore.setState({
			didYouKnowEnabled: initialSettings.didYouKnowEnabled,
			didYouKnowSeed: initialSettings.didYouKnowSeed,
			didYouKnowSeenTipIds: initialSettings.didYouKnowSeenTipIds,
		});
	});

	it('ships unbound so existing chords remain available', () => {
		expect(DEFAULT_SHORTCUTS.didYouKnow).toEqual({
			id: 'didYouKnow',
			label: 'Did You Know?',
			keys: [],
		});
	});

	it.each([false, true])(
		'opens a current random tip and tracks usage with allSeen=%s',
		(allSeen) => {
			const recordShortcutUsage = vi.fn().mockReturnValue({ newLevel: null });
			mountKeyboard({
				isShortcut: (_event: KeyboardEvent, id: string) => id === 'didYouKnow',
				recordShortcutUsage,
			});
			// Change settings after mounting: manual opens must use the latest seed and seen list.
			const order = buildTipOrder(73);
			const unseen = order[order.length - 1];
			const seenIds = (allSeen ? order : order.slice(0, -1)).map((tip) => tip.id);
			useSettingsStore.setState({
				didYouKnowEnabled: false,
				didYouKnowSeed: 73,
				didYouKnowSeenTipIds: seenIds,
			});
			const { event } = dispatchKey({ key: 'F8', cancelable: true });

			expect(event.defaultPrevented).toBe(true);
			expect(useModalStore.getState().isOpen('didYouKnow')).toBe(true);
			const data = useModalStore.getState().getData('didYouKnow');
			if (allSeen) {
				expect(order.map((tip) => tip.id)).toContain(data?.startTipId);
			} else {
				expect(data).toEqual({ startTipId: unseen.id });
			}
			expect(recordShortcutUsage).toHaveBeenCalledExactlyOnceWith('didYouKnow');
			expect(useSettingsStore.getState().didYouKnowSeenTipIds).toEqual(seenIds);
		}
	);

	it('honors single-modifier rebound openCrew while keeping dual-modifier Crew bindings strict', () => {
		const prevShortcuts = useSettingsStore.getState().shortcuts;
		try {
			// Rebind openCrew to single-modifier Cmd+Shift+Y, and openCrewDossiers to dual Ctrl+Cmd+D
			useSettingsStore.setState({
				shortcuts: {
					...prevShortcuts,
					openCrew: { id: 'openCrew', label: 'Open Crew HQ', keys: ['Meta', 'Shift', 'y'] },
					openCrewDossiers: {
						id: 'openCrewDossiers',
						label: 'Open Team Dossiers',
						keys: ['Control', 'Meta', 'd'],
					},
				},
			});

			useModalStore.getState().closeModal('crewHq');
			const { result } = renderHook(() => useMainKeyboardHandler());
			result.current.keyboardHandlerRef.current = createMockContext({
				encoreFeatures: { crew: true },
				isShortcut: (e: KeyboardEvent, id: string) =>
					(id === 'openCrew' && e.metaKey && e.shiftKey && e.key.toLowerCase() === 'y') ||
					(id === 'openCrewDossiers' && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'd'),
				isPaneShortcut: (e: KeyboardEvent, id: string) =>
					id === 'openCrewDossiers' && e.ctrlKey && e.metaKey && e.key.toLowerCase() === 'd',
			});

			// Rebound single-modifier openCrew works
			act(() => {
				window.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: 'y',
						metaKey: true,
						shiftKey: true,
						cancelable: true,
					})
				);
			});
			expect(useModalStore.getState().isOpen('crewHq')).toBe(true);

			// Single-modifier Cmd+D must NOT trigger dual-modifier openCrewDossiers
			useModalStore.getState().closeModal('crewHq');
			act(() => {
				window.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: 'd',
						metaKey: true,
						ctrlKey: false,
						cancelable: true,
					})
				);
			});
			expect(useModalStore.getState().isOpen('crewHq')).toBe(false);

			// Dual-modifier Ctrl+Cmd+D DOES trigger openCrewDossiers
			act(() => {
				window.dispatchEvent(
					new KeyboardEvent('keydown', {
						key: 'd',
						metaKey: true,
						ctrlKey: true,
						cancelable: true,
					})
				);
			});
			expect(useModalStore.getState().isOpen('crewHq')).toBe(true);
		} finally {
			useSettingsStore.setState({ shortcuts: prevShortcuts });
			useModalStore.getState().closeModal('crewHq');
		}
	});
});
