import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act, within } from '@testing-library/react';
import { SqliteViewer } from '../../../../renderer/components/SqliteViewer';
import { SQLITE_QUERY_WRITE_UNDO_MESSAGE } from '../../../../shared/sqlite/undo';
import type {
	SqliteBlobRequest,
	SqliteCellUpdateRequest,
	SqliteColumnCatalog,
	SqliteDatabaseInfo,
	SqliteEditability,
	SqliteIntegrityResult,
	SqliteObjectList,
	SqliteObjectSchema,
	SqliteObjectStats,
	SqliteObjectSummary,
	SqliteQueryExportRequest,
	SqliteQueryHistory,
	SqliteQueryRequest,
	SqliteQueryResult,
	SqliteRowCount,
	SqliteRowsPage,
	SqliteRowsRequest,
	SqliteStatementLog,
} from '../../../../shared/sqlite/types';
import { LayerStackProvider } from '../../../../renderer/contexts/LayerStackContext';
import { mockTheme } from '../../../helpers/mockTheme';
import { installLocalStorageMock } from '../../../helpers/mockLocalStorage';

vi.mock('../../../../renderer/components/FilePreview/markdownEditor', async () => {
	const { markdownEditorModuleMock } = await import('../../../helpers/mockMarkdownEditor');
	return markdownEditorModuleMock();
});

const notifyToastMock = vi.hoisted(() => vi.fn());
vi.mock('../../../../renderer/stores/notificationStore', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../../../renderer/stores/notificationStore')>()),
	notifyToast: notifyToastMock,
}));

vi.mock('@tanstack/react-virtual', () => ({
	useVirtualizer: (opts: { count: number; estimateSize: () => number }) => {
		const items = Array.from({ length: opts.count }, (_, index) => ({
			index,
			key: index,
			start: index * opts.estimateSize(),
			size: opts.estimateSize(),
		}));
		return {
			getTotalSize: () => opts.count * opts.estimateSize(),
			getVirtualItems: () => items,
		};
	},
}));

function object(overrides: Partial<SqliteObjectSummary>): SqliteObjectSummary {
	return {
		name: 'users',
		kind: 'table',
		tableName: 'users',
		tableType: 'table',
		internal: false,
		countable: true,
		hasStorage: true,
		...overrides,
	};
}

const INFO: SqliteDatabaseInfo = { handle: 'h1', displayPath: '/data/app.db', fileBytes: 65536 };

const LIST: SqliteObjectList = {
	objects: [object({ name: 'users' }), object({ name: 'events', withoutRowid: true })],
	sizesAvailable: true,
};

const STATS: Record<string, SqliteObjectStats> = {
	users: { name: 'users', rowCount: 1204, rowCountCapped: false, sizeBytes: 8192 },
	events: { name: 'events', rowCount: 100000, rowCountCapped: true, sizeBytes: 1048576 },
};

const EVENTS_EDITABILITY: SqliteEditability = {
	editable: true,
	identity: { kind: 'primary-key', columns: ['id'], keyMayBeNull: false },
	readOnlyColumns: [
		{
			name: 'payload',
			reason: 'payload is a generated column: SQLite calculates its value from other columns.',
		},
	],
};

function eventsPage(request: SqliteRowsRequest, total = 2): SqliteRowsPage {
	const count = Math.max(0, Math.min(request.limit, total - request.offset));
	return {
		name: request.name,
		columns: [
			{ name: 'id', declaredType: 'INTEGER' },
			{ name: 'kind', declaredType: 'TEXT' },
			{ name: 'payload', declaredType: null },
		],
		rows: Array.from({ length: count }, (_, index) => [
			request.offset + index + 1,
			index === 0 ? '' : 'click',
			index === 0 ? null : { kind: 'blob', head: 'ff', bytes: 2048 },
		]),
		rowids: null,
		rowKeys: Array.from({ length: count }, (_, index) => [
			{ type: 'integer' as const, text: String(request.offset + index + 1) },
		]),
		rowVersions: Array.from(
			{ length: count },
			(_, index) => `version-${request.offset + index + 1}`
		),
		offset: request.offset,
		hasMore: request.offset + count < total,
		orderedBy: request.sort ? [request.sort.column, 'id'] : ['id'],
		elapsedMs: 3,
		filtered: Boolean(request.filter),
		editability: EVENTS_EDITABILITY,
	};
}

const EVENTS_SCHEMA: SqliteObjectSchema = {
	name: 'events',
	kind: 'table',
	tableName: 'events',
	sql: "CREATE TABLE events (id INTEGER, kind TEXT NOT NULL DEFAULT 'click', PRIMARY KEY (id)) WITHOUT ROWID",
	columns: [
		{
			name: 'id',
			declaredType: 'INTEGER',
			affinity: 'INTEGER',
			notNull: true,
			defaultValue: null,
			primaryKeyPosition: 1,
			references: [],
		},
		{
			name: 'kind',
			declaredType: 'TEXT',
			affinity: 'TEXT',
			notNull: true,
			defaultValue: "'click'",
			primaryKeyPosition: 0,
			references: [],
		},
		{
			name: 'payload',
			declaredType: '',
			affinity: 'BLOB',
			notNull: false,
			defaultValue: null,
			primaryKeyPosition: 0,
			generated: 'stored',
			references: [],
		},
	],
	foreignKeys: [],
	editability: EVENTS_EDITABILITY,
};

const CATALOG: SqliteColumnCatalog = {
	objects: [
		{
			name: 'users',
			kind: 'table',
			internal: false,
			columns: [
				{ name: 'id', declaredType: 'INTEGER' },
				{ name: 'email', declaredType: 'TEXT' },
			],
		},
	],
};

function queryWindow(request: SqliteQueryRequest): SqliteQueryResult {
	return {
		statement: 'SELECT',
		columns: [{ name: 'id', declaredType: 'INTEGER' }],
		rows: [[1]],
		offset: request.offset ?? 0,
		hasMore: false,
		returnsRows: true,
		elapsedMs: 3,
	};
}

let open: ReturnType<typeof vi.fn>;
let listObjects: ReturnType<typeof vi.fn>;
let readObjectStats: ReturnType<typeof vi.fn>;
let close: ReturnType<typeof vi.fn>;
let readSchema: ReturnType<typeof vi.fn>;
let readColumns: ReturnType<typeof vi.fn>;
let readRows: ReturnType<typeof vi.fn>;
let countRows: ReturnType<typeof vi.fn>;
let saveBlob: ReturnType<typeof vi.fn>;
let saveFile: ReturnType<typeof vi.fn>;
let checkIntegrity: ReturnType<typeof vi.fn>;
let runQuery: ReturnType<typeof vi.fn>;
let cancelQuery: ReturnType<typeof vi.fn>;
let exportQuery: ReturnType<typeof vi.fn>;
let readQueryHistory: ReturnType<typeof vi.fn>;
let forgetQueryHistory: ReturnType<typeof vi.fn>;
let readStatementLog: ReturnType<typeof vi.fn>;
let clearStatementLog: ReturnType<typeof vi.fn>;
let enableEditing: ReturnType<typeof vi.fn>;
let disableEditing: ReturnType<typeof vi.fn>;
let updateCell: ReturnType<typeof vi.fn>;
let insertRow: ReturnType<typeof vi.fn>;
let deleteRow: ReturnType<typeof vi.fn>;
let undoEdit: ReturnType<typeof vi.fn>;
let beginTransaction: ReturnType<typeof vi.fn>;
let readTransaction: ReturnType<typeof vi.fn>;
let endTransaction: ReturnType<typeof vi.fn>;

beforeEach(() => {
	installLocalStorageMock();
	open = vi.fn().mockResolvedValue(INFO);
	listObjects = vi.fn().mockResolvedValue(LIST);
	readObjectStats = vi.fn(async (_handle: string, names: string[]) => [STATS[names[0]]]);
	close = vi.fn().mockResolvedValue(undefined);
	readSchema = vi.fn(async (_handle: string, name: string) => ({ ...EVENTS_SCHEMA, name }));
	readColumns = vi.fn().mockResolvedValue(CATALOG);
	readRows = vi.fn(async (request: SqliteRowsRequest) => eventsPage(request));
	countRows = vi.fn(() => new Promise<SqliteRowCount>(() => {}));
	saveBlob = vi.fn(async (request: SqliteBlobRequest) => ({
		path: request.destPath,
		bytes: 2048,
		rowid: request.rowid ?? null,
	}));
	saveFile = vi.fn().mockResolvedValue('/tmp/payload.bin');
	checkIntegrity = vi.fn(() => new Promise<SqliteIntegrityResult>(() => {}));
	runQuery = vi.fn(async (request: SqliteQueryRequest) => queryWindow(request));
	cancelQuery = vi.fn().mockResolvedValue(true);
	exportQuery = vi.fn(async (request: SqliteQueryExportRequest) => ({
		path: request.destPath,
		format: request.format ?? 'csv',
		rows: 1,
		columns: 1,
		bytes: 10,
		elapsedMs: 2,
	}));
	readQueryHistory = vi.fn(
		async (): Promise<SqliteQueryHistory> => ({ path: '/data/app.db', entries: [] })
	);
	forgetQueryHistory = vi.fn(
		async (): Promise<SqliteQueryHistory> => ({ path: '/data/app.db', entries: [] })
	);
	readStatementLog = vi.fn(
		async (): Promise<SqliteStatementLog> => ({ path: '/data/app.db', entries: [] })
	);
	clearStatementLog = vi.fn(
		async (): Promise<SqliteStatementLog> => ({ path: '/data/app.db', entries: [] })
	);
	enableEditing = vi.fn(async (handle: string) => ({ handle, editToken: 'token-1' }));
	disableEditing = vi.fn().mockResolvedValue(true);
	updateCell = vi.fn(async (request: SqliteCellUpdateRequest) => {
		const page = eventsPage({ handle: 'h1', name: 'events', offset: 0, limit: 10 });
		const key = request.row.kind === 'primary-key' ? request.row.values.id : null;
		const position = Math.min(Number(key?.text ?? 1), page.rows.length) - 1;
		const index = page.columns.findIndex((column) => column.name === request.column);
		const row = [...page.rows[position]];
		row[index] = request.value.text;
		return {
			name: 'events',
			column: request.column,
			columns: page.columns,
			row,
			key: { kind: 'primary-key', values: { id: key } },
			version: `after-${request.column}`,
			otherChanges: 0,
			undo: {
				kind: 'restore-cell',
				name: 'events',
				column: request.column,
				row: { kind: 'primary-key', values: { id: key } },
				version: `after-${request.column}`,
				value: { type: 'text', text: String(page.rows[position][index]) },
			},
			elapsedMs: 4,
		};
	});
	insertRow = vi.fn(async () => ({
		name: 'events',
		columns: eventsPage({ handle: 'h1', name: 'events', offset: 0, limit: 2 }).columns,
		row: [3, 'tap', null],
		key: { kind: 'primary-key', values: { id: { type: 'integer', text: '3' } } },
		otherChanges: 0,
		undo: {
			kind: 'remove-row',
			name: 'events',
			row: { kind: 'primary-key', values: { id: { type: 'integer', text: '3' } } },
			version: 'after-insert',
		},
		elapsedMs: 2,
	}));
	deleteRow = vi.fn(async (request: { row: unknown }) => ({
		name: 'events',
		key: request.row,
		otherChanges: 0,
		undo: { kind: 'restore-row', name: 'events', rowid: null, values: {} },
		elapsedMs: 2,
	}));
	undoEdit = vi.fn(async (request: { step: { kind: string; name: string } }) => ({
		name: request.step.name,
		kind: request.step.kind,
		key: { kind: 'primary-key', values: { id: { type: 'integer', text: '2' } } },
		otherChanges: 0,
		elapsedMs: 3,
	}));
	beginTransaction = vi.fn();
	readTransaction = vi.fn(async () => ({ transaction: null, lastEnd: null }));
	endTransaction = vi.fn();
	notifyToastMock.mockReset();

	(window as unknown as { maestro: unknown }).maestro = {
		sqlite: {
			open,
			checkIntegrity,
			listObjects,
			readObjectStats,
			readSchema,
			readColumns,
			readRows,
			countRows,
			saveBlob,
			runQuery,
			cancelQuery,
			exportQuery,
			readQueryHistory,
			forgetQueryHistory,
			readStatementLog,
			clearStatementLog,
			onStatementLogged: () => () => {},
			enableEditing,
			disableEditing,
			updateCell,
			insertRow,
			deleteRow,
			undoEdit,
			beginTransaction,
			readTransaction,
			endTransaction,
			close,
		},
		dialog: { saveFile },
	};
});

afterEach(() => {
	vi.restoreAllMocks();
});

function renderViewer() {
	return render(<SqliteViewer filePath="/data/app.db" fileName="app.db" theme={mockTheme} />);
}

describe('SqliteViewer editing unlock and grant-release safety', () => {
	it('opens read-only and asks for nothing until editing is enabled', async () => {
		renderViewer();
		const strip = await screen.findByTestId('sqlite-editing');
		expect(strip).toHaveTextContent('read-only');
		expect(enableEditing).not.toHaveBeenCalled();
	});

	it('enables editing for this tab in one click, and Lock releases the grant', async () => {
		renderViewer();
		fireEvent.click(await screen.findByTestId('sqlite-editing-enable'));
		expect(enableEditing).toHaveBeenCalledWith('h1');
		expect(await screen.findByTestId('sqlite-editing-disable')).toBeInTheDocument();

		fireEvent.click(screen.getByTestId('sqlite-editing-disable'));
		expect(await screen.findByTestId('sqlite-editing-enable')).toBeInTheDocument();
		expect(disableEditing).toHaveBeenCalledWith('h1', 'token-1');
	});

	it('releases the grant on unmount, on file switch, and when a grant arrives after unmount', async () => {
		const view = renderViewer();
		fireEvent.click(await screen.findByTestId('sqlite-editing-enable'));
		await screen.findByTestId('sqlite-editing-disable');
		open.mockResolvedValue({ ...INFO, handle: 'h2', displayPath: '/data/other.db' });
		view.rerender(<SqliteViewer filePath="/data/other.db" fileName="other.db" theme={mockTheme} />);
		expect(disableEditing).toHaveBeenCalledWith('h1', 'token-1');
		expect(await screen.findByTestId('sqlite-editing-enable')).toBeInTheDocument();
		view.unmount();

		let resolveGrant: (grant: { handle: string; editToken: string }) => void = () => {};
		enableEditing.mockReturnValueOnce(
			new Promise((resolve) => {
				resolveGrant = resolve;
			})
		);
		const lateView = renderViewer();
		fireEvent.click(await screen.findByTestId('sqlite-editing-enable'));
		lateView.unmount();
		await act(async () => {
			resolveGrant({ handle: 'h2', editToken: 'late' });
		});
		expect(disableEditing).toHaveBeenCalledWith('h2', 'late');
	});
});

describe('SqliteViewer summary strip controls', () => {
	it('offers Data / Schema beside Browse / Query, and only while browsing', async () => {
		renderViewer();
		const strip = await screen.findByTestId('sqlite-summary-strip');
		expect(within(strip).getByTestId('sqlite-object-view')).toBeInTheDocument();

		fireEvent.click(within(strip).getByRole('button', { name: 'Query' }));
		expect(within(strip).queryByTestId('sqlite-object-view')).toBeNull();
		expect(within(strip).getByTestId('sqlite-viewer-mode')).toBeInTheDocument();
	});
});

describe('SqliteViewer undo and read-only query enforcement', () => {
	function kindCell(row: number): HTMLElement {
		return screen.getByTestId(`sqlite-row-${row}`).children[2] as HTMLElement;
	}

	async function renderEditing() {
		const view = render(
			<LayerStackProvider>
				<SqliteViewer filePath="/data/app.db" fileName="app.db" theme={mockTheme} />
			</LayerStackProvider>
		);
		await screen.findByTestId('sqlite-row-1');
		fireEvent.click(screen.getByTestId('sqlite-editing-enable'));
		await screen.findByTestId('sqlite-rows-editability');
		return view;
	}

	async function editKind(row: number, value: string) {
		fireEvent.doubleClick(kindCell(row));
		const editor = await screen.findByTestId('sqlite-cell-editor');
		fireEvent.change(editor, { target: { value } });
		fireEvent.keyDown(editor, { key: 'Enter' });
		await waitFor(() => expect(screen.queryByTestId('sqlite-cell-editor')).not.toBeInTheDocument());
	}

	it('drops the last write undo step when the tab locks', async () => {
		await renderEditing();
		await editKind(1, 'view');
		await screen.findByTestId('sqlite-undo');
		fireEvent.click(screen.getByTestId('sqlite-editing-disable'));
		await waitFor(() =>
			expect(screen.queryByTestId('sqlite-undo-control')).not.toBeInTheDocument()
		);
		fireEvent.click(screen.getByTestId('sqlite-editing-enable'));
		await screen.findByTestId('sqlite-editing-disable');
		expect(screen.queryByTestId('sqlite-undo-control')).not.toBeInTheDocument();
	});

	it('keeps query mode read-only before unlock and after Lock, and blocks raw BEGIN', async () => {
		localStorage.setItem('sqlite-viewer-mode', 'query');
		renderViewer();
		const editor = await screen.findByRole('textbox');
		fireEvent.change(editor, { target: { value: 'SELECT 1' } });
		fireEvent.click(screen.getByTestId('sqlite-query-run'));
		await waitFor(() => expect(runQuery).toHaveBeenCalledTimes(1));
		expect(runQuery.mock.calls[0][0].editToken).toBeNull();

		fireEvent.click(screen.getByTestId('sqlite-editing-enable'));
		await screen.findByTestId('sqlite-editing-disable');
		fireEvent.change(editor, { target: { value: 'BEGIN' } });
		fireEvent.click(screen.getByTestId('sqlite-query-run'));
		expect(await screen.findByTestId('sqlite-query-error')).toHaveTextContent(
			'BEGIN is refused here'
		);
		expect(runQuery).toHaveBeenCalledTimes(1);

		runQuery.mockResolvedValueOnce({
			statement: 'DELETE',
			columns: [],
			rows: [],
			offset: 0,
			hasMore: false,
			returnsRows: false,
			elapsedMs: 5,
			write: {
				changes: 3,
				otherChanges: 0,
				schemaChanges: [],
				backup: { path: '/data/app.maestro-backup-1.db', bytes: 8192, createdAt: 1 },
			},
		});
		fireEvent.change(editor, { target: { value: 'DELETE FROM users WHERE id > 1' } });
		fireEvent.click(screen.getByTestId('sqlite-query-run'));
		expect(await screen.findByTestId('sqlite-undo-unavailable')).toHaveAttribute(
			'title',
			SQLITE_QUERY_WRITE_UNDO_MESSAGE
		);

		fireEvent.click(screen.getByTestId('sqlite-editing-disable'));
		await screen.findByTestId('sqlite-editing-enable');
		fireEvent.click(screen.getByTestId('sqlite-query-run'));
		expect(await screen.findByTestId('sqlite-query-error')).toHaveTextContent(
			'DELETE is not a read-only statement.'
		);
		expect(runQuery).toHaveBeenCalledTimes(2);
	});
});
