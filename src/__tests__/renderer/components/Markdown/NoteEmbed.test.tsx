/**
 * NoteEmbed: what an `![[embed]]` draws for each answer of `dataview:noteEmbed`, and the two guards that end a
 * chain of embeds (a note inside itself, and depth).
 */

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NoteEmbed } from '../../../../renderer/components/Markdown/components/NoteEmbed';
import {
	DataviewDocumentContext,
	type DataviewDocumentScope,
} from '../../../../renderer/components/Markdown/components/DataviewDocumentContext';
import { clearCachedResources } from '../../../../renderer/hooks/utils/useCachedResource';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import type { DataviewNoteEmbed } from '../../../../shared/dataview';
import { mockTheme } from '../../../helpers/mockTheme';

const openLink = vi.fn();
const scope: DataviewDocumentScope = { filePath: '/vault/Host.md', agentId: 'agent-1', openLink };

let answers: Record<string, DataviewNoteEmbed>;
const note = (path: string, markdown: string, images = {}): DataviewNoteEmbed => ({
	kind: 'note',
	path,
	markdown,
	images,
});

function setEnabled(dataview: boolean) {
	useSettingsStore.setState((state) => ({
		encoreFeatures: { ...state.encoreFeatures, dataview },
	}));
}

function renderEmbed(code: string, doc: DataviewDocumentScope | null = scope) {
	return render(
		<DataviewDocumentContext.Provider value={doc}>
			<NoteEmbed code={code} theme={mockTheme} />
		</DataviewDocumentContext.Provider>
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	clearCachedResources();
	setEnabled(true);
	answers = {};
	vi.mocked(window.maestro.dataview.noteEmbed).mockImplementation(async ({ reference }) => ({
		root: '/vault',
		sshRemoteId: null,
		revision: 1,
		path: 'Host.md',
		result: answers[reference],
	}));
});

describe('NoteEmbed', () => {
	it('draws the note under a title that opens it', async () => {
		answers.Note = note('Sub/Note.md', 'the **body**');
		renderEmbed('Note|Shown');
		expect(await screen.findByText('body')).toBeInTheDocument();
		fireEvent.click(screen.getByText('Shown'));
		expect(openLink).toHaveBeenCalledWith('/vault/Sub/Note.md', { openInNewTab: false });
	});

	it('resolves the links of the embedded note from that note', async () => {
		answers.Note = note('Sub/Note.md', '[[Other]]');
		vi.mocked(window.maestro.dataview.queryInline).mockRejectedValue(new Error('no index'));
		renderEmbed('Note');
		const link = await screen.findByText('Other');
		await act(async () => {
			fireEvent.click(link);
		});
		expect(window.maestro.dataview.queryInline).toHaveBeenCalledWith(
			expect.objectContaining({ filePath: '/vault/Sub/Note.md' })
		);
		expect(openLink).toHaveBeenCalledWith('/vault/Other', expect.anything());
	});

	it('reads an image from the vault path main resolved', async () => {
		answers.Note = note('Note.md', '![[my pic.png]]', { 'my pic.png': 'assets/my pic.png' });
		renderEmbed('Note');
		await waitFor(() =>
			expect(window.maestro.fs.readFile).toHaveBeenCalledWith('/vault/assets/my pic.png', undefined)
		);
	});

	it('never draws a note inside itself', async () => {
		answers.Host = note('Host.md', 'host body');
		renderEmbed('Host');
		expect(await screen.findByText('Already shown above')).toBeInTheDocument();
		expect(screen.queryByText('host body')).toBeNull();
	});

	it('draws a section of the note it sits in', async () => {
		answers['#Goals'] = note('Host.md', 'goal text');
		renderEmbed('#Goals');
		expect(await screen.findByText('goal text')).toBeInTheDocument();
	});

	it('stops three embeds deep', async () => {
		answers.A = note('A.md', 'text a\n\n![[B]]');
		answers.B = note('B.md', 'text b\n\n![[C]]');
		answers.C = note('C.md', 'text c\n\n![[D]]');
		answers.D = note('D.md', 'text d');
		renderEmbed('A');
		expect(await screen.findByText('Open the note to read it')).toBeInTheDocument();
		expect(screen.getByText('text c')).toBeInTheDocument();
		expect(screen.queryByText('text d')).toBeNull();
	});

	it('says what is missing, and shows a refusal without the IPC wrapper', async () => {
		answers.Gone = { kind: 'missing-note' };
		answers['Note#Gone'] = { kind: 'missing-section', path: 'Note.md' };
		renderEmbed('Gone');
		expect(await screen.findByText('Note not found')).toBeInTheDocument();
		renderEmbed('Note#Gone');
		expect(await screen.findByText('The note has no such heading or block')).toBeInTheDocument();

		vi.mocked(window.maestro.dataview.noteEmbed).mockRejectedValue(
			new Error("Error invoking remote method 'dataview:noteEmbed': Error: too large")
		);
		renderEmbed('Big');
		expect(await screen.findByText('too large')).toBeInTheDocument();
	});

	it('asks main for nothing while the plugin is off', () => {
		setEnabled(false);
		renderEmbed('Note');
		expect(screen.getByText('![[Note]]')).toBeInTheDocument();
		expect(window.maestro.dataview.noteEmbed).not.toHaveBeenCalled();
	});
});
