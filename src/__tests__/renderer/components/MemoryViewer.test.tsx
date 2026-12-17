/**
 * Tests for MemoryViewer - how the layout a provider's store reports changes
 * what the viewer offers (a "New Memory" action, files not created yet).
 */

import React from 'react';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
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
});
