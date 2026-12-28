/**
 * Tests for MemoryViewer - how the layout a provider's store reports changes
 * what the viewer offers (a "New Memory" action, files not created yet), and
 * how a save the main process refuses reaches the user.
 */

import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryViewer } from '../../../renderer/components/MemoryViewer';
import { LayerStackProvider } from '../../../renderer/contexts/LayerStackContext';
import { mockTheme } from '../../helpers/mockTheme';
import { createMockSession } from '../../helpers/mockSession';
import type { MemoryEntry, MemoryLayoutInfo } from '../../../shared/agentMemory';

// CodeMirror cannot lay itself out in jsdom.
vi.mock('../../../renderer/components/FilePreview/markdownEditor', async () => {
	const { markdownEditorModuleMock } = await import('../../helpers/mockMarkdownEditor');
	return markdownEditorModuleMock();
});

const EMPTY_STATS = { fileCount: 0, firstCreatedAt: null, lastModifiedAt: null, totalBytes: 0 };

function installMemoryApi(layout: MemoryLayoutInfo, entries: MemoryEntry[]) {
	(window.maestro as unknown as { memory: unknown }).memory = {
		list: vi.fn().mockResolvedValue({
			success: true,
			directoryPath: '/store',
			exists: true,
			entries,
			stats: EMPTY_STATS,
			layout,
		}),
		read: vi.fn().mockResolvedValue({ success: true, content: '' }),
		write: vi.fn().mockResolvedValue({ success: true }),
		create: vi.fn().mockResolvedValue({ success: true }),
		delete: vi.fn().mockResolvedValue({ success: true }),
		search: vi.fn().mockResolvedValue({ success: true, matches: [] }),
		orphans: vi.fn().mockResolvedValue({ success: true, orphans: [], brokenLinks: [] }),
	};
}

const renderViewer = (toolType: string) =>
	render(
		<LayerStackProvider>
			<MemoryViewer
				theme={mockTheme}
				activeSession={createMockSession({ id: 'a1', toolType, projectRoot: '/project' })}
				onClose={() => {}}
			/>
		</LayerStackProvider>
	);

const now = new Date().toISOString();

describe('MemoryViewer', () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it('offers no New Memory action for Hermes, and marks a file not created yet', async () => {
		installMemoryApi(
			{
				scope: 'account',
				nested: false,
				newEntryDir: '',
				tracksLinks: false,
				allowsNewEntries: false,
			},
			[
				{ name: 'MEMORY.md', size: 12, createdAt: now, modifiedAt: now, protected: true },
				{
					name: 'USER.md',
					size: 0,
					createdAt: '',
					modifiedAt: '',
					protected: true,
					missing: true,
				},
			]
		);
		renderViewer('hermes');

		await waitFor(() => expect(screen.getByText('USER.md')).toBeInTheDocument());
		// The row's tooltip carries its details.
		expect(screen.getByTitle(/not created yet/)).toBeInTheDocument();
		expect(screen.queryByText('New Memory')).not.toBeInTheDocument();
	});

	it('keeps the New Memory action for a store that takes new files', async () => {
		installMemoryApi(
			{
				scope: 'project',
				nested: false,
				newEntryDir: '',
				tracksLinks: true,
				allowsNewEntries: true,
			},
			[{ name: 'MEMORY.md', size: 12, createdAt: now, modifiedAt: now, protected: true }]
		);
		renderViewer('claude-code');

		await waitFor(() => expect(screen.getByText('New Memory')).toBeInTheDocument());
	});

	it.each([
		{ toolType: 'claude-code', generatedIndex: undefined, suggested: 'MEMORY.md' },
		// Qwen rebuilds MEMORY.md after every memory write, so notes typed there are lost.
		{ toolType: 'qwen3-coder', generatedIndex: true, suggested: 'new-memory.md' },
	])(
		'suggests $suggested as the first file of an empty $toolType store',
		async ({ toolType, generatedIndex, suggested }) => {
			installMemoryApi(
				{
					scope: 'project',
					nested: toolType === 'qwen3-coder',
					newEntryDir: '',
					tracksLinks: true,
					allowsNewEntries: true,
					...(generatedIndex ? { generatedIndex } : {}),
				},
				[]
			);
			renderViewer(toolType);

			fireEvent.click(await screen.findByText('New Memory'));
			expect(await screen.findByDisplayValue(suggested)).toBeInTheDocument();
		}
	);

	it('saves with the version it read, and keeps the edits when the file changed on disk', async () => {
		installMemoryApi(
			{
				scope: 'account',
				nested: false,
				newEntryDir: '',
				tracksLinks: false,
				allowsNewEntries: false,
			},
			[{ name: 'MEMORY.md', size: 4, createdAt: now, modifiedAt: now, protected: true }]
		);
		const memory = (
			window.maestro as unknown as {
				memory: { read: ReturnType<typeof vi.fn>; write: ReturnType<typeof vi.fn> };
			}
		).memory;
		memory.read.mockResolvedValue({ success: true, content: 'note', version: 'v1' });
		const refusal = 'MEMORY.md changed on disk after you opened it';
		memory.write.mockResolvedValue({
			success: false,
			error: refusal,
			conflict: 'changed-on-disk',
		});
		renderViewer('hermes');

		await waitFor(() => expect(memory.read).toHaveBeenCalled());
		fireEvent.click(await screen.findByRole('radio', { name: 'Edit' }));
		const editor = await screen.findByDisplayValue('note');
		fireEvent.change(editor, { target: { value: 'my edit' } });
		fireEvent.click(screen.getByRole('button', { name: 'Save' }));

		await waitFor(() => expect(screen.getByText(refusal)).toBeInTheDocument());
		expect(memory.write).toHaveBeenCalledWith(
			expect.objectContaining({ toolType: 'hermes' }),
			'MEMORY.md',
			'my edit',
			'v1'
		);
		// Nothing was saved, so the edits stay and Save stays armed.
		expect(editor).toHaveValue('my edit');
		expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
	});
});
