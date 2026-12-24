// Stream-json emitter for maestro-p.
//
// Serializes the four-event protocol Maestro's existing claude-output-parser
// already understands:
//
//   { type: 'system',    subtype: 'init', session_id, model, cwd }
//   { type: 'assistant', message, parent_tool_use_id, session_id } // verbatim from JSONL
//   { type: 'user',      message, parent_tool_use_id, session_id } // verbatim, tool_result only
//   { type: 'result',    subtype, session_id, duration_ms, is_error, ... }
//
// Plus a single-shot `status` event for --status mode.
//
// Pass-through, not re-synthesis
// ------------------------------
// `assistant` / `user` messages take the original JSONL `.message` object and
// wrap it verbatim under our envelope shape. We do not reshape content blocks,
// filter fields, or re-aggregate usage. The structured JSONL transcript IS
// our source of truth (see MAESTRO-P-01-binary.md "Architectural Lessons #1");
// this emitter exists only to translate envelope shapes, not contents.
//
// State machine
// -------------
// `init` is one-shot - second and subsequent emitInit() calls are a silent
// no-op (callers that retry on race shouldn't crash). The terminal events
// (`emitResult`, `emitStatus`) are also one-shot; once either has fired, ALL
// subsequent emit calls throw. assistant/user emissions before init or after
// the terminal also throw - these are programmer errors that would corrupt
// the wire protocol if allowed through.

import type { SteeringResultFrame } from '../shared/chatSteering';

export interface EmitInitOptions {
	sessionId: string;
	model: string | null;
	cwd: string;
}

export interface EmitResultOptions {
	sessionId: string;
	durationMs: number;
	isError: boolean;
	error?: string;
	/** Why the model stopped, when the caller must know: `refusal`, as `claude -p` reports it. */
	stopReason?: string;
	result?: string;
	usage?: unknown;
	modelUsage?: unknown;
	totalCostUsd?: number;
	/**
	 * What the TUI last showed, on a failure the screen explains (claude quit, a
	 * startup dialog, a timeout). Ships as `last_screen`, a maestro-p extension
	 * to the result envelope; `claude -p` never sends it.
	 */
	lastScreen?: string;
	/**
	 * A turn stopped at a limit `claude -p` enforces: its subtype, `errors` and `num_turns`, in
	 * the words `claude -p` uses (measured on claude 2.1.353).
	 */
	limit?: { subtype: 'error_max_turns' | 'error_max_budget_usd'; error: string; numTurns: number };
}

// The /usage parser produces this shape and emitStatus() ships it to stdout
// verbatim. Defined here so json-emitter.ts owns the wire-format contract;
// usage-parser.ts imports from this module.
//
// `auth_state` distinguishes a real measurement from the "Not logged in"
// stub. When `unauthenticated`, the percent / resets_at fields are placeholder
// zeros - Claude's `/usage` panel for an unauthenticated config dir is the
// API-billing variant ($0.00 across the board), which carries no real Max
// plan signal. Downstream consumers (dashboard, mode selector) key off
// `auth_state` to decide whether the numbers mean anything.
//
// Older callers can omit `auth_state` entirely; readers MUST treat its
// absence as `'authenticated'` so on-disk snapshots written before this
// field existed keep deserializing into the live UI.
//
// `resets_at` is OPTIONAL per window: claude paints no "Resets ..." row for a
// window with nothing running in it (an idle 0% session), and a snapshot that
// reports real percentages with one reset time missing beats no snapshot at
// all - which is what an exhausted account used to get. Readers must render
// the percentage regardless and simply omit the reset caption.
//
// `week_sonnet_only.label` carries the live name of that bucket. The field
// name is historical: Anthropic has renamed the window from "Sonnet only" to
// "Opus" to "Fable" without changing what it means (the separately-metered
// premium-model weekly limit), so the wire key stays put for on-disk
// compatibility and the label says what the panel actually showed.
//
// `week_sonnet_only.unread` marks a placeholder: the panel never painted that
// section readably, so its `percent: 0` is not a measurement. Consumers should
// prefer an earlier real reading from the same weekly window.
//
// `session` (the 5-hour window) is OPTIONAL: claude 2.1.317 stopped painting a
// "Current session" block on /usage for every account, leaving only the two
// weekly bars. Absent means "the panel showed no session window", never 0%.
export interface StatusSnapshot {
	type: 'status';
	auth_state?: 'authenticated' | 'unauthenticated';
	config_dir: string;
	session?: { percent: number; resets_at?: string };
	week_all_models: { percent: number; resets_at?: string };
	week_sonnet_only: { percent: number; resets_at?: string; label?: string; unread?: true };
}

export class JsonEmitter {
	private initEmitted = false;
	private finalEmitted = false;
	private sessionId = '';
	/** See setHarnessRulesSerial(). Undefined leaves the field off the envelope. */
	private harnessRulesSerial: number | null | undefined = undefined;

	/**
	 * Which harness rules pack this run answered dialogs with (its serial, or
	 * null for the built-ins alone). Ships on the result envelope as
	 * `harness_rules_serial`, a maestro-p extension: the desktop retries a failed
	 * turn once when a newer pack has landed since (see
	 * src/shared/harness-rules/), and the TUI canary records it.
	 */
	setHarnessRulesSerial(serial: number | null): void {
		this.harnessRulesSerial = serial;
	}

	/** See setCopiedFromSessionId(). */
	private copiedFromSessionId: string | null = null;

	/**
	 * The resumed session this run's session is a COPY of: claude carried the
	 * conversation to the signed-in account under a new id (see
	 * findForkedSession). Ships on init and result as `copied_from_session_id`, a
	 * maestro-p extension that tells the desktop to adopt the new `session_id`
	 * for the tab. Without it the desktop keeps the resumed id (a `claude -p`
	 * fork id has no transcript), and every later turn would meet the
	 * account-switch dialog again and lose the turns made in the copies.
	 */
	setCopiedFromSessionId(sessionId: string): void {
		this.copiedFromSessionId = sessionId;
	}

	emitInit(options: EmitInitOptions): void {
		if (this.finalEmitted) {
			throw new Error('JsonEmitter: emitInit() called after final envelope');
		}
		if (this.initEmitted) {
			// Idempotent on duplicate init: the runner may race the discovery
			// path against a fast-arriving JSONL line and we don't want a
			// second emit to corrupt the stream.
			return;
		}
		this.initEmitted = true;
		this.sessionId = options.sessionId;
		this.writeLine({
			type: 'system',
			subtype: 'init',
			session_id: options.sessionId,
			model: options.model,
			cwd: options.cwd,
			...(this.copiedFromSessionId ? { copied_from_session_id: this.copiedFromSessionId } : {}),
		});
	}

	/**
	 * `parentToolUseId` is the Task call a subagent's message belongs to, and
	 * null on the main thread, the same as `claude -p` reports it.
	 */
	emitAssistantMessage(message: unknown, parentToolUseId: string | null = null): void {
		this.requireInitOpen('emitAssistantMessage');
		this.writeLine(this.messageEnvelope('assistant', message, parentToolUseId));
	}

	emitUserMessage(message: unknown, parentToolUseId: string | null = null): void {
		this.requireInitOpen('emitUserMessage');
		this.writeLine(this.messageEnvelope('user', message, parentToolUseId));
	}

	private messageEnvelope(
		type: 'assistant' | 'user',
		message: unknown,
		parentToolUseId: string | null
	): Record<string, unknown> {
		return { type, message, parent_tool_use_id: parentToolUseId, session_id: this.sessionId };
	}

	/** Forward a row about a model refusal, built by `claudeRefusalNoticeFrame()`. */
	emitRefusalNotice(frame: Record<string, unknown>): void {
		this.requireInitOpen('emitRefusalNotice');
		this.writeLine({ ...frame, session_id: this.sessionId });
	}

	/**
	 * Report what became of one chat-steering attempt (see shared/chatSteering.ts).
	 *
	 * This is a maestro-p EXTENSION to the stream-json wire format, not something
	 * `claude --print` emits, and it is safe to add because an unrecognized `type`
	 * degrades to a harmless `system` event in Maestro's Claude parser rather than
	 * failing the stream. Subject to the same one-shot final-envelope rule as every
	 * other event: a verdict arriving after `result` is a wire-format bug, since the
	 * turn it describes is already reported.
	 */
	emitSteering(frame: SteeringResultFrame): void {
		this.requireInitOpen('emitSteering');
		this.writeLine(frame);
	}

	emitResult(options: EmitResultOptions): void {
		if (!this.initEmitted) {
			throw new Error('JsonEmitter: emitResult() called before emitInit()');
		}
		if (this.finalEmitted) {
			throw new Error('JsonEmitter: emitResult() called after final envelope');
		}
		this.finalEmitted = true;
		const envelope: Record<string, unknown> = {
			type: 'result',
			subtype: options.limit?.subtype ?? (options.isError ? 'error_during_execution' : 'success'),
			session_id: options.sessionId,
			duration_ms: options.durationMs,
			is_error: options.isError,
		};
		// Optional fields are emitted only when supplied so callers can omit
		// them on error paths without polluting the envelope with `null`s.
		if (options.error !== undefined) envelope.error = options.error;
		if (options.stopReason !== undefined) envelope.stop_reason = options.stopReason;
		if (options.result !== undefined) envelope.result = options.result;
		if (options.usage !== undefined) envelope.usage = options.usage;
		if (options.modelUsage !== undefined) envelope.modelUsage = options.modelUsage;
		if (options.totalCostUsd !== undefined) envelope.total_cost_usd = options.totalCostUsd;
		if (options.lastScreen) envelope.last_screen = options.lastScreen;
		if (options.limit) {
			envelope.num_turns = options.limit.numTurns;
			envelope.errors = [options.limit.error];
		}
		if (this.harnessRulesSerial !== undefined)
			envelope.harness_rules_serial = this.harnessRulesSerial;
		if (this.copiedFromSessionId) envelope.copied_from_session_id = this.copiedFromSessionId;
		this.writeLine(envelope);
	}

	emitStatus(snapshot: StatusSnapshot): void {
		if (this.finalEmitted) {
			throw new Error('JsonEmitter: emitStatus() called after final envelope');
		}
		// `--status` mode is a standalone single-line protocol - init is
		// intentionally NOT required (and would be wrong, since status mode
		// never spawns a Claude session id at the wire level).
		this.finalEmitted = true;
		this.writeLine(snapshot);
	}

	private requireInitOpen(methodName: string): void {
		// Final check comes first: once the protocol is closed (result or
		// status fired), any further emission is a wire-format bug regardless
		// of whether init was ever called. Reporting "after final" surfaces
		// the more useful root cause in that case.
		if (this.finalEmitted) {
			throw new Error(`JsonEmitter: ${methodName}() called after final envelope`);
		}
		if (!this.initEmitted) {
			throw new Error(`JsonEmitter: ${methodName}() called before emitInit()`);
		}
	}

	private writeLine(obj: unknown): void {
		try {
			process.stdout.write(`${JSON.stringify(obj)}\n`);
		} catch (err) {
			// The desktop (our stdout reader) can disappear mid-turn - the user
			// interrupts, closes the tab, or the process is killed. The next write
			// then fails with EPIPE, which Node surfaces synchronously here. There is
			// nothing left to emit to, so swallow it instead of crashing maestro-p
			// (under ELECTRON_RUN_AS_NODE an uncaught throw pops Electron's GUI error
			// dialog). Re-throw anything that isn't a dead-pipe condition.
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code !== 'EPIPE' && code !== 'ERR_STREAM_DESTROYED') {
				throw err;
			}
		}
	}
}
