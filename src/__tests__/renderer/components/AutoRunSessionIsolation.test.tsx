/**
 * @file AutoRunSessionIsolation.test.tsx
 * @description Tests for session switching content isolation in Auto Run
 *
 * These tests verify that:
 * 1. Editing a document in Session A doesn't affect Session B's document
 * 2. Content changes are properly isolated per-session
 * 3. Session/document switches properly reset local state
 * 4. contentVersion syncs disk changes without discarding unsaved drafts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen, fireEvent, waitFor, act } from '@testing-library/react';
import React from 'react';
import { AutoRun, AutoRunHandle } from '../../../renderer/components/AutoRun';
import type { BatchRunState } from '../../../renderer/types';
import { AA_CONTRAST, contrastRatio, cssColorToHex } from '../../../shared/colorContrast';
import { THEMES } from '../../../shared/themes';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';
import {
	configureAutoRunMaestroMock,
	createAutoRunDefaultProps,
} from '../../helpers/autoRunTestHarness';

// Mock the external dependencies
// CodeMirror cannot lay itself out in jsdom, so the Auto Run source editor is
// swapped for the shared textarea double (it still implements the editor handle).
vi.mock('../../../renderer/components/FilePreview/markdownEditor', async () => {
	const { markdownEditorModuleMock } = await import('../../helpers/mockMarkdownEditor');
	return markdownEditorModuleMock();
});

vi.mock('react-markdown', async () =>
	(await import('../../helpers/autoRunTestHarness')).reactMarkdownModuleMock()
);
vi.mock('remark-gfm', () => ({ default: {} }));
vi.mock('react-syntax-highlighter', async () =>
	(await import('../../helpers/autoRunTestHarness')).reactSyntaxHighlighterModuleMock()
);
vi.mock('react-syntax-highlighter/dist/esm/styles/prism', () => ({ vscDarkPlus: {}, vs: {} }));
vi.mock('../../../renderer/components/AutoRunnerHelpModal', async () =>
	(await import('../../helpers/autoRunTestHarness')).autoRunnerHelpModalModuleMock()
);
vi.mock('../../../renderer/components/MermaidRenderer', async () =>
	(await import('../../helpers/autoRunTestHarness')).mermaidRendererModuleMock()
);
vi.mock('../../../renderer/components/AutoRunDocumentSelector', async () =>
	(await import('../../helpers/autoRunTestHarness')).autoRunDocumentSelectorModuleMock()
);
vi.mock('../../../renderer/hooks/input/useTemplateAutocomplete', async () =>
	(await import('../../helpers/autoRunTestHarness')).useTemplateAutocompleteModuleMock()
);
vi.mock('../../../renderer/components/TemplateAutocompleteDropdown', async () =>
	(await import('../../helpers/autoRunTestHarness')).templateAutocompleteDropdownModuleMock()
);

const createDefaultProps = (overrides: Partial<React.ComponentProps<typeof AutoRun>> = {}) =>
	createAutoRunDefaultProps({
		sessionId: 'session-a',
		folderPath: '/test/folder-a',
		selectedFile: 'Phase 1',
		documentList: ['Phase 1', 'Phase 2'],
		content: '# Session A - Phase 1\n\nContent for session A.',
		...overrides,
	});

describe('AutoRun Session Isolation', () => {
	let mockMaestro: ReturnType<typeof configureAutoRunMaestroMock>;

	beforeEach(() => {
		mockMaestro = configureAutoRunMaestroMock();
		vi.useFakeTimers({ shouldAdvanceTime: true });
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.useRealTimers();
	});

	describe('Session Switching Content Isolation', () => {
		it('keeps actions readable when switching from an empty folder to a document', async () => {
			const empty = createDefaultProps({
				theme: THEMES['catppuccin-latte'],
				documentList: [],
				selectedFile: null,
				content: '',
			});
			const { rerender } = renderWithLayerStack(<AutoRun {...empty} />);
			const checkContrast = (button: HTMLElement, themeId: string) => {
				const ink = cssColorToHex(button.style.color);
				const fill = cssColorToHex(button.style.backgroundColor);
				const label = `${themeId} ${button.textContent}`;
				// Translucent or missing colors cannot be scored by contrastRatio.
				expect(ink, label).toBeTruthy();
				expect(fill, label).toBeTruthy();
				expect(contrastRatio(ink!, fill!), label).toBeGreaterThanOrEqual(AA_CONTRAST);
			};
			const run = screen.getByRole('button', { name: 'Run' });
			const changeFolder = screen.getByRole('button', { name: 'Change Folder' });
			for (const theme of Object.values(THEMES)) {
				rerender(<AutoRun {...empty} theme={theme} />);
				checkContrast(run, theme.id);
				checkContrast(changeFolder, theme.id);
			}
			const refresh = screen.getByRole('button', { name: 'Refresh' });
			await act(async () => {
				fireEvent.click(refresh);
			});
			expect(refresh).toBeDisabled();
			expect(empty.onRefresh).toHaveBeenCalledOnce();
			fireEvent.click(changeFolder);
			expect(empty.onOpenSetup).toHaveBeenCalledOnce();

			const populated = createDefaultProps({
				sessionId: 'session-b',
				folderPath: '/test/folder-b',
				theme: THEMES.pedurple,
			});
			rerender(<AutoRun {...populated} />);
			expect(changeFolder).not.toBeInTheDocument();
			checkContrast(screen.getByRole('button', { name: 'Run' }), populated.theme.id);
			checkContrast(screen.getByRole('button', { name: 'Preview' }), populated.theme.id);
		});

		it('editing doc "Phase 1" in Session A does not affect Session B\'s "Phase 1"', async () => {
			// Session A starts with its own content
			const sessionAContent = '# Session A - Phase 1\n\nOriginal content A.';
			const sessionBContent = '# Session B - Phase 1\n\nOriginal content B.';

			const propsA = createDefaultProps({
				sessionId: 'session-a',
				folderPath: '/projects/session-a/.maestro/playbooks',
				selectedFile: 'Phase 1',
				content: sessionAContent,
			});

			const { rerender } = renderWithLayerStack(<AutoRun {...propsA} />);

			// Edit content in Session A
			const textarea = screen.getByRole('textbox');
			expect(textarea).toHaveValue(sessionAContent);

			fireEvent.change(textarea, { target: { value: 'Modified content in Session A' } });
			expect(textarea).toHaveValue('Modified content in Session A');

			// Now switch to Session B - the content should reset to Session B's content
			const propsB = createDefaultProps({
				sessionId: 'session-b',
				folderPath: '/projects/session-b/.maestro/playbooks',
				selectedFile: 'Phase 1',
				content: sessionBContent,
			});

			rerender(<AutoRun {...propsB} />);

			// Session B should have its own content, not the modified Session A content
			expect(textarea).toHaveValue(sessionBContent);

			// Verify writeDoc was NOT called when switching sessions
			// (unsaved changes from Session A should be discarded, not auto-saved)
			expect(mockMaestro.autorun.writeDoc).not.toHaveBeenCalled();
		});

		it('switching back to Session A shows its content (not modified content from earlier)', async () => {
			const sessionAContent = '# Session A\n\nOriginal.';
			const sessionBContent = '# Session B\n\nDifferent.';

			const propsA = createDefaultProps({
				sessionId: 'session-a',
				content: sessionAContent,
			});

			const { rerender } = renderWithLayerStack(<AutoRun {...propsA} />);

			const textarea = screen.getByRole('textbox');

			// Edit in Session A (unsaved)
			fireEvent.change(textarea, { target: { value: 'Unsaved changes A' } });
			expect(textarea).toHaveValue('Unsaved changes A');

			// Switch to Session B
			const propsB = createDefaultProps({
				sessionId: 'session-b',
				content: sessionBContent,
			});
			rerender(<AutoRun {...propsB} />);
			expect(textarea).toHaveValue(sessionBContent);

			// Switch back to Session A with fresh content from props
			// (simulating re-loading from disk or state)
			rerender(<AutoRun {...propsA} />);

			// Should show Session A's original content from props, not the unsaved changes
			expect(textarea).toHaveValue(sessionAContent);
		});

		it('discards pending saves on session switch (no cross-session writes)', async () => {
			const propsA = createDefaultProps({
				sessionId: 'session-a',
				folderPath: '/path/a',
				selectedFile: 'doc-a',
				content: 'Content A',
			});

			const { rerender } = renderWithLayerStack(<AutoRun {...propsA} />);

			const textarea = screen.getByRole('textbox');

			// Make changes in Session A
			fireEvent.change(textarea, { target: { value: 'Modified A' } });

			// Before any auto-save could trigger, switch to Session B
			const propsB = createDefaultProps({
				sessionId: 'session-b',
				folderPath: '/path/b',
				selectedFile: 'doc-b',
				content: 'Content B',
			});
			rerender(<AutoRun {...propsB} />);

			// Verify no writeDoc was called for Session A's folder/file
			expect(mockMaestro.autorun.writeDoc).not.toHaveBeenCalledWith(
				'/path/a',
				'doc-a.md',
				expect.anything()
			);
		});
	});

	describe('Document Switching Within Same Session', () => {
		it('switching documents within same session loads new document content', async () => {
			const doc1Content = '# Document 1\n\nContent 1.';
			const doc2Content = '# Document 2\n\nContent 2.';

			const props = createDefaultProps({
				sessionId: 'session-a',
				selectedFile: 'doc1',
				content: doc1Content,
			});

			const { rerender } = renderWithLayerStack(<AutoRun {...props} />);

			const textarea = screen.getByRole('textbox');
			expect(textarea).toHaveValue(doc1Content);

			// Edit doc1
			fireEvent.change(textarea, { target: { value: 'Modified doc1' } });
			expect(textarea).toHaveValue('Modified doc1');

			// Switch to doc2 within same session
			rerender(<AutoRun {...props} selectedFile="doc2" content={doc2Content} />);

			// Should show doc2 content
			expect(textarea).toHaveValue(doc2Content);
		});

		it('unsaved changes are discarded when switching documents (manual save model)', async () => {
			const doc1Content = 'Original doc1';

			const props = createDefaultProps({
				selectedFile: 'doc1',
				content: doc1Content,
			});

			const { rerender } = renderWithLayerStack(<AutoRun {...props} />);

			const textarea = screen.getByRole('textbox');
			fireEvent.change(textarea, { target: { value: 'Unsaved changes' } });

			// Switch document
			rerender(<AutoRun {...props} selectedFile="doc2" content="Doc 2 content" />);

			// No auto-save should occur
			expect(mockMaestro.autorun.writeDoc).not.toHaveBeenCalled();
		});
	});

	describe('contentVersion Force Sync', () => {
		it('contentVersion change syncs a clean editor without session/document change, never a draft', async () => {
			const originalContent = 'Original content';
			const externallyModifiedContent = 'Externally modified by file watcher';

			const props = createDefaultProps({
				sessionId: 'session-a',
				selectedFile: 'doc1',
				content: originalContent,
				contentVersion: 1,
			});

			const { rerender } = renderWithLayerStack(<AutoRun {...props} />);

			const textarea = screen.getByRole('textbox');
			expect(textarea).toHaveValue(originalContent);

			// User edits locally
			fireEvent.change(textarea, { target: { value: 'Local edits' } });
			expect(textarea).toHaveValue('Local edits');

			// External change detected (file watcher) - contentVersion incremented
			rerender(<AutoRun {...props} content={externallyModifiedContent} contentVersion={2} />);

			// Unsaved edits are never overwritten by a disk change
			expect(textarea).toHaveValue('Local edits');

			// Once the draft is discarded, the next external change syncs straight in
			fireEvent.change(textarea, { target: { value: externallyModifiedContent } });
			rerender(<AutoRun {...props} content="Second external change" contentVersion={3} />);
			expect(textarea).toHaveValue('Second external change');
		});

		it('contentVersion without change does not overwrite local edits', async () => {
			const originalContent = 'Original';

			const props = createDefaultProps({
				content: originalContent,
				contentVersion: 1,
			});

			const { rerender } = renderWithLayerStack(<AutoRun {...props} />);

			const textarea = screen.getByRole('textbox');
			fireEvent.change(textarea, { target: { value: 'Local edits' } });

			// Rerender with same contentVersion (no external change)
			rerender(<AutoRun {...props} content="Some prop update" contentVersion={1} />);

			// Local edits should be preserved
			expect(textarea).toHaveValue('Local edits');
		});
	});

	describe('Save/Revert with Session Context', () => {
		it('save writes to current session folder/file only', async () => {
			const props = createDefaultProps({
				sessionId: 'session-a',
				folderPath: '/session-a-folder',
				selectedFile: 'my-doc',
				content: 'Original',
			});

			renderWithLayerStack(<AutoRun {...props} />);

			const textarea = screen.getByRole('textbox');
			fireEvent.change(textarea, { target: { value: 'New content' } });

			// Click save button
			const saveButton = screen.getByText('Save');
			fireEvent.click(saveButton);

			// Should save to correct path
			expect(mockMaestro.autorun.writeDoc).toHaveBeenCalledWith(
				'/session-a-folder',
				'my-doc.md',
				'New content',
				undefined // sshRemoteId (undefined for local sessions)
			);

			// Should NOT be called with any other path
			expect(mockMaestro.autorun.writeDoc).toHaveBeenCalledTimes(1);
		});

		it('revert restores saved content without writing to disk', async () => {
			const originalContent = 'Original saved content';

			const props = createDefaultProps({
				content: originalContent,
			});

			renderWithLayerStack(<AutoRun {...props} />);

			const textarea = screen.getByRole('textbox');

			// Make changes
			fireEvent.change(textarea, { target: { value: 'Changed content' } });
			expect(textarea).toHaveValue('Changed content');

			// Click revert
			const revertButton = screen.getByText('Revert');
			fireEvent.click(revertButton);

			// Should restore original
			expect(textarea).toHaveValue(originalContent);

			// No disk write should occur
			expect(mockMaestro.autorun.writeDoc).not.toHaveBeenCalled();
		});
	});

	describe('Dirty State Tracking Per Session', () => {
		it('dirty state resets when switching sessions', async () => {
			const props = createDefaultProps({
				sessionId: 'session-a',
				content: 'Original',
			});

			const { rerender } = renderWithLayerStack(<AutoRun {...props} />);

			const textarea = screen.getByRole('textbox');

			// Make changes - should show Save/Revert buttons
			fireEvent.change(textarea, { target: { value: 'Dirty content' } });
			expect(screen.getByText('Save')).toBeInTheDocument();
			expect(screen.getByText('Revert')).toBeInTheDocument();

			// Switch session
			rerender(<AutoRun {...props} sessionId="session-b" content="Session B content" />);

			// Dirty state should be reset (no Save/Revert buttons)
			expect(screen.queryByText('Save')).not.toBeInTheDocument();
			expect(screen.queryByText('Revert')).not.toBeInTheDocument();
		});

		it('dirty state resets when switching documents', async () => {
			const props = createDefaultProps({
				selectedFile: 'doc1',
				content: 'Doc 1 content',
			});

			const { rerender } = renderWithLayerStack(<AutoRun {...props} />);

			const textarea = screen.getByRole('textbox');

			// Make changes
			fireEvent.change(textarea, { target: { value: 'Modified' } });
			expect(screen.getByText('Save')).toBeInTheDocument();

			// Switch document
			rerender(<AutoRun {...props} selectedFile="doc2" content="Doc 2 content" />);

			// Dirty state should be reset
			expect(screen.queryByText('Save')).not.toBeInTheDocument();
		});
	});

	describe('Rapid Session Switching', () => {
		it('handles rapid session switches without content leakage', async () => {
			const sessions = [
				{ id: 'session-1', content: 'Content 1' },
				{ id: 'session-2', content: 'Content 2' },
				{ id: 'session-3', content: 'Content 3' },
			];

			const baseProps = createDefaultProps();

			const { rerender } = renderWithLayerStack(
				<AutoRun {...baseProps} sessionId={sessions[0].id} content={sessions[0].content} />
			);

			const textarea = screen.getByRole('textbox');

			// Rapid switching
			for (let i = 0; i < 10; i++) {
				const session = sessions[i % sessions.length];
				rerender(<AutoRun {...baseProps} sessionId={session.id} content={session.content} />);
			}

			// Final session should show its content
			const finalSession = sessions[9 % sessions.length];
			expect(textarea).toHaveValue(finalSession.content);

			// No writes should have occurred during switching
			expect(mockMaestro.autorun.writeDoc).not.toHaveBeenCalled();
		});

		it('edits during rapid switches are isolated', async () => {
			const baseProps = createDefaultProps();

			const { rerender } = renderWithLayerStack(
				<AutoRun {...baseProps} sessionId="session-1" content="Content 1" />
			);

			const textarea = screen.getByRole('textbox');

			// Edit in session 1
			fireEvent.change(textarea, { target: { value: 'Edit 1' } });

			// Quickly switch to session 2
			rerender(<AutoRun {...baseProps} sessionId="session-2" content="Content 2" />);
			expect(textarea).toHaveValue('Content 2');

			// Edit in session 2
			fireEvent.change(textarea, { target: { value: 'Edit 2' } });

			// Switch back to session 1
			rerender(<AutoRun {...baseProps} sessionId="session-1" content="Content 1" />);

			// Should show session 1's original content (unsaved edits were discarded)
			expect(textarea).toHaveValue('Content 1');
		});
	});

	describe('Focus Management on Session Switch', () => {
		it('focuses textarea after session switch in edit mode', async () => {
			const props = createDefaultProps({ mode: 'edit' });

			const { rerender } = renderWithLayerStack(<AutoRun {...props} sessionId="session-1" />);

			// Switch session
			rerender(<AutoRun {...props} sessionId="session-2" content="Session 2 content" />);

			// Wait for focus to be set
			await waitFor(() => {
				const textarea = screen.getByRole('textbox');
				// The component should attempt to focus the textarea
				// (actual focus might not work in jsdom but we can verify the element exists)
				expect(textarea).toBeInTheDocument();
			});
		});
	});

	describe('Imperative Handle with Sessions', () => {
		it('isDirty reflects current session state', async () => {
			const ref = React.createRef<AutoRunHandle>();
			const props = createDefaultProps({ content: 'Original' });

			const { rerender } = renderWithLayerStack(
				<AutoRun {...props} ref={ref} sessionId="session-1" />
			);

			// Initially not dirty
			expect(ref.current?.isDirty()).toBe(false);

			// Make changes
			const textarea = screen.getByRole('textbox');
			fireEvent.change(textarea, { target: { value: 'Modified' } });
			expect(ref.current?.isDirty()).toBe(true);

			// Switch session - dirty state should reset
			rerender(<AutoRun {...props} ref={ref} sessionId="session-2" content="Session 2" />);
			expect(ref.current?.isDirty()).toBe(false);
		});

		it('save via ref writes to correct session', async () => {
			const ref = React.createRef<AutoRunHandle>();
			const props = createDefaultProps({
				sessionId: 'session-a',
				folderPath: '/folder-a',
				selectedFile: 'doc-a',
				content: 'Original',
			});

			renderWithLayerStack(<AutoRun {...props} ref={ref} />);

			const textarea = screen.getByRole('textbox');
			fireEvent.change(textarea, { target: { value: 'Modified' } });

			// Save via ref
			await act(async () => {
				await ref.current?.save();
			});

			expect(mockMaestro.autorun.writeDoc).toHaveBeenCalledWith(
				'/folder-a',
				'doc-a.md',
				'Modified',
				undefined // sshRemoteId (undefined for local sessions)
			);
		});
	});
});

describe('AutoRun Folder Path Isolation', () => {
	let mockMaestro: ReturnType<typeof configureAutoRunMaestroMock>;

	beforeEach(() => {
		mockMaestro = configureAutoRunMaestroMock();
		vi.useFakeTimers({ shouldAdvanceTime: true });
	});

	afterEach(() => {
		vi.clearAllMocks();
		vi.useRealTimers();
	});

	it('different sessions can have different folder paths', async () => {
		const propsA = createDefaultProps({
			sessionId: 'session-a',
			folderPath: '/projects/alpha/.maestro/playbooks',
			selectedFile: 'Phase 1',
			content: 'Alpha project content',
		});

		const { rerender } = renderWithLayerStack(<AutoRun {...propsA} />);

		const textarea = screen.getByRole('textbox');
		expect(textarea).toHaveValue('Alpha project content');

		// Switch to session B with different folder
		const propsB = createDefaultProps({
			sessionId: 'session-b',
			folderPath: '/projects/beta/.maestro/playbooks',
			selectedFile: 'Phase 1',
			content: 'Beta project content',
		});

		rerender(<AutoRun {...propsB} />);
		expect(textarea).toHaveValue('Beta project content');
	});

	it('saving writes to session-specific folder path', async () => {
		const props = createDefaultProps({
			sessionId: 'session-specific',
			folderPath: '/unique/session/path',
			selectedFile: 'unique-doc',
			content: 'Original',
		});

		renderWithLayerStack(<AutoRun {...props} />);

		const textarea = screen.getByRole('textbox');
		fireEvent.change(textarea, { target: { value: 'Changed' } });

		fireEvent.click(screen.getByText('Save'));

		expect(mockMaestro.autorun.writeDoc).toHaveBeenCalledWith(
			'/unique/session/path',
			'unique-doc.md',
			'Changed',
			undefined // sshRemoteId (undefined for local sessions)
		);
	});
});
