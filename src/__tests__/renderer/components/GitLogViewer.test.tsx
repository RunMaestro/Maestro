import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { GitLogViewer } from '../../../renderer/components/GitLogViewer';
import { mockTheme } from '../../helpers/mockTheme';
import { renderWithLayerStack } from '../../helpers/renderWithLayerStack';

const entry = (hash: string, subject: string) => ({
	hash,
	shortHash: hash.slice(0, 7),
	author: 'Ada',
	date: '2026-12-01T10:00:00Z',
	refs: [],
	subject,
});

const FIRST = entry('aaaaaaaaaaaa', 'first commit');
const SECOND = entry('bbbbbbbbbbbb', 'second commit');

const renderViewer = () =>
	renderWithLayerStack(<GitLogViewer cwd="/repo" theme={mockTheme} onClose={vi.fn()} />);

const hideButton = () => screen.queryByRole('button', { name: 'Hide Commit Details' });
const rail = () => screen.queryByRole('button', { name: 'Show Commit Details' });

describe('GitLogViewer commit details panel', () => {
	beforeEach(() => {
		window.localStorage.clear();
		Element.prototype.scrollIntoView = vi.fn();
		vi.mocked(window.maestro.git.log).mockResolvedValue({
			entries: [FIRST, SECOND],
			error: null,
		});
		vi.mocked(window.maestro.git.graph).mockResolvedValue({ nodes: [], error: null });
		vi.mocked(window.maestro.git.show).mockClear();
	});

	it('collapses to a rail in the list and stays collapsed in the graph', async () => {
		renderViewer();
		await screen.findByText(FIRST.hash);

		fireEvent.click(hideButton()!);
		expect(screen.queryByText(FIRST.hash)).toBeNull();
		expect(rail()).not.toBeNull();

		fireEvent.click(screen.getByRole('button', { name: 'Graph' }));
		expect(rail()).not.toBeNull();

		fireEvent.click(rail()!);
		expect(hideButton()).not.toBeNull();
		expect(rail()).toBeNull();
	});

	it('remembers the collapsed panel the next time the viewer opens', async () => {
		const first = renderViewer();
		await screen.findByText(FIRST.hash);
		fireEvent.click(hideButton()!);
		first.unmount();

		renderViewer();
		await screen.findByText(FIRST.subject);
		expect(rail()).not.toBeNull();
	});

	it('runs no git show while collapsed, then loads the selected commit on expand', async () => {
		renderViewer();
		await screen.findByText(FIRST.hash);
		fireEvent.click(hideButton()!);
		vi.mocked(window.maestro.git.show).mockClear();

		fireEvent.click(screen.getByText(SECOND.subject));
		expect(window.maestro.git.show).not.toHaveBeenCalled();

		fireEvent.click(rail()!);
		await waitFor(
			() => expect(window.maestro.git.show).toHaveBeenCalledWith('/repo', SECOND.hash, undefined),
			{ interval: 5 }
		);
		expect(screen.getByText(SECOND.hash)).toBeTruthy();
	});
});
