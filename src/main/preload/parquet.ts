/**
 * Preload API for parquet previews
 *
 * Exposes window.maestro.parquet: open a file, query windows of rows, export
 * the matched set, close the handle.
 */

import { bindInvoke, subscribeIpc } from './ipc-helpers';
import type {
	ParquetFetchProgress,
	ParquetFileInfo,
	ParquetQueryRequest,
	ParquetQueryResult,
	ParquetSortSpec,
} from '../../shared/parquet/types';

export interface ParquetExportOptions {
	handle: string;
	filter: string;
	columns?: string[];
	sort?: ParquetSortSpec | null;
	destPath: string;
	format: 'csv' | 'jsonl';
	maxRows?: number;
}

const invoke = bindInvoke('parquet');

export function createParquetApi() {
	return {
		/**
		 * Open a parquet file and read its schema. Returns a handle used by
		 * every subsequent call. Reads only the footer, so the cost is
		 * independent of file size.
		 */
		open: invoke<[filePath: string, sshRemoteId?: string], ParquetFileInfo>('open'),

		/**
		 * Fetch one window of rows. A result with `complete: false` means the
		 * scan hit its time budget mid-file: ask again to continue it.
		 */
		query: invoke<[request: ParquetQueryRequest], ParquetQueryResult>('query'),

		/** Write the current match set to a local file as CSV or JSON Lines. */
		export: invoke<
			[options: ParquetExportOptions],
			{ path: string; rows: number; truncated: boolean }
		>('export'),

		/** Release the file handle and its cached scan. */
		close: invoke<[handle: string], void>('close'),

		/**
		 * Subscribe to remote-copy progress, emitted only while `open()` is
		 * pulling an SSH-backed file across. Returns an unsubscribe function.
		 *
		 * Fires with `done: true` exactly once per open, including for a file
		 * already in the cache, so a listener always sees a terminal event and
		 * never leaves a progress bar stuck on screen.
		 */
		onFetchProgress: (callback: (progress: ParquetFetchProgress) => void): (() => void) =>
			subscribeIpc('parquet:fetchProgress', callback),
	};
}
