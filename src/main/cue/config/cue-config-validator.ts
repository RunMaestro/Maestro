import { parseCuePluginSource } from '../triggers/cue-plugin-trigger-source';
import picomatch from 'picomatch';
import {
	CUE_CHAIN_DEPTH_BOUNDS,
	CUE_CHAIN_RUNS_BOUNDS,
	CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS,
	CUE_EVENT_TYPES,
	CUE_GATE_MAX_CONDITION_LENGTH,
	CUE_GATE_ON_UNAVAILABLE,
	CUE_GITHUB_LABEL_TARGETS,
	CUE_GLOBAL_CONCURRENCY_BOUNDS,
	CUE_HEARTBEAT_INTERVAL_BOUNDS,
	CUE_MAX_CONCURRENT_BOUNDS,
	CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS,
	CUE_POLL_INTERVAL_BOUNDS,
	CUE_QUEUE_SIZE_BOUNDS,
	CUE_TIMEOUT_MINUTES_BOUNDS,
	CUE_GITHUB_STATES,
	CUE_SCHEDULE_DAYS,
	DEFAULT_CUE_INJECTION_THRESHOLD,
	cueInjectionThresholdProblem,
	CUE_ON_BATTERY,
	cueEventCanHoldOnBattery,
	parseCueOnBattery,
	CUE_SHELL_ARG_MODES,
	CUE_SUSFACTOR_FAIL_MODES,
	MAX_CUE_CONCURRENT_COMMANDS,
	MAX_CUE_FAILURE_ALERT_THRESHOLD,
	type CueGitHubLabelTarget,
	type CueGitHubState,
	type CueScheduleDay,
	normalizeWebhookPath,
} from '../../../shared/cue';
import { parseCueAutoRunWorktree } from '../../../shared/cue/autorun-worktree';
import { TIER_LEVELS, asTierLevel } from '../../../shared/modelTiers';
import { parseRunOnTarget } from '../../../shared/local-models/run-on';

/**
 * A numeric limit's bounds, from the policy registry. Every range this
 * validator enforces for a policy-guarded knob comes from there, so cue.yaml
 * validation and the policy rules agree on one set of numbers.
 */
interface NumericBounds {
	readonly minAllowed: number;
	readonly maxAllowed: number;
}

function isIntegerWithin(raw: unknown, bounds: NumericBounds): raw is number {
	return (
		typeof raw === 'number' &&
		Number.isInteger(raw) &&
		raw >= bounds.minAllowed &&
		raw <= bounds.maxAllowed
	);
}

function boundsRange(bounds: NumericBounds): string {
	return `${bounds.minAllowed} and ${bounds.maxAllowed}`;
}

function validateGlobPattern(pattern: string, prefix: string, errors: string[]): void {
	// Path-traversal guard: the watcher resolves `watchGlob` against `projectRoot`
	// via chokidar, so any pattern that escapes the project root (via `..`
	// segments, an absolute POSIX path, or a Windows drive letter) would allow
	// watching arbitrary files on disk. Reject those shapes up-front - the
	// runtime guard in `cue-file-watcher.ts` is the defense-in-depth backstop.
	const segments = pattern.split(/[\\/]/);
	if (segments.includes('..')) {
		errors.push(
			`${prefix}: "watch" pattern "${pattern}" is not allowed (contains ".." path traversal)`
		);
		return;
	}
	if (pattern.startsWith('/') || pattern.startsWith('\\')) {
		errors.push(
			`${prefix}: "watch" pattern "${pattern}" is not allowed (absolute paths are not permitted)`
		);
		return;
	}
	// Match any leading `X:` drive letter - both drive-absolute (`C:\foo`,
	// `C:/foo`) and drive-relative (`C:secret\foo`) forms. Drive-relative
	// paths resolve against Windows' per-drive current-directory table and
	// can escape the project root just as effectively as the absolute forms.
	if (/^[A-Za-z]:/.test(pattern)) {
		errors.push(
			`${prefix}: "watch" pattern "${pattern}" is not allowed (Windows drive paths are not permitted)`
		);
		return;
	}
	try {
		picomatch(pattern);
	} catch (error) {
		errors.push(
			`${prefix}: "watch" value "${pattern}" is not a valid glob pattern: ${error instanceof Error ? error.message : String(error)}`
		);
	}
}

/**
 * Validate a `command` field, required when `action === 'command'`. Accepts:
 *   { mode: 'shell', shell: <non-empty string> }
 *   { mode: 'cli', cli: { command: 'send', target: <non-empty string>, message?: string, new_tab?: boolean, tab?: <non-empty string> } }
 */
function validateCommandField(value: unknown, prefix: string, errors: string[]): void {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		errors.push(`${prefix}: "command" is required and must be an object when action is "command"`);
		return;
	}
	const cmd = value as Record<string, unknown>;
	const mode = cmd.mode;
	if (mode === 'shell') {
		if (typeof cmd.shell !== 'string' || cmd.shell.trim().length === 0) {
			errors.push(
				`${prefix}: "command.shell" is required and must be a non-empty string when command.mode is "shell"`
			);
		}
		if (
			cmd.shell_arg_mode !== undefined &&
			(typeof cmd.shell_arg_mode !== 'string' ||
				!(CUE_SHELL_ARG_MODES as readonly string[]).includes(cmd.shell_arg_mode))
		) {
			errors.push(
				`${prefix}: "command.shell_arg_mode" must be one of: ${CUE_SHELL_ARG_MODES.join(', ')}`
			);
		}
	} else if (mode === 'cli') {
		const cli = cmd.cli;
		if (!cli || typeof cli !== 'object' || Array.isArray(cli)) {
			errors.push(
				`${prefix}: "command.cli" is required and must be an object when command.mode is "cli"`
			);
			return;
		}
		const cliRecord = cli as Record<string, unknown>;
		if (cliRecord.command !== 'send') {
			errors.push(
				`${prefix}: "command.cli.command" must be "send" (only supported maestro-cli sub-command for now)`
			);
		}
		if (typeof cliRecord.target !== 'string' || cliRecord.target.trim().length === 0) {
			errors.push(`${prefix}: "command.cli.target" is required and must be a non-empty string`);
		}
		if (cliRecord.message !== undefined && typeof cliRecord.message !== 'string') {
			errors.push(`${prefix}: "command.cli.message" must be a string when provided`);
		}
		if (cliRecord.new_tab !== undefined && typeof cliRecord.new_tab !== 'boolean') {
			errors.push(`${prefix}: "command.cli.new_tab" must be a boolean when provided`);
		}
		if (
			cliRecord.tab !== undefined &&
			(typeof cliRecord.tab !== 'string' || cliRecord.tab.trim().length === 0)
		) {
			errors.push(`${prefix}: "command.cli.tab" must be a non-empty string when provided`);
		}
		if (cliRecord.tab !== undefined && cliRecord.new_tab === true) {
			errors.push(
				`${prefix}: "command.cli.tab" and "command.cli.new_tab" cannot both be set - pick an existing tab or a new one`
			);
		}
	} else {
		errors.push(`${prefix}: "command.mode" must be "shell" or "cli"`);
	}
}

/**
 * Validate an `auto_run` field, required when `action === 'autorun'`.
 *
 * `documents` carries the absolute paths captured when the run was scheduled.
 * It is validated as non-empty because an autorun subscription with nothing to
 * run is indistinguishable at fire time from a run that silently did nothing,
 * and the whole point of a scheduled Auto Run is that nobody is watching when
 * it fires.
 */
function validateAutoRunField(value: unknown, prefix: string, errors: string[]): void {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		errors.push(`${prefix}: "auto_run" is required and must be an object when action is "autorun"`);
		return;
	}
	const cfg = value as Record<string, unknown>;

	const docs = cfg.documents;
	if (!Array.isArray(docs) || docs.length === 0) {
		errors.push(`${prefix}: "auto_run.documents" is required and must be a non-empty array`);
	} else if (!docs.every((d: unknown) => typeof d === 'string' && d.trim().length > 0)) {
		errors.push(`${prefix}: "auto_run.documents" must contain only non-empty strings`);
	}

	const resets = cfg.reset_on_completion;
	if (resets !== undefined) {
		if (!Array.isArray(resets) || !resets.every((r: unknown) => typeof r === 'boolean')) {
			errors.push(
				`${prefix}: "auto_run.reset_on_completion" must be an array of booleans when provided`
			);
		} else if (Array.isArray(docs) && resets.length !== docs.length) {
			// Misaligned flags would silently reset the wrong document.
			errors.push(
				`${prefix}: "auto_run.reset_on_completion" must have one entry per "auto_run.documents" entry`
			);
		}
	}

	for (const key of ['prompt', 'model', 'effort'] as const) {
		if (cfg[key] !== undefined && typeof cfg[key] !== 'string') {
			errors.push(`${prefix}: "auto_run.${key}" must be a string when provided`);
		}
	}

	// Refused, not dropped: a run that silently lost its target would run on
	// the agent's own model, which may be a paid provider the author avoided.
	if (cfg.run_on !== undefined) {
		const runOn = parseRunOnTarget(cfg.run_on);
		if (!runOn.ok) errors.push(`${prefix}: "auto_run.run_on": ${runOn.error}`);
	}

	for (const key of ['loop_enabled', 'ignore_model_hints', 'auto_resume_on_error'] as const) {
		if (cfg[key] !== undefined && typeof cfg[key] !== 'boolean') {
			errors.push(`${prefix}: "auto_run.${key}" must be a boolean when provided`);
		}
	}

	// Rejected rather than defaulted: a typo here would silently run a
	// per-document schedule one task at a time, with nobody watching.
	if (
		cfg.task_selection_mode !== undefined &&
		cfg.task_selection_mode !== 'task' &&
		cfg.task_selection_mode !== 'document'
	) {
		errors.push(
			`${prefix}: "auto_run.task_selection_mode" must be "task" or "document" when provided`
		);
	}

	if (cfg.max_loops !== undefined) {
		if (
			typeof cfg.max_loops !== 'number' ||
			!Number.isInteger(cfg.max_loops) ||
			cfg.max_loops < 1
		) {
			errors.push(`${prefix}: "auto_run.max_loops" must be a positive integer when provided`);
		}
	}

	for (const key of ['auto_resume_after_min', 'max_auto_resumes'] as const) {
		if (cfg[key] !== undefined && (typeof cfg[key] !== 'number' || !Number.isFinite(cfg[key]))) {
			errors.push(`${prefix}: "auto_run.${key}" must be a number when provided`);
		}
	}

	if (cfg.worktree !== undefined) {
		const worktree = parseCueAutoRunWorktree(cfg.worktree);
		if (!worktree.ok) errors.push(`${prefix}: "auto_run.worktree" ${worktree.error}`);
	}
}

/**
 * Validate a single subscription. Returns errors specific to this subscription
 * (with the supplied `prefix` prepended). Used both by the strict whole-config
 * validator and the lenient per-subscription partitioner used by the loader.
 *
 * Note: name-uniqueness is a cross-subscription concern and lives in the caller.
 */
export const MAX_FAN_OUT_BREADTH = 25;
export const SOFT_WARN_FAN_OUT_BREADTH = 5;
export const SUB_NAME_FORBIDDEN_REGEX = /[:\r\n\u0000-\u001f\u007f]/;
export const MAX_SUB_NAME_LENGTH = 128;

export interface ValidateCueConfigOptions {
	/** Explicit Tier 1 flex opt-in permitting sub-minute `interval_minutes` down to 0.25 (15s). */
	allowSubMinuteHeartbeat?: boolean;
}

export function validateSubscription(
	sub: unknown,
	prefix: string,
	options: ValidateCueConfigOptions = {}
): string[] {
	const errors: string[] = [];

	if (!sub || typeof sub !== 'object') {
		errors.push(`${prefix}: must be an object`);
		return errors;
	}

	const subRecord = sub as Record<string, unknown>;

	const normalized =
		subRecord.name && typeof subRecord.name === 'string' ? String(subRecord.name).trim() : '';
	if (!normalized) {
		errors.push(`${prefix}: "name" is required and must be a non-empty string`);
	} else if (SUB_NAME_FORBIDDEN_REGEX.test(normalized)) {
		errors.push(
			`${prefix}: "name" must not contain ":" or control characters (cue.floor.sub-name-identity)`
		);
	} else if (normalized.length > MAX_SUB_NAME_LENGTH) {
		errors.push(`${prefix}: "name" must be at most ${MAX_SUB_NAME_LENGTH} characters`);
	}

	if (!subRecord.event || typeof subRecord.event !== 'string') {
		errors.push(`${prefix}: "event" is required and must be a string`);
	}

	if (subRecord.prompt !== undefined && typeof subRecord.prompt !== 'string') {
		errors.push(`${prefix}: "prompt" must be a string when provided`);
	}
	if (subRecord.prompt_file !== undefined && typeof subRecord.prompt_file !== 'string') {
		errors.push(`${prefix}: "prompt_file" must be a string when provided`);
	}

	const action = subRecord.action;
	if (
		action !== undefined &&
		action !== 'prompt' &&
		action !== 'command' &&
		action !== 'notify' &&
		action !== 'autorun'
	) {
		errors.push(
			`${prefix}: "action" must be "prompt", "command", "notify", or "autorun" when provided`
		);
	}

	if (
		subRecord.shell_arg_mode !== undefined &&
		(typeof subRecord.shell_arg_mode !== 'string' ||
			!(CUE_SHELL_ARG_MODES as readonly string[]).includes(subRecord.shell_arg_mode))
	) {
		errors.push(`${prefix}: "shell_arg_mode" must be one of: ${CUE_SHELL_ARG_MODES.join(', ')}`);
	}

	const isCommand = action === 'command';
	const isNotify = action === 'notify';
	const isAutoRun = action === 'autorun';

	if (isCommand) {
		validateCommandField(subRecord.command, prefix, errors);
		// Fan-out targets sessions, not subscriptions - combining it with
		// `action: command` would execute the command once per target session,
		// which is never the user's intent (the pipeline editor already blocks
		// this; this guard catches hand-edited YAML).
		if (Array.isArray(subRecord.fan_out) && subRecord.fan_out.length > 0) {
			errors.push(`${prefix}: "fan_out" is not supported when action is "command"`);
		}
	} else if (isNotify) {
		// Notify is a toast surfaced through the owning agent - no prompt, no
		// command, no fan-out. The toast body comes from `notify.message`
		// (with fallback chain handled by the notify executor).
		if (
			!subRecord.notify ||
			typeof subRecord.notify !== 'object' ||
			Array.isArray(subRecord.notify)
		) {
			errors.push(`${prefix}: "notify" is required and must be an object when action is "notify"`);
		} else {
			const notify = subRecord.notify as Record<string, unknown>;
			if (notify.message !== undefined && typeof notify.message !== 'string') {
				errors.push(`${prefix}: "notify.message" must be a string when provided`);
			}
			if (notify.sticky !== undefined && typeof notify.sticky !== 'boolean') {
				errors.push(`${prefix}: "notify.sticky" must be a boolean when provided`);
			}
		}
		if (typeof subRecord.agent_id !== 'string' || subRecord.agent_id.trim().length === 0) {
			errors.push(
				`${prefix}: "agent_id" is required and must be a non-empty string when action is "notify"`
			);
		}
		if (subRecord.command !== undefined) {
			errors.push(`${prefix}: "command" is not supported when action is "notify"`);
		}
		if (Array.isArray(subRecord.fan_out) && subRecord.fan_out.length > 0) {
			errors.push(`${prefix}: "fan_out" is not supported when action is "notify"`);
		}
	} else if (isAutoRun) {
		// Autorun launches an Auto Run in the owning agent - no prompt, no
		// command, no fan-out. The document set travels with the subscription
		// so the run is pinned to what the user picked when they scheduled it.
		validateAutoRunField(subRecord.auto_run, prefix, errors);
		if (typeof subRecord.agent_id !== 'string' || subRecord.agent_id.trim().length === 0) {
			errors.push(
				`${prefix}: "agent_id" is required and must be a non-empty string when action is "autorun"`
			);
		}
		if (subRecord.command !== undefined) {
			errors.push(`${prefix}: "command" is not supported when action is "autorun"`);
		}
		// One Auto Run belongs to one agent: fanning it out would launch the
		// same document set concurrently in several agents against the same
		// working tree.
		if (Array.isArray(subRecord.fan_out) && subRecord.fan_out.length > 0) {
			errors.push(`${prefix}: "fan_out" is not supported when action is "autorun"`);
		}
	} else {
		// `fan_out_ids` is the rename-stable id mirror of `fan_out`. When
		// present it must be a string array of the same length so the
		// dispatcher can look up `fan_out_ids[i]` for each `fan_out[i]`.
		if (subRecord.fan_out_ids !== undefined) {
			if (
				!Array.isArray(subRecord.fan_out_ids) ||
				!subRecord.fan_out_ids.every((v: unknown) => typeof v === 'string')
			) {
				errors.push(`${prefix}: "fan_out_ids" must be an array of strings when provided`);
			} else if (
				Array.isArray(subRecord.fan_out) &&
				subRecord.fan_out_ids.length !== subRecord.fan_out.length
			) {
				errors.push(
					`${prefix}: "fan_out_ids" length (${subRecord.fan_out_ids.length}) must match "fan_out" length (${subRecord.fan_out.length})`
				);
			}
		}
		const hasPrompt = typeof subRecord.prompt === 'string';
		const hasPromptFile = typeof subRecord.prompt_file === 'string';
		// A fan-out subscription can carry its prompts per-target via
		// `fan_out_prompt_files` (file references, preferred) or
		// `fan_out_prompts` (legacy inline array). Either satisfies the "prompt
		// required" check even when the shared `prompt` / `prompt_file` fields
		// are absent - otherwise the loader's lenient partition rejects the
		// subscription and the whole pipeline disappears from the UI on save.
		//
		// If either field is *present* we validate its elements strictly and
		// surface an explicit error on malformed entries - rather than silently
		// treating a malformed array as "absent" and letting dispatch fall
		// through to the shared prompt with no indication anything's wrong.
		let hasFanOutPromptFiles = false;
		if (subRecord.fan_out_prompt_files !== undefined) {
			if (!Array.isArray(subRecord.fan_out_prompt_files)) {
				errors.push(`${prefix}: "fan_out_prompt_files" must be an array of strings when provided`);
			} else if (!subRecord.fan_out_prompt_files.every((v: unknown) => typeof v === 'string')) {
				errors.push(`${prefix}: "fan_out_prompt_files" must contain only strings`);
			} else if (subRecord.fan_out_prompt_files.length > 0) {
				hasFanOutPromptFiles = true;
			}
		}
		let hasFanOutPrompts = false;
		if (subRecord.fan_out_prompts !== undefined) {
			if (!Array.isArray(subRecord.fan_out_prompts)) {
				errors.push(`${prefix}: "fan_out_prompts" must be an array of strings when provided`);
			} else if (!subRecord.fan_out_prompts.every((v: unknown) => typeof v === 'string')) {
				errors.push(`${prefix}: "fan_out_prompts" must contain only strings`);
			} else if (subRecord.fan_out_prompts.length > 0) {
				hasFanOutPrompts = true;
			}
		}
		if (!hasPrompt && !hasPromptFile && !hasFanOutPromptFiles && !hasFanOutPrompts) {
			errors.push(
				`${prefix}: "prompt", "prompt_file", "fan_out_prompt_files", or "fan_out_prompts" is required`
			);
		}
	}

	if (Array.isArray(subRecord.fan_out) && subRecord.fan_out.length > MAX_FAN_OUT_BREADTH) {
		errors.push(
			`${prefix}: "fan_out" breadth (${subRecord.fan_out.length}) exceeds maximum allowed (${MAX_FAN_OUT_BREADTH})`
		);
	}

	const payloadLimitKeys = [
		['max_output_chars', CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.source_output_max_chars],
		['source_output_max_chars', CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.source_output_max_chars],
		['webhook_body_max_chars', CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.webhook_body_max_chars],
		['cli_send_timeout_ms', CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.cli_send_timeout_ms],
		['debounce_ms', CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.file_debounce_ms],
		['file_debounce_ms', CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.file_debounce_ms],
	] as const;
	for (const [key, bounds] of payloadLimitKeys) {
		const raw = subRecord[key];
		if (raw !== undefined && !isIntegerWithin(raw, bounds)) {
			errors.push(`${prefix}: "${key}" must be an integer between ${boundsRange(bounds)}`);
		}
	}
	if (subRecord.watch_ignore !== undefined) {
		if (
			!Array.isArray(subRecord.watch_ignore) ||
			!subRecord.watch_ignore.every((v: unknown) => typeof v === 'string' && v.trim().length > 0)
		) {
			errors.push(`${prefix}: "watch_ignore" must be an array of non-empty strings when provided`);
		}
	}
	if (
		subRecord.allow_self_retrigger !== undefined &&
		typeof subRecord.allow_self_retrigger !== 'boolean'
	) {
		errors.push(`${prefix}: "allow_self_retrigger" must be a boolean when provided`);
	}
	if (subRecord.max_runs_per_hour !== undefined) {
		const raw = subRecord.max_runs_per_hour;
		if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > 10_000) {
			errors.push(`${prefix}: "max_runs_per_hour" must be an integer between 1 and 10000`);
		}
	}

	validateEventSpecificFields(subRecord, prefix, errors, options);
	validateTurnSettings(subRecord, prefix, errors);

	if (subRecord.fan_in_timeout_minutes !== undefined) {
		// The policy's `fan_in_timeout_minutes` bounds. A value of `0` makes
		// `cue-fan-in-tracker` expire every fan-in immediately on arrival of
		// the first source, so the pipeline appears to do nothing.
		const fanInBounds = CUE_PAYLOAD_AND_DEBOUNCE_BOUNDS.fan_in_timeout_minutes;
		if (!isIntegerWithin(subRecord.fan_in_timeout_minutes, fanInBounds)) {
			errors.push(
				`${prefix}: "fan_in_timeout_minutes" must be a positive integer between ${boundsRange(fanInBounds)}`
			);
		}
	}

	if (subRecord.gate !== undefined) {
		if (typeof subRecord.gate !== 'string' || subRecord.gate.trim().length === 0) {
			errors.push(
				`${prefix}: "gate" must be a non-empty string (a condition the event must meet, in plain language)`
			);
		} else if (subRecord.gate.length > CUE_GATE_MAX_CONDITION_LENGTH) {
			errors.push(
				`${prefix}: "gate" must be at most ${CUE_GATE_MAX_CONDITION_LENGTH} characters (one sentence is enough)`
			);
		}
	}
	if (subRecord.gate_on_unavailable !== undefined) {
		if (
			typeof subRecord.gate_on_unavailable !== 'string' ||
			!(CUE_GATE_ON_UNAVAILABLE as readonly string[]).includes(subRecord.gate_on_unavailable)
		) {
			errors.push(
				`${prefix}: "gate_on_unavailable" must be one of: ${CUE_GATE_ON_UNAVAILABLE.join(', ')} (what a gate does when its model cannot answer; omitted = run)`
			);
		}
	}

	if (subRecord.screen_injection !== undefined && typeof subRecord.screen_injection !== 'boolean') {
		errors.push(
			`${prefix}: "screen_injection" must be true or false (omitted = screen shell commands that use untrusted text)`
		);
	}
	if (
		subRecord.injection_threshold !== undefined &&
		cueInjectionThresholdProblem(subRecord.injection_threshold) !== null
	) {
		errors.push(
			`${prefix}: "injection_threshold" must be a number above 0 and at most 1 (omitted = ${DEFAULT_CUE_INJECTION_THRESHOLD})`
		);
	}

	if (subRecord.on_battery !== undefined) {
		if (!parseCueOnBattery(subRecord.on_battery)) {
			errors.push(
				`${prefix}: "on_battery" must be one of: ${CUE_ON_BATTERY.join(', ')} (omitted = follow the Save battery setting)`
			);
		} else if (typeof subRecord.event === 'string' && !cueEventCanHoldOnBattery(subRecord.event)) {
			errors.push(
				`${prefix}: "on_battery" is not supported on "${subRecord.event}", which never waits for power`
			);
		}
	}

	if (subRecord.filter !== undefined) {
		if (
			typeof subRecord.filter !== 'object' ||
			subRecord.filter === null ||
			Array.isArray(subRecord.filter)
		) {
			errors.push(`${prefix}: "filter" must be a plain object`);
		} else {
			for (const [filterKey, filterVal] of Object.entries(
				subRecord.filter as Record<string, unknown>
			)) {
				if (
					typeof filterVal !== 'string' &&
					typeof filterVal !== 'number' &&
					typeof filterVal !== 'boolean'
				) {
					errors.push(
						`${prefix}: filter key "${filterKey}" must be a string, number, or boolean (got ${typeof filterVal})`
					);
				}
			}
		}
	}

	return errors;
}

/**
 * `tier` / `model` / `effort` pick the model an agent run uses. A typo here is
 * an error rather than a silent fallback: the run would otherwise happen on
 * the agent's default model while the YAML claims the top tier.
 */
function validateTurnSettings(
	subRecord: Record<string, unknown>,
	prefix: string,
	errors: string[]
): void {
	const levels = TIER_LEVELS.join(', ');
	if (subRecord.tier !== undefined && !asTierLevel(subRecord.tier)) {
		errors.push(`${prefix}: "tier" must be one of: ${levels}`);
	}
	if (subRecord.effort !== undefined && !asTierLevel(subRecord.effort)) {
		errors.push(`${prefix}: "effort" must be one of: ${levels}`);
	}
	if (
		subRecord.model !== undefined &&
		(typeof subRecord.model !== 'string' || subRecord.model.trim().length === 0)
	) {
		errors.push(`${prefix}: "model" must be a non-empty string when provided`);
	}
	if (subRecord.tier !== undefined && subRecord.model !== undefined) {
		errors.push(`${prefix}: set "tier" or "model", not both`);
	}
	const hasAny =
		subRecord.tier !== undefined || subRecord.model !== undefined || subRecord.effort !== undefined;
	if (hasAny && (subRecord.action === 'command' || subRecord.action === 'notify')) {
		errors.push(
			`${prefix}: "tier", "model", and "effort" apply to agent runs and are not supported when action is "${subRecord.action}"`
		);
	}
}

function validateEventSpecificFields(
	sub: Record<string, unknown>,
	prefix: string,
	errors: string[],
	options: ValidateCueConfigOptions = {}
): void {
	const event = sub.event as string;
	if (event === 'plugin.event') {
		try {
			parseCuePluginSource(sub.plugin);
		} catch {
			errors.push(`${prefix}: exact plugin source is required`);
		}
		if (Array.isArray(sub.fan_out) && sub.fan_out.length > 0)
			errors.push(`${prefix}: "fan_out" is not supported for plugin.event subscriptions`);
	} else if (event === 'time.heartbeat') {
		const minInterval = options.allowSubMinuteHeartbeat
			? CUE_HEARTBEAT_INTERVAL_BOUNDS.minAllowed
			: 1;
		const maxInterval = CUE_HEARTBEAT_INTERVAL_BOUNDS.maxAllowed;
		const validNumber =
			typeof sub.interval_minutes === 'number' &&
			Number.isFinite(sub.interval_minutes) &&
			sub.interval_minutes >= minInterval &&
			sub.interval_minutes <= maxInterval;
		const validGranularity =
			options.allowSubMinuteHeartbeat || Number.isInteger(sub.interval_minutes);
		if (!validNumber || !validGranularity) {
			errors.push(
				options.allowSubMinuteHeartbeat
					? `${prefix}: "interval_minutes" must be a finite number between ${minInterval} and ${maxInterval} for time.heartbeat events`
					: `${prefix}: "interval_minutes" is required and must be an integer between ${minInterval} and ${maxInterval} (7 days) for time.heartbeat events`
			);
		}
	} else if (event === 'time.scheduled') {
		if (!Array.isArray(sub.schedule_times) || sub.schedule_times.length === 0) {
			errors.push(
				`${prefix}: "schedule_times" is required and must be a non-empty array of time strings (e.g. ["09:00", "17:00"]) for time.scheduled events`
			);
		} else {
			// Accept both `H:MM` and `HH:MM`. The normalizer pads to two-digit
			// hours so downstream string comparisons (e.g. the scheduled trigger
			// source's `times.includes(currentTime)` check) match regardless of
			// what the user typed in the UI.
			const timeRegex = /^\d{1,2}:\d{2}$/;
			for (const time of sub.schedule_times as string[]) {
				if (typeof time !== 'string' || !timeRegex.test(time)) {
					errors.push(`${prefix}: schedule_times value "${time}" must be in HH:MM format`);
				} else {
					const [hours, minutes] = time.split(':').map(Number);
					if (hours < 0 || hours > 23 || minutes < 0 || minutes > 59) {
						errors.push(
							`${prefix}: schedule_times value "${time}" has invalid hour (0-23) or minute (0-59)`
						);
					}
				}
			}
		}
		if (sub.schedule_days !== undefined) {
			if (!Array.isArray(sub.schedule_days)) {
				errors.push(
					`${prefix}: "schedule_days" must be an array of day names (mon, tue, wed, thu, fri, sat, sun)`
				);
			} else {
				for (const day of sub.schedule_days as string[]) {
					if (!CUE_SCHEDULE_DAYS.includes(day as CueScheduleDay)) {
						errors.push(
							`${prefix}: schedule_days value "${day}" must be one of: ${CUE_SCHEDULE_DAYS.join(', ')}`
						);
					}
				}
			}
		}
	} else if (event === 'time.once') {
		// One-shot scheduled fire. `fire_at` must be a canonical ISO-8601
		// timestamp WITH a timezone - naive local times produce surprising
		// behavior across DST boundaries and SSH-spawned remote runs. We match a
		// strict subset rather than trusting `Date.parse`, whose acceptance of
		// non-canonical strings (e.g. a space instead of `T`) is engine-dependent:
		// ECMAScript only guarantees the Date Time String Format.
		const fireAtBody = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?/;
		const fireAtWithTz =
			/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:?\d{2})$/;
		if (
			typeof sub.fire_at !== 'string' ||
			!fireAtBody.test(sub.fire_at) ||
			!Number.isFinite(Date.parse(sub.fire_at))
		) {
			errors.push(
				`${prefix}: fire_at is required for time.once events and must be an ISO-8601 timestamp with timezone (e.g. "2026-05-22T14:30:00-05:00")`
			);
		} else if (!fireAtWithTz.test(sub.fire_at)) {
			errors.push(
				`${prefix}: fire_at must include a timezone offset (Z, ±HH:MM, or ±HHMM) - naive local times produce surprising behavior across DST/SSH boundaries`
			);
		}
		if (sub.grace_minutes !== undefined) {
			if (
				typeof sub.grace_minutes !== 'number' ||
				!Number.isFinite(sub.grace_minutes) ||
				!Number.isInteger(sub.grace_minutes) ||
				sub.grace_minutes < 0 ||
				sub.grace_minutes > 10080
			) {
				errors.push(
					`${prefix}: "grace_minutes" must be a non-negative integer no greater than 10080 (7 days) for time.once events`
				);
			}
		}
		if (
			sub.self_destruct_on_failure !== undefined &&
			typeof sub.self_destruct_on_failure !== 'boolean'
		) {
			errors.push(
				`${prefix}: "self_destruct_on_failure" must be a boolean when provided for time.once events`
			);
		}
		// `time.once` always runs as a specific agent (notify toast or one-shot
		// prompt for that agent). Override the looser rule on other events.
		if (typeof sub.agent_id !== 'string' || sub.agent_id.trim().length === 0) {
			errors.push(
				`${prefix}: "agent_id" is required and must be a non-empty string for time.once events`
			);
		}
	} else if (event === 'file.changed') {
		if (!sub.watch || typeof sub.watch !== 'string') {
			errors.push(
				`${prefix}: "watch" is required and must be a non-empty string for file.changed events`
			);
		} else {
			validateGlobPattern(sub.watch as string, prefix, errors);
		}
	} else if (event === 'agent.completed') {
		if (!sub.source_session) {
			errors.push(`${prefix}: "source_session" is required for agent.completed events`);
		} else if (typeof sub.source_session !== 'string' && !Array.isArray(sub.source_session)) {
			errors.push(
				`${prefix}: "source_session" must be a string or array of strings for agent.completed events`
			);
		} else if (typeof sub.source_session === 'string' && sub.source_session.trim().length === 0) {
			errors.push(
				`${prefix}: "source_session" must be a non-empty string or non-empty array of non-empty strings for agent.completed events`
			);
		} else if (Array.isArray(sub.source_session)) {
			if (sub.source_session.length === 0) {
				errors.push(
					`${prefix}: "source_session" must be a non-empty string or non-empty array of non-empty strings for agent.completed events`
				);
			} else if (
				sub.source_session.some(
					(source) => typeof source !== 'string' || source.trim().length === 0
				)
			) {
				errors.push(
					`${prefix}: "source_session" must be a non-empty string or non-empty array of non-empty strings for agent.completed events`
				);
			}
		}
		// `source_sub` narrows chain matching by the upstream subscription's
		// `triggeredBy` value. Optional - when absent the chain matches any
		// run in the source session(s). When present, reject non-string or
		// empty values so a malformed YAML entry can't silently disable the
		// self-loop filter and re-introduce the re-trigger class of bugs.
		if (sub.source_sub !== undefined) {
			if (typeof sub.source_sub === 'string') {
				if (sub.source_sub.trim().length === 0) {
					errors.push(`${prefix}: "source_sub" must be a non-empty string when provided`);
				}
			} else if (Array.isArray(sub.source_sub)) {
				if (sub.source_sub.length === 0) {
					errors.push(`${prefix}: "source_sub" must be a non-empty array when provided`);
				} else if (
					sub.source_sub.some((name) => typeof name !== 'string' || name.trim().length === 0)
				) {
					errors.push(
						`${prefix}: "source_sub" array must contain only non-empty strings when provided`
					);
				}
			} else {
				errors.push(`${prefix}: "source_sub" must be a string or array of strings when provided`);
			}
		}
		// Command-chain links must carry explicit upstream subscription identity.
		// Without source_sub, YAML->graph reconstruction has to guess by session
		// name and can collapse Command->Agent into Agent->Agent when both share
		// an owning session.
		if (sub.action === 'command' && sub.source_sub === undefined) {
			errors.push(
				`${prefix}: "source_sub" is required for agent.completed subscriptions when action is "command"`
			);
		}
		// For fan-in chains, source_sub should align positionally with
		// source_session so each upstream source maps to its exact upstream sub.
		// Skip when either side is null/undefined - the required-field check
		// above already errored on absent source_session, and re-emitting a
		// misleading "must be a string when source_session is a string" here
		// just adds noise. `!= null` intentionally treats `null` and `undefined`
		// the same: a YAML `source_session: ~` or `source_session: null` parses
		// to null but is semantically the same "absent" case.
		const sourceSession = sub.source_session;
		const sourceSub = sub.source_sub;
		if (sourceSession != null && sourceSub != null) {
			const sourceSessionIsArray = Array.isArray(sourceSession);
			const sourceSubIsArray = Array.isArray(sourceSub);
			if (sourceSessionIsArray && sourceSubIsArray) {
				if (sourceSession.length !== sourceSub.length) {
					errors.push(
						`${prefix}: "source_sub" length (${sourceSub.length}) must match "source_session" length (${sourceSession.length})`
					);
				}
			} else if (sourceSessionIsArray && typeof sourceSub === 'string') {
				errors.push(`${prefix}: "source_sub" must be an array when "source_session" is an array`);
			} else if (!sourceSessionIsArray && sourceSubIsArray) {
				errors.push(`${prefix}: "source_sub" must be a string when "source_session" is a string`);
			}
		}
	} else if (event === 'autorun.completed') {
		// Which agent's Auto Run to wait for. Required: a subscription with no
		// source would fire on every Auto Run of every agent, its own included.
		const byName = agentListState(sub.source_session);
		const byId = agentListState(sub.source_session_ids);
		if (byName === 'absent' && byId === 'absent') {
			errors.push(
				`${prefix}: "source_session" (the name or id of the agent whose Auto Run to wait for) is required for autorun.completed events`
			);
		}
		if (byName === 'malformed') {
			errors.push(
				`${prefix}: "source_session" must be a non-empty string or non-empty array of non-empty strings for autorun.completed events`
			);
		}
		if (byId === 'malformed') {
			errors.push(
				`${prefix}: "source_session_ids" must be a non-empty string or non-empty array of non-empty strings for autorun.completed events`
			);
		}
	} else if (event === 'task.pending') {
		if (!sub.watch || typeof sub.watch !== 'string') {
			errors.push(
				`${prefix}: "watch" is required and must be a non-empty glob string for task.pending events`
			);
		} else {
			validateGlobPattern(sub.watch as string, prefix, errors);
		}
		if (sub.poll_minutes !== undefined) {
			if (
				typeof sub.poll_minutes !== 'number' ||
				!Number.isFinite(sub.poll_minutes) ||
				sub.poll_minutes < 1
			) {
				errors.push(`${prefix}: "poll_minutes" must be a number >= 1 for task.pending events`);
			}
		}
	} else if (event === 'github.label') {
		if (sub.repo !== undefined && typeof sub.repo !== 'string') {
			errors.push(`${prefix}: "repo" must be a string (e.g., "owner/repo") for ${event} events`);
		}
		if (sub.poll_minutes !== undefined) {
			if (
				typeof sub.poll_minutes !== 'number' ||
				!Number.isFinite(sub.poll_minutes) ||
				sub.poll_minutes < CUE_POLL_INTERVAL_BOUNDS.minAllowed ||
				sub.poll_minutes > CUE_POLL_INTERVAL_BOUNDS.maxAllowed
			) {
				errors.push(
					`${prefix}: "poll_minutes" must be a number between ${boundsRange(CUE_POLL_INTERVAL_BOUNDS)} for ${event} events`
				);
			}
		}
		if (sub.gh_label_target !== undefined) {
			if (
				typeof sub.gh_label_target !== 'string' ||
				!CUE_GITHUB_LABEL_TARGETS.includes(sub.gh_label_target as CueGitHubLabelTarget)
			) {
				errors.push(
					`${prefix}: "gh_label_target" must be one of: ${CUE_GITHUB_LABEL_TARGETS.join(', ')}`
				);
			}
		}
		if (sub.gh_labels !== undefined) {
			const labels = sub.gh_labels;
			const isStringList =
				Array.isArray(labels) && labels.every((entry: unknown) => typeof entry === 'string');
			if (typeof labels !== 'string' && !isStringList) {
				errors.push(
					`${prefix}: "gh_labels" must be a string or an array of strings (omit it to fire on any label)`
				);
			}
		}
		if (sub.gh_state !== undefined) {
			if (
				typeof sub.gh_state !== 'string' ||
				!CUE_GITHUB_STATES.includes(sub.gh_state as CueGitHubState)
			) {
				errors.push(`${prefix}: "gh_state" must be one of: ${CUE_GITHUB_STATES.join(', ')}`);
			}
			if (sub.gh_state === 'merged' && sub.gh_label_target === 'issue') {
				errors.push(
					`${prefix}: "gh_state" value "merged" cannot be combined with "gh_label_target: issue"`
				);
			}
		}
		// Optional: a GitHub trigger may also take webhook deliveries.
		if (sub.webhook !== undefined) {
			validateWebhookConfig(
				sub.webhook,
				typeof sub.name === 'string' ? sub.name : '',
				prefix,
				errors,
				event
			);
		}
	} else if (event === 'presence.return' || event === 'presence.leave') {
		if (sub.away_minutes !== undefined) {
			if (
				typeof sub.away_minutes !== 'number' ||
				!Number.isFinite(sub.away_minutes) ||
				sub.away_minutes < 1
			) {
				errors.push(`${prefix}: "away_minutes" must be a number >= 1 for ${event} events`);
			}
		}
		if (sub.settle_minutes !== undefined) {
			if (event === 'presence.leave') {
				errors.push(
					`${prefix}: "settle_minutes" only applies to presence.return events (a leave already waits "away_minutes")`
				);
			} else if (
				typeof sub.settle_minutes !== 'number' ||
				!Number.isFinite(sub.settle_minutes) ||
				sub.settle_minutes < 0
			) {
				errors.push(`${prefix}: "settle_minutes" must be a number >= 0 for presence.return events`);
			}
		}
	} else if (event === 'system.wake' || event === 'agent.idle') {
		const field = event === 'system.wake' ? 'min_sleep_minutes' : 'idle_minutes';
		const value = sub[field];
		if (
			value !== undefined &&
			(typeof value !== 'number' || !Number.isFinite(value) || value < 1)
		) {
			errors.push(`${prefix}: "${field}" must be a number >= 1 for ${event} events`);
		}
	} else if (event === 'github.pull_request' || event === 'github.issue') {
		if (sub.repo !== undefined && typeof sub.repo !== 'string') {
			errors.push(`${prefix}: "repo" must be a string (e.g., "owner/repo") for ${event} events`);
		}
		if (sub.poll_minutes !== undefined) {
			if (
				typeof sub.poll_minutes !== 'number' ||
				!Number.isFinite(sub.poll_minutes) ||
				sub.poll_minutes < CUE_POLL_INTERVAL_BOUNDS.minAllowed ||
				sub.poll_minutes > CUE_POLL_INTERVAL_BOUNDS.maxAllowed
			) {
				errors.push(
					`${prefix}: "poll_minutes" must be a number between ${boundsRange(CUE_POLL_INTERVAL_BOUNDS)} for ${event} events`
				);
			}
		}
		if (sub.gh_state !== undefined) {
			if (
				typeof sub.gh_state !== 'string' ||
				!CUE_GITHUB_STATES.includes(sub.gh_state as CueGitHubState)
			) {
				errors.push(`${prefix}: "gh_state" must be one of: ${CUE_GITHUB_STATES.join(', ')}`);
			}
			if (sub.gh_state === 'merged' && event === 'github.issue') {
				errors.push(
					`${prefix}: "gh_state" value "merged" is only valid for github.pull_request events`
				);
			}
		}
		if (sub.retrigger_on_comments !== undefined && typeof sub.retrigger_on_comments !== 'boolean') {
			errors.push(
				`${prefix}: "retrigger_on_comments" must be a boolean (true to re-fire on new activity, false or omitted to fire once per item)`
			);
		}
		if (sub.max_notifications !== undefined) {
			if (
				typeof sub.max_notifications !== 'number' ||
				!Number.isFinite(sub.max_notifications) ||
				!Number.isInteger(sub.max_notifications) ||
				sub.max_notifications < 0
			) {
				errors.push(
					`${prefix}: "max_notifications" must be a non-negative integer (0 = unlimited, omitted = default 10)`
				);
			}
		}
		// Optional: a GitHub trigger may also take webhook deliveries.
		if (sub.webhook !== undefined) {
			validateWebhookConfig(
				sub.webhook,
				typeof sub.name === 'string' ? sub.name : '',
				prefix,
				errors,
				event
			);
		}
	} else if (event === 'app.startup') {
		// No additional required fields for the startup trigger.
	} else if (event === 'cli.trigger') {
		// No additional required fields - triggered manually via maestro-cli.
	} else if (event === 'webhook.received') {
		validateWebhookConfig(
			sub.webhook,
			typeof sub.name === 'string' ? sub.name : '',
			prefix,
			errors,
			event
		);
	} else if (
		sub.event &&
		typeof sub.event === 'string' &&
		!CUE_EVENT_TYPES.includes(event as any)
	) {
		errors.push(
			`${prefix}: unknown event type "${event}". Valid types: ${CUE_EVENT_TYPES.join(', ')}`
		);
	}
}

/** How a subscription spells a list of agents (`source_session`, `source_session_ids`). */
function agentListState(value: unknown): 'absent' | 'ok' | 'malformed' {
	if (value === undefined || value === null) return 'absent';
	const isName = (entry: unknown) => typeof entry === 'string' && entry.trim().length > 0;
	if (typeof value === 'string') return isName(value) ? 'ok' : 'malformed';
	return Array.isArray(value) && value.length > 0 && value.every(isName) ? 'ok' : 'malformed';
}

/**
 * Validate the `webhook` block of a `webhook.received` subscription.
 *
 * A secret is mandatory, not optional-with-a-warning: an unauthenticated
 * webhook path is a remote trigger for an AI agent with the user's
 * credentials, so a config that omits one must fail loudly at load rather than
 * quietly start listening. `secret` and `secret_env` are mutually exclusive so
 * there is never ambiguity about which value is live.
 */
/** Minimum length for inline `webhook.secret` values (Tier 0 secret floor). */
export const MIN_WEBHOOK_SECRET_LENGTH = 16;

function validateWebhookConfig(
	rawWebhook: unknown,
	subName: string,
	prefix: string,
	errors: string[],
	event: string
): void {
	if (rawWebhook === undefined || rawWebhook === null) {
		errors.push(`${prefix}: "webhook" is required for ${event} events`);
		return;
	}
	if (typeof rawWebhook !== 'object' || Array.isArray(rawWebhook)) {
		errors.push(`${prefix}: "webhook" must be an object for ${event} events`);
		return;
	}

	const webhook = rawWebhook as Record<string, unknown>;
	for (const key of ['path', 'secret', 'secret_env', 'signature_header']) {
		if (webhook[key] !== undefined && typeof webhook[key] !== 'string') {
			errors.push(`${prefix}: "webhook.${key}" must be a string`);
		}
	}

	const hasSecret = typeof webhook.secret === 'string' && webhook.secret.trim().length > 0;
	const hasSecretEnv =
		typeof webhook.secret_env === 'string' && webhook.secret_env.trim().length > 0;
	if (!hasSecret && !hasSecretEnv) {
		errors.push(
			`${prefix}: "webhook.secret" or "webhook.secret_env" is required for ${event} events - an unauthenticated webhook would let any local process trigger this agent`
		);
	} else if (hasSecret && hasSecretEnv) {
		errors.push(
			`${prefix}: "webhook.secret" and "webhook.secret_env" are mutually exclusive - keep the value out of cue.yaml and use "webhook.secret_env"`
		);
	} else if (hasSecret && (webhook.secret as string).trim().length < MIN_WEBHOOK_SECRET_LENGTH) {
		errors.push(
			`${prefix}: "webhook.secret" must be at least ${MIN_WEBHOOK_SECRET_LENGTH} characters`
		);
	}

	// The path defaults to a slug of the subscription name, so a name made
	// entirely of punctuation with no explicit path yields no route at all.
	const rawPath = typeof webhook.path === 'string' ? webhook.path : subName;
	if (normalizeWebhookPath(rawPath) === '') {
		errors.push(
			`${prefix}: "webhook.path" must contain at least one letter or digit (it becomes the URL segment under /cue/)`
		);
	}
}

export interface ValidateSettingsOptions {
	/**
	 * When provided (loading an existing `cue.yaml` from disk), legacy
	 * out-of-range or unrecognized values for `circuit_breaker_cooldown_minutes`,
	 * `susfactor_fail_mode`, and `susfactor_max_chars` emit warnings here instead
	 * of failing config-level validation and disarming valid subscriptions.
	 * New edits omit this option so strict bounds stay enforced.
	 */
	legacyLoadWarnings?: string[];
}

/** Validates a settings block, including its shape and optional owner identifier. */
export function validateSettings(
	rawSettings: unknown,
	options?: ValidateSettingsOptions
): string[] {
	const errors: string[] = [];
	const legacyLoadWarnings = options?.legacyLoadWarnings;
	if (rawSettings === undefined) return errors;
	if (typeof rawSettings !== 'object' || rawSettings === null || Array.isArray(rawSettings)) {
		errors.push('"settings" must be an object');
		return errors;
	}
	const settings = rawSettings as Record<string, unknown>;
	if (settings.timeout_minutes !== undefined) {
		// `0`, negative, NaN, or Infinity all reach `cue-run-manager` as a ms
		// timeout - `0` aborts every run on dispatch, `Infinity` hangs forever.
		// The ceiling is the policy's (`cue.guard.timeout-minutes`). A file
		// saved before the ceiling dropped loads with a warning and runs at the
		// ceiling (the normalizer clamps) instead of losing every subscription.
		const raw = settings.timeout_minutes;
		const bounds = CUE_TIMEOUT_MINUTES_BOUNDS;
		if (!isIntegerWithin(raw, bounds)) {
			if (legacyLoadWarnings && typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
				legacyLoadWarnings.push(
					`"settings.timeout_minutes" (${raw}) exceeds the ${bounds.minAllowed}-${bounds.maxAllowed} range; clamping to ${bounds.maxAllowed} at runtime`
				);
			} else {
				errors.push(
					`"settings.timeout_minutes" must be a positive integer between ${boundsRange(bounds)}`
				);
			}
		}
	}
	if (settings.timeout_on_fail !== undefined) {
		if (settings.timeout_on_fail !== 'break' && settings.timeout_on_fail !== 'continue') {
			errors.push('"settings.timeout_on_fail" must be "break" or "continue"');
		}
	}
	if (settings.max_concurrent !== undefined) {
		if (!isIntegerWithin(settings.max_concurrent, CUE_MAX_CONCURRENT_BOUNDS)) {
			errors.push(
				`"settings.max_concurrent" must be a positive integer between ${boundsRange(CUE_MAX_CONCURRENT_BOUNDS)}`
			);
		}
	}
	if (settings.max_global_concurrent !== undefined) {
		if (!isIntegerWithin(settings.max_global_concurrent, CUE_GLOBAL_CONCURRENCY_BOUNDS)) {
			errors.push(
				`"settings.max_global_concurrent" must be a positive integer between ${boundsRange(CUE_GLOBAL_CONCURRENCY_BOUNDS)}`
			);
		}
	}
	if (settings.max_chain_depth !== undefined) {
		if (!isIntegerWithin(settings.max_chain_depth, CUE_CHAIN_DEPTH_BOUNDS)) {
			errors.push(
				`"settings.max_chain_depth" must be a positive integer between ${boundsRange(CUE_CHAIN_DEPTH_BOUNDS)}`
			);
		} else if (settings.max_chain_depth > 10 && settings.max_chain_runs === undefined) {
			errors.push(
				'"settings.max_chain_runs" is required when "settings.max_chain_depth" exceeds 10'
			);
		}
	}
	if (settings.max_chain_runs !== undefined) {
		if (!isIntegerWithin(settings.max_chain_runs, CUE_CHAIN_RUNS_BOUNDS)) {
			errors.push(
				`"settings.max_chain_runs" must be a positive integer between ${boundsRange(CUE_CHAIN_RUNS_BOUNDS)}`
			);
		}
	}
	if (settings.max_runs_per_hour !== undefined) {
		if (
			typeof settings.max_runs_per_hour !== 'number' ||
			!Number.isInteger(settings.max_runs_per_hour) ||
			settings.max_runs_per_hour < 1 ||
			settings.max_runs_per_hour > 10_000
		) {
			errors.push('"settings.max_runs_per_hour" must be a positive integer between 1 and 10000');
		}
	}
	if (settings.circuit_breaker_failures !== undefined) {
		if (
			typeof settings.circuit_breaker_failures !== 'number' ||
			!Number.isInteger(settings.circuit_breaker_failures) ||
			settings.circuit_breaker_failures < 1 ||
			settings.circuit_breaker_failures > 100
		) {
			errors.push(
				'"settings.circuit_breaker_failures" must be a positive integer between 1 and 100'
			);
		}
	}
	if (settings.circuit_breaker_cooldown_minutes !== undefined) {
		const rawCooldown = settings.circuit_breaker_cooldown_minutes;
		const cooldownBounds = CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS;
		const isPositiveInt =
			typeof rawCooldown === 'number' &&
			Number.isFinite(rawCooldown) &&
			Number.isInteger(rawCooldown) &&
			rawCooldown >= cooldownBounds.minAllowed;
		if (!isPositiveInt || rawCooldown > cooldownBounds.maxAllowed) {
			if (legacyLoadWarnings) {
				if (isPositiveInt && rawCooldown > cooldownBounds.maxAllowed) {
					legacyLoadWarnings.push(
						`"settings.circuit_breaker_cooldown_minutes" (${rawCooldown}) exceeds the ${cooldownBounds.minAllowed}-${cooldownBounds.maxAllowed} range; clamping to ${cooldownBounds.maxAllowed} at runtime`
					);
				} else {
					legacyLoadWarnings.push(
						`"settings.circuit_breaker_cooldown_minutes" (${JSON.stringify(rawCooldown)}) is invalid; ignoring and using the default cooldown`
					);
				}
			} else {
				errors.push(
					`"settings.circuit_breaker_cooldown_minutes" must be a positive integer between ${boundsRange(cooldownBounds)}`
				);
			}
		}
	}
	if (settings.max_cost_usd_per_day !== undefined) {
		if (
			typeof settings.max_cost_usd_per_day !== 'number' ||
			!Number.isFinite(settings.max_cost_usd_per_day) ||
			settings.max_cost_usd_per_day <= 0
		) {
			errors.push('"settings.max_cost_usd_per_day" must be a positive finite number');
		}
	}
	if (settings.max_tokens_per_day !== undefined) {
		if (
			typeof settings.max_tokens_per_day !== 'number' ||
			!Number.isInteger(settings.max_tokens_per_day) ||
			settings.max_tokens_per_day < 1_000
		) {
			errors.push('"settings.max_tokens_per_day" must be an integer >= 1000');
		}
	}
	if (settings.max_concurrent_commands !== undefined) {
		if (
			typeof settings.max_concurrent_commands !== 'number' ||
			!Number.isInteger(settings.max_concurrent_commands) ||
			settings.max_concurrent_commands < 0 ||
			settings.max_concurrent_commands > MAX_CUE_CONCURRENT_COMMANDS
		) {
			errors.push(
				`"settings.max_concurrent_commands" must be an integer between 0 and ${MAX_CUE_CONCURRENT_COMMANDS} (0 or unset shares the max_concurrent slots)`
			);
		}
	}
	if (settings.queue_size !== undefined) {
		// The ceiling is the policy's (`cue.guard.queue-size`); an older file
		// above it loads with a warning and the normalizer clamps it.
		const raw = settings.queue_size;
		const bounds = CUE_QUEUE_SIZE_BOUNDS;
		if (!isIntegerWithin(raw, bounds)) {
			if (legacyLoadWarnings && typeof raw === 'number' && Number.isInteger(raw) && raw > 0) {
				legacyLoadWarnings.push(
					`"settings.queue_size" (${raw}) exceeds the ${bounds.minAllowed}-${bounds.maxAllowed} range; clamping to ${bounds.maxAllowed} at runtime`
				);
			} else {
				errors.push(
					`"settings.queue_size" must be a non-negative integer between ${boundsRange(bounds)}`
				);
			}
		}
	}
	if (settings.susfactor_enabled !== undefined) {
		if (typeof settings.susfactor_enabled !== 'boolean') {
			errors.push('"settings.susfactor_enabled" must be a boolean');
		}
	}
	if (settings.susfactor_threshold !== undefined) {
		// 0 would block everything and anything above 1 is unreachable on the
		// endpoint's 0-1 scale, so both are configuration errors rather than
		// aggressive-but-valid tuning.
		if (
			typeof settings.susfactor_threshold !== 'number' ||
			!Number.isFinite(settings.susfactor_threshold) ||
			settings.susfactor_threshold <= 0 ||
			settings.susfactor_threshold > 1
		) {
			errors.push('"settings.susfactor_threshold" must be a number greater than 0 and at most 1');
		}
	}
	if (settings.susfactor_fail_mode !== undefined) {
		if (
			typeof settings.susfactor_fail_mode !== 'string' ||
			!(CUE_SUSFACTOR_FAIL_MODES as readonly string[]).includes(settings.susfactor_fail_mode)
		) {
			if (legacyLoadWarnings) {
				legacyLoadWarnings.push(
					`"settings.susfactor_fail_mode" (${JSON.stringify(settings.susfactor_fail_mode)}) is unrecognized; ignoring and retaining default screening behavior`
				);
			} else {
				errors.push(
					`"settings.susfactor_fail_mode" must be one of: ${CUE_SUSFACTOR_FAIL_MODES.join(', ')}`
				);
			}
		}
	}
	if (settings.susfactor_max_chars !== undefined) {
		// Accept any positive finite integer so existing cue.yaml files with
		// values above MAX_CONFIGURABLE_SCORED_CHARS keep loading (runtime clamps
		// them via resolveSusFactorMaxChars instead of disarming all subscriptions).
		if (
			typeof settings.susfactor_max_chars !== 'number' ||
			!Number.isFinite(settings.susfactor_max_chars) ||
			!Number.isInteger(settings.susfactor_max_chars) ||
			settings.susfactor_max_chars < 1
		) {
			if (legacyLoadWarnings) {
				legacyLoadWarnings.push(
					`"settings.susfactor_max_chars" (${JSON.stringify(settings.susfactor_max_chars)}) is invalid; ignoring and retaining default screening behavior`
				);
			} else {
				errors.push('"settings.susfactor_max_chars" must be a positive integer');
			}
		}
	}
	if (settings.failure_alert_threshold !== undefined) {
		if (
			typeof settings.failure_alert_threshold !== 'number' ||
			!Number.isInteger(settings.failure_alert_threshold) ||
			settings.failure_alert_threshold < 0 ||
			settings.failure_alert_threshold > MAX_CUE_FAILURE_ALERT_THRESHOLD
		) {
			errors.push(
				`"settings.failure_alert_threshold" must be an integer between 0 and ${MAX_CUE_FAILURE_ALERT_THRESHOLD} (0 turns the alert off)`
			);
		}
	}
	if (settings.owner_agent_id !== undefined) {
		if (typeof settings.owner_agent_id !== 'string' || settings.owner_agent_id.trim() === '') {
			errors.push('"settings.owner_agent_id" must be a non-empty string (agent id or name)');
		}
	}
	return errors;
}

/**
 * Static DFS cycle detection over `agent.completed` subscription chains
 * (`source_sub` and `source_session`/`fan_out` edges) (`F-05`).
 *
 * Returns human-readable cycle descriptions (empty array when acyclic).
 */
export function detectCueSubscriptionCycles(subscriptions: unknown[]): string[] {
	const subs = subscriptions.filter(
		(s): s is Record<string, unknown> => Boolean(s) && typeof s === 'object'
	);

	// 1. Direct subscription-name graph via `source_sub`.
	const subEdges = new Map<string, Set<string>>();
	for (const sub of subs) {
		const name = typeof sub.name === 'string' ? sub.name.trim() : '';
		if (!name || sub.event !== 'agent.completed') continue;
		const sources = Array.isArray(sub.source_sub)
			? sub.source_sub.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
			: typeof sub.source_sub === 'string' && sub.source_sub.trim().length > 0
				? [sub.source_sub.trim()]
				: [];
		for (const upstream of sources) {
			let targets = subEdges.get(upstream);
			if (!targets) {
				targets = new Set();
				subEdges.set(upstream, targets);
			}
			targets.add(name);
		}
	}

	// 2. Agent-level completion graph (`source_session` -> `agent_id` / `fan_out`).
	const agentEdges = new Map<string, Set<string>>();
	for (const sub of subs) {
		if (sub.event !== 'agent.completed') continue;
		// When `source_sub` narrows the edge, subscription-level cycle detection above is exact.
		if (sub.source_sub !== undefined) continue;
		const sources = Array.isArray(sub.source_session)
			? sub.source_session.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
			: typeof sub.source_session === 'string' && sub.source_session.trim().length > 0
				? [sub.source_session.trim()]
				: [];
		const targets: string[] = [];
		if (Array.isArray(sub.fan_out) && sub.fan_out.length > 0) {
			for (const t of sub.fan_out) {
				if (typeof t === 'string' && t.trim().length > 0) targets.push(t.trim());
			}
		} else if (typeof sub.agent_id === 'string' && sub.agent_id.trim().length > 0) {
			targets.push(sub.agent_id.trim());
		}
		for (const src of sources) {
			for (const dst of targets) {
				let set = agentEdges.get(src);
				if (!set) {
					set = new Set();
					agentEdges.set(src, set);
				}
				set.add(dst);
			}
		}
	}

	const cycles: string[] = [];
	const findCycles = (graph: Map<string, Set<string>>, label: string) => {
		const state = new Map<string, 0 | 1 | 2>();
		const stack: string[] = [];
		const seenCycleKeys = new Set<string>();

		const dfs = (node: string) => {
			state.set(node, 1);
			stack.push(node);
			for (const next of graph.get(node) ?? []) {
				const st = state.get(next) ?? 0;
				if (st === 1) {
					const idx = stack.indexOf(next);
					const cyclePath = [...stack.slice(idx), next];
					const key = `${label}:${cyclePath.join(' -> ')}`;
					if (!seenCycleKeys.has(key)) {
						seenCycleKeys.add(key);
						cycles.push(`Cycle detected in ${label}: ${cyclePath.join(' -> ')}`);
					}
				} else if (st === 0) {
					dfs(next);
				}
			}
			stack.pop();
			state.set(node, 2);
		};

		for (const node of graph.keys()) {
			if ((state.get(node) ?? 0) === 0) dfs(node);
		}
	};

	findCycles(subEdges, 'agent.completed source_sub chain');
	findCycles(agentEdges, 'agent.completed session chain');
	return cycles;
}

export function validateCueConfigDocument(
	config: unknown,
	options: ValidateCueConfigOptions = {}
): { valid: boolean; errors: string[]; warnings?: string[] } {
	const errors: string[] = [];
	const warnings: string[] = [];

	// null/undefined = comments-only or empty file → treat as valid empty config
	if (config === null || config === undefined) {
		return { valid: true, errors: [] };
	}

	if (typeof config !== 'object') {
		return { valid: false, errors: ['Config must be a non-null object'] };
	}

	const cfg = config as Record<string, unknown>;

	if (!Array.isArray(cfg.subscriptions)) {
		errors.push('Config must have a "subscriptions" array');
	} else {
		const seenNames = new Set<string>();
		for (let i = 0; i < cfg.subscriptions.length; i++) {
			const sub = cfg.subscriptions[i];
			const prefix = `subscriptions[${i}]`;
			errors.push(...validateSubscription(sub, prefix, options));

			if (sub && typeof sub === 'object') {
				const subRec = sub as Record<string, unknown>;
				const name = subRec.name;
				if (typeof name === 'string') {
					const normalized = name.trim();
					if (normalized) {
						if (seenNames.has(normalized)) {
							errors.push(`${prefix}: duplicate subscription name "${normalized}"`);
						}
						seenNames.add(normalized);
					}
				}
				if (
					Array.isArray(subRec.fan_out) &&
					subRec.fan_out.length > SOFT_WARN_FAN_OUT_BREADTH &&
					subRec.fan_out.length <= MAX_FAN_OUT_BREADTH
				) {
					warnings.push(
						`${prefix}: "fan_out" targets ${subRec.fan_out.length} agents (recommended <= ${SOFT_WARN_FAN_OUT_BREADTH})`
					);
				}
			}
		}
		warnings.push(...detectCueSubscriptionCycles(cfg.subscriptions));
	}

	errors.push(...validateSettings(cfg.settings));

	return {
		valid: errors.length === 0,
		errors,
		...(warnings.length > 0 ? { warnings } : {}),
	};
}

/**
 * Lenient partition for the loader: returns indices of subscriptions that
 * passed validation along with per-subscription errors for the failures, plus
 * any config-level errors (missing subscriptions array, bad settings).
 *
 * Used to load valid subs while logging warnings for broken ones - one bad
 * subscription must not block an entire project's Cue config (which can be
 * shared across multiple agents in the same project root).
 */
export interface PartitionedValidation {
	configErrors: string[];
	settingsWarnings: string[];
	validIndices: number[];
	subscriptionErrors: Array<{ index: number; errors: string[] }>;
}

export interface PartitionValidationOptions {
	/**
	 * When true (loading an existing `cue.yaml`), warn and fall back for legacy
	 * out-of-range cooldown or SusFactor values instead of invalidating the
	 * whole config and disarming valid subscriptions.
	 */
	lenientLegacySettings?: boolean;
}

export function partitionValidSubscriptions(
	config: unknown,
	options?: PartitionValidationOptions
): PartitionedValidation {
	const result: PartitionedValidation = {
		configErrors: [],
		settingsWarnings: [],
		validIndices: [],
		subscriptionErrors: [],
	};

	if (config === null || config === undefined) {
		// comments-only or empty file - no config errors, no subscriptions
		return result;
	}

	if (typeof config !== 'object') {
		result.configErrors.push('Config must be a non-null object');
		return result;
	}

	const cfg = config as Record<string, unknown>;

	if (!Array.isArray(cfg.subscriptions)) {
		result.configErrors.push('Config must have a "subscriptions" array');
		return result;
	}

	const seenNames = new Set<string>();
	for (let i = 0; i < cfg.subscriptions.length; i++) {
		const sub = cfg.subscriptions[i];
		const prefix = `subscriptions[${i}]`;
		const subErrors = validateSubscription(sub, prefix);

		// Cross-subscription: duplicate names. Mark the duplicate as broken.
		let dupeError: string | null = null;
		if (sub && typeof sub === 'object') {
			const name = (sub as Record<string, unknown>).name;
			if (typeof name === 'string') {
				const normalized = name.trim();
				if (normalized) {
					if (seenNames.has(normalized)) {
						dupeError = `${prefix}: duplicate subscription name "${normalized}" - skipped`;
					} else {
						seenNames.add(normalized);
					}
				}
			}
		}

		const allErrors = dupeError ? [...subErrors, dupeError] : subErrors;
		if (allErrors.length === 0) {
			result.validIndices.push(i);
		} else {
			result.subscriptionErrors.push({ index: i, errors: allErrors });
		}
	}

	result.configErrors.push(
		...validateSettings(
			cfg.settings,
			options?.lenientLegacySettings ? { legacyLoadWarnings: result.settingsWarnings } : undefined
		)
	);

	return result;
}
