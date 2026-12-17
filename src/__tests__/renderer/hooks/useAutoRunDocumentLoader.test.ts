/**
 * Tests for useAutoRunDocumentLoader hook
 *
 * Tests cover:
 * - countTasksInContent helper - counts markdown task items
 * - loadTaskCounts - loads and counts tasks for each document
 * - Document loading effect - loads docs when activeSession has autoRunFolderPath
 * - Document loading - skips when no activeSession or no autoRunFolderPath
 * - File watching setup and cleanup
 * - SSH remote ID resolution for document loading
 * - Error handling during document loading
 * - isLoadingDocuments state during loading
 * - Content reload on file change event
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { resetStores } from '../../helpers/resetStores';
import { renderHook, act, waitFor, cleanup } from '@testing-library/react';
import { captureException } from '@sentry/electron/renderer';
import { BridgeTransportError } from '../../../shared/bridgeError';
import type { Session } from '../../../renderer/types';
import { createMockSessionWithTab } from '../../helpers/mockSession';

vi.unmock('../../../renderer/utils/sentry');
vi.mock('@sentry/electron/renderer', () => ({ captureException: vi.fn() }));

// ============================================================================
// Now import the hook and stores
// ============================================================================

import { useAutoRunDocumentLoader } from '../../../renderer/hooks/batch/useAutoRunDocumentLoader';
import { setSentrySdk } from '../../../renderer/utils/sentry';
import { useSessionStore } from '../../../renderer/stores/sessionStore';
import { useBatchStore } from '../../../renderer/stores/batchStore';
import { countMarkdownTasks } from '../../../shared/markdownTaskScan';

// ============================================================================
// Helpers
// ============================================================================

// Thin wrapper: pre-populates an AI tab so the auto run doc loader has a
// tab to hydrate.
function createMockSession(overrides: Partial<Session> = {}): Session {
	return createMockSessionWithTab({ name: 'Test Agent', createdAt: Date.now(), ...overrides }, {
		label: 'AI',
		type: 'ai',
	} as any);
}

// ============================================================================
// Mock autorun IPC
// ============================================================================

const mockListDocs = vi.mocked(window.maestro.autorun.listDocs);
const mockReadDoc = vi.mocked(window.maestro.autorun.readDoc);
const mockCountTasks = vi.mocked(window.maestro.autorun.countTasks);
const mockWatchFolder = vi.mocked(window.maestro.autorun.watchFolder);
const mockOnFileChanged = vi.mocked(window.maestro.autorun.onFileChanged);
const mockUnwatchFolder = vi.mocked(window.maestro.autorun.unwatchFolder);

// ============================================================================
// Setup / Teardown
// ============================================================================

beforeEach(() => {
	vi.clearAllMocks();
	setSentrySdk({ captureException, captureMessage: vi.fn() });

	// Reset stores to clean state
	resetStores(useSessionStore, useBatchStore);

	// Default mock implementations
	mockListDocs.mockReset().mockResolvedValue({ success: true, files: [], tree: [] } as never);
	mockReadDoc.mockReset().mockResolvedValue({ success: true, content: '' } as never);
	// `autorun:countTasks` stands in for the main process: it reads each
	// document (through mockReadDoc, so tests keep describing file contents
	// there) and returns only the counts, plus the captured document's content.
	mockCountTasks
		.mockReset()
		.mockImplementation(
			async (folder: string, docs: string[], sshRemoteId?: string, capture?: string) => {
				const counts: Record<string, { completed: number; total: number }> = {};
				const unreadable: string[] = [];
				let capturedContent: string | undefined;
				for (const doc of docs) {
					let result: { success: boolean; content?: string | null } | undefined;
					try {
						result = await mockReadDoc(folder, doc + '.md', sshRemoteId);
					} catch {
						result = undefined;
					}
					if (!result?.success) {
						unreadable.push(doc);
						continue;
					}
					const content = result.content || '';
					const c = countMarkdownTasks(content);
					counts[doc] = { completed: c.checked, total: c.total };
					if (doc === capture) capturedContent = content;
				}
				return { success: true, counts, unreadable, capturedContent };
			}
		);
	mockWatchFolder.mockReset().mockResolvedValue(undefined as never);
	mockOnFileChanged.mockReset().mockReturnValue(vi.fn()); // returns unsubscribe fn
	mockUnwatchFolder.mockReset().mockResolvedValue(undefined as never);
});

afterEach(() => {
	setSentrySdk(null);
	cleanup();
	vi.restoreAllMocks();
});

// ============================================================================
// Tests
// ============================================================================

describe('useAutoRunDocumentLoader', () => {
	// ========================================================================
	// Return shape
	// ========================================================================

	describe('initialization', () => {
		it('returns loadTaskCounts function', async () => {
			const { result } = renderHook(() => useAutoRunDocumentLoader());

			expect(result.current).toHaveProperty('loadTaskCounts');
			expect(typeof result.current.loadTaskCounts).toBe('function');
		});
	});

	// ========================================================================
	// countTasksInContent (tested indirectly via loadTaskCounts)
	// ========================================================================

	describe('countTasksInContent (via loadTaskCounts)', () => {
		it('counts zero tasks when content has no task items', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: ['doc1'], tree: [] });
			mockReadDoc.mockResolvedValue({
				success: true,
				content: '# A header\n\nSome regular text\n- A plain list item',
			});

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			// loadTaskCounts excludes docs with 0 total tasks from the returned map
			const counts = await act(async () => result.current.loadTaskCounts('/docs', ['doc1']));

			// No tasks found → not added to map
			expect(counts.size).toBe(0);
		});

		it('counts only completed tasks (- [x]) correctly', async () => {
			const content = '- [x] Done task one\n- [x] Done task two\n- [x] Done task three';
			mockReadDoc.mockResolvedValue({ success: true, content });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () => result.current.loadTaskCounts('/docs', ['myDoc']));

			expect(counts.get('myDoc')).toEqual({ completed: 3, total: 3 });
		});

		it('counts only unchecked tasks (- [ ]) correctly', async () => {
			const content = '- [ ] Todo one\n- [ ] Todo two';
			mockReadDoc.mockResolvedValue({ success: true, content });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () => result.current.loadTaskCounts('/docs', ['myDoc']));

			expect(counts.get('myDoc')).toEqual({ completed: 0, total: 2 });
		});

		it('counts mixed completed and unchecked tasks', async () => {
			const content = [
				'# Sprint Tasks',
				'',
				'- [x] Task one done',
				'- [ ] Task two pending',
				'- [x] Task three done',
				'- [ ] Task four pending',
				'- [ ] Task five pending',
			].join('\n');
			mockReadDoc.mockResolvedValue({ success: true, content });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () => result.current.loadTaskCounts('/docs', ['sprint']));

			expect(counts.get('sprint')).toEqual({ completed: 2, total: 5 });
		});

		it('handles asterisk bullet syntax (* [x] and * [ ])', async () => {
			const content = '* [x] Starred done\n* [ ] Starred pending';
			mockReadDoc.mockResolvedValue({ success: true, content });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () => result.current.loadTaskCounts('/docs', ['starred']));

			expect(counts.get('starred')).toEqual({ completed: 1, total: 2 });
		});

		it('handles indented task items', async () => {
			const content = '  - [x] Indented done\n    - [ ] Nested pending';
			mockReadDoc.mockResolvedValue({ success: true, content });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () => result.current.loadTaskCounts('/docs', ['indented']));

			expect(counts.get('indented')).toEqual({ completed: 1, total: 2 });
		});
	});

	// ========================================================================
	// loadTaskCounts
	// ========================================================================

	describe('loadTaskCounts', () => {
		it('loads and counts tasks for multiple documents in parallel', async () => {
			mockReadDoc.mockImplementation((_folder, docPath) => {
				if (docPath === 'alpha.md') {
					return Promise.resolve({ success: true, content: '- [x] Done\n- [ ] Pending' });
				}
				if (docPath === 'beta.md') {
					return Promise.resolve({ success: true, content: '- [x] All done' });
				}
				return Promise.resolve({ success: true, content: '' });
			});

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () =>
				result.current.loadTaskCounts('/docs', ['alpha', 'beta'])
			);

			expect(mockReadDoc).toHaveBeenCalledWith('/docs', 'alpha.md', undefined);
			expect(mockReadDoc).toHaveBeenCalledWith('/docs', 'beta.md', undefined);
			expect(counts.get('alpha')).toEqual({ completed: 1, total: 2 });
			expect(counts.get('beta')).toEqual({ completed: 1, total: 1 });
		});

		it('appends .md extension when calling readDoc', async () => {
			mockReadDoc.mockResolvedValue({ success: true, content: '- [x] Task' });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			await act(async () => result.current.loadTaskCounts('/my/folder', ['my-doc']));

			expect(mockReadDoc).toHaveBeenCalledWith('/my/folder', 'my-doc.md', undefined);
		});

		it('passes sshRemoteId to readDoc when provided', async () => {
			mockReadDoc.mockResolvedValue({ success: true, content: '- [x] Done' });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			await act(async () => result.current.loadTaskCounts('/docs', ['remoteDoc'], 'remote-abc'));

			expect(mockReadDoc).toHaveBeenCalledWith('/docs', 'remoteDoc.md', 'remote-abc');
		});

		it('excludes documents with zero total tasks from result map', async () => {
			mockReadDoc.mockResolvedValue({ success: true, content: 'No tasks here at all' });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () => result.current.loadTaskCounts('/docs', ['empty-doc']));

			expect(counts.has('empty-doc')).toBe(false);
			expect(counts.size).toBe(0);
		});

		it('skips documents where readDoc returns success: false', async () => {
			mockReadDoc.mockResolvedValue({ success: false, content: undefined });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () => result.current.loadTaskCounts('/docs', ['failed-doc']));

			expect(counts.has('failed-doc')).toBe(false);
		});

		it('skips documents where readDoc returns no content', async () => {
			mockReadDoc.mockResolvedValue({ success: true, content: null });

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () => result.current.loadTaskCounts('/docs', ['null-doc']));

			expect(counts.has('null-doc')).toBe(false);
		});

		it('ignores errors for individual documents and continues', async () => {
			mockReadDoc.mockImplementation((_folder, docPath) => {
				if (docPath === 'bad.md') {
					return Promise.reject(new Error('Read error'));
				}
				return Promise.resolve({ success: true, content: '- [x] Done' });
			});

			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () => result.current.loadTaskCounts('/docs', ['bad', 'good']));

			// 'bad' fails but 'good' still counted
			expect(counts.has('bad')).toBe(false);
			expect(counts.get('good')).toEqual({ completed: 1, total: 1 });
		});

		it('returns empty map when no documents provided', async () => {
			const { result } = renderHook(() => useAutoRunDocumentLoader());

			const counts = await act(async () => result.current.loadTaskCounts('/docs', []));

			expect(counts.size).toBe(0);
			expect(mockReadDoc).not.toHaveBeenCalled();
		});
	});

	// ========================================================================
	// Document loading effect
	// ========================================================================

	describe('document loading effect', () => {
		it('loads documents when activeSession has autoRunFolderPath', async () => {
			const files = ['doc-one', 'doc-two'];
			const tree = [
				{ name: 'doc-one', type: 'file' },
				{ name: 'doc-two', type: 'file' },
			];
			mockListDocs.mockResolvedValue({ success: true, files, tree });
			mockReadDoc.mockResolvedValue({ success: true, content: '' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/my/autorun/docs',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(useBatchStore.getState().documentList).toEqual(files);
			});

			expect(mockListDocs).toHaveBeenCalledWith('/my/autorun/docs', undefined);
			expect(useBatchStore.getState().documentTree).toEqual(tree);
		});

		it('clears document list when no activeSession', async () => {
			// Pre-populate store with stale data
			useBatchStore.setState({
				documentList: ['stale-doc'],
				documentTree: [{ name: 'stale-doc' } as any],
				documentTaskCounts: new Map([['stale-doc', { completed: 1, total: 1 }]]),
			});

			useSessionStore.setState({ sessions: [], activeSessionId: '' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(useBatchStore.getState().documentList).toEqual([]);
			});

			expect(useBatchStore.getState().documentTree).toEqual([]);
			expect(useBatchStore.getState().documentTaskCounts.size).toBe(0);
		});

		it('clears document list when activeSession has no autoRunFolderPath', async () => {
			useBatchStore.setState({
				documentList: ['old-doc'],
				documentTree: [],
				documentTaskCounts: new Map(),
			});

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(useBatchStore.getState().documentList).toEqual([]);
			});

			expect(mockListDocs).not.toHaveBeenCalled();
		});

		it('sets isLoadingDocuments true before loading and false after', async () => {
			let resolveList: (v: any) => void;
			const listPromise = new Promise((res) => {
				resolveList = res;
			});
			mockListDocs.mockReturnValue(listPromise);

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			// Becomes true while loading
			await waitFor(() => {
				expect(useBatchStore.getState().isLoadingDocuments).toBe(true);
			});

			// Resolve the list fetch
			await act(async () => {
				resolveList!({ success: true, files: [], tree: [] });
			});

			await waitFor(() => {
				expect(useBatchStore.getState().isLoadingDocuments).toBe(false);
			});
		});

		it('sets isLoadingDocuments to false even when listDocs fails', async () => {
			mockListDocs.mockResolvedValue({ success: false });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(useBatchStore.getState().isLoadingDocuments).toBe(false);
			});
		});

		it('loads task counts for all documents returned by listDocs', async () => {
			const files = ['sprint', 'backlog'];
			mockListDocs.mockResolvedValue({ success: true, files, tree: [] });
			mockReadDoc.mockImplementation((_folder, docPath) => {
				if (docPath === 'sprint.md') {
					return Promise.resolve({ success: true, content: '- [x] Done\n- [ ] Pending' });
				}
				return Promise.resolve({ success: true, content: '- [ ] Not started' });
			});

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/work',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				const counts = useBatchStore.getState().documentTaskCounts;
				expect(counts.has('sprint')).toBe(true);
				expect(counts.has('backlog')).toBe(true);
			});

			const counts = useBatchStore.getState().documentTaskCounts;
			expect(counts.get('sprint')).toEqual({ completed: 1, total: 2 });
			expect(counts.get('backlog')).toEqual({ completed: 0, total: 1 });
		});

		it('does not call listDocs when listResult.success is false', async () => {
			mockListDocs.mockResolvedValue({ success: false });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(useBatchStore.getState().isLoadingDocuments).toBe(false);
			});

			// readDoc should not be called when listDocs fails
			expect(mockReadDoc).not.toHaveBeenCalled();
		});

		it('handles listDocs returning undefined files gracefully', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: undefined, tree: undefined });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(useBatchStore.getState().documentList).toEqual([]);
			});

			expect(useBatchStore.getState().documentTree).toEqual([]);
		});

		it('still loads the list when the selected file changes while the list is loading', async () => {
			// Switching to an agent mid-run: auto-follow selects the active document
			// while the first list load is still in flight, which cancels that load.
			// The next pass must reload the list rather than fetch only the file.
			let resolveFirstList: (v: any) => void;
			mockListDocs
				.mockReturnValueOnce(
					new Promise((res) => {
						resolveFirstList = res;
					})
				)
				.mockResolvedValue({ success: true, files: ['doc-a', 'doc-b'], tree: [] });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'doc-a',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());
			await waitFor(() => expect(mockListDocs).toHaveBeenCalledTimes(1));

			act(() => {
				useSessionStore.setState({
					sessions: [{ ...session, autoRunSelectedFile: 'doc-b' }],
				});
			});

			await act(async () => {
				resolveFirstList!({ success: true, files: ['doc-a', 'doc-b'], tree: [] });
			});

			await waitFor(() => {
				expect(useBatchStore.getState().documentList).toEqual(['doc-a', 'doc-b']);
			});
			expect(mockListDocs).toHaveBeenCalledTimes(2);
			expect(useBatchStore.getState().isLoadingDocuments).toBe(false);
		});

		it('fetches only the file when the selection changes after the list has loaded', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a', 'doc-b'], tree: [] });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'doc-a',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());
			await waitFor(() => {
				expect(useBatchStore.getState().documentList).toEqual(['doc-a', 'doc-b']);
			});

			const readsBefore = mockReadDoc.mock.calls.length;
			act(() => {
				useSessionStore.setState({
					sessions: [{ ...useSessionStore.getState().sessions[0], autoRunSelectedFile: 'doc-b' }],
				});
			});

			await waitFor(() => {
				expect(mockReadDoc.mock.calls.length).toBe(readsBefore + 1);
			});
			expect(mockReadDoc.mock.calls[readsBefore]).toEqual(['/docs', 'doc-b.md', undefined]);
			expect(mockListDocs).toHaveBeenCalledTimes(1);
		});
	});

	// ========================================================================
	// SSH remote ID resolution
	// ========================================================================

	describe('SSH remote ID resolution', () => {
		it('uses sshRemoteId from session when present', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: [], tree: [] });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/remote/docs',
				sshRemoteId: 'ssh-remote-xyz',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockListDocs).toHaveBeenCalledWith('/remote/docs', 'ssh-remote-xyz');
			});
		});

		it('falls back to sessionSshRemoteConfig.remoteId when sshRemoteId is absent', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: [], tree: [] });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/remote/docs',
				sshRemoteId: undefined,
				sessionSshRemoteConfig: {
					enabled: true,
					remoteId: 'config-remote-id',
				},
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockListDocs).toHaveBeenCalledWith('/remote/docs', 'config-remote-id');
			});
		});

		it('uses no remote ID when neither sshRemoteId nor sessionSshRemoteConfig is set', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: [], tree: [] });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/local/docs',
				sshRemoteId: undefined,
				sessionSshRemoteConfig: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockListDocs).toHaveBeenCalledWith('/local/docs', undefined);
			});
		});

		it('passes SSH remote ID to loadTaskCounts during initial load', async () => {
			const files = ['task-doc'];
			mockListDocs.mockResolvedValue({ success: true, files, tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '- [x] Done' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/remote/docs',
				sshRemoteId: 'my-ssh-remote',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockReadDoc).toHaveBeenCalledWith('/remote/docs', 'task-doc.md', 'my-ssh-remote');
			});
		});
	});

	// ========================================================================
	// Content reload for selected file
	// ========================================================================

	describe('selected file content loading', () => {
		it('reads and stores content for autoRunSelectedFile when session has one', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: ['my-doc'], tree: [] });
			mockReadDoc.mockImplementation((_folder, docPath) => {
				if (docPath === 'my-doc.md') {
					return Promise.resolve({ success: true, content: '# My Document\n\n- [x] Done' });
				}
				return Promise.resolve({ success: true, content: '' });
			});

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'my-doc',
				autoRunContent: '',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				const sessions = useSessionStore.getState().sessions;
				const updated = sessions.find((s) => s.id === 'session-1');
				expect(updated?.autoRunContent).toBe('# My Document\n\n- [x] Done');
			});
		});

		it('increments autoRunContentVersion when loading selected file content', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: ['doc'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: 'some content' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'doc',
				autoRunContent: '',
				autoRunContentVersion: 5,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				const sessions = useSessionStore.getState().sessions;
				const updated = sessions.find((s) => s.id === 'session-1');
				expect(updated?.autoRunContentVersion).toBe(6);
			});
		});

		it('sets autoRunContent to empty string when readDoc fails for selected file', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: ['doc'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: false, content: undefined });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'doc',
				autoRunContent: 'old content',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				const sessions = useSessionStore.getState().sessions;
				const updated = sessions.find((s) => s.id === 'session-1');
				expect(updated?.autoRunContent).toBe('');
			});
		});

		it('does not call readDoc for selected file when no autoRunSelectedFile', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: [], tree: [] });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(useBatchStore.getState().isLoadingDocuments).toBe(false);
			});

			// readDoc should only be called for task counts (no files), not for selected file
			expect(mockReadDoc).not.toHaveBeenCalled();
		});

		it('only updates the active session, not other sessions', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: ['doc'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: 'active content' });

			const session1 = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'doc',
				autoRunContent: 'original',
			});
			const session2 = createMockSession({
				id: 'session-2',
				autoRunFolderPath: undefined,
				autoRunContent: 'untouched',
			});
			useSessionStore.setState({
				sessions: [session1, session2],
				activeSessionId: 'session-1',
			});

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				const sessions = useSessionStore.getState().sessions;
				const s1 = sessions.find((s) => s.id === 'session-1');
				expect(s1?.autoRunContent).toBe('active content');
			});

			const sessions = useSessionStore.getState().sessions;
			const s2 = sessions.find((s) => s.id === 'session-2');
			expect(s2?.autoRunContent).toBe('untouched');
		});
	});

	// ========================================================================
	// File watching setup and cleanup
	// ========================================================================

	describe('file watching', () => {
		it.each(['watch', 'unwatch'])(
			'handles a rejected %s without an unhandled promise or retry',
			async (operation) => {
				const error = new Error('bridge disconnected: Submission uncertainty');
				const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
				(operation === 'watch' ? mockWatchFolder : mockUnwatchFolder).mockRejectedValue(error);
				const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/docs' });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { unmount } = renderHook(() => useAutoRunDocumentLoader());
				await act(async () => {});
				unmount();
				await act(async () => {});
				expect(warning).toHaveBeenCalledWith(`[AutoRun] Failed to ${operation} folder`, error);
				expect(captureException).toHaveBeenCalledWith(error, {
					extra: { operation: `useAutoRunDocumentLoader.${operation}Folder` },
				});
				expect(mockWatchFolder).toHaveBeenCalledTimes(1);
				expect(mockUnwatchFolder).toHaveBeenCalledTimes(1);
				if (operation === 'watch') expect(mockOnFileChanged).not.toHaveBeenCalled();
			}
		);

		it.each(['watch', 'unwatch'])(
			'reports an unexpected %s failure without retrying',
			async (operation) => {
				const error = new Error(`No handler registered for autorun:${operation}Folder`);
				const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
				(operation === 'watch' ? mockWatchFolder : mockUnwatchFolder).mockRejectedValueOnce(error);
				const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/docs' });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { unmount } = renderHook(() => useAutoRunDocumentLoader());
				await act(async () => {});
				unmount();
				await act(async () => {});
				expect(warning).toHaveBeenCalledWith(`[AutoRun] Failed to ${operation} folder`, error);
				expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
					extra: { operation: `useAutoRunDocumentLoader.${operation}Folder` },
				});
				expect(mockWatchFolder).toHaveBeenCalledTimes(1);
				expect(mockUnwatchFolder).toHaveBeenCalledTimes(1);
				if (operation === 'watch') expect(mockOnFileChanged).not.toHaveBeenCalled();
			}
		);

		it.each(['watch', 'unwatch'])(
			'keeps an expected %s bridge outage out of Sentry',
			async (operation) => {
				const error = new BridgeTransportError('reconnecting', 'BRIDGE_RECONNECTING');
				const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
				(operation === 'watch' ? mockWatchFolder : mockUnwatchFolder).mockRejectedValueOnce(error);
				const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/docs' });
				useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
				const { unmount } = renderHook(() => useAutoRunDocumentLoader());
				await act(async () => {});
				unmount();
				await act(async () => {});
				expect(warning).toHaveBeenCalledWith(`[AutoRun] Failed to ${operation} folder`, error);
				expect(captureException).not.toHaveBeenCalled();
				expect(mockWatchFolder).toHaveBeenCalledTimes(1);
				expect(mockUnwatchFolder).toHaveBeenCalledTimes(1);
			}
		);

		it('reports an exception while subscribing to file changes', async () => {
			const error = new Error('File change subscription failed');
			const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
			mockOnFileChanged.mockImplementationOnce(() => {
				throw error;
			});
			const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/docs' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });
			const { unmount } = renderHook(() => useAutoRunDocumentLoader());
			await act(async () => {});
			unmount();
			await act(async () => {});
			expect(warning).toHaveBeenCalledWith('[AutoRun] Failed to watch folder', error);
			expect(captureException).toHaveBeenCalledExactlyOnceWith(error, {
				extra: { operation: 'useAutoRunDocumentLoader.watchFolder' },
			});
			expect(mockWatchFolder).toHaveBeenCalledTimes(1);
			expect(mockOnFileChanged).toHaveBeenCalledTimes(1);
			expect(mockUnwatchFolder).toHaveBeenCalledTimes(1);
		});

		it('calls watchFolder when session has autoRunFolderPath', async () => {
			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/watch/this',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockWatchFolder).toHaveBeenCalledWith('/watch/this', undefined);
			});
		});

		it('does not call watchFolder when no autoRunFolderPath', async () => {
			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: undefined,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			// Allow effects to settle
			await act(async () => {});

			expect(mockWatchFolder).not.toHaveBeenCalled();
		});

		it('does not call watchFolder when no session', async () => {
			useSessionStore.setState({ sessions: [], activeSessionId: '' });

			renderHook(() => useAutoRunDocumentLoader());

			await act(async () => {});

			expect(mockWatchFolder).not.toHaveBeenCalled();
		});

		it('passes sshRemoteId to watchFolder', async () => {
			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/remote/watch',
				sshRemoteId: 'remote-watch-id',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockWatchFolder).toHaveBeenCalledWith('/remote/watch', 'remote-watch-id');
			});
		});

		it('subscribes to onFileChanged events', async () => {
			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/my/folder',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockOnFileChanged).toHaveBeenCalled();
			});
		});

		it('calls unwatchFolder and unsubscribes onFileChanged when unmounted', async () => {
			const mockUnsubscribe = vi.fn();
			mockOnFileChanged.mockReturnValue(mockUnsubscribe);

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/watch/path',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { unmount } = renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockWatchFolder).toHaveBeenCalled();
			});

			unmount();

			expect(mockUnwatchFolder).toHaveBeenCalledWith('/watch/path');
			expect(mockUnsubscribe).toHaveBeenCalled();
		});

		it('calls unwatchFolder with previous path when folderPath changes', async () => {
			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/old/folder',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			const { rerender } = renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockWatchFolder).toHaveBeenCalledWith('/old/folder', undefined);
			});

			// Switch to a new folder
			const updatedSession = { ...session, autoRunFolderPath: '/new/folder' };
			act(() => {
				useSessionStore.setState({ sessions: [updatedSession], activeSessionId: 'session-1' });
			});

			rerender();

			await waitFor(() => {
				expect(mockUnwatchFolder).toHaveBeenCalledWith('/old/folder');
				expect(mockWatchFolder).toHaveBeenCalledWith('/new/folder', undefined);
			});
		});
	});

	// ========================================================================
	// File change event handling
	// ========================================================================

	describe('onFileChanged event handling', () => {
		it('reloads document list when a file change event fires for the watched folder', async () => {
			let fileChangedCallback: ((data: any) => void) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			const updatedFiles = ['doc-a', 'doc-b', 'new-doc'];
			// Initial load returns 2 files, after change returns 3
			mockListDocs
				.mockResolvedValueOnce({ success: true, files: ['doc-a', 'doc-b'], tree: [] })
				.mockResolvedValueOnce({ success: true, files: updatedFiles, tree: [] });

			mockReadDoc.mockResolvedValue({ success: true, content: '' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/watched/folder',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			// Wait for initial load and subscription
			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
				expect(useBatchStore.getState().documentList).toEqual(['doc-a', 'doc-b']);
			});

			// Fire the file change event
			await act(async () => {
				fileChangedCallback!({ folderPath: '/watched/folder', filename: 'new-doc' });
			});

			await waitFor(() => {
				expect(useBatchStore.getState().documentList).toEqual(updatedFiles);
			});
		});

		it('ignores file change events for a different folder', async () => {
			let fileChangedCallback: ((data: any) => void) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/my/folder',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
			});

			const callCountBefore = mockListDocs.mock.calls.length;

			// Fire event for a different folder
			await act(async () => {
				fileChangedCallback!({ folderPath: '/different/folder', filename: 'some-file' });
			});

			// listDocs should not have been called again
			expect(mockListDocs.mock.calls.length).toBe(callCountBefore);
		});

		it('coalesces a burst of file change events into one trailing refresh (#2208)', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/burst/folder',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
			});

			const callCountBefore = mockListDocs.mock.calls.length;

			// The watcher flushes one event per file. Fire 200 at once, as a copy
			// of 200 documents would.
			await act(async () => {
				await Promise.all(
					Array.from({ length: 200 }, (_, i) =>
						fileChangedCallback!({ folderPath: '/burst/folder', filename: `doc-${i}` })
					)
				);
			});

			// One refresh for the first event, one trailing refresh for the rest.
			expect(mockListDocs.mock.calls.length - callCountBefore).toBe(2);
		});

		it('still runs the queued trailing refresh when the in-flight one fails', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/failing/folder',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
			});

			const callCountBefore = mockListDocs.mock.calls.length;
			mockListDocs.mockRejectedValueOnce(new Error('listing failed'));

			let firstEventError: unknown;
			await act(async () => {
				const first = fileChangedCallback!({
					folderPath: '/failing/folder',
					filename: 'doc-1',
				}).catch((err: unknown) => {
					firstEventError = err;
				});
				// Lands while the first refresh is in flight, so it is queued.
				const second = fileChangedCallback!({ folderPath: '/failing/folder', filename: 'doc-2' });
				await Promise.all([first, second]);
			});

			// The failed pass plus the queued trailing pass, and the failure still surfaces.
			expect(mockListDocs.mock.calls.length - callCountBefore).toBe(2);
			expect(firstEventError).toBeInstanceOf(Error);
		});

		it('reloads selected file content when changed file matches autoRunSelectedFile', async () => {
			let fileChangedCallback: ((data: any) => void) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['active-doc'], tree: [] });
			// The loader reads each doc once per pass - content captured during the
			// task-count pass is reused for the selected file (no separate content fetch).
			// 1. initial pass for 'active-doc'
			// 2. file-change refresh for 'active-doc'
			mockReadDoc
				.mockResolvedValueOnce({ success: true, content: 'initial content - [x] Done' })
				.mockResolvedValueOnce({ success: true, content: 'updated content - [x] Done' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'active-doc',
				autoRunContent: '',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			// Wait for subscription to be set up
			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
			});

			// Fire a file change for the selected document
			await act(async () => {
				fileChangedCallback!({
					folderPath: '/docs',
					filename: 'active-doc',
				});
			});

			await waitFor(() => {
				const sessions = useSessionStore.getState().sessions;
				const updated = sessions.find((s) => s.id === 'session-1');
				expect(updated?.autoRunContent).toBe('updated content - [x] Done');
			});
		});

		it('does not reload file content when changed file does not match selected file', async () => {
			let fileChangedCallback: ((data: any) => void) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a', 'doc-b'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: 'selected content' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'doc-a',
				autoRunContent: 'selected content',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
			});

			const initialContent = useSessionStore
				.getState()
				.sessions.find((s) => s.id === 'session-1')?.autoRunContent;

			// Fire event for a different file (doc-b), not the selected one (doc-a)
			await act(async () => {
				fileChangedCallback!({ folderPath: '/docs', filename: 'doc-b' });
			});

			// content should remain the same - only listDocs + task counts reload
			const afterContent = useSessionStore
				.getState()
				.sessions.find((s) => s.id === 'session-1')?.autoRunContent;

			// Since the content is managed by the session store and we
			// expect no second write for the wrong file, content is stable
			expect(afterContent).toBe(initialContent);
		});

		it('increments autoRunContentVersion on file change content reload', async () => {
			let fileChangedCallback: ((data: any) => void) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['doc'], tree: [] });
			// Different content per pass: the loader skips the version bump when
			// the new content matches the existing content (see applySelectedContent).
			mockReadDoc
				.mockResolvedValueOnce({ success: true, content: 'initial content from disk' })
				.mockResolvedValueOnce({ success: true, content: 'updated content from disk' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'doc',
				autoRunContent: '',
				autoRunContentVersion: 3,
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
			});

			// Capture current version after initial load
			await waitFor(() => {
				const s = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
				// After initial load, version incremented once
				expect(s?.autoRunContentVersion).toBeGreaterThan(3);
			});

			const versionAfterInit = useSessionStore
				.getState()
				.sessions.find((s) => s.id === 'session-1')!.autoRunContentVersion!;

			// Fire file change
			await act(async () => {
				fileChangedCallback!({ folderPath: '/docs', filename: 'doc' });
			});

			await waitFor(() => {
				const s = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
				expect(s?.autoRunContentVersion).toBe(versionAfterInit + 1);
			});
		});

		it('updates task counts on file change event', async () => {
			let fileChangedCallback: ((data: any) => void) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['task-doc'], tree: [] });
			// First call: initial task count (no tasks found, not added to map)
			// Second call: after file change, task count returns tasks
			mockReadDoc
				.mockResolvedValueOnce({ success: true, content: '' }) // initial task count (no tasks)
				.mockResolvedValueOnce({ success: true, content: '- [x] Done\n- [ ] Pending' }); // after file change

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
			});

			// Fire file change
			await act(async () => {
				fileChangedCallback!({ folderPath: '/docs', filename: 'task-doc' });
			});

			await waitFor(() => {
				const counts = useBatchStore.getState().documentTaskCounts;
				expect(counts.has('task-doc')).toBe(true);
			});

			const counts = useBatchStore.getState().documentTaskCounts;
			expect(counts.get('task-doc')).toEqual({ completed: 1, total: 2 });
		});

		it('re-reads only the edited document when a listed document changes', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({
				success: true,
				files: ['doc-a', 'doc-b', 'doc-c'],
				tree: [],
			});
			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Pending' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'doc-b',
				autoRunContent: '',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
				expect(useBatchStore.getState().documentTaskCounts.size).toBe(3);
			});

			const listCallsBefore = mockListDocs.mock.calls.length;
			mockReadDoc.mockClear();
			mockReadDoc.mockResolvedValue({ success: true, content: '- [x] Done\n- [ ] Pending' });

			await act(async () => {
				await fileChangedCallback!({ folderPath: '/docs', filename: 'doc-b', eventType: 'change' });
			});

			expect(mockListDocs.mock.calls.length).toBe(listCallsBefore);
			expect(mockReadDoc).toHaveBeenCalledTimes(1);
			expect(mockReadDoc).toHaveBeenCalledWith('/docs', 'doc-b.md', undefined);
			const counts = useBatchStore.getState().documentTaskCounts;
			expect(counts.get('doc-b')).toEqual({ completed: 1, total: 2 });
			expect(counts.get('doc-a')).toEqual({ completed: 0, total: 1 });
			const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
			expect(updated?.autoRunContent).toBe('- [x] Done\n- [ ] Pending');
		});

		it('lists the folder again when a document is added or removed', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '' });

			const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/docs' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
				expect(useBatchStore.getState().documentList).toEqual(['doc-a']);
			});

			const listCallsBefore = mockListDocs.mock.calls.length;
			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a', 'doc-new'], tree: [] });

			// A 'change' for a document not yet in the list is an add as far as the
			// list is concerned, so it lists the folder too.
			await act(async () => {
				await fileChangedCallback!({
					folderPath: '/docs',
					filename: 'doc-new',
					eventType: 'change',
				});
			});
			expect(mockListDocs.mock.calls.length - listCallsBefore).toBe(1);
			expect(useBatchStore.getState().documentList).toEqual(['doc-a', 'doc-new']);

			await act(async () => {
				await fileChangedCallback!({ folderPath: '/docs', filename: 'doc-a', eventType: 'rename' });
			});
			expect(mockListDocs.mock.calls.length - listCallsBefore).toBe(2);
		});

		it('reads only the added document, not the whole folder, when a loop adds a run doc (#2346)', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			const initial = ['doc-a', 'runs/doc-a-loop-01', 'runs/doc-a-loop-02'];
			mockListDocs.mockResolvedValue({ success: true, files: initial, tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '- [x] Done' });

			const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/docs' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
				expect(useBatchStore.getState().documentTaskCounts.size).toBe(3);
			});

			const listCallsBefore = mockListDocs.mock.calls.length;
			mockReadDoc.mockClear();
			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Pending\n- [ ] Next' });
			mockListDocs.mockResolvedValue({
				success: true,
				files: [...initial, 'runs/doc-a-loop-03'],
				tree: [],
			});

			await act(async () => {
				await fileChangedCallback!({
					folderPath: '/docs',
					filename: 'runs/doc-a-loop-03',
					eventType: 'rename',
				});
			});

			expect(mockListDocs.mock.calls.length - listCallsBefore).toBe(1);
			expect(mockReadDoc).toHaveBeenCalledTimes(1);
			expect(mockReadDoc).toHaveBeenCalledWith('/docs', 'runs/doc-a-loop-03.md', undefined);
			const counts = useBatchStore.getState().documentTaskCounts;
			expect(counts.get('runs/doc-a-loop-03')).toEqual({ completed: 0, total: 2 });
			expect(counts.get('runs/doc-a-loop-01')).toEqual({ completed: 1, total: 1 });
			expect(useBatchStore.getState().documentList).toContain('runs/doc-a-loop-03');
		});

		it('drops the task count of a removed document without reading the folder', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a', 'doc-b'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Pending' });

			const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/docs' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
				expect(useBatchStore.getState().documentTaskCounts.size).toBe(2);
			});

			mockReadDoc.mockClear();
			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a'], tree: [] });

			await act(async () => {
				await fileChangedCallback!({ folderPath: '/docs', filename: 'doc-b', eventType: 'rename' });
			});

			expect(mockReadDoc).not.toHaveBeenCalled();
			const counts = useBatchStore.getState().documentTaskCounts;
			expect(counts.has('doc-b')).toBe(false);
			expect(counts.get('doc-a')).toEqual({ completed: 0, total: 1 });
		});

		it('reads a document that enters the list under a path no event named', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			// Two symlinks to one folder: the scanner lists only the first path.
			mockListDocs.mockResolvedValue({ success: true, files: ['a/doc'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Pending' });

			const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/docs' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
				expect(useBatchStore.getState().documentTaskCounts.size).toBe(1);
			});

			mockReadDoc.mockClear();
			// Removing `a` reports only its unlink; the document now lists under `b`.
			mockListDocs.mockResolvedValue({ success: true, files: ['b/doc'], tree: [] });

			await act(async () => {
				await fileChangedCallback!({ folderPath: '/docs', filename: 'a/doc', eventType: 'rename' });
			});

			expect(mockReadDoc).toHaveBeenCalledTimes(1);
			expect(mockReadDoc).toHaveBeenCalledWith('/docs', 'b/doc.md', undefined);
			const counts = useBatchStore.getState().documentTaskCounts;
			expect(counts.has('a/doc')).toBe(false);
			expect(counts.get('b/doc')).toEqual({ completed: 0, total: 1 });
		});

		it('empties the open document when it is removed from the folder', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a', 'doc-b'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Pending' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'doc-b',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				const s = useSessionStore.getState().sessions.find((x) => x.id === 'session-1');
				expect(s?.autoRunContent).toBe('- [ ] Pending');
			});

			mockReadDoc.mockClear();
			mockReadDoc.mockResolvedValue({ success: true, content: '', notFound: true });
			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a'], tree: [] });

			await act(async () => {
				await fileChangedCallback!({ folderPath: '/docs', filename: 'doc-b', eventType: 'rename' });
			});

			expect(mockReadDoc).toHaveBeenCalledTimes(1);
			expect(mockReadDoc).toHaveBeenCalledWith('/docs', 'doc-b.md', undefined);
			const s = useSessionStore.getState().sessions.find((x) => x.id === 'session-1');
			expect(s?.autoRunContent).toBe('');
		});

		it('falls back to a full pass when an edited document can no longer be read', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a', 'doc-b'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '' });

			const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/docs' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
				expect(useBatchStore.getState().documentList).toEqual(['doc-a', 'doc-b']);
			});

			const listCallsBefore = mockListDocs.mock.calls.length;
			mockReadDoc.mockResolvedValueOnce({ success: false, error: 'ENOENT' });
			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a'], tree: [] });

			await act(async () => {
				await fileChangedCallback!({ folderPath: '/docs', filename: 'doc-b', eventType: 'change' });
			});

			expect(mockListDocs.mock.calls.length - listCallsBefore).toBe(1);
			expect(useBatchStore.getState().documentList).toEqual(['doc-a']);
		});
	});

	// ========================================================================
	// Error handling
	// ========================================================================

	describe('error handling', () => {
		it('stores remain in a consistent state when listDocs returns success: false', async () => {
			// When listDocs returns failure, document state should be cleared/untouched
			mockListDocs.mockResolvedValue({ success: false });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			// isLoadingDocuments should become false again after the failed load
			await waitFor(() => {
				expect(useBatchStore.getState().isLoadingDocuments).toBe(false);
			});

			// documentList should remain empty (not populated on failed list)
			expect(useBatchStore.getState().documentList).toEqual([]);
		});

		it('handles individual readDoc errors during task counting without crashing', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: ['bad', 'good'], tree: [] });
			mockReadDoc.mockImplementation((_folder, docPath) => {
				if (docPath === 'bad.md') return Promise.reject(new Error('Read failed'));
				return Promise.resolve({ success: true, content: '- [x] OK' });
			});

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				const counts = useBatchStore.getState().documentTaskCounts;
				expect(counts.has('good')).toBe(true);
			});

			// 'bad' should not appear in counts, 'good' should
			const counts = useBatchStore.getState().documentTaskCounts;
			expect(counts.has('bad')).toBe(false);
			expect(counts.get('good')).toEqual({ completed: 1, total: 1 });
		});
	});

	// ========================================================================
	// Re-render / reactivity
	// ========================================================================

	describe('reactivity', () => {
		it('re-runs document loading when activeSessionId changes', async () => {
			const session1 = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/folder-one',
			});
			const session2 = createMockSession({
				id: 'session-2',
				autoRunFolderPath: '/folder-two',
			});

			mockListDocs.mockResolvedValue({ success: true, files: [], tree: [] });

			useSessionStore.setState({
				sessions: [session1, session2],
				activeSessionId: 'session-1',
			});

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockListDocs).toHaveBeenCalledWith('/folder-one', undefined);
			});

			// Switch active session
			act(() => {
				useSessionStore.setState({ activeSessionId: 'session-2' });
			});

			await waitFor(() => {
				expect(mockListDocs).toHaveBeenCalledWith('/folder-two', undefined);
			});
		});

		it('re-runs document loading when autoRunFolderPath changes', async () => {
			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/initial/path',
			});

			mockListDocs.mockResolvedValue({ success: true, files: [], tree: [] });

			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(mockListDocs).toHaveBeenCalledWith('/initial/path', undefined);
			});

			act(() => {
				useSessionStore.setState({
					sessions: [{ ...session, autoRunFolderPath: '/new/path' }],
					activeSessionId: 'session-1',
				});
			});

			await waitFor(() => {
				expect(mockListDocs).toHaveBeenCalledWith('/new/path', undefined);
			});
		});

		it('swallows expected BRIDGE_RECONNECTING rejections when switching sessions mid-reconnect', async () => {
			mockListDocs.mockRejectedValue(
				new BridgeTransportError(
					'Not submitted: reconnecting to the host.',
					'BRIDGE_RECONNECTING',
					'not-sent',
					'autorun:listDocs'
				)
			);

			const unhandled: unknown[] = [];
			const onUnhandled = (reason: unknown) => unhandled.push(reason);
			process.on('unhandledRejection', onUnhandled);

			const session = createMockSession({
				id: 'session-reconnect',
				autoRunFolderPath: '/docs',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-reconnect' });

			try {
				renderHook(() => useAutoRunDocumentLoader());

				await waitFor(() => {
					expect(mockListDocs).toHaveBeenCalledWith('/docs', undefined);
					expect(useBatchStore.getState().isLoadingDocuments).toBe(false);
				});

				await act(async () => {
					await Promise.resolve();
				});
				expect(unhandled).toEqual([]);
				expect(captureException).not.toHaveBeenCalled();
			} finally {
				process.off('unhandledRejection', onUnhandled);
			}
		});
	});

	// ========================================================================
	// Large folders (a field report: 6,279 documents froze the UI)
	// ========================================================================

	describe('large Auto Run folders', () => {
		it('counts every document in ONE countTasks call, not one readDoc call each', async () => {
			const { result } = renderHook(() => useAutoRunDocumentLoader());

			await act(async () => result.current.loadTaskCounts('/docs', ['alpha', 'beta'], 'remote-1'));

			expect(mockCountTasks).toHaveBeenCalledTimes(1);
			expect(mockCountTasks).toHaveBeenCalledWith(
				'/docs',
				['alpha', 'beta'],
				'remote-1',
				undefined
			);
		});

		it('asks countTasks for the selected document content instead of reading it again', async () => {
			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a', 'doc-b'], tree: [] });
			mockReadDoc.mockResolvedValue({ success: true, content: '- [ ] Pending' });

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/docs',
				autoRunSelectedFile: 'doc-b',
				autoRunContent: '',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				const updated = useSessionStore.getState().sessions.find((s) => s.id === 'session-1');
				expect(updated?.autoRunContent).toBe('- [ ] Pending');
			});
			expect(mockCountTasks).toHaveBeenCalledWith('/docs', ['doc-a', 'doc-b'], undefined, 'doc-b');
			// One read per document, made by the (simulated) main process.
			expect(mockReadDoc).toHaveBeenCalledTimes(2);
		});

		it('stores the truncation a capped listing reports, and clears it for a smaller folder', async () => {
			mockListDocs.mockResolvedValue({
				success: true,
				files: ['doc-a', 'doc-b'],
				tree: [],
				truncated: true,
				totalFound: 6279,
			});

			const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/huge' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(useBatchStore.getState().documentListTruncation).toEqual({
					totalFound: 6279,
					shown: 2,
				});
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['small'], tree: [] });
			act(() => {
				useSessionStore.setState({
					sessions: [{ ...session, autoRunFolderPath: '/small' }],
					activeSessionId: 'session-1',
				});
			});

			await waitFor(() => {
				expect(useBatchStore.getState().documentList).toEqual(['small']);
			});
			expect(useBatchStore.getState().documentListTruncation).toBeNull();
		});

		it('does not rescan a capped folder for an edit to a document past the cap', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({
				success: true,
				files: ['doc-a'],
				tree: [],
				truncated: true,
				totalFound: 5000,
			});

			const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/huge' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
				expect(useBatchStore.getState().documentListTruncation).not.toBeNull();
			});

			const listCallsBefore = mockListDocs.mock.calls.length;
			const countCallsBefore = mockCountTasks.mock.calls.length;

			await act(async () => {
				await fileChangedCallback!({
					folderPath: '/huge',
					filename: 'doc-4999',
					eventType: 'change',
				});
			});

			expect(mockListDocs.mock.calls.length).toBe(listCallsBefore);
			expect(mockCountTasks.mock.calls.length).toBe(countCallsBefore);

			// An add or removal can still move documents across the cap: full pass.
			await act(async () => {
				await fileChangedCallback!({
					folderPath: '/huge',
					filename: 'doc-0000',
					eventType: 'rename',
				});
			});
			expect(mockListDocs.mock.calls.length - listCallsBefore).toBe(1);
		});

		it('re-reads the open document past the cap when it changes, without listing the folder again', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({
				success: true,
				files: ['doc-a'],
				tree: [],
				truncated: true,
				totalFound: 5000,
			});
			let openDocContent = 'before - [ ] Task';
			mockReadDoc.mockImplementation(async (_folder: string, file: string) =>
				file === 'doc-4999.md'
					? { success: true, content: openDocContent }
					: { success: true, content: '' }
			);

			const session = createMockSession({
				id: 'session-1',
				autoRunFolderPath: '/huge',
				autoRunSelectedFile: 'doc-4999',
				autoRunContent: '',
			});
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
				expect(useBatchStore.getState().documentListTruncation).not.toBeNull();
				const s = useSessionStore.getState().sessions.find((x) => x.id === 'session-1');
				expect(s?.autoRunContent).toBe('before - [ ] Task');
			});

			const listCallsBefore = mockListDocs.mock.calls.length;
			const countCallsBefore = mockCountTasks.mock.calls.length;

			// The open document, past the cap, changes on disk.
			openDocContent = 'after - [x] Task';
			await act(async () => {
				await fileChangedCallback!({
					folderPath: '/huge',
					filename: 'doc-4999',
					eventType: 'change',
				});
			});

			const s = useSessionStore.getState().sessions.find((x) => x.id === 'session-1');
			expect(s?.autoRunContent).toBe('after - [x] Task');
			expect(mockListDocs.mock.calls.length).toBe(listCallsBefore);
			expect(mockCountTasks.mock.calls.length - countCallsBefore).toBe(1);
			expect(mockCountTasks.mock.calls.at(-1)?.[1]).toEqual(['doc-4999']);

			// Any other document past the cap is still ignored.
			await act(async () => {
				await fileChangedCallback!({
					folderPath: '/huge',
					filename: 'doc-4998',
					eventType: 'change',
				});
			});
			expect(mockListDocs.mock.calls.length).toBe(listCallsBefore);
			expect(mockCountTasks.mock.calls.length - countCallsBefore).toBe(1);
		});

		it('raises and clears the folder size warning when an added or removed document crosses the cap', async () => {
			let fileChangedCallback: ((data: any) => Promise<void>) | null = null;
			mockOnFileChanged.mockImplementation((cb) => {
				fileChangedCallback = cb;
				return vi.fn();
			});

			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a'], tree: [] });

			const session = createMockSession({ id: 'session-1', autoRunFolderPath: '/docs' });
			useSessionStore.setState({ sessions: [session], activeSessionId: 'session-1' });

			renderHook(() => useAutoRunDocumentLoader());

			await waitFor(() => {
				expect(fileChangedCallback).not.toBeNull();
				expect(useBatchStore.getState().documentList).toEqual(['doc-a']);
			});
			expect(useBatchStore.getState().documentListTruncation).toBeNull();

			const listCallsBefore = mockListDocs.mock.calls.length;

			// A looping run adds a working copy that takes the folder past the cap.
			mockListDocs.mockResolvedValue({
				success: true,
				files: ['doc-a', 'runs/doc-a-loop-01'],
				tree: [],
				truncated: true,
				totalFound: 1001,
			});
			await act(async () => {
				await fileChangedCallback!({
					folderPath: '/docs',
					filename: 'runs/doc-a-loop-01',
					eventType: 'rename',
				});
			});
			expect(mockListDocs.mock.calls.length - listCallsBefore).toBe(1);
			expect(useBatchStore.getState().documentListTruncation).toEqual({
				totalFound: 1001,
				shown: 2,
			});

			// Removing it brings the folder back under the cap.
			mockListDocs.mockResolvedValue({ success: true, files: ['doc-a'], tree: [] });
			await act(async () => {
				await fileChangedCallback!({
					folderPath: '/docs',
					filename: 'runs/doc-a-loop-01',
					eventType: 'rename',
				});
			});
			expect(mockListDocs.mock.calls.length - listCallsBefore).toBe(2);
			expect(useBatchStore.getState().documentListTruncation).toBeNull();
		});
	});
});
