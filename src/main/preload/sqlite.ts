/**
 * Preload API for SQLite previews
 *
 * Exposes window.maestro.sqlite: open a database read-only, read its summary,
 * check its integrity, list its schema
 * objects, measure their row counts and sizes, read one object's structure,
 * read every table's column names for SQL completion,
 * read a window of a table's rows, count its rows, run a read-only statement
 * (and stop it), export a statement's result to a file, read and forget the
 * file's query history, read and clear its statement log (and hear it
 * change), save a BLOB to a file, turn this tab's editing on and off, change
 * one cell, insert or delete one row, close the handle.
 */

import { bindInvoke, subscribeIpc } from './ipc-helpers';
import { SQLITE_STATEMENT_LOGGED_CHANNEL } from '../../shared/sqlite/statementLog';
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
} from '../../shared/sqlite/types';

const invoke = bindInvoke('sqlite');

export function createSqliteApi() {
	return {
		/** Open a local SQLite database read-only. Returns a handle used by every subsequent call. */
		open: invoke<[filePath: string], SqliteDatabaseInfo>('open'),

		/** Database-wide facts from the header: page size and count, free pages, encoding, journal mode, user_version, application_id. */
		readSummary: invoke<[handle: string], SqliteDatabaseSummary>('readSummary'),

		/** Run `PRAGMA quick_check` (`quick`) or `PRAGMA integrity_check` (`full`) in a child process. */
		checkIntegrity: invoke<[handle: string, mode: SqliteIntegrityMode], SqliteIntegrityResult>(
			'checkIntegrity'
		),

		/** Every table, view, index, and trigger in the main schema. */
		listObjects: invoke<[handle: string], SqliteObjectList>('listObjects'),

		/** Row counts and on-disk sizes for the named objects, within a time budget. */
		readObjectStats: invoke<[handle: string, names: string[]], SqliteObjectStats[]>(
			'readObjectStats'
		),

		/** One object's columns, index key columns, and CREATE SQL. */
		readSchema: invoke<[handle: string, name: string, kind?: SqliteObjectKind], SqliteObjectSchema>(
			'readSchema'
		),

		/** Every table's and view's column names, for the SQL editor's schema-aware completion. */
		readColumns: invoke<[handle: string], SqliteColumnCatalog>('readColumns'),

		/** One window of a table's or view's rows (`LIMIT`/`OFFSET`), sorted in SQLite when `sort` is set. */
		readRows: invoke<[request: SqliteRowsRequest], SqliteRowsPage>('readRows'),

		/** Count the rows a filter matches, a time budget at a time. */
		countRows: invoke<[request: SqliteCountRequest], SqliteRowCount>('countRows'),

		/** Run one statement and return a window of its result (writes require a live `editToken`). */
		runQuery: invoke<[request: SqliteQueryRequest], SqliteQueryResult>('runQuery'),

		/** Stop the run or export started under `queryId`. Resolves whether one was running. */
		cancelQuery: invoke<[queryId: string], boolean>('cancelQuery'),

		/** Write every row of one read-only statement to `destPath` as CSV or JSON Lines in a child process. */
		exportQuery: invoke<[request: SqliteQueryExportRequest], SqliteQueryExported>('exportQuery'),

		/** The statements run against this database, newest first. */
		readQueryHistory: invoke<[handle: string], SqliteQueryHistory>('readQueryHistory'),

		/** Forget one history entry, or all of them with `entryId` null. Resolves the history left. */
		forgetQueryHistory: invoke<[handle: string, entryId: string | null], SqliteQueryHistory>(
			'forgetQueryHistory'
		),

		/** Every write made to this database (any tab, the CLI), newest first. */
		readStatementLog: invoke<[handle: string], SqliteStatementLog>('readStatementLog'),

		/** Forget this database's whole statement log. Resolves the (empty) log left. */
		clearStatementLog: invoke<[handle: string], SqliteStatementLog>('clearStatementLog'),

		/** Hear each database whose statement log changed, by path. Returns the unsubscribe. */
		onStatementLogged: (callback: (databasePath: string) => void): (() => void) =>
			subscribeIpc(SQLITE_STATEMENT_LOGGED_CHANNEL, callback),

		/** Write one BLOB cell to `destPath`, whole. */
		saveBlob: invoke<[request: SqliteBlobRequest], SqliteBlobSaved>('saveBlob'),

		/** Turn editing on for this tab. Resolves the tab's grant. */
		enableEditing: invoke<[handle: string], SqliteEditingGrant>('enableEditing'),

		/** Turn this tab's editing off again. Resolves whether a live grant was revoked. */
		disableEditing: invoke<[handle: string, editToken: string], boolean>('disableEditing'),

		/** Change one cell: a single-row UPDATE keyed on the row's rowid or primary key. */
		updateCell: invoke<[request: SqliteCellUpdateRequest], SqliteCellUpdateResult>('updateCell'),

		/** Add one row: a single-row INSERT, columns left out taking their DEFAULT. */
		insertRow: invoke<[request: SqliteRowInsertRequest], SqliteRowInsertResult>('insertRow'),

		/** Remove one row: a single-row DELETE keyed on its rowid or primary key. */
		deleteRow: invoke<[request: SqliteRowDeleteRequest], SqliteRowDeleteResult>('deleteRow'),

		/** Take back one write using the `undo` step its result returned. */
		undoEdit: invoke<[request: SqliteUndoRequest], SqliteUndoResult>('undoEdit'),

		/** Begin an explicit transaction for this tab (`BEGIN IMMEDIATE`). */
		beginTransaction: invoke<[request: SqliteTransactionRequest], SqliteTransactionState>(
			'beginTransaction'
		),

		/** This tab's open transaction, if any, and how its last one ended. */
		readTransaction: invoke<[request: SqliteTransactionRequest], SqliteTransactionStatus>(
			'readTransaction'
		),

		/** Commit or roll back this tab's open transaction. */
		endTransaction: invoke<[request: SqliteTransactionEndRequest], SqliteTransactionEnd>(
			'endTransaction'
		),

		/** Release the read-only connection. */
		close: invoke<[handle: string], void>('close'),
	};
}
