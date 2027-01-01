/**
 * Tests for tabHelpers - AI multi-tab management utilities
 *
 * Functions tested:
 * - getActiveTab
 * - createTab
 * - closeTab (including skipHistory option for wizard tabs)
 * - reopenClosedTab
 * - closeFileTab
 * - addAiTabToUnifiedHistory
 * - reopenUnifiedClosedTab
 * - setActiveTab
 * - getWriteModeTab
 * - getBusyTabs
 * - getNavigableTabs
 * - navigateToNextTab
 * - navigateToPrevTab
 * - navigateToTabByIndex
 * - navigateToLastTab
 * - navigateToUnifiedTabByIndex
 * - navigateToLastUnifiedTab
 * - navigateToNextUnifiedTab
 * - navigateToPrevUnifiedTab
 * - createMergedSession
 * - hasActiveWizard
 * - hasStagedAttachments, hasDraft, hasWizardInteraction
 * - extractQuickTabName
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import { useUIStore } from '../../../renderer/stores/uiStore';
import {
	getActiveTab,
	getValidTabSelection,
	createTab,
	closeTab,
	reopenClosedTab,
	closeBrowserTab,
	closeFileTab,
	closeSketchTab,
	closeTerminalTab,
	focusFieldsForTabRef,
	resolveSingleViewTabRef,
	addAiTabToUnifiedHistory,
	reopenUnifiedClosedTab,
	reopenClosedAiTabById,
	setActiveTab,
	aiTabFocusFields,
	focusAiTabInSession,
	getWriteModeTab,
	getBusyTabs,
	getRunningJumpTab,
	getNavigableTabs,
	navigateToNextTab,
	navigateToPrevTab,
	navigateToTabByIndex,
	navigateToLastTab,
	navigateToUnifiedTabByIndex,
	navigateToUnifiedTabById,
	navigateToLastUnifiedTab,
	navigateToNextUnifiedTab,
	navigateToPrevUnifiedTab,
	navigateToClosestTerminalTab,
	createMergedSession,
	hasActiveWizard,
	hasStagedAttachments,
	hasDraft,
	getDraftText,
	hasWizardInteraction,
	flattenWizardIntoTab,
	extractQuickTabName,
	buildUnifiedTabs,
	revealAiTab,
	ensureInUnifiedTabOrder,
	getRepairedUnifiedTabOrder,
	moveActiveUnifiedTabToEdge,
	moveUnifiedTabToTarget,
	toggleReadOnlyModeFields,
	permissionModeFields,
	nextPermissionMode,
	setShowThinkingFields,
	findNextUnreadSession,
	findPreviousUnreadSession,
	resolveQueuedItemTarget,
	markOrphanRunningQueuedItem,
	markTabRunningQueuedItem,
	isSoleAiTabReplacement,
	aiTabRowStatus,
	groupHasUnreadTabs,
	computeUnreadGroupIds,
	computeQueuedTabIds,
	restoreOrphanedTab,
	findChatTab,
	settleTabThinkingState,
	settleAgentStateFromTabs,
	syncAgentStateToTabs,
	markTabBusyFromOutput,
	filterUnifiedTabOrderForUnread,
	groupFocusFields,
	isSessionIdLabel,
	visibleAiTabs,
	hasUnreadVisibleTab,
	isAwaitingComeHome,
	isQueuedItemTargetBusy,
} from '../../../renderer/utils/tabHelpers';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import type { LogEntry } from '../../../renderer/types';
import type {
	Session,
	AITab,
	ClosedTab,
	ClosedTabEntry,
	FilePreviewTab,
	TerminalTab,
	QueuedItem,
} from '../../../renderer/types';
import {
	createMockAITab as createMockTab,
	createMockBrowserTab,
	createMockDesignPick,
	createMockFileTab,
	createMockTerminalTab,
} from '../../helpers/mockTab';
import { createMockSession } from '../../helpers/mockSession';
import { clearLiveDraft, setLiveDraft } from '../../../renderer/utils/liveDraftStore';

// Mock the generateId function to return predictable IDs
vi.mock('../../../renderer/utils/ids', () => ({
	generateId: vi.fn(() => 'mock-generated-id'),
}));

function makeAiTabs(...specs: Array<string | Partial<AITab>>): AITab[] {
	return specs.map((spec) =>
		typeof spec === 'string' ? createMockTab({ id: spec }) : createMockTab(spec)
	);
}

function sessionWithUndefined(field: 'aiTabs' | 'closedTabHistory' | 'unifiedTabOrder'): Session {
	const session = createMockSession();
	(session as any)[field] = undefined;
	return session;
}

/** A tiled tab group of `refs`, focused on `focusedIndex` (-1 = no focus). */
function makeSplitGroup(
	refs: Array<{ type: 'ai' | 'file' | 'terminal' | 'browser'; id: string }>,
	focusedIndex: number,
	overrides: Record<string, unknown> = {}
) {
	return {
		id: 'g1',
		name: 'Group',
		createdAt: 0,
		focusedPaneId: focusedIndex >= 0 ? `leaf-${focusedIndex}` : null,
		layout: {
			kind: 'split',
			id: 'split-1',
			direction: 'row',
			sizes: refs.map(() => 1 / refs.length),
			children: refs.map((tab, i) => ({ kind: 'leaf', id: `leaf-${i}`, tab })),
		},
		...overrides,
	} as never;
}

describe('tabHelpers', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	describe('getActiveTab', () => {
		it('returns undefined for session with no tabs', () => {
			const session = createMockSession({ aiTabs: [], activeTabId: '' });
			expect(getActiveTab(session)).toBeUndefined();
		});

		it('returns undefined for session with undefined aiTabs', () => {
			const session = createMockSession();
			(session as any).aiTabs = undefined;
			expect(getActiveTab(session)).toBeUndefined();
		});

		it('returns the active tab when activeTabId matches', () => {
			const tab1 = createMockTab({ id: 'tab-1' });
			const tab2 = createMockTab({ id: 'tab-2' });
			const session = createMockSession({
				aiTabs: [tab1, tab2],
				activeTabId: 'tab-2',
			});

			const result = getActiveTab(session);
			expect(result).toBe(tab2);
		});

		it('returns first tab as fallback when activeTabId does not match', () => {
			const tab1 = createMockTab({ id: 'tab-1' });
			const tab2 = createMockTab({ id: 'tab-2' });
			const session = createMockSession({
				aiTabs: [tab1, tab2],
				activeTabId: 'non-existent-id',
			});

			const result = getActiveTab(session);
			expect(result).toBe(tab1);
		});
	});

	// A client's focus is its own, but the tabs it points at are shared: a peer
	// can close any of them, and a reconnect replaces the whole inventory.
	describe('getValidTabSelection', () => {
		const tabs = () => ({
			aiTabs: [createMockTab({ id: 'ai-1' }), createMockTab({ id: 'ai-2' })],
			filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
			browserTabs: [{ id: 'web-1' }] as any,
			terminalTabs: [{ id: 'term-1' }] as any,
		});

		it('keeps a selection whose tabs are all still there', () => {
			const session = createMockSession({
				...tabs(),
				activeTabId: 'ai-2',
				activeFileTabId: 'file-1',
				activeTerminalTabId: 'term-1',
				inputMode: 'ai',
			});

			expect(getValidTabSelection(session)).toEqual({
				activeTabId: 'ai-2',
				activeFileTabId: 'file-1',
				activeBrowserTabId: null,
				activeTerminalTabId: 'term-1',
				inputMode: 'ai',
			});
		});

		it('moves to another AI tab when the selected one is gone', () => {
			const session = createMockSession({ ...tabs(), activeTabId: 'closed-by-a-peer' });

			expect(getValidTabSelection(session).activeTabId).toBe('ai-1');
		});

		// On Web-Desktop the desktop performs every close, so the browser learns of
		// its own close here. It must land where closeTab() lands on the desktop.
		describe('when the AI tab in front was closed', () => {
			const strip = (overrides: Partial<Session> = {}) =>
				createMockSession({
					...tabs(),
					aiTabs: ['a', 'b', 'c', 'd'].map((id) => createMockTab({ id })),
					unifiedTabOrder: [
						{ type: 'ai', id: 'a' },
						{ type: 'ai', id: 'b' },
						{ type: 'file', id: 'file-1' },
						{ type: 'ai', id: 'c' },
						{ type: 'ai', id: 'd' },
					],
					inputMode: 'ai',
					...overrides,
				});
			const without = (session: Session, ...ids: string[]): Session => ({
				...session,
				aiTabs: session.aiTabs.filter((tab) => !ids.includes(tab.id)),
			});

			it.each(['a', 'b', 'c', 'd'])('lands where a desktop close of "%s" lands', (id) => {
				const before = strip({ activeTabId: id });
				const desktop = closeTab(before, id)!.session;
				const selection = getValidTabSelection(without(before, id), before);

				expect(selection.activeFileTabId ?? null).toBe(desktop.activeFileTabId ?? null);
				if (!desktop.activeFileTabId) expect(selection.activeTabId).toBe(desktop.activeTabId);
				expect(selection.inputMode).toBe(desktop.inputMode);
			});

			it('skips neighbors that closed in the same update', () => {
				const before = strip({ activeTabId: 'd', filePreviewTabs: [] });

				expect(getValidTabSelection(without(before, 'c', 'd'), before).activeTabId).toBe('b');
			});

			it('keeps the file tab in front when only the remembered AI tab closed', () => {
				const before = strip({ activeTabId: 'd', activeFileTabId: 'file-1' });

				expect(getValidTabSelection(without(before, 'd'), before).activeFileTabId).toBe('file-1');
			});

			it('keeps the sketch tab in front when only the remembered AI tab closed', () => {
				const before = strip({
					activeTabId: 'c',
					activeSketchTabId: 'sketch-1',
					sketchTabs: [{ id: 'sketch-1' }] as Session['sketchTabs'],
				});
				const selection = getValidTabSelection(without(before, 'c'), before);

				expect(selection.activeSketchTabId).toBe('sketch-1');
				expect(selection.activeFileTabId ?? null).toBeNull();
			});
		});

		// One rule for every tab kind and every client: closing the tab in front moves
		// focus to the tab on its left, and closing any other tab moves nothing.
		describe('closing any kind of tab', () => {
			const strip: Session['unifiedTabOrder'] = [
				{ type: 'ai', id: 'ai-1' },
				{ type: 'file', id: 'file-1' },
				{ type: 'ai', id: 'ai-2' },
				{ type: 'browser', id: 'web-1' },
				{ type: 'ai', id: 'ai-3' },
				{ type: 'sketch', id: 'sketch-1' },
				{ type: 'ai', id: 'ai-4' },
				{ type: 'terminal', id: 'term-1' },
			];
			const inFrontOf = (ref: Session['unifiedTabOrder'][number], remembered = 'ai-1') =>
				createMockSession({
					...tabs(),
					aiTabs: makeAiTabs('ai-1', 'ai-2', 'ai-3', 'ai-4'),
					sketchTabs: [{ id: 'sketch-1' }] as Session['sketchTabs'],
					unifiedTabOrder: strip,
					activeTabId: remembered,
					...focusFieldsForTabRef(ref),
				});
			const closeHere = (session: Session, { type, id }: Session['unifiedTabOrder'][number]) => {
				if (type === 'ai') return closeTab(session, id)!.session;
				if (type === 'file') return closeFileTab(session, id)!.session;
				if (type === 'browser') return closeBrowserTab(session, id)!.session;
				if (type === 'sketch') return closeSketchTab(session, id)!.session;
				return closeTerminalTab(session, id);
			};
			const closeByPeer = (session: Session, { id }: Session['unifiedTabOrder'][number]) => {
				const open = <T extends { id: string }>(list: T[] | undefined) =>
					(list ?? []).filter((tab) => tab.id !== id);
				const next: Session = {
					...session,
					aiTabs: open(session.aiTabs),
					filePreviewTabs: open(session.filePreviewTabs),
					browserTabs: open(session.browserTabs),
					sketchTabs: open(session.sketchTabs),
					terminalTabs: open(session.terminalTabs),
					unifiedTabOrder: open(session.unifiedTabOrder),
				};
				return { ...next, ...getValidTabSelection(next, session) };
			};

			afterEach(() => {
				useUIStore.setState({ showUnreadOnly: false });
			});

			it.each(strip.map((ref, index) => ({ ref, left: strip[index - 1] ?? strip[1] })))(
				'moves from $ref.id to $left.id, closed here or by a peer',
				({ ref, left }) => {
					const session = inFrontOf(ref);

					expect(resolveSingleViewTabRef(closeHere(session, ref))).toEqual(left);
					expect(resolveSingleViewTabRef(closeByPeer(session, ref))).toEqual(left);
				}
			);

			it.each(strip.filter((ref) => ref.type !== 'ai'))(
				'keeps $id in front when the remembered AI tab behind it closes',
				(ref) => {
					const session = { ...inFrontOf(ref), activeTabId: 'ai-3' };
					const remembered = { type: 'ai' as const, id: 'ai-3' };

					for (const next of [closeHere(session, remembered), closeByPeer(session, remembered)]) {
						expect(resolveSingleViewTabRef(next)).toEqual(ref);
						expect(next.activeTabId).toBe('ai-2');
					}
				}
			);

			it('never lands a non-AI close on a tab the unread filter hides', () => {
				useUIStore.setState({ showUnreadOnly: true });
				const front = { type: 'terminal' as const, id: 'term-1' };
				const session = inFrontOf(front);
				session.aiTabs = makeAiTabs('ai-1', { id: 'ai-2', hasUnread: true }, 'ai-3', 'ai-4');

				expect(resolveSingleViewTabRef(closeHere(session, front))).toEqual({
					type: 'ai',
					id: 'ai-2',
				});
			});
		});

		it('drops a file, browser or terminal selection whose tab is gone', () => {
			const session = createMockSession({
				...tabs(),
				activeTabId: 'ai-1',
				activeFileTabId: 'gone',
				activeBrowserTabId: 'gone',
				activeTerminalTabId: 'gone',
				inputMode: 'ai',
			});

			expect(getValidTabSelection(session)).toMatchObject({
				activeFileTabId: null,
				activeBrowserTabId: null,
				activeTerminalTabId: null,
			});
		});

		it('shows a browser tab only when no file tab is selected', () => {
			const withFile = createMockSession({
				...tabs(),
				activeFileTabId: 'file-1',
				activeBrowserTabId: 'web-1',
			});
			const withoutFile = createMockSession({
				...tabs(),
				activeFileTabId: null,
				activeBrowserTabId: 'web-1',
			});

			expect(getValidTabSelection(withFile).activeBrowserTabId).toBeNull();
			expect(getValidTabSelection(withoutFile).activeBrowserTabId).toBe('web-1');
		});

		// An agent may hold no visible AI tab at all: closing the last one is allowed
		// while a file, browser or terminal tab remains.
		describe('with no visible AI tab to fall back to', () => {
			const hiddenOnly = () => [createMockTab({ id: 'consult', hidden: true } as any)];

			it('lands on a remaining file tab when the selected one is gone', () => {
				const session = createMockSession({
					...tabs(),
					aiTabs: hiddenOnly(),
					activeFileTabId: 'closed-by-a-peer',
					inputMode: 'ai',
				});

				expect(getValidTabSelection(session)).toMatchObject({
					activeFileTabId: 'file-1',
					activeBrowserTabId: null,
					inputMode: 'ai',
				});
			});

			it('lands on a browser tab when no file tab remains', () => {
				const session = createMockSession({
					...tabs(),
					aiTabs: [],
					filePreviewTabs: [],
					activeFileTabId: 'closed-by-a-peer',
					inputMode: 'ai',
				});

				expect(getValidTabSelection(session)).toMatchObject({
					activeTabId: '',
					activeFileTabId: null,
					activeBrowserTabId: 'web-1',
					inputMode: 'ai',
				});
			});

			it('enters terminal mode when only a terminal remains', () => {
				const session = createMockSession({
					...tabs(),
					aiTabs: [],
					filePreviewTabs: [],
					browserTabs: [],
					activeBrowserTabId: 'closed-by-a-peer',
					inputMode: 'ai',
				});

				expect(getValidTabSelection(session)).toMatchObject({
					activeTerminalTabId: 'term-1',
					inputMode: 'terminal',
				});
			});

			it('selects nothing when no tab of any kind remains', () => {
				const session = createMockSession({
					aiTabs: [],
					filePreviewTabs: [],
					browserTabs: [],
					terminalTabs: [],
					activeTabId: 'gone',
					inputMode: 'ai',
				});

				expect(getValidTabSelection(session)).toEqual({
					activeTabId: '',
					activeFileTabId: null,
					activeBrowserTabId: null,
					activeTerminalTabId: null,
					inputMode: 'ai',
				});
			});
		});

		it('falls back to the AI tab, not another file tab, while an AI tab is visible', () => {
			const session = createMockSession({
				...tabs(),
				activeTabId: 'ai-2',
				activeFileTabId: 'closed-by-a-peer',
				inputMode: 'ai',
			});

			expect(getValidTabSelection(session)).toMatchObject({
				activeTabId: 'ai-2',
				activeFileTabId: null,
				activeBrowserTabId: null,
			});
		});

		it('leaves terminal mode when its terminal is gone', () => {
			const session = createMockSession({
				...tabs(),
				inputMode: 'terminal',
				activeTerminalTabId: 'gone',
			});

			expect(getValidTabSelection(session)).toMatchObject({
				inputMode: 'ai',
				activeTerminalTabId: null,
			});
		});

		it('keeps terminal mode, with no file or browser tab in front, while its terminal is there', () => {
			const session = createMockSession({
				...tabs(),
				inputMode: 'terminal',
				activeTerminalTabId: 'term-1',
				activeFileTabId: 'file-1',
				activeBrowserTabId: 'web-1',
			});

			expect(getValidTabSelection(session)).toMatchObject({
				inputMode: 'terminal',
				activeTerminalTabId: 'term-1',
				activeFileTabId: null,
				activeBrowserTabId: null,
			});
		});
	});

	describe('createTab', () => {
		// These tests assert insert-after-active placement; the setting defaults
		// to 'end', so opt into 'after-current' for the duration of this block.
		beforeEach(() => {
			useSettingsStore.setState({ newTabPlacement: 'after-current' });
		});

		it('pins a foreign History identity and restores its provider selections', () => {
			const session = createMockSession({ toolType: 'codex' });
			const result = createTab(session, {
				agentSessionId: 'claude-history',
				sourceProvider: 'claude-code',
				providerSessions: {
					'claude-code': {
						agentSessionId: 'claude-history',
						customModel: 'auto',
						customEffort: 'high',
						runOn: { type: 'provider' },
					},
					codex: { agentSessionId: 'codex-history', customModel: 'gpt' },
				},
			})!;
			expect(result.tab).toMatchObject({
				agentSessionId: 'claude-history',
				tabProvider: 'claude-code',
				customModel: 'auto',
				customEffort: 'high',
				runOn: { type: 'provider' },
			});
			expect(result.tab.pendingTranslation).toBeUndefined();
			expect(result.tab.providerSessions?.['claude-code']).toBeUndefined();
			expect(result.tab.providerSessions?.codex?.agentSessionId).toBe('codex-history');
			expect(result.session.unifiedTabOrder).toContainEqual({ type: 'ai', id: result.tab.id });
		});
		it('creates a new tab with default options', () => {
			const session = createMockSession({ aiTabs: [] });

			const result = createTab(session)!;

			expect(result.tab).toMatchObject({
				id: 'mock-generated-id',
				agentSessionId: null,
				name: null,
				starred: false,
				logs: [],
				inputValue: '',
				stagedImages: [],
				state: 'idle',
				saveToHistory: true,
			});
			expect(result.tab.createdAt).toBeDefined();
			expect(result.session.aiTabs).toHaveLength(1);
			expect(result.session.activeTabId).toBe('mock-generated-id');
		});

		it('carries pins read back with the conversation, and omits an empty list', () => {
			const pin = {
				id: 'pin-1',
				logId: 'log-1',
				source: 'user' as const,
				timestamp: 1,
				title: 'hello',
				excerpt: 'hello',
				pinnedAt: 2,
			};
			const session = createMockSession({ aiTabs: [] });

			expect(createTab(session, { pinnedMessages: [pin] })!.tab.pinnedMessages).toEqual([pin]);
			expect(createTab(session, { pinnedMessages: [] })!.tab).not.toHaveProperty('pinnedMessages');
		});

		it('adopts an id minted elsewhere instead of generating one', () => {
			// A web-desktop client draws the tab the DESKTOP just minted for it. The
			// id has to be the desktop's, or the inventory broadcast that follows
			// matches nothing and adds the same tab a second time.
			const session = createMockSession({ aiTabs: [] });

			const result = createTab(session, { id: 'desktop-minted-1' })!;

			expect(result.tab.id).toBe('desktop-minted-1');
			expect(result.session.activeTabId).toBe('desktop-minted-1');
			expect(result.session.unifiedTabOrder).toContainEqual({
				type: 'ai',
				id: 'desktop-minted-1',
			});
		});

		it('leaves any active tiled group so the new tab gets focus', () => {
			const session = createMockSession({
				aiTabs: [{ id: 'a', name: null, logs: [] }] as never,
				activeGroupId: 'g1',
				tabGroups: [makeSplitGroup([{ type: 'ai', id: 'a' }], 0, { name: 'G' })],
			});

			const result = createTab(session)!;

			expect(result.session.activeGroupId).toBeNull();
			expect(result.session.activeTabId).toBe('mock-generated-id');
		});

		it('leaves every visible-surface pointer alone when activate is false', () => {
			// Background create. The tab has to exist and be reachable, and NOTHING
			// the user is currently looking at may change - "created but invisible"
			// and "created and stole the view" are both failures.
			const session = createMockSession({
				aiTabs: [],
				activeTabId: 'was-active',
				activeFileTabId: 'file-1',
				activeBrowserTabId: 'browser-1',
				activeTerminalTabId: 'terminal-1',
				inputMode: 'terminal',
			});

			const result = createTab(session, { activate: false })!;

			expect(result.session.aiTabs).toHaveLength(1);
			expect(result.session.unifiedTabOrder).toContainEqual({
				type: 'ai',
				id: 'mock-generated-id',
			});
			expect(result.session.activeTabId).toBe('was-active');
			expect(result.session.activeFileTabId).toBe('file-1');
			expect(result.session.activeBrowserTabId).toBe('browser-1');
			expect(result.session.activeTerminalTabId).toBe('terminal-1');
			expect(result.session.inputMode).toBe('terminal');
		});

		it('creates a hidden tab that is never activated, even when activate is true', () => {
			// A focused tab the strip does not draw strands the user on it.
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'was-active' })],
				activeTabId: 'was-active',
			});

			const result = createTab(session, { hidden: true, activate: true })!;

			expect(result.tab.hidden).toBe(true);
			expect(result.session.activeTabId).toBe('was-active');
			// The order ref is kept, so revealing it restores its position.
			expect(result.session.unifiedTabOrder).toContainEqual({ type: 'ai', id: result.tab.id });
		});

		it('clears the higher-precedence surfaces when activate is true', () => {
			// The other half: a browser/file/terminal selection outranks the AI tab
			// in the render precedence, so activation that left one set would show
			// the old view and look like the new tab did nothing.
			const session = createMockSession({
				aiTabs: [],
				activeFileTabId: 'file-1',
				activeBrowserTabId: 'browser-1',
				activeTerminalTabId: 'terminal-1',
				inputMode: 'terminal',
			});

			const result = createTab(session, { activate: true })!;

			expect(result.session.activeTabId).toBe('mock-generated-id');
			expect(result.session.activeFileTabId).toBeNull();
			expect(result.session.activeBrowserTabId).toBeNull();
			expect(result.session.activeTerminalTabId).toBeNull();
			expect(result.session.inputMode).toBe('ai');
		});

		it('creates a tab with custom options', () => {
			const session = createMockSession({ aiTabs: [] });
			const options = {
				agentSessionId: 'claude-123',
				name: 'My Tab',
				starred: true,
				logs: [{ id: 'log-1', timestamp: 123, source: 'user' as const, text: 'test' }],
				usageStats: {
					inputTokens: 100,
					outputTokens: 50,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					totalCostUsd: 0.01,
					contextWindow: 200000,
				},
				saveToHistory: true,
			};

			const result = createTab(session, options)!;

			expect(result.tab.agentSessionId).toBe('claude-123');
			expect(result.tab.name).toBe('My Tab');
			expect(result.tab.starred).toBe(true);
			expect(result.tab.logs).toHaveLength(1);
			expect(result.tab.usageStats).toEqual(options.usageStats);
			expect(result.tab.saveToHistory).toBe(true);
		});

		it('creates a tab with showThinking option', () => {
			const session = createMockSession({ aiTabs: [] });

			// Default should be 'off'
			const defaultResult = createTab(session)!;
			expect(defaultResult.tab.showThinking).toBe('off');

			// Explicit 'on'
			const trueResult = createTab(session, { showThinking: 'on' })!;
			expect(trueResult.tab.showThinking).toBe('on');

			// Explicit 'off'
			const falseResult = createTab(session, { showThinking: 'off' })!;
			expect(falseResult.tab.showThinking).toBe('off');

			// Explicit 'sticky'
			const stickyResult = createTab(session, { showThinking: 'sticky' })!;
			expect(stickyResult.tab.showThinking).toBe('sticky');
		});

		it('appends tab to existing tabs', () => {
			const existingTab = createMockTab({ id: 'existing-tab' });
			const session = createMockSession({
				aiTabs: [existingTab],
				activeTabId: 'existing-tab',
			});

			const result = createTab(session)!;

			expect(result.session.aiTabs).toHaveLength(2);
			expect(result.session.aiTabs[0]).toBe(existingTab);
			expect(result.session.aiTabs[1]).toBe(result.tab);
		});

		it('sets new tab as active', () => {
			const existingTab = createMockTab({ id: 'existing-tab' });
			const session = createMockSession({
				aiTabs: [existingTab],
				activeTabId: 'existing-tab',
			});

			const result = createTab(session)!;

			expect(result.session.activeTabId).toBe(result.tab.id);
		});

		it('does NOT change the active tab or view when activate is false (background create)', () => {
			const existingTab = createMockTab({ id: 'existing-tab' });
			const session = createMockSession({
				aiTabs: [existingTab],
				activeTabId: 'existing-tab',
				activeBrowserTabId: 'browser-1',
				activeFileTabId: 'file-1',
				activeTerminalTabId: 'term-1',
				inputMode: 'terminal',
				activeGroupId: 'group-1',
			});

			const result = createTab(session, { activate: false })!;

			// The new tab is appended and ordered, but every focus-related field
			// is preserved so the user's visible view never changes.
			expect(result.session.aiTabs).toHaveLength(2);
			expect(result.session.aiTabs[1]).toBe(result.tab);
			expect(result.session.unifiedTabOrder).toContainEqual({ type: 'ai', id: result.tab.id });
			expect(result.session.activeTabId).toBe('existing-tab');
			expect(result.session.activeBrowserTabId).toBe('browser-1');
			expect(result.session.activeFileTabId).toBe('file-1');
			expect(result.session.activeTerminalTabId).toBe('term-1');
			expect(result.session.inputMode).toBe('terminal');
			// activeGroupId is preserved too: a background create must not leave the
			// active tiled group (doing so would let the group steal the panel).
			expect(result.session.activeGroupId).toBe('group-1');
		});

		it('clears activeBrowserTabId when creating a new AI tab', () => {
			const existingTab = createMockTab({ id: 'existing-tab' });
			const session = createMockSession({
				aiTabs: [existingTab],
				activeTabId: 'existing-tab',
				activeBrowserTabId: 'browser-1',
			});

			const result = createTab(session)!;

			expect(result.session.activeBrowserTabId).toBeNull();
			expect(result.session.activeTabId).toBe(result.tab.id);
		});

		it.each([
			{
				label: 'inserts new AI tab directly to the right of the active AI tab in unifiedTabOrder',
				overrides: {
					aiTabs: makeAiTabs('tab-a', 'tab-b', 'tab-c'),
					activeTabId: 'tab-b',
					unifiedTabOrder: [
						{ type: 'ai' as const, id: 'tab-a' },
						{ type: 'ai' as const, id: 'tab-b' },
						{ type: 'ai' as const, id: 'tab-c' },
					],
				},
				expectedOrder: (newId: string) => [
					{ type: 'ai', id: 'tab-a' },
					{ type: 'ai', id: 'tab-b' },
					{ type: 'ai', id: newId },
					{ type: 'ai', id: 'tab-c' },
				],
			},
			{
				label: 'inserts new AI tab directly to the right of an active terminal tab',
				overrides: {
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					terminalTabs: [
						createMockTerminalTab({ id: 'term-1', name: null, cwd: '', createdAt: 0 }),
					],
					activeTerminalTabId: 'term-1',
					inputMode: 'terminal' as const,
					unifiedTabOrder: [
						{ type: 'ai' as const, id: 'ai-1' },
						{ type: 'terminal' as const, id: 'term-1' },
					],
				},
				expectedOrder: (newId: string) => [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'terminal', id: 'term-1' },
					{ type: 'ai', id: newId },
				],
			},
			{
				label: 'inserts new AI tab directly to the right of an active file tab',
				overrides: {
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
					activeFileTabId: 'file-1',
					unifiedTabOrder: [
						{ type: 'ai' as const, id: 'ai-1' },
						{ type: 'file' as const, id: 'file-1' },
					],
				},
				expectedOrder: (newId: string) => [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
					{ type: 'ai', id: newId },
				],
			},
			{
				label: 'appends new AI tab when active tab cannot be located in unifiedTabOrder',
				overrides: {
					aiTabs: makeAiTabs('tab-a'),
					activeTabId: 'tab-a',
					unifiedTabOrder: [
						{ type: 'ai' as const, id: 'tab-a' },
						{ type: 'ai' as const, id: 'orphan-not-in-data' },
					],
				},
				expectedOrder: (newId: string) => [
					{ type: 'ai', id: 'tab-a' },
					{ type: 'ai', id: newId },
					{ type: 'ai', id: 'orphan-not-in-data' },
				],
			},
		])('$label', ({ overrides, expectedOrder }) => {
			const result = createTab(createMockSession(overrides))!;
			expect(result.session.unifiedTabOrder).toEqual(expectedOrder(result.tab.id));
		});
	});

	describe('closeTab', () => {
		it.each([
			{
				label: 'returns null for session with no tabs',
				session: () => createMockSession({ aiTabs: [] }),
				tabId: 'any-id',
			},
			{
				label: 'returns null for session with undefined aiTabs',
				session: () => sessionWithUndefined('aiTabs'),
				tabId: 'any-id',
			},
			{
				label: 'returns null if tab is not found',
				session: () => createMockSession({ aiTabs: makeAiTabs('tab-1') }),
				tabId: 'non-existent',
			},
		])('$label', ({ session, tabId }) => {
			expect(closeTab(session(), tabId)).toBeNull();
		});

		it('closes tab and adds to history', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1', 'tab-2'),
				activeTabId: 'tab-1',
				closedTabHistory: [],
			});

			const result = closeTab(session, 'tab-1');

			expect(result).not.toBeNull();
			expect(result!.closedTab.tab.id).toBe('tab-1');
			expect(result!.closedTab.index).toBe(0);
			expect(result!.closedTab.closedAt).toBeDefined();
			expect(result!.session.aiTabs).toHaveLength(1);
			expect(result!.session.aiTabs[0].id).toBe('tab-2');
		});

		// Main has no tab state of its own, so this notification is the ONLY way it
		// learns a tab went away (W1: an armed dispatch callback bound to a closed
		// tab used to sit armed until its hour-long timeout).
		describe('main-process tab-close notification', () => {
			const notify = () => window.maestro.tabs.notifyAiTabClosed as ReturnType<typeof vi.fn>;

			it('notifies main when a tab is really closed', () => {
				const session = createMockSession({
					id: 'agent-9',
					aiTabs: makeAiTabs('tab-1', 'tab-2'),
					activeTabId: 'tab-1',
				});

				closeTab(session, 'tab-1');

				expect(notify()).toHaveBeenCalledTimes(1);
				expect(notify()).toHaveBeenCalledWith('agent-9', 'tab-1');
			});

			it.each([
				{
					label: 'does not notify when the tab was not found',
					session: () => createMockSession({ aiTabs: makeAiTabs('tab-1') }),
					tabId: 'nope',
					opts: undefined,
				},
				{
					label:
						'does not notify for a busy tab - it survives as an orphan and stays a dispatch target',
					session: () =>
						createMockSession({
							id: 'agent-9',
							aiTabs: makeAiTabs({ id: 'tab-1', state: 'busy' }, 'tab-2'),
							activeTabId: 'tab-1',
						}),
					tabId: 'tab-1',
					opts: undefined,
				},
				{
					label: 'does not notify for a tab with queued items still to fire',
					session: () =>
						createMockSession({
							id: 'agent-9',
							aiTabs: makeAiTabs('tab-1', 'tab-2'),
							activeTabId: 'tab-1',
							executionQueue: [{ id: 'q-1', tabId: 'tab-1' } as unknown as QueuedItem],
						}),
					tabId: 'tab-1',
					opts: undefined,
				},
				{
					label: 'does not notify when the caller preserves tab-scoped work (snooze)',
					session: () =>
						createMockSession({
							id: 'agent-9',
							aiTabs: makeAiTabs('tab-1', 'tab-2'),
							activeTabId: 'tab-1',
						}),
					tabId: 'tab-1',
					opts: { preserveTabScopedWork: true },
				},
			])('$label', ({ session, tabId, opts }) => {
				closeTab(session(), tabId, false, opts);
				expect(notify()).not.toHaveBeenCalled();
			});
		});

		it.each([
			{
				label: 'selects previous tab (to the left) when active tab is closed',
				tabs: ['tab-1', 'tab-2', 'tab-3'],
				activeTabId: 'tab-2',
				closeId: 'tab-2',
				expectedActive: 'tab-1',
			},
			{
				label: 'selects previous tab when closing last tab in list',
				tabs: ['tab-1', 'tab-2'],
				activeTabId: 'tab-2',
				closeId: 'tab-2',
				expectedActive: 'tab-1',
			},
			{
				label: 'selects new first tab when closing first tab in list',
				tabs: ['tab-1', 'tab-2', 'tab-3'],
				activeTabId: 'tab-1',
				closeId: 'tab-1',
				expectedActive: 'tab-2',
			},
			{
				label: 'preserves activeTabId when closing non-active tab',
				tabs: ['tab-1', 'tab-2'],
				activeTabId: 'tab-1',
				closeId: 'tab-2',
				expectedActive: 'tab-1',
			},
		])('$label', ({ tabs, activeTabId, closeId, expectedActive }) => {
			const session = createMockSession({ aiTabs: makeAiTabs(...tabs), activeTabId });
			expect(closeTab(session, closeId)!.session.activeTabId).toBe(expectedActive);
		});

		it('creates fresh tab when closing the only tab', () => {
			const session = createMockSession({ aiTabs: makeAiTabs('tab-1'), activeTabId: 'tab-1' });

			const result = closeTab(session, 'tab-1');

			expect(result!.session.aiTabs).toHaveLength(1);
			expect(result!.session.aiTabs[0].id).toBe('mock-generated-id');
			expect(result!.session.activeTabId).toBe('mock-generated-id');
		});

		it('leaves zero AI tabs when closing the only AI tab beside a terminal tab', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1'),
				activeTabId: 'tab-1',
				terminalTabs: [{ id: 'term-1' }] as never,
				unifiedTabOrder: [
					{ type: 'terminal', id: 'term-1' },
					{ type: 'ai', id: 'tab-1' },
				],
			});

			const result = closeTab(session, 'tab-1');

			expect(result!.session.aiTabs).toHaveLength(0);
			expect(result!.session.activeTabId).toBe('');
			expect(result!.session.activeTerminalTabId).toBe('term-1');
			expect(result!.session.inputMode).toBe('terminal');
			expect(result!.session.unifiedTabOrder).toEqual([{ type: 'terminal', id: 'term-1' }]);
		});

		it('leaves zero AI tabs when closing the only AI tab beside a browser tab', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1'),
				activeTabId: 'tab-1',
				browserTabs: [createMockBrowserTab()] as never,
				unifiedTabOrder: [
					{ type: 'browser', id: 'browser-tab-1' },
					{ type: 'ai', id: 'tab-1' },
				],
			});

			const result = closeTab(session, 'tab-1');

			expect(result!.session.aiTabs).toHaveLength(0);
			expect(result!.session.activeTabId).toBe('');
			expect(result!.session.activeBrowserTabId).toBe('browser-tab-1');
		});

		it('does not crash closing the only AI tab beside a terminal tab in unread-filter mode', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1'),
				activeTabId: 'tab-1',
				terminalTabs: [{ id: 'term-1' }] as never,
				unifiedTabOrder: [
					{ type: 'terminal', id: 'term-1' },
					{ type: 'ai', id: 'tab-1' },
				],
			});

			const result = closeTab(session, 'tab-1', true);

			expect(result!.session.aiTabs).toHaveLength(0);
			expect(result!.session.activeTabId).toBe('');
		});

		describe('unread-filter neighbor selection', () => {
			function createFilteredSession(): Session {
				return createMockSession({
					aiTabs: makeAiTabs('read-left', 'active-tab', { id: 'unread-right', hasUnread: true }),
					activeTabId: 'active-tab',
					inputMode: 'ai',
					unifiedTabOrder: [
						{ type: 'ai', id: 'read-left' },
						{ type: 'ai', id: 'active-tab' },
						{ type: 'ai', id: 'unread-right' },
					],
				});
			}

			afterEach(() => {
				useUIStore.setState({ showUnreadOnly: false });
			});

			it('lands on the other visible unread tab, not the hidden read tab', () => {
				expect(closeTab(createFilteredSession(), 'active-tab', true)!.session.activeTabId).toBe(
					'unread-right'
				);
			});

			it('reads the live filter state when no override is passed', () => {
				useUIStore.setState({ showUnreadOnly: true });
				expect(closeTab(createFilteredSession(), 'active-tab')!.session.activeTabId).toBe(
					'unread-right'
				);
			});

			it('falls back to the plain left neighbor when the filter is off', () => {
				expect(closeTab(createFilteredSession(), 'active-tab')!.session.activeTabId).toBe(
					'read-left'
				);
			});

			it('falls back to the plain left neighbor when nothing visible survives', () => {
				const session = createMockSession({
					aiTabs: makeAiTabs('read-left', 'active-tab'),
					activeTabId: 'active-tab',
					inputMode: 'ai',
					unifiedTabOrder: [
						{ type: 'ai', id: 'read-left' },
						{ type: 'ai', id: 'active-tab' },
					],
				});

				expect(closeTab(session, 'active-tab', true)!.session.activeTabId).toBe('read-left');
			});

			it('lands on a visible terminal tab and switches the view to it', () => {
				const session = createMockSession({
					aiTabs: makeAiTabs('read-left', 'active-tab'),
					activeTabId: 'active-tab',
					inputMode: 'ai',
					terminalTabs: [{ id: 'term-1' }] as never,
					activeTerminalTabId: 'term-1',
					unifiedTabOrder: [
						{ type: 'ai', id: 'read-left' },
						{ type: 'terminal', id: 'term-1' },
						{ type: 'ai', id: 'active-tab' },
					],
				});

				const result = closeTab(session, 'active-tab', true);

				expect(result!.session.activeTerminalTabId).toBe('term-1');
				expect(result!.session.inputMode).toBe('terminal');
			});
		});

		it('clears activeTabId when the closed sole AI tab was not the active tab', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1'),
				activeTabId: 'tab-1-stale',
				inputMode: 'terminal',
				terminalTabs: [{ id: 'term-1' }] as never,
				activeTerminalTabId: 'term-1',
				unifiedTabOrder: [
					{ type: 'terminal', id: 'term-1' },
					{ type: 'ai', id: 'tab-1' },
				],
			});

			const result = closeTab(session, 'tab-1');

			expect(result!.session.aiTabs).toHaveLength(0);
			expect(result!.session.activeTabId).toBe('');
		});

		it('still creates a fresh tab when closing the only AI tab with no other tabs', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1'),
				activeTabId: 'tab-1',
				unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
			});

			const result = closeTab(session, 'tab-1');

			expect(result!.session.aiTabs).toHaveLength(1);
			expect(result!.session.activeTabId).toBe('mock-generated-id');
			expect(result!.session.unifiedTabOrder).toEqual([{ type: 'ai', id: 'mock-generated-id' }]);
		});

		describe('replacement tab defaults', () => {
			afterEach(() => {
				useSettingsStore.setState({ defaultSaveToHistory: true, defaultShowThinking: 'off' });
			});

			const closeLastTab = (closing: Partial<AITab> = {}) => {
				const tab = createMockTab({ id: 'tab-1', ...closing });
				const session = createMockSession({
					aiTabs: [tab],
					activeTabId: 'tab-1',
					unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
				});
				return closeTab(session, 'tab-1')!;
			};

			it.each([true, false])('honors defaultSaveToHistory = %s', (defaultSaveToHistory) => {
				useSettingsStore.setState({ defaultSaveToHistory });
				expect(closeLastTab().session.aiTabs[0].saveToHistory).toBe(defaultSaveToHistory);
			});

			it('honors defaultShowThinking', () => {
				useSettingsStore.setState({ defaultShowThinking: 'sticky' });
				expect(closeLastTab().session.aiTabs[0].showThinking).toBe('sticky');
			});

			it('leaves an explicit History off on the closed tab alone', () => {
				useSettingsStore.setState({ defaultSaveToHistory: true });
				const { session } = closeLastTab({ saveToHistory: false });
				expect(session.closedTabHistory[0].tab.saveToHistory).toBe(false);
			});
		});

		it('maintains max 25 items in closed tab history', () => {
			const existingHistory: ClosedTab[] = Array.from({ length: 25 }, (_, i) => ({
				tab: createMockTab({ id: `old-tab-${i}` }),
				index: 0,
				closedAt: Date.now() - i * 1000,
			}));
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1', 'tab-2'),
				activeTabId: 'tab-1',
				closedTabHistory: existingHistory,
			});

			const result = closeTab(session, 'tab-1');

			expect(result!.session.closedTabHistory).toHaveLength(25);
			expect(result!.session.closedTabHistory[0].tab.id).toBe('tab-1');
		});

		it.each([
			{
				label: 'skips adding to history when skipHistory option is true',
				options: { skipHistory: true },
				expectedLength: 0,
			},
			{
				label: 'adds to history when skipHistory option is false',
				options: { skipHistory: false },
				expectedLength: 1,
			},
			{
				label: 'adds to history by default when no options provided',
				options: undefined,
				expectedLength: 1,
			},
		])('$label', ({ options, expectedLength }) => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1', 'tab-2'),
				activeTabId: 'tab-1',
				closedTabHistory: [],
			});

			const result = options
				? closeTab(session, 'tab-1', false, options)
				: closeTab(session, 'tab-1');

			expect(result).not.toBeNull();
			expect(result!.session.aiTabs).toHaveLength(1);
			expect(result!.session.closedTabHistory).toHaveLength(expectedLength);
			if (expectedLength === 1) {
				expect(result!.session.closedTabHistory[0].tab.id).toBe('tab-1');
			}
		});

		it('preserves existing history when skipHistory is true', () => {
			const existingHistory: ClosedTab[] = [
				{ tab: createMockTab({ id: 'old-tab' }), index: 0, closedAt: Date.now() - 1000 },
			];
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1', 'tab-2'),
				activeTabId: 'tab-1',
				closedTabHistory: existingHistory,
			});

			const result = closeTab(session, 'tab-1', false, { skipHistory: true });

			expect(result).not.toBeNull();
			expect(result!.session.closedTabHistory).toHaveLength(1);
			expect(result!.session.closedTabHistory[0].tab.id).toBe('old-tab');
		});

		it('uses repaired order to find neighbor when unifiedTabOrder has stale refs', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1', 'tab-2'),
				activeTabId: 'tab-2',
				activeFileTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'ai', id: 'deleted-tab' },
					{ type: 'ai', id: 'tab-2' },
				],
			});

			const result = closeTab(session, 'tab-2');
			expect(result).not.toBeNull();
			expect(result!.session.activeTabId).toBe('tab-1');
		});

		it('keeps session busy and tracks the closed tab in orphanedThinkingTabs when its agent is still running', () => {
			const thinkingStartTime = Date.now();
			const session = createMockSession({
				aiTabs: makeAiTabs({ id: 'tab-busy', state: 'busy' }, { id: 'tab-idle', state: 'idle' }),
				activeTabId: 'tab-busy',
				state: 'busy',
				busySource: 'ai',
				thinkingStartTime,
			});

			const result = closeTab(session, 'tab-busy');

			expect(result).not.toBeNull();
			expect(result!.session.state).toBe('busy');
			expect(result!.session.busySource).toBe('ai');
			expect(result!.session.thinkingStartTime).toBe(thinkingStartTime);
			expect(result!.session.orphanedThinkingTabs).toHaveLength(1);
			expect(result!.session.orphanedThinkingTabs![0].id).toBe('tab-busy');
		});

		it.each([
			{
				label: 'keeps session busy when another tab is still busy',
				tabs: [
					{ id: 'tab-busy-1', state: 'busy' as const },
					{ id: 'tab-busy-2', state: 'busy' as const },
				],
				sessionState: 'busy' as const,
				busySource: 'ai' as const,
				closeId: 'tab-busy-1',
				expectedState: 'busy',
				expectedSource: 'ai',
			},
			{
				label: 'does not change session state when closing an idle tab',
				tabs: [
					{ id: 'tab-1', state: 'idle' as const },
					{ id: 'tab-2', state: 'idle' as const },
				],
				sessionState: 'idle' as const,
				busySource: undefined,
				closeId: 'tab-1',
				expectedState: 'idle',
				expectedSource: undefined,
			},
			{
				label: 'does not clear session busy state when busySource is terminal',
				tabs: [
					{ id: 'tab-1', state: 'busy' as const },
					{ id: 'tab-2', state: 'idle' as const },
				],
				sessionState: 'busy' as const,
				busySource: 'terminal' as const,
				closeId: 'tab-1',
				expectedState: 'busy',
				expectedSource: 'terminal',
			},
		])('$label', ({ tabs, sessionState, busySource, closeId, expectedState, expectedSource }) => {
			const session = createMockSession({
				aiTabs: makeAiTabs(...tabs),
				activeTabId: closeId,
				state: sessionState,
				...(busySource ? { busySource, thinkingStartTime: Date.now() } : {}),
			});

			const result = closeTab(session, closeId);

			expect(result).not.toBeNull();
			expect(result!.session.state).toBe(expectedState);
			if (expectedSource) expect(result!.session.busySource).toBe(expectedSource);
		});

		it('keeps session busy via orphanedThinkingTabs when closing the only (busy) tab and replacing it with a fresh idle tab', () => {
			const thinkingStartTime = Date.now();
			const session = createMockSession({
				aiTabs: makeAiTabs({ id: 'tab-only', state: 'busy' }),
				activeTabId: 'tab-only',
				state: 'busy',
				busySource: 'ai',
				thinkingStartTime,
			});

			const result = closeTab(session, 'tab-only');

			expect(result).not.toBeNull();
			expect(result!.session.aiTabs).toHaveLength(1);
			expect(result!.session.aiTabs[0].state).toBe('idle');
			expect(result!.session.state).toBe('busy');
			expect(result!.session.busySource).toBe('ai');
			expect(result!.session.thinkingStartTime).toBe(thinkingStartTime);
			expect(result!.session.orphanedThinkingTabs).toHaveLength(1);
			expect(result!.session.orphanedThinkingTabs![0].id).toBe('tab-only');
		});

		describe('execution queue preservation on close (fire-and-forget)', () => {
			const makeQueuedItem = (tabId: string, text: string): QueuedItem => ({
				id: `q-${text}`,
				timestamp: Date.now(),
				tabId,
				type: 'message',
				text,
			});

			it.each([
				{
					label:
						'keeps queued items for a closed background tab and orphans the tab so they still send',
					tabs: ['tab-1', 'tab-2'],
					closeId: 'tab-2',
					queuedTabId: 'tab-2',
					text: 'build api',
				},
				{
					label: 'keeps the queued item when the only tab is closed and orphans that tab',
					tabs: ['tab-1'],
					closeId: 'tab-1',
					queuedTabId: 'tab-1',
					text: 'deploy',
				},
			])('$label', ({ tabs, closeId, queuedTabId, text }) => {
				const session = createMockSession({
					aiTabs: makeAiTabs(...tabs),
					activeTabId: 'tab-1',
					executionQueue: [makeQueuedItem(queuedTabId, text)],
				});

				const result = closeTab(session, closeId);

				expect(result!.session.executionQueue).toHaveLength(1);
				expect(result!.session.executionQueue[0].tabId).toBe(queuedTabId);
				expect(result!.session.orphanedThinkingTabs).toHaveLength(1);
				expect(result!.session.orphanedThinkingTabs![0].id).toBe(closeId);
			});

			it("preserves each tab's queued items as that tab is closed", () => {
				let session = createMockSession({
					aiTabs: makeAiTabs('tab-1', 'tab-2', 'tab-3'),
					activeTabId: 'tab-1',
					executionQueue: [makeQueuedItem('tab-2', 'msg-b'), makeQueuedItem('tab-3', 'msg-c')],
				});

				session = closeTab(session, 'tab-2')!.session;
				expect(session.executionQueue).toHaveLength(2);
				expect(session.orphanedThinkingTabs?.map((t) => t.id)).toContain('tab-2');

				const result = closeTab(session, 'tab-3')!;
				expect(result.session.executionQueue).toHaveLength(2);
				expect(result.session.orphanedThinkingTabs?.map((t) => t.id)).toEqual(
					expect.arrayContaining(['tab-2', 'tab-3'])
				);
			});

			it('does not orphan a closed idle tab that has no queued items', () => {
				const session = createMockSession({
					aiTabs: makeAiTabs('tab-1', 'tab-2'),
					activeTabId: 'tab-1',
					executionQueue: [makeQueuedItem('tab-1', 'keep me')],
				});

				const result = closeTab(session, 'tab-2');

				expect(result!.session.executionQueue).toHaveLength(1);
				expect(result!.session.executionQueue[0].tabId).toBe('tab-1');
				expect(result!.session.orphanedThinkingTabs ?? []).toHaveLength(0);
			});
		});

		it('lands on the tiled group to the left of the closed tab', () => {
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tiled' }), createMockTab({ id: 'closing' })],
				activeTabId: 'closing',
				tabGroups: [
					{
						id: 'g1',
						name: 'Group',
						createdAt: 0,
						focusedPaneId: 'leaf-1',
						layout: { kind: 'leaf', id: 'leaf-1', tab: { type: 'ai', id: 'tiled' } },
					},
				],
				unifiedTabOrder: [
					{ type: 'group', id: 'g1' },
					{ type: 'ai', id: 'closing' },
				],
			});

			const result = closeTab(session, 'closing', false);

			expect(result!.session.activeGroupId).toBe('g1');
			expect(result!.session.activeTabId).toBe('tiled');
		});
	});

	describe('reopenClosedTab', () => {
		it('returns null when no closed tabs exist', () => {
			const session = createMockSession({ closedTabHistory: [] });
			expect(reopenClosedTab(session)).toBeNull();
		});

		it('returns null when closedTabHistory is undefined', () => {
			const session = createMockSession();
			(session as any).closedTabHistory = undefined;
			expect(reopenClosedTab(session)).toBeNull();
		});

		it('restores tab at original index', () => {
			const existingTab = createMockTab({ id: 'existing' });
			const closedTab = createMockTab({
				id: 'closed-tab',
				agentSessionId: null,
				name: 'Restored Tab',
			});
			const session = createMockSession({
				aiTabs: [existingTab],
				activeTabId: 'existing',
				closedTabHistory: [{ tab: closedTab, index: 0, closedAt: Date.now() }],
			});

			const result = reopenClosedTab(session);

			expect(result).not.toBeNull();
			expect(result!.wasDuplicate).toBe(false);
			expect(result!.session.aiTabs).toHaveLength(2);
			expect(result!.session.aiTabs[0].name).toBe('Restored Tab');
			expect(result!.session.activeTabId).toBe('mock-generated-id');
		});

		it('generates new ID for restored tab', () => {
			const closedTab = createMockTab({ id: 'old-id' });
			const session = createMockSession({
				aiTabs: [],
				closedTabHistory: [{ tab: closedTab, index: 0, closedAt: Date.now() }],
			});

			const result = reopenClosedTab(session);

			expect(result!.tab.id).toBe('mock-generated-id');
		});

		it('detects duplicate by agentSessionId and switches instead', () => {
			const existingTab = createMockTab({
				id: 'existing',
				agentSessionId: 'session-123',
			});
			const closedTab = createMockTab({
				id: 'closed',
				agentSessionId: 'session-123',
			});
			const session = createMockSession({
				aiTabs: [existingTab],
				activeTabId: 'some-other-tab',
				closedTabHistory: [{ tab: closedTab, index: 1, closedAt: Date.now() }],
			});

			const result = reopenClosedTab(session);

			expect(result).not.toBeNull();
			expect(result!.wasDuplicate).toBe(true);
			expect(result!.tab).toBe(existingTab);
			expect(result!.session.activeTabId).toBe('existing');
			expect(result!.session.aiTabs).toHaveLength(1);
		});

		it('does not consider null agentSessionId as duplicate', () => {
			const existingTab = createMockTab({
				id: 'existing',
				agentSessionId: null,
			});
			const closedTab = createMockTab({
				id: 'closed',
				agentSessionId: null,
			});
			const session = createMockSession({
				aiTabs: [existingTab],
				activeTabId: 'existing',
				closedTabHistory: [{ tab: closedTab, index: 0, closedAt: Date.now() }],
			});

			const result = reopenClosedTab(session);

			expect(result!.wasDuplicate).toBe(false);
			expect(result!.session.aiTabs).toHaveLength(2);
		});

		it('appends at end if original index exceeds current length', () => {
			const existingTab = createMockTab({ id: 'existing' });
			const closedTab = createMockTab({ id: 'closed', agentSessionId: null });
			const session = createMockSession({
				aiTabs: [existingTab],
				activeTabId: 'existing',
				closedTabHistory: [{ tab: closedTab, index: 10, closedAt: Date.now() }],
			});

			const result = reopenClosedTab(session);

			expect(result!.session.aiTabs).toHaveLength(2);
			expect(result!.session.aiTabs[1].id).toBe('mock-generated-id');
		});

		it('removes tab from history after restoration', () => {
			const closedTab1 = createMockTab({ id: 'closed-1', agentSessionId: null });
			const closedTab2 = createMockTab({ id: 'closed-2', agentSessionId: null });
			const session = createMockSession({
				aiTabs: [],
				closedTabHistory: [
					{ tab: closedTab1, index: 0, closedAt: Date.now() },
					{ tab: closedTab2, index: 0, closedAt: Date.now() - 1000 },
				],
			});

			const result = reopenClosedTab(session);

			expect(result!.session.closedTabHistory).toHaveLength(1);
			expect(result!.session.closedTabHistory[0].tab.id).toBe('closed-2');
		});
	});

	describe('setActiveTab', () => {
		it.each([
			{
				label: 'returns null for session with no tabs',
				session: () => createMockSession({ aiTabs: [] }),
				id: 'any-id',
			},
			{
				label: 'returns null for session with undefined aiTabs',
				session: () => sessionWithUndefined('aiTabs'),
				id: 'any-id',
			},
			{
				label: 'returns null if tab not found',
				session: () => createMockSession({ aiTabs: makeAiTabs('tab-1') }),
				id: 'non-existent',
			},
		])('$label', ({ session, id }) => {
			expect(setActiveTab(session(), id)).toBeNull();
		});

		it('returns same session object when already active', () => {
			const tab = createMockTab({ id: 'tab-1' });
			const session = createMockSession({ aiTabs: [tab], activeTabId: 'tab-1' });

			const result = setActiveTab(session, 'tab-1');

			expect(result!.session).toBe(session);
			expect(result!.tab).toBe(tab);
		});

		it('updates activeTabId when switching tabs', () => {
			const [tab1, tab2] = makeAiTabs('tab-1', 'tab-2');
			const session = createMockSession({ aiTabs: [tab1, tab2], activeTabId: 'tab-1' });

			const result = setActiveTab(session, 'tab-2');

			expect(result!.session.activeTabId).toBe('tab-2');
			expect(result!.tab).toBe(tab2);
		});

		it.each([
			{
				label: 'clears activeFileTabId when selecting an AI tab',
				overrides: { activeFileTabId: 'file-tab-1' },
				expected: { activeFileTabId: null, activeTabId: 'tab-1' },
			},
			{
				label: 'switches inputMode to ai when selecting an AI tab from terminal mode',
				overrides: { inputMode: 'terminal' as const },
				expected: { inputMode: 'ai' },
			},
			{
				label:
					'clears activeBrowserTabId when selecting an AI tab (regression: browser outranks AI)',
				overrides: { activeBrowserTabId: 'browser-tab-1', inputMode: 'ai' as const },
				expected: { activeBrowserTabId: null, activeTabId: 'tab-1' },
			},
		])('$label', ({ overrides, expected }) => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1'),
				activeTabId: 'tab-1',
				...overrides,
			});

			const result = setActiveTab(session, 'tab-1');

			expect(result!.session).not.toBe(session);
			expect(result!.session).toMatchObject(expected);
		});

		it('activates the group and focuses the pane when selecting a tiled AI tab', () => {
			const [standalone, grouped] = makeAiTabs('tab-1', 'grouped-ai');
			const session = createMockSession({
				aiTabs: [standalone, grouped],
				activeTabId: 'tab-1',
				activeGroupId: null,
				inputMode: 'ai',
				unifiedTabOrder: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'group', id: 'g1' },
				],
				tabGroups: [
					makeSplitGroup(
						[
							{ type: 'ai', id: 'other-grouped' },
							{ type: 'ai', id: 'grouped-ai' },
						],
						0
					),
				],
			});

			const result = setActiveTab(session, 'grouped-ai');

			expect(result!.tab).toBe(grouped);
			expect(result!.session.activeGroupId).toBe('g1');
			expect(result!.session.tabGroups[0].focusedPaneId).toBe('leaf-1');
			expect(result!.session.activeTabId).toBe('grouped-ai');
			expect(result!.session.activeFileTabId).toBeNull();
			expect(result!.session.activeBrowserTabId).toBeNull();
			expect(result!.session.activeTerminalTabId).toBeNull();
			expect(result!.session.inputMode).toBe('ai');
		});

		it('clears activeGroupId when selecting a standalone AI tab while a group is active', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1', 'grouped-ai'),
				activeTabId: 'tab-1',
				activeGroupId: 'g1',
				inputMode: 'ai',
				tabGroups: [makeSplitGroup([{ type: 'ai', id: 'grouped-ai' }], 0)],
			});

			const result = setActiveTab(session, 'tab-1');

			expect(result!.session).not.toBe(session);
			expect(result!.session.activeGroupId).toBeNull();
			expect(result!.session.activeTabId).toBe('tab-1');
		});
	});

	describe('aiTabFocusFields', () => {
		it('clears all non-AI active-tab ids and forces AI mode', () => {
			const fields = aiTabFocusFields('tab-1');
			expect(fields).toEqual({
				activeTabId: 'tab-1',
				activeFileTabId: null,
				activeTerminalTabId: null,
				activeBrowserTabId: null,
				activeSketchTabId: null,
				inputMode: 'ai',
				// Landing on an AI tab exits any active tiled group (tab tiling).
				activeGroupId: null,
			});
		});

		it('omits activeTabId when no tabId is given (keep current AI tab)', () => {
			const fields = aiTabFocusFields();
			expect(fields).not.toHaveProperty('activeTabId');
			expect(fields).toEqual({
				activeFileTabId: null,
				activeTerminalTabId: null,
				activeBrowserTabId: null,
				activeSketchTabId: null,
				inputMode: 'ai',
				// Landing on an AI tab exits any active tiled group (tab tiling).
				activeGroupId: null,
			});
		});

		it('produces a patch that lands on the AI tab regardless of prior view', () => {
			// Spreading the patch over a session last viewed on a browser tab must
			// surface the AI tab, not the browser tab.
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tab-1' })],
				activeTabId: 'tab-1',
				activeFileTabId: 'file-1',
				activeTerminalTabId: 'term-1',
				activeBrowserTabId: 'browser-1',
				inputMode: 'ai',
			});

			const next = { ...session, ...aiTabFocusFields('tab-1') };

			expect(next.activeFileTabId).toBeNull();
			expect(next.activeTerminalTabId).toBeNull();
			expect(next.activeBrowserTabId).toBeNull();
			expect(next.activeTabId).toBe('tab-1');
			expect(next.inputMode).toBe('ai');
		});
	});

	// Shared group-activation patch. The bug it fixes: the shared AI input targets
	// session.activeTabId, so a group activated without syncing that id sends the
	// user's message into a standalone tab that isn't even in the group.
	describe('groupFocusFields', () => {
		const makeGroup = makeSplitGroup;

		it('points activeTabId at the focused AI pane', () => {
			const fields = groupFocusFields(
				makeGroup(
					[
						{ type: 'ai', id: 'tab-1' },
						{ type: 'ai', id: 'tab-2' },
					],
					1
				)
			);

			expect(fields).toEqual({
				activeGroupId: 'g1',
				activeTabId: 'tab-2',
				activeFileTabId: null,
				activeBrowserTabId: null,
				activeSketchTabId: null,
				activeTerminalTabId: null,
				inputMode: 'ai',
			});
		});

		it('retargets a stale activeTabId that points outside the group', () => {
			// The reported bug: clicking the group chip while a standalone tab was
			// active left the composer aimed at that standalone tab, so messages typed
			// into a visible tile landed in an invisible conversation.
			const session = createMockSession({
				aiTabs: [
					createMockTab({ id: 'standalone' }),
					createMockTab({ id: 'tiled-1' }),
					createMockTab({ id: 'tiled-2' }),
				],
				activeTabId: 'standalone',
				activeGroupId: null,
			});
			const group = makeGroup(
				[
					{ type: 'ai', id: 'tiled-1' },
					{ type: 'ai', id: 'tiled-2' },
				],
				0
			);

			const next = { ...session, ...groupFocusFields(group) };

			expect(next.activeGroupId).toBe('g1');
			expect(next.activeTabId).toBe('tiled-1');
		});

		it('clears the standalone ids that outrank the group in render precedence', () => {
			const session = createMockSession({
				activeFileTabId: 'file-1',
				activeTerminalTabId: 'term-1',
				activeBrowserTabId: 'browser-1',
				inputMode: 'terminal',
			});

			const next = {
				...session,
				...groupFocusFields(makeGroup([{ type: 'ai', id: 'tab-1' }], 0)),
			};

			expect(next.activeFileTabId).toBeNull();
			expect(next.activeTerminalTabId).toBeNull();
			expect(next.activeBrowserTabId).toBeNull();
			expect(next.inputMode).toBe('ai');
		});

		it('leaves activeTabId alone when the focused pane is a non-AI tab', () => {
			// MainPanelContent hides the input entirely in this case, so there is
			// nothing to target and retargeting would be noise.
			const fields = groupFocusFields(
				makeGroup(
					[
						{ type: 'ai', id: 'tab-1' },
						{ type: 'file', id: 'file-1' },
					],
					1
				)
			);

			expect(fields).not.toHaveProperty('activeTabId');
			expect(fields.activeGroupId).toBe('g1');
		});

		it('falls back to the first AI pane when the group has no focused pane', () => {
			// With no resolvable focused leaf the input still RENDERS (the non-AI check
			// needs a leaf to conclude anything), so it needs a target inside the group.
			const fields = groupFocusFields(
				makeGroup(
					[
						{ type: 'file', id: 'file-1' },
						{ type: 'ai', id: 'tab-2' },
					],
					-1
				)
			);

			expect(fields.activeTabId).toBe('tab-2');
		});

		it('falls back to the first AI pane when focusedPaneId is stale', () => {
			const fields = groupFocusFields(
				makeGroup([{ type: 'ai', id: 'tab-1' }], 0, { focusedPaneId: 'leaf-gone' })
			);

			expect(fields.activeTabId).toBe('tab-1');
		});

		it('omits activeTabId for an all-non-AI group', () => {
			const fields = groupFocusFields(
				makeGroup(
					[
						{ type: 'terminal', id: 'term-1' },
						{ type: 'browser', id: 'browser-1' },
					],
					-1
				)
			);

			expect(fields).not.toHaveProperty('activeTabId');
		});
	});

	// Shared jump transform behind toasts, deep links, and the thinking status pill.
	describe('getRunningJumpTab', () => {
		it('prefers the active tab when it is the busy one', () => {
			const session = createMockSession({
				aiTabs: [
					createMockTab({ id: 'tab-1', state: 'busy' }),
					createMockTab({ id: 'tab-2', state: 'busy' }),
				],
				activeTabId: 'tab-2',
			});
			expect(getRunningJumpTab(session)?.id).toBe('tab-2');
		});

		it('picks the first busy open tab when the active tab is idle', () => {
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tab-1' }), createMockTab({ id: 'tab-2', state: 'busy' })],
				activeTabId: 'tab-1',
			});
			expect(getRunningJumpTab(session)?.id).toBe('tab-2');
		});

		it('falls back to a busy tab the user closed mid-turn', () => {
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tab-1' })],
				activeTabId: 'tab-1',
				orphanedThinkingTabs: [
					createMockTab({ id: 'parked', state: 'idle' }),
					createMockTab({ id: 'orphan-1', state: 'busy' }),
				],
			});
			expect(getRunningJumpTab(session)?.id).toBe('orphan-1');
		});

		it('skips hidden consult tabs and returns undefined when nothing runs', () => {
			const session = createMockSession({
				aiTabs: [
					createMockTab({ id: 'tab-1' }),
					createMockTab({ id: 'consult', state: 'busy', hidden: true }),
				],
				activeTabId: 'tab-1',
			});
			expect(getRunningJumpTab(session)).toBeUndefined();
		});
	});

	describe('focusAiTabInSession', () => {
		it('lands on an open tab and clears every non-AI view', () => {
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tab-1' }), createMockTab({ id: 'tab-2' })],
				activeTabId: 'tab-1',
				activeFileTabId: 'file-1',
				activeTerminalTabId: 'term-1',
				activeBrowserTabId: 'browser-1',
				inputMode: 'terminal',
			});

			const next = focusAiTabInSession(session, 'tab-2');

			expect(next.activeTabId).toBe('tab-2');
			expect(next.activeFileTabId).toBeNull();
			expect(next.activeTerminalTabId).toBeNull();
			expect(next.activeBrowserTabId).toBeNull();
			expect(next.inputMode).toBe('ai');
		});

		it('reveals a hidden cross-agent consult tab it jumps to', () => {
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tab-1' }), createMockTab({ id: 'tab-hidden', hidden: true })],
				activeTabId: 'tab-1',
			});

			const next = focusAiTabInSession(session, 'tab-hidden');

			expect(next.activeTabId).toBe('tab-hidden');
			expect(next.aiTabs.find((t) => t.id === 'tab-hidden')?.hidden).toBe(false);
		});

		it('reopens a closed tab from history instead of landing on the active one', () => {
			const closed = createMockTab({ id: 'closed-1', agentSessionId: 'session-closed' });
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tab-1' })],
				activeTabId: 'tab-1',
				unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
				unifiedClosedTabHistory: [
					{ type: 'ai' as const, tab: closed, unifiedIndex: 0, closedAt: Date.now() },
				],
			});

			const next = focusAiTabInSession(session, 'closed-1');

			expect(next.aiTabs).toHaveLength(2);
			expect(next.activeTabId).not.toBe('tab-1');
			expect(next.inputMode).toBe('ai');
		});

		it('reopens a busy tab closed mid-turn that is no longer in the closed-tab history', () => {
			const orphan = createMockTab({ id: 'orphan-1', state: 'busy' });
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tab-1' })],
				activeTabId: 'tab-1',
				unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
				unifiedClosedTabHistory: [],
				closedTabHistory: [],
				orphanedThinkingTabs: [orphan],
				activeGroupId: 'group-1',
			});

			const next = focusAiTabInSession(session, 'orphan-1');

			expect(next.aiTabs.map((t) => t.id)).toEqual(['tab-1', 'orphan-1']);
			expect(next.activeTabId).toBe('orphan-1');
			expect(next.orphanedThinkingTabs).toBeUndefined();
			expect(next.unifiedTabOrder).toContainEqual({ type: 'ai', id: 'orphan-1' });
			expect(next.activeGroupId).toBeNull();
			expect(next.inputMode).toBe('ai');
		});

		it('forces the AI view without changing the active tab when no tabId is given', () => {
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tab-1' })],
				activeTabId: 'tab-1',
				activeBrowserTabId: 'browser-1',
			});

			const next = focusAiTabInSession(session);

			expect(next.activeTabId).toBe('tab-1');
			expect(next.activeBrowserTabId).toBeNull();
			expect(next.inputMode).toBe('ai');
		});

		it('falls back to the AI view when the requested tab is gone entirely', () => {
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'tab-1' })],
				activeTabId: 'tab-1',
				unifiedClosedTabHistory: [],
				closedTabHistory: [],
			});

			const next = focusAiTabInSession(session, 'does-not-exist');

			expect(next.activeTabId).toBe('tab-1');
			expect(next.inputMode).toBe('ai');
		});
	});

	describe('isSoleAiTabReplacement', () => {
		const single = (id: string, overrides: Partial<Session> = {}) =>
			createMockSession({
				id: 'session-1',
				inputMode: 'ai',
				aiTabs: makeAiTabs(id),
				activeTabId: id,
				...overrides,
			});

		it('detects the sole AI tab being swapped for a fresh one', () => {
			expect(isSoleAiTabReplacement('session-1', ['old-tab'], single('fresh-tab'))).toBe(true);
		});

		it.each([
			{
				label: 'returns false when the single tab id is unchanged',
				prevId: 'session-1',
				prevTabs: ['tab-1'],
				next: () => single('tab-1'),
			},
			{
				label: 'returns false when the previous session was a different agent',
				prevId: 'session-2',
				prevTabs: ['old-tab'],
				next: () => single('fresh-tab'),
			},
			{
				label: 'returns false when there was more than one tab before',
				prevId: 'session-1',
				prevTabs: ['a', 'b'],
				next: () => single('fresh-tab'),
			},
			{
				label: 'returns false when more than one tab remains',
				prevId: 'session-1',
				prevTabs: ['old-tab'],
				next: () => single('fresh-tab', { aiTabs: makeAiTabs('fresh-tab', 'other') }),
			},
			{
				label: 'returns false when the view is not in AI mode (e.g. terminal showing)',
				prevId: 'session-1',
				prevTabs: ['old-tab'],
				next: () => single('fresh-tab', { inputMode: 'terminal' }),
			},
		])('$label', ({ prevId, prevTabs, next }) => {
			expect(isSoleAiTabReplacement(prevId, prevTabs, next())).toBe(false);
		});

		it('returns false for a null/undefined session', () => {
			expect(isSoleAiTabReplacement('session-1', ['old-tab'], null)).toBe(false);
			expect(isSoleAiTabReplacement('session-1', ['old-tab'], undefined)).toBe(false);
		});
	});

	describe('getWriteModeTab', () => {
		it.each([
			{
				label: 'returns undefined for session with no tabs',
				session: () => createMockSession({ aiTabs: [] }),
			},
			{
				label: 'returns undefined for session with undefined aiTabs',
				session: () => sessionWithUndefined('aiTabs'),
			},
			{
				label: 'returns undefined when no tab is busy',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs({ id: 'tab-1', state: 'idle' }, { id: 'tab-2', state: 'idle' }),
					}),
			},
		])('$label', ({ session }) => {
			expect(getWriteModeTab(session())).toBeUndefined();
		});

		it.each([
			{
				label: 'returns the busy tab',
				tabs: [
					{ id: 'tab-1', state: 'idle' as const },
					{ id: 'tab-2', state: 'busy' as const },
				],
				expectedId: 'tab-2',
			},
			{
				label: 'returns first busy tab when multiple are busy',
				tabs: [
					{ id: 'tab-1', state: 'busy' as const },
					{ id: 'tab-2', state: 'busy' as const },
				],
				expectedId: 'tab-1',
			},
		])('$label', ({ tabs, expectedId }) => {
			const aiTabs = makeAiTabs(...tabs);
			expect(getWriteModeTab(createMockSession({ aiTabs }))?.id).toBe(expectedId);
		});
	});

	describe('getBusyTabs', () => {
		it.each([
			{
				label: 'returns empty array for session with no tabs',
				session: () => createMockSession({ aiTabs: [] }),
			},
			{
				label: 'returns empty array for session with undefined aiTabs',
				session: () => sessionWithUndefined('aiTabs'),
			},
			{
				label: 'returns empty array when no tabs are busy',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs({ id: 'tab-1', state: 'idle' }, { id: 'tab-2', state: 'idle' }),
					}),
			},
		])('$label', ({ session }) => {
			expect(getBusyTabs(session())).toEqual([]);
		});

		it('returns all busy tabs', () => {
			const [tab1, tab2, tab3] = makeAiTabs(
				{ id: 'tab-1', state: 'busy' },
				{ id: 'tab-2', state: 'idle' },
				{ id: 'tab-3', state: 'busy' }
			);
			const result = getBusyTabs(createMockSession({ aiTabs: [tab1, tab2, tab3] }));

			expect(result).toHaveLength(2);
			expect(result).toContain(tab1);
			expect(result).toContain(tab3);
		});

		it('ignores busy orphaned tabs by default', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs({ id: 'tab-1', state: 'idle' }),
				orphanedThinkingTabs: makeAiTabs({ id: 'orphan-1', state: 'busy' }),
			});
			expect(getBusyTabs(session)).toEqual([]);
		});

		it('includes busy orphaned tabs when includeOrphans is set', () => {
			const orphan = createMockTab({ id: 'orphan-1', state: 'busy' });
			const session = createMockSession({
				aiTabs: makeAiTabs({ id: 'tab-1', state: 'idle' }),
				orphanedThinkingTabs: [orphan],
			});

			const result = getBusyTabs(session, { includeOrphans: true });
			expect(result).toEqual([orphan]);
		});

		it('counts an orphan as a busy writer even when the fresh aiTab is idle', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs({ id: 'fresh', state: 'idle', readOnlyMode: false }),
				orphanedThinkingTabs: makeAiTabs({ id: 'orphan-1', state: 'busy', readOnlyMode: false }),
			});

			const busy = getBusyTabs(session, { includeOrphans: true });
			expect(busy).toHaveLength(1);
			expect(busy.every((tab) => tab.readOnlyMode === true)).toBe(false);
		});
	});

	describe('getNavigableTabs', () => {
		it('returns empty array for session with no tabs', () => {
			const session = createMockSession({ aiTabs: [] });
			expect(getNavigableTabs(session)).toEqual([]);
		});

		it('returns empty array for session with undefined aiTabs', () => {
			const session = createMockSession();
			(session as any).aiTabs = undefined;
			expect(getNavigableTabs(session)).toEqual([]);
		});

		it('returns all tabs when showUnreadOnly is false', () => {
			const tab1 = createMockTab({ id: 'tab-1', hasUnread: false });
			const tab2 = createMockTab({ id: 'tab-2', hasUnread: true });
			const tab3 = createMockTab({ id: 'tab-3', hasUnread: false });
			const session = createMockSession({ aiTabs: [tab1, tab2, tab3] });

			const result = getNavigableTabs(session, false);

			expect(result).toHaveLength(3);
			expect(result).toContain(tab1);
			expect(result).toContain(tab2);
			expect(result).toContain(tab3);
		});

		it('returns same array as session.aiTabs when showUnreadOnly is false', () => {
			const tab1 = createMockTab({ id: 'tab-1' });
			const tab2 = createMockTab({ id: 'tab-2' });
			const session = createMockSession({ aiTabs: [tab1, tab2] });

			const result = getNavigableTabs(session, false);

			expect(result).toBe(session.aiTabs);
		});

		it('excludes hidden tabs so tab-cycling never lands on one', () => {
			const tab1 = createMockTab({ id: 'tab-1' });
			const consult = createMockTab({ id: 'consult', hidden: true });
			const session = createMockSession({ aiTabs: [tab1, consult] });

			expect(getNavigableTabs(session).map((t) => t.id)).toEqual(['tab-1']);
		});

		it('excludes hidden tabs from the unread filter too', () => {
			const tab1 = createMockTab({ id: 'tab-1', hasUnread: true });
			const consult = createMockTab({ id: 'consult', hidden: true, hasUnread: true });
			const session = createMockSession({ aiTabs: [tab1, consult] });

			expect(getNavigableTabs(session, true).map((t) => t.id)).toEqual(['tab-1']);
		});

		it('returns only unread tabs when showUnreadOnly is true', () => {
			const tab1 = createMockTab({ id: 'tab-1', hasUnread: false });
			const tab2 = createMockTab({ id: 'tab-2', hasUnread: true });
			const tab3 = createMockTab({ id: 'tab-3', hasUnread: true });
			const session = createMockSession({ aiTabs: [tab1, tab2, tab3] });

			const result = getNavigableTabs(session, true);

			expect(result).toHaveLength(2);
			expect(result).toContain(tab2);
			expect(result).toContain(tab3);
		});

		it('includes tabs with draft input when showUnreadOnly is true', () => {
			const tab1 = createMockTab({ id: 'tab-1', hasUnread: false, inputValue: '' });
			const tab2 = createMockTab({ id: 'tab-2', hasUnread: false, inputValue: 'draft text' });
			const tab3 = createMockTab({ id: 'tab-3', hasUnread: false, inputValue: '   ' });
			const session = createMockSession({ aiTabs: [tab1, tab2, tab3] });

			const result = getNavigableTabs(session, true);

			expect(result).toHaveLength(1);
			expect(result).toContain(tab2);
		});

		it('includes tabs with staged images when showUnreadOnly is true', () => {
			const tab1 = createMockTab({ id: 'tab-1', hasUnread: false, stagedImages: [] });
			const tab2 = createMockTab({ id: 'tab-2', hasUnread: false, stagedImages: ['image-data'] });
			const session = createMockSession({ aiTabs: [tab1, tab2] });

			const result = getNavigableTabs(session, true);

			expect(result).toHaveLength(1);
			expect(result).toContain(tab2);
		});

		it('includes idle tabs with queued execution items when showUnreadOnly is true', () => {
			const tab1 = createMockTab({ id: 'tab-1', hasUnread: false, inputValue: '' });
			const tab2 = createMockTab({ id: 'tab-2', hasUnread: false, inputValue: '' });
			const session = createMockSession({
				aiTabs: [tab1, tab2],
				executionQueue: [
					{
						id: 'q-1',
						timestamp: Date.now(),
						tabId: 'tab-2',
						type: 'message',
						text: 'queued prompt',
					},
				],
			});

			expect(getNavigableTabs(session, true).map((t) => t.id)).toEqual(['tab-2']);
		});

		it('includes tabs that have both unread and draft', () => {
			const tab1 = createMockTab({ id: 'tab-1', hasUnread: true, inputValue: 'draft' });
			const session = createMockSession({ aiTabs: [tab1] });

			const result = getNavigableTabs(session, true);

			expect(result).toHaveLength(1);
			expect(result).toContain(tab1);
		});

		it('returns empty array when no tabs match filter criteria', () => {
			const tab1 = createMockTab({ id: 'tab-1', hasUnread: false, inputValue: '' });
			const tab2 = createMockTab({ id: 'tab-2', hasUnread: false, inputValue: '' });
			const session = createMockSession({ aiTabs: [tab1, tab2] });

			expect(getNavigableTabs(session, true)).toEqual([]);
		});

		it('defaults showUnreadOnly to false', () => {
			const tab1 = createMockTab({ id: 'tab-1', hasUnread: false });
			const tab2 = createMockTab({ id: 'tab-2', hasUnread: false });
			const session = createMockSession({ aiTabs: [tab1, tab2] });

			// Called without second argument
			const result = getNavigableTabs(session);

			expect(result).toHaveLength(2);
		});
	});

	describe('aiTabRowStatus', () => {
		it('marks an unread tab, including the active one', () => {
			const tab = createMockTab({ state: 'idle', hasUnread: true });
			expect(aiTabRowStatus(tab, false)).toBe('unread');
			expect(aiTabRowStatus(tab, true)).toBe('unread');
		});

		it('shows a running tab as busy even when it holds unread messages', () => {
			const tab = createMockTab({ state: 'busy', hasUnread: true });
			expect(aiTabRowStatus(tab, false)).toBe('busy');
		});

		it('falls back to active, then to nothing, for a tab that is read and idle', () => {
			const tab = createMockTab({ state: 'idle', hasUnread: false });
			expect(aiTabRowStatus(tab, true)).toBe('active');
			expect(aiTabRowStatus(tab, false)).toBeNull();
		});
	});

	describe('computeQueuedTabIds', () => {
		it('returns the ids of tabs that have queued execution items', () => {
			const session = createMockSession({
				executionQueue: [
					{ id: 'q-1', timestamp: 1, tabId: 'tab-2', type: 'message', text: 'a' },
					{ id: 'q-2', timestamp: 2, tabId: 'tab-2', type: 'command', command: '/commit' },
					{ id: 'q-3', timestamp: 3, tabId: 'tab-5', type: 'message', text: 'b' },
				],
			});

			expect(computeQueuedTabIds(session.executionQueue)).toEqual(new Set(['tab-2', 'tab-5']));
		});

		it('returns an empty set when the execution queue is empty', () => {
			const session = createMockSession({ executionQueue: [] });
			expect(computeQueuedTabIds(session.executionQueue).size).toBe(0);
		});

		it('counts paused queued items as pending work', () => {
			const session = createMockSession({
				executionQueue: [
					{ id: 'q-1', timestamp: 1, tabId: 'tab-3', type: 'message', text: 'held', paused: true },
				],
			});

			expect(computeQueuedTabIds(session.executionQueue).has('tab-3')).toBe(true);
		});
	});

	describe('filterUnifiedTabOrderForUnread (queued tabs)', () => {
		it('keeps an idle AI tab visible when it has a queued execution item', () => {
			const tab1 = createMockTab({ id: 'tab-1', hasUnread: false, inputValue: '' });
			const tab2 = createMockTab({ id: 'tab-2', hasUnread: false, inputValue: '' });
			// inputMode 'terminal' so the active-AI-tab branch does not keep tab-1
			// visible; tab-2 must survive purely because it has queued work.
			const session = createMockSession({
				aiTabs: [tab1, tab2],
				activeTabId: 'tab-1',
				inputMode: 'terminal',
				executionQueue: [
					{ id: 'q-1', timestamp: 1, tabId: 'tab-2', type: 'message', text: 'queued' },
				],
			});

			const filtered = filterUnifiedTabOrderForUnread(session, getRepairedUnifiedTabOrder(session));

			expect(filtered.some((ref) => ref.type === 'ai' && ref.id === 'tab-2')).toBe(true);
			expect(filtered.some((ref) => ref.type === 'ai' && ref.id === 'tab-1')).toBe(false);
		});
	});

	describe('navigateToNextTab', () => {
		it.each([
			{
				label: 'returns null for session with less than 2 tabs',
				session: () => createMockSession({ aiTabs: makeAiTabs('tab-1') }),
			},
			{
				label: 'returns null for session with no tabs',
				session: () => createMockSession({ aiTabs: [] }),
			},
			{
				label: 'returns null for session with undefined aiTabs',
				session: () => sessionWithUndefined('aiTabs'),
			},
		])('$label', ({ session }) => {
			expect(navigateToNextTab(session())).toBeNull();
		});

		it.each([
			{
				label: 'navigates to next tab',
				tabs: ['tab-1', 'tab-2', 'tab-3'],
				activeTabId: 'tab-1',
				showUnreadOnly: false,
				expectedId: 'tab-2',
			},
			{
				label: 'wraps around to first tab from last',
				tabs: ['tab-1', 'tab-2'],
				activeTabId: 'tab-2',
				showUnreadOnly: false,
				expectedId: 'tab-1',
			},
			{
				label: 'filters to unread tabs when showUnreadOnly is true',
				tabs: [
					{ id: 'tab-1', hasUnread: false },
					{ id: 'tab-2', hasUnread: true },
					{ id: 'tab-3', hasUnread: true },
				],
				activeTabId: 'tab-2',
				showUnreadOnly: true,
				expectedId: 'tab-3',
			},
			{
				label: 'includes tabs with draft content when showUnreadOnly is true',
				tabs: [
					{ id: 'tab-1', hasUnread: false, inputValue: '' },
					{ id: 'tab-2', hasUnread: false, inputValue: 'draft text' },
					{ id: 'tab-3', hasUnread: false, inputValue: '' },
				],
				activeTabId: 'tab-1',
				showUnreadOnly: true,
				expectedId: 'tab-2',
			},
			{
				label: 'includes tabs with staged images when showUnreadOnly is true',
				tabs: [
					{ id: 'tab-1', hasUnread: false, stagedImages: [] },
					{ id: 'tab-2', hasUnread: false, stagedImages: ['image-data'] },
				],
				activeTabId: 'tab-1',
				showUnreadOnly: true,
				expectedId: 'tab-2',
			},
			{
				label: 'goes to first navigable tab when current is not navigable',
				tabs: [
					{ id: 'tab-1', hasUnread: false },
					{ id: 'tab-2', hasUnread: true },
					{ id: 'tab-3', hasUnread: true },
				],
				activeTabId: 'tab-1',
				showUnreadOnly: true,
				expectedId: 'tab-2',
			},
		])('$label', ({ tabs, activeTabId, showUnreadOnly, expectedId }) => {
			const aiTabs = makeAiTabs(...tabs);
			const session = createMockSession({ aiTabs, activeTabId });
			const result = navigateToNextTab(session, showUnreadOnly);

			expect(result!.tab.id).toBe(expectedId);
			expect(result!.session.activeTabId).toBe(expectedId);
		});

		it('returns null when no navigable tabs in filtered mode', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs({ id: 'tab-1', hasUnread: false }, { id: 'tab-2', hasUnread: false }),
				activeTabId: 'tab-1',
			});
			expect(navigateToNextTab(session, true)).toBeNull();
		});

		it('returns null when only one navigable tab and current is not in list', () => {
			const [tab1, tab2] = makeAiTabs(
				{ id: 'tab-1', hasUnread: false },
				{ id: 'tab-2', hasUnread: true }
			);
			const session = createMockSession({ aiTabs: [tab1, tab2], activeTabId: 'tab-1' });

			const result1 = navigateToNextTab(session, true);
			expect(result1!.tab).toBe(tab2);
			expect(navigateToNextTab(result1!.session, true)).toBeNull();
		});
	});

	describe('navigateToPrevTab', () => {
		it.each([
			{
				label: 'returns null for session with less than 2 tabs',
				session: () => createMockSession({ aiTabs: makeAiTabs('tab-1') }),
			},
			{
				label: 'returns null for session with no tabs',
				session: () => createMockSession({ aiTabs: [] }),
			},
		])('$label', ({ session }) => {
			expect(navigateToPrevTab(session())).toBeNull();
		});

		it.each([
			{
				label: 'navigates to previous tab',
				tabs: ['tab-1', 'tab-2', 'tab-3'],
				activeTabId: 'tab-3',
				showUnreadOnly: false,
				expectedId: 'tab-2',
			},
			{
				label: 'wraps around to last tab from first',
				tabs: ['tab-1', 'tab-2'],
				activeTabId: 'tab-1',
				showUnreadOnly: false,
				expectedId: 'tab-2',
			},
			{
				label: 'filters to unread tabs when showUnreadOnly is true',
				tabs: [
					{ id: 'tab-1', hasUnread: true },
					{ id: 'tab-2', hasUnread: false },
					{ id: 'tab-3', hasUnread: true },
				],
				activeTabId: 'tab-3',
				showUnreadOnly: true,
				expectedId: 'tab-1',
			},
			{
				label: 'goes to last navigable tab when current is not navigable',
				tabs: [
					{ id: 'tab-1', hasUnread: true },
					{ id: 'tab-2', hasUnread: false },
					{ id: 'tab-3', hasUnread: true },
				],
				activeTabId: 'tab-2',
				showUnreadOnly: true,
				expectedId: 'tab-3',
			},
		])('$label', ({ tabs, activeTabId, showUnreadOnly, expectedId }) => {
			const session = createMockSession({ aiTabs: makeAiTabs(...tabs), activeTabId });
			const result = navigateToPrevTab(session, showUnreadOnly);

			expect(result!.tab.id).toBe(expectedId);
			expect(result!.session.activeTabId).toBe(expectedId);
		});

		it.each([
			{
				label: 'returns null when no navigable tabs in filtered mode',
				tabs: [
					{ id: 'tab-1', hasUnread: false },
					{ id: 'tab-2', hasUnread: false },
				],
				activeTabId: 'tab-1',
			},
			{
				label: 'returns null when current tab is only navigable tab',
				tabs: [
					{ id: 'tab-1', hasUnread: false },
					{ id: 'tab-2', hasUnread: true },
					{ id: 'tab-3', hasUnread: false },
				],
				activeTabId: 'tab-2',
			},
		])('$label', ({ tabs, activeTabId }) => {
			const session = createMockSession({ aiTabs: makeAiTabs(...tabs), activeTabId });
			expect(navigateToPrevTab(session, true)).toBeNull();
		});
	});

	describe('navigateToTabByIndex', () => {
		it.each([
			{
				label: 'returns null for session with no tabs',
				session: () => createMockSession({ aiTabs: [] }),
				index: 0,
				unread: false,
			},
			{
				label: 'returns null for session with undefined aiTabs',
				session: () => sessionWithUndefined('aiTabs'),
				index: 0,
				unread: false,
			},
			{
				label: 'returns null for negative index',
				session: () => createMockSession({ aiTabs: makeAiTabs('tab-1') }),
				index: -1,
				unread: false,
			},
			{
				label: 'returns null for out of bounds index',
				session: () => createMockSession({ aiTabs: makeAiTabs('tab-1') }),
				index: 5,
				unread: false,
			},
			{
				label: 'returns null for out of bounds in filtered list',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs({ id: 'tab-1', hasUnread: true }, { id: 'tab-2', hasUnread: false }),
						activeTabId: 'tab-1',
					}),
				index: 1,
				unread: true,
			},
		])('$label', ({ session, index, unread }) => {
			expect(navigateToTabByIndex(session(), index, unread)).toBeNull();
		});

		it('navigates to tab by index', () => {
			const [tab1, tab2, tab3] = makeAiTabs('tab-1', 'tab-2', 'tab-3');
			const session = createMockSession({ aiTabs: [tab1, tab2, tab3], activeTabId: 'tab-1' });

			const result = navigateToTabByIndex(session, 2);
			expect(result!.tab).toBe(tab3);
			expect(result!.session.activeTabId).toBe('tab-3');
		});

		it('returns same session when already on target tab', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1', 'tab-2'),
				activeTabId: 'tab-2',
			});
			expect(navigateToTabByIndex(session, 1)!.session).toBe(session);
		});

		it('navigates within filtered list when showUnreadOnly is true', () => {
			const [tab1, tab2, tab3] = makeAiTabs(
				{ id: 'tab-1', hasUnread: false },
				{ id: 'tab-2', hasUnread: true },
				{ id: 'tab-3', hasUnread: true }
			);
			const session = createMockSession({ aiTabs: [tab1, tab2, tab3], activeTabId: 'tab-1' });
			expect(navigateToTabByIndex(session, 0, true)!.tab).toBe(tab2);
		});
	});

	describe('navigateToLastTab', () => {
		it.each([
			{
				label: 'returns null for session with no tabs',
				session: () => createMockSession({ aiTabs: [] }),
				unread: false,
			},
			{
				label: 'returns null for session with undefined aiTabs',
				session: () => sessionWithUndefined('aiTabs'),
				unread: false,
			},
			{
				label: 'returns null when no navigable tabs in filtered mode',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs(
							{ id: 'tab-1', hasUnread: false },
							{ id: 'tab-2', hasUnread: false }
						),
						activeTabId: 'tab-1',
					}),
				unread: true,
			},
		])('$label', ({ session, unread }) => {
			expect(navigateToLastTab(session(), unread)).toBeNull();
		});

		it.each([
			{
				label: 'navigates to last tab',
				tabs: ['tab-1', 'tab-2', 'tab-3'],
				unread: false,
				expectedId: 'tab-3',
			},
			{
				label: 'navigates to last unread tab when showUnreadOnly is true',
				tabs: [
					{ id: 'tab-1', hasUnread: true },
					{ id: 'tab-2', hasUnread: false },
					{ id: 'tab-3', hasUnread: true },
				],
				unread: true,
				expectedId: 'tab-3',
			},
		])('$label', ({ tabs, unread, expectedId }) => {
			const session = createMockSession({ aiTabs: makeAiTabs(...tabs), activeTabId: 'tab-1' });
			const result = navigateToLastTab(session, unread);
			expect(result!.tab.id).toBe(expectedId);
			expect(result!.session.activeTabId).toBe(expectedId);
		});
	});

	describe('navigateToUnifiedTabByIndex', () => {
		it.each([
			{
				label: 'returns null for session with no unifiedTabOrder',
				session: () => createMockSession({ unifiedTabOrder: [] }),
				index: 0,
			},
			{
				label: 'returns null for session with undefined unifiedTabOrder',
				session: () => sessionWithUndefined('unifiedTabOrder'),
				index: 0,
			},
			{
				label: 'returns null for negative index',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1'),
						unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
					}),
				index: -1,
			},
			{
				label: 'returns null for out of bounds index',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1'),
						unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
					}),
				index: 5,
			},
			{
				label: 'returns null if AI tab reference does not exist in aiTabs',
				session: () =>
					createMockSession({ aiTabs: [], unifiedTabOrder: [{ type: 'ai', id: 'non-existent' }] }),
				index: 0,
			},
			{
				label: 'returns null if file tab reference does not exist in filePreviewTabs',
				session: () =>
					createMockSession({
						aiTabs: [],
						filePreviewTabs: [],
						unifiedTabOrder: [{ type: 'file', id: 'non-existent' }],
					}),
				index: 0,
			},
		])('$label', ({ session, index }) => {
			expect(navigateToUnifiedTabByIndex(session(), index)).toBeNull();
		});

		it('navigates to AI tab by unified index', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1', 'tab-2'),
				activeTabId: 'tab-1',
				activeFileTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'ai', id: 'tab-2' },
				],
			});

			const result = navigateToUnifiedTabByIndex(session, 1);

			expect(result!.type).toBe('ai');
			expect(result!.id).toBe('tab-2');
			expect(result!.session.activeTabId).toBe('tab-2');
			expect(result!.session.activeFileTabId).toBeNull();
		});

		it.each([
			{
				label: 'navigates to a group by unified index (sets activeGroupId, syncs focused AI pane)',
				initialActiveTabId: 'tab-1',
				initialGroupId: null as string | null,
				targetIndex: 1,
				expectedType: 'group',
				expectedId: 'g1',
				expectedGroupId: 'g1' as string | null,
				expectedActiveTabId: 'grouped-ai',
			},
			{
				label: 'clears activeGroupId when navigating from a group to a standalone tab',
				initialActiveTabId: 'grouped-ai',
				initialGroupId: 'g1' as string | null,
				targetIndex: 0,
				expectedType: 'ai',
				expectedId: 'tab-1',
				expectedGroupId: null as string | null,
				expectedActiveTabId: 'tab-1',
			},
		])(
			'$label',
			({
				initialActiveTabId,
				initialGroupId,
				targetIndex,
				expectedType,
				expectedId,
				expectedGroupId,
				expectedActiveTabId,
			}) => {
				const session = createMockSession({
					aiTabs: makeAiTabs('tab-1', 'grouped-ai', 'grouped-ai-b'),
					activeTabId: initialActiveTabId,
					activeFileTabId: null,
					unifiedTabOrder: [
						{ type: 'ai', id: 'tab-1' },
						{ type: 'group', id: 'g1' },
					],
					tabGroups: [
						makeSplitGroup(
							[
								{ type: 'ai', id: 'grouped-ai' },
								{ type: 'ai', id: 'grouped-ai-b' },
							],
							0
						),
					],
					activeGroupId: initialGroupId,
				});

				const result = navigateToUnifiedTabByIndex(session, targetIndex);

				expect(result!.type).toBe(expectedType);
				expect(result!.id).toBe(expectedId);
				expect(result!.session.activeGroupId).toBe(expectedGroupId);
				expect(result!.session.activeTabId).toBe(expectedActiveTabId);
				expect(result!.session.activeFileTabId).toBeNull();
				expect(result!.session.inputMode).toBe('ai');
			}
		);

		it('navigates to file tab by unified index', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('ai-tab-1'),
				filePreviewTabs: [createMockFileTab({ id: 'file-tab-1' })],
				activeTabId: 'ai-tab-1',
				activeFileTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-tab-1' },
					{ type: 'file', id: 'file-tab-1' },
				],
			});

			const result = navigateToUnifiedTabByIndex(session, 1);

			expect(result!.type).toBe('file');
			expect(result!.id).toBe('file-tab-1');
			expect(result!.session.activeFileTabId).toBe('file-tab-1');
			expect(result!.session.activeTabId).toBe('ai-tab-1');
		});

		it('clears activeFileTabId when selecting AI tab', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('ai-tab-1'),
				filePreviewTabs: [createMockFileTab({ id: 'file-tab-1' })],
				activeTabId: 'ai-tab-1',
				activeFileTabId: 'file-tab-1',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-tab-1' },
					{ type: 'file', id: 'file-tab-1' },
				],
			});

			const result = navigateToUnifiedTabByIndex(session, 0);

			expect(result!.type).toBe('ai');
			expect(result!.session.activeTabId).toBe('ai-tab-1');
			expect(result!.session.activeFileTabId).toBeNull();
		});

		it.each([
			{
				label: 'returns same session when already on target AI tab',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1'),
						activeTabId: 'tab-1',
						activeFileTabId: null,
						unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
					}),
			},
			{
				label: 'returns same session when already on target file tab',
				session: () =>
					createMockSession({
						aiTabs: [],
						filePreviewTabs: [createMockFileTab({ id: 'file-tab-1' })],
						activeTabId: '',
						activeFileTabId: 'file-tab-1',
						unifiedTabOrder: [{ type: 'file', id: 'file-tab-1' }],
					}),
			},
		])('$label', ({ session }) => {
			const s = session();
			expect(navigateToUnifiedTabByIndex(s, 0)!.session).toBe(s);
		});

		it('when showUnreadOnly is true, index points into the filtered (visible) tab list', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs(
					{ id: 'ai-read', hasUnread: false },
					{ id: 'ai-unread', hasUnread: true },
					{ id: 'ai-active', hasUnread: false }
				),
				activeTabId: 'ai-active',
				inputMode: 'ai',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-read' },
					{ type: 'ai', id: 'ai-unread' },
					{ type: 'ai', id: 'ai-active' },
				],
			});

			expect(navigateToUnifiedTabByIndex(session, 0)!.id).toBe('ai-read');
			expect(navigateToUnifiedTabByIndex(session, 0, true)!.id).toBe('ai-unread');
			expect(navigateToUnifiedTabByIndex(session, 1, true)!.id).toBe('ai-active');
			expect(navigateToUnifiedTabByIndex(session, 2, true)).toBeNull();
		});

		it('handles mixed AI and file tabs correctly', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('ai-1', 'ai-2'),
				filePreviewTabs: [createMockFileTab({ id: 'file-1' }), createMockFileTab({ id: 'file-2' })],
				activeTabId: 'ai-1',
				activeFileTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
					{ type: 'ai', id: 'ai-2' },
					{ type: 'file', id: 'file-2' },
				],
			});

			const expected = [
				['ai', 'ai-1'],
				['file', 'file-1'],
				['ai', 'ai-2'],
				['file', 'file-2'],
			] as const;
			expected.forEach(([type, id], idx) => {
				const result = navigateToUnifiedTabByIndex(session, idx)!;
				expect(result.type).toBe(type);
				expect(result.id).toBe(id);
			});
		});

		it.each([
			{
				label: 'resets inputMode to ai when navigating from terminal tab to AI tab',
				targetType: 'ai' as const,
				targetId: 'ai-1',
				overrides: { aiTabs: makeAiTabs('ai-1'), activeTabId: 'ai-1' },
			},
			{
				label: 'resets inputMode to ai when navigating from terminal tab to file tab',
				targetType: 'file' as const,
				targetId: 'file-1',
				overrides: { aiTabs: [], filePreviewTabs: [createMockFileTab({ id: 'file-1' })] },
			},
		])('$label', ({ targetType, targetId, overrides }) => {
			const session = createMockSession({
				terminalTabs: [{ id: 'term-1', shellType: 'zsh', state: 'idle' as const }] as any,
				activeFileTabId: null,
				inputMode: 'terminal',
				activeTerminalTabId: 'term-1',
				unifiedTabOrder: [
					{ type: 'terminal', id: 'term-1' },
					{ type: targetType, id: targetId },
				],
				...overrides,
			});

			const result = navigateToUnifiedTabByIndex(session, 1)!;
			expect(result.type).toBe(targetType);
			expect(result.session.inputMode).toBe('ai');
			expect(result.session.activeTerminalTabId).toBeNull();
		});
	});

	describe('navigateToUnifiedTabById', () => {
		it('activates a browser tab by id, clearing file/terminal selection', () => {
			const aiTab = createMockTab({ id: 'ai-1' });
			const browserTab = createMockBrowserTab({ id: 'browser-1' });
			const session = createMockSession({
				aiTabs: [aiTab],
				browserTabs: [browserTab] as any,
				activeTabId: 'ai-1',
				activeFileTabId: null,
				activeBrowserTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'browser', id: 'browser-1' },
				],
			});

			const result = navigateToUnifiedTabById(session, 'browser', 'browser-1');

			expect(result!.type).toBe('browser');
			expect(result!.id).toBe('browser-1');
			expect(result!.session.activeBrowserTabId).toBe('browser-1');
			expect(result!.session.activeFileTabId).toBeNull();
			expect(result!.session.activeTerminalTabId).toBeNull();
			expect(result!.session.inputMode).toBe('ai');
		});

		it('activates a terminal tab by id, setting inputMode to terminal', () => {
			const aiTab = createMockTab({ id: 'ai-1' });
			const terminalTab = { id: 'term-1', name: 'Terminal 1' };
			const session = createMockSession({
				aiTabs: [aiTab],
				terminalTabs: [terminalTab] as any,
				activeTabId: 'ai-1',
				activeTerminalTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'terminal', id: 'term-1' },
				],
			});

			const result = navigateToUnifiedTabById(session, 'terminal', 'term-1');

			expect(result!.type).toBe('terminal');
			expect(result!.session.activeTerminalTabId).toBe('term-1');
			expect(result!.session.inputMode).toBe('terminal');
		});

		it('returns null when the target tab no longer exists', () => {
			const aiTab = createMockTab({ id: 'ai-1' });
			const session = createMockSession({
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
			});

			expect(navigateToUnifiedTabById(session, 'browser', 'gone')).toBeNull();
		});
	});

	describe('navigateToLastUnifiedTab', () => {
		it('returns null for session with no unifiedTabOrder', () => {
			const session = createMockSession({ unifiedTabOrder: [] });
			expect(navigateToLastUnifiedTab(session)).toBeNull();
		});

		it('returns null for session with undefined unifiedTabOrder', () => {
			const session = createMockSession();
			(session as any).unifiedTabOrder = undefined;
			expect(navigateToLastUnifiedTab(session)).toBeNull();
		});

		it('navigates to last AI tab', () => {
			const tab1 = createMockTab({ id: 'tab-1' });
			const tab2 = createMockTab({ id: 'tab-2' });
			const tab3 = createMockTab({ id: 'tab-3' });
			const session = createMockSession({
				aiTabs: [tab1, tab2, tab3],
				activeTabId: 'tab-1',
				activeFileTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'ai', id: 'tab-2' },
					{ type: 'ai', id: 'tab-3' },
				],
			});

			const result = navigateToLastUnifiedTab(session);

			expect(result!.type).toBe('ai');
			expect(result!.id).toBe('tab-3');
			expect(result!.session.activeTabId).toBe('tab-3');
		});

		it('navigates to last file tab when file is last in unified order', () => {
			const aiTab = createMockTab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1' });
			const session = createMockSession({
				aiTabs: [aiTab],
				filePreviewTabs: [fileTab],
				activeTabId: 'ai-1',
				activeFileTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
				],
			});

			const result = navigateToLastUnifiedTab(session);

			expect(result!.type).toBe('file');
			expect(result!.id).toBe('file-1');
			expect(result!.session.activeFileTabId).toBe('file-1');
		});

		it('returns single tab when only one exists', () => {
			const tab = createMockTab({ id: 'only-tab' });
			const session = createMockSession({
				aiTabs: [tab],
				activeTabId: 'only-tab',
				activeFileTabId: null,
				unifiedTabOrder: [{ type: 'ai', id: 'only-tab' }],
			});

			const result = navigateToLastUnifiedTab(session);

			expect(result!.type).toBe('ai');
			expect(result!.id).toBe('only-tab');
			expect(result!.session).toBe(session); // Same session since already active
		});

		it('skips orphaned AI entries to find last valid tab', () => {
			const aiTab = createMockTab({ id: 'ai-1' });
			const session = createMockSession({
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				activeFileTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'ai', id: 'orphaned-ai' }, // No matching AI tab
				],
			});

			const result = navigateToLastUnifiedTab(session);

			// Should skip orphaned entry and return ai-1 (already active)
			expect(result).not.toBeNull();
			expect(result!.type).toBe('ai');
			expect(result!.id).toBe('ai-1');
		});
	});

	describe('createMergedSession', () => {
		it('creates a session with basic options', () => {
			const { session, tabId } = createMergedSession({
				name: 'Merged Session',
				projectRoot: '/path/to/project',
				toolType: 'claude-code',
				mergedLogs: [],
			});

			expect(session.name).toBe('Merged Session');
			expect(session.projectRoot).toBe('/path/to/project');
			expect(session.cwd).toBe('/path/to/project');
			expect(session.fullPath).toBe('/path/to/project');
			expect(session.toolType).toBe('claude-code');
			expect(session.state).toBe('idle');
			expect(session.aiTabs).toHaveLength(1);
			expect(session.activeTabId).toBe(tabId);
			expect(tabId).toBe('mock-generated-id'); // Uses mocked generateId
			expect(session.autoRunFolderPath).toBe('/path/to/project/.maestro/playbooks');
		});

		it('creates a session with merged logs in the tab', () => {
			const testLogs: LogEntry[] = [
				{ id: 'log-1', timestamp: 1000, source: 'user', text: 'Hello' },
				{ id: 'log-2', timestamp: 2000, source: 'ai', text: 'Hi there!' },
			];

			const { session } = createMergedSession({
				name: 'With Logs',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: testLogs,
			});

			const activeTab = session.aiTabs[0];
			expect(activeTab.logs).toEqual(testLogs);
		});

		it('creates a session with usage stats', () => {
			const usageStats = {
				inputTokens: 1000,
				outputTokens: 500,
				cacheReadTokens: 100,
				cacheCreationTokens: 50,
				costUsd: 0.05,
			};

			const { session } = createMergedSession({
				name: 'With Stats',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
				usageStats,
			});

			expect(session.aiTabs[0].usageStats).toEqual(usageStats);
		});

		it('creates a session with group assignment', () => {
			const { session } = createMergedSession({
				name: 'Grouped',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
				groupId: 'group-123',
			});

			expect(session.groupId).toBe('group-123');
		});

		it('creates a session with saveToHistory option', () => {
			const { session: sessionWithHistory } = createMergedSession({
				name: 'With History',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
				saveToHistory: true,
			});

			expect(sessionWithHistory.aiTabs[0].saveToHistory).toBe(true);

			const { session: sessionWithoutHistory } = createMergedSession({
				name: 'Without History',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
				saveToHistory: false,
			});

			expect(sessionWithoutHistory.aiTabs[0].saveToHistory).toBe(false);
		});

		it('creates a session with showThinking option', () => {
			const { session: sessionWithThinking } = createMergedSession({
				name: 'With Thinking',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
				showThinking: 'on',
			});

			expect(sessionWithThinking.aiTabs[0].showThinking).toBe('on');

			const { session: sessionWithoutThinking } = createMergedSession({
				name: 'Without Thinking',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
				showThinking: 'off',
			});

			expect(sessionWithoutThinking.aiTabs[0].showThinking).toBe('off');

			const { session: sessionWithSticky } = createMergedSession({
				name: 'Sticky Thinking',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
				showThinking: 'sticky',
			});

			expect(sessionWithSticky.aiTabs[0].showThinking).toBe('sticky');

			// Default should be 'off'
			const { session: sessionDefault } = createMergedSession({
				name: 'Default Thinking',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
			});

			expect(sessionDefault.aiTabs[0].showThinking).toBe('off');
		});

		it('creates a session with terminal toolType sets correct inputMode', () => {
			const { session } = createMergedSession({
				name: 'Terminal Session',
				projectRoot: '/project',
				toolType: 'terminal',
				mergedLogs: [],
			});

			expect(session.inputMode).toBe('terminal');
		});

		it('creates a session with non-terminal toolType sets ai inputMode', () => {
			const { session } = createMergedSession({
				name: 'AI Session',
				projectRoot: '/project',
				toolType: 'opencode',
				mergedLogs: [],
			});

			expect(session.inputMode).toBe('ai');
		});

		it('creates tab with agentSessionId as null (assigned on spawn)', () => {
			const { session } = createMergedSession({
				name: 'New Session',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
			});

			expect(session.aiTabs[0].agentSessionId).toBeNull();
		});

		it('creates session with standard defaults', () => {
			const { session } = createMergedSession({
				name: 'Defaults Test',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
			});

			// Check standard session defaults match pattern from App.tsx
			expect(session.isGitRepo).toBe(false);
			expect(session.isLive).toBe(false);
			expect(session.aiPid).toBe(0);
			expect(session.terminalPid).toBe(0);
			expect(session.contextUsage).toBe(0);
			expect(session.activeTimeMs).toBe(0);
			expect(session.changedFiles).toEqual([]);
			expect(session.fileTree).toEqual([]);
			expect(session.fileExplorerExpanded).toEqual([]);
			expect(session.executionQueue).toEqual([]);
			expect(session.closedTabHistory).toEqual([]);
			expect(session.shellCwd).toBe('/project');
			expect(session.fileTreeAutoRefreshInterval).toBe(180);
			expect(session.autoRunFolderPath).toBe('/project/.maestro/playbooks');
		});

		it('creates shell log with merged context message', () => {
			const { session } = createMergedSession({
				name: 'Shell Log Test',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
			});

			expect(session.shellLogs).toHaveLength(1);
			expect(session.shellLogs[0].source).toBe('system');
			expect(session.shellLogs[0].text).toBe('Merged Context Session Ready.');
		});

		it('creates tab in idle state', () => {
			const { session } = createMergedSession({
				name: 'State Test',
				projectRoot: '/project',
				toolType: 'claude-code',
				mergedLogs: [],
			});

			expect(session.aiTabs[0].state).toBe('idle');
			expect(session.aiTabs[0].starred).toBe(false);
			expect(session.aiTabs[0].inputValue).toBe('');
			expect(session.aiTabs[0].stagedImages).toEqual([]);
		});
	});

	describe('hasActiveWizard', () => {
		it('returns false for tab with no wizardState', () => {
			const tab = createMockTab({ id: 'tab-1' });
			expect(hasActiveWizard(tab)).toBe(false);
		});

		it('returns false for tab with undefined wizardState', () => {
			const tab = createMockTab({ id: 'tab-1', wizardState: undefined });
			expect(hasActiveWizard(tab)).toBe(false);
		});

		it('returns false for tab with inactive wizardState', () => {
			const tab = createMockTab({
				id: 'tab-1',
				wizardState: {
					isActive: false,
					mode: null,
					confidence: 0,
					conversationHistory: [],
					previousUIState: { readOnlyMode: false, saveToHistory: true, showThinking: 'off' },
				},
			});
			expect(hasActiveWizard(tab)).toBe(false);
		});

		it('returns true for tab with active wizardState', () => {
			const tab = createMockTab({
				id: 'tab-1',
				wizardState: {
					isActive: true,
					mode: 'new',
					confidence: 50,
					conversationHistory: [],
					previousUIState: { readOnlyMode: false, saveToHistory: true, showThinking: 'off' },
				},
			});
			expect(hasActiveWizard(tab)).toBe(true);
		});

		it('returns true for tab with active wizard in iterate mode', () => {
			const tab = createMockTab({
				id: 'tab-1',
				wizardState: {
					isActive: true,
					mode: 'iterate',
					confidence: 75,
					conversationHistory: [],
					previousUIState: { readOnlyMode: false, saveToHistory: true, showThinking: 'off' },
				},
			});
			expect(hasActiveWizard(tab)).toBe(true);
		});
	});

	describe('staged attachments and drafts', () => {
		const chip = createMockDesignPick();
		const activeWizard = {
			isActive: true,
			mode: 'new' as const,
			confidence: 0,
			conversationHistory: [],
			previousUIState: { readOnlyMode: false, saveToHistory: true, showThinking: 'off' as const },
		};

		afterEach(() => {
			clearLiveDraft('tab-1');
		});

		it('hasStagedAttachments counts staged images and Design Mode chips', () => {
			expect(hasStagedAttachments(createMockTab({ id: 'tab-1', stagedImages: [] }))).toBe(false);
			expect(
				hasStagedAttachments(
					createMockTab({ id: 'tab-1', stagedImages: [], stagedDesignPicks: [] })
				)
			).toBe(false);
			expect(
				hasStagedAttachments(
					createMockTab({ id: 'tab-1', stagedImages: ['data:image/png;base64,A'] })
				)
			).toBe(true);
			expect(
				hasStagedAttachments(
					createMockTab({ id: 'tab-1', stagedImages: [], stagedDesignPicks: [chip] })
				)
			).toBe(true);
		});

		it('hasDraft counts a tab holding only chips, with no text', () => {
			setLiveDraft('tab-1', '   ');
			expect(hasDraft(createMockTab({ id: 'tab-1', stagedImages: [] }))).toBe(false);
			expect(
				hasDraft(createMockTab({ id: 'tab-1', stagedImages: [], stagedDesignPicks: [chip] }))
			).toBe(true);
		});

		it('getDraftText prefers the live composer text over the persisted value', () => {
			const tab = createMockTab({ id: 'tab-1', inputValue: 'saved' });
			setLiveDraft('tab-1', 'typed just now');
			expect(getDraftText(tab)).toBe('typed just now');
			clearLiveDraft('tab-1');
			expect(getDraftText(tab)).toBe('saved');
		});

		it('hasWizardInteraction counts chips staged on an active wizard tab', () => {
			const wizardTab = (overrides: Partial<AITab> = {}) =>
				createMockTab({ id: 'tab-1', stagedImages: [], wizardState: activeWizard, ...overrides });
			expect(hasWizardInteraction(wizardTab())).toBe(false);
			expect(hasWizardInteraction(wizardTab({ stagedDesignPicks: [chip] }))).toBe(true);
			// An inactive wizard has nothing to confirm, chips or not.
			expect(
				hasWizardInteraction(
					createMockTab({ id: 'tab-1', stagedImages: [], stagedDesignPicks: [chip] })
				)
			).toBe(false);
		});
	});

	describe('flattenWizardIntoTab', () => {
		const wizardTab = (overrides: Record<string, unknown> = {}) =>
			createMockTab({
				id: 'tab-1',
				logs: [],
				agentSessionId: null,
				wizardState: {
					isActive: true,
					mode: 'new',
					confidence: 60,
					agentSessionId: 'provider-session-abc',
					conversationHistory: [
						{ id: 'm1', role: 'user', content: 'build me a playbook', timestamp: 1000 },
						{ id: 'm2', role: 'assistant', content: 'what is the goal?', timestamp: 2000 },
					],
					previousUIState: { readOnlyMode: false, saveToHistory: true, showThinking: 'off' },
				},
				...overrides,
			});

		it('returns the tab untouched when there is no wizard', () => {
			const tab = createMockTab({ id: 'tab-1' });
			expect(flattenWizardIntoTab(tab)).toBe(tab);
		});

		// The wizard conversation lives ONLY in wizardState. Clearing wizardState without
		// flattening is what used to leave the user staring at an empty tab.
		it('moves the wizard conversation into the tab log', () => {
			const result = flattenWizardIntoTab(wizardTab());
			expect(result.wizardState).toBeUndefined();
			expect(result.logs.map((l) => l.text)).toEqual(['build me a playbook', 'what is the goal?']);
			expect(result.logs.map((l) => l.source)).toEqual(['user', 'ai']);
		});

		it('preserves entries already in the tab and appends the wizard after them', () => {
			const existing: LogEntry = {
				id: 'pre-existing',
				timestamp: 1,
				source: 'user',
				text: 'conversation from before /wizard',
			};
			const result = flattenWizardIntoTab(wizardTab({ logs: [existing] }));
			expect(result.logs[0]).toBe(existing);
			expect(result.logs).toHaveLength(3);
		});

		// Without this the tab loses the handle to the running provider conversation and
		// the next message starts a brand new one.
		it('promotes the wizard provider session onto the tab', () => {
			expect(flattenWizardIntoTab(wizardTab()).agentSessionId).toBe('provider-session-abc');
		});

		it('keeps the tab session when the wizard never got one', () => {
			const tab = wizardTab({ agentSessionId: 'tab-session' });
			tab.wizardState!.agentSessionId = undefined;
			expect(flattenWizardIntoTab(tab).agentSessionId).toBe('tab-session');
		});

		it('appends the summary entry last when one is given', () => {
			const summary: LogEntry = {
				id: 'wizard-ended-tab-1',
				timestamp: 3000,
				source: 'system',
				text: 'Wizard mode ended.',
			};
			const result = flattenWizardIntoTab(wizardTab(), { summary });
			expect(result.logs[result.logs.length - 1]).toBe(summary);
		});

		// A racing state update can call this twice on the same tab. Duplicated transcript
		// entries would be as confusing as losing them.
		it('does not duplicate entries when applied twice', () => {
			const summary: LogEntry = {
				id: 'wizard-ended-tab-1',
				timestamp: 3000,
				source: 'system',
				text: 'Wizard mode ended.',
			};
			const first = flattenWizardIntoTab(wizardTab(), { summary });
			const second = flattenWizardIntoTab(
				{ ...first, wizardState: wizardTab().wizardState },
				{
					summary,
				}
			);
			expect(second.logs).toHaveLength(3);
		});
	});

	// closeFileTab tests
	describe('closeFileTab', () => {
		it('returns null for empty session', () => {
			const session = createMockSession({
				filePreviewTabs: [],
			});
			expect(closeFileTab(session, 'nonexistent')).toBeNull();
		});

		it('returns null for non-existent tab', () => {
			const fileTab = createMockFileTab({ id: 'file-1' });
			const session = createMockSession({
				filePreviewTabs: [fileTab],
				unifiedTabOrder: [{ type: 'file', id: 'file-1' }],
			});
			expect(closeFileTab(session, 'nonexistent')).toBeNull();
		});

		it('closes file tab and adds to unified history', () => {
			const fileTab = createMockFileTab({ id: 'file-1', path: '/test/myfile.ts' });
			const aiTab = createMockTab({ id: 'ai-1' });
			const session = createMockSession({
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				filePreviewTabs: [fileTab],
				activeFileTabId: 'file-1',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
				],
				unifiedClosedTabHistory: [],
			});

			const result = closeFileTab(session, 'file-1');

			expect(result).not.toBeNull();
			expect(result!.closedTabEntry.type).toBe('file');
			expect(result!.closedTabEntry.tab.path).toBe('/test/myfile.ts');
			expect(result!.closedTabEntry.unifiedIndex).toBe(1);
			expect(result!.session.filePreviewTabs).toHaveLength(0);
			expect(result!.session.unifiedTabOrder).toHaveLength(1);
			expect(result!.session.unifiedClosedTabHistory).toHaveLength(1);
			// Should switch to AI tab when file tab is closed
			expect(result!.session.activeFileTabId).toBeNull();
			expect(result!.session.activeTabId).toBe('ai-1');
		});

		it('selects new first tab when closing first file tab', () => {
			const fileTab1 = createMockFileTab({ id: 'file-1' });
			const fileTab2 = createMockFileTab({ id: 'file-2' });
			const aiTab = createMockTab({ id: 'ai-1' });
			const session = createMockSession({
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				filePreviewTabs: [fileTab1, fileTab2],
				activeFileTabId: 'file-1',
				unifiedTabOrder: [
					{ type: 'file', id: 'file-1' },
					{ type: 'file', id: 'file-2' },
					{ type: 'ai', id: 'ai-1' },
				],
			});

			const result = closeFileTab(session, 'file-1');

			// When closing first tab, select the new first tab (file-2 was previously to the right)
			expect(result).not.toBeNull();
			expect(result!.session.activeFileTabId).toBe('file-2');
		});

		it('selects previous file tab when closing non-first file tab', () => {
			const fileTab1 = createMockFileTab({ id: 'file-1' });
			const fileTab2 = createMockFileTab({ id: 'file-2' });
			const fileTab3 = createMockFileTab({ id: 'file-3' });
			const aiTab = createMockTab({ id: 'ai-1' });
			const session = createMockSession({
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				filePreviewTabs: [fileTab1, fileTab2, fileTab3],
				activeFileTabId: 'file-2',
				unifiedTabOrder: [
					{ type: 'file', id: 'file-1' },
					{ type: 'file', id: 'file-2' },
					{ type: 'file', id: 'file-3' },
					{ type: 'ai', id: 'ai-1' },
				],
			});

			const result = closeFileTab(session, 'file-2');

			// Should select file-1 (to the left), not file-3 (to the right)
			expect(result).not.toBeNull();
			expect(result!.session.activeFileTabId).toBe('file-1');
		});

		it('lands on a fresh AI chat when the last visible tab closes', () => {
			const fileTab = createMockFileTab({ id: 'file-1' });
			const session = createMockSession({
				aiTabs: [],
				activeTabId: '',
				filePreviewTabs: [fileTab],
				activeFileTabId: 'file-1',
				unifiedTabOrder: [{ type: 'file', id: 'file-1' }],
			});

			const result = closeFileTab(session, 'file-1');

			const next = result!.session;
			expect(next.filePreviewTabs).toHaveLength(0);
			expect(next.aiTabs).toHaveLength(1);
			const fresh = next.aiTabs[0];
			expect(fresh.logs).toEqual([]);
			expect(fresh.agentSessionId).toBeNull();
			expect(next.activeTabId).toBe(fresh.id);
			expect(next.activeFileTabId).toBeNull();
			expect(next.inputMode).toBe('ai');
			expect(next.unifiedTabOrder).toEqual([{ type: 'ai', id: fresh.id }]);
		});

		it('does not let a hidden consult tab stand in for the last visible tab', () => {
			const consult = createMockTab({ id: 'consult-1', hidden: true });
			const fileTab = createMockFileTab({ id: 'file-1' });
			const session = createMockSession({
				aiTabs: [consult],
				activeTabId: '',
				filePreviewTabs: [fileTab],
				activeFileTabId: 'file-1',
				unifiedTabOrder: [
					{ type: 'ai', id: 'consult-1' },
					{ type: 'file', id: 'file-1' },
				],
			});

			const next = closeFileTab(session, 'file-1')!.session;

			// The consult survives untouched; a new visible chat is what gets focus.
			expect(next.aiTabs.map((t) => t.id)).toContain('consult-1');
			expect(next.aiTabs).toHaveLength(2);
			const fresh = next.aiTabs.find((t) => t.id !== 'consult-1')!;
			expect(fresh.hidden).toBeFalsy();
			expect(next.activeTabId).toBe(fresh.id);
		});
	});

	// addAiTabToUnifiedHistory tests
	describe('addAiTabToUnifiedHistory', () => {
		it('adds AI tab to unified closed history', () => {
			const aiTab = createMockTab({ id: 'ai-1', agentSessionId: 'session-123' });
			const session = createMockSession({
				unifiedClosedTabHistory: [],
			});

			const result = addAiTabToUnifiedHistory(session, aiTab, 0);

			expect(result.unifiedClosedTabHistory).toHaveLength(1);
			expect(result.unifiedClosedTabHistory[0].type).toBe('ai');
			expect(result.unifiedClosedTabHistory[0].tab.agentSessionId).toBe('session-123');
			expect(result.unifiedClosedTabHistory[0].unifiedIndex).toBe(0);
		});

		it('prepends to existing history', () => {
			const existingEntry = {
				type: 'file' as const,
				tab: createMockFileTab({ id: 'old-file' }),
				unifiedIndex: 1,
				closedAt: Date.now() - 1000,
			};
			const aiTab = createMockTab({ id: 'ai-new' });
			const session = createMockSession({
				unifiedClosedTabHistory: [existingEntry],
			});

			const result = addAiTabToUnifiedHistory(session, aiTab, 0);

			expect(result.unifiedClosedTabHistory).toHaveLength(2);
			expect(result.unifiedClosedTabHistory[0].type).toBe('ai');
			expect(result.unifiedClosedTabHistory[1].type).toBe('file');
		});
	});

	// reopenUnifiedClosedTab tests
	describe('reopenUnifiedClosedTab', () => {
		const closedFile = (tab: FilePreviewTab, unifiedIndex = 1) => ({
			type: 'file' as const,
			tab,
			unifiedIndex,
			closedAt: 1,
		});
		const closedAi = (tab: AITab, unifiedIndex = 0) => ({
			type: 'ai' as const,
			tab,
			unifiedIndex,
			closedAt: 1,
		});
		const closedTerminal = (tab: TerminalTab, unifiedIndex = 1) => ({
			type: 'terminal' as const,
			tab,
			unifiedIndex,
			closedAt: 1,
		});

		it('returns null when unified history is empty', () => {
			expect(
				reopenUnifiedClosedTab(
					createMockSession({ unifiedClosedTabHistory: [], closedTabHistory: [] })
				)
			).toBeNull();
		});

		it('reopens a deeper entry by index and keeps the others in order (tab reopen --index)', () => {
			const entry = (id: string) => closedFile(createMockFileTab({ id, path: `/test/${id}.ts` }));
			const session = createMockSession({
				aiTabs: makeAiTabs('ai-1'),
				activeTabId: 'ai-1',
				filePreviewTabs: [],
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
				unifiedClosedTabHistory: [entry('a'), entry('b'), entry('c')],
			});

			const result = reopenUnifiedClosedTab(session, 1)!;

			expect(result.session.filePreviewTabs[0].path).toBe('/test/b.ts');
			expect(result.session.unifiedClosedTabHistory.map((e) => e.tab.id)).toEqual(['a', 'c']);
			expect(reopenUnifiedClosedTab(session, 3)).toBeNull();
			expect(reopenUnifiedClosedTab(session, -1)).toBeNull();
		});

		it('does not fall back to the legacy stack for a non-zero index', () => {
			const session = createMockSession({
				unifiedClosedTabHistory: [],
				closedTabHistory: [{ tab: createMockTab({ id: 'legacy' }), index: 0, closedAt: 1 }],
			});
			expect(reopenUnifiedClosedTab(session, 1)).toBeNull();
			expect(reopenUnifiedClosedTab(session)).not.toBeNull();
		});

		it('reopens file tab from unified history', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('ai-1'),
				activeTabId: 'ai-1',
				filePreviewTabs: [],
				activeFileTabId: null,
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
				unifiedClosedTabHistory: [
					closedFile(createMockFileTab({ id: 'closed-file', path: '/test/closed.ts' })),
				],
			});

			const result = reopenUnifiedClosedTab(session);

			expect(result).not.toBeNull();
			expect(result!.tabType).toBe('file');
			expect(result!.wasDuplicate).toBe(false);
			expect(result!.session.filePreviewTabs).toHaveLength(1);
			expect(result!.session.filePreviewTabs[0].path).toBe('/test/closed.ts');
			expect(result!.session.activeFileTabId).toBe(result!.tabId);
			expect(result!.session.unifiedClosedTabHistory).toHaveLength(0);
		});

		it('rehydrates a durable browser tab and keeps an incognito one in memory', () => {
			const browserEntry = (tab: Record<string, unknown>) => ({
				type: 'browser' as const,
				tab: {
					id: 'closed-browser',
					url: 'https://example.com/',
					title: 'Example',
					createdAt: 0,
					canGoBack: true,
					canGoForward: true,
					isLoading: true,
					webContentsId: 9,
					...tab,
				},
				unifiedIndex: Number.MAX_SAFE_INTEGER,
				closedAt: 1,
			});
			const sessionWith = (entry: ReturnType<typeof browserEntry>) =>
				createMockSession({
					id: 'agent-1',
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
					unifiedClosedTabHistory: [entry as any],
				});

			// An entry stored by an earlier run, with a partition this build no longer mints.
			const durable = reopenUnifiedClosedTab(sessionWith(browserEntry({ partition: 'bogus' })))!;
			const restored = durable.session.browserTabs.find((tab) => tab.id === durable.tabId)!;
			expect(restored.partition).toBe('persist:maestro-browser-session-agent-1');
			expect(restored).toMatchObject({ canGoBack: false, isLoading: false });
			expect(restored.webContentsId).toBeUndefined();
			expect(durable.session.unifiedTabOrder[durable.session.unifiedTabOrder.length - 1]).toEqual({
				type: 'browser',
				id: durable.tabId,
			});

			const partition = 'maestro-ephemeral-agent-1-abcd1234';
			const incognito = reopenUnifiedClosedTab(
				sessionWith(browserEntry({ ephemeral: true, partition }))
			)!;
			expect(incognito.session.browserTabs[0].partition).toBe(partition);
		});

		it('resets navigation history when restoring file tab', () => {
			const closedFileTab = createMockFileTab({
				id: 'closed-file',
				path: '/test/fileB.ts',
				name: 'fileB',
				scrollTop: 100,
				navigationHistory: [
					{ path: '/test/fileA.ts', name: 'fileA', scrollTop: 0 },
					{ path: '/test/fileB.ts', name: 'fileB', scrollTop: 100 },
					{ path: '/test/fileC.ts', name: 'fileC', scrollTop: 200 },
				],
				navigationIndex: 1,
			});
			const session = createMockSession({
				aiTabs: makeAiTabs('ai-1'),
				activeTabId: 'ai-1',
				filePreviewTabs: [],
				activeFileTabId: null,
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
				unifiedClosedTabHistory: [closedFile(closedFileTab)],
			});

			const result = reopenUnifiedClosedTab(session);

			expect(result).not.toBeNull();
			expect(result!.tabType).toBe('file');
			const restoredTab = result!.session.filePreviewTabs[0];
			expect(restoredTab.navigationHistory).toHaveLength(1);
			expect(restoredTab.navigationHistory![0].path).toBe('/test/fileB.ts');
			expect(restoredTab.navigationHistory![0].name).toBe('fileB');
			expect(restoredTab.navigationHistory![0].scrollTop).toBe(100);
			expect(restoredTab.navigationIndex).toBe(0);
		});

		it('reopens AI tab from unified history', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('ai-existing'),
				activeTabId: 'ai-existing',
				unifiedTabOrder: [{ type: 'ai', id: 'ai-existing' }],
				unifiedClosedTabHistory: [
					closedAi(createMockTab({ id: 'ai-closed', agentSessionId: 'session-456' })),
				],
			});

			const result = reopenUnifiedClosedTab(session);

			expect(result).not.toBeNull();
			expect(result!.tabType).toBe('ai');
			expect(result!.wasDuplicate).toBe(false);
			expect(result!.session.aiTabs).toHaveLength(2);
			expect(result!.session.activeTabId).toBe(result!.tabId);
			expect(result!.session.activeFileTabId).toBeNull();
		});

		it.each([
			{
				label: 'switches to existing file tab when duplicate found',
				tabType: 'file' as const,
				expectedId: 'file-existing',
				sessionOverrides: {
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					filePreviewTabs: [createMockFileTab({ id: 'file-existing', path: '/test/same.ts' })],
					activeFileTabId: null,
					unifiedTabOrder: [
						{ type: 'ai' as const, id: 'ai-1' },
						{ type: 'file' as const, id: 'file-existing' },
					],
					unifiedClosedTabHistory: [
						closedFile(createMockFileTab({ id: 'file-closed', path: '/test/same.ts' })),
					],
				},
			},
			{
				label: 'repairs unifiedTabOrder when file duplicate is orphaned',
				tabType: 'file' as const,
				expectedId: 'file-existing',
				sessionOverrides: {
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					filePreviewTabs: [createMockFileTab({ id: 'file-existing', path: '/test/same.ts' })],
					activeFileTabId: null,
					unifiedTabOrder: [{ type: 'ai' as const, id: 'ai-1' }],
					unifiedClosedTabHistory: [
						closedFile(createMockFileTab({ id: 'file-closed', path: '/test/same.ts' })),
					],
				},
			},
			{
				label: 'switches to existing AI tab when duplicate found',
				tabType: 'ai' as const,
				expectedId: 'ai-existing',
				sessionOverrides: {
					aiTabs: makeAiTabs({ id: 'ai-existing', agentSessionId: 'session-same' }),
					activeTabId: 'ai-existing',
					unifiedTabOrder: [{ type: 'ai' as const, id: 'ai-existing' }],
					unifiedClosedTabHistory: [
						closedAi(createMockTab({ id: 'ai-closed', agentSessionId: 'session-same' })),
					],
				},
			},
			{
				label: 'repairs unifiedTabOrder when AI duplicate is orphaned',
				tabType: 'ai' as const,
				expectedId: 'ai-existing',
				sessionOverrides: {
					aiTabs: makeAiTabs({ id: 'ai-existing', agentSessionId: 'session-same' }),
					activeTabId: 'ai-existing',
					unifiedTabOrder: [],
					unifiedClosedTabHistory: [
						closedAi(createMockTab({ id: 'ai-closed', agentSessionId: 'session-same' })),
					],
				},
			},
		])('$label', ({ tabType, expectedId, sessionOverrides }) => {
			const result = reopenUnifiedClosedTab(createMockSession(sessionOverrides));

			expect(result).not.toBeNull();
			expect(result!.tabType).toBe(tabType);
			expect(result!.wasDuplicate).toBe(true);
			expect(result!.tabId).toBe(expectedId);
			if (tabType === 'file') {
				expect(result!.session.filePreviewTabs).toHaveLength(1);
				expect(result!.session.activeFileTabId).toBe(expectedId);
			} else {
				expect(result!.session.aiTabs).toHaveLength(1);
			}
			expect(result!.session.unifiedTabOrder).toContainEqual({ type: tabType, id: expectedId });
		});

		it('falls back to legacy closedTabHistory when unified is empty', () => {
			const closedEntry: ClosedTab = {
				tab: createMockTab({ id: 'legacy-closed', agentSessionId: 'legacy-session' }),
				index: 0,
				closedAt: Date.now(),
			};
			const session = createMockSession({
				aiTabs: makeAiTabs('ai-1'),
				activeTabId: 'ai-1',
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
				unifiedClosedTabHistory: [],
				closedTabHistory: [closedEntry],
			});

			const result = reopenUnifiedClosedTab(session);

			expect(result).not.toBeNull();
			expect(result!.tabType).toBe('ai');
			expect(result!.wasDuplicate).toBe(false);
		});

		it.each([
			{
				label:
					'restores a closed terminal tab with a freshly minted coworkingId and bumps the counter',
				nextCoworkingId: 5 as number | undefined,
				existingTerminals: [] as TerminalTab[],
				unifiedIndex: 1,
				expectedId: 5,
				expectedNext: 6,
			},
			{
				label: 'clamps the restored terminal coworkingId past the highest existing terminal id',
				nextCoworkingId: undefined,
				existingTerminals: [createMockTerminalTab({ id: 'term-existing', coworkingId: 9 })],
				unifiedIndex: 2,
				expectedId: 10,
				expectedNext: 11,
			},
		])(
			'$label',
			({ nextCoworkingId, existingTerminals, unifiedIndex, expectedId, expectedNext }) => {
				const session = createMockSession({
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					...(nextCoworkingId !== undefined ? { nextCoworkingId } : {}),
					...(existingTerminals.length > 0 ? { terminalTabs: existingTerminals } : {}),
					unifiedTabOrder: [
						{ type: 'ai', id: 'ai-1' },
						...existingTerminals.map((t) => ({ type: 'terminal' as const, id: t.id })),
					],
					unifiedClosedTabHistory: [
						closedTerminal(createMockTerminalTab({ id: 'term-1', name: null }), unifiedIndex),
					],
				});

				const result = reopenUnifiedClosedTab(session);

				expect(result).not.toBeNull();
				expect(result!.tabType).toBe('terminal');
				const restored = result!.session.terminalTabs.find((t) => t.id === result!.tabId);
				expect(restored).toBeDefined();
				expect(typeof restored!.coworkingId).toBe('number');
				expect(restored!.coworkingId).toBe(expectedId);
				expect(result!.session.nextCoworkingId).toBe(expectedNext);
			}
		);
	});

	describe('a tab id is open or parked, never both', () => {
		const row = (id: string) => ({ id, timestamp: 1, source: 'stdout' as const, text: id });
		const both = (overrides: Partial<Session> = {}) =>
			createMockSession({
				state: 'busy',
				busySource: 'ai',
				aiTabs: [
					createMockTab({ id: 'other' }),
					createMockTab({ id: 'dup', state: 'idle', logs: [row('asked'), row('canceled')] }),
				],
				activeTabId: 'other',
				orphanedThinkingTabs: [
					createMockTab({
						id: 'dup',
						state: 'busy',
						thinkingStartTime: 5,
						logs: [row('asked'), row('reply')],
					}),
				],
				...overrides,
			});

		it('closing a tab replaces a parked copy of it', () => {
			const session = both();
			session.aiTabs[1] = { ...session.aiTabs[1], state: 'busy', thinkingStartTime: 9 };
			const closed = closeTab(session, 'dup')!.session;
			expect(closed.aiTabs.map((tab) => tab.id)).toEqual(['other']);
			expect(closed.orphanedThinkingTabs?.map((tab) => tab.thinkingStartTime)).toEqual([9]);
			expect(closed.orphanedThinkingTabs?.[0].logs.map((log) => log.id)).toEqual([
				'asked',
				'reply',
				'canceled',
			]);
		});

		it('restoring a parked tab that is open folds it into the open one', () => {
			const { tab, session } = restoreOrphanedTab(both(), 'dup')!;
			expect(session.aiTabs.map((t) => t.id)).toEqual(['other', 'dup']);
			expect(session.orphanedThinkingTabs).toBeUndefined();
			expect(session.activeTabId).toBe('dup');
			// The running turn and every row of both copies survive.
			expect(tab).toBe(session.aiTabs[1]);
			expect(tab).toMatchObject({ state: 'busy', thinkingStartTime: 5 });
			expect(tab.logs.map((log) => log.id)).toEqual(['asked', 'reply', 'canceled']);
		});

		it('takes the settings the running turn was sent with over from the parked copy', () => {
			const session = both();
			session.aiTabs[1] = { ...session.aiTabs[1], turnModel: 'opus', turnEffort: 'high' };
			session.orphanedThinkingTabs![0] = {
				...session.orphanedThinkingTabs![0],
				turnProvider: 'claude-code',
				turnModel: 'haiku',
				turnEffort: undefined,
			};
			const { tab } = restoreOrphanedTab(session, 'dup')!;
			expect(tab).toMatchObject({ turnProvider: 'claude-code', turnModel: 'haiku' });
			expect(tab.turnEffort).toBeUndefined();
		});

		it('does not bring back a row the user deleted from either copy', () => {
			const session = both();
			session.aiTabs[1] = {
				...session.aiTabs[1],
				logs: [row('canceled')],
				deletedEntryIds: ['asked'],
			};
			session.orphanedThinkingTabs![0].deletedEntryIds = ['canceled'];
			const { tab } = restoreOrphanedTab(session, 'dup')!;
			expect(tab.logs.map((log) => log.id)).toEqual(['reply']);
			expect(tab.deletedEntryIds).toEqual(['canceled', 'asked']);
		});

		it('settling the turn leaves one idle tab', () => {
			const queued = { id: 'q', timestamp: 1, tabId: 'dup', type: 'message', text: 'next' };
			const settled = settleTabThinkingState(both({ executionQueue: [queued] as never }), 'dup');
			expect(settled.aiTabs.map((tab) => tab.state)).toEqual(['idle', 'idle']);
			expect(settled.orphanedThinkingTabs).toBeUndefined();
			expect(settled.state).toBe('idle');
		});

		it('finds the copy that is running its turn', () => {
			expect(findChatTab(both(), 'dup')?.state).toBe('busy');
		});
	});

	describe('reopening a tab that was closed mid-turn', () => {
		it('leaves no closed-tab entry behind when the parked tab is opened again', () => {
			const running = createMockTab({ id: 'closed', state: 'busy', agentSessionId: null });
			const open = createMockSession({
				aiTabs: [createMockTab({ id: 'other' }), running],
				activeTabId: 'closed',
			});
			const session = addAiTabToUnifiedHistory(closeTab(open, 'closed')!.session, running, 1);

			const restored = restoreOrphanedTab(session, 'closed')!.session;

			expect(restored.aiTabs.map((tab) => tab.id)).toEqual(['other', 'closed']);
			expect(restored.closedTabHistory).toEqual([]);
			expect(restored.unifiedClosedTabHistory).toEqual([]);
		});

		const closedMidTurn = () => {
			const tab = createMockTab({ id: 'closed', state: 'busy', thinkingStartTime: 5 });
			const session = createMockSession({
				state: 'busy',
				aiTabs: [tab, createMockTab({ id: 'other' })],
				activeTabId: 'closed',
				unifiedTabOrder: [
					{ type: 'ai', id: 'closed' },
					{ type: 'ai', id: 'other' },
				],
			});
			return { tab, session: closeTab(session, 'closed')!.session };
		};
		const reopen = {
			'by id': (session: Session) => reopenClosedAiTabById(session, 'closed')!,
			'as the most recent one': (session: Session) => reopenUnifiedClosedTab(session)!,
			'from the older AI-only history': (session: Session) => {
				const result = reopenClosedTab({ ...session, unifiedClosedTabHistory: [] })!;
				return { session: result.session, tabId: result.tab.id };
			},
		};
		const names = Object.keys(reopen) as Array<keyof typeof reopen>;

		it.each(names)('comes back idle once its turn has ended: %s', (how) => {
			const { tab, session } = closedMidTurn();
			const ended = settleTabThinkingState(addAiTabToUnifiedHistory(session, tab, 0), 'closed');
			const result = reopen[how](ended);

			const back = result.session.aiTabs.find((t) => t.id === result.tabId)!;
			expect(back.id).not.toBe('closed');
			expect(back.state).toBe('idle');
			expect(back.thinkingStartTime).toBeUndefined();
			expect(result.session.state).toBe('idle');
		});

		it.each(names)('stays busy while its turn is still running: %s', (how) => {
			const { tab, session } = closedMidTurn();
			const result = reopen[how](addAiTabToUnifiedHistory(session, tab, 0));

			expect(result.tabId).toBe('closed');
			expect(result.session.aiTabs.find((t) => t.id === 'closed')).toMatchObject({
				state: 'busy',
				thinkingStartTime: 5,
			});
		});

		it('stays busy in a browser when the desktop reopened it under its own id', () => {
			const { tab, session } = closedMidTurn();
			const result = reopenClosedAiTabById(
				addAiTabToUnifiedHistory({ ...session, orphanedThinkingTabs: undefined }, tab, 0),
				'closed',
				'closed'
			)!;

			expect(result.session.aiTabs.find((t) => t.id === 'closed')?.state).toBe('busy');
		});
	});

	describe('reopenClosedAiTabById', () => {
		it('returns null when no closed AI tab matches the id', () => {
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'ai-1' })],
				activeTabId: 'ai-1',
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
				unifiedClosedTabHistory: [],
				closedTabHistory: [],
			});
			expect(reopenClosedAiTabById(session, 'does-not-exist')).toBeNull();
		});

		it('restores a specific closed AI tab from unified history by id', () => {
			const closedA = createMockTab({ id: 'closed-a', agentSessionId: 'session-a' });
			const closedB = createMockTab({ id: 'closed-b', agentSessionId: 'session-b' });
			const entryA = { type: 'ai' as const, tab: closedA, unifiedIndex: 0, closedAt: Date.now() };
			const entryB = { type: 'ai' as const, tab: closedB, unifiedIndex: 1, closedAt: Date.now() };
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'ai-1' })],
				activeTabId: 'ai-1',
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
				// closedB is more recent (index 0) - target the older closedA by id
				unifiedClosedTabHistory: [entryB, entryA],
			});

			const result = reopenClosedAiTabById(session, 'closed-a');

			expect(result).not.toBeNull();
			expect(result!.tabType).toBe('ai');
			expect(result!.wasDuplicate).toBe(false);
			expect(result!.session.aiTabs).toHaveLength(2);
			expect(result!.session.activeTabId).toBe(result!.tabId);
			// Only the targeted entry is removed; the more recent one stays.
			expect(result!.session.unifiedClosedTabHistory).toHaveLength(1);
			expect(result!.session.unifiedClosedTabHistory![0].tab.id).toBe('closed-b');
		});

		it('switches to an existing tab instead of duplicating when agentSessionId matches', () => {
			const existing = createMockTab({ id: 'ai-existing', agentSessionId: 'session-dup' });
			const closed = createMockTab({ id: 'closed-dup', agentSessionId: 'session-dup' });
			const entry = { type: 'ai' as const, tab: closed, unifiedIndex: 0, closedAt: Date.now() };
			const session = createMockSession({
				aiTabs: [existing],
				activeTabId: 'ai-existing',
				unifiedTabOrder: [{ type: 'ai', id: 'ai-existing' }],
				unifiedClosedTabHistory: [entry],
			});

			const result = reopenClosedAiTabById(session, 'closed-dup');

			expect(result).not.toBeNull();
			expect(result!.wasDuplicate).toBe(true);
			expect(result!.tabId).toBe('ai-existing');
			expect(result!.session.aiTabs).toHaveLength(1);
			expect(result!.session.unifiedClosedTabHistory).toHaveLength(0);
		});

		it('falls back to legacy closedTabHistory by id', () => {
			const closed = createMockTab({ id: 'legacy-closed', agentSessionId: 'legacy-session' });
			const entry: ClosedTab = { tab: closed, index: 0, closedAt: Date.now() };
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'ai-1' })],
				activeTabId: 'ai-1',
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
				unifiedClosedTabHistory: [],
				closedTabHistory: [entry],
			});

			const result = reopenClosedAiTabById(session, 'legacy-closed');

			expect(result).not.toBeNull();
			expect(result!.tabType).toBe('ai');
			expect(result!.wasDuplicate).toBe(false);
			expect(result!.session.aiTabs).toHaveLength(2);
			expect(result!.session.closedTabHistory).toHaveLength(0);
		});
	});

	describe('navigateToNextUnifiedTab', () => {
		afterEach(() => {
			useSettingsStore.setState({
				showFilePreviewsInUnreadFilter: false,
				showBrowserTabsInUnreadFilter: false,
				showTerminalTabsInUnreadFilter: false,
			});
		});

		it.each([
			{
				label: 'returns null for session with no unifiedTabOrder',
				overrides: { unifiedTabOrder: [] },
			},
			{
				label: 'returns null for session with single tab',
				overrides: {
					aiTabs: makeAiTabs('only-tab'),
					activeTabId: 'only-tab',
					unifiedTabOrder: [{ type: 'ai' as const, id: 'only-tab' }],
				},
			},
		])('$label', ({ overrides }) => {
			expect(navigateToNextUnifiedTab(createMockSession(overrides))).toBeNull();
		});

		it.each([
			{
				label: 'navigates to next AI tab in unified order',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1', 'tab-2'),
						activeTabId: 'tab-1',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'tab-2' },
						],
					}),
				expected: { type: 'ai', id: 'tab-2', activeTabId: 'tab-2' },
			},
			{
				label: 'navigates from AI tab to file tab',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('ai-1'),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						activeTabId: 'ai-1',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'ai-1' },
							{ type: 'file', id: 'file-1' },
						],
					}),
				expected: { type: 'file', id: 'file-1', activeFileTabId: 'file-1' },
			},
			{
				label: 'navigates from file tab to AI tab',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('ai-1'),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						activeTabId: 'ai-1',
						activeFileTabId: 'file-1',
						unifiedTabOrder: [
							{ type: 'file', id: 'file-1' },
							{ type: 'ai', id: 'ai-1' },
						],
					}),
				expected: { type: 'ai', id: 'ai-1', activeTabId: 'ai-1', activeFileTabId: null },
			},
			{
				label: 'wraps around to first tab when at last tab',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1', 'tab-2'),
						activeTabId: 'tab-2',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'tab-2' },
						],
					}),
				expected: { type: 'ai', id: 'tab-1' },
			},
			{
				label: 'skips read AI tabs without drafts in showUnreadOnly mode',
				unreadOnly: true,
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs(
							{ id: 'read-tab', hasUnread: false, inputValue: '' },
							{ id: 'unread-tab', hasUnread: true }
						),
						activeTabId: 'read-tab',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'read-tab' },
							{ type: 'ai', id: 'unread-tab' },
						],
					}),
				expected: { type: 'ai', id: 'unread-tab' },
			},
			{
				label: 'includes file tabs in showUnreadOnly mode when setting enabled',
				unreadOnly: true,
				settings: { showFilePreviewsInUnreadFilter: true },
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs({ id: 'read-tab', hasUnread: false, inputValue: '' }),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						activeTabId: 'read-tab',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'read-tab' },
							{ type: 'file', id: 'file-1' },
						],
					}),
				expected: { type: 'file', id: 'file-1' },
			},
			{
				label: 'skips file tabs in showUnreadOnly mode when setting disabled',
				unreadOnly: true,
				settings: { showFilePreviewsInUnreadFilter: false },
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs(
							{ id: 'read-tab', hasUnread: false, inputValue: '' },
							{ id: 'unread-tab', hasUnread: true, inputValue: '' }
						),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						activeTabId: 'read-tab',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'read-tab' },
							{ type: 'file', id: 'file-1' },
							{ type: 'ai', id: 'unread-tab' },
						],
					}),
				expected: { type: 'ai', id: 'unread-tab' },
			},
			{
				label:
					'keeps the active file tab visible in showUnreadOnly mode even when file-preview setting is off',
				unreadOnly: true,
				settings: { showFilePreviewsInUnreadFilter: false },
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs({ id: 'read-tab', hasUnread: false, inputValue: '' }),
						filePreviewTabs: [
							createMockFileTab({ id: 'file-active' }),
							createMockFileTab({ id: 'file-other' }),
						],
						activeTabId: 'read-tab',
						activeFileTabId: 'file-active',
						unifiedTabOrder: [
							{ type: 'file', id: 'file-active' },
							{ type: 'file', id: 'file-other' },
							{ type: 'ai', id: 'read-tab' },
						],
					}),
				expected: { type: 'ai', id: 'read-tab' },
			},
			{
				label: 'includes browser tabs in showUnreadOnly mode when setting enabled',
				unreadOnly: true,
				settings: { showBrowserTabsInUnreadFilter: true },
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs({ id: 'read-tab', hasUnread: false, inputValue: '' }),
						browserTabs: [createMockBrowserTab({ id: 'browser-1' }) as any],
						activeTabId: 'read-tab',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'read-tab' },
							{ type: 'browser', id: 'browser-1' },
						],
					}),
				expected: { type: 'browser', id: 'browser-1' },
			},
			{
				label: 'skips browser tabs in showUnreadOnly mode when setting disabled',
				unreadOnly: true,
				settings: { showBrowserTabsInUnreadFilter: false },
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs(
							{ id: 'read-tab', hasUnread: false, inputValue: '' },
							{ id: 'unread-tab', hasUnread: true, inputValue: '' }
						),
						browserTabs: [createMockBrowserTab({ id: 'browser-1' }) as any],
						activeTabId: 'read-tab',
						activeBrowserTabId: null,
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'read-tab' },
							{ type: 'browser', id: 'browser-1' },
							{ type: 'ai', id: 'unread-tab' },
						],
					}),
				expected: { type: 'ai', id: 'unread-tab' },
			},
			{
				label: 'navigates to first tab when current tab not found in unified order',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1', 'tab-2'),
						activeTabId: 'non-existent',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'tab-2' },
						],
					}),
				expected: { type: 'ai', id: 'tab-1' },
			},
			{
				label: 'skips orphaned AI entries in unifiedTabOrder',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('ai-1', 'ai-2'),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						activeTabId: 'ai-2',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'ai-1' },
							{ type: 'ai', id: 'ai-2' },
							{ type: 'ai', id: 'orphaned-ai' },
							{ type: 'file', id: 'file-1' },
						],
					}),
				expected: { type: 'file', id: 'file-1', activeFileTabId: 'file-1' },
			},
			{
				label: 'skips orphaned file entries in unifiedTabOrder',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('ai-1', 'ai-2'),
						filePreviewTabs: [],
						activeTabId: 'ai-1',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'ai-1' },
							{ type: 'file', id: 'orphaned-file' },
							{ type: 'ai', id: 'ai-2' },
						],
					}),
				expected: { type: 'ai', id: 'ai-2' },
			},
			{
				label: 'skips orphaned entries in showUnreadOnly mode',
				unreadOnly: true,
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs(
							{ id: 'read-tab', hasUnread: false, inputValue: '' },
							{ id: 'unread-tab', hasUnread: true }
						),
						filePreviewTabs: [],
						activeTabId: 'read-tab',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'read-tab' },
							{ type: 'file', id: 'orphaned-file' },
							{ type: 'ai', id: 'unread-tab' },
						],
					}),
				expected: { type: 'ai', id: 'unread-tab' },
			},
		])('$label', ({ session, unreadOnly, settings, expected }) => {
			if (settings) useSettingsStore.setState(settings);
			const result = navigateToNextUnifiedTab(session(), unreadOnly);
			expect(result!.type).toBe(expected.type);
			expect(result!.id).toBe(expected.id);
			if ('activeTabId' in expected) expect(result!.session.activeTabId).toBe(expected.activeTabId);
			if ('activeFileTabId' in expected) {
				expect(result!.session.activeFileTabId).toBe(expected.activeFileTabId);
			}
		});

		const makeTerminalUnreadSession = () =>
			createMockSession({
				aiTabs: makeAiTabs(
					{ id: 'ai-unread', hasUnread: true },
					{ id: 'ai-read', hasUnread: false, inputValue: '' }
				),
				terminalTabs: [
					{ id: 'term-1', name: 'Terminal 1' } as any,
					{ id: 'term-2', name: 'Terminal 2' } as any,
				],
				activeTabId: 'ai-read',
				activeTerminalTabId: 'term-2',
				activeFileTabId: null,
				inputMode: 'terminal',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-unread' },
					{ type: 'terminal', id: 'term-1' },
					{ type: 'ai', id: 'ai-read' },
					{ type: 'terminal', id: 'term-2' },
				],
			});

		it('does not jump to the last-active AI tab when on a terminal tab in unread filter', () => {
			useSettingsStore.setState({ showTerminalTabsInUnreadFilter: true });
			const session = makeTerminalUnreadSession();

			const forward = navigateToNextUnifiedTab(session, true);
			expect(forward!.type).toBe('ai');
			expect(forward!.id).toBe('ai-unread');

			const backward = navigateToPrevUnifiedTab(session, true);
			expect(backward!.type).toBe('terminal');
			expect(backward!.id).toBe('term-1');
		});

		it('skips non-active terminal tabs in showUnreadOnly mode when setting disabled', () => {
			useSettingsStore.setState({ showTerminalTabsInUnreadFilter: false });
			const backward = navigateToPrevUnifiedTab(makeTerminalUnreadSession(), true);
			expect(backward!.type).toBe('ai');
			expect(backward!.id).toBe('ai-unread');
		});
	});

	describe('navigateToPrevUnifiedTab', () => {
		afterEach(() => {
			useSettingsStore.setState({
				showFilePreviewsInUnreadFilter: false,
				showBrowserTabsInUnreadFilter: false,
				showTerminalTabsInUnreadFilter: false,
			});
		});

		it.each([
			{
				label: 'returns null for session with no unifiedTabOrder',
				overrides: { unifiedTabOrder: [] },
			},
			{
				label: 'returns null for session with single tab',
				overrides: {
					aiTabs: makeAiTabs('only-tab'),
					activeTabId: 'only-tab',
					unifiedTabOrder: [{ type: 'ai' as const, id: 'only-tab' }],
				},
			},
		])('$label', ({ overrides }) => {
			expect(navigateToPrevUnifiedTab(createMockSession(overrides))).toBeNull();
		});

		it.each([
			{
				label: 'navigates to previous AI tab in unified order',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1', 'tab-2'),
						activeTabId: 'tab-2',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'tab-2' },
						],
					}),
				expected: { type: 'ai', id: 'tab-1', activeTabId: 'tab-1' },
			},
			{
				label: 'navigates from file tab to AI tab',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('ai-1'),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						activeTabId: 'ai-1',
						activeFileTabId: 'file-1',
						unifiedTabOrder: [
							{ type: 'ai', id: 'ai-1' },
							{ type: 'file', id: 'file-1' },
						],
					}),
				expected: { type: 'ai', id: 'ai-1', activeTabId: 'ai-1', activeFileTabId: null },
			},
			{
				label: 'navigates from AI tab to file tab',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('ai-1'),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						activeTabId: 'ai-1',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'file', id: 'file-1' },
							{ type: 'ai', id: 'ai-1' },
						],
					}),
				expected: { type: 'file', id: 'file-1', activeFileTabId: 'file-1' },
			},
			{
				label: 'wraps around to last tab when at first tab',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1', 'tab-2'),
						activeTabId: 'tab-1',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'tab-2' },
						],
					}),
				expected: { type: 'ai', id: 'tab-2' },
			},
			{
				label: 'skips read AI tabs without drafts in showUnreadOnly mode',
				unreadOnly: true,
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs(
							{ id: 'unread-tab', hasUnread: true },
							{ id: 'read-tab', hasUnread: false, inputValue: '' }
						),
						activeTabId: 'read-tab',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'unread-tab' },
							{ type: 'ai', id: 'read-tab' },
						],
					}),
				expected: { type: 'ai', id: 'unread-tab' },
			},
			{
				label: 'includes file tabs in showUnreadOnly mode when setting enabled',
				unreadOnly: true,
				settings: { showFilePreviewsInUnreadFilter: true },
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs({ id: 'read-tab', hasUnread: false, inputValue: '' }),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						activeTabId: 'read-tab',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'file', id: 'file-1' },
							{ type: 'ai', id: 'read-tab' },
						],
					}),
				expected: { type: 'file', id: 'file-1' },
			},
			{
				label: 'skips file tabs in showUnreadOnly mode when setting disabled',
				unreadOnly: true,
				settings: { showFilePreviewsInUnreadFilter: false },
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs(
							{ id: 'read-tab', hasUnread: false, inputValue: '' },
							{ id: 'unread-tab', hasUnread: true, inputValue: '' }
						),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						activeTabId: 'read-tab',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'unread-tab' },
							{ type: 'file', id: 'file-1' },
							{ type: 'ai', id: 'read-tab' },
						],
					}),
				expected: { type: 'ai', id: 'unread-tab' },
			},
			{
				label: 'includes browser tabs in showUnreadOnly mode when setting enabled',
				unreadOnly: true,
				settings: { showBrowserTabsInUnreadFilter: true },
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs({ id: 'read-tab', hasUnread: false, inputValue: '' }),
						browserTabs: [createMockBrowserTab({ id: 'browser-1' }) as any],
						activeTabId: 'read-tab',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'browser', id: 'browser-1' },
							{ type: 'ai', id: 'read-tab' },
						],
					}),
				expected: { type: 'browser', id: 'browser-1' },
			},
			{
				label: 'navigates to last tab when current tab not found in unified order',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1', 'tab-2'),
						activeTabId: 'non-existent',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'tab-2' },
						],
					}),
				expected: { type: 'ai', id: 'tab-2' },
			},
			{
				label: 'skips orphaned AI entries in unifiedTabOrder',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('ai-1', 'ai-2'),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						activeTabId: 'ai-1',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'file', id: 'file-1' },
							{ type: 'ai', id: 'orphaned-ai' },
							{ type: 'ai', id: 'ai-1' },
							{ type: 'ai', id: 'ai-2' },
						],
					}),
				expected: { type: 'file', id: 'file-1', activeFileTabId: 'file-1' },
			},
			{
				label: 'skips orphaned file entries in unifiedTabOrder',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('ai-1', 'ai-2'),
						filePreviewTabs: [],
						activeTabId: 'ai-2',
						activeFileTabId: null,
						unifiedTabOrder: [
							{ type: 'ai', id: 'ai-1' },
							{ type: 'file', id: 'orphaned-file' },
							{ type: 'ai', id: 'ai-2' },
						],
					}),
				expected: { type: 'ai', id: 'ai-1' },
			},
		])('$label', ({ session, unreadOnly, settings, expected }) => {
			if (settings) useSettingsStore.setState(settings);
			const result = navigateToPrevUnifiedTab(session(), unreadOnly);
			expect(result!.type).toBe(expected.type);
			expect(result!.id).toBe(expected.id);
			if ('activeTabId' in expected) expect(result!.session.activeTabId).toBe(expected.activeTabId);
			if ('activeFileTabId' in expected) {
				expect(result!.session.activeFileTabId).toBe(expected.activeFileTabId);
			}
		});

		it('keeps the active browser and terminal tabs visible when their settings are disabled', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs({ id: 'read-tab', hasUnread: false, inputValue: '' }),
				browserTabs: [
					createMockBrowserTab({ id: 'browser-active' }) as any,
					createMockBrowserTab({ id: 'browser-other' }) as any,
				],
				terminalTabs: [
					{ id: 'term-active', name: 'Terminal 1' } as any,
					{ id: 'term-other', name: 'Terminal 2' } as any,
				],
				activeTabId: 'read-tab',
				activeBrowserTabId: 'browser-active',
				activeTerminalTabId: 'term-active',
				activeFileTabId: null,
			});
			const order = [
				{ type: 'ai' as const, id: 'read-tab' },
				{ type: 'browser' as const, id: 'browser-active' },
				{ type: 'browser' as const, id: 'browser-other' },
				{ type: 'terminal' as const, id: 'term-active' },
				{ type: 'terminal' as const, id: 'term-other' },
			];

			expect(filterUnifiedTabOrderForUnread(session, order).map((ref) => ref.id)).toEqual([
				'read-tab',
				'browser-active',
				'term-active',
			]);
		});

		it('cycles through mixed AI and file tabs correctly', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('ai-1', 'ai-2'),
				filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
				activeTabId: 'ai-2',
				activeFileTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
					{ type: 'ai', id: 'ai-2' },
				],
			});

			const result1 = navigateToPrevUnifiedTab(session);
			expect(result1!.type).toBe('file');
			expect(result1!.id).toBe('file-1');

			const result2 = navigateToPrevUnifiedTab(result1!.session);
			expect(result2!.type).toBe('ai');
			expect(result2!.id).toBe('ai-1');

			const result3 = navigateToPrevUnifiedTab(result2!.session);
			expect(result3!.type).toBe('ai');
			expect(result3!.id).toBe('ai-2');
		});

		// Regression: when the user is on a browser tab whose adjacent AI tab is
		// also referenced by session.activeTabId, navigating prev to the AI tab
		// must clear activeBrowserTabId instead of no-oping.
		it('navigates from active browser tab to AI tab even when activeTabId still points at that AI tab', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('ai-1'),
				browserTabs: [createMockBrowserTab({ id: 'browser-1' })],
				activeTabId: 'ai-1',
				activeBrowserTabId: 'browser-1',
				activeFileTabId: null,
				activeTerminalTabId: null,
				inputMode: 'ai',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'browser', id: 'browser-1' },
				],
			});

			const result = navigateToPrevUnifiedTab(session);

			expect(result!.type).toBe('ai');
			expect(result!.id).toBe('ai-1');
			expect(result!.session.activeTabId).toBe('ai-1');
			expect(result!.session.activeBrowserTabId).toBeNull();
			expect(result!.session.activeFileTabId).toBeNull();
			expect(result!.session.activeTerminalTabId).toBeNull();
		});
	});

	describe('extractQuickTabName', () => {
		it('extracts PR number from GitHub PR URL', () => {
			expect(
				extractQuickTabName('https://github.com/RunMaestro/Maestro/pull/380 review this PR')
			).toBe('PR #380');
		});

		it('extracts issue number from GitHub issue URL', () => {
			expect(
				extractQuickTabName(
					'thoughts on this issue? https://github.com/RunMaestro/Maestro/issues/381'
				)
			).toBe('Issue #381');
		});

		it('extracts discussion number from GitHub discussion URL', () => {
			expect(extractQuickTabName('https://github.com/org/repo/discussions/42')).toBe(
				'Discussion #42'
			);
		});

		it('extracts Jira-style ticket ID', () => {
			expect(extractQuickTabName('fix JIRA-1234 memory leak')).toBe('JIRA-1234');
			expect(extractQuickTabName('implement PROJ-99')).toBe('PROJ-99');
		});

		it('extracts inline PR reference', () => {
			expect(extractQuickTabName('review PR #256')).toBe('PR #256');
			expect(extractQuickTabName('look at pull request #100')).toBe('PR #100');
		});

		it('extracts inline issue reference', () => {
			expect(extractQuickTabName('fix issue #42')).toBe('Issue #42');
		});

		it('returns null for plain text messages', () => {
			expect(extractQuickTabName('help me implement dark mode')).toBeNull();
			expect(extractQuickTabName('refactor the auth module')).toBeNull();
		});

		it('returns null for empty or whitespace-only messages', () => {
			expect(extractQuickTabName('')).toBeNull();
			expect(extractQuickTabName('   ')).toBeNull();
		});

		it('prefers GitHub URL over inline reference when both present', () => {
			// URL pattern matches first
			expect(extractQuickTabName('review PR #999 at https://github.com/org/repo/pull/123')).toBe(
				'PR #123'
			);
		});

		it('handles URLs with query params and fragments', () => {
			expect(extractQuickTabName('https://github.com/org/repo/pull/456?diff=split#review')).toBe(
				'PR #456'
			);
			expect(extractQuickTabName('https://github.com/org/repo/issues/789?q=is%3Aopen')).toBe(
				'Issue #789'
			);
		});
	});

	describe('hidden AI tabs', () => {
		it('visibleAiTabs drops hidden consult tabs', () => {
			const visible = createMockTab({ id: 'ai-1' });
			const consult = createMockTab({ id: 'consult', hidden: true });

			expect(visibleAiTabs([visible, consult]).map((t) => t.id)).toEqual(['ai-1']);
		});

		it('visibleAiTabs returns the input by reference when nothing is hidden', () => {
			const tabs = [createMockTab({ id: 'ai-1' }), createMockTab({ id: 'ai-2' })];

			expect(visibleAiTabs(tabs)).toBe(tabs);
		});

		it('visibleAiTabs tolerates a missing tab list', () => {
			expect(visibleAiTabs(undefined)).toEqual([]);
		});

		it('hasUnreadVisibleTab ignores an unread hidden consult tab', () => {
			const consult = createMockTab({ id: 'consult', hidden: true, hasUnread: true });

			expect(hasUnreadVisibleTab([consult])).toBe(false);
			expect(hasUnreadVisibleTab([consult, createMockTab({ id: 'ai-1', hasUnread: true })])).toBe(
				true
			);
			expect(hasUnreadVisibleTab([])).toBe(false);
			expect(hasUnreadVisibleTab(undefined)).toBe(false);
		});

		it('keeps a hidden tab out of the strip even though it holds a unifiedTabOrder ref', () => {
			const visible = createMockTab({ id: 'ai-1' });
			const consult = createMockTab({ id: 'consult', hidden: true });
			const session = createMockSession({
				aiTabs: [visible, consult],
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'ai', id: 'consult' },
				],
			});

			expect(buildUnifiedTabs(session).map((t) => t.id)).toEqual(['ai-1']);
		});

		it('does not let the orphan fallback re-surface a hidden tab with no order ref', () => {
			const visible = createMockTab({ id: 'ai-1' });
			const consult = createMockTab({ id: 'consult', hidden: true });
			const session = createMockSession({
				aiTabs: [visible, consult],
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
			});

			expect(buildUnifiedTabs(session).map((t) => t.id)).toEqual(['ai-1']);
		});

		it('revealAiTab surfaces the tab at its original position in the strip', () => {
			const consult = createMockTab({ id: 'consult', hidden: true });
			const trailing = createMockTab({ id: 'ai-2' });
			const session = createMockSession({
				aiTabs: [consult, trailing],
				unifiedTabOrder: [
					{ type: 'ai', id: 'consult' },
					{ type: 'ai', id: 'ai-2' },
				],
			});

			const revealed = revealAiTab(session, 'consult');

			// Position is preserved because the ref was never removed while hidden.
			expect(buildUnifiedTabs(revealed).map((t) => t.id)).toEqual(['consult', 'ai-2']);
			expect(revealed.aiTabs.find((t) => t.id === 'consult')!.hidden).toBe(false);
		});

		it('revealAiTab returns the session unchanged for a visible or unknown tab', () => {
			const visible = createMockTab({ id: 'ai-1' });
			const session = createMockSession({ aiTabs: [visible] });

			expect(revealAiTab(session, 'ai-1')).toBe(session);
			expect(revealAiTab(session, 'nope')).toBe(session);
		});

		// A hidden tab keeps its unifiedTabOrder ref (that's what restores its position
		// on reveal), so every index the keyboard uses has to be taken from the strip's
		// list rather than the stored one. Otherwise cycling stops on chips that aren't
		// drawn: the user presses prev-tab and the panel changes with no tab selected.
		const hiddenConsultSession = () =>
			createMockSession({
				aiTabs: [
					createMockTab({ id: 'ai-1' }),
					createMockTab({ id: 'consult-1', hidden: true }),
					createMockTab({ id: 'consult-2', hidden: true }),
					createMockTab({ id: 'ai-2' }),
				],
				activeTabId: 'ai-2',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'ai', id: 'consult-1' },
					{ type: 'ai', id: 'consult-2' },
					{ type: 'ai', id: 'ai-2' },
				],
			});

		it('steps prev-tab straight past hidden tabs onto the previous chip', () => {
			const result = navigateToPrevUnifiedTab(hiddenConsultSession());

			expect(result?.id).toBe('ai-1');
		});

		it('steps next-tab straight past hidden tabs when wrapping', () => {
			const session = { ...hiddenConsultSession(), activeTabId: 'ai-1' };

			const result = navigateToNextUnifiedTab(session);

			expect(result?.id).toBe('ai-2');
		});

		it('counts Cmd+N over visible chips only', () => {
			const session = hiddenConsultSession();

			expect(navigateToUnifiedTabByIndex(session, 1)?.id).toBe('ai-2');
			// Two chips are rendered, so there is no third position to reach.
			expect(navigateToUnifiedTabByIndex(session, 2)).toBeNull();
		});

		it('treats the last visible chip as the last tab', () => {
			expect(navigateToLastUnifiedTab(hiddenConsultSession())?.id).toBe('ai-2');
		});

		it('resolves a tab by id against the visible order', () => {
			const session = hiddenConsultSession();

			expect(navigateToUnifiedTabById(session, 'ai', 'ai-2')?.id).toBe('ai-2');
		});

		it('hands focus to a visible neighbor when the active tab is closed', () => {
			const result = closeTab(hiddenConsultSession(), 'ai-2');

			expect(result?.session.activeTabId).toBe('ai-1');
		});

		// Closing the ONLY chip in the strip while hidden consult tabs sit in the
		// session used to leave an empty strip with one of those consults painted
		// under it - a conversation the user never opened, and no chip to click back
		// from. Hidden tabs are data containers, not company.
		const soleVisibleTabSession = () =>
			createMockSession({
				aiTabs: [
					createMockTab({ id: 'consult-1', hidden: true }),
					createMockTab({ id: 'consult-2', hidden: true }),
					createMockTab({ id: 'ai-1' }),
				],
				activeTabId: 'ai-1',
				unifiedTabOrder: [
					{ type: 'ai', id: 'consult-1' },
					{ type: 'ai', id: 'consult-2' },
					{ type: 'ai', id: 'ai-1' },
				],
			});

		it('replaces the only visible tab rather than falling onto a hidden consult', () => {
			const session = soleVisibleTabSession();

			const result = closeTab(session, 'ai-1')!;

			const strip = buildUnifiedTabs(result.session);
			expect(strip).toHaveLength(1);
			expect(result.session.activeTabId).toBe(strip[0].id);
			expect(result.session.activeTabId).not.toBe('consult-1');
			expect(result.session.activeTabId).not.toBe('consult-2');
			// The fresh tab is a new empty chat, not one of the consults.
			expect(getActiveTab(result.session)?.logs).toEqual([]);
		});

		it('keeps the hidden consult tabs when it creates the replacement', () => {
			const result = closeTab(soleVisibleTabSession(), 'ai-1')!;

			expect(result.session.aiTabs.map((t) => t.id)).toContain('consult-1');
			expect(result.session.aiTabs.map((t) => t.id)).toContain('consult-2');
			expect(result.session.unifiedTabOrder).toContainEqual({ type: 'ai', id: 'consult-1' });
		});

		it('blanks activeTabId instead of landing on a hidden tab when a terminal survives', () => {
			const base = soleVisibleTabSession();
			const session = createMockSession({
				...base,
				terminalTabs: [{ id: 'term-1' }] as never,
				unifiedTabOrder: [...base.unifiedTabOrder, { type: 'terminal', id: 'term-1' }],
			});

			const result = closeTab(session, 'ai-1')!;

			// No replacement chat: the terminal is still there to land on.
			expect(result.session.aiTabs.map((t) => t.id)).toEqual(['consult-1', 'consult-2']);
			expect(result.session.activeTabId).toBe('');
			expect(result.session.activeTerminalTabId).toBe('term-1');
		});

		it('getActiveTab prefers a visible tab when activeTabId points nowhere', () => {
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'consult-1', hidden: true }), createMockTab({ id: 'ai-1' })],
				activeTabId: '',
			});

			expect(getActiveTab(session)?.id).toBe('ai-1');
		});

		it('hands focus to a visible neighbor when the active file tab is closed', () => {
			const fileTab = createMockFileTab({ id: 'file-1' });
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'ai-1' }), createMockTab({ id: 'consult-1', hidden: true })],
				activeTabId: 'ai-1',
				filePreviewTabs: [fileTab],
				activeFileTabId: 'file-1',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'ai', id: 'consult-1' },
					{ type: 'file', id: 'file-1' },
				],
			});

			const result = closeFileTab(session, 'file-1');

			expect(result?.session.activeTabId).toBe('ai-1');
			expect(result?.session.activeFileTabId).toBeNull();
			// The hidden tab keeps its stored ref so revealing it still restores position.
			expect(result?.session.unifiedTabOrder).toContainEqual({ type: 'ai', id: 'consult-1' });
		});
	});

	describe('buildUnifiedTabs', () => {
		const makeTiledGroupSession = (unifiedTabOrder: Session['unifiedTabOrder']) =>
			createMockSession({
				aiTabs: makeAiTabs('ai-1', 'ai-tiled'),
				filePreviewTabs: [createMockFileTab({ id: 'file-tiled' })],
				unifiedTabOrder,
				tabGroups: [
					makeSplitGroup(
						[
							{ type: 'ai', id: 'ai-tiled' },
							{ type: 'file', id: 'file-tiled' },
						],
						0
					),
				],
				activeGroupId: 'g1',
			});

		it.each([
			{
				label: 'returns tabs in unifiedTabOrder sequence',
				overrides: {
					aiTabs: makeAiTabs('ai-1'),
					filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
					unifiedTabOrder: [
						{ type: 'file' as const, id: 'file-1' },
						{ type: 'ai' as const, id: 'ai-1' },
					],
				},
				expected: [
					{ type: 'file', id: 'file-1' },
					{ type: 'ai', id: 'ai-1' },
				],
			},
			{
				label: 'appends orphaned AI tabs not in unifiedTabOrder',
				overrides: {
					aiTabs: makeAiTabs('ai-1', 'ai-orphaned'),
					unifiedTabOrder: [{ type: 'ai' as const, id: 'ai-1' }],
				},
				expected: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'ai', id: 'ai-orphaned' },
				],
			},
			{
				label: 'appends orphaned file tabs not in unifiedTabOrder',
				overrides: {
					aiTabs: makeAiTabs('ai-1'),
					filePreviewTabs: [createMockFileTab({ id: 'file-orphaned' })],
					unifiedTabOrder: [{ type: 'ai' as const, id: 'ai-1' }],
				},
				expected: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-orphaned' },
				],
			},
			{
				label: 'skips unifiedTabOrder refs with no matching tab data',
				overrides: {
					aiTabs: makeAiTabs('ai-1'),
					unifiedTabOrder: [
						{ type: 'ai' as const, id: 'ai-1' },
						{ type: 'ai' as const, id: 'ai-deleted' },
					],
				},
				expected: [{ type: 'ai', id: 'ai-1' }],
			},
			{
				label: 'returns empty array for empty session',
				overrides: { aiTabs: [], filePreviewTabs: [], unifiedTabOrder: [] },
				expected: [],
			},
		])('$label', ({ overrides, expected }) => {
			const result = buildUnifiedTabs(createMockSession(overrides));
			expect(result.map(({ type, id }) => ({ type, id }))).toEqual(expected);
		});

		it('hides tabs that are tiled into a group (the group chip represents them)', () => {
			const result = buildUnifiedTabs(makeTiledGroupSession([{ type: 'ai', id: 'ai-1' }]));

			expect(result).toHaveLength(2);
			expect(result.some((t) => t.id === 'ai-1' && t.type === 'ai')).toBe(true);
			expect(result.some((t) => t.id === 'g1' && t.type === 'group')).toBe(true);
			expect(result.some((t) => t.id === 'ai-tiled')).toBe(false);
			expect(result.some((t) => t.id === 'file-tiled')).toBe(false);
		});

		it('renders a group ref inline at its position in unifiedTabOrder', () => {
			const result = buildUnifiedTabs(
				makeTiledGroupSession([
					{ type: 'group', id: 'g1' },
					{ type: 'ai', id: 'ai-1' },
				])
			);

			expect(result).toHaveLength(2);
			expect(result[0].type).toBe('group');
			expect(result[0].id).toBe('g1');
			expect(result[1]).toMatchObject({ type: 'ai', id: 'ai-1' });
		});
	});

	describe('ensureInUnifiedTabOrder', () => {
		it('returns same array if tab already present', () => {
			const order = [
				{ type: 'ai' as const, id: 'ai-1' },
				{ type: 'file' as const, id: 'file-1' },
			];

			const result = ensureInUnifiedTabOrder(order, 'ai', 'ai-1');

			expect(result).toBe(order);
		});

		it('appends tab if not present', () => {
			const order = [{ type: 'ai' as const, id: 'ai-1' }];

			const result = ensureInUnifiedTabOrder(order, 'file', 'file-new');

			expect(result).toHaveLength(2);
			expect(result[1]).toEqual({ type: 'file', id: 'file-new' });
			expect(result).not.toBe(order);
		});

		it('distinguishes between ai and file types with same id', () => {
			const order = [{ type: 'ai' as const, id: 'same-id' }];

			const result = ensureInUnifiedTabOrder(order, 'file', 'same-id');

			expect(result).toHaveLength(2);
			expect(result[1]).toEqual({ type: 'file', id: 'same-id' });
		});

		it('works with empty array', () => {
			const result = ensureInUnifiedTabOrder([], 'ai', 'ai-1');

			expect(result).toHaveLength(1);
			expect(result[0]).toEqual({ type: 'ai', id: 'ai-1' });
		});
	});

	describe('getRepairedUnifiedTabOrder', () => {
		it('returns original order when no orphans exist', () => {
			const session = createMockSession({
				aiTabs: makeAiTabs('tab-1', 'tab-2'),
				unifiedTabOrder: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'ai', id: 'tab-2' },
				],
			});

			expect(getRepairedUnifiedTabOrder(session)).toBe(session.unifiedTabOrder);
		});

		it.each([
			{
				label: 'appends orphaned AI tabs not in unifiedTabOrder',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1', 'tab-2', 'orphan-tab'),
						unifiedTabOrder: [
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'tab-2' },
						],
					}),
				expected: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'ai', id: 'tab-2' },
					{ type: 'ai', id: 'orphan-tab' },
				],
			},
			{
				label: 'appends orphaned file tabs not in unifiedTabOrder',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('ai-1'),
						filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
						unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
					}),
				expected: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
				],
			},
			{
				label: 'handles undefined unifiedTabOrder',
				session: () => {
					const s = createMockSession({ aiTabs: makeAiTabs('tab-1') });
					(s as any).unifiedTabOrder = undefined;
					return s;
				},
				expected: [{ type: 'ai', id: 'tab-1' }],
			},
			{
				label: 'prunes stale entries whose tabs no longer exist',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1'),
						unifiedTabOrder: [
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'deleted-tab' },
						],
					}),
				expected: [{ type: 'ai', id: 'tab-1' }],
			},
			{
				label: 'removes duplicate live refs so navigation indices match buildUnifiedTabs',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1', 'tab-2'),
						unifiedTabOrder: [
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'tab-2' },
						],
					}),
				expected: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'ai', id: 'tab-2' },
				],
			},
			{
				label:
					'drops a lingering member ref for a tab tiled into a group so navigation matches the strip',
				session: () =>
					createMockSession({
						aiTabs: makeAiTabs('tab-1', 'grouped-a', 'grouped-b'),
						unifiedTabOrder: [
							{ type: 'ai', id: 'tab-1' },
							{ type: 'ai', id: 'grouped-a' },
							{ type: 'group', id: 'g1' },
						],
						tabGroups: [
							makeSplitGroup(
								[
									{ type: 'ai', id: 'grouped-a' },
									{ type: 'ai', id: 'grouped-b' },
								],
								0
							),
						],
					}),
				expected: [
					{ type: 'ai', id: 'tab-1' },
					{ type: 'group', id: 'g1' },
				],
			},
		])('$label', ({ session, expected }) => {
			expect(getRepairedUnifiedTabOrder(session())).toEqual(expected);
		});
	});

	describe('navigation with orphaned tabs', () => {
		it.each([
			{
				label: 'navigateToNextUnifiedTab reaches orphaned tabs',
				tabs: ['tab-1', 'tab-2', 'orphan-tab'],
				activeTabId: 'tab-2',
				order: [
					{ type: 'ai' as const, id: 'tab-1' },
					{ type: 'ai' as const, id: 'tab-2' },
				],
				navigate: (s: Session) => navigateToNextUnifiedTab(s),
				expectedOrderLen: 3,
				checkActiveTabId: true,
			},
			{
				label: 'navigateToPrevUnifiedTab reaches orphaned tabs',
				tabs: ['tab-1', 'orphan-tab'],
				activeTabId: 'tab-1',
				order: [{ type: 'ai' as const, id: 'tab-1' }],
				navigate: (s: Session) => navigateToPrevUnifiedTab(s),
				expectedOrderLen: 2,
			},
			{
				label: 'navigateToUnifiedTabByIndex navigates to orphaned tab position',
				tabs: ['tab-1', 'orphan-tab'],
				activeTabId: 'tab-1',
				order: [{ type: 'ai' as const, id: 'tab-1' }],
				navigate: (s: Session) => navigateToUnifiedTabByIndex(s, 1),
				expectedOrderLen: 2,
			},
			{
				label: 'navigateToLastUnifiedTab reaches orphaned last tab',
				tabs: ['tab-1', 'orphan-tab'],
				activeTabId: 'tab-1',
				order: [{ type: 'ai' as const, id: 'tab-1' }],
				navigate: (s: Session) => navigateToLastUnifiedTab(s),
			},
		])('$label', ({ tabs, activeTabId, order, navigate, expectedOrderLen, checkActiveTabId }) => {
			const session = createMockSession({
				aiTabs: makeAiTabs(...tabs),
				activeTabId,
				activeFileTabId: null,
				unifiedTabOrder: order,
			});

			const result = navigate(session);
			expect(result).not.toBeNull();
			expect(result!.id).toBe('orphan-tab');
			if (checkActiveTabId) expect(result!.session.activeTabId).toBe('orphan-tab');
			if (expectedOrderLen !== undefined) {
				expect(result!.session.unifiedTabOrder).toHaveLength(expectedOrderLen);
			}
		});
	});

	describe('reopenClosedTab unifiedTabOrder fix', () => {
		it('adds restored tab to unifiedTabOrder', () => {
			const closedTab = createMockTab({ id: 'closed-1', agentSessionId: null });
			const remainingTab = createMockTab({ id: 'remaining-1' });
			const session = createMockSession({
				aiTabs: [remainingTab],
				activeTabId: 'remaining-1',
				closedTabHistory: [{ tab: closedTab, index: 0 }],
				unifiedTabOrder: [{ type: 'ai', id: 'remaining-1' }],
			});

			const result = reopenClosedTab(session);
			expect(result).not.toBeNull();
			expect(result!.session.unifiedTabOrder).toHaveLength(2);
			expect(result!.session.unifiedTabOrder[1]).toEqual({
				type: 'ai',
				id: 'mock-generated-id',
			});
		});

		it('adds duplicate tab to unifiedTabOrder when switching', () => {
			const existingTab = createMockTab({ id: 'existing-1', agentSessionId: 'session-abc' });
			const closedTab = createMockTab({ id: 'closed-1', agentSessionId: 'session-abc' });
			const session = createMockSession({
				aiTabs: [existingTab],
				activeTabId: 'existing-1',
				closedTabHistory: [{ tab: closedTab, index: 0 }],
				unifiedTabOrder: [], // Deliberately empty to test repair
			});

			const result = reopenClosedTab(session);
			expect(result).not.toBeNull();
			expect(result!.wasDuplicate).toBe(true);
			expect(result!.session.unifiedTabOrder).toHaveLength(1);
			expect(result!.session.unifiedTabOrder[0]).toEqual({
				type: 'ai',
				id: 'existing-1',
			});
		});
	});

	describe('navigateToClosestTerminalTab', () => {
		const termTabs = (...ids: string[]) =>
			ids.map((id) => createMockTerminalTab({ id, name: null }));

		it.each([
			{
				label: 'returns null when no terminal tabs exist',
				overrides: {
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					unifiedTabOrder: [{ type: 'ai' as const, id: 'ai-1' }],
				},
			},
			{ label: 'returns null for empty session', overrides: { unifiedTabOrder: [] } },
		])('$label', ({ overrides }) => {
			expect(navigateToClosestTerminalTab(createMockSession(overrides))).toBeNull();
		});

		it.each([
			{
				label: 'navigates to the only terminal tab',
				overrides: {
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					terminalTabs: termTabs('term-1'),
					unifiedTabOrder: [
						{ type: 'ai' as const, id: 'ai-1' },
						{ type: 'terminal' as const, id: 'term-1' },
					],
				},
				expectedId: 'term-1',
				expectInputMode: 'terminal' as const,
			},
			{
				label: 'navigates to the closest terminal tab when multiple exist',
				overrides: {
					aiTabs: makeAiTabs('ai-1', 'ai-2', 'ai-3'),
					activeTabId: 'ai-2',
					terminalTabs: termTabs('term-1', 'term-2'),
					unifiedTabOrder: [
						{ type: 'terminal' as const, id: 'term-1' },
						{ type: 'ai' as const, id: 'ai-1' },
						{ type: 'ai' as const, id: 'ai-2' },
						{ type: 'ai' as const, id: 'ai-3' },
						{ type: 'terminal' as const, id: 'term-2' },
					],
				},
				expectedId: 'term-1',
			},
			{
				label: 'cycles to next terminal tab when already on one',
				overrides: {
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					inputMode: 'terminal' as const,
					activeTerminalTabId: 'term-1',
					terminalTabs: termTabs('term-1', 'term-2'),
					unifiedTabOrder: [
						{ type: 'ai' as const, id: 'ai-1' },
						{ type: 'terminal' as const, id: 'term-1' },
						{ type: 'terminal' as const, id: 'term-2' },
					],
				},
				expectedId: 'term-2',
			},
			{
				label: 'stays on current terminal tab when only one exists',
				overrides: {
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					inputMode: 'terminal' as const,
					activeTerminalTabId: 'term-1',
					terminalTabs: termTabs('term-1'),
					unifiedTabOrder: [
						{ type: 'ai' as const, id: 'ai-1' },
						{ type: 'terminal' as const, id: 'term-1' },
					],
				},
				expectedId: 'term-1',
			},
			{
				label: 'wraps around to first terminal tab from the last one',
				overrides: {
					aiTabs: makeAiTabs('ai-1'),
					activeTabId: 'ai-1',
					inputMode: 'terminal' as const,
					activeTerminalTabId: 'term-2',
					terminalTabs: termTabs('term-1', 'term-2'),
					unifiedTabOrder: [
						{ type: 'ai' as const, id: 'ai-1' },
						{ type: 'terminal' as const, id: 'term-1' },
						{ type: 'terminal' as const, id: 'term-2' },
					],
				},
				expectedId: 'term-1',
			},
		])('$label', ({ overrides, expectedId, expectInputMode }) => {
			const result = navigateToClosestTerminalTab(createMockSession(overrides));
			expect(result).not.toBeNull();
			expect(result!.type).toBe('terminal');
			expect(result!.id).toBe(expectedId);
			if (expectInputMode) expect(result!.session.inputMode).toBe(expectInputMode);
		});
	});

	const unreadSession = (
		id: string,
		tabs: Array<Partial<AITab>>,
		activeTabId = tabs[0]?.id ?? ''
	): Session =>
		createMockSession({
			id,
			aiTabs: tabs.map((t) => createMockTab({ hasUnread: false, ...t })),
			activeTabId,
		});

	describe('findNextUnreadSession', () => {
		it.each([
			{
				label: 'returns jumped=true when another session has unread tabs',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a' }]),
					unreadSession('b', [{ id: 'tab-b', hasUnread: true }]),
				],
				currentId: 'a',
				expected: { jumped: true, targetSessionId: 'b' },
			},
			{
				label: 'never jumps to a hidden consult tab, in this session or another',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a' }, { id: 'consult-a', hasUnread: true, hidden: true }]),
					unreadSession('b', [{ id: 'consult-b', hasUnread: true, hidden: true }]),
				],
				currentId: 'a',
				expected: { jumped: false, targetTabId: undefined },
			},
			{
				label: 'returns the first unread tab that differs from activeTabId',
				sessions: () => [
					unreadSession('a', []),
					unreadSession('b', [{ id: 'tab-b1' }, { id: 'tab-b2', hasUnread: true }]),
				],
				currentId: 'a',
				expected: { jumped: true, targetSessionId: 'b', targetTabId: 'tab-b2' },
			},
			{
				label: 'does not set targetTabId when the first unread tab is already active',
				sessions: () => [
					unreadSession('a', []),
					unreadSession('b', [{ id: 'tab-b1', hasUnread: true }]),
				],
				currentId: 'a',
				expected: { jumped: true, targetTabId: undefined },
			},
			{
				label: 'wraps around to find unread sessions before current',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a', hasUnread: true }]),
					unreadSession('b', [{ id: 'tab-b' }]),
					unreadSession('c', [{ id: 'tab-c' }]),
				],
				currentId: 'c',
				expected: { jumped: true, targetSessionId: 'a' },
			},
			{
				label:
					'returns jumped=false when no other session has unread tabs and the only unread is the active tab',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a', hasUnread: true }]),
					unreadSession('b', [{ id: 'tab-b' }]),
				],
				currentId: 'a',
				expected: { jumped: false, clearedCurrent: false },
			},
			{
				label:
					'jumps to a non-active unread tab within the current session before searching others',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a1' }, { id: 'tab-a2', hasUnread: true }]),
					unreadSession('b', [{ id: 'tab-b', hasUnread: true }]),
				],
				currentId: 'a',
				expected: {
					jumped: true,
					targetSessionId: 'a',
					targetTabId: 'tab-a2',
					clearedCurrent: false,
				},
			},
			{
				label: 'reports clearedCurrent=true when moving to another session and current has unread',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a', hasUnread: true }]),
					unreadSession('b', [{ id: 'tab-b', hasUnread: true }]),
				],
				currentId: 'a',
				expected: { jumped: true, targetSessionId: 'b', clearedCurrent: true },
			},
			{
				label: 'reports clearedCurrent=false when current session has no unread tabs',
				sessions: () => [unreadSession('a', [{ id: 'tab-a' }])],
				currentId: 'a',
				expected: { jumped: false, clearedCurrent: false },
			},
			{
				label: 'jumps to session with draft tab (unsent input)',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a' }]),
					unreadSession('b', [{ id: 'tab-b', inputValue: 'draft text' }]),
				],
				currentId: 'a',
				expected: { jumped: true, targetSessionId: 'b' },
			},
			{
				label: 'jumps to session with staged images (draft)',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a' }]),
					unreadSession('b', [
						{
							id: 'tab-b',
							stagedImages: [{ name: 'img.png', data: 'base64data', mediaType: 'image/png' }],
						},
					]),
				],
				currentId: 'a',
				expected: { jumped: true, targetSessionId: 'b' },
			},
			{
				label: 'does not report clearedCurrent when the only draft tab is the active one',
				sessions: () => [unreadSession('a', [{ id: 'tab-a', inputValue: 'wip' }])],
				currentId: 'a',
				expected: { jumped: false, clearedCurrent: false },
			},
			{
				label: 'jumps within the current session to a non-active draft tab',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a1' }, { id: 'tab-a2', inputValue: 'unsent text' }]),
				],
				currentId: 'a',
				expected: { jumped: true, targetSessionId: 'a', targetTabId: 'tab-a2' },
			},
			{
				label: 'prefers the next session in order over earlier ones',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a', hasUnread: true }]),
					unreadSession('b', [{ id: 'tab-b' }]),
					unreadSession('c', [{ id: 'tab-c', hasUnread: true }]),
				],
				currentId: 'b',
				expected: { jumped: true, targetSessionId: 'c' },
			},
			{
				label: 'treats a tab with an active wizard as actionable and jumps to it',
				sessions: () => [
					unreadSession('a', [{ id: 'tab-a' }]),
					unreadSession('b', [{ id: 'tab-b' }]),
				],
				currentId: 'a',
				wizardTabId: 'tab-b',
				expected: { jumped: true, targetSessionId: 'b' },
			},
			{
				label: 'jumps within the current session to a non-active wizard tab',
				sessions: () => [unreadSession('a', [{ id: 'tab-a1' }, { id: 'tab-a2' }])],
				currentId: 'a',
				wizardTabId: 'tab-a2',
				expected: { jumped: true, targetSessionId: 'a', targetTabId: 'tab-a2' },
			},
			{
				label: 'does not jump when the only wizard tab is the active one',
				sessions: () => [unreadSession('a', [{ id: 'tab-a' }])],
				currentId: 'a',
				wizardTabId: 'tab-a',
				expected: { jumped: false, clearedCurrent: false },
			},
		])('$label', ({ sessions, currentId, wizardTabId, expected }) => {
			const isWizardActive = wizardTabId ? (tabId: string) => tabId === wizardTabId : undefined;
			const result = findNextUnreadSession(sessions(), currentId, isWizardActive);
			expect(result.jumped).toBe(expected.jumped);
			if ('targetSessionId' in expected)
				expect(result.targetSessionId).toBe(expected.targetSessionId);
			if ('targetTabId' in expected) expect(result.targetTabId).toBe(expected.targetTabId);
			if ('clearedCurrent' in expected) expect(result.clearedCurrent).toBe(expected.clearedCurrent);
		});
	});

	describe('findPreviousUnreadSession', () => {
		it('walks sessions backwards, wrapping around', () => {
			const sessions = [
				unreadSession('a', [{ id: 'tab-a', hasUnread: true }]),
				unreadSession('b', [{ id: 'tab-b' }]),
				unreadSession('c', [{ id: 'tab-c', hasUnread: true }]),
			];
			expect(findNextUnreadSession(sessions, 'b').targetSessionId).toBe('c');
			expect(findPreviousUnreadSession(sessions, 'b').targetSessionId).toBe('a');
		});

		it('wraps backwards past index 0 without a negative index', () => {
			const sessions = [
				unreadSession('a', [{ id: 'tab-a' }]),
				unreadSession('b', [{ id: 'tab-b', hasUnread: true }]),
			];
			const result = findPreviousUnreadSession(sessions, 'a');
			expect(result.jumped).toBe(true);
			expect(result.targetSessionId).toBe('b');
		});

		it('picks the LAST actionable tab in the current session, mirroring next', () => {
			const sessions = [
				unreadSession(
					'a',
					[{ id: 'tab-a1', hasUnread: true }, { id: 'tab-a2' }, { id: 'tab-a3', hasUnread: true }],
					'tab-a2'
				),
			];
			expect(findNextUnreadSession(sessions, 'a').targetTabId).toBe('tab-a1');
			expect(findPreviousUnreadSession(sessions, 'a').targetTabId).toBe('tab-a3');
		});

		it('picks the last actionable tab of the target session', () => {
			const sessions = [
				unreadSession('a', []),
				unreadSession('b', [
					{ id: 'tab-b1', hasUnread: true },
					{ id: 'tab-b2', hasUnread: true },
				]),
			];
			const result = findPreviousUnreadSession(sessions, 'a');
			expect(result.targetSessionId).toBe('b');
			expect(result.targetTabId).toBe('tab-b2');
		});

		it('reports jumped=false when nothing is actionable', () => {
			const result = findPreviousUnreadSession([unreadSession('a', [{ id: 'tab-a' }])], 'a');
			expect(result.jumped).toBe(false);
			expect(result.clearedCurrent).toBe(false);
		});

		it('honors drafts and active wizards the same way the forward walk does', () => {
			const sessions = [
				unreadSession('a', [{ id: 'tab-a' }]),
				unreadSession('b', [{ id: 'tab-b', inputValue: 'draft' }]),
			];
			expect(findPreviousUnreadSession(sessions, 'a').targetSessionId).toBe('b');

			const result = findPreviousUnreadSession(
				[unreadSession('a', [{ id: 'tab-a1' }, { id: 'tab-a2' }])],
				'a',
				(tabId: string) => tabId === 'tab-a2'
			);
			expect(result.jumped).toBe(true);
			expect(result.targetTabId).toBe('tab-a2');
		});
	});

	describe('browser tabs', () => {
		it('navigates to a browser tab from unified order', () => {
			const aiTab = createMockTab({ id: 'ai-1' });
			const browserTab = createMockBrowserTab({ id: 'browser-1' });
			const session = createMockSession({
				aiTabs: [aiTab],
				activeTabId: aiTab.id,
				browserTabs: [browserTab as any],
				unifiedTabOrder: [
					{ type: 'ai', id: aiTab.id },
					{ type: 'browser', id: 'browser-1' },
				],
			});

			const result = navigateToUnifiedTabByIndex(session, 1);
			expect(result?.type).toBe('browser');
			expect(result?.session.activeBrowserTabId).toBe('browser-1');
			expect(result?.session.inputMode).toBe('ai');
		});

		it('closes an active browser tab and falls back to the previous AI tab', () => {
			const aiTab = createMockTab({ id: 'ai-1' });
			const browserTab = createMockBrowserTab({ id: 'browser-1' });
			const session = createMockSession({
				aiTabs: [aiTab],
				activeTabId: aiTab.id,
				browserTabs: [browserTab as any],
				activeBrowserTabId: 'browser-1',
				unifiedTabOrder: [
					{ type: 'ai', id: aiTab.id },
					{ type: 'browser', id: 'browser-1' },
				],
			});

			const result = closeBrowserTab(session, 'browser-1');
			expect(result?.session.browserTabs).toHaveLength(0);
			expect(result?.session.activeBrowserTabId).toBeNull();
			expect(result?.session.activeTabId).toBe('ai-1');
		});

		it('lands on a fresh AI chat when the last browser tab closes', () => {
			const browserTab = createMockBrowserTab({ id: 'browser-1' });
			const session = createMockSession({
				aiTabs: [],
				activeTabId: '',
				browserTabs: [browserTab as any],
				activeBrowserTabId: 'browser-1',
				unifiedTabOrder: [{ type: 'browser', id: 'browser-1' }],
			});

			const next = closeBrowserTab(session, 'browser-1')!.session;
			expect(next.browserTabs).toHaveLength(0);
			expect(next.aiTabs).toHaveLength(1);
			expect(next.activeTabId).toBe(next.aiTabs[0].id);
			expect(next.activeBrowserTabId).toBeNull();
			expect(next.inputMode).toBe('ai');
		});

		it('clears an active browser tab when selecting an AI tab', () => {
			const aiTab = createMockTab({ id: 'ai-1' });
			const browserTab = createMockBrowserTab({ id: 'browser-1' });
			const session = createMockSession({
				aiTabs: [aiTab],
				activeTabId: aiTab.id,
				browserTabs: [browserTab as any],
				activeBrowserTabId: 'browser-1',
			});

			const result = setActiveTab(session, 'ai-1');
			expect(result?.session.activeBrowserTabId).toBeNull();
			expect(result?.session.activeFileTabId).toBeNull();
		});
	});

	describe('resolveQueuedItemTarget', () => {
		const msgItem = (tabId: string): QueuedItem => ({
			id: 'q1',
			tabId,
			type: 'message',
			text: 'hi',
			timestamp: 1700000000000,
		});

		it('resolves to a live aiTab when the queued tab is still open', () => {
			const open = createMockTab({ id: 'tab-open' });
			const session = createMockSession({ aiTabs: [open], activeTabId: 'tab-open' });
			expect(resolveQueuedItemTarget(session, msgItem('tab-open'))).toEqual({
				tabId: 'tab-open',
				location: 'aiTab',
			});
		});

		it('resolves to an orphan when the queued tab was closed (fire-and-forget)', () => {
			const active = createMockTab({ id: 'tab-active' });
			const orphan = createMockTab({ id: 'tab-closed' });
			const session = createMockSession({
				aiTabs: [active],
				activeTabId: 'tab-active',
				orphanedThinkingTabs: [orphan],
			});
			// Must NOT fall back to the active tab - that is the bug this guards.
			expect(resolveQueuedItemTarget(session, msgItem('tab-closed'))).toEqual({
				tabId: 'tab-closed',
				location: 'orphan',
			});
		});

		it('falls back to the active tab when the tabId is gone entirely', () => {
			const active = createMockTab({ id: 'tab-active' });
			const session = createMockSession({ aiTabs: [active], activeTabId: 'tab-active' });
			expect(resolveQueuedItemTarget(session, msgItem('tab-vanished'))).toEqual({
				tabId: 'tab-active',
				location: 'active',
			});
		});

		it('prefers a live aiTab over an orphan with the same id', () => {
			const open = createMockTab({ id: 'dup' });
			const orphan = createMockTab({ id: 'dup' });
			const session = createMockSession({
				aiTabs: [open],
				activeTabId: 'dup',
				orphanedThinkingTabs: [orphan],
			});
			expect(resolveQueuedItemTarget(session, msgItem('dup'))?.location).toBe('aiTab');
		});

		it('returns null when the session has no aiTabs to fall back to', () => {
			const session = createMockSession({ aiTabs: [], activeTabId: '' });
			expect(resolveQueuedItemTarget(session, msgItem('whatever'))).toBeNull();
		});
	});

	describe('markOrphanRunningQueuedItem', () => {
		it('starts the turn on the named tab only, and ends the error it was left with', () => {
			const agentError = {
				type: 'unknown' as const,
				message: 'failed',
				recoverable: true,
				agentId: 'claude-code',
				timestamp: 1,
			};
			const orphans = [
				createMockTab({ id: 't1', state: 'idle', logs: [], agentError }),
				createMockTab({ id: 't2', state: 'idle', logs: [], agentError }),
			];
			const item: QueuedItem = { id: 'q1', tabId: 't1', type: 'message', text: 'go', timestamp: 1 };
			const [started, other] = markOrphanRunningQueuedItem(
				orphans,
				't1',
				item,
				createMockSession({ orphanedThinkingTabs: orphans })
			);
			expect(started).toMatchObject({ state: 'busy', agentError: undefined });
			expect(started.logs.map((log) => log.text)).toEqual(['go']);
			expect(other).toBe(orphans[1]);
		});
	});

	describe('markTabRunningQueuedItem', () => {
		// Parity R26: on a desktop host, a Federation client's message takes the id it named
		// (`TurnInput.entryId`), read as a headless host reads it.
		describe('the entry id a Federation client named (R26)', () => {
			const queued = (text: string, entryId = 'kept-1'): QueuedItem => ({
				id: 'q-kept',
				tabId: 't1',
				type: 'message',
				text,
				timestamp: 1,
				entryId,
			});

			it('writes the user entry under that id', () => {
				const tab = createMockTab({ id: 't1', state: 'idle', logs: [] });
				const result = markTabRunningQueuedItem(
					tab,
					queued('continue'),
					createMockSession({ aiTabs: [tab] })
				);
				expect(result.state).toBe('busy');
				expect(result.logs).toHaveLength(1);
				expect(result.logs[0]).toMatchObject({ id: 'kept-1', source: 'user', text: 'continue' });
			});

			it('writes no second entry when the tab already holds this message under that id', () => {
				const held = { id: 'kept-1', timestamp: 1, source: 'user' as const, text: 'continue' };
				const tab = createMockTab({ id: 't1', state: 'idle', logs: [held] });
				const result = markTabRunningQueuedItem(
					tab,
					queued('continue'),
					createMockSession({ aiTabs: [tab] })
				);
				expect(result.state).toBe('busy');
				expect(result.logs).toEqual([held]);
			});

			// The integrator's Move Back check on #2161: a message kept for a host while it was down,
			// then the agent moved back, runs here and is drawn once, in its bubble's place.
			it('takes over the bubble a message kept for a host drew, after a Move Back', () => {
				const bubble = {
					id: 'bubble-1',
					timestamp: 1,
					source: 'user' as const,
					text: 'continue',
					keptForHost: true,
					keptSentAt: 5,
				};
				const tab = createMockTab({ id: 't1', state: 'idle', logs: [bubble] });
				const item: QueuedItem = {
					id: 'q-kept',
					tabId: 't1',
					type: 'message',
					text: 'continue, briefly',
					timestamp: 1,
					keptEntryId: 'bubble-1',
				};
				const result = markTabRunningQueuedItem(tab, item, createMockSession({ aiTabs: [tab] }));
				expect(result.logs).toHaveLength(1);
				expect(result.logs[0]).toMatchObject({
					id: 'bubble-1',
					source: 'user',
					text: 'continue, briefly',
					queuedItemId: 'q-kept',
				});
				expect(result.logs[0].keptForHost).toBeUndefined();
				expect(result.logs[0].keptSentAt).toBeUndefined();
			});

			it('gives the message its own id when that id names another entry', () => {
				const other = { id: 'kept-1', timestamp: 1, source: 'ai' as const, text: 'an answer' };
				const tab = createMockTab({ id: 't1', state: 'idle', logs: [other] });
				const result = markTabRunningQueuedItem(
					tab,
					queued('continue'),
					createMockSession({ aiTabs: [tab] })
				);
				expect(result.logs).toHaveLength(2);
				expect(result.logs[1]).toMatchObject({ source: 'user', text: 'continue' });
				expect(result.logs[1].id).not.toBe('kept-1');
			});
		});

		it.each([undefined, ''])(
			'records a boundary for an image-only message with text=%s',
			(text) => {
				const tab = createMockTab({ id: 't1', state: 'idle', logs: [] });
				const item: QueuedItem = {
					id: 'image-job',
					tabId: tab.id,
					type: 'message',
					text,
					images: ['data:image/png;base64,AA=='],
					timestamp: 1,
				};
				const result = markTabRunningQueuedItem(tab, item, createMockSession({ aiTabs: [tab] }));
				expect(result.logs).toHaveLength(1);
				expect(result.logs[0]).toMatchObject({
					source: 'user',
					text: '',
					images: item.images,
					queuedItemId: item.id,
				});
				expect(tab.logs).toHaveLength(0);
			}
		);
		it('marks the tab busy and appends the user log for a message item', () => {
			const tab = createMockTab({ id: 't1', state: 'idle', logs: [] });
			const item: QueuedItem = {
				id: 'q1',
				tabId: 't1',
				type: 'message',
				text: 'run this',
				timestamp: 1700000000000,
			};
			const result = markTabRunningQueuedItem(tab, item, createMockSession({ aiTabs: [tab] }));
			expect(result.state).toBe('busy');
			expect(result.thinkingStartTime).toBeDefined();
			expect(result.logs).toHaveLength(1);
			expect(result.logs[0]).toMatchObject({ source: 'user', text: 'run this' });
			// Does not mutate the input tab.
			expect(tab.logs).toHaveLength(0);
		});

		it('carries forceParallel and readOnly flags onto the log entry', () => {
			const tab = createMockTab({ id: 't1', logs: [] });
			const item: QueuedItem = {
				id: 'q1',
				tabId: 't1',
				type: 'message',
				text: 'parallel read',
				timestamp: 1700000000000,
				forceParallel: true,
				readOnlyMode: true,
			};
			const result = markTabRunningQueuedItem(tab, item, createMockSession({ aiTabs: [tab] }));
			expect(result.logs[0]).toMatchObject({ forceParallel: true, readOnly: true });
		});

		it("stamps a sender's own save to History choice on the log entry, and only then", () => {
			const tab = createMockTab({ id: 't1', logs: [] });
			const item: QueuedItem = {
				id: 'q1',
				tabId: 't1',
				type: 'message',
				text: 'from a conductor',
				timestamp: 1700000000000,
				turnSaveToHistory: false,
			};
			const session = createMockSession({ aiTabs: [tab] });
			expect(markTabRunningQueuedItem(tab, item, session).logs[0].saveToHistory).toBe(false);
			const plain = { ...item, turnSaveToHistory: undefined };
			expect(markTabRunningQueuedItem(tab, plain, session).logs[0]).not.toHaveProperty(
				'saveToHistory'
			);
		});

		it('marks the tab busy without a log for a command item', () => {
			const tab = createMockTab({ id: 't1', logs: [] });
			const item: QueuedItem = {
				id: 'q1',
				tabId: 't1',
				type: 'command',
				command: '/commit',
				timestamp: 1700000000000,
			};
			const result = markTabRunningQueuedItem(tab, item, createMockSession({ aiTabs: [tab] }));
			expect(result.state).toBe('busy');
			expect(result.logs).toHaveLength(0);
		});

		// A dequeued turn is a send, so it must freeze the same model/effort stamp the
		// direct composer path freezes. Every message typed while the agent was busy
		// comes through here, and an unstamped turn renders no attribution pills.
		it('codifies the turn provider, model, and effort at dispatch', () => {
			const tab = createMockTab({ id: 't1', logs: [] });
			const session = createMockSession({
				aiTabs: [tab],
				toolType: 'claude-code',
				customModel: 'opus[1m]',
				customEffort: 'high',
			});
			const item: QueuedItem = {
				id: 'q1',
				tabId: 't1',
				type: 'message',
				text: 'queued while busy',
				timestamp: 1700000000000,
			};
			const result = markTabRunningQueuedItem(tab, item, session);
			expect(result.turnProvider).toBe('claude-code');
			expect(result.turnModel).toBe('opus[1m]');
			expect(result.turnEffort).toBe('high');
		});

		it('prefers the tab override over the agent default when codifying', () => {
			const tab = createMockTab({ id: 't1', logs: [], customModel: 'fable' });
			const session = createMockSession({
				aiTabs: [tab],
				customModel: 'opus[1m]',
				customEffort: 'high',
			});
			const result = markTabRunningQueuedItem(
				tab,
				{ id: 'q1', tabId: 't1', type: 'command', command: '/commit', timestamp: 1700000000000 },
				session
			);
			expect(result.turnModel).toBe('fable');
			expect(result.turnEffort).toBe('high');
		});

		// The queue can sit through any number of model changes. The item carries
		// what the user had selected when they hit Enter, and THAT is what the turn
		// runs under and what the response pills name.
		it('stamps the settings the item was queued with, not the live ones', () => {
			const tab = createMockTab({ id: 't1', logs: [], customModel: 'opus[1m]' });
			const session = createMockSession({
				aiTabs: [tab],
				toolType: 'claude-code',
				customEffort: 'xhigh',
			});
			const item: QueuedItem = {
				id: 'q1',
				tabId: 't1',
				type: 'message',
				text: 'queued on the cheap model',
				timestamp: 1700000000000,
				turnSettings: { model: 'haiku', effort: 'low' },
			};
			const result = markTabRunningQueuedItem(tab, item, session);
			expect(result.turnProvider).toBe('claude-code');
			expect(result.turnModel).toBe('haiku');
			expect(result.turnEffort).toBe('low');
		});

		// An empty capture is not a missing capture: the user queued on the agent
		// default, so a model they picked afterwards must not be attributed to it.
		it('keeps an item queued on the agent default unstamped', () => {
			const tab = createMockTab({ id: 't1', logs: [], customModel: 'opus[1m]' });
			const session = createMockSession({ aiTabs: [tab], customEffort: 'xhigh' });
			const result = markTabRunningQueuedItem(
				tab,
				{
					id: 'q1',
					tabId: 't1',
					type: 'message',
					text: 'queued on the default',
					timestamp: 1700000000000,
					turnSettings: {},
				},
				session
			);
			expect(result.turnModel).toBeUndefined();
			expect(result.turnEffort).toBeUndefined();
		});
	});

	describe('group unread rollup (groupHasUnreadTabs / computeUnreadGroupIds)', () => {
		function groupWith(aiLeafIds: string[]) {
			return {
				id: 'g1',
				name: 'G',
				createdAt: 0,
				focusedPaneId: 'l0',
				layout: {
					kind: 'split' as const,
					id: 's1',
					direction: 'row' as const,
					sizes: aiLeafIds.map(() => 1 / aiLeafIds.length),
					children: aiLeafIds.map((id, i) => ({
						kind: 'leaf' as const,
						id: `l${i}`,
						tab: { type: 'ai' as const, id },
					})),
				},
			};
		}

		beforeEach(() => {
			useSettingsStore.setState({ showStarredInUnreadFilter: false });
		});

		it('is true when any AI member has unread', () => {
			const group = groupWith(['a', 'b']);
			const session = createMockSession({
				aiTabs: [
					createMockTab({ id: 'a', hasUnread: false, state: 'idle' }),
					createMockTab({ id: 'b', hasUnread: true, state: 'idle' }),
				],
				tabGroups: [group] as never,
				// Neither member is the active tab, so only unread drives the result.
				activeTabId: 'other',
				inputMode: 'ai',
			});
			expect(groupHasUnreadTabs(session, group as never)).toBe(true);
		});

		it('is true when any AI member is busy (thinking)', () => {
			const group = groupWith(['a', 'b']);
			const session = createMockSession({
				aiTabs: [
					createMockTab({ id: 'a', hasUnread: false, state: 'idle' }),
					createMockTab({ id: 'b', hasUnread: false, state: 'busy' }),
				],
				tabGroups: [group] as never,
				activeTabId: 'other',
				inputMode: 'ai',
			});
			expect(groupHasUnreadTabs(session, group as never)).toBe(true);
		});

		it('is false when no AI member qualifies', () => {
			const group = groupWith(['a', 'b']);
			const session = createMockSession({
				aiTabs: [
					createMockTab({ id: 'a', hasUnread: false, state: 'idle' }),
					createMockTab({ id: 'b', hasUnread: false, state: 'idle' }),
				],
				tabGroups: [group] as never,
				activeTabId: 'other',
				inputMode: 'ai',
			});
			expect(groupHasUnreadTabs(session, group as never)).toBe(false);
		});

		it('is true when an idle, read AI member has a queued execution item', () => {
			const group = groupWith(['a', 'b']);
			const session = createMockSession({
				aiTabs: [
					createMockTab({ id: 'a', hasUnread: false, state: 'idle' }),
					createMockTab({ id: 'b', hasUnread: false, state: 'idle' }),
				],
				tabGroups: [group] as never,
				activeTabId: 'other',
				inputMode: 'ai',
				executionQueue: [{ id: 'q-1', timestamp: 1, tabId: 'b', type: 'message', text: 'queued' }],
			});
			expect(groupHasUnreadTabs(session, group as never)).toBe(true);
		});

		it('computeUnreadGroupIds returns only groups with an unread member', () => {
			const g1 = { ...groupWith(['a']), id: 'g1' };
			const g2 = {
				...groupWith(['b']),
				id: 'g2',
				layout: {
					kind: 'split' as const,
					id: 's2',
					direction: 'row' as const,
					sizes: [1],
					children: [{ kind: 'leaf' as const, id: 'l0', tab: { type: 'ai' as const, id: 'b' } }],
				},
			};
			const session = createMockSession({
				aiTabs: [
					createMockTab({ id: 'a', hasUnread: true, state: 'idle' }),
					createMockTab({ id: 'b', hasUnread: false, state: 'idle' }),
				],
				tabGroups: [g1, g2] as never,
				activeTabId: 'other',
				inputMode: 'ai',
			});
			const ids = computeUnreadGroupIds(session);
			expect(ids.has('g1')).toBe(true);
			expect(ids.has('g2')).toBe(false);
		});
	});

	describe('moveActiveUnifiedTabToEdge', () => {
		// Mixed-kind order: ai(a1) → terminal(t1) → file(f1) → browser(b1).
		// The active tab is chosen via the terminal/file/browser/ai active-id fields.
		function mixedSession(overrides: Record<string, unknown> = {}) {
			return createMockSession({
				aiTabs: [createMockTab({ id: 'a1' })],
				terminalTabs: [
					{ id: 't1', name: null, shellType: 'zsh', pid: 0, cwd: '', createdAt: 1, state: 'idle' },
				],
				filePreviewTabs: [createMockFileTab({ id: 'f1', path: '/tmp/f1' })],
				browserTabs: [createMockBrowserTab({ id: 'b1' })],
				unifiedTabOrder: [
					{ type: 'ai', id: 'a1' },
					{ type: 'terminal', id: 't1' },
					{ type: 'file', id: 'f1' },
					{ type: 'browser', id: 'b1' },
				],
				activeTabId: 'a1',
				activeTerminalTabId: null,
				activeFileTabId: null,
				activeBrowserTabId: null,
				...overrides,
			});
		}

		it('moves the active AI tab to the last position', () => {
			const session = mixedSession(); // AI tab a1 is active
			const result = moveActiveUnifiedTabToEdge(session, 'end');
			expect(result.unifiedTabOrder.map((r) => r.id)).toEqual(['t1', 'f1', 'b1', 'a1']);
		});

		it('moves the active terminal tab to the first position', () => {
			const session = mixedSession({ activeTerminalTabId: 't1', activeTabId: '' });
			const result = moveActiveUnifiedTabToEdge(session, 'start');
			expect(result.unifiedTabOrder.map((r) => r.id)).toEqual(['t1', 'a1', 'f1', 'b1']);
		});

		it('moves the active file tab to the last position', () => {
			const session = mixedSession({ activeFileTabId: 'f1', activeTabId: '' });
			const result = moveActiveUnifiedTabToEdge(session, 'end');
			expect(result.unifiedTabOrder.map((r) => r.id)).toEqual(['a1', 't1', 'b1', 'f1']);
		});

		it('moves the active browser tab to the first position', () => {
			const session = mixedSession({ activeBrowserTabId: 'b1', activeTabId: '' });
			const result = moveActiveUnifiedTabToEdge(session, 'start');
			expect(result.unifiedTabOrder.map((r) => r.id)).toEqual(['b1', 'a1', 't1', 'f1']);
		});

		it('is a no-op (returns same reference) when already at the target edge', () => {
			const session = mixedSession(); // a1 already first
			expect(moveActiveUnifiedTabToEdge(session, 'start')).toBe(session);
		});

		it('is a no-op when there are fewer than two tabs', () => {
			const session = createMockSession({
				aiTabs: [createMockTab({ id: 'a1' })],
				unifiedTabOrder: [{ type: 'ai', id: 'a1' }],
				activeTabId: 'a1',
			});
			expect(moveActiveUnifiedTabToEdge(session, 'end')).toBe(session);
		});
	});

	describe('moveUnifiedTabToTarget', () => {
		/** ai(a1) -> terminal(t1) -> file(f1) -> browser(b1) */
		function stripSession(overrides: Record<string, unknown> = {}) {
			return createMockSession({
				aiTabs: [createMockTab({ id: 'a1' })],
				terminalTabs: [
					{ id: 't1', name: null, shellType: 'zsh', pid: 0, cwd: '', createdAt: 1, state: 'idle' },
				],
				filePreviewTabs: [createMockFileTab({ id: 'f1', path: '/tmp/f1' })],
				browserTabs: [createMockBrowserTab({ id: 'b1' })],
				unifiedTabOrder: [
					{ type: 'ai', id: 'a1' },
					{ type: 'terminal', id: 't1' },
					{ type: 'file', id: 'f1' },
					{ type: 'browser', id: 'b1' },
				],
				activeTabId: 'a1',
				...overrides,
			});
		}

		it('drops a tab just past the target when dragging forwards', () => {
			const result = moveUnifiedTabToTarget(stripSession(), 'a1', 'f1');
			expect(result.unifiedTabOrder.map((r) => r.id)).toEqual(['t1', 'f1', 'a1', 'b1']);
		});

		it('drops a tab into the target slot when dragging backwards', () => {
			const result = moveUnifiedTabToTarget(stripSession(), 'b1', 't1');
			expect(result.unifiedTabOrder.map((r) => r.id)).toEqual(['a1', 'b1', 't1', 'f1']);
		});

		it('reorders across kinds without touching the tabs themselves', () => {
			const session = stripSession();
			const result = moveUnifiedTabToTarget(session, 'f1', 'a1');
			expect(result.unifiedTabOrder.map((r) => `${r.type}:${r.id}`)).toEqual([
				'file:f1',
				'ai:a1',
				'terminal:t1',
				'browser:b1',
			]);
			expect(result.aiTabs).toBe(session.aiTabs);
		});

		it('moves the tab the user grabbed even when hidden refs sit between the chips', () => {
			// The strip omits hidden AI tabs, so chip positions and unifiedTabOrder
			// positions disagree. Addressing by id is what keeps the two in step.
			const session = createMockSession({
				aiTabs: [
					createMockTab({ id: 'a1' }),
					createMockTab({ id: 'consult', hidden: true }),
					createMockTab({ id: 'a2' }),
				],
				unifiedTabOrder: [
					{ type: 'ai', id: 'a1' },
					{ type: 'ai', id: 'consult' },
					{ type: 'ai', id: 'a2' },
				],
				activeTabId: 'a1',
			});
			const result = moveUnifiedTabToTarget(session, 'a1', 'a2');
			expect(result.unifiedTabOrder.map((r) => r.id)).toEqual(['consult', 'a2', 'a1']);
		});

		it('is a no-op when the source and target are the same tab', () => {
			const session = stripSession();
			expect(moveUnifiedTabToTarget(session, 'a1', 'a1')).toBe(session);
		});

		it('is a no-op when either id is absent from the order', () => {
			const session = stripSession();
			expect(moveUnifiedTabToTarget(session, 'a1', 'gone')).toBe(session);
			expect(moveUnifiedTabToTarget(session, 'gone', 'a1')).toBe(session);
		});
	});

	describe('toggleReadOnlyModeFields', () => {
		it.each([
			{
				label: 'toggles a non-read-only tab to readonly on both fields',
				input: { readOnlyMode: false },
				expected: { readOnlyMode: true, permissionMode: 'readonly' },
			},
			{
				label: 'toggles a read-only tab back to full access on both fields',
				input: { readOnlyMode: true },
				expected: { readOnlyMode: false, permissionMode: 'full' },
			},
			{
				label: 'treats an unset readOnlyMode as not-read-only',
				input: {},
				expected: { readOnlyMode: true, permissionMode: 'readonly' },
			},
		])('$label', ({ input, expected }) => {
			expect(toggleReadOnlyModeFields(input)).toEqual(expected);
		});

		it('keeps permissionMode coherent so resolveTabPermissionMode agrees after a toggle', () => {
			const afterOn = toggleReadOnlyModeFields({ readOnlyMode: false });
			expect(resolveTabPermissionMode(afterOn)).toBe('readonly');
			const afterOff = toggleReadOnlyModeFields(afterOn);
			expect(resolveTabPermissionMode(afterOff)).toBe('full');
		});
	});

	describe('setShowThinkingFields', () => {
		const thinkingLog: LogEntry = {
			id: 'think-1',
			timestamp: 1,
			source: 'thinking',
			text: 'reasoning',
		};
		const toolLog: LogEntry = { id: 'tool-1', timestamp: 2, source: 'tool', text: 'edit' };
		const mixedLogs = [thinkingLog, toolLog];

		it('sets the named mode without stepping through the cycle', () => {
			// The phone options sheet lists all three modes; from 'off' the cycle
			// would reach 'sticky' only on a second tap.
			expect(setShowThinkingFields({ logs: mixedLogs }, 'sticky')).toEqual({
				showThinking: 'sticky',
				logs: mixedLogs,
			});
		});

		it('drops only thinking logs when the mode is set to off', () => {
			expect(setShowThinkingFields({ logs: mixedLogs }, 'off')).toEqual({
				showThinking: 'off',
				logs: [toolLog],
			});
		});
	});

	describe('permissionModeFields', () => {
		it('keeps readOnlyMode in lockstep with the named mode', () => {
			// The pill resolves through resolveTabPermissionMode and the spawn path
			// reads readOnlyMode, so a mode written without its boolean drifts.
			expect(permissionModeFields('full')).toEqual({
				permissionMode: 'full',
				readOnlyMode: false,
			});
			expect(permissionModeFields('standard')).toEqual({
				permissionMode: 'standard',
				readOnlyMode: false,
			});
			expect(permissionModeFields('readonly')).toEqual({
				permissionMode: 'readonly',
				readOnlyMode: true,
			});
		});

		it('agrees with resolveTabPermissionMode on what it wrote', () => {
			for (const mode of ['full', 'standard', 'readonly'] as const) {
				expect(resolveTabPermissionMode(permissionModeFields(mode))).toBe(mode);
			}
		});
	});

	describe('nextPermissionMode', () => {
		it('cycles full to standard to readonly and back', () => {
			expect(nextPermissionMode('full', true)).toBe('standard');
			expect(nextPermissionMode('standard', true)).toBe('readonly');
			expect(nextPermissionMode('readonly', true)).toBe('full');
		});

		it('skips standard for an agent with no working relay', () => {
			// Landing on it would put the tab in a mode whose tool approvals never
			// arrive.
			expect(nextPermissionMode('full', false)).toBe('readonly');
			expect(nextPermissionMode('readonly', false)).toBe('full');
		});
	});

	// A recorded display name is not proof of a name: an unnamed tab records the
	// very label the strip drew for it. Restoring that as `tab.name` looks
	// identical and silently opts the tab out of ever being auto-named.
	describe('isSessionIdLabel', () => {
		it('recognizes every shape getTabDisplayName falls back to', () => {
			expect(isSessionIdLabel('8535E0E3', '8535e0e3-90ca-43c7-98ae-c42a09cf23ad')).toBe(true);
			expect(isSessionIdLabel('SES_4BCD', 'ses_4bcd1234')).toBe(true);
			expect(isSessionIdLabel('THR_ABC1', 'thread_abc12345')).toBe(true);
			expect(isSessionIdLabel('ABCDEFGH', 'abcdefghijkl')).toBe(true);
		});

		it('leaves a real name alone', () => {
			expect(isSessionIdLabel('PP Farm Meta Data', '8535e0e3-90ca-43c7-98ae-c42a09cf23ad')).toBe(
				false
			);
			// The octet of a DIFFERENT session is just a name that looks like one.
			expect(isSessionIdLabel('8535E0E3', 'deadbeef-90ca-43c7-98ae-c42a09cf23ad')).toBe(false);
		});

		it('is false when either side is missing', () => {
			expect(isSessionIdLabel(null, 'ses_4bcd1234')).toBe(false);
			expect(isSessionIdLabel('', 'ses_4bcd1234')).toBe(false);
			expect(isSessionIdLabel('SES_4BCD', undefined)).toBe(false);
		});
	});
});

/**
 * settleTabThinkingState - ending a turn that had no process to exit.
 *
 * The busy dot and the Thinking pill are normally cleared by the process-exit
 * listener. A cancelled auto-retry whose resend never spawned has no such exit,
 * so this is what stops the tab pulsing for work nobody is doing. The session
 * fields are the part worth guarding: they describe the AGENT, so they may only
 * be cleared once nothing is left running.
 */
describe('settleTabThinkingState', () => {
	it('idles the tab and clears the agent when nothing else is running', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'ai',
			thinkingStartTime: 1_000,
			aiTabs: [createMockTab({ id: 't1', state: 'busy', thinkingStartTime: 1_000 })],
		});

		const result = settleTabThinkingState(session, 't1');

		expect(result.aiTabs[0].state).toBe('idle');
		expect(result.aiTabs[0].thinkingStartTime).toBeUndefined();
		expect(result.state).toBe('idle');
		expect(result.busySource).toBeUndefined();
		expect(result.thinkingStartTime).toBeUndefined();
	});

	// Settling one tab must not report the agent as finished: another tab is
	// mid-turn, and the pill still has to count it.
	it('leaves the agent busy while another tab is still working', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'ai',
			thinkingStartTime: 1_000,
			aiTabs: [
				createMockTab({ id: 't1', state: 'busy' }),
				createMockTab({ id: 't2', state: 'busy' }),
			],
		});

		const result = settleTabThinkingState(session, 't1');

		expect(result.aiTabs[0].state).toBe('idle');
		expect(result.aiTabs[1].state).toBe('busy');
		expect(result.state).toBe('busy');
		expect(result.busySource).toBe('ai');
		expect(result.thinkingStartTime).toBe(1_000);
	});

	// A tab closed mid-turn survives only so the pill keeps counting it, so
	// settling it has to retire the orphan outright - otherwise the agent stays
	// marked busy for a tab that no longer exists.
	it('retires an orphaned thinking tab rather than leaving it counting', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'ai',
			thinkingStartTime: 1_000,
			aiTabs: [createMockTab({ id: 't1', state: 'idle' })],
			orphanedThinkingTabs: [createMockTab({ id: 'gone', state: 'busy' })],
		});

		const result = settleTabThinkingState(session, 'gone');

		expect(result.orphanedThinkingTabs).toBeUndefined();
		expect(result.state).toBe('idle');
		expect(result.busySource).toBeUndefined();
	});

	it('leaves what the retired tab wrote after the close in its closed-tab entry', () => {
		const row = (id: string) => ({ id, timestamp: 1, source: 'stdout' as const, text: id });
		const closed = createMockTab({ id: 'gone', state: 'busy', logs: [row('before')] });
		const session = addAiTabToUnifiedHistory(
			createMockSession({
				state: 'busy',
				busySource: 'ai',
				aiTabs: [createMockTab({ id: 't1', state: 'idle' })],
				orphanedThinkingTabs: [{ ...closed, logs: [row('before'), row('after')] }],
			}),
			closed,
			0
		);

		const result = settleTabThinkingState(session, 'gone');

		expect(result.orphanedThinkingTabs).toBeUndefined();
		expect(result.unifiedClosedTabHistory[0].tab).toMatchObject({
			state: 'idle',
			logs: [{ id: 'before' }, { id: 'after' }],
		});
	});

	it('keeps the agent busy for an orphan that is not the one being settled', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'ai',
			aiTabs: [createMockTab({ id: 't1', state: 'busy' })],
			orphanedThinkingTabs: [createMockTab({ id: 'gone', state: 'busy' })],
		});

		const result = settleTabThinkingState(session, 't1');

		expect(result.orphanedThinkingTabs?.map((t) => t.id)).toEqual(['gone']);
		expect(result.state).toBe('busy');
	});

	// 'error' is the blocking modal's state, not a thinking state. Settling a tab
	// must not dismiss an error the user still has to act on.
	it('does not clear an error state', () => {
		const session = createMockSession({
			state: 'error',
			busySource: 'ai',
			aiTabs: [createMockTab({ id: 't1', state: 'busy' })],
		});

		const result = settleTabThinkingState(session, 't1');

		expect(result.aiTabs[0].state).toBe('idle');
		expect(result.state).toBe('error');
	});
});

/**
 * A terminal command or a CLI playbook takes over the agent-level state while
 * it runs; ending it must hand the agent back to its AI tabs, not to idle.
 */
describe('settleAgentStateFromTabs', () => {
	it('returns the agent to its running AI turn when a command ends', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'terminal',
			aiTabs: [createMockTab({ id: 't1', state: 'busy' })],
		});

		const result = settleAgentStateFromTabs(session);

		expect(result.state).toBe('busy');
		expect(result.busySource).toBe('ai');
	});

	it('times the agent from its earliest running turn, not from the command', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'terminal',
			thinkingStartTime: 9_000,
			aiTabs: [
				createMockTab({ id: 't1', state: 'busy', thinkingStartTime: 5_000 }),
				createMockTab({ id: 't2', state: 'idle', thinkingStartTime: 1_000 }),
			],
			orphanedThinkingTabs: [
				createMockTab({ id: 'closed', state: 'busy', thinkingStartTime: 3_000 }),
			],
		});

		expect(settleAgentStateFromTabs(session).thinkingStartTime).toBe(3_000);
	});

	it('keeps the blocking error state', () => {
		const session = createMockSession({
			state: 'error',
			busySource: 'terminal',
			aiTabs: [createMockTab({ id: 't1', state: 'idle' })],
		});

		expect(settleAgentStateFromTabs(session).state).toBe('error');
	});

	// A tab closed mid-turn survives as an orphan so the pill keeps counting it.
	it('counts a tab closed while its turn was still running', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'terminal',
			aiTabs: [createMockTab({ id: 't1', state: 'idle' })],
			orphanedThinkingTabs: [createMockTab({ id: 'closed', state: 'busy' })],
		});

		const result = settleAgentStateFromTabs(session);

		expect(result.state).toBe('busy');
		expect(result.busySource).toBe('ai');
	});

	it('goes idle when no AI tab is running', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'terminal',
			thinkingStartTime: 1_000,
			aiTabs: [createMockTab({ id: 't1', state: 'idle' })],
		});

		const result = settleAgentStateFromTabs(session);

		expect(result.state).toBe('idle');
		expect(result.busySource).toBeUndefined();
		expect(result.thinkingStartTime).toBeUndefined();
	});
});

/**
 * A web-desktop browser learns tab states from the desktop's inventory, which
 * carries no agent-level state; the dot and the Thinking pill read the agent's.
 */
describe('syncAgentStateToTabs', () => {
	it('marks the agent busy when a synced tab is mid-turn', () => {
		const session = createMockSession({
			state: 'idle',
			aiTabs: [createMockTab({ id: 't1', state: 'busy', thinkingStartTime: 5_000 })],
		});

		const result = syncAgentStateToTabs(session);

		expect(result.state).toBe('busy');
		expect(result.busySource).toBe('ai');
		expect(result.thinkingStartTime).toBe(5_000);
	});

	it('idles an AI-busy agent once no tab is running', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'ai',
			aiTabs: [createMockTab({ id: 't1', state: 'idle' })],
		});

		expect(syncAgentStateToTabs(session).state).toBe('idle');
	});

	it('returns the same session when nothing changes', () => {
		const busy = createMockSession({
			state: 'busy',
			busySource: 'ai',
			aiTabs: [createMockTab({ id: 't1', state: 'busy' })],
		});
		const idle = createMockSession({ state: 'idle', aiTabs: [createMockTab({ id: 't1' })] });

		expect(syncAgentStateToTabs(busy)).toBe(busy);
		expect(syncAgentStateToTabs(idle)).toBe(idle);
	});

	it('leaves the states the tabs do not decide alone', () => {
		const idleTabs = [createMockTab({ id: 't1', state: 'idle' })];
		const error = createMockSession({ state: 'error', aiTabs: idleTabs });
		const shell = createMockSession({ state: 'busy', busySource: 'terminal', aiTabs: idleTabs });
		const playbook = createMockSession({
			state: 'busy',
			aiTabs: idleTabs,
			cliActivity: { playbookId: 'p', playbookName: 'P', startedAt: 1 },
		});

		expect(syncAgentStateToTabs(error)).toBe(error);
		expect(syncAgentStateToTabs(shell)).toBe(shell);
		expect(syncAgentStateToTabs(playbook)).toBe(playbook);
	});

	it('keeps an agent that waits for an answer waiting while its tab is busy', () => {
		const asking = createMockSession({
			state: 'waiting_input',
			aiTabs: [createMockTab({ id: 't1', state: 'busy' })],
		});

		expect(syncAgentStateToTabs(asking)).toBe(asking);
	});
});

/**
 * Output on a tab's own process key proves its turn is running, even when this
 * client never saw it start (a turn another client dispatched, an auto-retry).
 */
describe('markTabBusyFromOutput', () => {
	it('marks an idle tab and its agent busy', () => {
		const session = createMockSession({
			state: 'idle',
			aiTabs: [createMockTab({ id: 't1', state: 'idle' }), createMockTab({ id: 't2' })],
		});

		const result = markTabBusyFromOutput(session, 't1');

		expect(result.aiTabs[0].state).toBe('busy');
		expect(result.aiTabs[0].thinkingStartTime).toBeDefined();
		expect(result.aiTabs[1].state).toBe('idle');
		expect(result.state).toBe('busy');
		expect(result.busySource).toBe('ai');
	});

	it('returns the same session for a busy or unknown tab', () => {
		const session = createMockSession({
			state: 'busy',
			busySource: 'ai',
			aiTabs: [createMockTab({ id: 't1', state: 'busy' })],
		});

		expect(markTabBusyFromOutput(session, 't1')).toBe(session);
		expect(markTabBusyFromOutput(session, 'gone')).toBe(session);
	});

	it('marks the tab but leaves an error or a running command in charge of the agent', () => {
		const tabs = [createMockTab({ id: 't1', state: 'idle' })];
		const error = markTabBusyFromOutput(createMockSession({ state: 'error', aiTabs: tabs }), 't1');
		const shell = markTabBusyFromOutput(
			createMockSession({ state: 'busy', busySource: 'terminal', aiTabs: tabs }),
			't1'
		);

		expect(error.aiTabs[0].state).toBe('busy');
		expect(error.state).toBe('error');
		expect(shell.aiTabs[0].state).toBe('busy');
		expect(shell.busySource).toBe('terminal');
	});
});

describe('Ensemble tab lifecycle', () => {
	it('creates default tabs without copying the active tab pin or Run on', () => {
		const original = createMockTab({
			tabProvider: 'codex',
			customModel: 'auto',
			runOn: { type: 'provider' },
		});
		const session = createMockSession({ aiTabs: [original], activeTabId: original.id });
		const created = createTab(session)!;
		expect(created.tab.tabProvider).toBeUndefined();
		expect(created.tab.runOn).toBeUndefined();
		expect(created.tab.customModel).toBeUndefined();
		expect(created.session.aiTabs[0]).toBe(original);
		const closed = closeTab(session, original.id)!;
		expect(closed.session.aiTabs[0].tabProvider).toBeUndefined();
	});
	it.each([false, true])(
		'keeps the whole provider record through close/undo (unified=%s)',
		(unified) => {
			const original = createMockTab({
				id: 'mixed',
				agentSessionId: 'shared-id',
				tabProvider: 'codex',
				customModel: 'auto',
				runOn: { type: 'provider' },
				pendingTranslation: 'claude-code',
				providerSessions: { 'claude-code': { agentSessionId: 'source', customModel: 'opus' } },
			});
			const other = createMockTab({ id: 'other', agentSessionId: 'shared-id' });
			const session = createMockSession({
				aiTabs: [original, other],
				activeTabId: original.id,
				unifiedTabOrder: [
					{ type: 'ai', id: original.id },
					{ type: 'ai', id: other.id },
				],
			});
			const closed = closeTab(session, original.id)!;
			const reopened = unified
				? reopenUnifiedClosedTab(closed.session)!
				: reopenClosedTab(closed.session)!;
			expect(reopened.wasDuplicate).toBe(false);
			const restored = reopened.session.aiTabs.find((t) => t.tabProvider === 'codex')!;
			expect(restored).toMatchObject({ ...original, id: expect.any(String) });
		}
	);
	it('reattaches the latest orphan slot after a mid-turn switch', () => {
		const original = createMockTab({
			id: 'running',
			state: 'busy',
			tabProvider: 'codex',
			turnProvider: 'claude-code',
			pendingTranslation: 'claude-code',
			runOn: { type: 'provider' },
		});
		const session = createMockSession({ aiTabs: [original], activeTabId: original.id });
		const closed = closeTab(session, original.id)!.session;
		const updated = {
			...closed,
			orphanedThinkingTabs: [
				{ ...original, providerSessions: { 'claude-code': { agentSessionId: 'late-source' } } },
			],
		};
		const reopened = reopenUnifiedClosedTab(updated)!;
		expect(reopened.session.aiTabs.find((t) => t.id === original.id)).toEqual(
			updated.orphanedThinkingTabs[0]
		);
	});
	it('does not mistake an orphan on another provider for the same native ID', () => {
		const original = createMockTab({
			id: 'closed-codex',
			agentSessionId: 'shared',
			tabProvider: 'codex',
		});
		const orphan = createMockTab({ id: 'orphan-claude', agentSessionId: 'shared', state: 'busy' });
		const session = createMockSession({
			aiTabs: [],
			orphanedThinkingTabs: [orphan],
			closedTabHistory: [{ tab: original, index: 0, closedAt: 0 }],
		});
		const reopened = reopenClosedTab(session)!;
		expect(reopened.tab.tabProvider).toBe('codex');
		expect(reopened.session.orphanedThinkingTabs).toEqual([orphan]);
	});
});

describe('isAwaitingComeHome (a moved agent on its way home)', () => {
	const liftedTo = { peer: 'build-box', agentId: 'host-1', at: 1 };

	afterEach(() => {
		useSettingsStore.setState({ federationHostedAgents: false });
	});

	it('holds a moved agent while hosting is off, and its queue reads as busy', () => {
		useSettingsStore.setState({ federationHostedAgents: false });
		const session = createMockSession({ liftedTo });
		expect(isAwaitingComeHome(session)).toBe(true);
		expect(isQueuedItemTargetBusy(session, { tabId: session.activeTabId })).toBe(true);
	});

	it('holds nothing while hosting is on: a moved agent sends to its host as before (R4)', () => {
		useSettingsStore.setState({ federationHostedAgents: true });
		const session = createMockSession({ liftedTo });
		expect(isAwaitingComeHome(session)).toBe(false);
		expect(isQueuedItemTargetBusy(session, { tabId: session.activeTabId })).toBe(false);
	});

	it('holds a station queue while hosting is off without treating the station as coming home', () => {
		const session = createMockSession({ liftedTo: { ...liftedTo, stationRemoteId: 'r1' } });
		const target = { tabId: session.activeTabId };
		useSettingsStore.setState({ federationHostedAgents: false });
		expect(isAwaitingComeHome(session)).toBe(false);
		expect(isQueuedItemTargetBusy(session, target)).toBe(true);

		useSettingsStore.setState({ federationHostedAgents: true });
		expect(isQueuedItemTargetBusy(session, target)).toBe(false);
	});

	it('holds nothing for an agent that is home', () => {
		expect(isAwaitingComeHome(createMockSession())).toBe(false);
	});

	it("a caller's own reading of the hosting setting decides, so a subscribed view follows it (#2195)", () => {
		useSettingsStore.setState({ federationHostedAgents: false });
		const session = createMockSession({ liftedTo });
		expect(isAwaitingComeHome(session, true)).toBe(false);
		useSettingsStore.setState({ federationHostedAgents: true });
		expect(isAwaitingComeHome(session, false)).toBe(true);
	});
});

// A queued item the migration would refuse must stay queued: taken, it was dropped (the
// dispatcher had already marked its tab running), and its tab read busy for good.
describe('isQueuedItemTargetBusy while a provider migration is in flight', () => {
	const sessionWith = (state: 'deferred' | 'staging' | 'committed') =>
		createMockSession({
			toolType: 'codex',
			aiTabs: [
				createMockTab({ id: 'source', agentSessionId: 'live' }),
				createMockTab({
					id: 'pending',
					agentSessionId: null,
					providerSessions: { 'claude-code': { agentSessionId: 'parked' } },
				}),
				createMockTab({ id: 'plain', agentSessionId: 'codex-live' }),
			],
			providerMigration: {
				operationId: 'op',
				tabId: 'source',
				destination: 'codex',
				state,
				verification: 'verified',
			},
		});

	it('holds the deferred tab and a tab that must translate, never an unrelated one', () => {
		const session = sessionWith('deferred');
		expect(isQueuedItemTargetBusy(session, { tabId: 'source' })).toBe(true);
		expect(isQueuedItemTargetBusy(session, { tabId: 'pending' })).toBe(true);
		expect(isQueuedItemTargetBusy(session, { tabId: 'plain' })).toBe(false);
	});

	it('holds every tab while the migration stages', () => {
		expect(isQueuedItemTargetBusy(sessionWith('staging'), { tabId: 'plain' })).toBe(true);
	});

	it('releases the tabs once the migration settles', () => {
		expect(isQueuedItemTargetBusy(sessionWith('committed'), { tabId: 'source' })).toBe(false);
		expect(isQueuedItemTargetBusy(sessionWith('committed'), { tabId: 'plain' })).toBe(false);
	});
});
