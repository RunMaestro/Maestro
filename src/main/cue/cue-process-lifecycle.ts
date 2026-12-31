/**
 * Cue Process Lifecycle - spawns child processes, manages stdio capture,
 * enforces timeout with SIGTERM → SIGKILL escalation, and tracks active
 * processes for the Process Monitor.
 *
 * Single responsibility: process spawning and lifecycle management.
 * Does NOT know about template variables, agent definitions, or how an SSH
 * command is built - it receives a fully resolved SpawnSpec and executes it.
 * Its one piece of SSH knowledge is the pid record a stdin-script SSH run
 * writes, so Stop, the timeout and shutdown reach the remote agent.
 */

import type { ChildProcess } from 'child_process';
import type { CueRunStatus } from './cue-types';
import type { SpawnSpec } from './cue-spawn-builder';
import type { AgentError, ToolType, UsageStats } from '../../shared/types';
import { createOutputParser } from '../parsers';
import {
	isToolUseEvent,
	type AgentOutputParser,
	type ParsedEvent,
} from '../../shared/maestro-lib/parsers/agent-output-parser';
import { captureException } from '../utils/sentry';
import { stripAnsiCodes } from '../../shared/stringUtils';
import {
	describeUnapprovedToolCalls,
	unapprovedCallFromClaudeEvent,
	unapprovedCallFromStderrLine,
	type UnapprovedToolCall,
} from '../../shared/unapprovedToolCalls';
import type { TurnRefusal } from '../../shared/modelRefusal';
import { resolveTurnOutcome } from '../../shared/maestro-lib/streaming/turn-outcome';
import { cueStatusForTurn } from './cue-turn-status';
import { createCueRunStoryRecorder, type CueRunStory } from '../../shared/cue/run-story';
import { UsageAccumulator } from '../../shared/maestro-lib/streaming/usage-accumulator';
import {
	addUsageStats,
	parsedUsageToStats,
	replaceUsageStats,
} from '../../shared/maestro-lib/streaming/usage-totals';
import { FALLBACK_CONTEXT_WINDOW, streamsTokenDeltaText } from '../../shared/agentConstants';
import {
	stopProcess as runStopLadder,
	BACKGROUND_STOP_GRACE_MS,
	type StopHandle,
} from '../../shared/maestro-lib/control/termination';
import {
	applyWindowsShellRules,
	startTurn,
	TurnNotStartedError,
	type TurnHandle,
	type TurnProcessSpec,
} from '../../shared/maestro-lib/run/start-turn';
import { isLaunchCancelled } from './cue-launch-cancel';
import {
	BoundedRingBuffer,
	CUE_LIVE_OUTPUT_IPC_MAX_BYTES,
	CUE_LIVE_STREAM_MAX_BYTES,
	CUE_PARSER_FALLBACK_MAX_BYTES,
	sliceLiveOutputTail,
} from './cue-ring-buffer';
import { signalRemoteAgent } from '../utils/ssh-remote-signal';
import { guardTurn, recordRemoteAgent } from '../../shared/maestro-lib/control/turn-guard';

// ─── Types ──────���────────────────────────────────────────────────────────────

/** Metadata stored alongside each active Cue process */
export interface CueActiveProcess {
	child: ChildProcess;
	command: string;
	args: string[];
	cwd: string;
	toolType: string;
	startTime: number;
	/** For SSH spawns: the agent invocation running on the remote host. */
	sshRemoteCommand?: string;
	/** For stdin-script SSH spawns: where the remote agent's pid is recorded, so
	 *  a stop or timeout reaches the agent and not only the local ssh client. */
	sshRemotePidFile?: string;
	/** Private remote file witness for the existing stop owner. Never serialized. */
	sshRemotePromptArtifactPath?: string;
	/** Live ref to the accumulating stdout buffer - filled by the runProcess
	 *  closure as chunks arrive. Exposed via `getActiveProcessOutput` so the
	 *  renderer can poll for in-flight logs without a separate subscription
	 *  channel. */
	getStdout: () => string;
	/** Live ref to the accumulating stderr buffer. */
	getStderr: () => string;
	/** What the agent has said and done so far. Omitted by shell and maestro-cli runs, which
	 *  narrate nothing, and null for an agent whose output is not parsed. */
	getStory?: () => CueRunStory | null;
	/** Marks a deliberate stop so the exit resolves as an interrupt, not a crash.
	 *  Only agent runs ({@link runProcess}) settle through the turn contract and
	 *  need it; shell and maestro-cli runs report their own exit and omit it. */
	requestStop?: () => void;
}

/** Serializable process info for the Process Monitor */
export interface CueProcessInfo {
	runId: string;
	pid: number;
	command: string;
	args: string[];
	cwd: string;
	toolType: string;
	startTime: number;
	/** For SSH spawns: the agent invocation running on the remote host. */
	sshRemoteCommand?: string;
}

/** Result of a process execution */
export interface ProcessRunResult {
	executionStarted?: boolean;
	/** See `CueRunResult.failedOnlyOnRefusedCalls`. */
	failedOnlyOnRefusedCalls?: boolean;
	stdout: string;
	stderr: string;
	exitCode: number | null;
	status: CueRunStatus;
	/** Provider session id parsed from stdout as it streamed. Null for command/shell runs (no parser) or output that never carried one. */
	providerSessionId: string | null;
	/** Captured turn usage, or an unknown/provider receipt when no usage arrived. Null for command/shell runs. */
	usage: UsageStats | null;
	/** The model refused in this run, whether or not its own fallback answered after. */
	turnRefusal?: TurnRefusal;
	/** That refusal is what the turn ended on: it stood, and the turn ran to its end. */
	endedByRefusal?: boolean;
	/** The run called a tool. Absent when its output was not read as events. */
	usedTools?: boolean;
}

/** Options controlling process execution */
export interface ProcessRunOptions {
	toolType: string;
	timeoutMs: number;
	sshRemoteEnabled?: boolean;
	sshStdinScript?: string;
	stdinPrompt?: string;
	onLog: (level: string, message: string) => void;
	/**
	 * Called on every stdout/stderr chunk while the agent is producing output.
	 * Used to drive WakaTime heartbeats for the duration of a run: a Cue run
	 * can last well past WakaTime's idle timeout, so a single beat at start or
	 * end would record a fraction of the real time. Must stay cheap and never
	 * throw - it fires on every chunk, and the callee debounces.
	 */
	onActivity?: () => void;
	/**
	 * Aborted when the run is stopped. Checked synchronously right before the
	 * spawn: a stopped run never starts a process (see cue-launch-cancel.ts).
	 */
	signal?: AbortSignal;
	/**
	 * Receives the run's RAW stdout, byte for byte, once the child has settled
	 * and just before the result is returned. The result's own `stdout` is the
	 * cleaned text, so this is the only way a caller can read the stream the
	 * agent actually printed. Called at most once, and for a child that reported
	 * a spawn error too (it printed nothing, so the text is then empty). A throw
	 * from it is swallowed: an observer cannot be allowed to change what a run
	 * reports.
	 */
	onRawStdout?: (rawStdout: string) => void;
}

// ─── Module State ────────────────────────────────────────────────────────────

/** Map of active Cue processes by runId */
const activeProcesses = new Map<string, CueActiveProcess>();

/** Longest unfinished stderr line kept while waiting for its line break. */
const CUE_STDERR_PARTIAL_LINE_MAX_CHARS = 8 * 1024;

/** The reason a Grok run that wrote no native terminal record failed (as the CLI words it). */
const GROK_NO_TERMINAL_MESSAGE =
	'Grok exited without a native terminal record. Any response is incomplete.';

// ─── Internal Helpers ─────────��──────────────────────────────────────────────

/**
 * Keep canonical accounting and the host-selected provider through persistence.
 * An absent report uses compatibility zeros with explicitly unknown provenance;
 * it is never seeded into the accumulator as a measured observation.
 */
function toCueUsageStats(
	providerId: string,
	usage?: NonNullable<ReturnType<AgentOutputParser['extractUsage']>>
): UsageStats {
	const stats = parsedUsageToStats(usage ?? { inputTokens: 0, outputTokens: 0 });
	stats.contextWindow ||= FALLBACK_CONTEXT_WINDOW;
	stats.accounting = {
		...stats.accounting!,
		providerId,
		...(!usage
			? { source: 'none' as const, scope: 'turn' as const, reporting: 'snapshot' as const }
			: {}),
	};
	return stats;
}

/**
 * Streaming capture for one Cue agent run: folds three things that used to be
 * three separate full-buffer passes (`extractCleanStdout`,
 * `extractProviderSessionId` in `cue-executor.ts`, and no usage capture at
 * all) into a single pass over the events the run layer (`startTurn`) parses
 * as stdout chunks arrive, mirroring how desktop chat's `StdoutHandler` and the
 * CLI's `spawnAgent` already do this (Plans/maestro-lib-cli-migration.md, "Cue").
 *
 * Delta-normalization is gated on `usesCombinedContextWindow` (Part Two's
 * decision, `Plans/maestro-lib-cli-migration.md` §3) rather than desktop's
 * older `toolType === 'codex' || toolType === 'claude-code'` check - Codex
 * reports a running session total that must be delta-normalized or a run's
 * tokens grow with the square of its event count; Claude Code's Cue runs are
 * always fresh (no `--resume`), so its usage events are already per-turn and
 * summing/overwriting them needs no accumulator.
 */
class CueRunStreamCapture {
	/** This run's own parser instance (see the constructor). */
	readonly parser: AgentOutputParser | null;
	private readonly usageAccumulator: UsageAccumulator | undefined;
	private readonly scopedUsage = new UsageAccumulator({ attachesAbsoluteUsage: false });
	private readonly usageLastWriteWins: boolean;
	private readonly resultParts: string[] = [];
	private readonly assistantTextByMessage = new Map<string, string>();
	private readonly assistantTextWithoutId: string[] = [];
	/**
	 * Grok streams its answer as token-sized `text` deltas that concatenate
	 * directly (whitespace is in the payload), beside `thought` deltas tagged
	 * `isReasoning`. Joining the deltas with newlines split words, and keeping
	 * the thoughts handed the model's reasoning downstream as its answer.
	 */
	private readonly concatenatesDeltas: boolean;
	private deltaText = '';
	private readonly rawFallback = new BoundedRingBuffer(CUE_PARSER_FALLBACK_MAX_BYTES);
	providerSessionId: string | null = null;
	usage: UsageStats | null = null;
	/**
	 * Whether the provider emitted its terminal `result` event, regardless of
	 * whether that event carried text. `resolveTurnOutcome` reads it to tell a
	 * turn that finished and said nothing from one that was cut off.
	 */
	resultMessageSeen = false;
	/**
	 * The first failure the provider reported in its own stream, if any. Several
	 * providers report a failed turn in-band and then exit 0 (Claude Code's
	 * `result` flagged `is_error: true`, a structured `error` event), so without
	 * this the exit code alone settled those runs as completed.
	 */
	inBandError: AgentError | undefined;
	/** Tool calls refused because this run had no one to approve them. */
	readonly unapprovedCalls: UnapprovedToolCall[] = [];
	private stderrPartialLine = '';
	/** What the turn's refusals came to, set by the event that ended the turn. */
	turnRefusal: TurnRefusal | undefined;
	usedTools = false;
	private readonly storyRecorder: ReturnType<typeof createCueRunStoryRecorder>;
	private storyFailed = false;

	constructor(private readonly toolType: string) {
		// A fresh instance per run, never the shared registry parser: parsers keep
		// per-stream state (Codex's context window and usage baseline, Claude's
		// last-call occupancy), and concurrent Cue runs of one provider would
		// otherwise read each other's.
		this.parser = createOutputParser(toolType as ToolType);
		// How each provider reports usage, matching the CLI spawner:
		// - Codex sends a running session total on every event, so events are
		//   delta-normalized before summing.
		// - Claude's terminal `result` carries the whole turn's totals, so the
		//   last event wins; summing it onto the preceding per-call `assistant`
		//   usage would double-count.
		// - Everyone else (Copilot included) reports per-step values that sum.
		//
		// Named explicitly rather than gated on `usesCombinedContextWindow`:
		// that flag answers how the context GAUGE adds input and output, not how
		// usage arrives on the wire, and copilot-cli sets it while emitting
		// per-turn deltas. Gating on it under-reported Copilot (#1626).
		if (this.parser && toolType === 'codex') {
			this.usageAccumulator = new UsageAccumulator({ attachesAbsoluteUsage: true });
		}
		this.usageLastWriteWins = toolType === 'claude-code';
		this.concatenatesDeltas = streamsTokenDeltaText(toolType);
		this.storyRecorder = createCueRunStoryRecorder(toolType);
	}

	/** What the agent has said and done so far, or null when its output is not parsed. */
	getStory(): CueRunStory | null {
		return this.parser && !this.storyFailed ? this.storyRecorder.story() : null;
	}

	/** The story is a view of the run, so a failure to record it must never touch the run. */
	private recordStory(event: ParsedEvent): void {
		if (this.storyFailed) return;
		try {
			this.storyRecorder.handleEvent(event);
		} catch (error) {
			this.storyFailed = true;
			captureException(error, { operation: 'cue:recordStory', toolType: this.toolType });
		}
	}

	/** A raw stdout chunk, kept in a bounded tail for agents whose output is not parsed. */
	pushRaw(chunk: string): void {
		this.rawFallback.append(chunk);
	}

	/** A raw stderr chunk: maestro-p reports each refused permission prompt there. */
	pushStderr(chunk: string): void {
		if (this.toolType !== 'claude-code') return;
		const lines = (this.stderrPartialLine + chunk).split(/\r?\n/);
		this.stderrPartialLine = (lines.pop() ?? '').slice(0, CUE_STDERR_PARTIAL_LINE_MAX_CHARS);
		for (const line of lines) {
			const refused = unapprovedCallFromStderrLine(line);
			if (refused) this.unapprovedCalls.push(refused);
		}
	}

	/** One event from the run layer, which frames and parses the stream. */
	handleEvent(event: ParsedEvent): void {
		const parser = this.parser;
		if (!parser) return;
		this.recordStory(event);
		if (isToolUseEvent(event)) this.usedTools = true;

		if (this.toolType === 'claude-code') {
			const refused = unapprovedCallFromClaudeEvent(event.raw);
			if (refused) this.unapprovedCalls.push(refused);
		}
		const raw = event.raw ?? event;
		this.turnRefusal = parser.extractRefusal?.(raw) ?? this.turnRefusal;

		// The same classifier desktop chat runs on every line. An in-turn API
		// error notice is skipped: the provider may retry past it, and when it
		// does not, the failed envelope that ends the turn is caught instead.
		if (!this.inBandError) {
			if (!parser.isProvisionalErrorNotice?.(raw)) {
				this.inBandError = parser.detectErrorFromParsed?.(raw) ?? undefined;
			}
		}

		if (event.type === 'result') {
			this.resultMessageSeen = true;
			if (event.text) this.resultParts.push(event.text);
		} else if (this.concatenatesDeltas && event.type === 'text') {
			if (event.isPartial && event.text && !event.isReasoning) this.deltaText += event.text;
		} else if (event.type === 'text' && event.isPartial && event.text) {
			const raw = event.raw as { message?: { id?: string } } | undefined;
			const msgId = raw?.message?.id;
			if (msgId) {
				const existing = this.assistantTextByMessage.get(msgId) ?? '';
				if (event.text.length > existing.length) {
					this.assistantTextByMessage.set(msgId, event.text);
				}
			} else {
				this.assistantTextWithoutId.push(event.text);
			}
		}

		// Optional chaining, not a plain call: a real `AgentOutputParser`
		// always implements both, but test doubles routinely mock only the
		// method the test cares about (`parseJsonLine`), and a strict call
		// here would throw on those rather than degrading gracefully.
		const sessionId = parser.extractSessionId?.(event);
		if (sessionId) this.providerSessionId = sessionId;

		const rawUsage = parser.extractUsage?.(event);
		if (rawUsage) {
			const stats = toCueUsageStats(this.toolType, rawUsage);
			if (rawUsage.accounting) {
				// Turn snapshots replace covered response spend. Native lifetime and
				// child reports cannot become this run's usage without scoped proof.
				this.usage = this.scopedUsage.accumulate(stats) ?? this.usage;
				return;
			}
			// `normalize` returns the DELTA for this event, so the deltas are
			// summed. Keeping only the newest would report one step of a run.
			this.usage = this.usageLastWriteWins
				? replaceUsageStats(this.usage ?? undefined, stats)
				: addUsageStats(
						this.usage ?? undefined,
						this.usageAccumulator ? this.usageAccumulator.normalize(stats) : stats
					);
		}
	}

	/**
	 * The ANSWER the agent produced, which is not the same question as
	 * `getCleanStdout()`. A parser-less agent has none: its raw stdout is as
	 * likely to be an error message, and counting it as an answer would turn a
	 * non-zero exit into a success.
	 */
	getAnswerText(): string | undefined {
		if (!this.parser) return undefined;
		if (this.resultParts.length > 0) {
			const text = this.resultParts.join('\n');
			if (text.trim()) return text;
		}
		const assistantText = this.assistantText().join('\n');
		return assistantText.trim() ? assistantText : undefined;
	}

	/** Clean, human-readable text: prefers result events, then assistant text, then the bounded raw fallback (plain-text agents, or a parser that never produced either). */
	getCleanStdout(): string {
		if (this.resultParts.length > 0) return this.resultParts.join('\n');
		const deduped = this.assistantText();
		if (deduped.length > 0) return deduped.join('\n');
		return this.rawFallback.toString();
	}

	private assistantText(): string[] {
		return [
			...this.assistantTextByMessage.values(),
			...this.assistantTextWithoutId,
			...(this.deltaText ? [this.deltaText] : []),
		];
	}
}

/**
 * Per-agent stderr noise prefixes. These are informational diagnostics the
 * agent CLI emits on stderr even for successful runs - e.g. Codex printing
 * "Reading additional input from stdin..." before it observes EOF. Including
 * them in the activity-log "Errors" panel is misleading (nothing's wrong), so
 * we filter them out before storing the run result.
 *
 * Matching is intentionally lenient: each entry is a lowercased prefix, tested
 * after stripping ANSI escapes and trimming whitespace. A line matches if its
 * normalised form starts with the prefix. This catches variations with
 * trailing dots, timestamps, extra whitespace, or ANSI dimming that a strict
 * whole-line regex would miss. Real errors from the agent don't start with
 * these prefixes, so false-positives are very unlikely.
 */
const BENIGN_STDERR_PREFIXES: Partial<Record<string, string[]>> = {
	codex: [
		// Codex `exec` writes this to stderr on every run because it supports
		// piping additional prompt text via stdin. When Cue passes the prompt
		// as a CLI argument and stdin is /dev/null the read returns EOF and
		// the message is pure noise. Observed variants include trailing dots
		// ("..."), ANSI dim codes, and the occasional "OK" suffix.
		'reading additional input from stdin',
	],
};

/**
 * Strip known-benign lines from stderr before we store it on the run result.
 * Only applied when the agent type has a matching filter; otherwise returns
 * stderr unchanged.
 *
 * We strip ANSI codes and trim each candidate line before the prefix match so
 * dimmed / coloured diagnostics are caught alongside plain text. The ORIGINAL
 * line (with its ANSI and whitespace preserved) is kept if it's NOT noise,
 * so real errors render with their original formatting.
 */
function extractCleanStderr(rawStderr: string, toolType: string): string {
	if (!rawStderr) return rawStderr;
	const prefixes = BENIGN_STDERR_PREFIXES[toolType];
	if (!prefixes || prefixes.length === 0) return rawStderr;

	const lines = rawStderr.split('\n');
	const kept: string[] = [];
	for (const line of lines) {
		const normalised = stripAnsiCodes(line).trim().toLowerCase();
		if (prefixes.some((prefix) => normalised.startsWith(prefix))) continue;
		kept.push(line);
	}
	const cleaned = kept.join('\n');
	// If all that's left is whitespace, collapse to empty so the UI hides the
	// Errors panel entirely instead of showing an empty red box.
	return cleaned.trim() ? cleaned : '';
}

// ─── Public API ─────────────���─────────────────────────���──────────────────────

/**
 * Stop a Cue child process through the shared stop ladder: SIGTERM, then
 * SIGKILL for its whole tree after a grace period, or `taskkill /t /f` on
 * Windows. Whatever the process started is stopped with it.
 *
 * The one kill path for every Cue spawn (agent prompts, shell commands,
 * maestro-cli calls). `sync` is the shutdown path: it runs every stage at once
 * and blocks on taskkill, because the event loop may drain before a deferred
 * timer fires. The ladder cancels itself when the child exits; the returned
 * handle is for a caller that settles without an exit (a spawn error).
 */
export function killCueProcess(child: ChildProcess, sync = false): StopHandle {
	return runStopLadder(
		{ child },
		{
			from: 'terminate',
			graceMs: BACKGROUND_STOP_GRACE_MS,
			immediate: sync,
			blocking: sync,
			label: 'cue',
		}
	);
}

/**
 * Terminate the agent an SSH Cue run started on its remote host. Killing the
 * local ssh client alone leaves that agent running (see ssh-remote-signal.ts).
 */
function terminateRemoteCueAgent(runId: string, entry: CueActiveProcess): void {
	if (!entry.sshRemotePidFile) return;
	signalRemoteAgent(
		{
			sshCommand: entry.command,
			sshArgs: entry.args,
			pidFile: entry.sshRemotePidFile,
			...(entry.sshRemotePromptArtifactPath !== undefined
				? { promptArtifactPath: entry.sshRemotePromptArtifactPath }
				: {}),
			sessionId: runId,
		},
		'terminate'
	);
}

/**
 * Register a running Cue child process. Every Cue spawn path registers here -
 * agent prompts ({@link runProcess}), `action: command` shell commands, and
 * maestro-cli calls - because this map is what the Process Monitor lists and
 * what Stop reaches. A spawn that skips it runs invisibly and cannot be stopped
 * from the UI.
 *
 * @returns Unregister function. Call it once the child settles; it only removes
 * this entry, so a stale call cannot drop a newer run under the same id.
 */
export function trackCueProcess(runId: string, entry: CueActiveProcess): () => void {
	activeProcesses.set(runId, entry);
	return () => {
		if (activeProcesses.get(runId) === entry) activeProcesses.delete(runId);
	};
}

/**
 * Spawn a process from a SpawnSpec, capture stdio, and enforce timeout.
 *
 * The process is started, streamed and framed by the library's run layer
 * (`startTurn`), the same one the CLI uses. What stays here is Cue's own:
 * its capture, its timeout, its registry entry, and how a finished turn maps
 * onto a Cue run status.
 *
 * Returns a promise that resolves with the process result when the child
 * exits (or is killed due to timeout).
 */
export async function runProcess(
	runId: string,
	spec: SpawnSpec,
	options: ProcessRunOptions
): Promise<ProcessRunResult> {
	const {
		toolType,
		timeoutMs,
		sshRemoteEnabled,
		sshStdinScript,
		stdinPrompt,
		onLog,
		onActivity,
		onRawStdout,
	} = options;

	const stoppedResult = (): ProcessRunResult => ({
		stdout: '',
		stderr: '',
		exitCode: null,
		status: 'stopped',
		executionStarted: false,
		providerSessionId: null,
		usage: toCueUsageStats(toolType),
	});
	// The last check before the spawn; nothing below awaits until the child
	// is started and registered, so a stop cannot slip in between.
	if (isLaunchCancelled(options.signal)) return stoppedResult();
	if (spec.promptArtifact) {
		// Keep the selected bytes and transport independent of mutations to the
		// caller's original spec once the run owns them.
		spec = {
			...spec,
			args: [...spec.args],
			env: { ...spec.env },
			promptArtifact: { ...spec.promptArtifact },
		};
	}
	const promptArtifact = spec.promptArtifact;

	const stdoutBuf = new BoundedRingBuffer(CUE_LIVE_STREAM_MAX_BYTES);
	const stderrBuf = new BoundedRingBuffer(CUE_LIVE_STREAM_MAX_BYTES);
	const capture = new CueRunStreamCapture(toolType);
	// Preserve complete raw stdout separately ONLY when transcript recording is
	// enabled, keeping live polling buffers (`stdoutBuf`/`stderrBuf`) strictly bounded.
	const rawStdoutChunks: string[] | null = onRawStdout ? [] : null;
	// Retain bounded head prefixes + incremental mid-stream provider error excerpts so a
	// >512 KB stderr or plain-text stdout tail never evicts an earlier provider error
	// (such as an auth failure) before exit classification runs.
	const EARLY_HEAD_MAX_CHARS = 64 * 1024;
	const EARLY_WINDOW_MAX_CHARS = 8 * 1024;
	let stdoutHead = '';
	let stderrHead = '';
	let stdoutScanWindow = '';
	let stderrScanWindow = '';
	let capturedMidStreamStderrExcerpt: string | null = null;
	let capturedMidStreamStdoutExcerpt: string | null = null;
	const isSpecificProviderError = (err: AgentError | null | undefined): boolean =>
		Boolean(err && err.type !== 'unknown' && err.type !== 'agent_crashed');
	const scanEarlyStreamError = (stream: 'stdout' | 'stderr', text: string): void => {
		const detect = capture.parser?.detectErrorFromExit;
		if (typeof detect !== 'function') return;
		if (stream === 'stderr') {
			if (capturedMidStreamStderrExcerpt !== null) return;
			stderrScanWindow = (stderrScanWindow + text).slice(-EARLY_WINDOW_MAX_CHARS);
			try {
				const detected = detect.call(capture.parser, 1, stderrScanWindow, '');
				if (isSpecificProviderError(detected)) {
					capturedMidStreamStderrExcerpt = stderrScanWindow;
				}
			} catch {
				// Never let an early heuristic probe disrupt live streaming.
			}
		} else {
			if (capturedMidStreamStdoutExcerpt !== null) return;
			stdoutScanWindow = (stdoutScanWindow + text).slice(-EARLY_WINDOW_MAX_CHARS);
			try {
				const detected = detect.call(capture.parser, 1, '', stdoutScanWindow);
				if (isSpecificProviderError(detected)) {
					capturedMidStreamStdoutExcerpt = stdoutScanWindow;
				}
			} catch {
				// Never let an early heuristic probe disrupt live streaming.
			}
		}
	};

	// What travels on stdin: the full bash script for an SSH run, else a prompt
	// the launch plan moved off the command line (SSH small-prompt mode, or a
	// local run on a Windows host; see resolvePromptDelivery).
	// A stdin-script SSH run records the remote agent's pid so Stop and the
	// timeout can reach it: killing only the local ssh client leaves it running.
	let recorded: ReturnType<typeof recordRemoteAgent>;
	try {
		if (
			promptArtifact &&
			(stdinPrompt !== undefined ||
				spec.stdinPrompt !== undefined ||
				(promptArtifact.owner === 'remote'
					? !sshRemoteEnabled ||
						!spec.sshRemoteUsed ||
						spec.sshRemoteUsed.id !== promptArtifact.sshRemoteId ||
						sshStdinScript !== spec.sshStdinScript
					: sshRemoteEnabled || !!spec.sshRemoteUsed || !!sshStdinScript || !!spec.sshStdinScript))
		) {
			throw new Error(
				'Prompt-file delivery requires its selected transport without another source.'
			);
		}
		recorded = recordRemoteAgent({
			command: spec.command,
			args: spec.args,
			sshStdinScript: sshRemoteEnabled ? sshStdinScript : undefined,
			sessionId: runId,
			...(promptArtifact?.owner === 'remote' ? { promptArtifactPath: promptArtifact.path } : {}),
		});
	} catch (error) {
		if (!promptArtifact) throw error;
		return {
			...stoppedResult(),
			status: 'failed',
			stderr: 'Prompt-file preparation unavailable.',
		};
	}
	const sshRemotePidFile = recorded.remote?.pidFile;
	const processSpec: TurnProcessSpec = {
		command: spec.command,
		args: spec.args,
		cwd: spec.cwd,
		env: spec.env,
		stdin:
			sshStdinScript && sshRemoteEnabled
				? recorded.sshStdinScript
				: promptArtifact
					? undefined
					: stdinPrompt,
		...(promptArtifact?.owner === 'local' ? { promptArtifact } : {}),
	};

	let turn: TurnHandle;
	try {
		// maestro-p (interactive token mode) self-allocates its own PTY via
		// node-pty internally, so plain pipe stdio here is sufficient; no
		// caller-side TTY is needed.
		turn = startTurn(
			// A local Windows `.cmd` / `.bat` shim (claude.cmd, codex.cmd) has to
			// start through cmd.exe: Node refuses it without a shell (spawn EINVAL,
			// MAESTRO-R0). The launch plan already moved a stdin-capable agent's
			// prompt to stdin on a Windows host, so cmd.exe never carries it. An SSH
			// run starts the local ssh client, which needs no shell.
			sshRemoteEnabled ? processSpec : applyWindowsShellRules(processSpec),
			{
				onStdout: (text) => {
					stdoutBuf.append(text);
					if (rawStdoutChunks) rawStdoutChunks.push(text);
					if (stdoutHead.length < EARLY_HEAD_MAX_CHARS) {
						stdoutHead += text.slice(0, EARLY_HEAD_MAX_CHARS - stdoutHead.length);
					}
					scanEarlyStreamError('stdout', text);
					capture.pushRaw(text);
					onActivity?.();
				},
				onStderr: (text) => {
					stderrBuf.append(text);
					capture.pushStderr(text);
					if (stderrHead.length < EARLY_HEAD_MAX_CHARS) {
						stderrHead += text.slice(0, EARLY_HEAD_MAX_CHARS - stderrHead.length);
					}
					scanEarlyStreamError('stderr', text);
					onActivity?.();
				},
				onEvent: (event) => capture.handleEvent(event),
			},
			{
				parser: capture.parser ?? undefined,
				stopGraceMs: BACKGROUND_STOP_GRACE_MS,
				// In local mode the prompt is already a CLI argument, and leaving
				// stdin as an open pipe causes some agents (notably Codex `exec`) to
				// emit "Reading additional input from stdin..." into the run output
				// before they observe EOF. `ignore` gives the child /dev/null so it
				// never tries to read - Claude already behaves correctly with either,
				// so this is safe across all agents.
				emptyStdin: 'ignore',
				// The run's own `stdout` and `stderr` above are what it reports.
				stdoutTailLimit: 0,
				stderrTailLimit: 0,
				sessionId: runId,
				label: 'cue',
				...(options.signal ? { signal: options.signal } : {}),
			}
		);
	} catch (err) {
		const failure = promptArtifact
			? new Error('Prompt-file launch failed.')
			: err instanceof Error
				? err
				: new Error(String(err));
		if (isLaunchCancelled(options.signal)) return stoppedResult();
		captureException(failure, { operation: 'cue:spawn', runId, command: spec.command });
		return {
			stdout: '',
			stderr: `Spawn error: ${failure.message}`,
			exitCode: null,
			status: 'failed',
			executionStarted: !(err instanceof TurnNotStartedError),
			providerSessionId: null,
			usage: toCueUsageStats(toolType),
		};
	}
	if (promptArtifact?.owner === 'remote') {
		// A failed transport also reaches the remote owner,
		// even when local SSH close happens before remote cleanup completes.
		guardTurn(turn, {
			sessionId: runId,
			graceMs: BACKGROUND_STOP_GRACE_MS,
			remote: recorded.remote,
			signal: options.signal,
		});
	}

	// Set by `stopProcess` / `stopAllProcesses` before the kill, so the exit
	// that follows resolves as an interrupt rather than a crash.
	let stopRequested = false;
	let settled = false;
	// A flag rather than a swapped listener: a child that exits at nearly the
	// same instant as the timeout would otherwise have its exit re-routed.
	let timedOut = false;

	const entry: CueActiveProcess = {
		child: turn.child,
		command: spec.command,
		args: promptArtifact?.owner === 'local' ? [] : spec.args,
		cwd: spec.cwd,
		toolType,
		startTime: Date.now(),
		sshRemoteCommand: promptArtifact ? undefined : spec.sshRemoteCommand,
		sshRemotePidFile,
		...(promptArtifact?.owner === 'remote'
			? { sshRemotePromptArtifactPath: promptArtifact.path }
			: {}),
		getStdout: () => stdoutBuf.tail(CUE_LIVE_OUTPUT_IPC_MAX_BYTES),
		getStderr: () => stderrBuf.tail(CUE_LIVE_OUTPUT_IPC_MAX_BYTES),
		getStory: () => capture.getStory(),
		requestStop: () => {
			stopRequested = true;
		},
	};
	const untrack = trackCueProcess(runId, entry);

	// Enforce timeout - use platform-appropriate kill
	const timeoutTimer =
		timeoutMs > 0
			? setTimeout(() => {
					if (settled) return;
					onLog('cue', `[CUE] Run ${runId} timed out after ${timeoutMs}ms, killing process`);
					timedOut = true;
					terminateRemoteCueAgent(runId, entry);
					killCueProcess(turn.child);
				}, timeoutMs)
			: undefined;

	const exit = await turn.done;
	settled = true;
	untrack();
	if (timeoutTimer) clearTimeout(timeoutTimer);

	const finish = (
		status: CueRunStatus,
		exitCode: number | null,
		stderrOverride?: string
	): ProcessRunResult => {
		const rawStderr = stderrOverride ?? stderrBuf.toString();
		if (onRawStdout) {
			const fullRawStdout = rawStdoutChunks ? rawStdoutChunks.join('') : stdoutBuf.toString();
			if (rawStdoutChunks) rawStdoutChunks.length = 0;
			try {
				onRawStdout(fullRawStdout);
			} catch {
				// An observer of the raw stream must not be able to change the result.
			}
		}
		const endedByRefusal =
			!!capture.turnRefusal &&
			!capture.turnRefusal.recovered &&
			(status === 'completed' || status === 'failed');
		// A run that was stopped or crashed before its result still refused.
		const turnRefusal = capture.turnRefusal ?? capture.parser?.endRefusal?.() ?? undefined;
		return {
			stdout: capture.getCleanStdout(),
			stderr: extractCleanStderr(rawStderr, toolType),
			exitCode,
			status,
			executionStarted: typeof turn.child.pid === 'number' || !exit.spawnError,
			providerSessionId: capture.providerSessionId,
			usage: capture.usage ?? toCueUsageStats(toolType),
			...(turnRefusal ? { turnRefusal, endedByRefusal } : {}),
			...(capture.parser ? { usedTools: capture.usedTools } : {}),
		};
	};

	// Spawn errors that arrive after spawn returned (e.g. ENOENT).
	if (exit.spawnError) {
		if (timedOut) return finish('timeout', null);
		const failure = promptArtifact ? new Error('Prompt-file launch failed.') : exit.spawnError;
		captureException(failure, {
			operation: 'cue:childProcess:error',
			runId,
			command: spec.command,
		});
		stderrBuf.append(`\nSpawn error: ${failure.message}`);
		return finish('failed', null);
	}

	// Cue's own `'timeout'` is set without consulting the resolver, so the
	// four-valued `TurnOutcome` does not have to carry it.
	if (timedOut) return finish('timeout', exit.exitCode);

	// The shared resolver decides the outcome, so Cue agrees with desktop
	// chat and the CLI on what finished a turn.
	const answerText = capture.getAnswerText();
	const parser = capture.parser;
	const stdoutText = stdoutBuf.toString();
	let stderrText = stderrBuf.toString();
	const classificationStdout =
		stdoutBuf.isTruncated && stdoutHead ? `${stdoutHead}\n${stdoutText}` : stdoutText;
	const classificationStderr =
		stderrBuf.isTruncated && stderrHead ? `${stderrHead}\n${stderrText}` : stderrText;
	const { outcome, error: resolvedError } = resolveTurnOutcome(
		{
			exitCode: exit.exitCode,
			signal: exit.signal,
			interrupted: stopRequested || exit.interrupted,
			stderrText: classificationStderr,
			stdoutText: classificationStdout,
			explicitError: capture.inBandError,
			stdinError: exit.stdinError,
			capturedAnswerText: answerText,
			resultMessageSeen: capture.resultMessageSeen,
		},
		{
			// Plain-text agents and command runs have no exit heuristic.
			detectErrorFromExit: (exitCode, errText, outText) => {
				if (typeof parser?.detectErrorFromExit !== 'function') return null;
				const primary = parser.detectErrorFromExit(exitCode, errText, outText) ?? null;
				if (isSpecificProviderError(primary)) return primary;
				if (capturedMidStreamStderrExcerpt !== null || capturedMidStreamStdoutExcerpt !== null) {
					const midDetected =
						parser.detectErrorFromExit(
							exitCode,
							capturedMidStreamStderrExcerpt ?? '',
							capturedMidStreamStdoutExcerpt ?? ''
						) ?? null;
					if (isSpecificProviderError(midDetected)) return midDetected;
				}
				return primary;
			},
		},
		{ providerId: toolType, sessionId: runId }
	);
	// Cue's two safety rules (a silent non-zero exit, an unrequested signal
	// kill) live in cueStatusForTurn so the desktop exit listener shares them.
	let status = cueStatusForTurn({
		outcome,
		exitCode: exit.exitCode,
		answerCaptured: Boolean(answerText?.trim()),
		killedBySignal: exit.signal !== null,
	});
	// Grok proves a finished turn only with its native success record. A clean
	// exit that wrote none (an empty stdout, plain text from a CLI that ignored
	// the streaming flag) reads `completed` to the shared resolver, and a
	// pipeline would chain off a turn that never answered. The parser already
	// fails a stream that carried native records and then stopped short.
	if (toolType === 'grok' && status === 'completed' && !capture.resultMessageSeen) {
		status = 'failed';
		if (!stderrText.includes(GROK_NO_TERMINAL_MESSAGE)) {
			stderrText += `${stderrText ? '\n' : ''}${GROK_NO_TERMINAL_MESSAGE}`;
		}
	}
	// Claude refuses a call nobody can approve, answers, and exits 0. The work the
	// run was for did not happen, so it is a failure, and the reason goes first:
	// the failure alert shows only the head of this text. A read-only run whose
	// file write was refused did what its mode asks for (plan mode can refuse even
	// its own plan file), so that alone does not fail it.
	const unapproved = capture.unapprovedCalls.filter(
		(call) => !(spec.permissionMode === 'readonly' && call.writesFile)
	);
	if (status === 'completed' && unapproved.length > 0) {
		status = 'failed';
		const reason = describeUnapprovedToolCalls(unapproved);
		onLog('error', `[CUE] Run ${runId}: ${reason}`);
		stderrText = stderrText ? `${reason}\n${stderrText}` : reason;
		return { ...finish(status, exit.exitCode, stderrText), failedOnlyOnRefusedCalls: true };
	}
	// An in-band failure has no stderr of its own, so name it there: that is
	// where a failed run's reason is read from.
	const inBandMessage = capture.inBandError?.message;
	if (status === 'failed' && inBandMessage && !stderrText.includes(inBandMessage)) {
		stderrText += `${stderrText ? '\n' : ''}${inBandMessage}`;
	}
	// A native Grok stream that streamed answer deltas and then exited without
	// its `end` record is failed by the parser, not by the no-terminal rule
	// above, and carries no stderr of its own. Name the parser's reason (the
	// resolver already holds it), or the CLI's wording when it supplied none, so
	// Cue history and the auth classifier read why the turn did not finish.
	if (toolType === 'grok' && status === 'failed' && !stderrText.trim()) {
		stderrText = resolvedError?.message || GROK_NO_TERMINAL_MESSAGE;
	}
	return finish(status, exit.exitCode, stderrText);
}

/**
 * Stop a running Cue process by runId, through the shared stop ladder.
 *
 * @returns true if the process was found and signaled, false if not found
 */
export function stopProcess(runId: string): boolean {
	const entry = activeProcesses.get(runId);
	if (!entry) return false;

	// Mark before killing, so the exit reads as an interrupt.
	entry.requestStop?.();
	terminateRemoteCueAgent(runId, entry);
	killCueProcess(entry.child);
	return true;
}

/**
 * Stop all active Cue processes. Called during application shutdown to prevent
 * orphaned processes surviving after the main Electron process exits.
 */
export function stopAllProcesses(): void {
	for (const [runId, entry] of activeProcesses) {
		// Use sync kills so process trees are dead before the app exits.
		entry.requestStop?.();
		terminateRemoteCueAgent(runId, entry);
		killCueProcess(entry.child, true);
		activeProcesses.delete(runId);
	}
}

/**
 * Get the map of currently active processes (for testing/monitoring).
 */
export function getActiveProcessMap(): Map<string, CueActiveProcess> {
	return activeProcesses;
}

/**
 * Snapshot the in-flight stdout/stderr for a still-running Cue process.
 * Returns null when the runId has no active process (already finished, never
 * started, or running on a different engine instance). Buffers are returned
 * raw - callers must trim/format for display.
 */
export function getActiveProcessOutput(runId: string): { stdout: string; stderr: string } | null {
	const entry = activeProcesses.get(runId);
	if (!entry) return null;
	return {
		stdout: sliceLiveOutputTail(entry.getStdout(), CUE_LIVE_OUTPUT_IPC_MAX_BYTES),
		stderr: sliceLiveOutputTail(entry.getStderr(), CUE_LIVE_OUTPUT_IPC_MAX_BYTES),
	};
}

/** The story of a still-running Cue process, or null when it is not running or has none. */
export function getActiveProcessStory(runId: string): CueRunStory | null {
	return activeProcesses.get(runId)?.getStory?.() ?? null;
}

/**
 * Get serializable info about active Cue processes (for Process Monitor).
 * Filters out entries where the process PID is unavailable (spawn failure).
 */
export function getProcessList(): CueProcessInfo[] {
	const result: CueProcessInfo[] = [];
	for (const [runId, entry] of activeProcesses) {
		if (entry.child.pid) {
			result.push({
				runId,
				pid: entry.child.pid,
				command: entry.command,
				args: entry.args,
				cwd: entry.cwd,
				toolType: entry.toolType,
				startTime: entry.startTime,
				sshRemoteCommand: entry.sshRemoteCommand,
			});
		}
	}
	return result;
}
