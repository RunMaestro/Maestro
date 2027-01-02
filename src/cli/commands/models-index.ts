// `maestro-cli models index` - what the semantic index's background indexer is
// doing: its state, how many sources (History entries, Director's Notes
// synopses, transcript turns) are indexed out of how many exist, and why it
// stopped when it cannot run.
//
// It runs in the desktop over the WS bridge and answers with the same record
// the `localModels:semanticIndex:status` IPC channel does, which is what
// Settings > Models draws. It reads memory only: no file, no model.
//
// The indexer has no "start" verb, here or in the app. It runs whenever
// Semantic search is assigned a source (`maestro-cli models assign
// semantic-search <source>`) and indexes Cue runs only when the
// `semanticIndexCue` setting is on (`maestro-cli settings set semanticIndexCue
// true`).
//
// `models index storage`, `browse` and `clear` are the CLI half of Refresh
// storage, Explore index and Clear index in Settings > Models. They call the
// same service functions as the `localModels:semanticIndex:*` channels.
//
// Exit codes, for scripts: 0 unless the indexer is `unavailable`. `off` is the
// default and not a failure.

import { withMaestroClient } from '../services/maestro-client';
import { ExitCode, exitWith } from '../exit-codes';
import {
	formatSemanticIndexPage,
	formatSemanticIndexProgress,
	formatSemanticIndexStorage,
	formatSuccess,
} from '../output/formatter';
import {
	EMBEDDING_SOURCE_TYPES,
	isEmbeddingSourceType,
	type SemanticIndexPage,
	type SemanticIndexProgress,
	type SemanticIndexStorage,
} from '../../shared/local-models/embedding-index';
import { confirmOrFail, type ConfirmOption } from '../utils/confirm-write';
import { failCommand, failFromError } from '../services/session-command';

/** A memory read in the app; anything slower than this is the bridge, not the work. */
const INDEX_STATUS_TIMEOUT_MS = 10_000;

interface IndexOptions {
	json?: boolean;
}

export async function modelsIndex(options: IndexOptions): Promise<void> {
	let reply: { success: boolean; progress?: SemanticIndexProgress; error?: string };
	try {
		reply = await withMaestroClient((client) =>
			client.sendCommand(
				{ type: 'local_models_semantic_index_status' },
				'local_models_semantic_index_status_result',
				INDEX_STATUS_TIMEOUT_MS
			)
		);
	} catch (error) {
		failFromError(error, options.json);
	}

	if (!reply.success || !reply.progress) {
		failCommand(reply.error || 'Index status check failed', options.json);
	}
	const progress = reply.progress;
	const ok = progress.state !== 'unavailable';

	if (options.json) console.log(JSON.stringify({ success: ok, ...progress }));
	else console.log(formatSemanticIndexProgress(progress));
	if (!ok) exitWith(ExitCode.GeneralError);
}

/** Compacting a large index rewrites its database, so this is not a memory read. */
const INDEX_STORE_TIMEOUT_MS = 120_000;

/** One round trip to the index store. Exits with the app's own words on a failure. */
async function sendIndexCommand<K extends string, T>(
	verb: string,
	key: K,
	payload: Record<string, unknown>,
	json?: boolean
): Promise<T> {
	const type = `local_models_semantic_index_${verb}`;
	let reply: { success: boolean; error?: string } & Partial<Record<K, T>>;
	try {
		reply = await withMaestroClient((client) =>
			client.sendCommand({ type, ...payload }, `${type}_result`, INDEX_STORE_TIMEOUT_MS)
		);
	} catch (error) {
		failFromError(error, json);
	}
	const result = reply[key];
	if (!reply.success || result === undefined) {
		failCommand(reply.error || `The index ${verb} request failed`, json);
	}
	return result as T;
}

/** `models index storage` - what the index holds per model, and its size on disk. */
export async function modelsIndexStorage(options: IndexOptions): Promise<void> {
	const storage = await sendIndexCommand<'storage', SemanticIndexStorage>(
		'storage',
		'storage',
		{},
		options.json
	);
	if (options.json) console.log(JSON.stringify({ success: true, ...storage }));
	else console.log(formatSemanticIndexStorage(storage));
}

interface IndexBrowseOptions extends IndexOptions {
	model?: string;
	source?: string;
	offset?: string;
	limit?: string;
}

/** A non-negative whole number, or a usage error that names the flag. */
function wholeNumber(flag: string, value: string | undefined, json?: boolean): number | undefined {
	if (value === undefined) return undefined;
	if (!/^\d+$/.test(value)) {
		failCommand(`${flag} takes a whole number, not "${value}"`, json, ExitCode.InvalidUsage);
	}
	return Number(value);
}

/**
 * `models index browse` - one page of indexed sources. With no `--model` it
 * reads the model that holds the most, which is the one Settings opens on.
 */
export async function modelsIndexBrowse(options: IndexBrowseOptions): Promise<void> {
	const { json, source } = options;
	if (source !== undefined && !isEmbeddingSourceType(source)) {
		failCommand(
			`Unknown source "${source}". Sources: ${EMBEDDING_SOURCE_TYPES.join(', ')}`,
			json,
			ExitCode.InvalidUsage
		);
	}
	const offset = wholeNumber('--offset', options.offset, json);
	const limit = wholeNumber('--limit', options.limit, json);

	let modelId = options.model;
	if (!modelId) {
		const storage = await sendIndexCommand<'storage', SemanticIndexStorage>(
			'storage',
			'storage',
			{},
			json
		);
		modelId = storage.models[0]?.modelId;
		if (!modelId) {
			if (json) console.log(JSON.stringify({ success: true, entries: [], total: 0 }));
			else console.log('The semantic index is empty.');
			return;
		}
	}
	const page = await sendIndexCommand<'page', SemanticIndexPage>(
		'browse',
		'page',
		{ modelId, sourceType: source, offset, limit },
		json
	);
	if (json) console.log(JSON.stringify({ success: true, modelId, ...page }));
	else console.log(formatSemanticIndexPage(modelId, page));
}

/** `models index clear` - delete every vector. History and transcripts stay. */
export async function modelsIndexClear(options: ConfirmOption): Promise<void> {
	await confirmOrFail(
		'Clear the semantic index? History, notes and transcripts are kept; Maestro indexes them again while Semantic search has a source.',
		options
	);
	const storage = await sendIndexCommand<'storage', SemanticIndexStorage>(
		'clear',
		'storage',
		{},
		options.json
	);
	if (options.json) console.log(JSON.stringify({ success: true, ...storage }));
	else console.log(formatSuccess('Semantic index cleared'));
}
