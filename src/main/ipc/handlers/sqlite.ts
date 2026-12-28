/**
 * SQLite IPC Handlers
 *
 * The renderer's view of a SQLite database goes through these calls. As with
 * parquet, no database bytes cross IPC: `open` returns a summary and a handle,
 * the summary and integrity calls return header facts and a verdict, the
 * table-list, schema, and column-catalog calls return names, numbers, and
 * schema text,
 * the row calls return one bounded window of cells, a query run returns one
 * window of a read-only statement's result, an export writes a statement's
 * whole result to a file in a child process, the history calls read and
 * forget what ran against the file, a BLOB save writes the
 * value to disk here rather than shipping it, the editing switch hands one
 * tab a write token (sqlite-editing.ts) without writing anything, a cell edit
 * sends that token back with one single-row UPDATE (sqlite-row-edit.ts), an
 * insert or a delete with one single-row INSERT or DELETE (same file), the
 * transaction calls begin, read, and end Query mode's explicit transaction
 * (sqlite-transaction.ts), the statement-log calls read and clear every write
 * made to the file (sqlite-statement-log.ts, announced to every window on
 * `sqlite:statementLogged` as each lands), and
 * the connections stay in this process (see src/main/sqlite/sqlite-database.ts).
 */

import { BrowserWindow, ipcMain } from 'electron';

import type {
	SqliteBlobRequest,
	SqliteBlobSaved,
	SqliteCellUpdateRequest,
	SqliteCellUpdateResult,
	SqliteColumnCatalog,
	SqliteCountRequest,
	SqliteDatabaseInfo,
	SqliteDatabaseSummary,
	SqliteEditingGrant,
	SqliteIntegrityMode,
	SqliteIntegrityResult,
	SqliteObjectKind,
	SqliteObjectList,
	SqliteObjectSchema,
	SqliteObjectStats,
	SqliteQueryExported,
	SqliteQueryExportRequest,
	SqliteQueryHistory,
	SqliteQueryRequest,
	SqliteQueryResult,
	SqliteRowCount,
	SqliteRowDeleteRequest,
	SqliteRowDeleteResult,
	SqliteRowInsertRequest,
	SqliteRowInsertResult,
	SqliteRowsPage,
	SqliteRowsRequest,
	SqliteStatementLog,
	SqliteTransactionEnd,
	SqliteTransactionEndRequest,
	SqliteTransactionRequest,
	SqliteTransactionState,
	SqliteTransactionStatus,
	SqliteUndoRequest,
	SqliteUndoResult,
} from '../../../shared/sqlite/types';
import { withSqliteErrorOffset } from '../../../shared/sqlite/queryError';
import { SQLITE_STATEMENT_LOGGED_CHANNEL } from '../../../shared/sqlite/statementLog';
import { createSafeSend } from '../../utils/safe-send';

export function registerSqliteHandlers(): void {
	const broadcast = createSafeSend(() => BrowserWindow.getAllWindows());
	let statementLogWired = false;
	const ensureStatementLogBroadcast = async () => {
		const mod = await import('../../sqlite/sqlite-statement-log');
		if (!statementLogWired) {
			statementLogWired = true;
			// A write landed in some database's log: every window's Log on that file reads again.
			mod.onSqliteStatementLogged((databasePath) =>
				broadcast(SQLITE_STATEMENT_LOGGED_CHANNEL, databasePath)
			);
		}
		return mod;
	};

	// Open a local database read-only. Reuses the connection already open on
	// the same file, so two tabs on one database share a descriptor.
	ipcMain.handle('sqlite:open', async (_event, filePath: string): Promise<SqliteDatabaseInfo> => {
		const [{ openSqliteDatabase }] = await Promise.all([
			import('../../sqlite/sqlite-database'),
			ensureStatementLogBroadcast(),
		]);
		return openSqliteDatabase(filePath);
	});

	// The summary strip: page size and count, encoding, journal mode,
	// user_version, application_id. Header pragmas only, so instant.
	ipcMain.handle(
		'sqlite:readSummary',
		async (_event, handle: string): Promise<SqliteDatabaseSummary> => {
			const { readSqliteDatabaseSummary } = await import('../../sqlite/sqlite-summary');
			return readSqliteDatabaseSummary(handle);
		}
	);

	// The integrity flag. Reads every page, so it runs in a child process with
	// its own read-only connection; this call only waits for the verdict.
	ipcMain.handle(
		'sqlite:checkIntegrity',
		async (_event, handle: string, mode: SqliteIntegrityMode): Promise<SqliteIntegrityResult> => {
			const { checkSqliteIntegrity } = await import('../../sqlite/sqlite-integrity');
			return checkSqliteIntegrity(handle, mode === 'full' ? 'full' : 'quick');
		}
	);

	// The table-list rail: every table, view, index, and trigger. Reads only
	// sqlite_master, so it is instant whatever the database's size.
	ipcMain.handle(
		'sqlite:listObjects',
		async (_event, handle: string): Promise<SqliteObjectList> => {
			const { listSqliteObjects } = await import('../../sqlite/sqlite-objects');
			return listSqliteObjects(handle);
		}
	);

	// Row counts and sizes for the named objects, measured against a time
	// budget. The reply covers a prefix of `names`; the renderer asks again for
	// the rest, so the main process is never held for a whole database.
	ipcMain.handle(
		'sqlite:readObjectStats',
		async (_event, handle: string, names: string[]): Promise<SqliteObjectStats[]> => {
			const { readSqliteObjectStats } = await import('../../sqlite/sqlite-objects');
			return readSqliteObjectStats(handle, names);
		}
	);

	// One object's structure for the content pane: columns with type,
	// affinity, nullability, default, primary key and foreign-key targets, an
	// index's key columns, and the original CREATE SQL. Schema metadata only.
	ipcMain.handle(
		'sqlite:readSchema',
		async (
			_event,
			handle: string,
			name: string,
			kind?: SqliteObjectKind
		): Promise<SqliteObjectSchema> => {
			const { readSqliteObjectSchema } = await import('../../sqlite/sqlite-schema');
			return readSqliteObjectSchema(handle, name, kind);
		}
	);

	// The SQL editor's completion catalog: every table's and view's column
	// names. Schema metadata only, one pragma per object.
	ipcMain.handle(
		'sqlite:readColumns',
		async (_event, handle: string): Promise<SqliteColumnCatalog> => {
			const { readSqliteColumnCatalog } = await import('../../sqlite/sqlite-schema');
			return readSqliteColumnCatalog(handle);
		}
	);

	// One window of a table's or view's rows for the table view: LIMIT/OFFSET
	// paged, optionally sorted by one column in SQLite. Long TEXT and BLOB
	// values arrive cut to a head plus their length.
	ipcMain.handle(
		'sqlite:readRows',
		async (_event, request: SqliteRowsRequest): Promise<SqliteRowsPage> => {
			const { readSqliteRows } = await import('../../sqlite/sqlite-rows');
			return readSqliteRows(request);
		}
	);

	// The table view's converging row count: rows walked against a time
	// budget, with a cursor the renderer hands back to continue. The count
	// grows call by call until `complete`, so main is never held for a table.
	ipcMain.handle(
		'sqlite:countRows',
		async (_event, request: SqliteCountRequest): Promise<SqliteRowCount> => {
			const { countSqliteRows } = await import('../../sqlite/sqlite-count');
			return countSqliteRows(request);
		}
	);

	// Query mode's Run: one read-only statement, in a child process with its
	// own connection, so a runaway query can time out or be killed. One
	// window of the result comes back; the next re-runs it at an offset.
	// IPC keeps only an error's message, so a syntax error's offset rides on
	// it (`withSqliteErrorOffset()`), for the panel to underline the token.
	ipcMain.handle(
		'sqlite:runQuery',
		async (_event, request: SqliteQueryRequest): Promise<SqliteQueryResult> => {
			const { runSqliteQuery } = await import('../../sqlite/sqlite-query');
			try {
				return await runSqliteQuery(request);
			} catch (error) {
				const offset = (error as { offset?: unknown } | null)?.offset;
				if (!(error instanceof Error) || typeof offset !== 'number') throw error;
				throw new Error(withSqliteErrorOffset(error.message, offset));
			}
		}
	);

	// Query mode's Stop: terminate the run (or export) going under this id.
	ipcMain.handle('sqlite:cancelQuery', async (_event, queryId: string): Promise<boolean> => {
		const { cancelSqliteQuery } = await import('../../sqlite/sqlite-query');
		return cancelSqliteQuery(queryId);
	});

	// Query mode's Export: the statement's whole result written to a file as
	// CSV or JSON Lines, in a child process; only what was written comes back.
	ipcMain.handle(
		'sqlite:exportQuery',
		async (_event, request: SqliteQueryExportRequest): Promise<SqliteQueryExported> => {
			const { exportSqliteQuery } = await import('../../sqlite/sqlite-query');
			return exportSqliteQuery(request);
		}
	);

	// Query mode's History rail: what ran against this file, newest first.
	ipcMain.handle(
		'sqlite:readQueryHistory',
		async (_event, handle: string): Promise<SqliteQueryHistory> => {
			const { readSqliteQueryHistory } = await import('../../sqlite/sqlite-query-history');
			return readSqliteQueryHistory(handle);
		}
	);

	// Forget one history entry, or the whole history with a null id. Answers
	// with the history left.
	ipcMain.handle(
		'sqlite:forgetQueryHistory',
		async (_event, handle: string, entryId: string | null): Promise<SqliteQueryHistory> => {
			const { forgetSqliteQueryHistory } = await import('../../sqlite/sqlite-query-history');
			return forgetSqliteQueryHistory(handle, entryId ?? null);
		}
	);

	// The viewer's Log: every write made to this file, newest first, from
	// any tab or the CLI. Each write is recorded by its own write path.
	ipcMain.handle(
		'sqlite:readStatementLog',
		async (_event, handle: string): Promise<SqliteStatementLog> => {
			const { readSqliteStatementLog } = await ensureStatementLogBroadcast();
			return readSqliteStatementLog(handle);
		}
	);
	ipcMain.handle(
		'sqlite:clearStatementLog',
		async (_event, handle: string): Promise<SqliteStatementLog> => {
			const { clearSqliteStatementLog } = await ensureStatementLogBroadcast();
			return clearSqliteStatementLog(handle);
		}
	);

	// Save one BLOB cell to a file, whole. The value is read and written in
	// this process; only the path and the byte count come back.
	ipcMain.handle(
		'sqlite:saveBlob',
		async (_event, request: SqliteBlobRequest): Promise<SqliteBlobSaved> => {
			const { saveSqliteBlob } = await import('../../sqlite/sqlite-blob');
			return saveSqliteBlob(request);
		}
	);

	// The tab's "Enable editing" switch. Off by default; turning it on checks
	// that the file could be written and hands this tab alone a token every
	// write must send back. Nothing is written by either call.
	ipcMain.handle(
		'sqlite:enableEditing',
		async (_event, handle: string): Promise<SqliteEditingGrant> => {
			const { enableSqliteEditing } = await import('../../sqlite/sqlite-editing');
			return enableSqliteEditing(handle);
		}
	);
	ipcMain.handle(
		'sqlite:disableEditing',
		async (_event, handle: string, editToken: string): Promise<boolean> => {
			const { disableSqliteEditing } = await import('../../sqlite/sqlite-editing');
			return disableSqliteEditing(handle, editToken);
		}
	);

	// The table view's cell edit: one parameterised single-row UPDATE keyed on
	// the row's identity, refused unless the tab's editing token is live. The
	// first write of the session waits for the file's backup.
	ipcMain.handle(
		'sqlite:updateCell',
		async (_event, request: SqliteCellUpdateRequest): Promise<SqliteCellUpdateResult> => {
			const { updateSqliteCell } = await import('../../sqlite/sqlite-row-edit');
			return updateSqliteCell(request);
		}
	);

	// The table view's Insert row and the record view's Delete row: one
	// single-row INSERT or DELETE, gated and backed up the same way.
	ipcMain.handle(
		'sqlite:insertRow',
		async (_event, request: SqliteRowInsertRequest): Promise<SqliteRowInsertResult> => {
			const { insertSqliteRow } = await import('../../sqlite/sqlite-row-edit');
			return insertSqliteRow(request);
		}
	);
	ipcMain.handle(
		'sqlite:deleteRow',
		async (_event, request: SqliteRowDeleteRequest): Promise<SqliteRowDeleteResult> => {
			const { deleteSqliteRow } = await import('../../sqlite/sqlite-row-edit');
			return deleteSqliteRow(request);
		}
	);

	// The viewer's Undo: the step the last write returned, applied as one
	// single-row write through the same path, gate, and backup.
	ipcMain.handle(
		'sqlite:undoEdit',
		async (_event, request: SqliteUndoRequest): Promise<SqliteUndoResult> => {
			const { undoSqliteEdit } = await import('../../sqlite/sqlite-row-edit');
			return undoSqliteEdit(request);
		}
	);

	// Query mode's explicit transaction: Begin (gate, backup, BEGIN IMMEDIATE
	// held in a child), its status, and Commit or Roll back. Statements run in
	// it through `sqlite:runQuery` with `transactionId`.
	ipcMain.handle(
		'sqlite:beginTransaction',
		async (_event, request: SqliteTransactionRequest): Promise<SqliteTransactionState> => {
			const { beginSqliteTransaction } = await import('../../sqlite/sqlite-transaction');
			return beginSqliteTransaction(request);
		}
	);
	ipcMain.handle(
		'sqlite:readTransaction',
		async (_event, request: SqliteTransactionRequest): Promise<SqliteTransactionStatus> => {
			const { readSqliteTransaction } = await import('../../sqlite/sqlite-transaction');
			return readSqliteTransaction(request);
		}
	);
	ipcMain.handle(
		'sqlite:endTransaction',
		async (_event, request: SqliteTransactionEndRequest): Promise<SqliteTransactionEnd> => {
			const { endSqliteTransaction } = await import('../../sqlite/sqlite-transaction');
			return endSqliteTransaction(request);
		}
	);

	// Release the connection. Called when the tab closes; idle handles are
	// also reaped, so a missed close leaks nothing permanent.
	ipcMain.handle('sqlite:close', async (_event, handle: string): Promise<void> => {
		const { closeSqliteDatabase } = await import('../../sqlite/sqlite-database');
		return closeSqliteDatabase(handle);
	});
}
