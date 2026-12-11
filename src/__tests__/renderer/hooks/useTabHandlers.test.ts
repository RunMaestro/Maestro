/**
 * Tests for useTabHandlers hook
 *
 * Tests derived state, AI tab operations, file tab operations, tab close
 * operations, tab property handlers, scroll/log handlers, and file tab navigation.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import {
	useTabHandlers,
	useTerminalTabHandlers,
} from '../../../renderer/hooks/tabs/useTabHandlers';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useModalStore } from '../../../renderer/stores/modalStore';
import { useSettingsStore } from '../../../renderer/stores/settingsStore';
import type { Session, AITab, FilePreviewTab } from '../../../renderer/types';
import type { BrowserTab } from '../../../shared/browserPage';
import {
	createMockAITab as createBaseMockAITab,
	createMockFileTab as createBaseMockFileTab,
} from '../../helpers/mockTab';
import { AGENT_MODES, createMockSession, createModeSession } from '../../helpers/mockSession';
import { usePeerMirrorStore } from '../../../renderer/stores/peerMirrorStore';
import {
	createMirroredPeer,
	replacePeerAgents,
} from '../../../shared/maestro-lib/client/peer-mirror';
import { setLiveDraft, clearLiveDraft, getLiveDraft } from '../../../renderer/utils/liveDraftStore';

// ============================================================================
// window.maestro is mocked globally in src/__tests__/setup.ts
// We just override specific return values needed by our tests in beforeEach.
// ============================================================================

// Mock InlineWizardContext so useTabHandlers can call useInlineWizardContext()
// outside of an InlineWizardProvider. Only `endWizard` is consumed by the hook.
vi.mock('../../../renderer/contexts/InlineWizardContext', () => ({
	useInlineWizardContext: () => ({
		endWizard: vi.fn(async () => null),
	}),
}));

// ============================================================================
// Test Helpers
// ============================================================================

function createMockAITab(overrides: Partial<AITab> = {}): AITab {
	const id = overrides.id ?? `tab-${Math.random().toString(36).slice(2, 8)}`;
	return createBaseMockAITab({
		id,
		hasUnread: false,
		isAtBottom: true,
		...overrides,
	});
}

function createMockFileTab(overrides: Partial<FilePreviewTab> = {}): FilePreviewTab {
	const id = overrides.id ?? `file-${Math.random().toString(36).slice(2, 8)}`;
	return createBaseMockFileTab({
		id,
		path: overrides.path ?? `/test/${id}.ts`,
		name: overrides.name ?? id,
		isLoading: false,
		...overrides,
	});
}

function createMockBrowserTab(overrides: Partial<BrowserTab> = {}): BrowserTab {
	const id = overrides.id ?? `browser-${Math.random().toString(36).slice(2, 8)}`;
	return {
		id,
		url: overrides.url ?? 'https://example.com/',
		title: overrides.title ?? 'Example',
		createdAt: Date.now(),
		canGoBack: false,
		canGoForward: false,
		isLoading: false,
		favicon: null,
		...overrides,
	};
}

function setupSessionWithTabs(
	tabs: AITab[],
	fileTabs: FilePreviewTab[] = [],
	activeTabId?: string,
	activeFileTabId?: string | null
): string {
	const sessionId = 'test-session';
	const unifiedTabOrder = [
		...tabs.map((t) => ({ type: 'ai' as const, id: t.id })),
		...fileTabs.map((t) => ({ type: 'file' as const, id: t.id })),
	];

	const session = createMockSession({
		id: sessionId,
		aiTabs: tabs,
		activeTabId: activeTabId ?? tabs[0]?.id ?? '',
		filePreviewTabs: fileTabs,
		activeFileTabId: activeFileTabId ?? null,
		unifiedTabOrder,
		closedTabHistory: [],
		unifiedClosedTabHistory: [],
	});

	useSessionStore.setState({
		sessions: [session],
		activeSessionId: sessionId,
	});

	return sessionId;
}

function getSession(): Session {
	const state = useSessionStore.getState();
	return state.sessions.find((s) => s.id === state.activeSessionId)!;
}

// ============================================================================
// Tests
// ============================================================================

/**
 * Helper: render the hook, then set up session state inside act() to avoid
 * React concurrent rendering issues with Zustand subscriptions.
 */
function renderWithSession(
	tabs: AITab[],
	fileTabs: FilePreviewTab[] = [],
	activeTabId?: string,
	activeFileTabId?: string | null
) {
	const hookResult = renderHook(() => useTabHandlers());
	act(() => {
		setupSessionWithTabs(tabs, fileTabs, activeTabId, activeFileTabId);
	});
	return hookResult;
}

describe('useTabHandlers', () => {
	beforeEach(() => {
		// Reset all stores
		useSessionStore.setState({
			sessions: [],
			activeSessionId: '',
			groups: [],
		});
		useModalStore.setState({
			modals: new Map(),
		});
		useSettingsStore.setState({
			defaultSaveToHistory: true,
			defaultShowThinking: undefined,
			fileTabAutoRefreshEnabled: false,
			browserHomeUrl: '',
		} as any);

		vi.clearAllMocks();

		// Override return values needed by tab handler tests
		vi.mocked(window.maestro.fs.readFile).mockResolvedValue('file content');
		vi.mocked(window.maestro.fs.stat).mockResolvedValue({
			size: 100,
			createdAt: new Date().toISOString(),
			modifiedAt: new Date().toISOString(),
		} as any);

		// Ensure setSessionStarred exists (may not be in global setup)
		if (!(window.maestro.agentSessions as any).setSessionStarred) {
			(window.maestro.agentSessions as any).setSessionStarred = vi
				.fn()
				.mockResolvedValue(undefined);
		}

		// Live draft store is module-level; reset known test entries.
		clearLiveDraft('tab-1');
		clearLiveDraft('tab-2');
		clearLiveDraft('draft-1');
	});

	afterEach(() => {
		cleanup();
	});

	// ========================================================================
	// Derived state lives in useTabDerivedState / getTabDerivedState (MainPanel)
	// ========================================================================

	describe('handlers-only return', () => {
		it('does not expose derived paint fields (moved to MainPanel)', () => {
			const { result } = renderHook(() => useTabHandlers());
			expect(result.current).not.toHaveProperty('activeTab');
			expect(result.current).not.toHaveProperty('unifiedTabs');
			expect(result.current).not.toHaveProperty('isResumingSession');
			expect(typeof result.current.handleNewTab).toBe('function');
			expect(typeof result.current.handleTabSelect).toBe('function');
		});
	});

	// ========================================================================
	// AI Tab Operations
	// ========================================================================

	describe('AI tab operations', () => {
		it('handleNewAgentSession creates a new tab', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleNewAgentSession();
			});

			const session = getSession();
			expect(session.aiTabs.length).toBe(2);
		});

		it('handleNewAgentSession closes agentSessions modal', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			setupSessionWithTabs([tab]);

			// Open the agentSessions modal first
			useModalStore.getState().openModal('agentSessions', { activeAgentSessionId: null });

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleNewAgentSession();
			});

			expect(useModalStore.getState().isOpen('agentSessions')).toBe(false);
		});

		it('handleTabSelect sets the active tab', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabSelect('tab-2');
			});

			const session = getSession();
			expect(session.activeTabId).toBe('tab-2');
		});
	});

	// ========================================================================
	// File Tab Operations
	// ========================================================================

	describe('file tab operations', () => {
		it('handleOpenFileTab creates a new file tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			setupSessionWithTabs([aiTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleOpenFileTab({
					path: '/test/new.ts',
					name: 'new.ts',
					content: 'new content',
				});
			});

			const session = getSession();
			expect(session.filePreviewTabs).toHaveLength(1);
			expect(session.filePreviewTabs[0].path).toBe('/test/new.ts');
			expect(session.activeFileTabId).toBe(session.filePreviewTabs[0].id);
		});

		it('handleOpenFileTab switches from terminal mode when creating new tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			// Start in terminal mode
			useSessionStore.getState().setSessions((prev: Session[]) =>
				prev.map((s) => ({
					...s,
					inputMode: 'terminal' as const,
					activeTerminalTabId: 'term-1',
				}))
			);
			setupSessionWithTabs([aiTab]);
			useSessionStore.getState().setSessions((prev: Session[]) =>
				prev.map((s) => ({
					...s,
					inputMode: 'terminal' as const,
					activeTerminalTabId: 'term-1',
				}))
			);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleOpenFileTab({
					path: '/test/new.ts',
					name: 'new.ts',
					content: 'new content',
				});
			});

			const session = getSession();
			expect(session.inputMode).toBe('ai');
			expect(session.activeTerminalTabId).toBeNull();
			expect(session.activeFileTabId).toBe(session.filePreviewTabs[0].id);
		});

		it('handleOpenFileTab switches from terminal mode when selecting existing tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1', path: '/test/existing.ts' });
			setupSessionWithTabs([aiTab], [fileTab]);
			useSessionStore.getState().setSessions((prev: Session[]) =>
				prev.map((s) => ({
					...s,
					inputMode: 'terminal' as const,
					activeTerminalTabId: 'term-1',
				}))
			);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleOpenFileTab({
					path: '/test/existing.ts',
					name: 'existing.ts',
					content: 'updated content',
				});
			});

			const session = getSession();
			expect(session.inputMode).toBe('ai');
			expect(session.activeTerminalTabId).toBeNull();
			expect(session.activeFileTabId).toBe('file-1');
		});

		it('handleOpenFileTab selects existing tab if path matches', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1', path: '/test/existing.ts' });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleOpenFileTab({
					path: '/test/existing.ts',
					name: 'existing.ts',
					content: 'updated content',
				});
			});

			const session = getSession();
			expect(session.filePreviewTabs).toHaveLength(1); // No new tab created
			expect(session.activeFileTabId).toBe('file-1');
			expect(session.filePreviewTabs[0].content).toBe('updated content');
		});

		it('handleSelectFileTab sets the active file tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1' });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleSelectFileTab('file-1');
			});

			const session = getSession();
			expect(session.activeFileTabId).toBe('file-1');
		});

		it('handleCloseFileTab closes a file tab without unsaved changes', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1', editContent: undefined });
			setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseFileTab('file-1');
			});

			const session = getSession();
			expect(session.filePreviewTabs).toHaveLength(0);
			expect(session.activeFileTabId).toBeNull();
		});

		it('handleCloseFileTab shows confirmation for unsaved changes', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({
				id: 'file-1',
				editContent: 'unsaved changes',
				name: 'test',
				extension: '.ts',
			});
			setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseFileTab('file-1');
			});

			// Confirm modal should be open
			expect(useModalStore.getState().isOpen('confirm')).toBe(true);
		});

		it('handleFileTabEditModeChange updates edit mode', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1', editMode: false });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleFileTabEditModeChange('file-1', true);
			});

			const session = getSession();
			expect(session.filePreviewTabs[0].editMode).toBe(true);
		});

		it('handleFileTabEditContentChange updates edit content', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1' });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleFileTabEditContentChange('file-1', 'edited text');
			});

			const session = getSession();
			expect(session.filePreviewTabs[0].editContent).toBe('edited text');
		});

		it('handleFileTabEditContentChange records the file the draft was typed for', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1', path: '/repo/a.ts' });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleFileTabEditContentChange('file-1', 'edited text');
			});

			expect(getSession().filePreviewTabs[0].editContentPath).toBe('/repo/a.ts');
		});

		it('handleFileTabEditContentChange keeps that file on later edits, whatever the tab shows now', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/repo/b.ts',
				editContent: 'draft',
				editContentPath: '/repo/a.ts',
			});
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleFileTabEditContentChange('file-1', 'draft, more');
			});

			expect(getSession().filePreviewTabs[0].editContent).toBe('draft, more');
			expect(getSession().filePreviewTabs[0].editContentPath).toBe('/repo/a.ts');
		});

		it('handleFileTabEditContentChange forgets the draft file once the draft is saved or cleared', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/repo/a.ts',
				editContent: 'draft',
				editContentPath: '/repo/a.ts',
			});
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleFileTabEditContentChange('file-1', undefined, 'saved content');
			});

			expect(getSession().filePreviewTabs[0].editContent).toBeUndefined();
			expect(getSession().filePreviewTabs[0].editContentPath).toBeUndefined();
		});

		it('handleFileTabEditContentChange updates saved content when provided', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1', content: 'old' });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleFileTabEditContentChange('file-1', undefined, 'saved content');
			});

			const session = getSession();
			expect(session.filePreviewTabs[0].editContent).toBeUndefined();
			expect(session.filePreviewTabs[0].content).toBe('saved content');
		});

		it('handleFileTabEditContentChange stamps the saved mtime so the save is not seen as external', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1', content: 'old', lastModified: 1000 });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleFileTabEditContentChange('file-1', undefined, 'saved content', 2000);
			});

			expect(getSession().filePreviewTabs[0].lastModified).toBe(2000);
		});

		it('handleFileTabEditContentChange keeps the existing mtime when none is supplied', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1', content: 'old', lastModified: 1000 });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleFileTabEditContentChange('file-1', undefined, 'saved content');
			});

			expect(getSession().filePreviewTabs[0].lastModified).toBe(1000);
		});

		it('handleFileTabSearchQueryChange updates search query', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1' });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleFileTabSearchQueryChange('file-1', 'search term');
			});

			const session = getSession();
			expect(session.filePreviewTabs[0].searchQuery).toBe('search term');
		});

		it('handleFileTabScrollPositionChange updates scroll position', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1' });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleFileTabScrollPositionChange('file-1', 500);
			});

			const session = getSession();
			expect(session.filePreviewTabs[0].scrollTop).toBe(500);
		});
	});

	// ========================================================================
	// Tab Close Operations
	// ========================================================================

	describe('tab close operations', () => {
		it('handleTabClose closes a regular AI tab', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabClose('tab-1');
			});

			const session = getSession();
			expect(session.aiTabs).toHaveLength(1);
			expect(session.aiTabs[0].id).toBe('tab-2');
		});

		it('handleNewTab creates a new AI tab', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleNewTab();
			});

			const session = getSession();
			expect(session.aiTabs.length).toBe(2);
		});

		it('handleCloseAllTabs closes all tabs and creates a fresh one', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			const tab3 = createMockAITab({ id: 'tab-3' });
			setupSessionWithTabs([tab1, tab2, tab3]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseAllTabs();
			});

			const session = getSession();
			// closeTab creates a fresh tab when the last one is closed
			expect(session.aiTabs.length).toBe(1);
			// The new tab should not be any of the originals
			expect(['tab-1', 'tab-2', 'tab-3']).not.toContain(session.aiTabs[0].id);
		});

		it('handleCloseAllTabs records every closed tab in the unified history at its position', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			const tab3 = createMockAITab({ id: 'tab-3' });
			setupSessionWithTabs([tab1, tab2, tab3]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseAllTabs();
			});

			// Cmd+Shift+T pops the unified stack, so close-all must feed it (newest first).
			const history = getSession().unifiedClosedTabHistory;
			expect(history.map((entry) => [entry.type, entry.tab.id, entry.unifiedIndex])).toEqual([
				['ai', 'tab-3', 2],
				['ai', 'tab-2', 1],
				['ai', 'tab-1', 0],
			]);
		});

		it('handleCloseOtherTabs keeps only the active tab', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			const tab3 = createMockAITab({ id: 'tab-3' });
			setupSessionWithTabs([tab1, tab2, tab3], [], 'tab-2');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseOtherTabs();
			});

			const session = getSession();
			expect(session.aiTabs).toHaveLength(1);
			expect(session.aiTabs[0].id).toBe('tab-2');
		});

		it('handleCloseOtherTabs kills terminal processes for closed terminal tabs', () => {
			const sessionId = 'test-session';
			const aiTab = createMockAITab({ id: 'ai-1' });
			const session = createMockSession({
				id: sessionId,
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				terminalTabs: [
					{ id: 'term-1', name: null, shellType: 'zsh', pid: 1 } as any,
					{ id: 'term-2', name: null, shellType: 'zsh', pid: 2 } as any,
				],
				activeTerminalTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'terminal', id: 'term-1' },
					{ type: 'terminal', id: 'term-2' },
				],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: sessionId });

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseOtherTabs();
			});

			expect(window.maestro.process.kill).toHaveBeenCalledWith(`${sessionId}-terminal-term-1`);
			expect(window.maestro.process.kill).toHaveBeenCalledWith(`${sessionId}-terminal-term-2`);
			expect(window.maestro.process.kill).toHaveBeenCalledTimes(2);
		});

		it('handleCloseTabsLeft closes tabs left of active', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			const tab3 = createMockAITab({ id: 'tab-3' });
			setupSessionWithTabs([tab1, tab2, tab3], [], 'tab-2');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseTabsLeft();
			});

			const session = getSession();
			expect(session.aiTabs).toHaveLength(2);
			expect(session.aiTabs.map((t) => t.id)).toEqual(['tab-2', 'tab-3']);
		});

		it('handleCloseTabsLeft kills terminal processes for closed terminal tabs', () => {
			const sessionId = 'test-session';
			const aiTab = createMockAITab({ id: 'ai-1' });
			const session = createMockSession({
				id: sessionId,
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				terminalTabs: [{ id: 'term-1', name: null, shellType: 'zsh', pid: 1 } as any],
				activeTerminalTabId: null,
				unifiedTabOrder: [
					{ type: 'terminal', id: 'term-1' },
					{ type: 'ai', id: 'ai-1' },
				],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: sessionId });

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseTabsLeft();
			});

			expect(window.maestro.process.kill).toHaveBeenCalledWith(`${sessionId}-terminal-term-1`);
			expect(window.maestro.process.kill).toHaveBeenCalledTimes(1);
		});

		it('handleCloseTabsRight closes tabs right of active', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			const tab3 = createMockAITab({ id: 'tab-3' });
			setupSessionWithTabs([tab1, tab2, tab3], [], 'tab-2');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseTabsRight();
			});

			const session = getSession();
			expect(session.aiTabs).toHaveLength(2);
			expect(session.aiTabs.map((t) => t.id)).toEqual(['tab-1', 'tab-2']);
		});

		it('handleCloseTabsRight kills terminal processes for closed terminal tabs', () => {
			const sessionId = 'test-session';
			const aiTab = createMockAITab({ id: 'ai-1' });
			const session = createMockSession({
				id: sessionId,
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				terminalTabs: [{ id: 'term-1', name: null, shellType: 'zsh', pid: 1 } as any],
				activeTerminalTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'terminal', id: 'term-1' },
				],
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: sessionId });

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseTabsRight();
			});

			expect(window.maestro.process.kill).toHaveBeenCalledWith(`${sessionId}-terminal-term-1`);
			expect(window.maestro.process.kill).toHaveBeenCalledTimes(1);
		});

		it('handleCloseCurrentTab returns file type for active file tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1' });
			setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			const { result } = renderHook(() => useTabHandlers());
			let closeResult: any;
			act(() => {
				closeResult = result.current.handleCloseCurrentTab();
			});

			expect(closeResult.type).toBe('file');
			expect(closeResult.tabId).toBe('file-1');
		});

		it('handleCloseCurrentTab shows confirmation for unsaved file tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({
				id: 'file-1',
				editContent: 'unsaved draft',
				name: 'Untitled',
				extension: '',
			});
			setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseCurrentTab();
			});

			expect(useModalStore.getState().isOpen('confirm')).toBe(true);
			// File should NOT be removed yet (pending user confirmation)
			const session = useSessionStore.getState().sessions[0];
			expect(session.filePreviewTabs).toHaveLength(1);
		});

		it('handleCloseCurrentTab returns browser type for active browser tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const browserTab = createMockBrowserTab({ id: 'browser-1' });
			const sessionId = 'test-session';
			const session = createMockSession({
				id: sessionId,
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				browserTabs: [browserTab],
				activeBrowserTabId: 'browser-1',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'browser', id: 'browser-1' },
				],
			});

			useSessionStore.setState({
				sessions: [session],
				activeSessionId: sessionId,
			});

			const { result } = renderHook(() => useTabHandlers());
			let closeResult: any;
			act(() => {
				closeResult = result.current.handleCloseCurrentTab();
			});

			expect(closeResult.type).toBe('browser');
			expect(closeResult.tabId).toBe('browser-1');
		});

		it('handleUpdateBrowserTab updates the owning session even after active session changes', () => {
			const sessionOne = createMockSession({
				id: 'session-1',
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				activeTabId: 'ai-1',
				browserTabs: [createMockBrowserTab({ id: 'browser-1', title: 'Original' })],
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'browser', id: 'browser-1' },
				],
			});
			const sessionTwo = createMockSession({
				id: 'session-2',
				aiTabs: [createMockAITab({ id: 'ai-2' })],
				activeTabId: 'ai-2',
				browserTabs: [createMockBrowserTab({ id: 'browser-2', title: 'Second' })],
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-2' },
					{ type: 'browser', id: 'browser-2' },
				],
			});

			useSessionStore.setState({
				sessions: [sessionOne, sessionTwo],
				activeSessionId: 'session-2',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleUpdateBrowserTab('session-1', 'browser-1', {
					title: 'Updated Title',
					url: 'https://updated.example.com',
				});
			});

			const sessions = useSessionStore.getState().sessions;
			expect(sessions.find((session) => session.id === 'session-1')?.browserTabs[0]).toMatchObject({
				title: 'Updated Title',
				url: 'https://updated.example.com/',
			});
			expect(sessions.find((session) => session.id === 'session-2')?.browserTabs[0]).toMatchObject({
				title: 'Second',
				url: 'https://example.com/',
			});
		});

		it('handleCloseCurrentTab returns ai type for active AI tab', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');

			const { result } = renderHook(() => useTabHandlers());
			let closeResult: any;
			act(() => {
				closeResult = result.current.handleCloseCurrentTab();
			});

			expect(closeResult.type).toBe('ai');
			expect(closeResult.tabId).toBe('tab-1');
		});

		it('handleCloseCurrentTab allows closing the last AI tab', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			const { result } = renderWithSession([tab]);
			let closeResult: any;
			act(() => {
				closeResult = result.current.handleCloseCurrentTab();
			});

			expect(closeResult.type).toBe('ai');
			expect(closeResult.tabId).toBe('tab-1');
		});

		it('handleCloseCurrentTab returns none when no session', () => {
			const { result } = renderHook(() => useTabHandlers());
			let closeResult: any;
			act(() => {
				closeResult = result.current.handleCloseCurrentTab();
			});

			expect(closeResult.type).toBe('none');
		});
	});

	// ========================================================================
	// Browser Tab Handlers
	// ========================================================================

	describe('browser tab handlers', () => {
		it('handleNewBrowserTab creates and activates a browser tab in unified order', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1' });
			const sessionId = setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			useSessionStore.setState((state) => ({
				...state,
				sessions: state.sessions.map((session) =>
					session.id === sessionId
						? {
								...session,
								inputMode: 'terminal',
								activeTerminalTabId: 'term-1',
								terminalTabs: [
									{
										id: 'term-1',
										name: null,
										shellType: 'zsh',
										pid: 1,
										cwd: '/test',
										createdAt: Date.now(),
										state: 'idle',
									},
								],
								unifiedTabOrder: [
									{ type: 'ai', id: 'ai-1' },
									{ type: 'file', id: 'file-1' },
									{ type: 'terminal', id: 'term-1' },
								],
							}
						: session
				),
			}));

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleNewBrowserTab();
			});

			const session = getSession();
			expect(session.browserTabs).toHaveLength(1);
			expect(session.browserTabs[0]).toMatchObject({
				url: 'about:blank',
				title: 'New Tab',
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
				favicon: null,
				partition: 'persist:maestro-browser-session-test-session',
			});
			expect(session.activeBrowserTabId).toBe(session.browserTabs[0].id);
			expect(session.activeFileTabId).toBeNull();
			expect(session.activeTerminalTabId).toBeNull();
			expect(session.inputMode).toBe('ai');
			expect(session.unifiedTabOrder.at(-1)).toEqual({
				type: 'browser',
				id: session.browserTabs[0].id,
			});
		});

		it('handleOpenBrowserTabAt opens a browser tab at a specific URL', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			setupSessionWithTabs([aiTab], [], 'ai-1', null);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleOpenBrowserTabAt('file:///tmp/dashboard.html', {
					title: 'dashboard.html',
				});
			});

			const session = getSession();
			expect(session.browserTabs).toHaveLength(1);
			expect(session.browserTabs[0]).toMatchObject({
				url: 'file:///tmp/dashboard.html',
				title: 'dashboard.html',
				isLoading: true,
				favicon: null,
				partition: 'persist:maestro-browser-session-test-session',
			});
			expect(session.activeBrowserTabId).toBe(session.browserTabs[0].id);
			expect(session.activeFileTabId).toBeNull();
			expect(session.inputMode).toBe('ai');
		});

		it('handleOpenBrowserTabAt no-ops on empty URL', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			setupSessionWithTabs([aiTab], [], 'ai-1', null);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleOpenBrowserTabAt('');
			});

			const session = getSession();
			expect(session.browserTabs ?? []).toHaveLength(0);
		});

		it('handleSelectBrowserTab activates an existing browser tab and repairs unified order', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const browserTab = createMockBrowserTab({ id: 'browser-1' });
			const session = createMockSession({
				id: 'test-session',
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				browserTabs: [browserTab],
				activeFileTabId: 'file-1',
				activeTerminalTabId: 'term-1',
				inputMode: 'terminal',
				filePreviewTabs: [createMockFileTab({ id: 'file-1' })],
				terminalTabs: [
					{
						id: 'term-1',
						name: null,
						shellType: 'zsh',
						pid: 1,
						cwd: '/test',
						createdAt: Date.now(),
						state: 'idle',
					},
				],
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
			});

			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleSelectBrowserTab('browser-1');
			});

			const updated = getSession();
			expect(updated.activeBrowserTabId).toBe('browser-1');
			expect(updated.activeFileTabId).toBeNull();
			expect(updated.activeTerminalTabId).toBeNull();
			expect(updated.inputMode).toBe('ai');
			expect(updated.unifiedTabOrder).toContainEqual({ type: 'browser', id: 'browser-1' });
		});

		it('handleCloseBrowserTab removes the browser tab and restores the adjacent AI tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const browserTab = createMockBrowserTab({ id: 'browser-1' });
			const session = createMockSession({
				id: 'test-session',
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				browserTabs: [browserTab],
				activeBrowserTabId: 'browser-1',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'browser', id: 'browser-1' },
				],
			});

			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseBrowserTab('browser-1');
			});

			const updated = getSession();
			expect(updated.browserTabs).toHaveLength(0);
			expect(updated.activeBrowserTabId).toBeNull();
			expect(updated.activeTabId).toBe('ai-1');
			expect(updated.unifiedTabOrder).toEqual([{ type: 'ai', id: 'ai-1' }]);
		});
	});

	// ========================================================================
	// New File Tab Handler
	// ========================================================================

	describe('new file tab handler', () => {
		it('handleNewFileTab creates an untitled file tab in edit mode', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			setupSessionWithTabs([aiTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleNewFileTab();
			});

			const session = getSession();
			expect(session.filePreviewTabs).toHaveLength(1);
			expect(session.filePreviewTabs[0]).toMatchObject({
				path: '',
				name: 'Untitled',
				extension: '',
				content: '',
				editMode: true,
				editContent: '',
			});
			expect(session.activeFileTabId).toBe(session.filePreviewTabs[0].id);
			expect(session.activeBrowserTabId).toBeNull();
			expect(session.activeTerminalTabId).toBeNull();
			expect(session.unifiedTabOrder).toContainEqual({
				type: 'file',
				id: session.filePreviewTabs[0].id,
			});
		});

		it('handleNewFileTab inserts adjacent to active file tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1' });
			setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleNewFileTab();
			});

			const session = getSession();
			expect(session.filePreviewTabs).toHaveLength(2);
			// New tab should be right after the existing file tab in unified order
			const fileIndices = session.unifiedTabOrder
				.map((ref, i) => (ref.type === 'file' ? i : -1))
				.filter((i) => i >= 0);
			expect(fileIndices[1] - fileIndices[0]).toBe(1);
		});

		it('handleNewFileTab clears terminal and browser selection', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const sessionId = setupSessionWithTabs([aiTab]);

			useSessionStore.setState((state) => ({
				...state,
				sessions: state.sessions.map((session) =>
					session.id === sessionId
						? {
								...session,
								inputMode: 'terminal',
								activeTerminalTabId: 'term-1',
								activeBrowserTabId: 'browser-1',
							}
						: session
				),
			}));

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleNewFileTab();
			});

			const session = getSession();
			expect(session.activeTerminalTabId).toBeNull();
			expect(session.activeBrowserTabId).toBeNull();
			expect(session.inputMode).toBe('ai');
		});
	});

	// ========================================================================
	// Tab Property Handlers
	// ========================================================================

	describe('tab property handlers', () => {
		it('handleTabReorder reorders AI tabs', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			const tab3 = createMockAITab({ id: 'tab-3' });
			setupSessionWithTabs([tab1, tab2, tab3]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabReorder(0, 2);
			});

			const session = getSession();
			expect(session.aiTabs.map((t) => t.id)).toEqual(['tab-2', 'tab-3', 'tab-1']);
		});

		it('handleUnifiedTabReorder reorders unified tab order', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1' });
			setupSessionWithTabs([aiTab], [fileTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleUnifiedTabReorder('ai-1', 'file-1');
			});

			const session = getSession();
			expect(session.unifiedTabOrder[0]).toEqual({ type: 'file', id: 'file-1' });
			expect(session.unifiedTabOrder[1]).toEqual({ type: 'ai', id: 'ai-1' });
		});

		it('handleUnifiedTabReorder is no-op for unknown tab ids', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			setupSessionWithTabs([aiTab]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleUnifiedTabReorder('gone', 'ai-1');
			});

			const session = getSession();
			expect(session.unifiedTabOrder).toHaveLength(1);
		});

		it('handleRequestTabRename opens rename tab modal', () => {
			const tab = createMockAITab({ id: 'tab-1', name: 'My Tab' });
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleRequestTabRename('tab-1');
			});

			expect(useModalStore.getState().isOpen('renameTab')).toBe(true);
		});

		it('handleTabStar persists starred state', () => {
			const tab = createMockAITab({ id: 'tab-1', agentSessionId: 'agent-1' });
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleTabStar('tab-1', true);
			});

			const session = getSession();
			expect(session.aiTabs[0].starred).toBe(true);
		});

		it('handleTabMarkUnread sets hasUnread on tab', () => {
			const tab = createMockAITab({ id: 'tab-1', hasUnread: false });
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleTabMarkUnread('tab-1');
			});

			const session = getSession();
			expect(session.aiTabs[0].hasUnread).toBe(true);
		});

		it('handleToggleTabReadOnlyMode toggles read-only', () => {
			const tab = createMockAITab({ id: 'tab-1', readOnlyMode: false } as any);
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleToggleTabReadOnlyMode();
			});

			const session = getSession();
			expect((session.aiTabs[0] as any).readOnlyMode).toBe(true);
		});

		it('handleToggleTabSaveToHistory toggles save-to-history', () => {
			const tab = createMockAITab({ id: 'tab-1', saveToHistory: true } as any);
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleToggleTabSaveToHistory();
			});

			const session = getSession();
			expect((session.aiTabs[0] as any).saveToHistory).toBe(false);
		});

		it('handleToggleTabShowThinking cycles thinking mode', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			const { result } = renderWithSession([tab]);

			// off -> on
			act(() => {
				result.current.handleToggleTabShowThinking();
			});
			expect(getSession().aiTabs[0].showThinking).toBe('on');

			// on -> sticky
			act(() => {
				result.current.handleToggleTabShowThinking();
			});
			expect(getSession().aiTabs[0].showThinking).toBe('sticky');

			// sticky -> off
			act(() => {
				result.current.handleToggleTabShowThinking();
			});
			expect(getSession().aiTabs[0].showThinking).toBe('off');
		});

		it('handleToggleTabEnterToSend flips the effective value into a per-tab override', () => {
			// Global default is true (enterToSendAI)
			useSettingsStore.setState({ enterToSendAI: true } as any);
			const tab = createMockAITab({ id: 'tab-1' });
			const { result } = renderWithSession([tab]);

			// undefined override + global true => first toggle stores false
			act(() => {
				result.current.handleToggleTabEnterToSend();
			});
			expect(getSession().aiTabs[0].enterToSend).toBe(false);

			// flipping again stores true
			act(() => {
				result.current.handleToggleTabEnterToSend();
			});
			expect(getSession().aiTabs[0].enterToSend).toBe(true);
		});

		it('handleToggleTabEnterToSend respects current global default on first toggle', () => {
			// Global default is false now
			useSettingsStore.setState({ enterToSendAI: false } as any);
			const tab = createMockAITab({ id: 'tab-1' });
			const { result } = renderWithSession([tab]);

			act(() => {
				result.current.handleToggleTabEnterToSend();
			});
			// Effective was false (global), so toggling stores true
			expect(getSession().aiTabs[0].enterToSend).toBe(true);
		});

		it('handleToggleTabEnterToSend leaves other tabs untouched', () => {
			useSettingsStore.setState({ enterToSendAI: true } as any);
			const tabA = createMockAITab({ id: 'tab-a' });
			const tabB = createMockAITab({ id: 'tab-b' });
			const { result } = renderWithSession([tabA, tabB], [], 'tab-a');

			act(() => {
				result.current.handleToggleTabEnterToSend();
			});
			expect(getSession().aiTabs[0].enterToSend).toBe(false);
			expect(getSession().aiTabs[1].enterToSend).toBeUndefined();
		});

		it('handleUpdateTabByClaudeSessionId updates tab by agent session id', () => {
			const tab = createMockAITab({
				id: 'tab-1',
				agentSessionId: 'agent-1',
				name: 'Old Name',
			});
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleUpdateTabByClaudeSessionId('agent-1', {
					name: 'New Name',
					starred: true,
				});
			});

			const session = getSession();
			expect(session.aiTabs[0].name).toBe('New Name');
			expect(session.aiTabs[0].starred).toBe(true);
		});
	});

	// ========================================================================
	// Scroll/Log Handlers
	// ========================================================================

	describe('scroll and log handlers', () => {
		it('handleScrollPositionChange updates AI tab scroll position', () => {
			const tab = createMockAITab({ id: 'tab-1', scrollTop: 0 });
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleScrollPositionChange(250);
			});

			const session = getSession();
			expect(session.aiTabs[0].scrollTop).toBe(250);
		});

		it('handleScrollPositionChange updates terminal scroll in terminal mode', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'test-session',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				inputMode: 'terminal',
				terminalScrollTop: 0,
				unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleScrollPositionChange(300);
			});

			const updated = getSession();
			expect((updated as any).terminalScrollTop).toBe(300);
		});

		it('handleAtBottomChange updates isAtBottom and clears unread', () => {
			const tab = createMockAITab({
				id: 'tab-1',
				isAtBottom: false,
				hasUnread: true,
			});
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleAtBottomChange(true);
			});

			const session = getSession();
			expect(session.aiTabs[0].isAtBottom).toBe(true);
			expect(session.aiTabs[0].hasUnread).toBe(false);
		});

		it('handleDeleteLog removes user command and associated logs', async () => {
			const tab = createMockAITab({
				id: 'tab-1',
				logs: [
					{ id: 'log-1', source: 'user', text: 'test command', timestamp: Date.now() },
					{ id: 'log-2', source: 'ai', text: 'response', timestamp: Date.now() },
					{ id: 'log-3', source: 'user', text: 'second command', timestamp: Date.now() },
				] as any,
			});
			const { result } = renderWithSession([tab]);
			await act(async () => {
				await result.current.handleDeleteLog('log-1');
			});

			const session = getSession();
			// First user command + its response should be removed, leaving only the second command
			expect(session.aiTabs[0].logs).toHaveLength(1);
			expect(session.aiTabs[0].logs[0].id).toBe('log-3');
		});

		it('handleDeleteLog returns null for non-existent log', async () => {
			const tab = createMockAITab({ id: 'tab-1', logs: [] });
			const { result } = renderWithSession([tab]);
			let nextIndex: number | null = -1;
			await act(async () => {
				nextIndex = await result.current.handleDeleteLog('nonexistent');
			});

			expect(nextIndex).toBeNull();
		});
	});

	// ========================================================================
	// File Tab Navigation
	// ========================================================================

	describe('file tab navigation', () => {
		it('handleClearFilePreviewHistory clears history', () => {
			const session = createMockSession({
				id: 'test-session',
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				activeTabId: 'ai-1',
				filePreviewHistory: [{ path: '/a.ts' }, { path: '/b.ts' }] as any,
				filePreviewHistoryIndex: 1,
				unifiedTabOrder: [{ type: 'ai', id: 'ai-1' }],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleClearFilePreviewHistory();
			});

			const updated = getSession();
			expect((updated as any).filePreviewHistory).toEqual([]);
			expect((updated as any).filePreviewHistoryIndex).toBe(-1);
		});

		it('handleFileTabNavigateBack loads previous file in history', async () => {
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/b.ts',
				name: 'b',
				navigationHistory: [
					{ path: '/a.ts', name: 'a', scrollTop: 0 },
					{ path: '/b.ts', name: 'b', scrollTop: 0 },
				],
				navigationIndex: 1,
			});
			const aiTab = createMockAITab({ id: 'ai-1' });
			setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleFileTabNavigateBack();
			});

			const session = getSession();
			const updatedTab = session.filePreviewTabs[0];
			expect(updatedTab.path).toBe('/a.ts');
			expect(updatedTab.navigationIndex).toBe(0);
		});

		it('handleFileTabNavigateForward loads next file in history', async () => {
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/a.ts',
				name: 'a',
				navigationHistory: [
					{ path: '/a.ts', name: 'a', scrollTop: 0 },
					{ path: '/b.ts', name: 'b', scrollTop: 0 },
				],
				navigationIndex: 0,
			});
			const aiTab = createMockAITab({ id: 'ai-1' });
			setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleFileTabNavigateForward();
			});

			const session = getSession();
			const updatedTab = session.filePreviewTabs[0];
			expect(updatedTab.path).toBe('/b.ts');
			expect(updatedTab.navigationIndex).toBe(1);
		});

		it('handleFileTabNavigateToIndex loads file at specific index', async () => {
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/a.ts',
				name: 'a',
				navigationHistory: [
					{ path: '/a.ts', name: 'a', scrollTop: 0 },
					{ path: '/b.ts', name: 'b', scrollTop: 0 },
					{ path: '/c.ts', name: 'c', scrollTop: 0 },
				],
				navigationIndex: 0,
			});
			const aiTab = createMockAITab({ id: 'ai-1' });
			setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleFileTabNavigateToIndex(2);
			});

			const session = getSession();
			const updatedTab = session.filePreviewTabs[0];
			expect(updatedTab.path).toBe('/c.ts');
			expect(updatedTab.navigationIndex).toBe(2);
		});
	});

	// ========================================================================
	// handleReloadFileTab
	// ========================================================================

	describe('handleReloadFileTab', () => {
		it('reloads file content from disk and updates tab', async () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/test/reload.ts',
				content: 'old content',
				editContent: 'unsaved',
				lastModified: 1000,
			});
			setupSessionWithTabs([aiTab], [fileTab]);

			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce('new content from disk');
			vi.mocked(window.maestro.fs.stat).mockResolvedValueOnce({
				size: 200,
				createdAt: new Date().toISOString(),
				modifiedAt: new Date(2000).toISOString(),
			} as any);

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleReloadFileTab('file-1');
			});

			const session = getSession();
			expect(session.filePreviewTabs[0].content).toBe('new content from disk');
			expect(session.filePreviewTabs[0].editContent).toBeUndefined();
		});

		it('does nothing when file tab does not exist', async () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			setupSessionWithTabs([aiTab]);

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleReloadFileTab('nonexistent');
			});

			// Should not throw
			expect(window.maestro.fs.readFile).not.toHaveBeenCalled();
		});

		it('handles read errors gracefully', async () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/test/missing.ts',
				content: 'original',
			});
			setupSessionWithTabs([aiTab], [fileTab]);

			vi.mocked(window.maestro.fs.readFile).mockRejectedValueOnce(new Error('File not found'));

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleReloadFileTab('file-1');
			});

			// Content unchanged on error
			const session = getSession();
			expect(session.filePreviewTabs[0].content).toBe('original');
		});
	});

	// ========================================================================
	// handleSelectFileTab - auto-refresh
	// ========================================================================

	describe('handleSelectFileTab auto-refresh', () => {
		it('auto-refreshes content when file changed on disk and auto-refresh enabled', async () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const oldTime = Date.now() - 10000;
			const newTime = Date.now();
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/test/auto.ts',
				content: 'old',
				lastModified: oldTime,
			});
			setupSessionWithTabs([aiTab], [fileTab]);
			useSettingsStore.setState({ fileTabAutoRefreshEnabled: true } as any);

			vi.mocked(window.maestro.fs.stat).mockResolvedValueOnce({
				size: 100,
				createdAt: new Date().toISOString(),
				modifiedAt: new Date(newTime).toISOString(),
			} as any);
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce('refreshed content');

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleSelectFileTab('file-1');
			});

			const session = getSession();
			expect(session.activeFileTabId).toBe('file-1');
			expect(session.filePreviewTabs[0].content).toBe('refreshed content');
		});

		it('does not auto-refresh when file has pending edits', async () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/test/edited.ts',
				content: 'original',
				editContent: 'unsaved edits',
				lastModified: 1000,
			});
			setupSessionWithTabs([aiTab], [fileTab]);
			useSettingsStore.setState({ fileTabAutoRefreshEnabled: true } as any);

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleSelectFileTab('file-1');
			});

			expect(window.maestro.fs.stat).not.toHaveBeenCalled();
		});

		it('does not auto-refresh when file has not changed', async () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTime = Date.now();
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/test/same.ts',
				content: 'same',
				lastModified: fileTime,
			});
			setupSessionWithTabs([aiTab], [fileTab]);
			useSettingsStore.setState({ fileTabAutoRefreshEnabled: true } as any);

			vi.mocked(window.maestro.fs.stat).mockResolvedValueOnce({
				size: 100,
				createdAt: new Date().toISOString(),
				modifiedAt: new Date(fileTime - 1000).toISOString(),
			} as any);

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleSelectFileTab('file-1');
			});

			// Tab active but content not refreshed (no readFile call after stat)
			const session = getSession();
			expect(session.activeFileTabId).toBe('file-1');
			expect(session.filePreviewTabs[0].content).toBe('same');
		});
	});

	// ========================================================================
	// handleTabClose - wizard tab
	// ========================================================================

	describe('handleTabClose wizard tab', () => {
		it('shows confirmation modal for wizard tab with user interaction', () => {
			const wizardTab = createMockAITab({
				id: 'wizard-1',
				wizardState: {
					isActive: true,
					currentStep: 0,
					steps: ['step1'],
					conversationHistory: [
						{ id: 'msg-1', role: 'user', content: 'Hello', timestamp: Date.now() },
					],
				},
			} as any);
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([wizardTab, tab2], [], 'wizard-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabClose('wizard-1');
			});

			// Should open confirm modal instead of closing directly
			expect(useModalStore.getState().isOpen('confirm')).toBe(true);
			const modal = useModalStore.getState().modals.get('confirm');
			expect((modal?.data as any)?.message).toContain('wizard');
		});

		it('closes wizard tab directly when no user interaction', () => {
			const wizardTab = createMockAITab({
				id: 'wizard-1',
				wizardState: { isActive: true, currentStep: 0, steps: ['step1'], conversationHistory: [] },
			} as any);
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([wizardTab, tab2], [], 'wizard-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabClose('wizard-1');
			});

			// Should close directly without modal
			const session = getSession();
			expect(session.aiTabs).toHaveLength(1);
			expect(useModalStore.getState().isOpen('confirm')).toBe(false);
		});

		it('closes directly for non-wizard tab', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabClose('tab-1');
			});

			const session = getSession();
			expect(session.aiTabs).toHaveLength(1);
			expect(useModalStore.getState().isOpen('confirm')).toBe(false);
		});
	});

	// ========================================================================
	// handleTabClose - draft confirmation
	// ========================================================================

	describe('handleTabClose draft confirmation', () => {
		it('shows confirmation modal when tab has unsent draft text', () => {
			const draftTab = createMockAITab({ id: 'draft-1', inputValue: 'unsent message' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([draftTab, tab2], [], 'draft-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabClose('draft-1');
			});

			expect(useModalStore.getState().isOpen('confirm')).toBe(true);
			const modal = useModalStore.getState().modals.get('confirm');
			expect((modal?.data as any)?.message).toContain('unsent draft');
		});

		it('shows confirmation modal when tab has staged images', () => {
			const draftTab = createMockAITab({
				id: 'draft-1',
				inputValue: '',
				stagedImages: ['data:image/png;base64,abc'],
			});
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([draftTab, tab2], [], 'draft-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabClose('draft-1');
			});

			expect(useModalStore.getState().isOpen('confirm')).toBe(true);
		});

		it('closes directly when tab has no draft', () => {
			const tab1 = createMockAITab({ id: 'tab-1', inputValue: '' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabClose('tab-1');
			});

			expect(useModalStore.getState().isOpen('confirm')).toBe(false);
			const session = getSession();
			expect(session.aiTabs).toHaveLength(1);
		});

		it('closes tab after confirming draft modal', () => {
			const draftTab = createMockAITab({ id: 'draft-1', inputValue: 'unsent message' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([draftTab, tab2], [], 'draft-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabClose('draft-1');
			});

			// Confirm the modal
			const modal = useModalStore.getState().modals.get('confirm');
			act(() => {
				(modal?.data as any)?.onConfirm();
			});

			const session = getSession();
			expect(session.aiTabs).toHaveLength(1);
			expect(session.aiTabs[0].id).toBe('tab-2');
		});

		it('uses live draft store when tab.inputValue is stale empty', () => {
			// Simulates a fresh tab where the user has typed text but not yet
			// blurred - tab.inputValue is empty but liveDraftStore has the live value.
			const tab1 = createMockAITab({ id: 'tab-1', inputValue: '' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');
			setLiveDraft('tab-1', 'live typed text');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabClose('tab-1');
			});

			expect(useModalStore.getState().isOpen('confirm')).toBe(true);
			clearLiveDraft('tab-1');
		});

		it('skips draft modal when live draft is empty even if tab.inputValue is stale', () => {
			// Simulates a tab whose user typed and then cleared the textarea -
			// tab.inputValue still has the old text, but liveDraftStore reflects empty.
			const tab1 = createMockAITab({ id: 'tab-1', inputValue: 'stale persisted text' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');
			setLiveDraft('tab-1', '');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleTabClose('tab-1');
			});

			expect(useModalStore.getState().isOpen('confirm')).toBe(false);
			const session = getSession();
			expect(session.aiTabs).toHaveLength(1);
			clearLiveDraft('tab-1');
		});

		it('clears the live draft entry when a tab is closed', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');
			setLiveDraft('tab-1', 'some text');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				// Confirm the modal that pops up
				result.current.handleTabClose('tab-1');
				const modal = useModalStore.getState().modals.get('confirm');
				(modal?.data as any)?.onConfirm();
			});

			expect(getLiveDraft('tab-1')).toBeUndefined();
		});
	});

	// ========================================================================
	// handleCloseAllTabs - draft confirmation
	// ========================================================================

	describe('handleCloseAllTabs draft confirmation', () => {
		it('shows confirmation modal when any tab has a draft', () => {
			const tab1 = createMockAITab({ id: 'tab-1', inputValue: 'draft text' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseAllTabs();
			});

			expect(useModalStore.getState().isOpen('confirm')).toBe(true);
			const modal = useModalStore.getState().modals.get('confirm');
			expect((modal?.data as any)?.message).toContain('unsent drafts');
		});

		it('closes all tabs directly when none have drafts', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2]);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseAllTabs();
			});

			expect(useModalStore.getState().isOpen('confirm')).toBe(false);
			const session = getSession();
			expect(session.aiTabs.length).toBe(1);
			expect(['tab-1', 'tab-2']).not.toContain(session.aiTabs[0].id);
		});
	});

	// ========================================================================
	// handleCloseOtherTabs - draft confirmation
	// ========================================================================

	describe('handleCloseOtherTabs draft handling', () => {
		it('preserves other tabs with unsent drafts instead of prompting', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2', inputValue: 'draft text' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseOtherTabs();
			});

			// Bulk close never destroys a draft tab and never prompts: the draft
			// tab is filtered out of the close set and survives alongside the active tab.
			expect(useModalStore.getState().isOpen('confirm')).toBe(false);
			expect(getSession().aiTabs.map((t) => t.id)).toEqual(['tab-1', 'tab-2']);
		});

		it('does not show modal when active tab has draft but others do not', () => {
			const tab1 = createMockAITab({ id: 'tab-1', inputValue: 'my draft' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseOtherTabs();
			});

			// Active tab's draft doesn't matter - it's not being closed
			expect(useModalStore.getState().isOpen('confirm')).toBe(false);
			const session = getSession();
			expect(session.aiTabs).toHaveLength(1);
			expect(session.aiTabs[0].id).toBe('tab-1');
		});
	});

	// ========================================================================
	// handleCloseTabsLeft/Right - draft confirmation
	// ========================================================================

	describe('handleCloseTabsLeft draft handling', () => {
		it('preserves left tabs with unsent drafts instead of prompting', () => {
			const tab1 = createMockAITab({ id: 'tab-1', inputValue: 'draft' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			const tab3 = createMockAITab({ id: 'tab-3' });
			setupSessionWithTabs([tab1, tab2, tab3], [], 'tab-2');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseTabsLeft();
			});

			// The draft tab to the left is preserved (filtered from the close set);
			// no confirmation modal is shown.
			expect(useModalStore.getState().isOpen('confirm')).toBe(false);
			expect(getSession().aiTabs.some((t) => t.id === 'tab-1')).toBe(true);
		});
	});

	describe('handleCloseTabsRight draft handling', () => {
		it('preserves right tabs with unsent drafts instead of prompting', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			const tab3 = createMockAITab({ id: 'tab-3', inputValue: 'draft' });
			setupSessionWithTabs([tab1, tab2, tab3], [], 'tab-2');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseTabsRight();
			});

			// The draft tab to the right is preserved (filtered from the close set);
			// no confirmation modal is shown.
			expect(useModalStore.getState().isOpen('confirm')).toBe(false);
			expect(getSession().aiTabs.some((t) => t.id === 'tab-3')).toBe(true);
		});
	});

	// ========================================================================
	// handleToggleTabShowThinking - clears logs on off
	// ========================================================================

	describe('handleToggleTabShowThinking log clearing', () => {
		it('clears thinking logs but keeps tool logs when cycling to off', () => {
			const tab = createMockAITab({
				id: 'tab-1',
				showThinking: 'sticky',
				logs: [
					{ id: 'l1', source: 'user', text: 'cmd' },
					{ id: 'l2', source: 'thinking', text: 'thinking...' },
					{ id: 'l3', source: 'ai', text: 'response' },
					{ id: 'l4', source: 'tool', text: 'tool output' },
				] as any,
			});
			const { result } = renderWithSession([tab]);

			// sticky -> off
			act(() => {
				result.current.handleToggleTabShowThinking();
			});

			const session = getSession();
			expect(session.aiTabs[0].showThinking).toBe('off');
			// Thinking logs are removed; tool logs are always recorded and render-gated,
			// so they survive a thinking-off toggle.
			const logSources = session.aiTabs[0].logs.map((l) => l.source);
			expect(logSources).not.toContain('thinking');
			expect(logSources).toContain('tool');
			expect(logSources).toContain('user');
			expect(logSources).toContain('ai');
		});
	});

	// ========================================================================
	// handleDeleteLog - additional coverage
	// ========================================================================

	describe('handleDeleteLog additional coverage', () => {
		it('returns null for non-user log source', async () => {
			const tab = createMockAITab({
				id: 'tab-1',
				logs: [
					{ id: 'log-1', source: 'user', text: 'cmd', timestamp: Date.now() },
					{ id: 'log-2', source: 'ai', text: 'response', timestamp: Date.now() },
				] as any,
			});
			const { result } = renderWithSession([tab]);
			let nextIndex: number | null = -1;
			await act(async () => {
				nextIndex = await result.current.handleDeleteLog('log-2');
			});

			expect(nextIndex).toBeNull();
			// Logs unchanged
			expect(getSession().aiTabs[0].logs).toHaveLength(2);
		});

		it('deletes from shell logs in terminal mode', async () => {
			const tab = createMockAITab({ id: 'tab-1' });
			const session = createMockSession({
				id: 'test-session',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				inputMode: 'terminal',
				shellLogs: [
					{ id: 'sl-1', source: 'user', text: 'ls', timestamp: Date.now() },
					{ id: 'sl-2', source: 'output', text: 'file1.ts', timestamp: Date.now() },
					{ id: 'sl-3', source: 'user', text: 'pwd', timestamp: Date.now() },
				] as any,
				shellCommandHistory: ['ls', 'pwd'],
				unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleDeleteLog('sl-1');
			});

			const updated = getSession();
			expect((updated as any).shellLogs).toHaveLength(1);
			expect((updated as any).shellLogs[0].id).toBe('sl-3');
			// Command history also updated
			expect((updated as any).shellCommandHistory).not.toContain('ls');
		});

		it("deletes from the agent's own provider transcript for AI tab logs", async () => {
			const tab = createMockAITab({
				id: 'tab-1',
				agentSessionId: 'agent-1',
				logs: [
					{ id: 'log-1', source: 'user', text: 'test command', timestamp: Date.now() },
					{ id: 'log-2', source: 'ai', text: 'response', timestamp: Date.now() },
				] as any,
			});
			const session = createMockSession({
				id: 'test-session',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				cwd: '/project',
				unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			vi.mocked(window.maestro.agentSessions.deleteMessagePair).mockResolvedValue({
				success: true,
			});

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleDeleteLog('log-1');
			});

			expect(window.maestro.agentSessions.deleteMessagePair).toHaveBeenCalledWith(
				session.toolType,
				'/project',
				'agent-1',
				'log-1',
				'test command',
				undefined,
				'test-session'
			);
			expect(getSession().aiTabs[0].logs).toEqual([]);
		});

		it('removes command from aiCommandHistory', async () => {
			const tab = createMockAITab({
				id: 'tab-1',
				logs: [
					{ id: 'log-1', source: 'user', text: '  hello world  ', timestamp: Date.now() },
				] as any,
			});
			const session = createMockSession({
				id: 'test-session',
				aiTabs: [tab],
				activeTabId: 'tab-1',
				aiCommandHistory: ['hello world', 'other command'],
				unifiedTabOrder: [{ type: 'ai', id: 'tab-1' }],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			await act(async () => {
				await result.current.handleDeleteLog('log-1');
			});

			const updated = getSession();
			expect((updated as any).aiCommandHistory).toEqual(['other command']);
		});
	});

	// ========================================================================
	// handleAtBottomChange - edge cases
	// ========================================================================

	describe('handleAtBottomChange edge cases', () => {
		it('preserves hasUnread when scrolled away from bottom', () => {
			const tab = createMockAITab({
				id: 'tab-1',
				isAtBottom: true,
				hasUnread: true,
			});
			const { result } = renderWithSession([tab]);
			act(() => {
				result.current.handleAtBottomChange(false);
			});

			const session = getSession();
			expect(session.aiTabs[0].isAtBottom).toBe(false);
			expect(session.aiTabs[0].hasUnread).toBe(true); // Preserved, not cleared
		});
	});

	// ========================================================================
	// handleCloseOtherTabs - with file tabs
	// ========================================================================

	describe('handleCloseOtherTabs with file tabs', () => {
		it('keeps active file tab and closes all others', () => {
			const aiTab1 = createMockAITab({ id: 'ai-1' });
			const aiTab2 = createMockAITab({ id: 'ai-2' });
			const fileTab1 = createMockFileTab({ id: 'file-1' });
			const fileTab2 = createMockFileTab({ id: 'file-2' });

			const session = createMockSession({
				id: 'test-session',
				aiTabs: [aiTab1, aiTab2],
				activeTabId: 'ai-1',
				filePreviewTabs: [fileTab1, fileTab2],
				activeFileTabId: 'file-1',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
					{ type: 'ai', id: 'ai-2' },
					{ type: 'file', id: 'file-2' },
				],
				closedTabHistory: [],
				unifiedClosedTabHistory: [],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseOtherTabs();
			});

			const updated = getSession();
			// Active file tab should remain; other file tab closed; AI tabs handled by closeTab logic
			expect(updated.filePreviewTabs.some((t) => t.id === 'file-1')).toBe(true);
			expect(updated.filePreviewTabs.some((t) => t.id === 'file-2')).toBe(false);
		});

		it('records closed browser tabs in unified history when keeping the active AI tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const browserTab = createMockBrowserTab({ id: 'browser-1', title: 'Docs' });

			const session = createMockSession({
				id: 'test-session',
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				browserTabs: [browserTab],
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'browser', id: 'browser-1' },
				],
				closedTabHistory: [],
				unifiedClosedTabHistory: [],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseOtherTabs();
			});

			const updated = getSession();
			expect(updated.browserTabs).toHaveLength(0);
			expect(updated.unifiedClosedTabHistory[0]).toMatchObject({
				type: 'browser',
				tab: expect.objectContaining({ id: 'browser-1', title: 'Docs' }),
			});
		});
	});

	// ========================================================================
	// handleCloseTabsLeft/Right - with file tabs
	// ========================================================================

	describe('handleCloseTabsLeft with file tabs', () => {
		it('closes file tabs left of active in unified order', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab1 = createMockFileTab({ id: 'file-1' });
			const fileTab2 = createMockFileTab({ id: 'file-2' });

			const session = createMockSession({
				id: 'test-session',
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				filePreviewTabs: [fileTab1, fileTab2],
				activeFileTabId: 'file-2',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
					{ type: 'file', id: 'file-2' },
				],
				closedTabHistory: [],
				unifiedClosedTabHistory: [],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseTabsLeft();
			});

			const updated = getSession();
			// ai-1 and file-1 should be closed (left of active file-2)
			expect(updated.filePreviewTabs.some((t) => t.id === 'file-1')).toBe(false);
			expect(updated.filePreviewTabs.some((t) => t.id === 'file-2')).toBe(true);
		});

		it('records browser tabs closed to the left in unified history', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const browserTab = createMockBrowserTab({ id: 'browser-1', title: 'Docs' });
			const fileTab = createMockFileTab({ id: 'file-1' });

			const session = createMockSession({
				id: 'test-session',
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				browserTabs: [browserTab],
				filePreviewTabs: [fileTab],
				activeFileTabId: 'file-1',
				unifiedTabOrder: [
					{ type: 'browser', id: 'browser-1' },
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
				],
				closedTabHistory: [],
				unifiedClosedTabHistory: [],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseTabsLeft();
			});

			const updated = getSession();
			expect(updated.browserTabs).toHaveLength(0);
			// Bulk close now records AI tabs into the unified history too (so they
			// are restorable via Cmd+Shift+T), so the browser entry is no longer
			// guaranteed to be first. Assert the history contains it regardless of order.
			expect(updated.unifiedClosedTabHistory).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						type: 'browser',
						tab: expect.objectContaining({ id: 'browser-1', title: 'Docs' }),
					}),
				])
			);
		});
	});

	describe('handleCloseTabsRight with file tabs', () => {
		it('closes file tabs right of active in unified order', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab1 = createMockFileTab({ id: 'file-1' });
			const fileTab2 = createMockFileTab({ id: 'file-2' });

			const session = createMockSession({
				id: 'test-session',
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				filePreviewTabs: [fileTab1, fileTab2],
				activeFileTabId: 'file-1',
				unifiedTabOrder: [
					{ type: 'file', id: 'file-1' },
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-2' },
				],
				closedTabHistory: [],
				unifiedClosedTabHistory: [],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseTabsRight();
			});

			const updated = getSession();
			// ai-1 and file-2 should be closed (right of active file-1)
			expect(updated.filePreviewTabs.some((t) => t.id === 'file-1')).toBe(true);
			expect(updated.filePreviewTabs.some((t) => t.id === 'file-2')).toBe(false);
		});

		it('records browser tabs closed to the right in unified history', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const browserTab = createMockBrowserTab({ id: 'browser-1', title: 'Docs' });
			const fileTab = createMockFileTab({ id: 'file-1' });

			const session = createMockSession({
				id: 'test-session',
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				browserTabs: [browserTab],
				filePreviewTabs: [fileTab],
				activeFileTabId: 'file-1',
				unifiedTabOrder: [
					{ type: 'file', id: 'file-1' },
					{ type: 'ai', id: 'ai-1' },
					{ type: 'browser', id: 'browser-1' },
				],
				closedTabHistory: [],
				unifiedClosedTabHistory: [],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleCloseTabsRight();
			});

			const updated = getSession();
			expect(updated.browserTabs).toHaveLength(0);
			expect(updated.unifiedClosedTabHistory[0]).toMatchObject({
				type: 'browser',
				tab: expect.objectContaining({ id: 'browser-1', title: 'Docs' }),
			});
		});
	});

	// ========================================================================
	// handleOpenFileTab - adjacent insertion
	// ========================================================================

	describe('handleOpenFileTab adjacent insertion', () => {
		it('inserts new file tab adjacent to active file tab in unified order', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({ id: 'file-1' });

			const session = createMockSession({
				id: 'test-session',
				aiTabs: [aiTab],
				activeTabId: 'ai-1',
				filePreviewTabs: [fileTab],
				activeFileTabId: 'file-1',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-1' },
				],
				closedTabHistory: [],
				unifiedClosedTabHistory: [],
			});
			useSessionStore.setState({
				sessions: [session],
				activeSessionId: 'test-session',
			});

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleOpenFileTab({
					path: '/test/new.ts',
					name: 'new.ts',
					content: 'new content',
				});
			});

			const updated = getSession();
			expect(updated.filePreviewTabs).toHaveLength(2);
			// New tab should be after file-1 in unified order
			const fileIndices = updated.unifiedTabOrder
				.map((ref, i) => (ref.type === 'file' ? i : -1))
				.filter((i) => i >= 0);
			expect(fileIndices).toHaveLength(2);
			// The new file tab should come right after file-1
			expect(fileIndices[1] - fileIndices[0]).toBe(1);
		});

		it('builds navigation history when using openInNewTab=false', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/test/old.ts',
				name: 'old',
				content: 'old content',
				navigationHistory: [{ path: '/test/old.ts', name: 'old', scrollTop: 0 }],
				navigationIndex: 0,
			});
			setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleOpenFileTab(
					{ path: '/test/new.ts', name: 'new.ts', content: 'new' },
					{ openInNewTab: false }
				);
			});

			const session = getSession();
			const tab = session.filePreviewTabs[0];
			expect(tab.navigationHistory?.length).toBeGreaterThan(1);
			expect(tab.navigationHistory?.[tab.navigationHistory.length - 1].path).toBe('/test/new.ts');
		});
	});

	// ========================================================================
	// handleNewAgentSession - settings defaults
	// ========================================================================

	describe('handleNewAgentSession settings', () => {
		it('applies defaultSaveToHistory and defaultShowThinking from settings', () => {
			const tab = createMockAITab({ id: 'tab-1' });
			setupSessionWithTabs([tab]);
			useSettingsStore.setState({
				defaultSaveToHistory: false,
				defaultShowThinking: 'on',
			} as any);

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleNewAgentSession();
			});

			const session = getSession();
			const newTab = session.aiTabs.find((t) => t.id !== 'tab-1');
			expect(newTab).toBeDefined();
			expect((newTab as any).saveToHistory).toBe(false);
			expect((newTab as any).showThinking).toBe('on');
		});
	});

	// ========================================================================
	// performTabClose (exposed for keyboard handler)
	// ========================================================================

	describe('performTabClose', () => {
		it('closes an AI tab and adds to history', () => {
			const tab1 = createMockAITab({ id: 'tab-1' });
			const tab2 = createMockAITab({ id: 'tab-2' });
			setupSessionWithTabs([tab1, tab2], [], 'tab-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.performTabClose('tab-1');
			});

			const session = getSession();
			expect(session.aiTabs).toHaveLength(1);
			expect(session.aiTabs[0].id).toBe('tab-2');
		});
	});

	// ========================================================================
	// Edge Cases
	// ========================================================================

	describe('edge cases', () => {
		it('handlers are no-ops when no active session', () => {
			const { result } = renderHook(() => useTabHandlers());

			// These should not throw
			act(() => {
				result.current.handleNewAgentSession();
				result.current.handleTabSelect('nonexistent');
				result.current.handleTabClose('nonexistent');
				result.current.handleNewTab();
				result.current.handleScrollPositionChange(100);
				result.current.handleAtBottomChange(true);
			});

			// No crash - state unchanged
			expect(useSessionStore.getState().sessions).toEqual([]);
		});

		it('handleOpenFileTab with openInNewTab=false replaces content in current file tab', () => {
			const aiTab = createMockAITab({ id: 'ai-1' });
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/test/old.ts',
				name: 'old',
				content: 'old content',
			});
			setupSessionWithTabs([aiTab], [fileTab], 'ai-1', 'file-1');

			const { result } = renderHook(() => useTabHandlers());
			act(() => {
				result.current.handleOpenFileTab(
					{
						path: '/test/new.ts',
						name: 'new.ts',
						content: 'new content',
					},
					{ openInNewTab: false }
				);
			});

			const session = getSession();
			expect(session.filePreviewTabs).toHaveLength(1);
			expect(session.filePreviewTabs[0].path).toBe('/test/new.ts');
			expect(session.filePreviewTabs[0].content).toBe('new content');
		});
	});
});

describe('useTerminalTabHandlers - handleCloseTerminalTab', () => {
	beforeEach(() => {
		useSessionStore.setState({ sessions: [], activeSessionId: '', groups: [] });
		useModalStore.setState({ modals: new Map() });
	});

	afterEach(() => {
		cleanup();
	});

	function setupTerminalSession() {
		const session = createMockSession({
			id: 'test-session',
			terminalTabs: [{ id: 'term-1', name: 'Terminal 1', shellType: 'zsh', pid: 1, cwd: '/' }],
			activeTerminalTabId: 'term-1',
			inputMode: 'terminal',
			unifiedTabOrder: [{ type: 'terminal' as const, id: 'term-1' }],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: 'test-session' });
	}

	it('closes the terminal tab immediately when the PTY is idle', async () => {
		setupTerminalSession();
		(window as any).maestro.process.isTerminalBusy = vi.fn().mockResolvedValue(false);
		const killSpy = vi.fn().mockResolvedValue(undefined);
		(window as any).maestro.process.kill = killSpy;

		const { result } = renderHook(() => useTerminalTabHandlers());
		await act(async () => {
			result.current.handleCloseTerminalTab('term-1');
			await Promise.resolve();
		});

		expect((window as any).maestro.process.isTerminalBusy).toHaveBeenCalledWith(
			'test-session-terminal-term-1'
		);
		const session = useSessionStore
			.getState()
			.sessions.find((s) => s.id === 'test-session') as Session;
		expect(session.terminalTabs).toHaveLength(0);
		expect(killSpy).toHaveBeenCalledWith('test-session-terminal-term-1');
	});

	it('opens a destructive confirm modal and only closes on confirm when the PTY is busy', async () => {
		setupTerminalSession();
		(window as any).maestro.process.isTerminalBusy = vi.fn().mockResolvedValue(true);
		const openModal = vi.spyOn(useModalStore.getState(), 'openModal');

		const { result } = renderHook(() => useTerminalTabHandlers());
		await act(async () => {
			result.current.handleCloseTerminalTab('term-1');
			await Promise.resolve();
		});

		expect(openModal).toHaveBeenCalledWith(
			'confirm',
			expect.objectContaining({ destructive: true })
		);
		// Tab still present until the user confirms.
		let session = useSessionStore
			.getState()
			.sessions.find((s) => s.id === 'test-session') as Session;
		expect(session.terminalTabs).toHaveLength(1);

		// Invoke onConfirm to perform the close.
		const [, modalData] = openModal.mock.calls[0];
		act(() => {
			(modalData as { onConfirm: () => void }).onConfirm();
		});
		session = useSessionStore.getState().sessions.find((s) => s.id === 'test-session') as Session;
		expect(session.terminalTabs).toHaveLength(0);
		openModal.mockRestore();
	});

	it('closes the tab if the busy IPC throws (defensive fallback)', async () => {
		setupTerminalSession();
		(window as any).maestro.process.isTerminalBusy = vi.fn().mockRejectedValue(new Error('boom'));

		const { result } = renderHook(() => useTerminalTabHandlers());
		await act(async () => {
			result.current.handleCloseTerminalTab('term-1');
			await Promise.resolve();
			await Promise.resolve();
		});

		const session = useSessionStore
			.getState()
			.sessions.find((s) => s.id === 'test-session') as Session;
		expect(session.terminalTabs).toHaveLength(0);
	});
});

// ============================================================================
// Mode parity (docs/parity/agent-ux-parity.md, Tab bar): a local, an SSH, and a hosted
// agent's tab strip answers New tab, Close, and Star the same way. Only the transport
// differs: a hosted agent's action also reaches its host (`federation.act`).
// ============================================================================

describe('mode parity: tab bar actions', () => {
	const maestro = window.maestro as unknown as Record<string, unknown>;
	const federationAct = vi.fn();

	beforeEach(() => {
		vi.clearAllMocks();
		useModalStore.setState({ modals: new Map() });
		useSettingsStore.setState({
			defaultSaveToHistory: true,
			defaultShowThinking: undefined,
			federationHostedAgents: true,
		} as any);
		const { peer } = replacePeerAgents(
			createMirroredPeer({ peerId: 'box', remoteId: 'r1', name: 'Box' }),
			[
				{
					id: 'h1',
					name: 'Docs',
					toolType: 'claude-code',
					aiTabs: [{ id: 'tab-1' }, { id: 'tab-2' }],
				},
			],
			[],
			1
		);
		usePeerMirrorStore.getState().hydrate([{ ...peer, connection: 'connected' }]);
		federationAct.mockReset();
		federationAct.mockImplementation(
			async (_peer: string, _agent: string, action: { kind: string }) =>
				action.kind === 'new-tab'
					? { ok: true, result: { kind: 'new-tab', tabId: 'tab-new' } }
					: { ok: true, result: { kind: action.kind } }
		);
		maestro.federation = { act: federationAct };
		if (!(window.maestro.agentSessions as any).setSessionStarred) {
			(window.maestro.agentSessions as any).setSessionStarred = vi
				.fn()
				.mockResolvedValue(undefined);
		}
	});

	afterEach(() => {
		cleanup();
		delete maestro.federation;
		usePeerMirrorStore.setState({ peers: {} } as any);
		useSettingsStore.setState({ federationHostedAgents: false } as any);
	});

	function mount(mode: (typeof AGENT_MODES)[number]) {
		const tabs = [
			createMockAITab({ id: 'tab-1', agentSessionId: 'agent-1' }),
			createMockAITab({ id: 'tab-2', agentSessionId: 'agent-2' }),
		];
		const session = createModeSession(mode, {
			id: 'test-session',
			aiTabs: tabs,
			activeTabId: 'tab-1',
			filePreviewTabs: [],
			activeFileTabId: null,
			unifiedTabOrder: tabs.map((t) => ({ type: 'ai' as const, id: t.id })),
			closedTabHistory: [],
			unifiedClosedTabHistory: [],
		});
		useSessionStore.setState({ sessions: [session], activeSessionId: session.id });
		return renderHook(() => useTabHandlers());
	}

	async function newTabOutcome(mode: (typeof AGENT_MODES)[number]) {
		const { result, unmount } = mount(mode);
		await act(async () => {
			result.current.handleNewTab();
		});
		const session = getSession();
		const added = session.aiTabs.find((t) => t.id !== 'tab-1' && t.id !== 'tab-2');
		const order = session.unifiedTabOrder ?? [];
		unmount();
		return {
			tabCount: session.aiTabs.length,
			addedIsActive: !!added && session.activeTabId === added.id,
			addedIsLastInStrip: !!added && order[order.length - 1]?.id === added.id,
			addedName: added?.name ?? null,
			addedLogs: added?.logs.length,
			addedState: added?.state,
			addedStarred: !!added?.starred,
			// Parity round 3, N2: the per-tab composer defaults a new tab starts with.
			addedSaveToHistory: added?.saveToHistory,
			addedShowThinking: added?.showThinking,
			addedReadOnly: added?.readOnlyMode,
			addedModel: added?.customModel,
			addedEffort: added?.customEffort,
		};
	}

	it('New tab adds one empty tab at the end of the strip and shows it, in every mode', async () => {
		const outcomes = [];
		for (const mode of AGENT_MODES) outcomes.push(await newTabOutcome(mode));
		expect(outcomes[0]).toEqual({
			tabCount: 3,
			addedIsActive: true,
			addedIsLastInStrip: true,
			addedName: null,
			addedLogs: 0,
			addedState: 'idle',
			addedStarred: false,
			addedSaveToHistory: true,
			addedShowThinking: 'off',
			addedReadOnly: undefined,
			addedModel: undefined,
			addedEffort: undefined,
		});
		expect(outcomes[1]).toEqual(outcomes[0]);
		expect(outcomes[2]).toEqual(outcomes[0]);
		// Transport only: the hosted tab was made by its host, which holds the same defaults.
		expect(federationAct.mock.calls.map(([, , action]) => action)).toEqual([
			{ kind: 'new-tab' },
			{
				kind: 'update-tab',
				tabId: 'tab-new',
				patch: { saveToHistory: true, thinking: 'off' },
			},
		]);
	});

	// Parity round 3, N2: a new tab follows the user's own defaults in every mode, so a hosted
	// tab never starts with Save to History off when a local one starts with it on.
	it("New tab starts with the user's Save to History and thinking defaults, in every mode", async () => {
		useSettingsStore.setState({
			defaultSaveToHistory: false,
			defaultShowThinking: 'sticky',
		} as any);
		try {
			const outcomes = [];
			for (const mode of AGENT_MODES) outcomes.push(await newTabOutcome(mode));
			expect(outcomes[0]).toMatchObject({ addedSaveToHistory: false, addedShowThinking: 'sticky' });
			expect(outcomes[1]).toEqual(outcomes[0]);
			expect(outcomes[2]).toEqual(outcomes[0]);
			expect(federationAct).toHaveBeenCalledWith({ remoteId: 'r1' }, 'h1', {
				kind: 'update-tab',
				tabId: 'tab-new',
				patch: { saveToHistory: false, thinking: 'sticky' },
			});
		} finally {
			useSettingsStore.setState({ defaultSaveToHistory: true, defaultShowThinking: 'off' } as any);
		}
	});

	it('Close and Star change the strip the same way in every mode', () => {
		const outcomes = AGENT_MODES.map((mode) => {
			const { result, unmount } = mount(mode);
			act(() => {
				result.current.handleTabStar('tab-2', true);
			});
			act(() => {
				result.current.handleTabClose('tab-1');
			});
			const session = getSession();
			unmount();
			return {
				tabs: session.aiTabs.map((t) => ({ id: t.id, starred: !!t.starred })),
				activeTabId: session.activeTabId,
				order: (session.unifiedTabOrder ?? []).map((ref) => ref.id),
			};
		});
		expect(outcomes[0]).toEqual({
			tabs: [{ id: 'tab-2', starred: true }],
			activeTabId: 'tab-2',
			order: ['tab-2'],
		});
		expect(outcomes[1]).toEqual(outcomes[0]);
		expect(outcomes[2]).toEqual(outcomes[0]);
		// Transport only: the hosted agent's host hears both actions; local and SSH send nothing.
		expect(federationAct.mock.calls.map((call) => call[2])).toEqual([
			{ kind: 'star-tab', tabId: 'tab-2', starred: true },
			{ kind: 'close-tab', tabId: 'tab-1' },
		]);
	});
});
