import { renderHook, act, cleanup, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	useFilePreviewTabHandlers,
	isFilePreviewTabDehydrated,
	resetFilePreviewTabCacheState,
	getFilePreviewTabLruSize,
	MAX_RESIDENT_INACTIVE_FILE_TABS,
	MAX_RESIDENT_FILE_TAB_CONTENT_BYTES,
} from '../../../../../renderer/hooks/tabs/internal/useFilePreviewTabHandlers';
import { applyUnifiedTabClosures } from '../../../../../renderer/hooks/tabs/internal/unifiedCloseHelpers';
import { snoozeTab, wakeSnoozedTab } from '../../../../../renderer/utils/snoozeHelpers';
import { isFileTabLoadBlocked } from '../../../../../renderer/components/MainPanel/FileTabLoadStateView';
import type { FilePreviewTab } from '../../../../../renderer/types';
import { useModalStore } from '../../../../../renderer/stores/modalStore';
import { useSessionStore } from '../../../../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../../../../renderer/stores/settingsStore';
import { useMediaPlaybackStore } from '../../../../../renderer/stores/mediaPlaybackStore';
import { useUIStore } from '../../../../../renderer/stores/uiStore';
import { reopenUnifiedClosedTab } from '../../../../../renderer/utils/tabHelpers';
import { recordJourney } from '../../../../../renderer/services/userJourney';
import { isWebDesktop } from '../../../../../renderer/utils/runtimeContext';
import {
	createMockAITab,
	createMockBrowserTab,
	createMockFileTab,
	getSession,
	resetTabHandlerStores,
	setupSession,
} from './testUtils';

vi.mock('../../../../../renderer/services/userJourney', () => ({
	recordJourney: vi.fn(),
}));

vi.mock('../../../../../renderer/utils/runtimeContext', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../../renderer/utils/runtimeContext')>()),
	isWebDesktop: vi.fn(() => false),
}));

describe('useFilePreviewTabHandlers', () => {
	beforeEach(() => {
		vi.mocked(recordJourney).mockClear();
		vi.mocked(isWebDesktop).mockReturnValue(false);
		resetTabHandlerStores();
		resetFilePreviewTabCacheState();
		useMediaPlaybackStore.setState({
			items: [],
			activeItemId: null,
			history: [],
			playing: false,
			dismissed: false,
			pendingAutoplay: false,
			resumeTimes: {},
		});
	});

	afterEach(() => {
		cleanup();
	});

	// -----------------------------------------------------------------------
	// Narrow-viewport drawer
	// -----------------------------------------------------------------------
	describe('narrow-viewport right drawer', () => {
		// On a phone the Files panel covers the whole screen, so opening a file
		// from it has to dismiss it. The transition-keyed effect in App.tsx cannot
		// do this alone: the two cases below move none of the active-tab ids it
		// watches, so it sees nothing happen and the file opens behind the tree.
		const originalWidth = window.innerWidth;
		const setViewportWidth = (width: number) => {
			Object.defineProperty(window, 'innerWidth', {
				configurable: true,
				writable: true,
				value: width,
			});
		};

		afterEach(() => {
			setViewportWidth(originalWidth);
		});

		it('closes the drawer when a file is opened', () => {
			setViewportWidth(390);
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			useUIStore.getState().setRightPanelOpen(true);
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({ path: '/p/a.md', name: 'a.md', content: '# a' });
			});

			expect(useUIStore.getState().rightPanelOpen).toBe(false);
		});

		it('closes the drawer when the file is ALREADY the active tab', () => {
			// The reported bug: long-press a file already open, tap Preview, and
			// nothing moves - so the effect keyed on activeFileTabId never fires
			// and the drawer stays over the preview.
			setViewportWidth(390);
			const existing = createMockFileTab({ id: 'file-1', path: '/p/a.md', name: 'a.md' });
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [existing],
				activeFileTabId: 'file-1',
			});
			const { result } = renderHook(() => useFilePreviewTabHandlers());
			const before = getSession().activeFileTabId;
			useUIStore.getState().setRightPanelOpen(true);

			act(() => {
				result.current.handleOpenFileTab({ path: '/p/a.md', name: 'a.md', content: '# a' });
			});

			// The active tab genuinely did not move - that is the whole problem.
			expect(getSession().activeFileTabId).toBe(before);
			expect(useUIStore.getState().rightPanelOpen).toBe(false);
		});

		it('closes the drawer for media, which never becomes a tab at all', () => {
			setViewportWidth(390);
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			useUIStore.getState().setRightPanelOpen(true);
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({
					path: '/files/podcast.mp3',
					name: 'podcast.mp3',
					content: 'maestro-media://stream/tok3n/2f66696c65732f612e6d7033',
				});
			});

			expect(getSession().filePreviewTabs).toHaveLength(0);
			expect(useUIStore.getState().rightPanelOpen).toBe(false);
		});

		it('leaves the drawer alone for a background open', () => {
			// `activate: false` is the CLI / web `--background` path: it changes
			// nothing on screen by definition, so it must not move the drawer.
			setViewportWidth(390);
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			useUIStore.getState().setRightPanelOpen(true);
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab(
					{ path: '/p/a.md', name: 'a.md', content: '# a' },
					{ activate: false }
				);
			});

			expect(useUIStore.getState().rightPanelOpen).toBe(true);
		});

		it('leaves the Right Bar open on a wide viewport', () => {
			setViewportWidth(1440);
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			useUIStore.getState().setRightPanelOpen(true);
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({ path: '/p/a.md', name: 'a.md', content: '# a' });
			});

			expect(useUIStore.getState().rightPanelOpen).toBe(true);
		});
	});

	describe('media diversion', () => {
		// Media is not a document. It never gets a tab, a main panel view, or any
		// other placement: opening an audio or video file hands it to the floating
		// player and nothing else.
		const STREAM = 'maestro-media://stream/tok3n/2f66696c65732f612e6d7033';

		it('opens a media file in the player without creating a tab', () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({
					path: '/files/podcast.mp3',
					name: 'podcast.mp3',
					content: STREAM,
				});
			});

			const session = getSession();
			expect(session.filePreviewTabs).toHaveLength(0);
			expect(session.activeFileTabId).toBeFalsy();
			expect(session.unifiedTabOrder.map((ref) => ref.type)).toEqual(['ai']);

			const media = useMediaPlaybackStore.getState();
			expect(media.items).toHaveLength(1);
			expect(media.items[0]).toMatchObject({
				path: '/files/podcast.mp3',
				name: 'podcast.mp3',
				kind: 'audio',
			});
			expect(media.pendingAutoplay).toBe(true);
		});

		it('queues a second file instead of taking the player over', () => {
			// Queueing an mp4 behind a playing mp3 must leave the mp3 loaded and
			// audible - the whole point of "Add to Play Queue".
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({
					path: '/files/podcast.mp3',
					name: 'podcast.mp3',
					content: STREAM,
				});
			});
			act(() => {
				useMediaPlaybackStore.getState().consumeAutoplay();
				useMediaPlaybackStore.getState().setPlaying(true);
			});
			const playingId = useMediaPlaybackStore.getState().activeItemId;

			act(() => {
				result.current.handleOpenFileTab(
					{ path: '/files/clip.mp4', name: 'clip.mp4', content: STREAM },
					{ mediaMode: 'queue' }
				);
			});

			const media = useMediaPlaybackStore.getState();
			expect(media.items).toHaveLength(2);
			expect(media.activeItemId).toBe(playingId);
			expect(media.playing).toBe(true);
			expect(media.pendingAutoplay).toBe(false);
		});

		it('queues without playing even when the loaded track is paused', () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({
					path: '/files/podcast.mp3',
					name: 'podcast.mp3',
					content: STREAM,
				});
			});
			act(() => {
				useMediaPlaybackStore.getState().consumeAutoplay();
				useMediaPlaybackStore.getState().setPlaying(false);
			});
			const pausedId = useMediaPlaybackStore.getState().activeItemId;

			act(() => {
				result.current.handleOpenFileTab(
					{ path: '/files/clip.mp4', name: 'clip.mp4', content: STREAM },
					{ mediaMode: 'queue' }
				);
			});

			const media = useMediaPlaybackStore.getState();
			expect(media.activeItemId).toBe(pausedId);
			expect(media.pendingAutoplay).toBe(false);
			expect(media.playing).toBe(false);
		});

		it('stamps the owning agent, so the player says where the file came from', () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({
					path: '/files/clip.mp4',
					name: 'clip.mp4',
					content: STREAM,
				});
			});

			const item = useMediaPlaybackStore.getState().items[0];
			expect(item.kind).toBe('video');
			expect(item.sessionId).toBe(getSession().id);
			expect(item.sessionName).toBe(getSession().name);
		});

		it('still opens a tab for remote media, which has no playable stream', () => {
			// Only local files get a maestro-media:// URL, so a remote .mp3 keeps the
			// binary "download and open externally" preview.
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({
					path: '/files/podcast.mp3',
					name: 'podcast.mp3',
					content: '<binary>',
					sshRemoteId: 'remote-1',
				});
			});

			expect(getSession().filePreviewTabs).toHaveLength(1);
			expect(useMediaPlaybackStore.getState().items).toHaveLength(0);
		});
	});

	it('opens a new file tab next to the active tab', () => {
		setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleOpenFileTab({
				path: '/repo/src/app.ts',
				name: 'app.ts',
				content: 'content',
				lastModified: 55,
			});
		});

		const session = getSession();
		expect(session.filePreviewTabs[0]).toMatchObject({
			path: '/repo/src/app.ts',
			name: 'app',
			extension: '.ts',
			content: 'content',
			lastModified: 55,
		});
		expect(session.activeFileTabId).toBe(session.filePreviewTabs[0].id);
		expect(session.unifiedTabOrder.map((ref) => ref.type)).toEqual(['ai', 'file']);
	});

	// Opening a file must take over the panel; a stale activeGroupId would keep the
	// tiled group winning the render precedence so the file never shows / gets focus.
	it('leaves an active tiled group when opening a new file tab (double-click default)', () => {
		setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })], activeGroupId: 'group-1' });
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleOpenFileTab({ path: '/repo/b.ts', name: 'b.ts', content: 'b' });
		});

		expect(getSession().activeGroupId).toBeNull();
		expect(getSession().activeFileTabId).toBe(getSession().filePreviewTabs[0].id);
	});

	it('leaves an active tiled group when re-opening an existing file tab by path', () => {
		const existing = createMockFileTab({ id: 'file-1', path: '/repo/a.ts', name: 'a' });
		setupSession({ filePreviewTabs: [existing], activeGroupId: 'group-1' });
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleOpenFileTab({ path: '/repo/a.ts', name: 'a.ts', content: 'a2' });
		});

		expect(getSession().activeGroupId).toBeNull();
		expect(getSession().activeFileTabId).toBe('file-1');
	});

	// A file already open but tiled INSIDE a group has no standalone chip (it lives
	// only as a leaf in the group layout). Re-opening it (e.g. double-clicking it in
	// the file explorer) must activate its group and focus that pane, NOT clear
	// activeGroupId - otherwise focus is stranded and nothing appears to happen.
	it('focuses the group pane when re-opening a file already tiled into a group', () => {
		const tiled = createMockFileTab({ id: 'file-1', path: '/repo/a.ts', name: 'a' });
		setupSession({
			filePreviewTabs: [tiled],
			activeGroupId: null,
			activeTabId: 'ai-1',
			// The file lives only inside the group; its standalone ref is not in the order.
			unifiedTabOrder: [
				{ type: 'ai', id: 'ai-1' },
				{ type: 'group', id: 'g1' },
			],
			tabGroups: [
				{
					id: 'g1',
					name: 'Group',
					createdAt: 0,
					focusedPaneId: 'leaf-ai',
					layout: {
						kind: 'split',
						id: 'split-1',
						direction: 'row',
						sizes: [0.5, 0.5],
						children: [
							{ kind: 'leaf', id: 'leaf-ai', tab: { type: 'ai', id: 'ai-1' } },
							{ kind: 'leaf', id: 'leaf-file', tab: { type: 'file', id: 'file-1' } },
						],
					},
				},
			] as never,
		});
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleOpenFileTab({ path: '/repo/a.ts', name: 'a.ts', content: 'a2' });
		});

		const s = getSession();
		// Group is activated and its focused pane points at the file's leaf.
		expect(s.activeGroupId).toBe('g1');
		expect(s.tabGroups[0].focusedPaneId).toBe('leaf-file');
		expect(s.activeFileTabId).toBe('file-1');
		expect(s.inputMode).toBe('ai');
		// The file must NOT be resurrected as a standalone ref in the strip order.
		expect(s.unifiedTabOrder.some((ref) => ref.type === 'file' && ref.id === 'file-1')).toBe(false);
		// Content is still refreshed on the tiled tab.
		expect(s.filePreviewTabs.find((t) => t.id === 'file-1')?.content).toBe('a2');
	});

	it('leaves an active tiled group when replacing the current file tab in place', () => {
		const existing = createMockFileTab({ id: 'file-1', path: '/repo/a.ts', name: 'a' });
		setupSession({
			filePreviewTabs: [existing],
			activeFileTabId: 'file-1',
			activeGroupId: 'group-1',
		});
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleOpenFileTab(
				{ path: '/repo/c.ts', name: 'c.ts', content: 'c' },
				{ openInNewTab: false }
			);
		});

		expect(getSession().activeGroupId).toBeNull();
	});

	it('leaves an active tiled group when creating a new untitled file tab', () => {
		setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })], activeGroupId: 'group-1' });
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleNewFileTab();
		});

		expect(getSession().activeGroupId).toBeNull();
		expect(getSession().activeFileTabId).toBe(getSession().filePreviewTabs[0].id);
	});

	it('clears the active browser tab when opening a new file tab', () => {
		setupSession({
			browserTabs: [createMockBrowserTab({ id: 'browser-1' })],
			activeBrowserTabId: 'browser-1',
		});
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleOpenFileTab({
				path: '/repo/src/app.ts',
				name: 'app.ts',
				content: 'content',
			});
		});

		const session = getSession();
		expect(session.activeBrowserTabId).toBeNull();
		expect(session.activeFileTabId).toBe(session.filePreviewTabs[0].id);
		expect(session.inputMode).toBe('ai');
	});

	it('clears the active browser tab when re-opening an existing file tab', () => {
		const fileTab = createMockFileTab({ id: 'file-1', path: '/repo/src/app.ts' });
		setupSession({
			filePreviewTabs: [fileTab],
			browserTabs: [createMockBrowserTab({ id: 'browser-1' })],
			activeBrowserTabId: 'browser-1',
		});
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleOpenFileTab({
				path: '/repo/src/app.ts',
				name: 'app.ts',
				content: 'new',
			});
		});

		const session = getSession();
		expect(session.activeBrowserTabId).toBeNull();
		expect(session.activeFileTabId).toBe('file-1');
		expect(session.inputMode).toBe('ai');
	});

	it('clears the active browser tab when replacing the current file tab in place', () => {
		const fileTab = createMockFileTab({ id: 'file-1', path: '/repo/b.ts', name: 'b' });
		setupSession({
			filePreviewTabs: [fileTab],
			activeFileTabId: 'file-1',
			browserTabs: [createMockBrowserTab({ id: 'browser-1' })],
			activeBrowserTabId: 'browser-1',
		});
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleOpenFileTab(
				{ path: '/repo/d.ts', name: 'd.ts', content: 'd' },
				{ openInNewTab: false }
			);
		});

		const session = getSession();
		expect(session.activeBrowserTabId).toBeNull();
		expect(session.activeFileTabId).toBe('file-1');
		expect(session.filePreviewTabs[0].path).toBe('/repo/d.ts');
		expect(session.inputMode).toBe('ai');
	});

	it('updates and selects an existing file tab by path', () => {
		const fileTab = createMockFileTab({
			id: 'file-1',
			path: '/repo/src/app.ts',
			content: 'old',
			isLoading: true,
			loadRequestId: 'load-1',
		});
		setupSession({ filePreviewTabs: [fileTab] });
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleOpenFileTab({
				path: '/repo/src/app.ts',
				name: 'app.ts',
				content: 'new',
				lastModified: 99,
			});
		});

		expect(getSession().filePreviewTabs[0]).toMatchObject({
			content: 'new',
			lastModified: 99,
			isLoading: false,
			loadRequestId: undefined,
		});
		expect(getSession().activeFileTabId).toBe('file-1');
	});

	it('replaces the active file tab and truncates forward history', () => {
		const fileTab = createMockFileTab({
			id: 'file-1',
			path: '/repo/b.ts',
			name: 'b',
			navigationHistory: [
				{ path: '/repo/a.ts', name: 'a', scrollTop: 1 },
				{ path: '/repo/b.ts', name: 'b', scrollTop: 2 },
				{ path: '/repo/c.ts', name: 'c', scrollTop: 3 },
			],
			navigationIndex: 1,
		});
		setupSession({ filePreviewTabs: [fileTab], activeFileTabId: 'file-1' });
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleOpenFileTab(
				{ path: '/repo/d.ts', name: 'd.ts', content: 'd' },
				{ openInNewTab: false }
			);
		});

		expect(getSession().filePreviewTabs[0]).toMatchObject({
			path: '/repo/d.ts',
			name: 'd',
			navigationIndex: 2,
		});
		expect(getSession().filePreviewTabs[0].navigationHistory).toEqual([
			{ path: '/repo/a.ts', name: 'a', scrollTop: 1 },
			{ path: '/repo/b.ts', name: 'b', scrollTop: 2 },
			{ path: '/repo/d.ts', name: 'd', scrollTop: 0 },
		]);
	});

	it('confirms before closing an edited file tab and cancels a loading read on confirm', () => {
		const fileTab = createMockFileTab({
			id: 'file-1',
			name: 'app',
			extension: '.ts',
			editContent: 'dirty',
			isLoading: true,
			loadRequestId: 'load-1',
		});
		setupSession({ filePreviewTabs: [fileTab], activeFileTabId: 'file-1' });
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		act(() => {
			result.current.handleCloseFileTab('file-1');
		});

		const modal = useModalStore.getState().modals.get('confirm');
		expect(modal?.data?.message).toContain('has unsaved changes');

		act(() => {
			modal?.data?.onConfirm();
		});

		expect(window.maestro.fs.cancelReadFile).toHaveBeenCalledWith('load-1');
		expect(getSession().filePreviewTabs).toHaveLength(0);
	});

	it('auto-refreshes stale file content on selection when enabled', async () => {
		const fileTab = createMockFileTab({
			id: 'file-1',
			path: '/repo/app.ts',
			content: 'old',
			lastModified: 1,
		});
		setupSession({ filePreviewTabs: [fileTab] });
		useSettingsStore.setState({ fileTabAutoRefreshEnabled: true } as any);
		vi.mocked(window.maestro.fs.stat).mockResolvedValue({
			modifiedAt: new Date(5000).toISOString(),
		} as any);
		vi.mocked(window.maestro.fs.readFile).mockResolvedValue('fresh');
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		await act(async () => {
			await result.current.handleSelectFileTab('file-1');
		});

		expect(window.maestro.fs.readFile).toHaveBeenCalledWith('/repo/app.ts', undefined);
		expect(getSession().activeFileTabId).toBe('file-1');
		expect(getSession().filePreviewTabs[0].content).toBe('fresh');
	});

	it('navigates to an arbitrary file history index using the current SSH remote', async () => {
		const fileTab = createMockFileTab({
			id: 'file-1',
			sshRemoteId: 'remote-1',
			navigationHistory: [
				{ path: '/repo/a.ts', name: 'a', scrollTop: 1 },
				{ path: '/repo/b.ts', name: 'b', scrollTop: 2 },
			],
			navigationIndex: 0,
		});
		setupSession({ filePreviewTabs: [fileTab], activeFileTabId: 'file-1' });
		vi.mocked(window.maestro.fs.readFile).mockResolvedValue('b-content');
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		await act(async () => {
			await result.current.handleFileTabNavigateToIndex(1);
		});

		expect(window.maestro.fs.readFile).toHaveBeenCalledWith('/repo/b.ts', 'remote-1');
		expect(getSession().filePreviewTabs[0]).toMatchObject({
			path: '/repo/b.ts',
			content: 'b-content',
			scrollTop: 2,
			navigationIndex: 1,
		});
	});

	// The extension picks the renderer. Following a link from a markdown page to a
	// text file and going back must render the markdown again, not as plain text.
	it('restores the entry extension when navigating back to a different file type', async () => {
		const fileTab = createMockFileTab({
			id: 'file-1',
			path: '/repo/notes.txt',
			name: 'notes',
			extension: '.txt',
			navigationHistory: [
				{ path: '/repo/README.md', name: 'README', scrollTop: 0 },
				{ path: '/repo/notes.txt', name: 'notes', scrollTop: 0 },
			],
			navigationIndex: 1,
		});
		setupSession({ filePreviewTabs: [fileTab], activeFileTabId: 'file-1' });
		vi.mocked(window.maestro.fs.readFile).mockResolvedValue('# Readme');
		const { result } = renderHook(() => useFilePreviewTabHandlers());

		await act(async () => {
			await result.current.handleFileTabNavigateBack();
		});

		expect(getSession().filePreviewTabs[0]).toMatchObject({
			path: '/repo/README.md',
			name: 'README',
			extension: '.md',
			navigationIndex: 0,
		});
	});

	// A tiled file pane is not the active file tab (focusing a pane does not set
	// activeFileTabId), so back / forward / breadcrumb-jump all take an explicit tab
	// id. Without it a pane would navigate whichever other file tab was active.
	describe('navigation addressed by tab id', () => {
		const withTwoFileTabs = () => {
			const history = [
				{ path: '/repo/a.ts', name: 'a' },
				{ path: '/repo/b.ts', name: 'b' },
				{ path: '/repo/c.ts', name: 'c' },
			];
			setupSession({
				filePreviewTabs: [
					createMockFileTab({ id: 'active-tab', navigationHistory: history, navigationIndex: 0 }),
					createMockFileTab({ id: 'pane-tab', navigationHistory: history, navigationIndex: 1 }),
				],
				activeFileTabId: 'active-tab',
			});
			vi.mocked(window.maestro.fs.readFile).mockResolvedValue('loaded');
		};

		it('navigates back on the addressed tab, leaving the active one alone', async () => {
			withTwoFileTabs();
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				await result.current.handleFileTabNavigateBack('pane-tab');
			});

			expect(getSession().filePreviewTabs[1]).toMatchObject({
				path: '/repo/a.ts',
				navigationIndex: 0,
			});
			expect(getSession().filePreviewTabs[0].navigationIndex).toBe(0);
		});

		it('navigates forward on the addressed tab', async () => {
			withTwoFileTabs();
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				await result.current.handleFileTabNavigateForward('pane-tab');
			});

			expect(getSession().filePreviewTabs[1]).toMatchObject({
				path: '/repo/c.ts',
				navigationIndex: 2,
			});
		});

		it('still defaults to the active file tab when no id is given', async () => {
			withTwoFileTabs();
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				await result.current.handleFileTabNavigateForward();
			});

			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				navigationIndex: 1,
			});
			expect(getSession().filePreviewTabs[1].navigationIndex).toBe(1);
		});

		it('does nothing at either end of the history', async () => {
			withTwoFileTabs();
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				// active-tab sits at index 0 (no back), pane-tab walked to the end below.
				await result.current.handleFileTabNavigateBack('active-tab');
				await result.current.handleFileTabNavigateToIndex(2, 'pane-tab');
				await result.current.handleFileTabNavigateForward('pane-tab');
			});

			expect(getSession().filePreviewTabs[0].navigationIndex).toBe(0);
			expect(getSession().filePreviewTabs[1].navigationIndex).toBe(2);
		});
	});

	// -----------------------------------------------------------------------
	// Unsaved edits belong to ONE file
	// -----------------------------------------------------------------------
	// A draft rode along when the tab moved to another file, so Back followed by
	// Cmd+S wrote the first file's text over the second. A move to a different file
	// now asks first, as closing the tab does, and drops the draft once agreed.
	describe('navigation with unsaved edits', () => {
		const history = [
			{ path: '/repo/a.ts', name: 'a', scrollTop: 3 },
			{ path: '/repo/b.ts', name: 'b', scrollTop: 0 },
		];

		/** A tab on b.ts holding a draft typed for b.ts, one step ahead of a.ts in its history. */
		const draftOnB = (overrides: Partial<FilePreviewTab> = {}) =>
			createMockFileTab({
				id: 'file-1',
				path: '/repo/b.ts',
				name: 'b',
				extension: '.ts',
				content: 'b on disk',
				editContent: 'b edited',
				editContentPath: '/repo/b.ts',
				navigationHistory: history,
				navigationIndex: 1,
				...overrides,
			});

		const setupDraftOnB = (overrides: Partial<FilePreviewTab> = {}) => {
			setupSession({ filePreviewTabs: [draftOnB(overrides)], activeFileTabId: 'file-1' });
			vi.mocked(window.maestro.fs.readFile).mockResolvedValue('a on disk');
		};

		const confirmOpen = () => useModalStore.getState().isOpen('confirm');
		const confirmData = () => useModalStore.getState().getData('confirm');

		/** Answer the open prompt with "yes", then let the move (it reads the file first) settle. */
		const confirmAndSettle = async () => {
			const prompt = confirmData();
			await act(async () => {
				prompt?.onConfirm();
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
		};

		it('asks before moving to another file and changes nothing until the user answers', async () => {
			setupDraftOnB();
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				await result.current.handleFileTabNavigateBack();
			});

			expect(confirmData()?.message).toBe(
				'"b.ts" has unsaved changes. Are you sure you want to open "a.ts" here? The changes will be discarded.'
			);
			expect(window.maestro.fs.readFile).not.toHaveBeenCalled();
			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				content: 'b on disk',
				editContent: 'b edited',
				editContentPath: '/repo/b.ts',
				navigationIndex: 1,
			});
		});

		it('leaves the tab and its edits alone when the user declines', async () => {
			setupDraftOnB();
			const { result } = renderHook(() => useFilePreviewTabHandlers());
			await act(async () => {
				await result.current.handleFileTabNavigateBack();
			});

			// Cancel closes the prompt without ever calling its onConfirm.
			act(() => {
				useModalStore.getState().closeModal('confirm');
			});

			expect(window.maestro.fs.readFile).not.toHaveBeenCalled();
			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				editContent: 'b edited',
				navigationIndex: 1,
			});
		});

		it('moves to the other file and drops the edits once the user agrees', async () => {
			setupDraftOnB();
			const { result } = renderHook(() => useFilePreviewTabHandlers());
			await act(async () => {
				await result.current.handleFileTabNavigateBack();
			});

			await confirmAndSettle();

			expect(window.maestro.fs.readFile).toHaveBeenCalledWith('/repo/a.ts', undefined);
			const tab = getSession().filePreviewTabs[0];
			expect(tab).toMatchObject({
				path: '/repo/a.ts',
				name: 'a',
				content: 'a on disk',
				scrollTop: 3,
				navigationIndex: 0,
			});
			// The draft stays behind: nothing is left to be saved over a.ts.
			expect(tab.editContent).toBeUndefined();
			expect(tab.editContentPath).toBeUndefined();
		});

		it('shows the file as it is on disk when going forward after agreeing, with nothing to ask', async () => {
			setupDraftOnB();
			const { result } = renderHook(() => useFilePreviewTabHandlers());
			await act(async () => {
				await result.current.handleFileTabNavigateBack();
			});
			await confirmAndSettle();
			act(() => {
				useModalStore.getState().closeModal('confirm');
			});
			vi.mocked(window.maestro.fs.readFile).mockResolvedValue('b on disk, as saved');

			// Forward to b.ts: the edits were dropped, so there is nothing to ask about
			// and b.ts comes from disk, not from the draft.
			await act(async () => {
				await result.current.handleFileTabNavigateForward();
			});

			expect(confirmOpen()).toBe(false);
			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				content: 'b on disk, as saved',
				navigationIndex: 1,
			});
			expect(getSession().filePreviewTabs[0].editContent).toBeUndefined();
		});

		it('asks on Forward and on a breadcrumb jump as well', async () => {
			const three = [
				{ path: '/repo/a.ts', name: 'a' },
				{ path: '/repo/b.ts', name: 'b' },
				{ path: '/repo/c.ts', name: 'c' },
			];
			setupDraftOnB({ navigationHistory: three, navigationIndex: 1 });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				await result.current.handleFileTabNavigateForward();
			});
			expect(confirmData()?.message).toContain('open "c.ts" here');

			act(() => {
				useModalStore.getState().closeModal('confirm');
			});
			await act(async () => {
				await result.current.handleFileTabNavigateToIndex(0);
			});
			expect(confirmData()?.message).toContain('open "a.ts" here');
			expect(window.maestro.fs.readFile).not.toHaveBeenCalled();
		});

		it('moves straight away when the tab holds no unsaved edits', async () => {
			setupDraftOnB({ editContent: undefined, editContentPath: undefined });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				await result.current.handleFileTabNavigateBack();
			});

			expect(confirmOpen()).toBe(false);
			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/a.ts',
				content: 'a on disk',
				navigationIndex: 0,
			});
		});

		it('keeps the edits when the history entry is the file already on screen', async () => {
			// b.ts, then a.ts, then b.ts again: stepping back to the first b.ts leaves
			// no file behind, so the edits are still typed for the file on screen.
			setupDraftOnB({
				navigationHistory: [
					{ path: '/repo/b.ts', name: 'b' },
					{ path: '/repo/a.ts', name: 'a' },
					{ path: '/repo/b.ts', name: 'b' },
				],
				navigationIndex: 2,
			});
			vi.mocked(window.maestro.fs.readFile).mockResolvedValue('b on disk');
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				await result.current.handleFileTabNavigateToIndex(0);
			});

			expect(confirmOpen()).toBe(false);
			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				editContent: 'b edited',
				editContentPath: '/repo/b.ts',
				navigationIndex: 0,
			});
		});

		it('keeps the edits when the other file cannot be read', async () => {
			setupDraftOnB();
			const { result } = renderHook(() => useFilePreviewTabHandlers());
			await act(async () => {
				await result.current.handleFileTabNavigateBack();
			});
			vi.mocked(window.maestro.fs.readFile).mockResolvedValue(null);

			await confirmAndSettle();

			expect(window.maestro.fs.readFile).toHaveBeenCalledWith('/repo/a.ts', undefined);
			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				editContent: 'b edited',
				editContentPath: '/repo/b.ts',
				navigationIndex: 1,
			});
		});

		it('asks about the addressed tiled pane, not the active tab, and moves only that pane', async () => {
			setupSession({
				filePreviewTabs: [
					createMockFileTab({
						id: 'active-tab',
						path: '/repo/b.ts',
						name: 'b',
						extension: '.ts',
						navigationHistory: history,
						navigationIndex: 1,
					}),
					draftOnB({ id: 'pane-tab', name: 'pane', extension: '.md' }),
				],
				activeFileTabId: 'active-tab',
			});
			vi.mocked(window.maestro.fs.readFile).mockResolvedValue('a on disk');
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				await result.current.handleFileTabNavigateBack('pane-tab');
			});
			expect(confirmData()?.message).toContain('"pane.md" has unsaved changes');

			await confirmAndSettle();

			expect(getSession().filePreviewTabs[1]).toMatchObject({ path: '/repo/a.ts' });
			expect(getSession().filePreviewTabs[1].editContent).toBeUndefined();
			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				navigationIndex: 1,
			});
		});

		it('aborts navigation and preserves a draft typed while the target file is still loading', async () => {
			setupDraftOnB({ editContent: undefined, editContentPath: undefined });
			let resolveRead!: (value: string | null) => void;
			vi.mocked(window.maestro.fs.readFile).mockReturnValueOnce(
				new Promise((resolve) => {
					resolveRead = resolve;
				})
			);
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			let pendingNav!: Promise<void>;
			act(() => {
				pendingNav = result.current.handleFileTabNavigateBack();
			});

			// User starts editing b.ts before a.ts finishes loading from disk.
			act(() => {
				useSessionStore.getState().setSessions((prev) =>
					prev.map((s) => ({
						...s,
						filePreviewTabs: s.filePreviewTabs.map((t) =>
							t.id === 'file-1'
								? { ...t, editContent: 'typed during load', editContentPath: '/repo/b.ts' }
								: t
						),
					}))
				);
			});

			await act(async () => {
				resolveRead('a on disk');
				await pendingNav;
			});

			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				editContent: 'typed during load',
				editContentPath: '/repo/b.ts',
				navigationIndex: 1,
			});
		});

		it('aborts navigation if the user makes a fresh edit after confirming discard while loading', async () => {
			setupDraftOnB();
			let resolveRead!: (value: string | null) => void;
			vi.mocked(window.maestro.fs.readFile).mockReturnValueOnce(
				new Promise((resolve) => {
					resolveRead = resolve;
				})
			);
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				await result.current.handleFileTabNavigateBack();
			});
			expect(confirmOpen()).toBe(true);

			act(() => {
				confirmData()?.onConfirm();
			});

			// User types a new edit while the async read is in flight.
			act(() => {
				useSessionStore.getState().setSessions((prev) =>
					prev.map((s) => ({
						...s,
						filePreviewTabs: s.filePreviewTabs.map((t) =>
							t.id === 'file-1'
								? { ...t, editContent: 'b edited again', editContentPath: '/repo/b.ts' }
								: t
						),
					}))
				);
			});

			await act(async () => {
				resolveRead('a on disk');
				await Promise.resolve();
			});

			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				editContent: 'b edited again',
				editContentPath: '/repo/b.ts',
				navigationIndex: 1,
			});
		});

		it('ignores a superseded older history read when a newer selection finishes first', async () => {
			setupDraftOnB({
				editContent: undefined,
				editContentPath: undefined,
				navigationHistory: [
					{ path: '/repo/b.ts', name: 'b' },
					{ path: '/repo/a.ts', name: 'a' },
					{ path: '/repo/b.ts', name: 'b' },
				],
				navigationIndex: 2,
			});
			let resolveA!: (value: string | null) => void;
			let resolveB!: (value: string | null) => void;
			vi.mocked(window.maestro.fs.readFile)
				.mockReturnValueOnce(
					new Promise((resolve) => {
						resolveA = resolve;
					})
				)
				.mockReturnValueOnce(
					new Promise((resolve) => {
						resolveB = resolve;
					})
				);
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			let navA!: Promise<void>;
			let navB!: Promise<void>;
			act(() => {
				navA = result.current.handleFileTabNavigateToIndex(1);
				navB = result.current.handleFileTabNavigateToIndex(0);
			});

			// Newer selection (B at index 0) completes first.
			await act(async () => {
				resolveB('b fresh');
				await navB;
			});
			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				content: 'b fresh',
				navigationIndex: 0,
			});

			// Superseded older selection (A at index 1) resolves second and must be ignored.
			await act(async () => {
				resolveA('a stale');
				await navA;
			});
			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				content: 'b fresh',
				navigationIndex: 0,
			});
		});
		it('drops a pending history read once the tab is replaced and returns to the path it began on', async () => {
			setupDraftOnB({
				editContent: undefined,
				editContentPath: undefined,
				navigationHistory: [
					{ path: '/repo/a.ts', name: 'a' },
					{ path: '/repo/b.ts', name: 'b' },
				],
				navigationIndex: 1,
			});
			let resolveA!: (value: string | null) => void;
			vi.mocked(window.maestro.fs.readFile).mockReturnValueOnce(
				new Promise((resolve) => {
					resolveA = resolve;
				})
			);
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			let navA!: Promise<void>;
			act(() => {
				navA = result.current.handleFileTabNavigateToIndex(0);
			});
			// The user opens another file in the tab, then B again: the tab shows B, as it did
			// when the history read began.
			act(() => {
				result.current.handleOpenFileTab(
					{ path: '/repo/c.ts', name: 'c.ts', content: 'c' },
					{ openInNewTab: false }
				);
			});
			act(() => {
				result.current.handleOpenFileTab(
					{ path: '/repo/b.ts', name: 'b.ts', content: 'b newest' },
					{ openInNewTab: false }
				);
			});

			await act(async () => {
				resolveA('a stale');
				await navA;
			});
			expect(getSession().filePreviewTabs[0]).toMatchObject({
				path: '/repo/b.ts',
				content: 'b newest',
			});
		});
	});

	// -----------------------------------------------------------------------
	// User Journey recording
	// -----------------------------------------------------------------------
	describe('User Journey recording', () => {
		afterEach(() => {
			vi.useRealTimers();
		});

		it('records file.open for a new tab', () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({ path: '/repo/a.ts', name: 'a.ts', content: 'a' });
			});

			const tab = getSession().filePreviewTabs[0];
			expect(recordJourney).toHaveBeenCalledTimes(1);
			expect(recordJourney).toHaveBeenCalledWith('test-session', {
				kind: 'file.open',
				target: '/repo/a.ts',
				tabId: tab.id,
			});
			expect(tab.openedAt).toBe(tab.createdAt);
		});

		it('records file.open when an open replaces the file in the active tab', () => {
			const fileTab = createMockFileTab({ id: 'file-1', path: '/repo/b.ts', name: 'b' });
			setupSession({ filePreviewTabs: [fileTab], activeFileTabId: 'file-1' });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab(
					{ path: '/repo/d.ts', name: 'd.ts', content: 'd' },
					{ openInNewTab: false }
				);
			});

			expect(recordJourney).toHaveBeenCalledWith('test-session', {
				kind: 'file.open',
				target: '/repo/d.ts',
				tabId: 'file-1',
			});
			expect(getSession().filePreviewTabs[0].openedAt).toEqual(expect.any(Number));
		});

		it('records file.open when an existing tab is brought forward from another file', () => {
			const a = createMockFileTab({ id: 'file-a', path: '/repo/a.ts' });
			const b = createMockFileTab({ id: 'file-b', path: '/repo/b.ts' });
			setupSession({ filePreviewTabs: [a, b], activeFileTabId: 'file-a' });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({ path: '/repo/b.ts', name: 'b.ts', content: 'b' });
			});

			expect(recordJourney).toHaveBeenCalledWith('test-session', {
				kind: 'file.open',
				target: '/repo/b.ts',
				tabId: 'file-b',
			});
		});

		it('does not record re-opening the file that is already the active tab', () => {
			// The second half of a remote load and a content refresh both land here.
			const fileTab = createMockFileTab({ id: 'file-1', path: '/repo/a.ts' });
			setupSession({ filePreviewTabs: [fileTab], activeFileTabId: 'file-1' });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({ path: '/repo/a.ts', name: 'a.ts', content: 'new' });
			});

			expect(recordJourney).not.toHaveBeenCalled();
		});

		it('does not record a background open', () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab(
					{ path: '/repo/a.ts', name: 'a.ts', content: 'a' },
					{ activate: false }
				);
			});

			expect(getSession().filePreviewTabs).toHaveLength(1);
			expect(recordJourney).not.toHaveBeenCalled();
		});

		it('does not record media handed to the player', () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({
					path: '/files/podcast.mp3',
					name: 'podcast.mp3',
					content: 'maestro-media://stream/tok3n/2f66696c65732f612e6d7033',
				});
			});

			expect(useMediaPlaybackStore.getState().items).toHaveLength(1);
			expect(recordJourney).not.toHaveBeenCalled();
		});

		it('records file.close with the dwell since the file was opened', () => {
			vi.useFakeTimers();
			vi.setSystemTime(10_000);
			const fileTab = createMockFileTab({
				id: 'file-1',
				path: '/repo/a.ts',
				createdAt: 1_000,
				openedAt: 4_000,
			});
			setupSession({ filePreviewTabs: [fileTab], activeFileTabId: 'file-1' });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleCloseFileTab('file-1');
			});

			expect(getSession().filePreviewTabs).toHaveLength(0);
			expect(recordJourney).toHaveBeenCalledWith('test-session', {
				kind: 'file.close',
				target: '/repo/a.ts',
				tabId: 'file-1',
				dwellMs: 6_000,
			});
		});

		it('falls back to createdAt for a tab with no open timestamp', () => {
			vi.useFakeTimers();
			vi.setSystemTime(10_000);
			const fileTab = createMockFileTab({ id: 'file-1', path: '/repo/a.ts', createdAt: 1_000 });
			setupSession({ filePreviewTabs: [fileTab], activeFileTabId: 'file-1' });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleCloseFileTab('file-1');
			});

			expect(recordJourney).toHaveBeenCalledWith(
				'test-session',
				expect.objectContaining({ kind: 'file.close', dwellMs: 9_000 })
			);
		});

		it('records file.close for an edited tab only once the user confirms', () => {
			const fileTab = createMockFileTab({ id: 'file-1', path: '/repo/a.ts', editContent: 'dirty' });
			setupSession({ filePreviewTabs: [fileTab], activeFileTabId: 'file-1' });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleCloseFileTab('file-1');
			});
			expect(recordJourney).not.toHaveBeenCalled();

			act(() => {
				useModalStore.getState().getData('confirm')?.onConfirm();
			});
			expect(recordJourney).toHaveBeenCalledWith(
				'test-session',
				expect.objectContaining({ kind: 'file.close', target: '/repo/a.ts' })
			);
		});

		it('does not record closing an untitled tab, which has no path', () => {
			const fileTab = createMockFileTab({ id: 'file-1', path: '' });
			setupSession({ filePreviewTabs: [fileTab], activeFileTabId: 'file-1' });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleCloseFileTab('file-1');
			});

			expect(getSession().filePreviewTabs).toHaveLength(0);
			expect(recordJourney).not.toHaveBeenCalled();
		});
	});

	describe('file preview tab content LRU dehydration', () => {
		it('keeps active + top 6 recent inactive tabs resident, dehydrates older clean tabs, and transparently rehydrates on re-select', async () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			// Open 8 clean tabs: tab 0 becomes the 7th inactive tab and should be dehydrated.
			for (let i = 0; i < MAX_RESIDENT_INACTIVE_FILE_TABS + 2; i++) {
				act(() => {
					result.current.handleOpenFileTab({
						path: `/repo/file-${i}.ts`,
						name: `file-${i}.ts`,
						content: `content-${i}`,
					});
				});
			}

			const tabsAfterOpen = getSession().filePreviewTabs;
			expect(tabsAfterOpen).toHaveLength(MAX_RESIDENT_INACTIVE_FILE_TABS + 2);
			expect(tabsAfterOpen[0].content).toBe('');
			expect(tabsAfterOpen[0].editContent).toBeUndefined();
			expect(isFilePreviewTabDehydrated(tabsAfterOpen[0].id, tabsAfterOpen[0].path)).toBe(true);
			// Active tab + 6 most recent inactive tabs remain resident.
			for (let i = 1; i < tabsAfterOpen.length; i++) {
				expect(tabsAfterOpen[i].content).toBe(`content-${i}`);
				expect(isFilePreviewTabDehydrated(tabsAfterOpen[i].id, tabsAfterOpen[i].path)).toBe(false);
			}

			// Re-selecting the dehydrated tab transparently re-reads from disk without marking edits dirty.
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce('rehydrated-content-0');
			vi.mocked(window.maestro.fs.stat).mockResolvedValueOnce({
				modifiedAt: new Date(5000).toISOString(),
			} as never);

			await act(async () => {
				await result.current.handleSelectFileTab(tabsAfterOpen[0].id);
			});

			const rehydrated = getSession().filePreviewTabs.find((t) => t.id === tabsAfterOpen[0].id)!;
			expect(rehydrated.content).toBe('rehydrated-content-0');
			expect(rehydrated.editContent).toBeUndefined();
			expect(rehydrated.isLoading).toBe(false);
			expect(isFilePreviewTabDehydrated(rehydrated.id, rehydrated.path)).toBe(false);
		});

		it('never dehydrates dirty tabs, untitled tabs, or protocol URLs', () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			// Open a dirty tab, an untitled tab, and a protocol URL tab first.
			act(() => {
				result.current.handleOpenFileTab({
					path: '/repo/dirty.ts',
					name: 'dirty.ts',
					content: 'original-dirty',
				});
			});
			const dirtyId = getSession().filePreviewTabs[0].id;
			act(() => {
				result.current.handleFileTabEditContentChange(dirtyId, 'unsaved-draft');
			});
			act(() => {
				result.current.handleNewFileTab();
			});
			act(() => {
				result.current.handleOpenFileTab({
					path: '/repo/photo.png',
					name: 'photo.png',
					content: 'maestro-file://preview/token/photo.png',
				});
			});

			// Open 8 more clean tabs to force LRU eviction past MAX_RESIDENT_INACTIVE_FILE_TABS.
			for (let i = 0; i < MAX_RESIDENT_INACTIVE_FILE_TABS + 2; i++) {
				act(() => {
					result.current.handleOpenFileTab({
						path: `/repo/extra-${i}.ts`,
						name: `extra-${i}.ts`,
						content: `extra-content-${i}`,
					});
				});
			}

			const tabs = getSession().filePreviewTabs;
			const dirtyTab = tabs.find((t) => t.id === dirtyId)!;
			const protocolTab = tabs.find((t) => t.path === '/repo/photo.png')!;
			const untitledTab = tabs.find((t) => t.path === '')!;

			expect(dirtyTab.content).toBe('original-dirty');
			expect(dirtyTab.editContent).toBe('unsaved-draft');
			expect(protocolTab.content).toBe('maestro-file://preview/token/photo.png');
			expect(untitledTab.editContent).toBe('');
		});

		it('dehydrates older clean inactive tabs when total resident content exceeds 16 MB budget', () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			// Three ~6 MB UTF-16 tabs (~3M chars each -> ~18 MB total > 16 MB cap).
			const sixMbString = 'L'.repeat(Math.floor((MAX_RESIDENT_FILE_TAB_CONTENT_BYTES * 0.4) / 2));
			act(() => {
				result.current.handleOpenFileTab({
					path: '/repo/big-1.log',
					name: 'big-1.log',
					content: sixMbString,
				});
			});
			act(() => {
				result.current.handleOpenFileTab({
					path: '/repo/big-2.log',
					name: 'big-2.log',
					content: sixMbString,
				});
			});
			act(() => {
				result.current.handleOpenFileTab({
					path: '/repo/big-3.log',
					name: 'big-3.log',
					content: sixMbString,
				});
			});

			const tabs = getSession().filePreviewTabs;
			// big-3 (active, ~6.4 MB) + big-2 (recent inactive, ~6.4 MB) fit within 16 MB;
			// big-1 (oldest inactive) would push total to ~19.2 MB so it is dehydrated.
			expect(tabs[0].content).toBe('');
			expect(tabs[0].contentEvicted).toBe(true);
			expect(isFilePreviewTabDehydrated(tabs[0].id, tabs[0].path)).toBe(true);
			expect(tabs[1].content.length).toBe(sixMbString.length);
			expect(tabs[2].content.length).toBe(sixMbString.length);
		});

		it('auto-rehydrates an evicted neighbor tab focused by closing the active tab', async () => {
			const evictedNeighbor = createMockFileTab({
				id: 'file-evicted',
				path: '/repo/evicted.ts',
				name: 'evicted',
				content: '',
				contentEvicted: true,
			});
			const activeTab = createMockFileTab({
				id: 'file-active',
				path: '/repo/active.ts',
				name: 'active',
				content: 'active-body',
			});
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [evictedNeighbor, activeTab],
				activeFileTabId: 'file-active',
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-evicted' },
					{ type: 'file', id: 'file-active' },
				],
			});
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce('restored-neighbor-content');
			vi.mocked(window.maestro.fs.stat).mockResolvedValueOnce({
				modifiedAt: new Date(8000).toISOString(),
			} as never);

			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleCloseFileTab('file-active');
			});

			await waitFor(() => {
				const tab = getSession().filePreviewTabs.find((t) => t.id === 'file-evicted');
				expect(tab?.content).toBe('restored-neighbor-content');
				expect(tab?.contentEvicted).toBe(false);
				expect(tab?.isLoading).toBe(false);
			});
		});

		it('preserves contentEvicted through close + undo-close and auto-rehydrates the reopened tab', async () => {
			const evictedTab = createMockFileTab({
				id: 'file-evicted-close',
				path: '/repo/reopen-me.ts',
				name: 'reopen-me',
				content: '',
				contentEvicted: true,
			});
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [evictedTab],
				activeFileTabId: null,
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-evicted-close' },
				],
			});
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce('reopened-disk-content');
			vi.mocked(window.maestro.fs.stat).mockResolvedValueOnce({
				modifiedAt: new Date(9000).toISOString(),
			} as never);

			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleCloseFileTab('file-evicted-close');
			});
			expect(getSession().filePreviewTabs).toHaveLength(0);

			act(() => {
				const current = getSession();
				const reopened = reopenUnifiedClosedTab(current);
				expect(reopened).not.toBeNull();
				expect(reopened!.session.filePreviewTabs[0].contentEvicted).toBe(true);
				useSessionStore.setState({
					sessions: useSessionStore
						.getState()
						.sessions.map((s) => (s.id === current.id ? reopened!.session : s)),
				});
			});

			await waitFor(() => {
				const reopenedTab = getSession().filePreviewTabs[0];
				expect(reopenedTab?.content).toBe('reopened-disk-content');
				expect(reopenedTab?.contentEvicted).toBe(false);
				expect(reopenedTab?.isLoading).toBe(false);
			});
		});

		it('auto-rehydrates evicted file tabs inside an activated tiled group', async () => {
			const tiledEvicted = createMockFileTab({
				id: 'file-tiled-evicted',
				path: '/repo/tiled.ts',
				name: 'tiled',
				content: '',
				contentEvicted: true,
			});
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [tiledEvicted],
				activeFileTabId: null,
				activeGroupId: null,
				tabGroups: [
					{
						id: 'grp-tiled',
						name: 'Group',
						createdAt: 0,
						focusedPaneId: 'leaf-file',
						layout: {
							kind: 'split',
							id: 'split-1',
							direction: 'row',
							sizes: [0.5, 0.5],
							children: [
								{ kind: 'leaf', id: 'leaf-ai', tab: { type: 'ai', id: 'ai-1' } },
								{ kind: 'leaf', id: 'leaf-file', tab: { type: 'file', id: 'file-tiled-evicted' } },
							],
						},
					},
				] as never,
			});
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce('tiled-disk-content');
			vi.mocked(window.maestro.fs.stat).mockResolvedValueOnce({
				modifiedAt: new Date(9500).toISOString(),
			} as never);

			renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				const current = getSession();
				useSessionStore.setState({
					sessions: useSessionStore
						.getState()
						.sessions.map((s) => (s.id === current.id ? { ...s, activeGroupId: 'grp-tiled' } : s)),
				});
			});

			await waitFor(() => {
				const tab = getSession().filePreviewTabs.find((t) => t.id === 'file-tiled-evicted');
				expect(tab?.content).toBe('tiled-disk-content');
				expect(tab?.contentEvicted).toBe(false);
				expect(tab?.isLoading).toBe(false);
			});
		});

		it('sets retryable loadError and keeps contentEvicted on failed rehydration instead of opening blank editable buffer', async () => {
			const evictedTab = createMockFileTab({
				id: 'file-fail',
				path: '/repo/unreadable.ts',
				name: 'unreadable',
				content: '',
				editMode: true,
				contentEvicted: true,
			});
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [evictedTab],
				activeFileTabId: null,
			});
			vi.mocked(window.maestro.fs.readFile).mockRejectedValueOnce(new Error('ENOENT'));

			const { result } = renderHook(() => useFilePreviewTabHandlers());

			await act(async () => {
				await result.current.handleSelectFileTab('file-fail');
			});

			const failedTab = getSession().filePreviewTabs.find((t) => t.id === 'file-fail')!;
			expect(failedTab.contentEvicted).toBe(true);
			expect(failedTab.isLoading).toBe(false);
			expect(failedTab.editMode).toBe(false);
			expect(failedTab.loadError).toContain('ENOENT');

			// Retrying selection recovers cleanly once disk read succeeds.
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce('recovered-body');
			vi.mocked(window.maestro.fs.stat).mockResolvedValueOnce({
				modifiedAt: new Date(10_000).toISOString(),
			} as never);

			await act(async () => {
				await result.current.handleSelectFileTab('file-fail');
			});

			const recovered = getSession().filePreviewTabs.find((t) => t.id === 'file-fail')!;
			expect(recovered.content).toBe('recovered-body');
			expect(recovered.contentEvicted).toBe(false);
			expect(recovered.loadError).toBeUndefined();
			expect(recovered.isLoading).toBe(false);
		});

		it('falls back to persisted sessions:getFileTabContent when disk read fails for a projected tab', async () => {
			const evictedTab = createMockFileTab({
				id: 'file-fallback',
				path: '/repo/offline.md',
				name: 'offline',
				content: '',
				contentEvicted: true,
			});
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [evictedTab],
				activeFileTabId: null,
			});
			vi.mocked(window.maestro.fs.readFile).mockRejectedValueOnce(new Error('ENOENT'));
			const getFileTabContent = vi.fn().mockResolvedValueOnce({
				content: 'persisted-fallback-body',
				lastModified: 12_345,
				path: '/repo/offline.md',
			});
			(window.maestro.sessions as any).getFileTabContent = getFileTabContent;

			try {
				const { result } = renderHook(() => useFilePreviewTabHandlers());

				await act(async () => {
					await result.current.handleSelectFileTab('file-fallback');
				});

				expect(getFileTabContent).toHaveBeenCalledWith('test-session', 'file-fallback');
				const hydrated = getSession().filePreviewTabs.find((t) => t.id === 'file-fallback')!;
				expect(hydrated.content).toBe('persisted-fallback-body');
				expect(hydrated.lastModified).toBe(12_345);
				expect(hydrated.contentEvicted).toBe(false);
				expect(hydrated.loadError).toBeUndefined();
			} finally {
				delete (window.maestro.sessions as any).getFileTabContent;
			}
		});

		it('rejects desktop-only maestro-media:// fallback URLs in web-desktop while keeping data URLs and desktop behavior intact', async () => {
			const mediaUrl = 'maestro-media://stream/tok/2f7265706f2f70686f746f2e706e67';
			const evictedImageTab = createMockFileTab({
				id: 'file-media-fallback',
				path: '/repo/photo.png',
				name: 'photo',
				extension: '.png',
				content: '',
				contentEvicted: true,
			});
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [evictedImageTab],
				activeFileTabId: null,
			});

			// Web-desktop browser must reject desktop-only maestro-media:// fallback and keep retryable loadError.
			vi.mocked(isWebDesktop).mockReturnValue(true);
			vi.mocked(window.maestro.fs.readFile).mockRejectedValueOnce(new Error('ENOENT'));
			const getFileTabContent = vi.fn().mockResolvedValueOnce({
				content: mediaUrl,
				lastModified: 12_345,
				path: '/repo/photo.png',
			});
			(window.maestro.sessions as any).getFileTabContent = getFileTabContent;

			try {
				const { result } = renderHook(() => useFilePreviewTabHandlers());

				await act(async () => {
					await result.current.handleSelectFileTab('file-media-fallback');
				});

				expect(getFileTabContent).toHaveBeenCalledWith('test-session', 'file-media-fallback');
				const rejected = getSession().filePreviewTabs.find((t) => t.id === 'file-media-fallback')!;
				expect(rejected.content).toBe('');
				expect(rejected.contentEvicted).toBe(true);
				expect(rejected.loadError).toContain('ENOENT');
				expect(isFileTabLoadBlocked(rejected)).toBe(true);

				// Browser-compatible data: URL fallback is still accepted in web-desktop.
				const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
				vi.mocked(window.maestro.fs.readFile).mockRejectedValueOnce(new Error('ENOENT'));
				getFileTabContent.mockResolvedValueOnce({
					content: dataUrl,
					lastModified: 22_222,
					path: '/repo/photo.png',
				});
				await act(async () => {
					await result.current.handleSelectFileTab('file-media-fallback');
				});
				const acceptedDataUrl = getSession().filePreviewTabs.find(
					(t) => t.id === 'file-media-fallback'
				)!;
				expect(acceptedDataUrl.content).toBe(dataUrl);
				expect(acceptedDataUrl.contentEvicted).toBe(false);
				expect(acceptedDataUrl.loadError).toBeUndefined();

				// Desktop Electron still accepts maestro-media:// fallback unchanged.
				vi.mocked(isWebDesktop).mockReturnValue(false);
				act(() => {
					useSessionStore.setState({
						sessions: [
							{
								...getSession(),
								activeFileTabId: null,
								filePreviewTabs: [evictedImageTab],
							},
						],
					});
				});
				vi.mocked(window.maestro.fs.readFile).mockRejectedValueOnce(new Error('ENOENT'));
				getFileTabContent.mockResolvedValueOnce({
					content: mediaUrl,
					lastModified: 33_333,
					path: '/repo/photo.png',
				});
				await act(async () => {
					await result.current.handleSelectFileTab('file-media-fallback');
				});
				const acceptedDesktop = getSession().filePreviewTabs.find(
					(t) => t.id === 'file-media-fallback'
				)!;
				expect(acceptedDesktop.content).toBe(mediaUrl);
				expect(acceptedDesktop.contentEvicted).toBe(false);
				expect(acceptedDesktop.loadError).toBeUndefined();
			} finally {
				delete (window.maestro.sessions as any).getFileTabContent;
			}
		});

		it('prevents a late rehydration read from overwriting a newer preview or clearing its isLoading', async () => {
			const evictedTab = createMockFileTab({
				id: 'file-race',
				path: '/repo/old.ts',
				name: 'old',
				content: '',
				contentEvicted: true,
			});
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [evictedTab],
				activeFileTabId: null,
			});

			let resolveLateRead!: (value: string) => void;
			vi.mocked(window.maestro.fs.readFile).mockImplementationOnce(
				() =>
					new Promise<string>((resolve) => {
						resolveLateRead = resolve;
					})
			);

			const { result } = renderHook(() => useFilePreviewTabHandlers());

			let selectPromise!: Promise<void>;
			act(() => {
				selectPromise = result.current.handleSelectFileTab('file-race');
			});
			expect(getSession().filePreviewTabs[0].isLoading).toBe(true);

			// Replace the same tab with a new slow-loading preview while the old read is still in flight.
			act(() => {
				result.current.handleOpenFileTab(
					{
						path: '/repo/new.ts',
						name: 'new.ts',
						content: '',
						isLoading: true,
						loadRequestId: 'req-new',
					},
					{ openInNewTab: false }
				);
			});

			// Now finish the stale read for `/repo/old.ts`.
			await act(async () => {
				resolveLateRead('stale-old-content');
				await selectPromise;
			});

			const currentTab = getSession().filePreviewTabs[0];
			expect(currentTab.path).toBe('/repo/new.ts');
			expect(currentTab.content).toBe('');
			expect(currentTab.isLoading).toBe(true);
		});

		it('reapplies the 16 MB LRU byte budget in the same commit when rehydrating a large file', async () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			const sixMbString = 'R'.repeat(Math.floor((MAX_RESIDENT_FILE_TAB_CONTENT_BYTES * 0.4) / 2));
			act(() => {
				result.current.handleOpenFileTab({
					path: '/repo/big-1.log',
					name: 'big-1.log',
					content: sixMbString,
				});
			});
			act(() => {
				result.current.handleOpenFileTab({
					path: '/repo/big-2.log',
					name: 'big-2.log',
					content: sixMbString,
				});
			});
			act(() => {
				result.current.handleOpenFileTab({
					path: '/repo/big-3.log',
					name: 'big-3.log',
					content: sixMbString,
				});
			});

			// big-1 is evicted while big-2 and big-3 remain resident (~12.8 MB total).
			const initialTabs = getSession().filePreviewTabs;
			expect(initialTabs[0].contentEvicted).toBe(true);
			expect(initialTabs[1].content.length).toBe(sixMbString.length);
			expect(initialTabs[2].content.length).toBe(sixMbString.length);

			// Rehydrating big-1 (~6.4 MB) must evict big-2 (oldest inactive) in the same commit
			// so total resident bytes does not exceed 16 MB.
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce(sixMbString);
			vi.mocked(window.maestro.fs.stat).mockResolvedValueOnce({
				modifiedAt: new Date(12_000).toISOString(),
			} as never);

			await act(async () => {
				await result.current.handleSelectFileTab(initialTabs[0].id);
			});

			const tabsAfterRehydrate = getSession().filePreviewTabs;
			const totalBytes = tabsAfterRehydrate.reduce((sum, t) => sum + t.content.length * 2, 0);
			expect(totalBytes).toBeLessThanOrEqual(MAX_RESIDENT_FILE_TAB_CONTENT_BYTES);
			expect(tabsAfterRehydrate[0].content.length).toBe(sixMbString.length);
			expect(tabsAfterRehydrate[0].contentEvicted).toBe(false);
			expect(tabsAfterRehydrate[1].content).toBe('');
			expect(tabsAfterRehydrate[1].contentEvicted).toBe(true);
			expect(tabsAfterRehydrate[2].content.length).toBe(sixMbString.length);
		});

		it('blocks edit mode, draft attachment, and preview mount on failed reads until retry succeeds', async () => {
			const evictedTab = createMockFileTab({
				id: 'file-err',
				path: '/repo/missing.ts',
				name: 'missing',
				content: '',
				contentEvicted: true,
			});
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [evictedTab],
				activeFileTabId: null,
			});
			vi.mocked(window.maestro.fs.readFile).mockRejectedValueOnce(new Error('EACCES'));

			const { result } = renderHook(() => useFilePreviewTabHandlers());
			await act(async () => {
				await result.current.handleSelectFileTab('file-err');
			});

			const errored = getSession().filePreviewTabs[0];
			expect(errored.loadError).toContain('EACCES');
			expect(isFileTabLoadBlocked(errored)).toBe(true);

			// Attempt to enable edit mode or attach a draft while loadError is active: both must be ignored.
			act(() => {
				result.current.handleFileTabEditModeChange('file-err', true);
				result.current.handleFileTabEditContentChange('file-err', 'should-not-overwrite');
			});
			expect(getSession().filePreviewTabs[0].editMode).toBe(false);
			expect(getSession().filePreviewTabs[0].editContent).toBeUndefined();

			// Explicit retry via handleReloadFileTab recovers content and unblocks preview/editing.
			vi.mocked(window.maestro.fs.readFile).mockResolvedValueOnce('restored-content');
			vi.mocked(window.maestro.fs.stat).mockResolvedValueOnce({
				modifiedAt: new Date(20_000).toISOString(),
			} as never);
			await act(async () => {
				await result.current.handleReloadFileTab('file-err');
			});

			const recovered = getSession().filePreviewTabs[0];
			expect(recovered.content).toBe('restored-content');
			expect(recovered.loadError).toBeUndefined();
			expect(recovered.contentEvicted).toBe(false);
			expect(isFileTabLoadBlocked(recovered)).toBe(false);
		});

		it('prunes closed file tab IDs from LRU tracking on bulk close and agent removal', () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());

			act(() => {
				result.current.handleOpenFileTab({ path: '/repo/a.ts', name: 'a.ts', content: 'a' });
				result.current.handleOpenFileTab({ path: '/repo/b.ts', name: 'b.ts', content: 'b' });
				result.current.handleOpenFileTab({ path: '/repo/c.ts', name: 'c.ts', content: 'c' });
			});
			expect(getFilePreviewTabLruSize()).toBe(3);

			// Bulk-close two tabs via applyUnifiedTabClosures (bypassing forceCloseFileTab).
			act(() => {
				const session = getSession();
				const refsToClose = session.filePreviewTabs
					.slice(0, 2)
					.map((t) => ({ type: 'file' as const, id: t.id }));
				const updated = applyUnifiedTabClosures(session, refsToClose);
				useSessionStore.setState({ sessions: [updated] });
			});
			expect(getFilePreviewTabLruSize()).toBe(1);

			// Remove the agent entirely: LRU tracking must drop the remaining ID.
			act(() => {
				useSessionStore.setState({ sessions: [] });
			});
			expect(getFilePreviewTabLruSize()).toBe(0);
		});

		it('does not reuse request IDs after snooze/wake so an older in-flight read cannot overwrite fresh content', async () => {
			const evictedTab = createMockFileTab({
				id: 'file-snooze-race',
				path: '/repo/doc.ts',
				name: 'doc',
				content: '',
				contentEvicted: true,
			});
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [evictedTab],
				unifiedTabOrder: [
					{ type: 'ai', id: 'ai-1' },
					{ type: 'file', id: 'file-snooze-race' },
				],
				activeFileTabId: null,
			});

			let resolveReadA!: (value: string) => void;
			let resolveReadB!: (value: string) => void;
			vi.mocked(window.maestro.fs.readFile)
				.mockImplementationOnce(
					() =>
						new Promise<string>((resolve) => {
							resolveReadA = resolve;
						})
				)
				.mockImplementationOnce(
					() =>
						new Promise<string>((resolve) => {
							resolveReadB = resolve;
						})
				);
			vi.mocked(window.maestro.fs.stat).mockResolvedValue({
				modifiedAt: new Date(50_000).toISOString(),
			} as never);

			const { result } = renderHook(() => useFilePreviewTabHandlers());

			// Start Read A (gets global reqId 1).
			let promiseA!: Promise<void>;
			act(() => {
				promiseA = result.current.handleSelectFileTab('file-snooze-race');
			});
			expect(getSession().filePreviewTabs[0].isLoading).toBe(true);

			// Snooze the tab (prunes `file-snooze-race` from rehydrateReqIdsRef and clears isLoading).
			let snoozeId = '';
			act(() => {
				const snoozed = snoozeTab(getSession(), 'file-snooze-race', Date.now() + 60_000)!;
				snoozeId = snoozed.entry.id;
				useSessionStore.setState({ sessions: [snoozed.session] });
			});

			// Wake and focus the tab; auto-rehydration starts Read B (must get reqId 2, NOT 1).
			act(() => {
				const woken = wakeSnoozedTab(getSession(), snoozeId, 'unsnoozed')!;
				useSessionStore.setState({
					sessions: [{ ...woken.session, activeFileTabId: 'file-snooze-race', inputMode: 'ai' }],
				});
			});
			await waitFor(() => {
				expect(vi.mocked(window.maestro.fs.readFile)).toHaveBeenCalledTimes(2);
			});

			// Read B finishes first with fresh content.
			await act(async () => {
				resolveReadB('fresh-after-wake');
				await new Promise((r) => setTimeout(r, 0));
			});
			expect(getSession().filePreviewTabs[0].content).toBe('fresh-after-wake');

			// Older Read A finally settles later with stale content; it must be ignored.
			await act(async () => {
				resolveReadA('stale-before-snooze');
				await promiseA;
			});
			expect(getSession().filePreviewTabs[0].content).toBe('fresh-after-wake');
		});
	});

	describe('pending heading jump', () => {
		const note = { path: '/p/a.md', name: 'a.md', content: '# A', pendingScrollToHeading: 'setup' };

		it('is set on a new tab', () => {
			setupSession({ aiTabs: [createMockAITab({ id: 'ai-1' })] });
			const { result } = renderHook(() => useFilePreviewTabHandlers());
			act(() => result.current.handleOpenFileTab(note));
			expect(getSession().filePreviewTabs[0].pendingScrollToHeading).toBe('setup');
		});

		it('is set on the tab that already shows the file', () => {
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [createMockFileTab({ id: 'file-1', path: '/p/a.md', name: 'a' })],
				activeFileTabId: 'file-1',
			});
			const { result } = renderHook(() => useFilePreviewTabHandlers());
			act(() => result.current.handleOpenFileTab(note, { openInNewTab: false }));
			expect(getSession().filePreviewTabs).toHaveLength(1);
			expect(getSession().filePreviewTabs[0].pendingScrollToHeading).toBe('setup');
		});

		it('does not leak onto the next file opened in the same tab', () => {
			setupSession({
				aiTabs: [createMockAITab({ id: 'ai-1' })],
				filePreviewTabs: [
					createMockFileTab({
						id: 'file-1',
						path: '/p/b.md',
						name: 'b',
						pendingScrollToHeading: 'stale',
					}),
				],
				activeFileTabId: 'file-1',
			});
			const { result } = renderHook(() => useFilePreviewTabHandlers());
			act(() =>
				result.current.handleOpenFileTab(
					{ path: '/p/a.md', name: 'a.md', content: '# A' },
					{ openInNewTab: false }
				)
			);
			expect(getSession().filePreviewTabs[0].path).toBe('/p/a.md');
			expect(getSession().filePreviewTabs[0].pendingScrollToHeading).toBeUndefined();
		});
	});
});
