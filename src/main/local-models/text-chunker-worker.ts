/**
 * Worker entry: tokenizer-measured chunking off the Electron main thread.
 *
 * A local embedding model's `tokenizer.json` takes hundreds of milliseconds to
 * parse, and counting a long text through its BPE takes hundreds more. Both ran
 * on the main thread and froze the app while the semantic index worked. Here
 * the tokenizer loads once per directory (cached by `loadTokenizer`) and every
 * chunk call reuses it. Calls are served one at a time, in order.
 *
 * No Electron imports or stores are reachable from here.
 */
import { serveWorkerRpc } from '../utils/worker-rpc';
import { chunkText } from './text-chunker';
import { loadTokenizer } from './tokenizer';

const api = {
	/** Load (once) the tokenizer in a model's directory, so a broken one fails early. */
	async load(tokenizerDir: string): Promise<void> {
		await loadTokenizer(tokenizerDir);
	},
	/** `chunkText` measured with the tokenizer in `tokenizerDir`. */
	async chunk(tokenizerDir: string, text: string, maxTokens: number): Promise<string[]> {
		const tokenizer = await loadTokenizer(tokenizerDir);
		return chunkText(text, { countTokens: (piece) => tokenizer.countTokens(piece), maxTokens });
	},
};

serveWorkerRpc({
	target: api,
	allowedMethods: ['load', 'chunk'],
	serialize: true,
	missingParentMessage: 'text-chunker-worker must be started as a worker thread',
});
