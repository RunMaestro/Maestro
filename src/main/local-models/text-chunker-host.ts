/**
 * The main-process side of `text-chunker-worker`: chunk a text with a local
 * model's own tokenizer without tokenizing on the Electron main thread.
 *
 * The worker starts on the first call and stops after
 * {@link TEXT_CHUNKER_IDLE_MS} without one, which drops the parsed tokenizer
 * with it. A pass over the index keeps it warm; an idle app holds nothing.
 * There is no explicit stop: disposing it under a pass in flight would fail
 * that pass with an error that is not a bug, and the worker is unref'd, so it
 * never holds the app open at quit.
 */
import * as path from 'path';
import { WorkerRpcClient } from '../utils/worker-rpc';

/** How long the worker (and its parsed tokenizer) outlives its last call. */
export const TEXT_CHUNKER_IDLE_MS = 60_000;

let client: WorkerRpcClient | null = null;

function rpc(): WorkerRpcClient {
	client ??= new WorkerRpcClient({
		scriptPath: path.join(__dirname, 'text-chunker-worker.js'),
		workerData: {},
		idleTimeoutMs: TEXT_CHUNKER_IDLE_MS,
		unrefWorker: true,
		createUnavailableError: (reason, exitCode) =>
			reason instanceof Error
				? reason
				: new Error(`Text chunker worker exited with code ${exitCode ?? 'unknown'}`),
		createClosedError: () => new Error('Text chunker worker stopped'),
	});
	return client;
}

/** Load the tokenizer in `tokenizerDir` on the worker. Rejects when it cannot be read. */
export function loadTokenizerOffThread(tokenizerDir: string): Promise<void> {
	return rpc().call<void>('load', tokenizerDir);
}

/** `chunkText(text, { maxTokens })` counted by the tokenizer in `tokenizerDir`, on the worker. */
export function chunkTextOffThread(
	tokenizerDir: string,
	text: string,
	maxTokens: number
): Promise<string[]> {
	return rpc().call<string[]>('chunk', tokenizerDir, text, maxTokens);
}
