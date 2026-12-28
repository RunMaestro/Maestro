import { renderHook, act, cleanup } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAITabHandlers } from '../../../../../renderer/hooks/tabs/internal/useAITabHandlers';
import { useNotificationStore } from '../../../../../renderer/stores/notificationStore';
import { useModalStore } from '../../../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import { getLiveDraft, setLiveDraft } from '../../../../../renderer/utils/liveDraftStore';
import {
	clearDesktopAiTabSelections,
	startDesktopAiTabSelectionSync,
	consumeDesktopAiTabSelection,
} from '../../../../../renderer/utils/desktopTabSelectionSync';
import { createMockAITab, getSession, resetTabHandlerStores, setupSession } from './testUtils';

const inlineWizardMocks = vi.hoisted(() => ({
	endWizard: vi.fn(async () => null),
}));

const runtimeMocks = vi.hoisted(() => ({
	isWebDesktop: vi.fn(() => false),
}));

vi.mock('../../../../../renderer/contexts/InlineWizardContext', () => ({
	useInlineWizardContext: () => ({
		endWizard: inlineWizardMocks.endWizard,
	}),
}));

vi.mock('../../../../../renderer/utils/runtimeContext', () => runtimeMocks);

describe('useAITabHandlers', () => {
	let stopSelectionSync: () => void;

	beforeEach(() => {
		resetTabHandlerStores();
		clearDesktopAiTabSelections();
		stopSelectionSync = startDesktopAiTabSelectionSync();
		inlineWizardMocks.endWizard.mockClear();
		runtimeMocks.isWebDesktop.mockReturnValue(false);
	});

	afterEach(() => {
		stopSelectionSync();
		cleanup();
	});

	it('updates only the provider identity in the browser owning agent', () => {
		setupSession({
			toolType: 'claude-code',
			aiTabs: [
				createMockAITab({ id: 'claude', agentSessionId: 'same' }),
				createMockAITab({ id: 'codex', tabProvider: 'codex', agentSessionId: 'same' }),
				createMockAITab({
					id: 'parked',
					pendingTranslation: 'codex',
					agentSessionId: 'claude-live',
					providerSessions: { codex: { agentSessionId: 'same' } },
				}),
			],
		});
		const { result } = renderHook(() => useAITabHandlers());
		act(() =>
			result.current.handleUpdateTabByClaudeSessionId(
				'same',
				{ name: 'Owned', starred: true },
				'codex',
				getSession().id
			)
		);
		expect(getSession().aiTabs.map((tab) => tab.name)).toEqual([null, 'Owned', 'Owned']);
		expect(getSession().aiTabs[0].starred).not.toBe(true);
	});

	it('creates a new AI tab with default settings', () => {
		setupSession({
			aiTabs: [createMockAITab({ id: 'ai-1' })],
			inputMode: 'terminal',
			activeTerminalTabId: 'terminal-1',
		});
		useSettingsStore.setState({
			defaultSaveToHistory: false,
			defaultShowThinking: 'sticky',
		} as any);

		const { result } = renderHook(() => useAITabHandlers());
		act(() => {
			result.current.handleNewTab();
		});

		const session = getSession();
		expect(session.aiTabs).toHaveLength(2);
		expect(session.aiTabs[1]).toMatchObject({
			saveToHistory: false,
			showThinking: 'sticky',
		});
		expect(session.activeTabId).toBe(session.aiTabs[1].id);
		expect(session.inputMode).toBe('ai');
		expect(session.activeTerminalTabId).toBeNull();
	});

	it('asks the desktop for the tab rather than minting a browser-local id', () => {
		setupSession({ id: 'session-1', aiTabs: [createMockAITab({ id: 'ai-1' })] });
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		const requestNewTab = vi.fn(() => new Promise(() => {}));
		(
			window.maestro.web as typeof window.maestro.web & { requestNewTab: typeof requestNewTab }
		).requestNewTab = requestNewTab;

		const { result } = renderHook(() => useAITabHandlers());
		act(() => {
			result.current.handleNewTab();
		});

		// The desktop owns the tab inventory, so the id has to come from there.
		// Inventing one here would be drawn now and then added a SECOND time
		// under the desktop's id by the next inventory broadcast.
		expect(getSession().aiTabs.map((tab) => tab.id)).toEqual(['ai-1']);
	});

	it('draws and selects the desktop-minted tab as soon as the answer lands', async () => {
		setupSession({ id: 'session-1', aiTabs: [createMockAITab({ id: 'ai-1' })] });
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		useSettingsStore.setState({
			defaultSaveToHistory: false,
			defaultShowThinking: 'sticky',
		} as any);
		const requestNewTab = vi.fn().mockResolvedValue({ tabId: 'ai-2' });
		(
			window.maestro.web as typeof window.maestro.web & { requestNewTab: typeof requestNewTab }
		).requestNewTab = requestNewTab;

		const { result } = renderHook(() => useAITabHandlers());
		await act(async () => {
			result.current.handleNewTab();
		});

		// Waiting for the desktop's inventory broadcast instead would leave the
		// tap doing nothing for up to the 500ms poll interval.
		const session = getSession();
		expect(session.aiTabs.map((tab) => tab.id)).toEqual(['ai-1', 'ai-2']);
		expect(session.aiTabs[1]).toMatchObject({ saveToHistory: false, showThinking: 'sticky' });
		expect(session.activeTabId).toBe('ai-2');
		expect(session.inputMode).toBe('ai');
	});

	it('only selects the tab when the inventory broadcast wins the race', async () => {
		setupSession({ id: 'session-1', aiTabs: [createMockAITab({ id: 'ai-1' })] });
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		const requestNewTab = vi.fn(async () => {
			// The desktop commits the tab before it answers, so its 500ms poll can
			// broadcast the new inventory first. Adopting the id again here would
			// put the same tab in the strip twice.
			setupSession({
				id: 'session-1',
				aiTabs: [createMockAITab({ id: 'ai-1' }), createMockAITab({ id: 'ai-2' })],
			});
			return { tabId: 'ai-2' };
		});
		(
			window.maestro.web as typeof window.maestro.web & { requestNewTab: typeof requestNewTab }
		).requestNewTab = requestNewTab;

		const { result } = renderHook(() => useAITabHandlers());
		await act(async () => {
			result.current.handleNewTab();
		});

		const session = getSession();
		expect(session.aiTabs.map((tab) => tab.id)).toEqual(['ai-1', 'ai-2']);
		expect(session.activeTabId).toBe('ai-2');
	});

	it('sends an unread mark made in the browser to the desktop', async () => {
		setupSession({ id: 'session-1', aiTabs: [createMockAITab({ id: 'ai-1' })] });
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		const requestMarkTabUnread = vi.fn().mockResolvedValue({ success: true });
		Object.assign(window.maestro.web, { requestMarkTabUnread });
		const { result } = renderHook(() => useAITabHandlers());

		await act(async () => {
			result.current.handleTabMarkUnread('ai-1');
		});

		expect(requestMarkTabUnread).toHaveBeenCalledWith('session-1', 'ai-1', true);
		expect(getSession().aiTabs[0].hasUnread).toBe(true);
	});

	it('sends browser stars and names to the desktop', async () => {
		setupSession({
			id: 'session-1',
			aiTabs: [createMockAITab({ id: 'ai-1', agentSessionId: 'provider-1', name: 'Old' })],
		});
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		const requestStarTab = vi.fn().mockResolvedValue({ success: true });
		const requestRenameTab = vi.fn().mockResolvedValue({ success: true });
		Object.assign(window.maestro.web, { requestStarTab, requestRenameTab });
		const { result } = renderHook(() => useAITabHandlers());

		await act(async () => {
			result.current.handleTabStar('ai-1', true);
		});
		expect(requestStarTab).toHaveBeenLastCalledWith('session-1', 'ai-1', true);
		expect(getSession().aiTabs[0].starred).toBe(true);

		await act(async () => {
			result.current.handleUpdateTabByClaudeSessionId('provider-1', {
				name: 'New',
				starred: false,
			});
		});
		expect(requestRenameTab).toHaveBeenCalledWith('session-1', 'ai-1', 'New');
		expect(requestStarTab).toHaveBeenLastCalledWith('session-1', 'ai-1', false);
		expect(getSession().aiTabs[0]).toMatchObject({ name: 'New', starred: false });
	});

	it('focuses the composer inside the tap, not when the answer arrives', async () => {
		setupSession({ id: 'session-1', aiTabs: [createMockAITab({ id: 'ai-1' })] });
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		let resolveRequest: (value: { tabId: string }) => void = () => {};
		const requestNewTab = vi.fn(
			() =>
				new Promise<{ tabId: string }>((resolve) => {
					resolveRequest = resolve;
				})
		);
		(
			window.maestro.web as typeof window.maestro.web & { requestNewTab: typeof requestNewTab }
		).requestNewTab = requestNewTab;
		const textarea = document.createElement('textarea');
		document.body.appendChild(textarea);
		const inputRef = { current: textarea };

		const { result } = renderHook(() => useAITabHandlers(inputRef));
		act(() => {
			result.current.handleNewTab();
		});

		// iOS raises the on-screen keyboard only for a focus() that runs in the
		// user gesture's own call stack. Deferring it to the round trip's answer
		// moves the caret and leaves the keyboard down, so the phone user still
		// has to tap the composer - which is the whole point of focusing it.
		expect(document.activeElement).toBe(textarea);

		await act(async () => {
			resolveRequest({ tabId: 'ai-2' });
		});
		expect(document.activeElement).toBe(textarea);
		textarea.remove();
	});

	it('does not kill a running turn when its tab closes', async () => {
		setupSession({
			id: 'session-1',
			aiTabs: [createMockAITab({ id: 'ai-1', state: 'busy' }), createMockAITab({ id: 'ai-2' })],
			activeTabId: 'ai-1',
		});
		window.maestro.process.kill = vi.fn();
		const { result } = renderHook(() => useAITabHandlers());

		await act(async () => result.current.performTabClose('ai-1'));

		expect(window.maestro.process.kill).not.toHaveBeenCalled();
		expect(getSession().orphanedThinkingTabs?.some((tab) => tab.id === 'ai-1')).toBe(true);
	});

	it('routes browser closes to the desktop without minting a local replacement', async () => {
		setupSession({ id: 'session-1', aiTabs: [createMockAITab({ id: 'ai-1' })] });
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		window.maestro.web.requestCloseTab = vi.fn().mockResolvedValue(true);
		const { result } = renderHook(() => useAITabHandlers());

		await act(async () => result.current.handleTabClose('ai-1'));

		expect(window.maestro.web.requestCloseTab).toHaveBeenCalledWith('session-1', 'ai-1');
		// Inventory sync supplies the replacement id minted by the desktop.
		expect(getSession().aiTabs.map((tab) => tab.id)).toEqual(['ai-1']);
	});

	it('only sends a browser close after draft confirmation', async () => {
		setupSession({ id: 'session-1', aiTabs: [createMockAITab({ id: 'ai-1' })] });
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		window.maestro.web.requestCloseTab = vi.fn().mockResolvedValue(true);
		setLiveDraft('ai-1', 'keep until confirmed');
		const { result } = renderHook(() => useAITabHandlers());

		act(() => result.current.handleTabClose('ai-1'));
		expect(window.maestro.web.requestCloseTab).not.toHaveBeenCalled();
		expect(getLiveDraft('ai-1')).toBe('keep until confirmed');
		await act(async () => useModalStore.getState().modals.get('confirm')?.data?.onConfirm());

		expect(window.maestro.web.requestCloseTab).toHaveBeenCalledWith('session-1', 'ai-1');
		expect(getLiveDraft('ai-1')).toBeUndefined();
	});

	it.each(['unavailable', 'disconnected'])(
		'keeps the browser tab and draft when %s',
		async (failure) => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			runtimeMocks.isWebDesktop.mockReturnValue(true);
			window.maestro.web.requestCloseTab =
				failure === 'unavailable'
					? vi.fn().mockResolvedValue(false)
					: vi.fn().mockRejectedValue(new Error('disconnected'));
			setLiveDraft('ai-1', 'keep me');
			const { result } = renderHook(() => useAITabHandlers());

			await act(async () => result.current.performTabClose('ai-1'));

			expect(getSession().aiTabs.map((tab) => tab.id)).toEqual(['ai-1']);
			expect(getLiveDraft('ai-1')).toBe('keep me');
			expect(useNotificationStore.getState().toasts).toEqual(
				expect.arrayContaining([expect.objectContaining({ title: 'Could not close session' })])
			);
		}
	);

	it('routes close-all to the desktop for every visible conversation', async () => {
		setupSession({
			id: 'session-1',
			aiTabs: [
				createMockAITab({ id: 'ai-1' }),
				createMockAITab({ id: 'ai-2' }),
				createMockAITab({ id: 'consult', hidden: true }),
			],
		});
		runtimeMocks.isWebDesktop.mockReturnValue(true);
		window.maestro.web.requestCloseTab = vi.fn().mockResolvedValue(true);
		const { result } = renderHook(() => useAITabHandlers());

		await act(async () => result.current.handleCloseAllTabs());

		expect(vi.mocked(window.maestro.web.requestCloseTab).mock.calls).toEqual([
			['session-1', 'ai-1'],
			['session-1', 'ai-2'],
		]);
		expect(getSession().aiTabs).toHaveLength(3);
	});

	it('restores an orphaned thinking tab when selected', () => {
		const orphan = createMockAITab({ id: 'orphan-1', state: 'busy' });
		setupSession({
			aiTabs: [createMockAITab({ id: 'ai-1' })],
			orphanedThinkingTabs: [orphan],
		});

		const { result } = renderHook(() => useAITabHandlers());
		act(() => {
			result.current.handleTabSelect('orphan-1');
		});

		expect(getSession().aiTabs.map((tab) => tab.id)).toContain('orphan-1');
		expect(getSession().activeTabId).toBe('orphan-1');
		expect(getSession().orphanedThinkingTabs).toBeUndefined();
	});

	it('records desktop AI-tab selections as explicit focus intent', () => {
		setupSession({
			id: 'session-1',
			aiTabs: [createMockAITab({ id: 'ai-1' }), createMockAITab({ id: 'ai-2' })],
			activeTabId: 'ai-1',
		});

		const { result } = renderHook(() => useAITabHandlers());
		act(() => {
			result.current.handleTabSelect('ai-2');
		});

		expect(consumeDesktopAiTabSelection('session-1', 'ai-2')).toBe(true);
	});

	it('does not record Web-Desktop selections as desktop focus intent', () => {
		setupSession({
			id: 'session-1',
			aiTabs: [createMockAITab({ id: 'ai-1' }), createMockAITab({ id: 'ai-2' })],
			activeTabId: 'ai-1',
		});
		runtimeMocks.isWebDesktop.mockReturnValue(true);

		const { result } = renderHook(() => useAITabHandlers());
		act(() => {
			result.current.handleTabSelect('ai-2');
		});

		expect(consumeDesktopAiTabSelection('session-1', 'ai-2')).toBe(false);
	});

	it('opens draft confirmation and clears live draft after confirm', () => {
		const tab = createMockAITab({ id: 'ai-1' });
		setupSession({ aiTabs: [tab] });
		setLiveDraft('ai-1', 'pending prompt');

		const { result } = renderHook(() => useAITabHandlers());
		act(() => {
			result.current.handleTabClose('ai-1');
		});

		const modal = useModalStore.getState().modals.get('confirm');
		expect(modal?.data?.message).toBe(
			'This tab has an unsent draft. Are you sure you want to close it?'
		);

		act(() => {
			modal?.data?.onConfirm();
		});

		expect(getLiveDraft('ai-1')).toBeUndefined();
		expect(getSession().aiTabs).toHaveLength(1);
	});

	it('ends wizard state when a wizard tab closes directly', async () => {
		const wizardTab = createMockAITab({
			id: 'wizard-1',
			wizardState: { isActive: true } as any,
		});
		setupSession({ aiTabs: [wizardTab, createMockAITab({ id: 'ai-2' })] });

		const { result } = renderHook(() => useAITabHandlers());
		act(() => {
			result.current.handleTabClose('wizard-1');
		});

		await vi.waitFor(() => {
			expect(inlineWizardMocks.endWizard).toHaveBeenCalledWith('wizard-1');
		});
	});

	// "Close all" is scoped to what the strip draws. A hidden consult tab holds a
	// transcript and a resume id the user was never shown a chip for, so closing it
	// here would destroy work silently.
	it('leaves a hidden consult tab alive when closing all tabs', () => {
		const consult = createMockAITab({ id: 'consult', hidden: true });
		setupSession({
			aiTabs: [createMockAITab({ id: 'ai-1' }), createMockAITab({ id: 'ai-2' }), consult],
			activeTabId: 'ai-1',
		});

		const { result } = renderHook(() => useAITabHandlers());
		act(() => {
			result.current.handleCloseAllTabs();
		});

		const ids = getSession().aiTabs.map((tab) => tab.id);
		expect(ids).toContain('consult');
		expect(ids).not.toContain('ai-1');
		expect(ids).not.toContain('ai-2');
	});

	// The draft prompt guards tabs the user can still get back to. A draft parked on
	// a chipless consult must not put a confirmation in front of a close-all.
	it('does not prompt about drafts that live only on hidden consult tabs', () => {
		setupSession({
			aiTabs: [createMockAITab({ id: 'ai-1' }), createMockAITab({ id: 'consult', hidden: true })],
			activeTabId: 'ai-1',
		});
		setLiveDraft('consult', 'pending consult text');

		const { result } = renderHook(() => useAITabHandlers());
		act(() => {
			result.current.handleCloseAllTabs();
		});

		expect(useModalStore.getState().modals.get('confirm')).toBeUndefined();
		expect(getSession().aiTabs.map((tab) => tab.id)).toContain('consult');
	});

	it('persists star changes through the provider-specific API', () => {
		const tab = createMockAITab({ id: 'ai-1', agentSessionId: 'agent-1' });
		setupSession({
			aiTabs: [tab],
			toolType: 'codex' as any,
			projectRoot: '/repo',
		});

		const { result } = renderHook(() => useAITabHandlers());
		act(() => {
			result.current.handleTabStar('ai-1', true);
		});

		expect(window.maestro.agentSessions.setSessionStarred).toHaveBeenCalledWith(
			'codex',
			'/repo',
			'agent-1',
			true
		);
		expect(getSession().aiTabs[0].starred).toBe(true);
	});
});
