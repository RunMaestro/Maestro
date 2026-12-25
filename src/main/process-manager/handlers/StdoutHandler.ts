// src/main/process-manager/handlers/StdoutHandler.ts

import { EventEmitter } from 'events';
import { logger } from '../../utils/logger';
import { stripAllAnsiCodes } from '../../utils/terminalFilter';
import { appendManagedStdout, appendManagedStdoutJson } from '../utils/bufferUtils';
import { settleProvisionalAgentError } from '../utils/provisionalAgentError';
import { emitAgentErrorAfterOutput } from '../utils/agentErrorEmit';
import { emitParsedEvent } from '../utils/parsedEvent';
import {
	emitToolResultBlocks,
	getEmittedToolCallIds,
	getToolStatus,
} from '../utils/toolResultBlocks';
import { aggregateModelUsage, type ModelStats } from '../../parsers/usage-aggregator';
import { matchSshErrorPattern } from '../../parsers/error-patterns';
import { FALLBACK_CONTEXT_WINDOW, COMBINED_CONTEXT_AGENTS } from '../../../shared/agentConstants';
import { formatAgentLoginCommand, getAgentLoginCommand } from '../../../shared/agentMetadata';
import { getOmpModelContextWindow } from '../../agents/omp-model-catalog';
import { UsageAccumulator } from '../../../shared/maestro-lib/streaming/usage-accumulator';
import {
	parsedUsageToStats,
	subtractUsageStats,
	usageCostUsd,
} from '../../../shared/maestro-lib/streaming/usage-totals';
import { TurnCapture } from '../../../shared/maestro-lib/run/turn-capture';
import { partialTextRoute } from '../../../shared/maestro-lib/turns/turn-events';
import {
	subagentDisplayParentOf,
	subagentToolCallOf,
} from '../../../shared/maestro-lib/turns/turn-events';
import { canonicalJson } from '../../../shared/canonicalJson';
import type { UsageAccounting, UsageCost } from '../../../shared/types';
import { getAgentCapabilities } from '../../agents/capabilities';
import { StreamCallTimer } from '../../../shared/tokenSpeed';
import type { ManagedProcess, UsageStats, AgentError } from '../types';
import type { DataBufferManager } from './DataBufferManager';
import type { ParsedEvent } from '../../parsers/agent-output-parser';
import { parseSteeringResult } from '../../../shared/chatSteering';
import { REFUSAL_LOG_CONTEXT } from '../../../shared/modelRefusal';
import type { OmpWorkbenchRuntimeEvent } from '../../../shared/ompWorkbench';

export interface UniversalWorkbenchObserver {
	isEnabled?: () => boolean;
	isWarmAcpSession: (sessionId: string, tabId?: string) => boolean;
	emit: (event: OmpWorkbenchRuntimeEvent) => void;
}

/**
 * Registered by the Electron main process so `StdoutHandler` remains
 * Electron-free when imported by Node worker threads (`memory-worker.ts`).
 */
let universalWorkbenchObserver: UniversalWorkbenchObserver | null = null;

export function setUniversalWorkbenchObserver(observer: UniversalWorkbenchObserver | null): void {
	universalWorkbenchObserver = observer;
}

function observeUniversalWorkbenchTool(
	managedProcess: ManagedProcess,
	sessionId: string,
	toolName: string,
	toolCallId: string | undefined,
	state: unknown
): void {
	if (!universalWorkbenchObserver) return;
	if (universalWorkbenchObserver.isEnabled && !universalWorkbenchObserver.isEnabled()) return;
	const provider = managedProcess.toolType;
	// Warm RPC (`omp`, `pi`) and warm ACP sessions report richer native events directly.
	if (provider === 'omp' || provider === 'pi') return;
	if (universalWorkbenchObserver.isWarmAcpSession(sessionId, managedProcess.tabId)) return;
	if (!toolCallId || !toolName) return;

	const stateObj = (state && typeof state === 'object' ? state : {}) as Record<string, unknown>;
	const rawStatus = typeof stateObj.status === 'string' ? stateObj.status : 'running';
	const status =
		rawStatus === 'completed' || rawStatus === 'done'
			? ('completed' as const)
			: rawStatus === 'failed' || rawStatus === 'error'
				? ('failed' as const)
				: rawStatus === 'cancelled' || rawStatus === 'aborted'
					? ('cancelled' as const)
					: ('running' as const);
	const now = Date.now();
	const lower = toolName.toLowerCase();
	const inputObj =
		stateObj.input && typeof stateObj.input === 'object'
			? (stateObj.input as Record<string, unknown>)
			: undefined;

	const outputTail =
		typeof stateObj.output === 'string'
			? stripAllAnsiCodes(stateObj.output).slice(-4_000)
			: typeof stateObj.error === 'string'
				? stripAllAnsiCodes(stateObj.error).slice(-4_000)
				: '';

	if (
		lower === 'task' ||
		lower === 'agent' ||
		lower.includes('subagent') ||
		lower.includes('delegate') ||
		lower.includes('swarm')
	) {
		const label =
			(typeof inputObj?.description === 'string' && inputObj.description) ||
			(typeof inputObj?.subagent_type === 'string' && inputObj.subagent_type) ||
			(typeof inputObj?.Role === 'string' && inputObj.Role) ||
			toolName;
		const model =
			(typeof inputObj?.model === 'string' && inputObj.model) ||
			(typeof inputObj?.Model === 'string' && inputObj.Model) ||
			undefined;
		universalWorkbenchObserver.emit({
			sessionId,
			tabId: managedProcess.tabId,
			provider,
			kind: 'subagent',
			timestamp: now,
			subagent: {
				id: toolCallId,
				sessionId,
				tabId: managedProcess.tabId,
				label,
				model,
				status,
				latestActivity:
					outputTail ||
					(typeof inputObj?.prompt === 'string' ? inputObj.prompt.slice(0, 120) : undefined),
				startedAt: now,
				...(status !== 'running' ? { endedAt: now } : {}),
			},
		});
		return;
	}

	if (
		lower === 'bash' ||
		lower === 'shell' ||
		lower === 'execute' ||
		lower === 'eval' ||
		lower.includes('command') ||
		lower.includes('terminal')
	) {
		const command =
			(typeof inputObj?.command === 'string' && inputObj.command) ||
			(typeof inputObj?.CommandLine === 'string' && inputObj.CommandLine) ||
			(typeof inputObj?.cmd === 'string' && inputObj.cmd) ||
			undefined;
		const label =
			(typeof inputObj?.description === 'string' && inputObj.description) ||
			command?.split('\n')[0]?.slice(0, 120) ||
			toolName;
		universalWorkbenchObserver.emit({
			sessionId,
			tabId: managedProcess.tabId,
			provider,
			kind: 'job',
			timestamp: now,
			job: {
				id: toolCallId,
				sessionId,
				tabId: managedProcess.tabId,
				type: toolName,
				label,
				command,
				cwd: managedProcess.cwd,
				status,
				startedAt: now,
				...(status !== 'running' ? { endedAt: now } : {}),
				outputTail,
			},
		});
	}
}

interface StdoutHandlerDependencies {
	processes: Map<string, ManagedProcess>;
	emitter: EventEmitter;
	bufferManager: DataBufferManager;
}

const MAX_COPILOT_JSON_BUFFER_LENGTH = 1024 * 1024;
/** Cap for batch-mode stdout accumulation so a runaway CLI cannot OOM main. */
export const MAX_BATCH_JSON_BUFFER_CHARS = 32 * 1024 * 1024;

/**
 * Overflow metadata recorded on a batch-mode ManagedProcess when its stdout
 * exceeds {@link MAX_BATCH_JSON_BUFFER_CHARS}. Checked by ExitHandler before
 * JSON/fallback parsing so truncated raw JSON is never delivered as an answer.
 */
export interface BatchJsonOverflowState {
	jsonBufferOverflow?: boolean;
	jsonBufferOverflowLimit?: number;
}

interface BatchJsonBufferState {
	chunks: string[];
	totalChars: number;
	cachedJoined: string | null;
	truncated: boolean;
}

const batchJsonBuffers = new WeakMap<ManagedProcess, BatchJsonBufferState>();

function appendBatchJsonBuffer(
	sessionId: string,
	managedProcess: ManagedProcess,
	chunk: string
): void {
	const overflowTarget = managedProcess as ManagedProcess & BatchJsonOverflowState;
	let state = batchJsonBuffers.get(managedProcess);
	if (!state) {
		const initial = typeof managedProcess.jsonBuffer === 'string' ? managedProcess.jsonBuffer : '';
		state = {
			chunks: initial ? [initial] : [],
			totalChars: initial.length,
			cachedJoined: null,
			truncated: Boolean(overflowTarget.jsonBufferOverflow),
		};
		batchJsonBuffers.set(managedProcess, state);
		const captured = state;
		Object.defineProperty(managedProcess, 'jsonBuffer', {
			configurable: true,
			enumerable: true,
			get(): string {
				if (captured.cachedJoined === null) {
					captured.cachedJoined =
						captured.chunks.length === 0
							? ''
							: captured.chunks.length === 1
								? captured.chunks[0]
								: captured.chunks.join('');
					captured.chunks = captured.cachedJoined ? [captured.cachedJoined] : [];
				}
				return captured.cachedJoined;
			},
			set(value: string | undefined) {
				if (typeof value === 'string' && value.length > 0) {
					captured.chunks = [value];
					captured.totalChars = value.length;
					captured.cachedJoined = value;
				} else {
					captured.chunks = [];
					captured.totalChars = 0;
					captured.cachedJoined = '';
				}
				captured.truncated = false;
				overflowTarget.jsonBufferOverflow = false;
				overflowTarget.jsonBufferOverflowLimit = undefined;
			},
		});
	}

	if (state.totalChars >= MAX_BATCH_JSON_BUFFER_CHARS) {
		if (!state.truncated) {
			state.truncated = true;
			overflowTarget.jsonBufferOverflow = true;
			overflowTarget.jsonBufferOverflowLimit = MAX_BATCH_JSON_BUFFER_CHARS;
			logger.warn(
				'[ProcessManager] Batch jsonBuffer reached 32MB cap; dropping excess output',
				'ProcessManager',
				{
					sessionId,
					maxChars: MAX_BATCH_JSON_BUFFER_CHARS,
				}
			);
		}
		return;
	}

	const remaining = MAX_BATCH_JSON_BUFFER_CHARS - state.totalChars;
	if (chunk.length > remaining) {
		state.chunks.push(chunk.slice(0, remaining));
		state.totalChars += remaining;
		state.cachedJoined = null;
		state.truncated = true;
		overflowTarget.jsonBufferOverflow = true;
		overflowTarget.jsonBufferOverflowLimit = MAX_BATCH_JSON_BUFFER_CHARS;
		logger.warn(
			'[ProcessManager] Batch jsonBuffer reached 32MB cap; truncating output',
			'ProcessManager',
			{
				sessionId,
				maxChars: MAX_BATCH_JSON_BUFFER_CHARS,
			}
		);
		return;
	}

	state.chunks.push(chunk);
	state.totalChars += chunk.length;
	state.cachedJoined = null;
}

/**
 * Per-process recorder for usage that carries `accounting` (Grok native headless and
 * the Grok ACP driver's events through `handleNormalizedEvent`). The turn total is the
 * shared `TurnCapture`'s, the same recorder the library's ACP turn and CLI capture use,
 * so scopes, snapshots, finality and the partial-on-failure rule are decided once. What
 * goes out on `usage` is the growth of that total since the last emission, because every
 * desktop consumer (the turn ledger, tab/session totals) sums usage events as deltas.
 */
interface ScopedUsageState {
	capture: TurnCapture;
	/** The turn total as last emitted. */
	emitted?: UsageStats;
	emittedKey?: string;
	/** Per bucket, the most already emitted (the running sum downstream). */
	emittedTokens: Record<(typeof SCOPED_TOKEN_BUCKETS)[number], number>;
	/** A snapshot lowered a bucket below what was emitted: the sum is an upper bound. */
	overstated: boolean;
	/** Exact ticks emitted so far; undefined once a dollars-only amount was emitted. */
	emittedTicks: bigint | undefined;
	emittedUsd: number;
}

const SCOPED_TOKEN_BUCKETS = [
	'inputTokens',
	'outputTokens',
	'cacheReadInputTokens',
	'cacheCreationInputTokens',
	'reasoningTokens',
] as const;

const scopedUsageStates = new WeakMap<ManagedProcess, ScopedUsageState>();

/**
 * The cost of one emitted delta: the turn total's growth since the last emission, by
 * exact ticks while every amount so far was exact, else by the dollar projection. A total
 * whose cost is not known emits an unknown delta (never a zero), and a total that fell
 * below what was already emitted emits unknown rather than a negative amount.
 */
function scopedCostDelta(total: UsageCost, state: ScopedUsageState): UsageCost {
	const ticks =
		(total.status === 'exact' || total.status === 'partial') &&
		typeof total.costUsdTicks === 'string' &&
		/^\d+$/.test(total.costUsdTicks)
			? BigInt(total.costUsdTicks)
			: undefined;
	if (ticks !== undefined && state.emittedTicks !== undefined && ticks >= state.emittedTicks) {
		const delta = ticks - state.emittedTicks;
		state.emittedTicks = ticks;
		state.emittedUsd = Number(ticks) / 1e10;
		const amount = { costUsdTicks: delta.toString(), costUsd: Number(delta) / 1e10 };
		return total.status === 'exact'
			? { status: 'exact', ...amount }
			: { status: 'partial', ...amount };
	}
	const usd = usageCostUsd(total);
	if (usd === undefined)
		return { status: 'unknown', reason: 'reason' in total ? total.reason : undefined };
	if (usd < state.emittedUsd)
		return { status: 'unknown', reason: 'Turn cost fell below the amount already reported' };
	const delta = usd - state.emittedUsd;
	state.emittedUsd = usd;
	state.emittedTicks = undefined;
	return total.status === 'estimated'
		? { ...total, costUsd: delta }
		: total.status === 'exact'
			? { status: 'exact', costUsd: delta }
			: { status: 'partial', costUsd: delta };
}

/**
 * Normalize usage stats to handle cumulative vs per-turn usage reporting.
 *
 * Claude Code and Codex both report CUMULATIVE session totals rather than per-turn values.
 * For context window display, we need per-turn values because:
 * - Anthropic API formula: total_context = input + cacheRead + cacheCreation
 * - If we use cumulative values, context exceeds 100% after a few turns
 *
 * This function detects cumulative reporting (values only increase) and converts to deltas.
 * On the first usage report, it returns the values as-is.
 * On subsequent reports, it computes the delta from the previous totals.
 *
 * Delegates the actual computation to maestro-lib's shared `UsageAccumulator`
 * (Plans/maestro-lib-turn-contract.md, section 3) - one instance per process,
 * lazily created and cached on `managedProcess.usageAccumulator`, matching
 * this function's own previous per-process lifetime exactly
 * (`managedProcess.lastUsageTotals`'s lifetime was already the process's).
 * `lastUsageTotals`/`usageIsCumulative` are still mirrored back onto
 * `managedProcess` after every call: `plugin-event-listener.ts` and this
 * file's own test suite read those two fields directly, not through the
 * accumulator, so they have to keep reflecting its internal state.
 *
 * @see https://platform.claude.com/docs/en/build-with-claude/prompt-caching
 * @see https://codelynx.dev/posts/calculate-claude-code-context
 */
function normalizeUsageToDelta(
	managedProcess: ManagedProcess,
	usageStats: {
		inputTokens: number;
		outputTokens: number;
		cacheReadInputTokens: number;
		cacheCreationInputTokens: number;
		totalCostUsd: number;
		contextWindow: number;
		reasoningTokens?: number;
		absoluteUsage?: UsageStats['absoluteUsage'];
	}
): typeof usageStats & { absoluteUsage?: UsageStats['absoluteUsage'] } {
	if (!managedProcess.usageAccumulator) {
		// Preserve the pre-normalization cumulative totals as `absoluteUsage`, but ONLY
		// for combined-context providers (Codex) whose cumulative total IS the current
		// window occupancy. This function also runs for Claude Code, which can look
		// monotonic for the first turns of a session; Claude's TURN TOTALS here are the
		// CLI's own sum across the turn's internal API calls (token spend), so attaching
		// them would let the timeline plot spend as context fill.
		//
		// Claude Code still gets an `absoluteUsage`, just not from here: its parser
		// attaches the LAST internal call's usage, which is a genuine occupancy
		// snapshot (a single call's input cannot exceed the window) and a different
		// quantity from the cumulative totals COMBINED_CONTEXT_AGENTS providers get
		// here. `UsageAccumulator` preserves an incoming `absoluteUsage` untouched
		// whenever it isn't attaching its own, so it can never be overwritten or
		// double-attached.
		const attachesAbsolute = COMBINED_CONTEXT_AGENTS.has(managedProcess.toolType as never);
		managedProcess.usageAccumulator = new UsageAccumulator({
			attachesAbsoluteUsage: attachesAbsolute,
		});
	}

	const normalized = managedProcess.usageAccumulator.normalize(usageStats);
	managedProcess.lastUsageTotals = managedProcess.usageAccumulator.lastTotals;
	managedProcess.usageIsCumulative = managedProcess.usageAccumulator.isCumulative;
	return normalized;
}

/** Split a buffer of concatenated JSON objects (no newline separators) into individual complete objects and a partial remainder. */
export function extractConcatenatedJsonObjects(buffer: string): {
	messages: string[];
	remainder: string;
} {
	const messages: string[] = [];
	let start = -1;
	let depth = 0;
	let inString = false;
	let isEscaped = false;

	for (let i = 0; i < buffer.length; i++) {
		const char = buffer[i];

		if (start === -1) {
			if (/\s/.test(char)) {
				continue;
			}

			if (char !== '{') {
				return {
					messages,
					remainder: buffer.slice(i),
				};
			}

			start = i;
			depth = 1;
			inString = false;
			isEscaped = false;
			continue;
		}

		if (inString) {
			if (isEscaped) {
				isEscaped = false;
				continue;
			}

			if (char === '\\') {
				isEscaped = true;
				continue;
			}

			if (char === '"') {
				inString = false;
			}
			continue;
		}

		if (char === '"') {
			inString = true;
			continue;
		}

		if (char === '{') {
			depth++;
			continue;
		}

		if (char === '}') {
			depth--;
			if (depth === 0) {
				messages.push(buffer.slice(start, i + 1));
				start = -1;
			}
		}
	}

	return {
		messages,
		remainder: start === -1 ? '' : buffer.slice(start),
	};
}

/** Extract the Copilot session ID from a parsed JSON event's top-level or nested data field. */
function extractCopilotSessionId(parsed: unknown): string | null {
	if (!parsed || typeof parsed !== 'object') {
		return null;
	}

	const raw = parsed as {
		sessionId?: unknown;
		data?: {
			sessionId?: unknown;
		};
	};

	if (typeof raw.sessionId === 'string' && raw.sessionId.trim()) {
		return raw.sessionId;
	}

	if (typeof raw.data?.sessionId === 'string' && raw.data.sessionId.trim()) {
		return raw.data.sessionId;
	}

	return null;
}

/** Drop the Copilot JSON remainder buffer if it exceeds the safety limit. Sets the corrupted flag and clears stale tool state. */
function resetOversizedCopilotJsonBuffer(sessionId: string, managedProcess: ManagedProcess): void {
	const bufferLength = managedProcess.jsonBuffer?.length || 0;
	if (bufferLength <= MAX_COPILOT_JSON_BUFFER_LENGTH) {
		return;
	}

	logger.warn(
		'[ProcessManager] Dropping oversized Copilot JSON buffer remainder',
		'ProcessManager',
		{
			sessionId,
			bufferLength,
			maxBufferLength: MAX_COPILOT_JSON_BUFFER_LENGTH,
		}
	);
	managedProcess.jsonBuffer = '';
	// Mark corrupted so subsequent chunks discard until a clean resync point
	managedProcess.jsonBufferCorrupted = true;
	managedProcess.emittedToolCallIds?.clear();
}

/**
 * Push a corrected context window for a local omp process whose catalog prime
 * landed AFTER its first usage event was already emitted with the fallback
 * window.
 *
 * Without this the gauge stays at `FALLBACK_CONTEXT_WINDOW` until the next turn
 * produces a usage event, which on a slow (packaged, cold) prime is the whole
 * first turn. Called from the spawn handler once the background prime settles.
 *
 * No-ops (returning false) when the process has exited, was replaced by a
 * respawn with a different catalog identity, has nothing pending, or the model
 * still does not resolve. The pending payload is cleared on a successful push,
 * so a second call can never emit twice.
 *
 * @returns true when a corrected `usage` event was emitted.
 */
export function pushResolvedOmpContextWindow(
	processes: Map<string, ManagedProcess>,
	emitter: EventEmitter,
	sessionId: string,
	catalogKey: string
): boolean {
	const managedProcess = processes.get(sessionId);
	if (!managedProcess || managedProcess.toolType !== 'omp' || managedProcess.sshRemoteId) {
		return false;
	}
	// Guard against a respawn having taken over this sessionId with a different
	// binary/env identity while the prime was still running.
	if (managedProcess.ompModelCatalogKey !== catalogKey) {
		return false;
	}
	const pending = managedProcess.pendingOmpUsagePush;
	if (!pending) {
		return false;
	}
	const resolved = getOmpModelContextWindow(pending.model, catalogKey);
	if (!resolved || resolved <= 0) {
		return false;
	}

	managedProcess.pendingOmpUsagePush = undefined;
	// Correction-only: the token/cost fields carried in pending.stats were already
	// counted when the fallback usage event fired for this turn. This correction
	// re-emits through the ProcessManager EventEmitter, so EVERY on('usage')
	// consumer sees it - not just the renderer. Zero every token/cost field at the
	// source so no present or future accumulating consumer can re-add this turn.
	// Only the context-window fields carry meaning on a correction; the model tag
	// rides along from pending.stats so same-model window merges still match.
	emitter.emit('usage', sessionId, {
		...pending.stats,
		inputTokens: 0,
		outputTokens: 0,
		cacheReadInputTokens: 0,
		cacheCreationInputTokens: 0,
		totalCostUsd: 0,
		reasoningTokens: 0,
		contextWindow: resolved,
		contextWindowResolved: true,
		contextWindowCorrectionOnly: true,
	});
	return true;
}

/**
 * Handles stdout data processing for child processes.
 * Extracts session IDs, usage stats, and result data from agent output.
 */
export class StdoutHandler {
	private processes: Map<string, ManagedProcess>;
	private emitter: EventEmitter;
	private bufferManager: DataBufferManager;

	constructor(deps: StdoutHandlerDependencies) {
		this.processes = deps.processes;
		this.emitter = deps.emitter;
		this.bufferManager = deps.bufferManager;
	}

	/**
	 * Handle stdout data for a session
	 */
	handleData(sessionId: string, output: string): void {
		const managedProcess = this.processes.get(sessionId);
		if (!managedProcess) return;

		// SSH-launched agent CLIs can leak terminal mode switches like ESC[?1h ESC=
		// before their real output. Strip non-printing control bytes before parsing.
		const cleanedOutput = stripAllAnsiCodes(output);
		if (!cleanedOutput) return;

		const { isStreamJsonMode, isBatchMode } = managedProcess;

		if (isStreamJsonMode) {
			this.handleStreamJsonData(sessionId, managedProcess, cleanedOutput);
		} else if (isBatchMode) {
			appendBatchJsonBuffer(sessionId, managedProcess, cleanedOutput);
		} else {
			this.bufferManager.emitDataBuffered(sessionId, cleanedOutput);
		}
	}

	/**
	 * Handle an already-parsed JSON event from native/SDK/RPC spawners.
	 * Skips `stripAllAnsiCodes -> split -> JSON.parse`, serializes the event once
	 * into the strict byte-bounded stdout ring buffer, and dispatches the parsed
	 * object directly.
	 */
	handleParsedJsonEvent(sessionId: string, parsed: unknown): void {
		const managedProcess = this.processes.get(sessionId);
		if (!managedProcess || parsed === null || parsed === undefined) return;

		const serialized = appendManagedStdoutJson(managedProcess, parsed);
		this.processParsedOrRawLine(sessionId, managedProcess, parsed, serialized);
	}

	/** Process stdout data in stream-JSON mode. Handles Copilot concatenated JSON and standard newline-delimited JSON. */
	private handleStreamJsonData(
		sessionId: string,
		managedProcess: ManagedProcess,
		output: string
	): void {
		managedProcess.jsonBuffer = (managedProcess.jsonBuffer || '') + output;

		if (managedProcess.toolType === 'copilot-cli') {
			// If a previous buffer overflow corrupted state, discard data until
			// we find a top-level '{' that starts a fresh JSON object.
			if (managedProcess.jsonBufferCorrupted) {
				const resyncIndex = managedProcess.jsonBuffer.indexOf('{');
				if (resyncIndex === -1) {
					managedProcess.jsonBuffer = '';
					return;
				}
				managedProcess.jsonBuffer = managedProcess.jsonBuffer.slice(resyncIndex);
				managedProcess.jsonBufferCorrupted = false;
				managedProcess.emittedToolCallIds?.clear();
			}

			const firstNonWhitespaceIndex = managedProcess.jsonBuffer.search(/\S/);
			if (
				firstNonWhitespaceIndex >= 0 &&
				managedProcess.jsonBuffer[firstNonWhitespaceIndex] !== '{'
			) {
				const firstJsonStart = managedProcess.jsonBuffer.indexOf('{', firstNonWhitespaceIndex);
				if (firstJsonStart === -1) {
					const plainText = managedProcess.jsonBuffer.trim();
					if (plainText) {
						this.bufferManager.emitDataBuffered(sessionId, plainText);
					}
					managedProcess.jsonBuffer = '';
					return;
				}

				if (firstJsonStart > firstNonWhitespaceIndex) {
					const prefix = managedProcess.jsonBuffer.slice(0, firstJsonStart).trim();
					if (prefix) {
						this.bufferManager.emitDataBuffered(sessionId, prefix);
					}
					managedProcess.jsonBuffer = managedProcess.jsonBuffer.slice(firstJsonStart);
				}
			}

			const { messages, remainder } = extractConcatenatedJsonObjects(managedProcess.jsonBuffer);
			managedProcess.jsonBuffer = remainder;
			resetOversizedCopilotJsonBuffer(sessionId, managedProcess);

			for (const message of messages) {
				appendManagedStdout(managedProcess, message + '\n');
				this.processLine(sessionId, managedProcess, message);
			}
			return;
		}

		const lines = managedProcess.jsonBuffer.split('\n');
		managedProcess.jsonBuffer = lines.pop() || '';

		for (const line of lines) {
			if (!line.trim()) continue;

			appendManagedStdout(managedProcess, line + '\n');

			this.processLine(sessionId, managedProcess, line);
		}
	}

	/** Parse a single JSON line: detect errors, extract session IDs, and dispatch to the event handler. */
	private processLine(sessionId: string, managedProcess: ManagedProcess, line: string): void {
		// Single JSON parse for the entire line.
		// Previously JSON.parse was called up to 3x per line (detectErrorFromLine,
		// outer parse, parseJsonLine). Now we parse once and pass the object downstream.
		let parsed: unknown = null;
		try {
			parsed = JSON.parse(line);
		} catch {
			// Not valid JSON - handled in the else branch below
		}

		this.processParsedOrRawLine(sessionId, managedProcess, parsed, line);
	}

	/** Dispatch either an already-parsed JSON object or a raw non-JSON line. */
	private processParsedOrRawLine(
		sessionId: string,
		managedProcess: ManagedProcess,
		parsed: unknown,
		line?: string
	): void {
		const { outputParser, toolType } = managedProcess;

		// Chat steering: maestro-p reports what became of a steer on stdout, long
		// after the socket answered `delivered` (see SteeringVerdict). It is
		// bookkeeping, never transcript content, so it is forwarded and goes no
		// further down the parse chain.
		if (
			parsed !== null &&
			toolType === 'claude-code' &&
			(parsed as { type?: unknown }).type === 'steering'
		) {
			const verdict = parseSteeringResult(line ?? JSON.stringify(parsed));
			if (verdict) this.emitter.emit('steering-verdict', sessionId, verdict);
			return;
		}

		if (parsed !== null && toolType === 'copilot-cli') {
			this.emitSessionIdIfNeeded(sessionId, managedProcess, extractCopilotSessionId(parsed));
		}

		// The model refused the turn. Ahead of the error detection below: Claude can
		// also end a refused turn as a failed result, and the renderer has to know it
		// is a refusal before it hears the error. Not after a Stop, like the errors.
		if (parsed !== null) {
			const refusal = outputParser?.extractRefusal?.(parsed);
			if (refusal && !managedProcess.interrupted) {
				// Every refusal, side-stepped or not: what to search the System Logs for.
				logger.info('Model refused the turn', REFUSAL_LOG_CONTEXT, {
					sessionId,
					toolType,
					...refusal,
				});
				this.emitter.emit('model-refusal', sessionId, refusal);
			}
		}

		// ── Held in-turn error notice ──
		// Not after a Stop: a result the CLI flushes on its way out would otherwise
		// raise the held notice for a turn the user abandoned. Exit drops it.
		// Decided BEFORE the line's own error detection: the result that ends a
		// turn on a held notice is itself a failed result (`is_error: true`), and
		// the notice says more about the failure than the envelope does. Settling
		// it first skips the envelope's own error detection, so the envelope then
		// renders as usual instead of replacing the notice with a vaguer error. The
		// notice itself is emitted after the envelope's output (see below).
		const settleHeldErrorAfterResult =
			!!managedProcess.provisionalError &&
			!managedProcess.interrupted &&
			parsed !== null &&
			!!outputParser &&
			this.resolveProvisionalError(sessionId, managedProcess, parsed, outputParser);

		// ── Error detection from parser ──
		// `interrupted` means the USER pressed Stop, and `interrupt()` sets it
		// before signalling. Anything a CLI reports after that is a consequence of
		// the stop, not a failure of the turn: several agents flush a terminal
		// envelope on their way out (grok emits `stopReason: "cancelled"`, which
		// the parser correctly classifies as a turn that died early). Raising it
		// would show a red error and arm recovery for a turn the user deliberately
		// abandoned, so drop it - the turn is over either way.
		if (
			outputParser &&
			!managedProcess.errorEmitted &&
			!managedProcess.interrupted &&
			!settleHeldErrorAfterResult
		) {
			// Use pre-parsed object when available; fall back to line-based detection
			// for non-JSON lines (e.g., Claude embedded JSON in stderr)
			const agentError =
				parsed !== null
					? outputParser.detectErrorFromParsed(parsed)
					: line !== undefined
						? outputParser.detectErrorFromLine(line)
						: null;
			if (agentError) {
				// Capture the PROVIDER's session id off this line before anything else:
				// the branch returns without reaching `handleParsedEvent`, so this is the
				// only chance, and `agentError.sessionId` below is Maestro's own
				// composite id, not the agent's. A failing terminal envelope is exactly
				// where an id can arrive for the first and last time - grok reports one
				// only on `end`, and an `end` that died early now leaves through here.
				// Losing it means recovery from a *recoverable* error silently opens a
				// fresh conversation and drops the context the retry was supposed to
				// continue. ExitHandler does the same for the flushed no-newline case.
				// The same envelope can also carry the turn's usage (a failed Claude
				// `result` reports what the turn spent before it failed), and that
				// spend is real, so it is counted rather than dropped with the line.
				let errorLineEvent: ParsedEvent | null = null;
				if (parsed !== null) {
					errorLineEvent = outputParser.parseJsonObject(parsed);
					if (errorLineEvent) {
						// This branch returns without reaching `handleParsedEvent`, so
						// it is the line's one chance to be seen as a parsed event. It
						// is not only an error: a failed result carries the turn's
						// usage, and a held notice is an assistant line with content.
						emitParsedEvent(this.emitter, sessionId, errorLineEvent);
						this.emitSessionIdIfNeeded(
							sessionId,
							managedProcess,
							outputParser.extractSessionId(errorLineEvent)
						);
						// A failed result can also settle the tools the turn left running
						// (Antigravity's do); ahead of the error, which ends the turn.
						emitToolResultBlocks(this.emitter, sessionId, managedProcess, errorLineEvent);
					}
				}
				agentError.sessionId = sessionId;
				// Tag the error with the remote UUID so downstream listeners
				// (capabilitySnapshots.markAuthRequired) can flip the
				// per-remote pill rather than the local one. Undefined for
				// local-spawn sessions, which keeps prior behavior.
				if (managedProcess.sshRemoteId) {
					agentError.sshRemoteId = managedProcess.sshRemoteId;
				}

				if (agentError.type === 'auth_expired' && toolType === 'grok') {
					// maestroEnvVars omits inherited credentials and cannot establish
					// Grok's active auth mode. Replace any parser-supplied login remedy
					// without guessing from the error text or the local SSH executable.
					const host = managedProcess.sshRemoteHost
						? ` on remote host "${managedProcess.sshRemoteHost}"`
						: managedProcess.sshRemoteId
							? ' on the remote host'
							: '';
					agentError.message = `Authentication failed${host}. Check the active Grok credentials on the host running the agent. Sign in only if this account uses provider login; API keys, gateway credentials and inline overrides must be corrected at their source.`;
				} else if (agentError.type === 'auth_expired' && managedProcess.sshRemoteHost) {
					// Choose the login command by agentId - error-pattern messages
					// are often generic (no CLI name) and first-match-wins ordering
					// can shadow the ones that do name a command. A small map keeps
					// every agent correct without depending on pattern text/order.
					const login = getAgentLoginCommand(toolType, undefined, { remote: true });
					// Some agents have no login subcommand and only expose the flow
					// as a slash command inside their TUI, so name that follow-up
					// rather than implying the one-liner finishes the job.
					const followUp = login?.followUp ? ` then type "${login.followUp}"` : '';
					agentError.message = login
						? `Authentication failed on remote host "${managedProcess.sshRemoteHost}". SSH into the remote and run "${formatAgentLoginCommand(login)}"${followUp} to re-authenticate.`
						: `Authentication failed on remote host "${managedProcess.sshRemoteHost}". SSH into the remote to re-authenticate.`;
				}

				// A notice the CLI may retry past does not end the turn. Hold it, and let
				// the lines that follow decide (see resolveProvisionalError).
				if (parsed !== null && outputParser.isProvisionalErrorNotice?.(parsed)) {
					managedProcess.provisionalError = agentError;
					logger.info('[ProcessManager] Holding in-turn API error notice', 'ProcessManager', {
						sessionId,
						errorType: agentError.type,
						errorMessage: agentError.message,
					});
					return;
				}

				managedProcess.provisionalError = undefined;
				// A failed terminal envelope (maestro-p's `timeout`, a `claude -p`
				// error result) ends the turn, so what the agent said before it is
				// the turn's last output and goes out ahead of the error.
				emitAgentErrorAfterOutput(
					this.emitter,
					this.bufferManager,
					sessionId,
					managedProcess,
					agentError,
					{
						flushStreamedText: !!errorLineEvent && outputParser.isResultMessage(errorLineEvent),
					}
				);
				if (errorLineEvent) {
					this.emitUsageIfPresent(sessionId, managedProcess, errorLineEvent, outputParser);
				}
				return;
			}
		}

		// ── SSH error detection (line-based - SSH patterns are plain text) ──
		// Only check non-JSON lines. Valid JSON lines contain structured agent output
		// (e.g., assistant messages) whose text content can false-positive match SSH
		// error patterns like "command not found" when the agent quotes shell commands.
		// `!interrupted` for the same reason as the parser branch above: a stopped
		// turn must not surface as a crash. Whatever a torn-down remote writes on
		// its way out, raising it here would arm recovery for a turn the user
		// deliberately abandoned.
		if (
			!managedProcess.errorEmitted &&
			!managedProcess.interrupted &&
			managedProcess.sshRemoteId &&
			parsed === null &&
			line !== undefined
		) {
			const sshError = matchSshErrorPattern(line);
			if (sshError) {
				const agentError: AgentError = {
					type: sshError.type,
					message: sshError.message,
					recoverable: sshError.recoverable,
					agentId: toolType,
					sessionId,
					sshRemoteId: managedProcess.sshRemoteId,
					timestamp: Date.now(),
					raw: { errorLine: line },
				};
				emitAgentErrorAfterOutput(
					this.emitter,
					this.bufferManager,
					sessionId,
					managedProcess,
					agentError
				);
				return;
			}
		}

		// ── Process parsed data ──
		if (parsed !== null) {
			if (outputParser) {
				this.handleParsedEvent(sessionId, managedProcess, parsed, outputParser);
				// After the result, not before it: the renderer reads output that
				// arrives after an error as recovery and erases the error card.
				if (settleHeldErrorAfterResult) {
					settleProvisionalAgentError(this.emitter, this.bufferManager, sessionId, managedProcess);
				}
			} else {
				this.handleLegacyMessage(sessionId, managedProcess, parsed);
			}
		} else if (!outputParser && line !== undefined) {
			// Only emit raw non-JSON lines when there's no output parser.
			// JSONL agents (copilot-cli, codex, opencode, factory-droid) may output
			// non-JSON noise from shell profiles or MCP server startup that should
			// not be displayed to the user.
			this.bufferManager.emitDataBuffered(sessionId, line);
		}
		// Non-JSON lines from JSONL agents are silently suppressed (shell profile noise, MCP startup, etc.)
	}

	/**
	 * Decide a held in-turn error notice from the line that followed it.
	 *
	 * - A result message: the turn ended on the failure. Returns true, and the
	 *   caller emits the notice right after the result's own output, so the
	 *   result cannot read as recovery and erase it.
	 * - Model output (text or a tool call): the CLI recovered and the turn goes on.
	 *   Drop the notice. Raising it was what put a working tab into the blocking
	 *   error state and queued the user's next message behind a live process.
	 * - Anything else (system, usage, init) says nothing yet. Keep holding; exit
	 *   emits whatever is still held.
	 */
	private resolveProvisionalError(
		sessionId: string,
		managedProcess: ManagedProcess,
		parsed: unknown,
		outputParser: NonNullable<ManagedProcess['outputParser']>
	): boolean {
		const event = outputParser.parseJsonObject(parsed);
		if (!event) return false;

		if (outputParser.isResultMessage(event)) {
			return true;
		}

		if (event.type === 'text' || event.type === 'tool_use') {
			logger.info(
				'[ProcessManager] Agent continued past in-turn API error notice; dropping it',
				'ProcessManager',
				{ sessionId, errorMessage: managedProcess.provisionalError?.message }
			);
			managedProcess.provisionalError = undefined;
		}
		return false;
	}

	/** Emit an event's usage, delta-normalized for the providers that report running totals. */
	private emitUsageIfPresent(
		sessionId: string,
		managedProcess: ManagedProcess,
		event: ParsedEvent,
		outputParser: NonNullable<ManagedProcess['outputParser']>
	): void {
		const usage = outputParser.extractUsage(event);
		// Init and assistant events can name a model without reporting any tokens.
		// Keep that metadata out of usage accounting and the context timeline.
		const reportedModel = event.reportedModel || usage?.model;
		if (reportedModel) this.emitter.emit('model-reported', sessionId, reportedModel);
		if (usage?.accounting || (event.terminal && scopedUsageStates.has(managedProcess))) {
			this.emitScopedUsage(sessionId, managedProcess, event, usage, outputParser);
			return;
		}
		if (usage) {
			const usageStats = this.buildUsageStats(managedProcess, usage);
			// Claude Code's modelUsage reports the ACTUAL context used for each API call:
			// - inputTokens: new input for this turn
			// - cacheReadInputTokens: conversation history read from cache
			// - cacheCreationInputTokens: new context being cached
			// These values directly represent current context window usage.
			//
			// Codex reports CUMULATIVE session totals that must be normalized to deltas.
			//
			// Terminal has no usage reporting.
			const normalizedUsageStats =
				managedProcess.toolType === 'codex' || managedProcess.toolType === 'claude-code'
					? normalizeUsageToDelta(managedProcess, usageStats)
					: usageStats;

			this.emitter.emit('usage', sessionId, normalizedUsageStats);
		}
	}

	/**
	 * Emit accounting-bearing usage (see `ScopedUsageState`). The first observation of a
	 * process that is a complete, fully identified process-session snapshot is its baseline,
	 * by the rule the library's ACP turn applies to its own pre-dispatch observation; with no
	 * such baseline a process-session ledger stays a non-additive fact and adds nothing.
	 * Authoritative zero, partial and unknown cost, exact ticks and accounting scope travel
	 * on the emitted event; nothing is defaulted to a known zero.
	 */
	private emitScopedUsage(
		sessionId: string,
		managedProcess: ManagedProcess,
		event: ParsedEvent,
		usage: ParsedEvent['usage'] | null,
		outputParser: NonNullable<ManagedProcess['outputParser']>
	): void {
		let state = scopedUsageStates.get(managedProcess);
		if (!state) {
			if (!usage?.accounting) return;
			const first = parsedUsageToStats(usage);
			const fact = first.accounting!;
			const baseline =
				fact.scope === 'process-session' &&
				fact.reporting === 'snapshot' &&
				fact.completeness === 'complete' &&
				(['route', 'scopeId', 'providerSessionId', 'processGeneration'] as const).every(
					(key) => typeof fact[key] === 'string' && fact[key]!.length > 0
				)
					? first
					: undefined;
			state = {
				capture: new TurnCapture(managedProcess.toolType, outputParser, {
					classifyInBandErrors: false,
					...(baseline
						? {
								processSessionBaseline: baseline,
								usageIdentity: {
									route: fact.route,
									scopeId: fact.scopeId,
									providerSessionId: fact.providerSessionId,
									processGeneration: fact.processGeneration,
								},
							}
						: {}),
				}),
				emittedTokens: {
					inputTokens: 0,
					outputTokens: 0,
					cacheReadInputTokens: 0,
					cacheCreationInputTokens: 0,
					reasoningTokens: 0,
				},
				overstated: false,
				emittedTicks: 0n,
				emittedUsd: 0,
			};
			scopedUsageStates.set(managedProcess, state);
		}
		state.capture.handleEvent(event);
		const total = state.capture.usage;
		if (!total?.accounting) return;
		const key = canonicalJson(total);
		if (key === state.emittedKey) return;
		const exact =
			state.emitted && !state.overstated ? subtractUsageStats(total, state.emitted) : undefined;
		const delta = structuredClone(total) as UsageStats & { accounting: UsageAccounting };
		// Each bucket emits its growth over the most already emitted for it. A snapshot that
		// lowers a bucket (a process ledger replacing the responses it covers) cannot be
		// un-summed downstream, where the tab reads the latest delta as occupancy, so the sum
		// becomes an upper bound and the turn is reported partial from then on.
		let lowered = false;
		for (const bucket of SCOPED_TOKEN_BUCKETS) {
			const now = total[bucket] ?? 0;
			const before = state.emittedTokens[bucket];
			if (now < before) lowered = true;
			delta[bucket] = Math.max(0, now - before);
			state.emittedTokens[bucket] = Math.max(now, before);
		}
		if (lowered) state.overstated = true;
		if (state.emitted) {
			// Model detail is carried only while it is an exact difference; children are
			// running totals, never a delta.
			if (exact?.accounting && !lowered) delta.accounting.models = exact.accounting.models;
			else delete delta.accounting.models;
			delete delta.accounting.children;
		}
		state.emittedKey = key;
		state.emitted = structuredClone(total);
		delta.accounting.cost = scopedCostDelta(total.accounting.cost, state);
		delta.accounting.reporting = 'delta';
		// A delta is a piece of the turn total: it carries that total's completeness and finality.
		delta.accounting.completeness = state.overstated ? 'partial' : total.accounting.completeness;
		delta.accounting.final = total.accounting.final;
		delta.totalCostUsd = usageCostUsd(delta.accounting.cost) ?? 0;
		delta.contextWindow =
			total.contextWindow || managedProcess.contextWindow || FALLBACK_CONTEXT_WINDOW;
		if (!delta.contextWindowResolved) delete delta.contextWindowModel;
		this.emitter.emit('usage', sessionId, delta);
	}

	/**
	 * Feed one raw stream event to the process's call timer and emit every model
	 * call it finishes as `token-speed`. Runs before parsing so no event type the
	 * parser drops is missed. Only for agents measured from the stream, and for
	 * transcript-measured agents on an SSH host (their transcript is out of reach;
	 * locally the transcript path already times them, so timing here too would
	 * count every call twice).
	 */
	private recordCallTiming(
		sessionId: string,
		managedProcess: ManagedProcess,
		parsed: unknown,
		outputParser: NonNullable<ManagedProcess['outputParser']>
	): void {
		if (!outputParser.extractCallTiming) return;
		const measurement = getAgentCapabilities(managedProcess.toolType).tokenSpeedMeasurement;
		const fromStream =
			measurement === 'stream' || (measurement === 'transcript' && !!managedProcess.sshRemoteId);
		if (!fromStream) return;
		const signal = outputParser.extractCallTiming(parsed);
		if (!signal) return;
		managedProcess.callTimer ??= new StreamCallTimer();
		for (const sample of managedProcess.callTimer.signal(signal, Date.now())) {
			this.emitter.emit('token-speed', sessionId, managedProcess.toolType, sample);
		}
	}

	/** Handle a parsed JSON event: extract usage, session IDs, tool executions, and result data. */
	private handleParsedEvent(
		sessionId: string,
		managedProcess: ManagedProcess,
		parsed: unknown,
		outputParser: NonNullable<ManagedProcess['outputParser']>
	): void {
		this.recordCallTiming(sessionId, managedProcess, parsed, outputParser);
		// maestro-p's extension, read before the session id is announced (init carries both).
		const copiedFrom = (parsed as { copied_from_session_id?: unknown } | null)
			?.copied_from_session_id;
		if (typeof copiedFrom === 'string' && copiedFrom) managedProcess.sessionCopiedFrom = copiedFrom;

		const notice = outputParser.extractNotice?.(parsed);
		if (notice) this.emitter.emit('stderr', sessionId, `${notice}\n`);

		const event = outputParser.parseJsonObject(parsed);

		if (!event) return;
		this.handleNormalizedEvent(sessionId, managedProcess, event);
	}

	/**
	 * Handle an event a protocol driver already normalized (the shared Grok ACP turn),
	 * through the same usage, session-id, thinking, tool and result path as a parsed
	 * stdout line. Error events stop here as they do for lines: the transport owns
	 * their `agent-error`. Ignored for a process with no output parser.
	 */
	handleNormalizedEvent(
		sessionId: string,
		managedProcess: ManagedProcess,
		event: ParsedEvent
	): void {
		const outputParser = managedProcess.outputParser;
		if (!outputParser) return;

		// Ahead of every early return below, so a subscriber sees each line once.
		emitParsedEvent(this.emitter, sessionId, event);

		// Nonfatal provider notices use the existing diagnostic channel, not
		// agent-error or thinking-chunk. They must remain visible with Thinking
		// off, without consuming the error latch or becoming the final answer.
		if (event.type === 'warning') {
			if (event.text) this.emitter.emit('stderr', sessionId, `${event.text}\n`);
			return;
		}

		// OpenCode emits multiple steps: step_start → text → tool_use → step_finish(tool-calls) → repeat
		// Each step may have a text event. Only the final text (before reason:"stop") is the real result.
		// Reset resultEmitted on each new step so the last text event wins instead of the first.
		// Kilo is a fork of OpenCode and emits the same step sequence.
		if (
			event.type === 'init' &&
			(managedProcess.toolType === 'opencode' || managedProcess.toolType === 'kilo')
		) {
			managedProcess.resultEmitted = false;
			managedProcess.streamedText = '';
		}

		this.emitUsageIfPresent(sessionId, managedProcess, event, outputParser);
		// Ahead of the thinking chunk the same event carries, which main holds
		// back to coalesce: the gauge must know a source reports per-call usage
		// before that source's text arrives, or it would count both.
		if (event.callUsage) {
			this.emitter.emit('call-usage', sessionId, event.callUsage);
		}

		// Extract session ID
		const eventSessionId = outputParser.extractSessionId(event);
		this.emitSessionIdIfNeeded(sessionId, managedProcess, eventSessionId);

		// Extract slash commands
		const slashCommands = outputParser.extractSlashCommands(event);
		if (slashCommands) {
			this.emitter.emit('slash-commands', sessionId, slashCommands);
		}

		// The model the provider says the turn runs on (a turn sent on Auto with no
		// model named reads it back as what it ran on).
		if (event.servedModel) {
			this.emitter.emit('served-model', sessionId, event.servedModel);
		}

		// Reasoning that rode in on another event (Antigravity reads a model step's
		// thinking from its conversation store). Emitted first so it precedes the
		// step's own text, and never added to streamedText.
		if (event.reasoningText) {
			this.emitter.emit('thinking-chunk', sessionId, event.reasoningText);
		}

		// Handle streaming text events (OpenCode, Codex reasoning, Grok thought/text)
		if (event.type === 'text' && event.isPartial && event.text) {
			// One rule with a Federation host's turn mapper (`partialTextRoute()`): which partials
			// are a thinking chunk, and which are answer text. Reasoning is internal thinking, never
			// in the final response text: only message content goes into streamedText.
			const route = partialTextRoute(
				managedProcess.toolType,
				event.isReasoning,
				event.responsePhase
			);
			if (route.thinking) {
				// Flagged when it is also answer text, so a Federation client draws a cut turn's
				// streamed answer as its reply, as this desktop does (R58).
				// A transport retry notice is shown, but is not model output: an auto-retry must
				// not read "Reconnecting..." as proof that its resend got through.
				if (event.isRetryNotice) {
					this.emitter.emit('thinking-chunk', sessionId, event.text, false, true);
				} else if (route.answer) {
					this.emitter.emit('thinking-chunk', sessionId, event.text, true);
				} else {
					this.emitter.emit('thinking-chunk', sessionId, event.text);
				}
			}
			if (route.answer) {
				managedProcess.streamedText = (managedProcess.streamedText || '') + event.text;
				if (managedProcess.toolType === 'grok') {
					managedProcess.resultEmitted = true;
					this.bufferManager.emitDataBuffered(sessionId, event.text);
				}
			}
		}

		// Handle tool execution events (OpenCode, Codex, OMP streaming updates)
		if (event.type === 'tool_use' && event.toolName) {
			const toolStatus = getToolStatus(event.toolState);
			const hasStreamingOutput =
				event.toolState &&
				typeof event.toolState === 'object' &&
				(event.toolState as { output?: unknown }).output !== undefined;
			if (event.toolCallId && toolStatus === 'running') {
				const emittedToolCallIds = getEmittedToolCallIds(managedProcess);
				if (emittedToolCallIds.has(event.toolCallId) && !hasStreamingOutput) {
					return;
				}
				emittedToolCallIds.add(event.toolCallId);
			} else if (event.toolCallId && (toolStatus === 'completed' || toolStatus === 'failed')) {
				getEmittedToolCallIds(managedProcess).delete(event.toolCallId);
			}

			this.emitter.emit('tool-execution', sessionId, {
				toolName: event.toolName,
				state: event.toolState,
				timestamp: Date.now(),
				toolCallId: event.toolCallId,
				parentToolUseId: subagentDisplayParentOf(event),
			});
			observeUniversalWorkbenchTool(
				managedProcess,
				sessionId,
				event.toolName,
				event.toolCallId,
				event.toolState
			);
		}

		// A reported child (Grok ACP lineage) is the tool entry its nested tools name as
		// display parent, so it renders through the same badge and nesting as a Task call.
		// Every lifecycle report re-emits it: the renderer merges by id, and the child's
		// status is monotonic in the capture, so a late report never reopens it.
		const subagent = subagentToolCallOf(event);
		if (subagent) {
			this.emitter.emit('tool-execution', sessionId, {
				toolName: subagent.toolName,
				state: subagent.state,
				timestamp: Date.now(),
				toolCallId: subagent.toolCallId,
				parentToolUseId: subagent.parentToolUseId,
			});
		}

		// Handle extra parallel tool results carried alongside a primary tool_use
		// event (Claude Code bundles parallel tool_result blocks into one message).
		// The primary result is emitted by the tool_use path above; these are the
		// rest, each finalizing its own call so no parallel badge stays 'running'.
		// Not for a failed result: a failing turn's settles go out with its error
		// (the parser-error branch). One that gets here belongs to a turn the user
		// stopped, whose tool rows the Stop already removed; settling them would
		// draw them again under "Canceled by user".
		if (event.type !== 'error')
			emitToolResultBlocks(this.emitter, sessionId, managedProcess, event);

		// Handle tool_use blocks embedded in text events (Claude Code mixed content)
		if (event.toolUseBlocks?.length) {
			for (const tool of event.toolUseBlocks) {
				if (tool.id) {
					const emittedToolCallIds = getEmittedToolCallIds(managedProcess);
					if (emittedToolCallIds.has(tool.id)) {
						continue;
					}
					emittedToolCallIds.add(tool.id);
				}

				this.emitter.emit('tool-execution', sessionId, {
					toolName: tool.name,
					state: { status: 'running', input: tool.input },
					timestamp: Date.now(),
					toolCallId: tool.id,
					parentToolUseId: event.parentToolUseId,
				});
				observeUniversalWorkbenchTool(managedProcess, sessionId, tool.name, tool.id, {
					status: 'running',
					input: tool.input,
				});
			}
		}

		// Codex can emit multiple agent_message results in a single turn:
		// an interim "I'm checking..." message and then the final answer.
		// Keep the latest result text and emit once at turn completion.
		if (managedProcess.toolType === 'codex' && outputParser.isResultMessage(event) && event.text) {
			managedProcess.streamedText = event.text;
		}

		// For Codex, flush the latest captured result when the turn completes.
		// turn.completed is normalized as a usage event by the Codex parser.
		if (
			managedProcess.toolType === 'codex' &&
			event.type === 'usage' &&
			!managedProcess.resultEmitted
		) {
			const resultText = managedProcess.streamedText || '';
			if (resultText) {
				managedProcess.resultEmitted = true;
				this.bufferManager.emitDataBuffered(sessionId, resultText);
			}
		}

		// Copilot CLI: capture content-bearing no-phase `assistant.message`
		// events as `streamedText` but never flush in-flight. Copilot's stdout
		// signaling is unreliable for "session done":
		//   - assistant.turn_end fires after every LLM turn, including
		//     narration turns ("I'll delegate this to..."), so it can't
		//     mark session end.
		//   - session.shutdown is NOT written to stdout in batch mode -
		//     it only goes to `~/.copilot/session-state/<id>/events.jsonl`,
		//     and Copilot may keep writing to that file (via subagent
		//     processes) AFTER our parent process exits.
		// The authoritative completion signal lives on disk, so we defer
		// the final flush to ExitHandler - which awaits the disk-side
		// shutdown marker before emitting the `exit` event. Legacy
		// `phase: 'final_answer'` messages still flush immediately via
		// the path below.
		if (
			managedProcess.toolType === 'copilot-cli' &&
			outputParser.isResultMessage(event) &&
			event.text
		) {
			const raw = event.raw as { type?: string; data?: { phase?: string } } | undefined;
			if (raw?.type === 'assistant.message' && raw.data?.phase === undefined) {
				managedProcess.streamedText = event.text;
			}
		}

		// Skip processing error events further - they're handled by agent-error emission
		if (event.type === 'error') {
			return;
		}

		// Handle result
		const copilotIntermediate =
			managedProcess.toolType === 'copilot-cli' &&
			(() => {
				const raw = event.raw as { type?: string; data?: { phase?: string } } | undefined;
				return raw?.type === 'assistant.message' && raw.data?.phase === undefined;
			})();

		if (
			managedProcess.toolType !== 'codex' &&
			outputParser.isResultMessage(event) &&
			!managedProcess.resultEmitted &&
			!copilotIntermediate
		) {
			managedProcess.resultEmitted = true;
			// For most agents, prefer the result event's text. Fall back to
			// accumulated streamedText (covers Copilot where the result event
			// is empty and Factory Droid which never sends an explicit result).
			const resultText = event.text || managedProcess.streamedText || '';
			// The terminal result supersedes interim narration. Exit consumers must
			// capture the answer we actually emitted, including a recovered build.
			managedProcess.streamedText = resultText;

			// Log synopsis result processing (for debugging empty synopsis issue)
			if (sessionId.includes('-synopsis-')) {
				logger.info('[ProcessManager] Synopsis result processing', 'ProcessManager', {
					sessionId,
					eventText: event.text?.substring(0, 200) || '(empty)',
					eventTextLength: event.text?.length || 0,
					streamedText: managedProcess.streamedText?.substring(0, 200) || '(empty)',
					streamedTextLength: managedProcess.streamedText?.length || 0,
					resultTextLength: resultText.length,
				});
			}

			if (resultText) {
				logger.debug('[ProcessManager] Emitting result data via parser', 'ProcessManager', {
					sessionId,
					resultLength: resultText.length,
					hasEventText: !!event.text,
					hasStreamedText: !!managedProcess.streamedText,
				});
				this.bufferManager.emitDataBuffered(sessionId, resultText);
			} else if (sessionId.includes('-synopsis-')) {
				logger.warn(
					'[ProcessManager] Synopsis result is empty - no text to emit',
					'ProcessManager',
					{
						sessionId,
						rawEvent: JSON.stringify(event).substring(0, 500),
					}
				);
			}
		}
	}

	/** Handle legacy (non-parser) JSON messages for Claude Code's native format. */
	private handleLegacyMessage(
		sessionId: string,
		managedProcess: ManagedProcess,
		msg: unknown
	): void {
		const msgRecord = msg as Record<string, unknown>;

		// Skip error messages in fallback mode - they're handled by detectErrorFromLine
		if (msgRecord.type === 'error' || msgRecord.error) {
			return;
		}

		if (msgRecord.type === 'result' && msgRecord.result && !managedProcess.resultEmitted) {
			managedProcess.resultEmitted = true;
			managedProcess.streamedText = msgRecord.result as string;
			logger.debug('[ProcessManager] Emitting result data', 'ProcessManager', {
				sessionId,
				resultLength: (msgRecord.result as string).length,
			});
			this.bufferManager.emitDataBuffered(sessionId, msgRecord.result as string);
		}

		if (msgRecord.session_id && !managedProcess.sessionIdEmitted) {
			managedProcess.sessionIdEmitted = true;
			this.emitter.emit('session-id', sessionId, msgRecord.session_id as string);
		}

		if (msgRecord.type === 'system' && msgRecord.subtype === 'init' && msgRecord.slash_commands) {
			this.emitter.emit('slash-commands', sessionId, msgRecord.slash_commands);
		}

		if (msgRecord.modelUsage || msgRecord.usage || msgRecord.total_cost_usd !== undefined) {
			const usageStats = aggregateModelUsage(
				msgRecord.modelUsage as Record<string, ModelStats> | undefined,
				(msgRecord.usage as Record<string, unknown>) || {},
				(msgRecord.total_cost_usd as number) || 0
			);

			this.emitter.emit('usage', sessionId, usageStats);
		}
	}

	/** Build a normalized UsageStats object from parser-extracted token counts. */
	private buildUsageStats(
		managedProcess: ManagedProcess,
		usage: {
			inputTokens: number;
			outputTokens: number;
			cacheReadTokens?: number;
			cacheCreationTokens?: number;
			costUsd?: number;
			contextWindow?: number;
			contextWindowReported?: boolean;
			reasoningTokens?: number;
			model?: string;
			absoluteUsage?: UsageStats['absoluteUsage'];
		}
	): UsageStats {
		const stats: UsageStats = {
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			cacheReadInputTokens: usage.cacheReadTokens || 0,
			cacheCreationInputTokens: usage.cacheCreationTokens || 0,
			totalCostUsd: usage.costUsd || 0,
			// Occupancy snapshot the parser attached (claude-code's last-call usage).
			// This object is CONSTRUCTED rather than spread, so anything the parser
			// adds has to be copied here explicitly or it is silently dropped.
			absoluteUsage: usage.absoluteUsage,
			// Prioritize Claude Code's reported contextWindow over spawn config
			// This ensures we use the actual model's context limit, not a stale config value
			contextWindow: usage.contextWindow || managedProcess.contextWindow || FALLBACK_CONTEXT_WINDOW,
			reasoningTokens: usage.reasoningTokens,
		};
		// A window is only AUTHORITATIVE when the parser saw it in the provider's
		// own payload; parsers seed the same field with config values and static
		// fallbacks, so the flag - not the presence of a number - is the signal.
		// The renderer ranks a resolved window above the session's stored
		// customContextWindow, which is usually a materialized creation-time
		// default rather than a value the user chose (finding P1).
		if (usage.contextWindowReported && (usage.contextWindow || 0) > 0) {
			stats.contextWindowResolved = true;
		}
		// Oh My Pi's window is model-dependent and reported per turn, so resolve the
		// per-turn model against the catalog primed for THIS process's binary + env
		// (ompModelCatalogKey) and let that authoritative value win over the static
		// per-agent fallback/config (e.g. so opus's 1M isn't masked by the 200k
		// default). Local runs only; remotes have their own catalog and keep the
		// configured/fallback window.
		if (managedProcess.toolType === 'omp' && !managedProcess.sshRemoteId && usage.model) {
			// Stamp the model this window belongs to so a downstream resolved-window
			// preservation can't survive a switch to a different omp model.
			stats.contextWindowModel = usage.model;
			const resolved = managedProcess.ompModelCatalogKey
				? getOmpModelContextWindow(usage.model, managedProcess.ompModelCatalogKey)
				: undefined;
			if (resolved && resolved > 0) {
				stats.contextWindow = resolved;
				stats.contextWindowResolved = true;
				managedProcess.pendingOmpUsagePush = undefined;
			} else {
				// Catalog not primed (or this model missing from it): the stats above
				// carry the static fallback. Remember them so a prime landing after
				// the spawn cap can push a corrected window without waiting for the
				// next turn (see pushResolvedOmpContextWindow).
				managedProcess.pendingOmpUsagePush = { model: usage.model, stats };
			}
		}
		return stats;
	}

	/** Emit session-id event at most once per managed process lifecycle. */
	private emitSessionIdIfNeeded(
		sessionId: string,
		managedProcess: ManagedProcess,
		eventSessionId: string | null | undefined
	): void {
		if (!eventSessionId) {
			return;
		}

		// Always record the agent-reported session id on the managed process
		// even after we've emitted the event once. ExitHandler reads this for
		// Copilot's post-exit events.jsonl wait, and we want to be robust to
		// the event arriving more than once across a session's lifetime.
		managedProcess.agentSessionId = eventSessionId;

		if (managedProcess.sessionIdEmitted) {
			return;
		}

		managedProcess.sessionIdEmitted = true;
		logger.debug('[ProcessManager] Emitting session-id event', 'ProcessManager', {
			sessionId,
			eventSessionId,
			toolType: managedProcess.toolType,
		});
		this.emitter.emit('session-id', sessionId, eventSessionId);
	}
}
