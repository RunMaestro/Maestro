/**
 * SQLite WebSocket handlers, the CLI half of the SQLite viewer.
 *
 * The CLI cannot link better-sqlite3, so it asks the running app. Each verb
 * delegates to the same functions the `sqlite:*` IPC handlers call and never
 * closes the shared connection (idle reaper releases it once unused).
 */

import { saveSqliteBlob } from '../../../sqlite/sqlite-blob';
import { countAllSqliteRows } from '../../../sqlite/sqlite-count';
import { openSqliteDatabase } from '../../../sqlite/sqlite-database';
import { disableSqliteEditing, enableSqliteEditing } from '../../../sqlite/sqlite-editing';
import { checkSqliteIntegrity } from '../../../sqlite/sqlite-integrity';
import { listSqliteObjects, readAllSqliteObjectStats } from '../../../sqlite/sqlite-objects';
import { exportSqliteQuery, runSqliteQuery } from '../../../sqlite/sqlite-query';
import {
	beginSqliteTransaction,
	endSqliteTransaction,
	readSqliteTransaction,
} from '../../../sqlite/sqlite-transaction';
import {
	forgetSqliteQueryHistory,
	readSqliteQueryHistory,
} from '../../../sqlite/sqlite-query-history';
import {
	deleteSqliteRow,
	insertSqliteRow,
	undoSqliteEdit,
	updateSqliteCell,
} from '../../../sqlite/sqlite-row-edit';
import { readSqliteRows } from '../../../sqlite/sqlite-rows';
import {
	clearSqliteStatementLog,
	readSqliteStatementLog,
} from '../../../sqlite/sqlite-statement-log';
import { readSqliteObjectSchema } from '../../../sqlite/sqlite-schema';
import { readSqliteDatabaseSummary } from '../../../sqlite/sqlite-summary';
import type {
	SqliteIntegrityMode,
	SqliteObjectKind,
	SqliteParameterValue,
	SqliteParameterValues,
	SqliteRowKey,
	SqliteSortSpec,
	SqliteTransactionEnd,
	SqliteTransactionScript,
	SqliteUndoStep,
} from '../../../../shared/sqlite/types';
import { SQLITE_OBJECT_KINDS } from '../../../../shared/sqlite/objects';
import { SQLITE_CLI_UNLOCK_REQUIRED_MESSAGE } from '../../../../shared/sqlite/schema';
import { isTabularExportFormat } from '../../../../shared/tabularExport';
import type { MessageHandlerFn } from './shared';
import type { WebClientMessage } from './types';

const SORT_SHAPE_ERROR = 'sort must be { column, direction: "asc" | "desc" }';

type SqliteReplyFn = (payload: Record<string, unknown>) => void;

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** A message's `sort`: null when absent, undefined when malformed. */
function parseSort(value: unknown): SqliteSortSpec | null | undefined {
	if (value === undefined || value === null) return null;
	const raw = value as Partial<SqliteSortSpec>;
	if (typeof raw.column !== 'string' || (raw.direction !== 'asc' && raw.direction !== 'desc')) {
		return undefined;
	}
	return { column: raw.column, direction: raw.direction };
}

/** A message's `filter`: null when absent, undefined when not a string. */
function parseFilter(value: unknown): string | null | undefined {
	if (value === undefined || value === null) return null;
	return typeof value === 'string' ? value : undefined;
}

/** A failure's message, and a syntax error's offset in its statement. */
function failureOf(error: unknown): { error: string; errorOffset?: number } {
	const offset = (error as { offset?: unknown } | null)?.offset;
	return {
		error: error instanceof Error ? error.message : String(error),
		...(typeof offset === 'number' ? { errorOffset: offset } : {}),
	};
}

function sqliteFailureReply(error: unknown): Record<string, unknown> {
	return { success: false, ...failureOf(error) };
}

/**
 * Wrap a SQLite message handler so it binds a typed `reply` function carrying
 * `type` + `requestId` and catches uncaught errors uniformly.
 */
function withSqliteReply(
	resultType: string,
	run: (message: WebClientMessage, reply: SqliteReplyFn) => Promise<void>,
	includeOffset = false
): MessageHandlerFn {
	return async (ctx, client, message) => {
		const reply: SqliteReplyFn = (payload) => {
			ctx.send(client, { type: resultType, ...payload, requestId: message.requestId });
		};
		try {
			await run(message, reply);
		} catch (error) {
			reply(
				includeOffset
					? sqliteFailureReply(error)
					: { success: false, error: error instanceof Error ? error.message : String(error) }
			);
		}
	};
}

/**
 * Make one write for a CLI verb behind the per-call `enableEditing: true`
 * unlock, enabling editing on the file, writing, and always disabling again.
 */
async function writeWithCliUnlock<T>(
	message: WebClientMessage,
	filePath: string,
	reply: SqliteReplyFn,
	write: (handle: string, editToken: string) => Promise<T>
): Promise<void> {
	if (message.enableEditing !== true) {
		reply({ success: false, error: SQLITE_CLI_UNLOCK_REQUIRED_MESSAGE });
		return;
	}
	const database = await openSqliteDatabase(filePath);
	const grant = await enableSqliteEditing(database.handle);
	try {
		const result = await write(database.handle, grant.editToken);
		reply({ success: true, database, result });
	} finally {
		disableSqliteEditing(database.handle, grant.editToken);
	}
}

export const SQLITE_HANDLERS: Record<string, MessageHandlerFn> = {
	sqlite_read_summary: withSqliteReply('sqlite_summary_result', async (message, reply) => {
		const filePath = str(message.path);
		if (!filePath) {
			reply({ success: false, error: 'Missing required "path" for sqlite_read_summary' });
			return;
		}
		const integrity: SqliteIntegrityMode | null =
			message.integrity === 'quick' || message.integrity === 'full' ? message.integrity : null;
		if (integrity === null && message.integrity !== undefined && message.integrity !== null) {
			reply({ success: false, error: 'integrity must be "quick" or "full"' });
			return;
		}
		const database = await openSqliteDatabase(filePath);
		const summary = readSqliteDatabaseSummary(database.handle);
		const result = integrity ? await checkSqliteIntegrity(database.handle, integrity) : null;
		reply({ success: true, database, summary, integrity: result });
	}),

	sqlite_list_objects: withSqliteReply('sqlite_objects_result', async (message, reply) => {
		const filePath = str(message.path);
		if (!filePath) {
			reply({ success: false, error: 'Missing required "path" for sqlite_list_objects' });
			return;
		}
		const database = await openSqliteDatabase(filePath);
		const list = listSqliteObjects(database.handle);
		const stats = await readAllSqliteObjectStats(
			database.handle,
			list.objects.map((object) => object.name)
		);
		reply({ success: true, database, list, stats });
	}),

	sqlite_read_schema: withSqliteReply('sqlite_schema_result', async (message, reply) => {
		const filePath = str(message.path);
		const name = str(message.name);
		if (!filePath || !name) {
			reply({ success: false, error: 'Missing required "path" or "name" for sqlite_read_schema' });
			return;
		}
		const kind: SqliteObjectKind | undefined = SQLITE_OBJECT_KINDS.find(
			(entry) => entry === message.kind
		);
		if (message.kind !== undefined && !kind) {
			reply({ success: false, error: `Unknown object kind: ${String(message.kind)}` });
			return;
		}
		const database = await openSqliteDatabase(filePath);
		const schema = readSqliteObjectSchema(database.handle, name, kind);
		reply({ success: true, database, schema });
	}),

	sqlite_read_rows: withSqliteReply('sqlite_rows_result', async (message, reply) => {
		const filePath = str(message.path);
		const name = str(message.name);
		if (!filePath || !name) {
			reply({ success: false, error: 'Missing required "path" or "name" for sqlite_read_rows' });
			return;
		}
		const sort = parseSort(message.sort);
		if (sort === undefined) {
			reply({ success: false, error: SORT_SHAPE_ERROR });
			return;
		}
		const filter = parseFilter(message.filter);
		if (filter === undefined) {
			reply({ success: false, error: 'filter must be a string' });
			return;
		}
		const database = await openSqliteDatabase(filePath);
		const page = readSqliteRows({
			handle: database.handle,
			name,
			offset: (message.offset === undefined ? 0 : message.offset) as number,
			limit: (message.limit === undefined ? 50 : message.limit) as number,
			sort,
			filter,
		});
		reply({ success: true, database, page });
	}),

	sqlite_count_rows: withSqliteReply('sqlite_count_result', async (message, reply) => {
		const filePath = str(message.path);
		const name = str(message.name);
		if (!filePath || !name) {
			reply({ success: false, error: 'Missing required "path" or "name" for sqlite_count_rows' });
			return;
		}
		const filter = parseFilter(message.filter);
		if (filter === undefined) {
			reply({ success: false, error: 'filter must be a string' });
			return;
		}
		const database = await openSqliteDatabase(filePath);
		const count = await countAllSqliteRows({ handle: database.handle, name, filter });
		reply({ success: true, database, count });
	}),

	sqlite_save_blob: withSqliteReply('sqlite_blob_result', async (message, reply) => {
		const filePath = str(message.path);
		const name = str(message.name);
		const column = str(message.column);
		const destPath = str(message.destPath);
		if (!filePath || !name || !column || !destPath) {
			reply({
				success: false,
				error: 'Missing required "path", "name", "column", or "destPath" for sqlite_save_blob',
			});
			return;
		}
		const rowid =
			typeof message.rowid === 'string' || typeof message.rowid === 'number'
				? String(message.rowid)
				: null;
		const offset = typeof message.offset === 'number' ? message.offset : null;
		if (rowid === null && offset === null) {
			reply({ success: false, error: 'sqlite_save_blob needs a "rowid" or an "offset"' });
			return;
		}
		const sort = parseSort(message.sort);
		if (sort === undefined) {
			reply({ success: false, error: SORT_SHAPE_ERROR });
			return;
		}
		const filter = parseFilter(message.filter);
		if (filter === undefined) {
			reply({ success: false, error: 'filter must be a string' });
			return;
		}
		const database = await openSqliteDatabase(filePath);
		const saved = await saveSqliteBlob({
			handle: database.handle,
			name,
			column,
			rowid,
			offset,
			sort,
			filter,
			destPath,
		});
		reply({ success: true, database, saved });
	}),

	sqlite_run_query: withSqliteReply(
		'sqlite_query_result',
		async (message, reply) => {
			const filePath = str(message.path);
			const sql = str(message.sql);
			if (!filePath || !sql.trim()) {
				reply({ success: false, error: 'Missing required "path" or "sql" for sqlite_run_query' });
				return;
			}
			const run = (handle: string, editToken?: string) =>
				runSqliteQuery({
					handle,
					sql,
					offset: (message.offset === undefined ? 0 : message.offset) as number,
					limit: (message.limit === undefined ? 50 : message.limit) as number,
					params: (message.params ?? undefined) as SqliteParameterValues | undefined,
					plan: message.plan === true,
					...(editToken ? { editToken } : {}),
					...(message.dryRun === true ? { dryRun: true } : {}),
				});
			if (message.enableEditing === true) {
				await writeWithCliUnlock(message, filePath, reply, run);
				return;
			}
			const database = await openSqliteDatabase(filePath);
			const result = await run(database.handle);
			reply({ success: true, database, result });
		},
		true
	),

	sqlite_run_transaction: withSqliteReply(
		'sqlite_transaction_result',
		async (message, reply) => {
			const filePath = str(message.path);
			const statements = Array.isArray(message.statements) ? message.statements : [];
			const action = message.end;
			if (
				!filePath ||
				statements.length === 0 ||
				!statements.every((sql) => typeof sql === 'string' && sql.trim() !== '')
			) {
				reply({
					success: false,
					error:
						'Missing required "path" or "statements" (non-empty statement texts) for sqlite_run_transaction',
				});
				return;
			}
			if (action !== 'commit' && action !== 'rollback') {
				reply({ success: false, error: 'end must be "commit" or "rollback"' });
				return;
			}
			const limit = (message.limit === undefined ? 50 : message.limit) as number;
			await writeWithCliUnlock(
				message,
				filePath,
				reply,
				async (handle, editToken): Promise<SqliteTransactionScript> => {
					const begun = await beginSqliteTransaction({ handle, editToken });
					const { transactionId } = begun;
					const steps: SqliteTransactionScript['steps'] = [];
					let failed: SqliteTransactionScript['failed'] = null;
					for (const [index, sql] of (statements as string[]).entries()) {
						try {
							steps.push(await runSqliteQuery({ handle, editToken, sql, limit, transactionId }));
						} catch (error) {
							failed = { index, ...failureOf(error) };
							break;
						}
					}
					const ended = (): SqliteTransactionEnd | null =>
						readSqliteTransaction({ handle, editToken }).lastEnd;
					if (!readSqliteTransaction({ handle, editToken }).transaction) {
						const end = ended();
						if (!end) throw new Error('The transaction ended without a record of how.');
						return { begun, steps, failed, end };
					}
					const end = failed ? 'rollback' : action;
					try {
						return {
							begun,
							steps,
							failed,
							end: await endSqliteTransaction({ handle, editToken, transactionId, action: end }),
						};
					} catch (error) {
						const rolledBack = await endSqliteTransaction({
							handle,
							editToken,
							transactionId,
							action: 'rollback',
						});
						return { begun, steps, failed: { index: null, ...failureOf(error) }, end: rolledBack };
					}
				}
			);
		},
		true
	),

	sqlite_export_query: withSqliteReply('sqlite_export_result', async (message, reply) => {
		const filePath = str(message.path);
		const sql = str(message.sql);
		const destPath = str(message.destPath);
		if (!filePath || !sql.trim() || !destPath) {
			reply({
				success: false,
				error: 'Missing required "path", "sql", or "destPath" for sqlite_export_query',
			});
			return;
		}
		if (message.format !== undefined && !isTabularExportFormat(message.format)) {
			reply({ success: false, error: 'format must be "csv" or "jsonl"' });
			return;
		}
		const database = await openSqliteDatabase(filePath);
		const exported = await exportSqliteQuery({
			handle: database.handle,
			sql,
			destPath,
			...(message.format !== undefined ? { format: message.format } : {}),
			params: (message.params ?? undefined) as SqliteParameterValues | undefined,
		});
		reply({ success: true, database, exported });
	}),

	sqlite_query_history: withSqliteReply('sqlite_history_result', async (message, reply) => {
		const filePath = str(message.path);
		if (!filePath) {
			reply({ success: false, error: 'Missing required "path" for sqlite_query_history' });
			return;
		}
		if (message.forget !== undefined && typeof message.forget !== 'string') {
			reply({ success: false, error: 'forget must be a history entry id' });
			return;
		}
		if (message.forget !== undefined && message.clear === true) {
			reply({ success: false, error: 'Give "forget" or "clear", not both' });
			return;
		}
		const database = await openSqliteDatabase(filePath);
		const before = await readSqliteQueryHistory(database.handle);
		let history = before;
		if (typeof message.forget === 'string') {
			const prefix = message.forget;
			const matches = before.entries.filter((entry) => entry.id.startsWith(prefix));
			if (!prefix || matches.length !== 1) {
				reply({
					success: false,
					error:
						matches.length > 1
							? `${prefix} starts more than one history entry; give more of the id`
							: `No history entry ${prefix} for ${filePath}`,
				});
				return;
			}
			history = await forgetSqliteQueryHistory(database.handle, matches[0].id);
		} else if (message.clear === true) {
			history = await forgetSqliteQueryHistory(database.handle, null);
		}
		reply({
			success: true,
			database,
			history,
			removed: before.entries.length - history.entries.length,
		});
	}),

	sqlite_statement_log: withSqliteReply('sqlite_log_result', async (message, reply) => {
		const filePath = str(message.path);
		if (!filePath) {
			reply({ success: false, error: 'Missing required "path" for sqlite_statement_log' });
			return;
		}
		if (message.clear !== undefined && typeof message.clear !== 'boolean') {
			reply({ success: false, error: 'clear must be true or false' });
			return;
		}
		const database = await openSqliteDatabase(filePath);
		const before = await readSqliteStatementLog(database.handle);
		const log = message.clear === true ? await clearSqliteStatementLog(database.handle) : before;
		reply({
			success: true,
			database,
			log,
			removed: before.entries.length - log.entries.length,
		});
	}),

	sqlite_update_cell: withSqliteReply(
		'sqlite_update_result',
		async (message, reply) => {
			const filePath = str(message.path);
			const name = str(message.name);
			const column = str(message.column);
			if (!filePath || !name || !column || !message.row || !message.value) {
				reply({
					success: false,
					error:
						'Missing required "path", "name", "column", "row", or "value" for sqlite_update_cell',
				});
				return;
			}
			await writeWithCliUnlock(message, filePath, reply, (handle, editToken) =>
				updateSqliteCell({
					handle,
					editToken,
					name,
					column,
					row: message.row as SqliteRowKey,
					version: message.version as string | undefined,
					value: message.value as SqliteParameterValue,
				})
			);
		},
		true
	),

	sqlite_insert_row: withSqliteReply(
		'sqlite_insert_result',
		async (message, reply) => {
			const filePath = str(message.path);
			const name = str(message.name);
			const values = message.values ?? {};
			if (!filePath || !name || typeof values !== 'object' || Array.isArray(values)) {
				reply({
					success: false,
					error:
						'Missing required "path" or "name", or "values" is not an object, for sqlite_insert_row',
				});
				return;
			}
			await writeWithCliUnlock(message, filePath, reply, (handle, editToken) =>
				insertSqliteRow({
					handle,
					editToken,
					name,
					values: values as Record<string, SqliteParameterValue>,
				})
			);
		},
		true
	),

	sqlite_delete_row: withSqliteReply(
		'sqlite_delete_result',
		async (message, reply) => {
			const filePath = str(message.path);
			const name = str(message.name);
			if (!filePath || !name || !message.row) {
				reply({
					success: false,
					error: 'Missing required "path", "name", or "row" for sqlite_delete_row',
				});
				return;
			}
			await writeWithCliUnlock(message, filePath, reply, (handle, editToken) =>
				deleteSqliteRow({
					handle,
					editToken,
					name,
					row: message.row as SqliteRowKey,
					version: message.version as string | undefined,
				})
			);
		},
		true
	),

	sqlite_undo_edit: withSqliteReply(
		'sqlite_undo_result',
		async (message, reply) => {
			const filePath = str(message.path);
			const step = message.step;
			if (!filePath || !step || typeof step !== 'object' || Array.isArray(step)) {
				reply({
					success: false,
					error: 'Missing required "path" or "step" (an object) for sqlite_undo_edit',
				});
				return;
			}
			await writeWithCliUnlock(message, filePath, reply, (handle, editToken) =>
				undoSqliteEdit({ handle, editToken, step: step as SqliteUndoStep })
			);
		},
		true
	),
};
