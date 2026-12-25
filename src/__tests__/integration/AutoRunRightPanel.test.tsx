/**
 * @file AutoRunRightPanel.test.tsx
 * @description Integration tests for Auto Run and RightPanel interaction
 *
 * Tests the integration between RightPanel and AutoRun components:
 * - Tab switching preserves Auto Run state
 * - Panel resize doesn't lose content
 * - Expanded modal syncs with panel
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import React, { createRef } from 'react';
import { RightPanel, RightPanelHandle } from '../../renderer/components/RightPanel';
import type { Session, BatchRunState, RightPanelTab } from '../../renderer/types';
import { useBatchStore } from '../../renderer/stores/batchStore';
import { updateSessionWith, useSessionStore } from '../../renderer/stores/sessionStore';
import { useSettingsStore } from '../../renderer/stores/settingsStore';
import { useUIStore } from '../../renderer/stores/uiStore';
import { RIGHT_PANEL_MAX_WIDTH, RIGHT_PANEL_MIN_WIDTH } from '../../renderer/constants/rightPanel';
import { createMockSession as baseCreateMockSession } from '../helpers/mockSession';
import { LayerStackProvider } from '../../renderer/contexts/LayerStackContext';
import { createMockTheme } from '../helpers/mockTheme';
import {
	configureAutoRunMaestroMock,
	createMockBatchRunState,
} from '../helpers/autoRunTestHarness';
import { resetAllStores } from '../helpers/resetStores';

// Mock external dependencies
// CodeMirror cannot lay itself out in jsdom, so the Auto Run source editor is
// swapped for the shared textarea double (it still implements the editor handle).
vi.mock('../../renderer/components/FilePreview/markdownEditor', async () => {
	const { markdownEditorModuleMock } = await import('../helpers/mockMarkdownEditor');
	return markdownEditorModuleMock();
});

vi.mock('react-markdown', async () =>
	(await import('../helpers/autoRunTestHarness')).reactMarkdownModuleMock()
);
vi.mock('remark-gfm', () => ({ default: {} }));
vi.mock('react-syntax-highlighter', async () =>
	(await import('../helpers/autoRunTestHarness')).reactSyntaxHighlighterModuleMock()
);
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ vscDarkPlus: {}, vs: {} }));
vi.mock('../../renderer/components/AutoRun/AutoRunnerHelpModal', async () =>
	(await import('../helpers/autoRunTestHarness')).autoRunnerHelpModalModuleMock()
);
vi.mock('../../renderer/components/MermaidRenderer', async () =>
	(await import('../helpers/autoRunTestHarness')).mermaidRendererModuleMock()
);

vi.mock('../../renderer/components/FileExplorerPanel', () => ({
	FileExplorerPanel: vi.fn(({ session }) => (
		<div data-testid="file-explorer-panel">FileExplorerPanel: {session?.name}</div>
	)),
}));

vi.mock('../../renderer/components/HistoryPanel', () => ({
	HistoryPanel: vi.fn(() => <div data-testid="history-panel">HistoryPanel</div>),
}));

vi.mock('../../renderer/components/AutoRun/AutoRunDocumentSelector', async () =>
	(await import('../helpers/autoRunTestHarness')).autoRunDocumentSelectorModuleMock()
);
vi.mock('../../renderer/hooks/input/useTemplateAutocomplete', async () =>
	(await import('../helpers/autoRunTestHarness')).useTemplateAutocompleteModuleMock()
);
vi.mock('../../renderer/components/TemplateAutocompleteDropdown', async () =>
	(await import('../helpers/autoRunTestHarness')).templateAutocompleteDropdownModuleMock()
);

vi.mock('../../renderer/utils/shortcutFormatter', () => ({
	formatShortcutKeys: vi.fn((keys) => keys?.join('+') || ''),
	isMacOS: vi.fn(() => false),
}));

const DOCUMENT = '# Test Document\n\n- [ ] Task 1\n- [ ] Task 2';
const ID = 'test-session-1';

const createMockSession = (overrides: Partial<Session> = {}): Session =>
	baseCreateMockSession({
		id: ID,
		cwd: '/test/path',
		fullPath: '/test/path',
		projectRoot: '/test/path',
		isGitRepo: true,
		aiPid: 1234,
		terminalPid: 5678,
		port: 3000,
		aiTabs: [{ id: 'tab-1', name: 'Tab 1', logs: [] }] as any,
		activeTabId: 'tab-1',
		autoRunFolderPath: '/test/autorun',
		autoRunSelectedFile: 'Phase 1',
		autoRunContent: DOCUMENT,
		autoRunContentVersion: 0,
		autoRunMode: 'edit',
		autoRunCursorPosition: 0,
		autoRunEditScrollPos: 0,
		autoRunPreviewScrollPos: 0,
		...overrides,
	});

/** The agent on screen, as the store holds it now. */
const activeSession = () => {
	const { sessions, activeSessionId } = useSessionStore.getState();
	return sessions.find((session) => session.id === activeSessionId)!;
};
/** A change to the document that did not come from the editor (disk, another window). */
const changeOutside = (content: string) =>
	act(() =>
		updateSessionWith(ID, (session) => ({
			...session,
			autoRunContent: content,
			autoRunContentVersion: (session.autoRunContentVersion ?? 0) + 1,
		}))
	);

interface PanelOptions {
	tab?: RightPanelTab;
	/** `null` shows the panel with no agent at all. */
	session?: Partial<Session> | null;
	batchRunState?: BatchRunState;
	onModeChange?: (mode: 'edit' | 'preview') => void;
}

/** The panel over the real stores, with handlers that write back to them as the app's do. */
function renderPanel({
	tab = 'autorun',
	session = {},
	batchRunState,
	onModeChange,
}: PanelOptions = {}) {
	const agents = session ? [createMockSession(session)] : [];
	useSessionStore.setState({ sessions: agents, activeSessionId: agents[0]?.id ?? '' });
	useUIStore.setState({ rightPanelOpen: true, activeRightTab: tab, activeFocus: 'right' });
	useSettingsStore.setState({ rightPanelWidth: 500 });
	useBatchStore.setState({ documentList: ['Phase 1', 'Phase 2', 'Phase 3'], documentTree: [] });
	const update = (fields: Partial<Session>) =>
		updateSessionWith(activeSession().id, (current) => ({ ...current, ...fields }));
	const ref = createRef<RightPanelHandle>();
	const view = render(
		<LayerStackProvider>
			<RightPanel
				ref={ref}
				theme={createMockTheme()}
				setActiveRightTab={(next) => useUIStore.setState({ activeRightTab: next })}
				fileTreeContainerRef={createRef<HTMLDivElement>() as React.RefObject<HTMLDivElement>}
				fileTreeFilterInputRef={createRef<HTMLInputElement>() as React.RefObject<HTMLInputElement>}
				toggleFolder={() => {}}
				toggleFolderRecursive={() => {}}
				handleFileClick={async () => {}}
				expandAllFolders={() => {}}
				collapseAllFolders={() => {}}
				updateSessionWorkingDirectory={async () => {}}
				refreshFileTree={async () => undefined}
				cancelFileTreeLoad={() => {}}
				onAutoRunContentChange={(content) => update({ autoRunContent: content })}
				onAutoRunModeChange={(mode) => {
					update({ autoRunMode: mode });
					onModeChange?.(mode);
				}}
				onAutoRunStateChange={(state) => {
					update({
						autoRunMode: state.mode,
						autoRunCursorPosition: state.cursorPosition,
						autoRunEditScrollPos: state.editScrollPos,
						autoRunPreviewScrollPos: state.previewScrollPos,
					});
				}}
				onAutoRunSelectDocument={(file) =>
					update({
						autoRunSelectedFile: file,
						autoRunContent: `Content of ${file}`,
						autoRunContentVersion: (activeSession().autoRunContentVersion ?? 0) + 1,
					})
				}
				onAutoRunCreateDocument={async () => true}
				onAutoRunRefresh={() => {}}
				onAutoRunOpenSetup={() => {}}
				currentSessionBatchState={batchRunState}
			/>
		</LayerStackProvider>
	);
	return { ...view, ref };
}

/** The editor. Auto Run loads on first use, so the first look has to wait for it. */
const findEditor = () => screen.findByRole<HTMLTextAreaElement>('textbox');
const editor = () => screen.getByRole<HTMLTextAreaElement>('textbox');
const openTab = (name: 'Files' | 'History' | 'Auto Run') =>
	fireEvent.click(screen.getByRole('button', { name }));
const type = (value: string) => fireEvent.change(editor(), { target: { value } });
const saveButton = () => screen.queryByRole('button', { name: /save/i });
/** The preview is on screen, and the mode button offers the way back to the editor. */
const expectPreview = () => {
	expect(screen.getByTestId('react-markdown')).toBeInTheDocument();
	expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
	expect(screen.getByTitle('Switch to edit')).toBeInTheDocument();
};
/** Drag the panel's left edge sideways and return the width the panel ends up with. */
function dragEdge(container: HTMLElement, ...stops: number[]): number {
	const handle = container.querySelector('.cursor-col-resize') as HTMLElement;
	expect(handle).toBeInTheDocument();
	fireEvent.pointerDown(handle, { clientX: 500, pointerId: 1 });
	for (const clientX of stops) fireEvent.pointerMove(handle, { clientX, pointerId: 1 });
	fireEvent.pointerUp(handle, { clientX: stops.at(-1), pointerId: 1 });
	return useSettingsStore.getState().rightPanelWidth;
}

describe('Auto Run + RightPanel Integration', () => {
	let maestro: ReturnType<typeof configureAutoRunMaestroMock>;

	beforeEach(() => {
		resetAllStores();
		maestro = configureAutoRunMaestroMock();
		vi.useFakeTimers({ shouldAdvanceTime: true });
		vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
			cb(0);
			return 0;
		});
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	describe('Tab Switching Preserves Auto Run State', () => {
		it('unsaved content changes persist when switching tabs (via shared state)', async () => {
			// RightPanel holds the draft, so it outlives the editor that wrote it
			renderPanel();
			expect(await findEditor()).toHaveValue(DOCUMENT);

			type('Modified content');
			expect(editor()).toHaveValue('Modified content');

			openTab('Files');
			expect(await screen.findByTestId('file-explorer-panel')).toBeInTheDocument();
			expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

			openTab('Auto Run');
			expect(await findEditor()).toHaveValue('Modified content');
		});

		it('external content changes (via contentVersion) persist across tab switches', async () => {
			renderPanel({ session: { autoRunContent: 'Initial content' } });
			expect(await findEditor()).toHaveValue('Initial content');

			changeOutside('Externally updated content');
			await waitFor(() => expect(editor()).toHaveValue('Externally updated content'));

			openTab('Files');
			openTab('Auto Run');
			expect(await findEditor()).toHaveValue('Externally updated content');
		});

		it('preserves mode (edit/preview) when switching tabs', async () => {
			const onModeChange = vi.fn();
			renderPanel({ onModeChange });
			await findEditor();

			fireEvent.click(screen.getByTitle('Switch to preview'));
			expect(onModeChange).toHaveBeenCalledWith('preview');

			openTab('History');
			expect(await screen.findByTestId('history-panel')).toBeInTheDocument();
			openTab('Auto Run');

			await screen.findByTestId('react-markdown');
			expectPreview();
		});

		it('preserves cursor position when switching tabs', async () => {
			renderPanel({ session: { autoRunCursorPosition: 10 } });
			await waitFor(async () => expect((await findEditor()).selectionStart).toBe(10));
			(await findEditor()).setSelectionRange(6, 6);

			openTab('Files');
			expect(activeSession().autoRunCursorPosition).toBe(6);
			openTab('Auto Run');
			await waitFor(async () => expect((await findEditor()).selectionStart).toBe(6));
		});

		it('dirty state indicator shows when content is modified', async () => {
			renderPanel();
			await findEditor();
			expect(saveButton()).not.toBeInTheDocument();

			type('Modified content that creates dirty state');
			await waitFor(() => expect(saveButton()).toBeInTheDocument());
		});

		it('dirty state persists when switching tabs (via shared state)', async () => {
			renderPanel();
			await findEditor();
			type('Modified content');
			await waitFor(() => expect(saveButton()).toBeInTheDocument());

			openTab('History');
			expect(saveButton()).not.toBeInTheDocument();
			openTab('Auto Run');
			await waitFor(() => expect(saveButton()).toBeInTheDocument());
		});

		it('preserves document selection when switching tabs', async () => {
			renderPanel();
			await findEditor();
			fireEvent.change(screen.getByTestId('doc-select'), { target: { value: 'Phase 2' } });

			openTab('Files');
			openTab('Auto Run');

			expect(await findEditor()).toHaveValue('Content of Phase 2');
			expect(screen.getByTestId('doc-select')).toHaveValue('Phase 2');
		});

		it('handles rapid tab switching without crashes', async () => {
			renderPanel();
			await findEditor();
			for (let i = 0; i < 5; i++) {
				openTab('Files');
				openTab('History');
				openTab('Auto Run');
			}
			expect(await findEditor()).toHaveValue(DOCUMENT);
		});
	});

	describe('Panel Resize Does Not Lose Content', () => {
		it('preserves content during panel width resize', async () => {
			const { container } = renderPanel();
			await findEditor();
			type('Content during resize');

			expect(dragEdge(container, 470, 440)).toBe(560);
			expect(editor()).toHaveValue('Content during resize');
		});

		it('preserves content when panel is collapsed and reopened', async () => {
			renderPanel();
			await findEditor();
			type('Content before collapse');

			fireEvent.click(screen.getByLabelText(/collapse right panel/i));
			expect(useUIStore.getState().rightPanelOpen).toBe(false);

			fireEvent.click(screen.getByLabelText(/expand right panel/i));
			expect(useUIStore.getState().rightPanelOpen).toBe(true);
			expect(await findEditor()).toHaveValue('Content before collapse');
		});

		it('preserves mode during panel resize', async () => {
			const { container } = renderPanel();
			await findEditor();
			fireEvent.click(screen.getByTitle('Switch to preview'));

			expect(dragEdge(container, 440)).toBe(560);
			expectPreview();
		});

		it('maintains scroll position during resize', async () => {
			const { container } = renderPanel();
			const textarea = await findEditor();
			textarea.scrollTop = 150;
			fireEvent.scroll(textarea);

			expect(dragEdge(container, 440)).toBe(560);
			expect(editor()).toBe(textarea);
			expect(textarea.scrollTop).toBe(150);
		});

		it('handles resize to minimum width without losing content', async () => {
			const { container } = renderPanel();
			await findEditor();
			type('Content at min width');

			expect(dragEdge(container, 5000)).toBe(RIGHT_PANEL_MIN_WIDTH);
			expect(editor()).toHaveValue('Content at min width');
		});

		it('handles resize to maximum width without losing content', async () => {
			const { container } = renderPanel();
			await findEditor();
			type('Content at max width');

			expect(dragEdge(container, -5000)).toBe(RIGHT_PANEL_MAX_WIDTH);
			expect(editor()).toHaveValue('Content at max width');
		});
	});

	describe('Expanded Modal Syncs With Panel', () => {
		it('expanded modal receives same content as panel', async () => {
			const { ref } = renderPanel();
			await findEditor();
			type('Draft from the panel');

			act(() => ref.current!.toggleAutoRunExpanded());
			const dialog = await screen.findByRole('dialog');
			expect(await within(dialog).findByRole('textbox')).toHaveValue('Draft from the panel');
		});

		it('changes in panel content reflect in session state', async () => {
			renderPanel();
			await findEditor();
			type('Updated content from panel');
			await waitFor(() => expect(saveButton()).toBeInTheDocument());
			expect(maestro.autorun.writeDoc).not.toHaveBeenCalled();

			// Saving writes the file; the file watcher then brings it to the agent's record
			await act(async () => {
				fireEvent.click(saveButton()!);
			});
			expect(maestro.autorun.writeDoc).toHaveBeenCalledWith(
				'/test/autorun',
				'Phase 1.md',
				'Updated content from panel',
				undefined
			);
			changeOutside('Updated content from panel');

			expect(activeSession().autoRunContent).toBe('Updated content from panel');
			expect(editor()).toHaveValue('Updated content from panel');
			expect(saveButton()).not.toBeInTheDocument();
		});

		it('mode changes in panel are persisted', async () => {
			const onModeChange = vi.fn();
			renderPanel({ onModeChange });
			await findEditor();

			fireEvent.click(screen.getByTitle('Switch to preview'));
			expect(onModeChange).toHaveBeenLastCalledWith('preview');
			expect(activeSession().autoRunMode).toBe('preview');

			fireEvent.click(screen.getByTitle('Switch to edit'));
			expect(onModeChange).toHaveBeenLastCalledWith('edit');
			expect(activeSession().autoRunMode).toBe('edit');
			expect(await findEditor()).toBeInTheDocument();
		});

		it('panel updates content version when external changes occur', async () => {
			renderPanel({ session: { autoRunContent: 'Initial content' } });
			expect(await findEditor()).toHaveValue('Initial content');

			changeOutside('External update content');
			await waitFor(() => expect(editor()).toHaveValue('External update content'));
			expect(saveButton()).not.toBeInTheDocument();
		});

		it('toggleAutoRunExpanded method works via ref', async () => {
			const { ref } = renderPanel();
			await findEditor();
			expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

			act(() => ref.current!.toggleAutoRunExpanded());
			expect(await screen.findByRole('dialog')).toBeInTheDocument();

			act(() => ref.current!.toggleAutoRunExpanded());
			await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
		});
	});

	describe('Focus Management Between Panel and AutoRun', () => {
		it('focuses AutoRun when switching to autorun tab', async () => {
			renderPanel({ tab: 'files' });
			expect(await screen.findByTestId('file-explorer-panel')).toBeInTheDocument();

			openTab('Auto Run');
			const textarea = await findEditor();
			await waitFor(() => {
				expect(document.activeElement).not.toBe(document.body);
				expect(document.activeElement!.contains(textarea)).toBe(true);
			});
		});

		it('focusAutoRun ref method works', async () => {
			const { ref } = renderPanel();
			const textarea = await findEditor();
			(document.activeElement as HTMLElement | null)?.blur();
			expect(document.activeElement).toBe(document.body);

			act(() => ref.current!.focusAutoRun());
			expect(document.activeElement).not.toBe(document.body);
			expect(document.activeElement!.contains(textarea)).toBe(true);
		});
	});

	describe('State Persistence Across Tab Visibility Changes', () => {
		it('AutoRun draft content persists across tab switches via shared state', async () => {
			renderPanel();
			await findEditor();
			type('Modified content');

			openTab('Files');
			expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
			// Still only a draft: the agent's record keeps the saved text
			expect(activeSession().autoRunContent).toBe(DOCUMENT);

			openTab('Auto Run');
			expect(await findEditor()).toHaveValue('Modified content');
		});

		it('saved content persists across tab switches', async () => {
			renderPanel({ session: { autoRunContent: 'Initial content' } });
			expect(await findEditor()).toHaveValue('Initial content');

			type('Saved content');
			await waitFor(() => expect(saveButton()).toBeInTheDocument());
			await act(async () => {
				fireEvent.click(saveButton()!);
			});
			await waitFor(() => expect(saveButton()).not.toBeInTheDocument());

			openTab('Files');
			openTab('Auto Run');
			expect(await findEditor()).toHaveValue('Saved content');
			expect(saveButton()).not.toBeInTheDocument();
		});

		it('handles session change while on different tab', async () => {
			renderPanel({ session: { autoRunContent: 'Session 1 content' } });
			expect(await findEditor()).toHaveValue('Session 1 content');

			openTab('Files');
			act(() => {
				const other = createMockSession({
					id: 'session-2',
					name: 'Session 2',
					autoRunContent: 'Session 2 content',
				});
				useSessionStore.setState((state) => ({
					sessions: [...state.sessions, other],
					activeSessionId: other.id,
				}));
			});
			openTab('Auto Run');

			expect(await findEditor()).toHaveValue('Session 2 content');
		});
	});

	describe('Edge Cases', () => {
		it('handles null session gracefully', () => {
			const { container } = renderPanel({ session: null });
			expect(container.firstChild).toBeNull();
		});

		it('handles empty content gracefully', async () => {
			renderPanel({ session: { autoRunContent: '' } });
			expect(await findEditor()).toHaveValue('');
		});

		it('handles very long content without crashing', async () => {
			const longContent = '# Test\n\n' + '- [ ] Task\n'.repeat(1000);
			renderPanel({ session: { autoRunContent: longContent } });
			expect(await findEditor()).toHaveValue(longContent);
		});

		it('handles special characters in content', async () => {
			const specialContent =
				'# Test <script>alert("xss")</script>\n\n- [ ] Task with "quotes" & <brackets>';
			renderPanel({ session: { autoRunContent: specialContent } });
			expect(await findEditor()).toHaveValue(specialContent);
		});

		it('handles unicode content', async () => {
			const unicodeContent = '# テスト 🎉\n\n- [ ] 任务 一\n- [ ] Tâche avec accénts';
			renderPanel({ session: { autoRunContent: unicodeContent } });
			expect(await findEditor()).toHaveValue(unicodeContent);
		});
	});

	describe('Batch Run State Integration', () => {
		const batchRunState = createMockBatchRunState({
			isRunning: true,
			totalTasks: 5,
			completedTasks: 2,
			currentDocTasksTotal: 5,
			currentDocTasksCompleted: 2,
			totalTasksAcrossAllDocs: 5,
			completedTasksAcrossAllDocs: 2,
		});

		it('batch run progress shows in RightPanel regardless of active tab', async () => {
			renderPanel({ tab: 'files', batchRunState });
			expect(await screen.findByTestId('file-explorer-panel')).toBeInTheDocument();

			expect(screen.getByText('Auto Run Active')).toBeInTheDocument();
			expect(screen.getByTestId('autorun-stat-progress-sub')).toHaveTextContent('2 / 5 tasks');
		});

		it('switching to autorun tab during batch run shows locked editor', async () => {
			renderPanel({ tab: 'files', batchRunState });
			expect(await screen.findByTestId('file-explorer-panel')).toBeInTheDocument();

			openTab('Auto Run');
			// A run shows the document rendered, and there is no way into the editor
			expect(await screen.findByTestId('react-markdown')).toBeInTheDocument();
			expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
			expect(screen.getByTitle(/Editing disabled while Auto Run active/i)).toBeDisabled();
		});
	});
});
