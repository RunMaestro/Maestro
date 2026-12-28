import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { createWebApi } from '../../../main/preload/web';
import { handleBridgeInvoke } from '../../../main/web-server/handlers/bridgeHandlers';
import { BridgeTransportError, WEB_BRIDGE_STATE_EVENT } from '../../../shared/bridgeError';
import {
	CLOSE_NOT_SENT_MESSAGE,
	CLOSE_RECONNECT_WAIT_MS,
	requestDesktopTabClose,
	requestDesktopTabCloses,
	reopenDesktopTabIfNeeded,
} from '../../../renderer/services/desktopTabClose';
import { updateAiTab, useSessionStore } from '../../../renderer/stores/sessionStore';
import { useComposerInputStore } from '../../../renderer/stores/composerInputStore';
import { useTabStore } from '../../../renderer/stores/tabStore';
import { clearLiveDraft, getLiveDraft, setLiveDraft } from '../../../renderer/utils/liveDraftStore';
import { notifyToast } from '../../../renderer/stores/notificationStore';
import {
	createMockAITab,
	createMockBrowserTab,
	createMockFileTab,
	createMockTerminalTab,
	getSession,
	resetTabHandlerStores,
	setupSession,
} from '../hooks/tabs/internal/testUtils';

import {
	collectLeafTabRefs,
	createLeaf,
	findLeafByTabRef,
	normalizeTabGroups,
} from '../../../renderer/utils/panelLayout';
import { closeBrowserTab, closeFileTab } from '../../../renderer/utils/tabHelpers';
import { closeTerminalTab } from '../../../renderer/utils/terminalTabHelpers';

const { invokeHandlers } = vi.hoisted(() => ({
	invokeHandlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
	ipcMain: { _invokeHandlers: invokeHandlers },
	ipcRenderer: { invoke: vi.fn() },
}));
vi.mock('../../../renderer/utils/runtimeContext', () => ({ isWebDesktop: () => true }));
vi.mock('../../../renderer/stores/notificationStore', () => ({ notifyToast: vi.fn() }));

const waitFor = <T>(cb: () => T) => vi.waitFor(cb, { interval: 5 });

describe('desktop conversation lifecycle', () => {
	beforeEach(() => {
		resetTabHandlerStores();
		invokeHandlers.clear();
		clearLiveDraft('restored');
		useComposerInputStore.setState(useComposerInputStore.getInitialState(), true);
		vi.mocked(notifyToast).mockClear();
		window.maestro.web.requestCloseTab = vi.fn().mockResolvedValue(true);
		window.maestro.web.requestReopenTab = vi.fn().mockResolvedValue({ tabId: 'restored' });
		window.maestro.agentSessions.snapshotStarredTranscript = vi.fn().mockResolvedValue(undefined);
		setupSession({
			id: 'session-1',
			aiTabs: [
				createMockAITab({ id: 'original', agentSessionId: 'provider-1', starred: true }),
				createMockAITab({ id: 'other' }),
			],
		});
	});

	it('closes an idle inactive browser conversation through the real preload and bridge without a failure toast', async () => {
		setupSession({
			id: 'session-1',
			aiTabs: [
				createMockAITab({ id: 'original', state: 'idle' }),
				createMockAITab({ id: 'other' }),
			],
			activeTabId: 'other',
		});
		setLiveDraft('original', 'preserve until the desktop confirms');
		const ownerClose = vi.fn().mockResolvedValue(true);
		invokeHandlers.set('web:requestCloseTab', ownerClose);
		vi.mocked(ipcRenderer.invoke).mockImplementation(async (channel, ...args) => {
			const send = vi.fn();
			await handleBridgeInvoke(
				{ id: 'browser', socket: {} as WebSocket, connectedAt: Date.now() },
				{ type: 'bridge.invoke', requestId: 1, channel, args },
				send
			);
			const response = send.mock.calls[0][1] as {
				ok: boolean;
				result?: unknown;
				error?: string;
			};
			if (!response.ok) throw new Error(response.error);
			return response.result;
		});
		window.maestro.web.requestCloseTab = createWebApi().requestCloseTab;

		const closed = await requestDesktopTabClose('session-1', 'original');

		expect(notifyToast).not.toHaveBeenCalled();
		expect(closed).toBe(true);
		expect(ownerClose).toHaveBeenCalledWith(expect.anything(), 'session-1', 'original');
		expect(getLiveDraft('original')).toBeUndefined();
		expect(getSession().activeTabId).toBe('other');
		expect(getSession().unifiedClosedTabHistory[0].tab.id).toBe('original');
	});

	it.each([
		['file', false],
		['browser', false],
		['terminal', false],
		['file', true],
		['browser', true],
		['terminal', true],
	] as const)(
		'reopens a tiled %s pane in its original group (group survives close: %s)',
		async (type, survives) => {
			const ref = { type, id: 'pane' };
			const anchorRef = { type: 'ai', id: 'original' } as const;
			const anchor = createLeaf(anchorRef);
			const pane = createLeaf(ref);
			const other = createLeaf({ type: 'ai', id: 'other' });
			setupSession({
				id: 'session-1',
				aiTabs: [createMockAITab({ id: 'original' }), createMockAITab({ id: 'other' })],
				filePreviewTabs: type === 'file' ? [createMockFileTab({ id: ref.id })] : [],
				browserTabs: type === 'browser' ? [createMockBrowserTab({ id: ref.id })] : [],
				terminalTabs: type === 'terminal' ? [createMockTerminalTab({ id: ref.id })] : [],
				unifiedTabOrder: [
					{ type: 'group', id: 'group' },
					...(survives ? [] : [{ type: 'ai' as const, id: 'other' }]),
				],
				tabGroups: [
					{
						id: 'group',
						name: 'Original layout',
						emoji: '🧪',
						createdAt: 1,
						focusedPaneId: pane.id,
						layout: {
							kind: 'split',
							id: 'split',
							direction: 'column',
							children: survives ? [anchor, pane, other] : [anchor, pane],
							sizes: survives ? [0.3, 0.4, 0.3] : [0.5, 0.5],
						},
					},
				],
				activeGroupId: 'group',
			});
			const before = getSession();
			const closed =
				type === 'file'
					? closeFileTab(before, ref.id)!.session
					: type === 'browser'
						? closeBrowserTab(before, ref.id)!.session
						: closeTerminalTab(before, ref.id);
			const healed = normalizeTabGroups(closed);
			expect(healed.tabGroups).toHaveLength(survives ? 1 : 0);
			expect(healed.unifiedClosedTabHistory[0].tilePlacement).toMatchObject({
				groupId: 'group',
				anchorRef,
				direction: 'column',
				before: false,
			});
			useSessionStore.setState({ sessions: [healed] });

			useTabStore.getState().reopenClosedTab();
			await waitFor(() => expect(getSession().unifiedClosedTabHistory).toEqual([]));
			const reopened = getSession();
			// Reopen mints a fresh local ID; focus and layout must use that ID.
			const tabId =
				type === 'file'
					? reopened.activeFileTabId!
					: type === 'browser'
						? reopened.activeBrowserTabId!
						: reopened.activeTerminalTabId!;
			const restoredRef = { type, id: tabId };
			expect(reopened.activeGroupId).toBe('group');
			expect(reopened.tabGroups).toHaveLength(1);
			const group = reopened.tabGroups[0];
			expect(group).toMatchObject({ id: 'group', name: 'Original layout', emoji: '🧪' });
			expect(group.layout).toMatchObject({ kind: 'split', direction: 'column' });
			expect(collectLeafTabRefs(group.layout)).toEqual(
				survives ? [anchorRef, restoredRef, other.tab] : [anchorRef, restoredRef]
			);
			expect(group.focusedPaneId).toBe(findLeafByTabRef(group.layout, restoredRef)?.id);
			expect(reopened.unifiedTabOrder).toHaveLength(survives ? 1 : 2);
			expect(reopened.unifiedTabOrder).toEqual(
				expect.arrayContaining([{ type: 'group', id: 'group' }, ...(survives ? [] : [other.tab])])
			);
			expect(window.maestro.web.requestReopenTab).not.toHaveBeenCalled();
		}
	);

	it('preserves drafts, wizard progress and transcripts until the owner confirms closure', async () => {
		const tab = createMockAITab({
			id: 'original',
			starred: true,
			agentSessionId: 'provider-1',
			wizardState: { isActive: true } as any,
		});
		setupSession({ id: 'session-1', aiTabs: [tab] });
		setLiveDraft(tab.id, 'unsent');
		const endWizard = vi.fn().mockResolvedValue(undefined);
		let reply!: (closed: boolean) => void;
		window.maestro.web.requestCloseTab = vi.fn(
			() =>
				new Promise<boolean>((resolve) => {
					reply = resolve;
				})
		);
		const pending = requestDesktopTabClose('session-1', tab.id, endWizard);
		await waitFor(() => expect(window.maestro.web.requestCloseTab).toHaveBeenCalled());
		expect(getLiveDraft(tab.id)).toBe('unsent');
		expect(endWizard).not.toHaveBeenCalled();
		expect(window.maestro.agentSessions.snapshotStarredTranscript).not.toHaveBeenCalled();
		reply(false);
		expect(await pending).toBe(false);
		expect(getLiveDraft(tab.id)).toBe('unsent');
		expect(endWizard).not.toHaveBeenCalled();
		expect(getSession().unifiedClosedTabHistory).toEqual([]);

		window.maestro.web.requestCloseTab = vi.fn().mockResolvedValue(true);
		await requestDesktopTabClose('session-1', tab.id, endWizard);
		expect(getLiveDraft(tab.id)).toBeUndefined();
		expect(endWizard).toHaveBeenCalledWith(tab.id);
		expect(window.maestro.agentSessions.snapshotStarredTranscript).toHaveBeenCalledOnce();
		expect(getSession().unifiedClosedTabHistory).toEqual([]);
	});

	it('ends a mirrored wizard on the desktop, and only once the desktop closed its tab', async () => {
		const controlWizard = vi.fn().mockResolvedValue({ success: true });
		window.maestro.web.controlWizard = controlWizard;
		setupSession({
			id: 'session-1',
			aiTabs: [
				createMockAITab({ id: 'wiz', wizardState: { isActive: true, mirrored: true } as any }),
				createMockAITab({ id: 'other' }),
			],
		});
		const endWizard = vi.fn();
		window.maestro.web.requestCloseTab = vi.fn().mockResolvedValue(false);
		await requestDesktopTabClose('session-1', 'wiz', endWizard);
		expect(controlWizard).not.toHaveBeenCalled();
		window.maestro.web.requestCloseTab = vi.fn().mockResolvedValue(true);
		await requestDesktopTabClose('session-1', 'wiz', endWizard);
		expect(controlWizard).toHaveBeenCalledWith('session-1', 'wiz', { action: 'exit' });
		expect(endWizard).not.toHaveBeenCalled();
	});

	it("mirrors a closed tab's pins onto its origin record, and skips a tab with none", async () => {
		const pin = {
			id: 'pin-1',
			logId: 'log-1',
			source: 'stdout' as const,
			timestamp: 1,
			title: 'Key decision',
			excerpt: 'Key decision',
			pinnedAt: 2,
		};
		setupSession({
			id: 'session-1',
			aiTabs: [
				createMockAITab({ id: 'pinned', agentSessionId: 'provider-1', pinnedMessages: [pin] }),
				createMockAITab({ id: 'plain', agentSessionId: 'provider-2' }),
				createMockAITab({ id: 'other' }),
			],
		});
		window.maestro.agentSessions.setSessionPins = vi.fn().mockResolvedValue(undefined);

		await requestDesktopTabClose('session-1', 'plain');
		expect(window.maestro.agentSessions.setSessionPins).not.toHaveBeenCalled();

		await requestDesktopTabClose('session-1', 'pinned');
		expect(window.maestro.agentSessions.setSessionPins).toHaveBeenCalledWith(
			'claude-code',
			expect.any(String),
			'provider-1',
			[pin]
		);
	});

	it('records local history even if inventory removes the tab before the acknowledgement', async () => {
		window.maestro.web.requestCloseTab = vi.fn(async () => {
			useSessionStore.setState({
				sessions: [{ ...getSession(), aiTabs: [getSession().aiTabs[1]] }],
			});
			return true;
		});
		await requestDesktopTabClose('session-1', 'original');
		expect(getSession().unifiedClosedTabHistory).toEqual([
			expect.objectContaining({
				type: 'ai',
				tab: expect.objectContaining({ id: 'original' }),
				unifiedIndex: 0,
			}),
		]);
	});

	it('aggregates batch errors and keeps only confirmed closes in local history', async () => {
		window.maestro.web.requestCloseTab = vi
			.fn()
			.mockResolvedValueOnce(true)
			.mockResolvedValue(false);
		setupSession({
			id: 'session-1',
			aiTabs: ['original', 'other', 'third'].map((id) => createMockAITab({ id })),
		});
		setLiveDraft('other', 'keep');
		expect(await requestDesktopTabCloses('session-1', ['original', 'other', 'third'])).toBe(false);
		expect(notifyToast).toHaveBeenCalledOnce();
		expect(getLiveDraft('other')).toBe('keep');
		expect(getSession().unifiedClosedTabHistory.map((entry) => entry.tab.id)).toEqual(['original']);
	});

	it.each([false, true])(
		'reopens with the owner id and cached transcript (inventory first: %s)',
		async (inventoryFirst) => {
			const log = {
				id: 'log-1',
				timestamp: 1,
				source: 'ai',
				text: 'Original conversation',
			} as const;
			setupSession({ id: 'session-1', aiTabs: [createMockAITab({ id: 'original', logs: [log] })] });
			await requestDesktopTabClose('session-1', 'original');
			window.maestro.web.requestReopenTab = vi.fn(async () => {
				if (inventoryFirst) {
					useSessionStore.setState({
						sessions: [
							{
								...getSession(),
								aiTabs: [createMockAITab({ id: 'restored' })],
								unifiedTabOrder: [{ type: 'ai', id: 'restored' }],
							},
						],
					});
				}
				return { tabId: 'restored' };
			});
			// The same service is used by the keyboard handler and the store action.
			useTabStore.getState().reopenClosedTab();
			await waitFor(() => expect(getSession().activeTabId).toBe('restored'));
			expect(window.maestro.web.requestReopenTab).toHaveBeenCalledWith('session-1', 'original');
			expect(getSession().aiTabs.map((tab) => tab.id)).toEqual(['restored']);
			expect(getSession().aiTabs[0].logs).toEqual([log]);
			expect(getSession().unifiedClosedTabHistory).toEqual([]);
			expect(getSession().unifiedTabOrder).toEqual([{ type: 'ai', id: 'restored' }]);
		}
	);

	it('merges an early inventory and live output with browser-only settings and cached messages', async () => {
		const cached = { id: 'cached', timestamp: 1, source: 'ai', text: 'before close' } as const;
		const live = { id: 'live', timestamp: 2, source: 'ai', text: 'after reopen' } as const;
		setupSession({
			id: 'session-1',
			aiTabs: [
				createMockAITab({
					id: 'original',
					logs: [cached],
					saveToHistory: false,
					showThinking: 'sticky',
					inputValue: 'draft',
				}),
			],
		});
		await requestDesktopTabClose('session-1', 'original');
		window.maestro.web.requestReopenTab = vi.fn(async () => {
			useSessionStore.setState({
				sessions: [
					{
						...getSession(),
						inputMode: 'terminal',
						activeTerminalTabId: 'terminal',
						aiTabs: [
							createMockAITab({
								id: 'restored',
								logs: [live],
								saveToHistory: true,
								showThinking: 'off',
							}),
						],
					},
				],
			});
			return { tabId: 'restored' };
		});
		reopenDesktopTabIfNeeded(getSession());
		await waitFor(() => expect(getSession().activeTabId).toBe('restored'));
		expect(getSession().aiTabs[0]).toMatchObject({
			logs: [cached, live],
			saveToHistory: false,
			showThinking: 'sticky',
			inputValue: 'draft',
		});
		expect(getSession().inputMode).toBe('ai');
		expect(getSession().activeTerminalTabId).toBeNull();
	});

	it.each(['ai', 'file', 'empty'] as const)(
		'reopens the newest conversation after a queued close (previous history: %s)',
		async (previousHistory) => {
			const older = createMockAITab({ id: 'older', agentSessionId: 'older-provider' });
			setupSession({
				id: 'session-1',
				aiTabs: [createMockAITab({ id: 'original' }), createMockAITab({ id: 'other' })],
				unifiedClosedTabHistory:
					previousHistory === 'empty'
						? []
						: previousHistory === 'ai'
							? [{ type: 'ai', tab: older, closedAt: 1, unifiedIndex: 0 }]
							: [
									{
										type: 'file',
										tab: createMockFileTab({ id: 'old-file' }),
										closedAt: 1,
										unifiedIndex: 0,
									},
								],
			});
			const olderHistory = getSession().unifiedClosedTabHistory;
			let confirm!: (closed: boolean) => void;
			window.maestro.web.requestCloseTab = vi.fn(
				() =>
					new Promise<boolean>((resolve) => {
						confirm = resolve;
					})
			);
			const closing = requestDesktopTabClose('session-1', 'original');
			await waitFor(() => expect(window.maestro.web.requestCloseTab).toHaveBeenCalledOnce());
			// Both the store and keyboard path must enqueue behind the unconfirmed close.
			useTabStore.getState().reopenClosedTab();
			expect(window.maestro.web.requestReopenTab).not.toHaveBeenCalled();
			confirm(true);
			await closing;
			await waitFor(() => expect(getSession().activeTabId).toBe('restored'));
			expect(window.maestro.web.requestReopenTab).toHaveBeenCalledWith('session-1', 'original');
			expect(getSession().unifiedClosedTabHistory).toEqual(olderHistory);
			expect(getSession().filePreviewTabs).toEqual([]);
		}
	);

	it.each(['persisted', 'live', 'cleared'] as const)(
		'preserves newer %s browser text and images between inventory and reopen acknowledgement',
		async (edit) => {
			const cached = { id: 'cached', timestamp: 1, source: 'ai', text: 'before' } as const;
			const live = { id: 'live', timestamp: 2, source: 'ai', text: 'after' } as const;
			setupSession({
				id: 'session-1',
				aiTabs: [
					createMockAITab({
						id: 'original',
						inputValue: 'old draft',
						stagedImages: ['old-image'],
						logs: [cached],
					}),
				],
			});
			await requestDesktopTabClose('session-1', 'original');
			let confirm!: (value: { tabId: string }) => void;
			window.maestro.web.requestReopenTab = vi.fn(
				() =>
					new Promise((resolve) => {
						confirm = resolve;
					})
			);
			reopenDesktopTabIfNeeded(getSession());
			await waitFor(() => expect(window.maestro.web.requestReopenTab).toHaveBeenCalledOnce());
			// Desktop inventory exposes the canonical tab before the RPC response.
			useSessionStore.setState({
				sessions: [
					{
						...getSession(),
						aiTabs: [createMockAITab({ id: 'restored', inputValue: 'owner draft', logs: [live] })],
						unifiedTabOrder: [{ type: 'ai', id: 'restored' }],
					},
				],
			});
			const text = edit === 'cleared' ? '' : 'new browser draft';
			if (edit === 'persisted')
				updateAiTab('session-1', 'restored', (tab) => ({ ...tab, inputValue: text }));
			else setLiveDraft('restored', text); // Keystrokes have not flushed to tab.inputValue yet.
			const images = edit === 'cleared' ? [] : ['new-image'];
			updateAiTab('session-1', 'restored', (tab) => ({ ...tab, stagedImages: images }));
			confirm({ tabId: 'restored' });
			await waitFor(() => expect(getSession().unifiedClosedTabHistory).toEqual([]));
			expect(getSession().aiTabs[0]).toMatchObject({
				inputValue: text,
				stagedImages: images,
				logs: [cached, live],
			});
			expect(getSession().aiTabs.map((tab) => tab.id)).toEqual(['restored']);
		}
	);

	it.each(['text', 'images'] as const)(
		'restores untouched snapshot fields while preserving changed %s',
		async (field) => {
			setupSession({
				id: 'session-1',
				aiTabs: [
					createMockAITab({
						id: 'original',
						inputValue: 'saved draft',
						stagedImages: ['saved-image'],
					}),
				],
			});
			await requestDesktopTabClose('session-1', 'original');
			window.maestro.web.requestReopenTab = vi.fn(async () => {
				useSessionStore.setState({
					sessions: [{ ...getSession(), aiTabs: [createMockAITab({ id: 'restored' })] }],
				});
				updateAiTab('session-1', 'restored', (tab) => ({
					...tab,
					...(field === 'text' ? { inputValue: 'new text' } : { stagedImages: ['new-image'] }),
				}));
				return { tabId: 'restored' };
			});
			reopenDesktopTabIfNeeded(getSession());
			await waitFor(() => expect(getSession().unifiedClosedTabHistory).toEqual([]));
			expect(getSession().aiTabs[0]).toMatchObject({
				inputValue: field === 'text' ? 'new text' : 'saved draft',
				stagedImages: field === 'images' ? ['new-image'] : ['saved-image'],
			});
		}
	);

	it('preserves a live draft typed and then emptied even when inventory began empty', async () => {
		setupSession({
			id: 'session-1',
			aiTabs: [createMockAITab({ id: 'original', inputValue: 'old snapshot' })],
		});
		await requestDesktopTabClose('session-1', 'original');
		window.maestro.web.requestReopenTab = vi.fn(async () => {
			useSessionStore.setState({
				sessions: [{ ...getSession(), aiTabs: [createMockAITab({ id: 'restored' })] }],
			});
			const composer = useComposerInputStore.getState();
			composer.loadAiDraft('restored', '', 'off');
			composer.setAiValue('typed after inventory');
			setLiveDraft('restored', 'typed after inventory');
			composer.setAiValue('');
			setLiveDraft('restored', '');
			return { tabId: 'restored' };
		});
		reopenDesktopTabIfNeeded(getSession());
		await waitFor(() => expect(getSession().unifiedClosedTabHistory).toEqual([]));
		expect(getSession().aiTabs[0].inputValue).toBe('');
	});

	it('preserves deferred transcript loading under the owner-minted id', async () => {
		setupSession({
			id: 'session-1',
			aiTabs: [createMockAITab({ id: 'original' })],
			deferredContent: { tabIds: ['original'], commands: true },
		});
		await requestDesktopTabClose('session-1', 'original');
		expect(reopenDesktopTabIfNeeded(getSession())).toBe(true);
		await waitFor(() => expect(getSession().activeTabId).toBe('restored'));
		expect(getSession().deferredContent?.tabIds).toContain('restored');
	});

	it('keeps history when restore fails so the browser can retry', async () => {
		await requestDesktopTabClose('session-1', 'original');
		window.maestro.web.requestReopenTab = vi.fn().mockResolvedValue(null);
		reopenDesktopTabIfNeeded(getSession());
		await waitFor(() => expect(notifyToast).toHaveBeenCalled());
		expect(getSession().unifiedClosedTabHistory[0].tab.id).toBe('original');
		window.maestro.web.requestReopenTab = vi.fn().mockResolvedValue({ tabId: 'restored' });
		reopenDesktopTabIfNeeded(getSession());
		await waitFor(() => expect(getSession().activeTabId).toBe('restored'));
	});

	it('does not reopen the same entry twice when the shortcut is repeated before its reply', async () => {
		await requestDesktopTabClose('session-1', 'other');
		await requestDesktopTabClose('session-1', 'original');
		reopenDesktopTabIfNeeded(getSession());
		reopenDesktopTabIfNeeded(getSession());
		await waitFor(() => expect(getSession().activeTabId).toBe('restored'));
		expect(window.maestro.web.requestReopenTab).toHaveBeenCalledOnce();
		expect(getSession().unifiedClosedTabHistory.map((entry) => entry.tab.id)).toEqual(['other']);
	});
});

describe('a close issued while the web bridge reconnects (#2306)', () => {
	const bridgeWindow = window as unknown as Record<string, unknown>;
	const setBridgeState = (state: string) => {
		bridgeWindow.__MAESTRO_BRIDGE_STATE__ = state;
		window.dispatchEvent(new CustomEvent(WEB_BRIDGE_STATE_EVENT, { detail: { state } }));
	};
	const notSent = () =>
		new BridgeTransportError(
			'Not submitted: reconnecting to the host. Your current work is retained.',
			'BRIDGE_RECONNECTING',
			'not-sent',
			'web:requestCloseTab'
		);

	beforeEach(() => {
		resetTabHandlerStores();
		vi.mocked(notifyToast).mockClear();
		window.maestro.agentSessions.snapshotStarredTranscript = vi.fn().mockResolvedValue(undefined);
		setupSession({
			id: 'session-1',
			aiTabs: [createMockAITab({ id: 'original' }), createMockAITab({ id: 'other' })],
		});
		bridgeWindow.__MAESTRO_BRIDGE_STATE__ = 'reconnecting';
	});

	afterEach(() => {
		vi.useRealTimers();
		delete bridgeWindow.__MAESTRO_BRIDGE_STATE__;
	});

	it('waits for the reconnect and sends the close once more', async () => {
		window.maestro.web.requestCloseTab = vi
			.fn()
			.mockRejectedValueOnce(notSent())
			.mockResolvedValueOnce(true);

		const closing = requestDesktopTabClose('session-1', 'original');
		await waitFor(() => expect(window.maestro.web.requestCloseTab).toHaveBeenCalledTimes(1));
		setBridgeState('connected');

		expect(await closing).toBe(true);
		expect(window.maestro.web.requestCloseTab).toHaveBeenCalledTimes(2);
		expect(notifyToast).not.toHaveBeenCalled();
		expect(getSession().unifiedClosedTabHistory[0].tab.id).toBe('original');
	});

	it('says once that the close was not sent when the bridge stays down', async () => {
		vi.useFakeTimers();
		window.maestro.web.requestCloseTab = vi.fn().mockRejectedValue(notSent());

		const closing = requestDesktopTabClose('session-1', 'original');
		await vi.advanceTimersByTimeAsync(CLOSE_RECONNECT_WAIT_MS);

		expect(await closing).toBe(false);
		expect(window.maestro.web.requestCloseTab).toHaveBeenCalledTimes(1);
		expect(notifyToast).toHaveBeenCalledOnce();
		expect(notifyToast).toHaveBeenCalledWith(
			expect.objectContaining({ color: 'yellow', message: CLOSE_NOT_SENT_MESSAGE })
		);
	});
});
