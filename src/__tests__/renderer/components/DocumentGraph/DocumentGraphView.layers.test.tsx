import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DocumentGraphView } from '../../../../renderer/components/DocumentGraph/DocumentGraphView';
import { MODAL_PRIORITIES } from '../../../../renderer/constants/modalPriorities';
import { createLayerProbe, pressEscape } from '../../../helpers/layerProbe';
import { mockTheme } from '../../../helpers/mockTheme';
import { renderWithLayerStack } from '../../../helpers/renderWithLayerStack';

const graph = vi.hoisted(() => ({ preview: null as null | ((filePath?: string) => void) }));

vi.mock('../../../../renderer/components/DocumentGraph/MindMap', async (importActual) => ({
	...(await importActual<object>()),
	MindMap: (props: {
		onNodePreview: (node: { nodeType: string; filePath: string }) => void;
		containerRef: React.Ref<HTMLDivElement>;
	}) => {
		graph.preview = (filePath = 'a.md') => props.onNodePreview({ nodeType: 'document', filePath });
		return <div ref={props.containerRef} tabIndex={-1} data-testid="mind-map" />;
	},
}));
vi.mock('../../../../renderer/components/DocumentGraph/graphDataBuilder', async (importActual) => ({
	...(await importActual<object>()),
	loadGraphCollection: vi.fn(async () => null),
	buildGraphData: vi.fn(async () => ({
		nodes: [
			{
				id: 'doc-a.md',
				type: 'documentNode',
				data: {
					nodeType: 'document',
					title: 'A',
					filePath: 'a.md',
					lineCount: 1,
					wordCount: 1,
					size: '1 B',
				},
			},
		],
		edges: [],
		totalDocuments: 1,
		loadedDocuments: 1,
		hasMore: false,
		cachedExternalData: {
			externalNodes: [],
			externalEdges: [],
			domainCount: 0,
			totalLinkCount: 0,
		},
		internalLinkCount: 0,
		allMarkdownFiles: ['a.md'],
		centerFile: 'a.md',
		orphanFiles: [],
	})),
}));
vi.mock('../../../../renderer/components/MarkdownRenderer', () => ({
	MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
}));

const GRAPH = MODAL_PRIORITIES.DOCUMENT_GRAPH;
const menuLayer = {
	type: 'overlay',
	priority: GRAPH + 1,
	blocksLowerLayers: false,
	capturesFocus: false,
	blocksAppShortcuts: true,
	focusTrap: 'none',
	allowClickOutside: true,
};
const previewLayer = { ...menuLayer, capturesFocus: true, focusTrap: 'lenient' };

async function openGraph() {
	const probe = createLayerProbe();
	const onClose = vi.fn();
	renderWithLayerStack(
		<>
			<probe.Probe />
			<DocumentGraphView
				isOpen
				onClose={onClose}
				theme={mockTheme}
				rootPath="/docs"
				focusFilePath="a.md"
				confirmOnClose={false}
			/>
		</>
	);
	await screen.findByTestId('mind-map');
	const above = () => probe.layers().filter((layer) => layer.priority > GRAPH);
	expect(above()).toEqual([]);
	return { above, onClose };
}

describe('DocumentGraphView layers', () => {
	let finishRead: (content: string) => void;
	let reads: Record<string, (content: string) => void>;

	beforeEach(() => {
		Object.assign(window.maestro, {
			documentGraph: {
				watchFolder: vi.fn(async () => undefined),
				unwatchFolder: vi.fn(async () => undefined),
				onFilesChanged: vi.fn(() => () => {}),
			},
		});
		reads = {};
		vi.mocked(window.maestro.fs.readFile).mockImplementation(
			(path) => new Promise((resolve) => (reads[path] = finishRead = resolve))
		);
	});

	it.each([
		['depth slider', /of neighbors|^Showing all nodes/],
		['layout menu', /^Layout:/],
		['help panel', /^Open help panel$/],
	])('Escape closes the %s before the graph', async (_name, title) => {
		const { above, onClose } = await openGraph();

		fireEvent.click(screen.getAllByTitle(title)[0]);
		expect(above()).toEqual([expect.objectContaining(menuLayer)]);

		pressEscape();
		await waitFor(() => expect(above()).toEqual([]));
		expect(onClose).not.toHaveBeenCalled();

		pressEscape();
		await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
	});

	it('keeps one preview layer from loading to loaded, and Escape returns to the graph', async () => {
		const { above, onClose } = await openGraph();

		act(() => graph.preview?.());
		expect(above()).toEqual([expect.objectContaining(previewLayer)]);

		await act(async () => finishRead('preview body'));
		await screen.findByText('preview body');
		expect(above()).toEqual([expect.objectContaining(previewLayer)]);

		pressEscape();
		await waitFor(() => expect(above()).toEqual([]));
		expect(screen.queryByText('preview body')).toBeNull();
		await waitFor(() => expect(screen.getByTestId('mind-map')).toHaveFocus());
		expect(onClose).not.toHaveBeenCalled();
	});

	it('Escape closes a menu opened while the preview was loading before the preview', async () => {
		const { above } = await openGraph();

		act(() => graph.preview?.());
		fireEvent.click(screen.getAllByTitle(/^Layout:/)[0]);
		await act(async () => finishRead('preview body'));
		await screen.findByText('preview body');

		pressEscape();
		await waitFor(() => expect(above()).toEqual([expect.objectContaining(previewLayer)]));
		expect(screen.getByText('preview body')).toBeInTheDocument();
	});

	it('Escape closes a preview that is still loading', async () => {
		const { above, onClose } = await openGraph();

		act(() => graph.preview?.());
		pressEscape();

		await waitFor(() => expect(above()).toEqual([]));
		expect(onClose).not.toHaveBeenCalled();

		await act(async () => finishRead('late body'));
		expect(screen.queryByText('late body')).toBeNull();
		expect(above()).toEqual([]);
	});

	it('a read from a closed preview does not end the loading of the next one', async () => {
		const { above } = await openGraph();

		act(() => graph.preview?.('a.md'));
		pressEscape();
		await waitFor(() => expect(above()).toEqual([]));
		act(() => graph.preview?.('b.md'));

		await act(async () => reads['/docs/a.md']('body a'));
		expect(above()).toEqual([expect.objectContaining(previewLayer)]);

		await act(async () => reads['/docs/b.md']('body b'));
		await screen.findByText('body b');
	});

	it('shows the file opened last when an earlier read finishes after it', async () => {
		await openGraph();

		act(() => graph.preview?.('a.md'));
		act(() => graph.preview?.('b.md'));
		await act(async () => reads['/docs/b.md']('body b'));
		await act(async () => reads['/docs/a.md']('body a'));

		expect(screen.getByText('body b')).toBeInTheDocument();
		expect(screen.queryByText('body a')).toBeNull();
	});

	it('Back while another file is loading stays on the file it went back to', async () => {
		await openGraph();
		for (const name of ['a', 'b']) {
			act(() => graph.preview?.(`${name}.md`));
			await act(async () => reads[`/docs/${name}.md`](`body ${name}`));
			await screen.findByText(`body ${name}`);
		}

		act(() => graph.preview?.('c.md'));
		fireEvent.keyDown(screen.getByText('Loading preview...'), { key: 'ArrowLeft' });
		await act(async () => reads['/docs/c.md']('body c'));

		expect(screen.getByText('body a')).toBeInTheDocument();
		expect(screen.queryByText('body c')).toBeNull();
	});

	it('Back after a file failed to load replaces the error with the earlier file', async () => {
		await openGraph();
		for (const name of ['a', 'b']) {
			act(() => graph.preview?.(`${name}.md`));
			await act(async () => reads[`/docs/${name}.md`](`body ${name}`));
			await screen.findByText(`body ${name}`);
		}

		vi.mocked(window.maestro.fs.readFile).mockRejectedValueOnce(new Error('no such file'));
		await act(async () => graph.preview?.('c.md'));
		fireEvent.keyDown(await screen.findByText('no such file'), { key: 'ArrowLeft' });

		expect(await screen.findByText('body a')).toBeInTheDocument();
		expect(screen.queryByText('no such file')).toBeNull();
	});
});
