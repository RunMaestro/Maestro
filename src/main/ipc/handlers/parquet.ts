/**
 * Parquet IPC Handlers
 *
 * The renderer's whole view of a parquet file goes through these four calls.
 * Nothing here streams bytes: `open` returns a schema summary, `query` returns
 * the window of rows being displayed, and the file stays behind an open
 * descriptor in this process.
 */

import { ipcMain } from 'electron';

import type {
	ParquetFileInfo,
	ParquetQueryRequest,
	ParquetQueryResult,
	ParquetSortSpec,
} from '../../../shared/parquet/types';
import { sendToInvoker } from '../../utils/safe-send';

export function registerParquetHandlers(): void {
	// Open a parquet file and read its footer. Cheap even for multi-GB files:
	// the footer is a few kilobytes and no data page is touched.
	//
	// The exception is a file on an SSH remote, which has to be copied across
	// first because there is no byte-range channel over an SSH shell. That copy
	// is the only slow part of opening anything, so it reports progress back to
	// the sender on `parquet:fetchProgress`. Progress goes to the WebContents
	// that asked rather than to every window: two windows can have different
	// files open, and a broadcast would make each of them render the other's
	// progress bar. A web-desktop client has no WebContents of its own, so for
	// it `sendToInvoker` falls back to the bridge fan-out.
	ipcMain.handle(
		'parquet:open',
		async (event, filePath: string, sshRemoteId?: string): Promise<ParquetFileInfo> => {
			const { openParquetFile } = await import('../../parquet/parquet-file');
			return openParquetFile(filePath, sshRemoteId, (progress) =>
				sendToInvoker(event, 'parquet:fetchProgress', progress)
			);
		}
	);

	// Read one window of rows. See src/main/parquet/parquet-query.ts for the
	// pruning, projection, and resumable-scan behaviour behind this.
	ipcMain.handle(
		'parquet:query',
		async (_event, request: ParquetQueryRequest): Promise<ParquetQueryResult> => {
			const { queryParquet } = await import('../../parquet/parquet-query');
			return queryParquet(request);
		}
	);

	// Write the current match set to disk.
	ipcMain.handle(
		'parquet:export',
		async (
			_event,
			options: {
				handle: string;
				filter: string;
				columns?: string[];
				sort?: ParquetSortSpec | null;
				destPath: string;
				format: 'csv' | 'jsonl';
				maxRows?: number;
			}
		) => {
			const { exportParquetMatches } = await import('../../parquet/parquet-query');
			return exportParquetMatches(options);
		}
	);

	// Release the descriptor and the cached scan. Called when the tab closes;
	// idle handles are also reaped, so a missed close leaks nothing permanent.
	ipcMain.handle('parquet:close', async (_event, handle: string): Promise<void> => {
		const { closeParquetFile } = await import('../../parquet/parquet-file');
		return closeParquetFile(handle);
	});
}
