import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { DateTime } from 'luxon';
import {
	DataviewBlock,
	TasksBlock,
} from '../../../../renderer/components/Markdown/components/DataviewBlock';
import { DATAVIEW_LOADING_PILL_DELAY_MS } from '../../../../renderer/components/Markdown/components/DataviewLoading';
import {
	DataviewDocumentContext,
	type DataviewDocumentScope,
} from '../../../../renderer/components/Markdown/components/DataviewDocumentContext';
import { useSettingsStore } from '../../../../renderer/stores/settingsStore';
import {
	Link,
	dataviewTruncationNote,
	toWireValue,
	type DataviewChangeEvent,
	type DataviewResult,
	type Literal,
} from '../../../../shared/dataview';
import { DATAVIEW_REFRESH_DEBOUNCE_MS } from '../../../../renderer/hooks/file/useLiveDataviewResult';
import { clearDataviewBlockRenders } from '../../../../renderer/services/dataviewBlockRenders';
import { clearCachedResources } from '../../../../renderer/hooks/utils/useCachedResource';
import { mockTheme } from '../../../helpers/mockTheme';

const ROOT = '/vault';
const NOTE = '/vault/People/Ada.md';

function scope(overrides: Partial<DataviewDocumentScope> = {}): DataviewDocumentScope {
	return { filePath: NOTE, agentId: 'agent-1', openLink: vi.fn(), ...overrides };
}

function respond(result: DataviewResult, path = 'People/Ada.md', revision = 1) {
	vi.mocked(window.maestro.dataview.query).mockResolvedValue({
		root: ROOT,
		sshRemoteId: null,
		revision,
		path,
		result,
	});
}

/** Capture the window's `dataview:changed` listener so a test can emit events. */
function captureChanges(): (event: DataviewChangeEvent) => void {
	let emit: (event: DataviewChangeEvent) => void = () => {};
	vi.mocked(window.maestro.dataview.onChanged).mockImplementation((handler) => {
		emit = handler;
		return () => {};
	});
	return (event) => emit(event);
}

function listOf(names: string[]): DataviewResult {
	return {
		kind: 'list',
		items: wire(names),
		idMeaning: { type: 'path' },
		warnings: [],
	};
}

function wire(values: Literal[]) {
	return values.map((value) => toWireValue(value));
}

function renderBlock(
	code: string,
	doc: DataviewDocumentScope | null = scope(),
	Block: typeof DataviewBlock = DataviewBlock
) {
	const block = <Block code={code} theme={mockTheme} />;
	return render(
		doc ? (
			<DataviewDocumentContext.Provider value={doc}>{block}</DataviewDocumentContext.Provider>
		) : (
			block
		)
	);
}

function setDataviewEnabled(enabled: boolean) {
	useSettingsStore.setState((state) => ({
		encoreFeatures: { ...state.encoreFeatures, dataview: enabled },
	}));
}

describe('DataviewBlock', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		// Results live in a module-level cache; a test must not see another's answer.
		clearCachedResources();
		clearDataviewBlockRenders();
		setDataviewEnabled(true);
	});

	afterEach(() => {
		cleanup();
		setDataviewEnabled(false);
	});

	it('renders the fence as ordinary code outside a Dataview surface', () => {
		const { container } = renderBlock('LIST FROM "People"', null);
		expect(container.textContent).toContain('LIST FROM "People"');
		expect(container.querySelector('[data-dataview-block]')).toBeNull();
		expect(window.maestro.dataview.query).not.toHaveBeenCalled();
	});

	it('renders the fence as ordinary code while the Encore Feature is off', () => {
		setDataviewEnabled(false);
		const { container } = renderBlock('LIST FROM "People"');
		expect(container.textContent).toContain('LIST FROM "People"');
		expect(container.querySelector('[data-dataview-block]')).toBeNull();
		expect(window.maestro.dataview.query).not.toHaveBeenCalled();
	});

	it('shows ghost rows, then a Calculating pill, while the first run is out', async () => {
		vi.useFakeTimers();
		try {
			vi.mocked(window.maestro.dataview.query).mockReturnValueOnce(new Promise(() => {}));
			const { container } = renderBlock('LIST');
			const placeholder = container.querySelector('[data-dataview-placeholder]') as HTMLElement;
			expect(placeholder).not.toBeNull();
			expect(placeholder.getAttribute('aria-label')).toBe('Running Dataview query');
			expect(placeholder.querySelectorAll('[data-testid="skeleton-box"]').length).toBeGreaterThan(
				0
			);
			// A fast answer never flashes the pill.
			expect(container.querySelector('[data-dataview-pill]')).toBeNull();
			await act(async () => {
				await vi.advanceTimersByTimeAsync(DATAVIEW_LOADING_PILL_DELAY_MS);
			});
			const pill = container.querySelector('[data-dataview-pill]') as HTMLElement;
			expect(pill.textContent).toBe('Calculating');
			// Centered on the block both ways, by an overlay that fills the placeholder.
			expect(pill.parentElement?.parentElement).toBe(placeholder);
			expect(pill.parentElement?.style.alignItems).toBe('center');
			expect(pill.parentElement?.style.justifyContent).toBe('center');
			expect(window.maestro.dataview.query).toHaveBeenCalledWith({
				filePath: NOTE,
				source: 'LIST',
				agentId: 'agent-1',
				language: 'dataview',
			});
		} finally {
			vi.useRealTimers();
		}
	});

	it('renders a table with links, dates, nulls, lists, and a result count', async () => {
		respond({
			kind: 'table',
			headers: ['File', 'Created', 'Summary', 'Tags'],
			rows: [
				wire([
					Link.file('meetings/Kickoff.md'),
					DateTime.fromObject({ year: 2026, month: 1, day: 5 }),
					null,
					['#a', '#b'],
				]),
				wire([Link.file('meetings/Retro.md', false, 'The Retro'), null, 'plain text', []]),
			],
			idMeaning: { type: 'path' },
			warnings: [],
		});
		const { container } = renderBlock('TABLE file.cday as Created, Summary');

		await screen.findByText('Kickoff');
		expect(container.querySelectorAll('th')).toHaveLength(4);
		expect(screen.getByText('The Retro')).toBeTruthy();
		expect(screen.getByText('January 05, 2026')).toBeTruthy();
		expect(screen.getByText('plain text')).toBeTruthy();
		// renderNullAs is "\-", markdown for a dash.
		expect(container.querySelectorAll('tbody tr')[0].children[2].textContent).toBe('-');
		expect(container.querySelectorAll('tbody tr')[0].querySelectorAll('li')).toHaveLength(2);
		expect(container.querySelector('[data-dataview-count]')?.textContent).toBe('2 results');
	});

	it('says a result was cut at the row cap in place of the result count', async () => {
		respond({ ...listOf(['People/A.md', 'People/B.md']), total: 4321 } as DataviewResult);
		const { container } = renderBlock('LIST FROM "People"');

		await waitFor(() =>
			expect(container.querySelector('[data-dataview-truncated]')).not.toBeNull()
		);
		expect(container.querySelector('[data-dataview-truncated]')?.textContent).toBe(
			dataviewTruncationNote({ total: 4321 }, 2)
		);
		expect(container.querySelector('[data-dataview-count]')).toBeNull();
	});

	it('opens a link through the surface with its absolute path', async () => {
		const openLink = vi.fn();
		respond({
			kind: 'list',
			items: wire([Link.file('meetings/Kickoff.md')]),
			idMeaning: { type: 'path' },
			warnings: [],
		});
		renderBlock('LIST', scope({ openLink }));

		fireEvent.click(await screen.findByText('Kickoff'));
		expect(openLink).toHaveBeenCalledWith('/vault/meetings/Kickoff.md', { openInNewTab: false });

		fireEvent.click(screen.getByText('Kickoff'), { metaKey: true });
		expect(openLink).toHaveBeenLastCalledWith('/vault/meetings/Kickoff.md', {
			openInNewTab: true,
		});
	});

	it('resolves a wiki link inside a markdown string through Dataview before opening it', async () => {
		const openLink = vi.fn();
		respond({
			kind: 'list',
			items: wire(['Met with [[Grace|Grace H]] today']),
			idMeaning: { type: 'path' },
			warnings: [],
		});
		vi.mocked(window.maestro.dataview.queryInline).mockResolvedValue({
			root: ROOT,
			sshRemoteId: null,
			revision: 1,
			path: 'People/Ada.md',
			result: { kind: 'value', value: toWireValue(Link.file('People/Grace.md')) },
		});
		renderBlock('LIST', scope({ openLink }));

		fireEvent.click(await screen.findByText('Grace H'));
		expect(window.maestro.dataview.queryInline).toHaveBeenCalledWith({
			filePath: NOTE,
			agentId: 'agent-1',
			expression: 'link("Grace")',
		});
		await waitFor(() =>
			expect(openLink).toHaveBeenCalledWith('/vault/People/Grace.md', { openInNewTab: false })
		);
	});

	it('renders tasks with checkboxes, nests children, and toggles a task of the note on screen', async () => {
		const toggleOwnTask = vi.fn().mockResolvedValue(true);
		const child = {
			text: 'sub step',
			line: 4,
			path: 'People/Ada.md',
			task: true,
			checked: true,
			parent: 3,
		};
		respond({
			kind: 'task',
			groups: [
				{
					text: 'write the plan',
					line: 3,
					path: 'People/Ada.md',
					task: true,
					checked: false,
					children: [child],
				},
				child,
			],
			idMeaning: { type: 'path' },
			warnings: [],
		});
		renderBlock('TASK', scope({ toggleOwnTask }));

		await screen.findByText('write the plan');
		const boxes = screen.getAllByRole('checkbox') as HTMLInputElement[];
		// The child renders once, under its parent.
		expect(boxes).toHaveLength(2);
		expect(boxes[0].checked).toBe(false);
		expect(boxes[1].checked).toBe(true);
		expect(screen.getByText('2 results')).toBeTruthy();

		fireEvent.click(boxes[0]);
		expect(toggleOwnTask).toHaveBeenCalledWith(4, 'write the plan');
	});

	it('toggles a task of another file in that file, after checking the line still holds it', async () => {
		vi.mocked(window.maestro.fs.readFile).mockResolvedValue('# Alpha\n- [ ] ship it\n');
		vi.mocked(window.maestro.fs.writeFile).mockResolvedValue({ success: true });
		const toggleOwnTask = vi.fn().mockResolvedValue(true);
		respond({
			kind: 'task',
			groups: [{ text: 'ship it', line: 1, path: 'Projects/Alpha.md', task: true, checked: false }],
			idMeaning: { type: 'path' },
			warnings: [],
		});
		renderBlock('TASK', scope({ toggleOwnTask }));

		await screen.findByText('ship it');
		fireEvent.click(screen.getByRole('checkbox'));

		await waitFor(() =>
			expect(window.maestro.fs.writeFile).toHaveBeenCalledWith(
				'/vault/Projects/Alpha.md',
				'# Alpha\n- [x] ship it\n',
				undefined
			)
		);
		expect(toggleOwnTask).not.toHaveBeenCalled();
	});

	it('leaves the file alone when the task line no longer holds the task', async () => {
		vi.mocked(window.maestro.fs.readFile).mockResolvedValue('# Alpha\n- [ ] something else\n');
		respond({
			kind: 'task',
			groups: [{ text: 'ship it', line: 1, path: 'Projects/Alpha.md', task: true, checked: false }],
			idMeaning: { type: 'path' },
			warnings: [],
		});
		renderBlock('TASK FROM "Projects"');

		await screen.findByText('ship it');
		fireEvent.click(screen.getByRole('checkbox'));

		await waitFor(() =>
			expect(window.maestro.fs.readFile).toHaveBeenCalledWith('/vault/Projects/Alpha.md', undefined)
		);
		expect(window.maestro.fs.writeFile).not.toHaveBeenCalled();
	});

	it('re-runs on a change to its root and keeps the old result on screen until the new one arrives', async () => {
		const emit = captureChanges();
		respond(listOf(['first']));
		renderBlock('LIST');
		await screen.findByText('first');

		let answer: (value: unknown) => void = () => {};
		vi.mocked(window.maestro.dataview.query).mockImplementation(
			() => new Promise((resolve) => (answer = resolve as (value: unknown) => void))
		);
		emit({ root: ROOT, sshRemoteId: null, revision: 2, changedPaths: ['People/Ada.md'] });
		emit({ root: ROOT, sshRemoteId: null, revision: 3, changedPaths: ['People/Ada.md'] });

		await waitFor(() => expect(window.maestro.dataview.query).toHaveBeenCalledTimes(2), {
			timeout: DATAVIEW_REFRESH_DEBOUNCE_MS * 4,
		});
		// The burst cost one query, and the previous answer is still shown, dimmed under a Recalculating pill.
		expect(screen.getByText('first')).toBeTruthy();
		const refreshing = await waitFor(
			() => {
				const element = document.querySelector('[data-dataview-refreshing]');
				expect(element).not.toBeNull();
				return element as HTMLElement;
			},
			{ timeout: DATAVIEW_LOADING_PILL_DELAY_MS * 10 }
		);
		expect(refreshing.querySelector('[data-dataview-pill]')?.textContent).toBe('Recalculating');

		answer({
			root: ROOT,
			sshRemoteId: null,
			revision: 3,
			path: 'People/Ada.md',
			result: listOf(['second']),
		});
		await screen.findByText('second');
		expect(screen.queryByText('first')).toBeNull();
		expect(document.querySelector('[data-dataview-refreshing]')).toBeNull();
		expect(document.querySelector('[data-dataview-pill]')).toBeNull();
	});

	it('ignores a change to another root or one it has already read', async () => {
		const emit = captureChanges();
		respond(listOf(['first']), 'People/Ada.md', 5);
		renderBlock('LIST');
		await screen.findByText('first');

		emit({ root: '/other-vault', sshRemoteId: null, revision: 9, changedPaths: [] });
		emit({ root: ROOT, sshRemoteId: 'remote-1', revision: 9, changedPaths: [] });
		emit({ root: ROOT, sshRemoteId: null, revision: 5, changedPaths: [] });
		await new Promise((resolve) => setTimeout(resolve, DATAVIEW_REFRESH_DEBOUNCE_MS * 2));

		expect(window.maestro.dataview.query).toHaveBeenCalledTimes(1);
	});

	it('renders GROUP BY task groups under their keys', async () => {
		respond({
			kind: 'task',
			groups: [
				{
					key: toWireValue(Link.file('Projects/Alpha.md')),
					rows: [
						{ text: 'ship it', line: 0, path: 'Projects/Alpha.md', task: true, checked: false },
					],
				},
			],
			idMeaning: { type: 'group', name: 'file.link', on: { type: 'path' } },
			warnings: [],
		});
		const { container } = renderBlock('TASK GROUP BY file.link');

		await screen.findByText('ship it');
		expect(container.querySelector('[data-dataview-group]')?.textContent).toContain('Alpha');
	});

	it('shows a query error inline with the Dataview text', async () => {
		respond({ kind: 'error', message: 'Dataview: Error parsing query', line: 2 });
		const { container } = renderBlock('TABLE WHERE');

		await waitFor(() =>
			expect(container.querySelector('[data-dataview-error]')?.textContent).toBe(
				'Dataview: Error parsing query'
			)
		);
		expect(container.querySelector('[data-alert-type="caution"]')).not.toBeNull();
	});

	it('shows a failed request inline without the IPC wrapper', async () => {
		vi.mocked(window.maestro.dataview.query).mockRejectedValue(
			new Error("Error invoking remote method 'dataview:query': Error: Dataview is turned off")
		);
		const { container } = renderBlock('LIST');

		await waitFor(() =>
			expect(container.querySelector('[data-dataview-error]')?.textContent).toBe(
				'Dataview is turned off'
			)
		);
	});

	it('marks CALENDAR as not supported', async () => {
		respond({ kind: 'unsupported', feature: 'CALENDAR' });
		const { container } = renderBlock('CALENDAR file.cday');

		await screen.findByText(/CALENDAR queries are not supported/);
		expect(container.querySelector('[data-alert-type="warning"]')).not.toBeNull();
	});

	it('counts a single result in the singular and lists skipped-row warnings', async () => {
		respond({
			kind: 'list',
			items: wire(['only one']),
			idMeaning: { type: 'path' },
			warnings: ['Skipped 1 row: field "x" is not a number'],
		});
		const { container } = renderBlock('LIST x');

		await screen.findByText('only one');
		expect(container.querySelector('[data-dataview-count]')?.textContent).toBe('1 result');
		const warning = container.querySelector('[data-alert-type="warning"]');
		expect(warning?.textContent).toContain('Skipped 1 row: field "x" is not a number');
	});

	it("shows Dataview's empty-result notice instead of an empty table", async () => {
		respond({
			kind: 'table',
			headers: ['File'],
			rows: [],
			idMeaning: { type: 'path' },
			warnings: [],
		});
		const { container } = renderBlock('TABLE');

		await screen.findByText('Dataview: No results to show for table query.');
		expect(container.querySelector('table')).toBeNull();
		expect(container.querySelector('[data-dataview-count]')).toBeNull();
	});

	describe('Obsidian Tasks blocks', () => {
		const tasks: DataviewResult = {
			kind: 'task',
			groups: [
				{ text: 'fix roof', line: 2, path: 'Investments/House.md', task: true, checked: false },
			],
			idMeaning: { type: 'path' },
			warnings: [],
		};

		it('runs the fence as a tasks query and follows each task with its note', async () => {
			respond(tasks);
			const { container } = renderBlock('not done', scope(), TasksBlock);

			await screen.findByText('fix roof');
			expect(window.maestro.dataview.query).toHaveBeenCalledWith(
				expect.objectContaining({ source: 'not done', language: 'tasks' })
			);
			expect(container.querySelector('[data-dataview-task-source]')?.textContent).toContain(
				'House'
			);
		});

		it('renders the fence as ordinary code outside a Dataview surface', () => {
			const { container } = renderBlock('not done', null, TasksBlock);
			expect(container.textContent).toContain('not done');
			expect(window.maestro.dataview.query).not.toHaveBeenCalled();
		});
	});

	describe('the render cache', () => {
		beforeEach(() => {
			// A hit set by one test must not answer the next.
			vi.mocked(window.maestro.dataview.renderCacheGet).mockResolvedValue(null);
			vi.mocked(window.maestro.dataview.renderCacheCheck).mockResolvedValue(1);
		});

		const hashed = (contentHash = 'hash-1') => scope({ contentHash });
		const cached = (names: string[]) => ({
			renderedAt: 1000,
			value: {
				root: ROOT,
				sshRemoteId: null,
				revision: 4,
				path: 'People/Ada.md',
				result: listOf(names),
			},
		});

		it('shows the output kept for this content of the note without running the query', async () => {
			vi.mocked(window.maestro.dataview.renderCacheGet).mockResolvedValue(cached(['kept']));
			renderBlock('LIST', hashed());

			await screen.findByText('kept');
			expect(window.maestro.dataview.renderCacheGet).toHaveBeenCalledWith({
				filePath: NOTE,
				agentId: 'agent-1',
				contentHash: 'hash-1',
				kind: 'dataview',
				source: 'LIST',
			});
			expect(window.maestro.dataview.query).not.toHaveBeenCalled();
		});

		it('shows a kept output at once, and runs the query when the vault changed since', async () => {
			let check: (revision: number | null) => void = () => {};
			vi.mocked(window.maestro.dataview.renderCacheCheck).mockImplementation(
				() => new Promise((resolve) => (check = resolve))
			);
			vi.mocked(window.maestro.dataview.renderCacheGet).mockResolvedValue(cached(['kept']));
			respond(listOf(['fresh']));
			renderBlock('LIST', hashed());

			await screen.findByText('kept');
			expect(window.maestro.dataview.query).not.toHaveBeenCalled();
			await waitFor(() => expect(window.maestro.dataview.renderCacheCheck).toHaveBeenCalled());
			check(null);
			await screen.findByText('fresh');
		});

		it('finishes and keeps a query whose block left the screen, and a remount joins it', async () => {
			let answer: (value: unknown) => void = () => {};
			vi.mocked(window.maestro.dataview.query).mockImplementation(
				() => new Promise((resolve) => (answer = resolve as (value: unknown) => void))
			);
			renderBlock('LIST', hashed());
			await waitFor(() => expect(window.maestro.dataview.query).toHaveBeenCalledTimes(1));
			cleanup();

			renderBlock('LIST', hashed());
			cleanup();
			answer({
				root: ROOT,
				sshRemoteId: null,
				revision: 1,
				path: 'People/Ada.md',
				result: listOf(['finished']),
			});
			await waitFor(() =>
				expect(window.maestro.dataview.renderCachePut).toHaveBeenCalledWith(
					expect.objectContaining({ root: ROOT, revision: 1, source: 'LIST' })
				)
			);

			renderBlock('LIST', hashed());
			expect(screen.getByText('finished')).toBeTruthy();
			expect(window.maestro.dataview.query).toHaveBeenCalledTimes(1);
		});

		it('runs on a miss and keeps the answer, but never keeps an error', async () => {
			respond(listOf(['fresh']));
			renderBlock('LIST', hashed());

			await screen.findByText('fresh');
			await waitFor(() =>
				expect(window.maestro.dataview.renderCachePut).toHaveBeenCalledWith(
					expect.objectContaining({ contentHash: 'hash-1', kind: 'dataview', source: 'LIST' })
				)
			);
			cleanup();
			clearCachedResources();
			clearDataviewBlockRenders();
			vi.mocked(window.maestro.dataview.renderCachePut).mockClear();

			respond({ kind: 'error', message: 'Dataview: Error parsing query' });
			const { container } = renderBlock('TABLE WHERE', hashed());
			await waitFor(() => expect(container.querySelector('[data-dataview-error]')).not.toBeNull());
			expect(window.maestro.dataview.renderCachePut).not.toHaveBeenCalled();
		});

		it('does not run again on a remount of the same note content', async () => {
			respond(listOf(['once']));
			renderBlock('LIST', hashed());
			await screen.findByText('once');
			cleanup();

			renderBlock('LIST', hashed());
			await screen.findByText('once');
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(window.maestro.dataview.query).toHaveBeenCalledTimes(1);
		});

		it('runs again once the note changes, keeping the old answer on screen meanwhile', async () => {
			respond(listOf(['before']));
			const { rerender } = renderBlock('LIST', hashed('hash-1'));
			await screen.findByText('before');

			respond(listOf(['after']));
			rerender(
				<DataviewDocumentContext.Provider value={hashed('hash-2')}>
					<DataviewBlock code="LIST" theme={mockTheme} />
				</DataviewDocumentContext.Provider>
			);
			await screen.findByText('after');
			expect(window.maestro.dataview.query).toHaveBeenCalledTimes(2);
		});

		it('re-runs a cached answer on any change to its root', async () => {
			const emit = captureChanges();
			vi.mocked(window.maestro.dataview.renderCacheGet).mockResolvedValue(cached(['kept']));
			respond(listOf(['live']));
			renderBlock('LIST', hashed());
			await screen.findByText('kept');

			// The check answered revision 1, whatever revision an earlier session kept it at.
			await waitFor(() => expect(window.maestro.dataview.renderCacheCheck).toHaveBeenCalled());
			emit({ root: ROOT, sshRemoteId: null, revision: 2, changedPaths: ['People/Ada.md'] });
			await screen.findByText('live', undefined, { timeout: DATAVIEW_REFRESH_DEBOUNCE_MS * 4 });
		});
	});
});
