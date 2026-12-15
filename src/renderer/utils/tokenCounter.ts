/**
 * Token Counter Utilities
 *
 * Provides accurate token counting using tiktoken's cl100k_base encoding
 * (the same tokenizer used by Claude and GPT-4) in a dedicated Web Worker
 * (`workers/tokenCount.worker.ts`) so the 2 MB rank table is bundled only
 * once and never parsed on the UI thread.
 *
 * The worker is spawned lazily on first count and terminated after 60 seconds
 * of inactivity so its 20-35 MB V8/tiktoken heap is reclaimed when idle.
 * Environments without Web Workers (or after a worker load failure) fall back
 * cleanly to the lightweight synchronous `estimateTokens` heuristic.
 */

import { estimateTokenCount, formatTokensCompact } from '../../shared/formatters';
import { logger } from './logger';
import type { TokenCountRequest, TokenCountResponse } from '../workers/tokenCount.worker';

/** Terminate the idle token-count worker after 60 seconds with no pending counts. */
export const TOKEN_WORKER_IDLE_MS = 60_000;

// The worker that owns the encoder (see workers/tokenCount.worker.ts). `null`
// until first use (or after idle eviction); `false` once it is known not to
// work here (no Worker in the environment, or it failed), after which counting
// falls back to `estimateTokens` without respawning.
let worker: Worker | null | false = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let nextRequestId = 0;
const pendingCounts = new Map<
	number,
	{ resolve: (count: number) => void; reject: (error: Error) => void }
>();

function clearIdleTimer(): void {
	if (idleTimer !== null) {
		clearTimeout(idleTimer);
		idleTimer = null;
	}
}

function scheduleIdleEviction(): void {
	clearIdleTimer();
	if (!worker || pendingCounts.size > 0) return;
	idleTimer = setTimeout(() => {
		idleTimer = null;
		if (worker && pendingCounts.size === 0) {
			worker.terminate();
			worker = null;
		}
	}, TOKEN_WORKER_IDLE_MS);
}

function failWorker(error: Error): void {
	clearIdleTimer();
	if (worker) worker.terminate();
	worker = false;
	for (const pending of pendingCounts.values()) pending.reject(error);
	pendingCounts.clear();
}

function getWorker(): Worker | null {
	if (worker === false) return null;
	if (worker) return worker;
	if (typeof Worker === 'undefined') {
		worker = false;
		return null;
	}
	try {
		const created = new Worker(new URL('../workers/tokenCount.worker.ts', import.meta.url), {
			type: 'module',
		});
		created.onmessage = (event: MessageEvent<TokenCountResponse>) => {
			const pending = pendingCounts.get(event.data.id);
			if (!pending) return;
			pendingCounts.delete(event.data.id);
			if ('count' in event.data) pending.resolve(event.data.count);
			else pending.reject(new Error(event.data.error));
			if (pendingCounts.size === 0) {
				scheduleIdleEviction();
			}
		};
		created.onerror = (event) => {
			event.preventDefault();
			failWorker(new Error(event.message || 'Token count worker failed'));
		};
		worker = created;
		return created;
	} catch {
		worker = false;
		return null;
	}
}

/** Count in the worker, or null when no worker is available. */
function countTokensInWorker(text: string): Promise<number> | null {
	const target = getWorker();
	if (!target) return null;
	clearIdleTimer();
	const id = ++nextRequestId;
	return new Promise<number>((resolve, reject) => {
		pendingCounts.set(id, { resolve, reject });
		target.postMessage({ id, text } satisfies TokenCountRequest);
	});
}

/**
 * Count tokens in text using the tiktoken encoder in a Web Worker.
 *
 * Falls back cleanly to `estimateTokens(text)` when Web Workers are
 * unavailable or the worker fails, avoiding a duplicate main-thread copy of
 * the 2 MB `cl100k_base` rank table.
 *
 * @param text - The text to count tokens for
 * @returns Promise resolving to the token count
 */
export async function countTokens(text: string): Promise<number> {
	try {
		const offThread = countTokensInWorker(text);
		if (offThread) {
			try {
				return await offThread;
			} catch (error) {
				logger.warn('Token count worker failed; falling back to estimateTokens', undefined, error);
			}
		}
		return estimateTokens(text);
	} catch (error) {
		logger.error('Failed to count tokens:', undefined, error);
		return estimateTokens(text);
	}
}

/**
 * Synchronous token estimation using character-based heuristic.
 * Re-exports estimateTokenCount from shared/formatters for backwards compatibility.
 */
export const estimateTokens = (text: string): number => estimateTokenCount(text);

/**
 * Format a token count for display with appropriate suffix.
 *
 * @param count - The token count to format
 * @returns Formatted string (e.g., "1.2k", "15k", "1.5M")
 */
export function formatTokenCount(count: number): string {
	return formatTokensCompact(count).replace('K', 'k');
}
