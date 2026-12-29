import { parseCuePluginSource } from '../triggers/cue-plugin-trigger-source';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import {
	CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS,
	CUE_QUEUE_SIZE_BOUNDS,
	CUE_TIMEOUT_MINUTES_BOUNDS,
	type CueAction,
	type CueAutoRunConfig,
	type CueBoundaryPreset,
	type CueCommand,
	type CueConfig,
	type CueGateOnUnavailable,
	type CueGitHubLabelTarget,
	type CueGitHubState,
	type CueNotifyConfig,
	type CuePermissionMode,
	type CueScheduleDay,
	type CueSettings,
	type CueShellArgMode,
	type CueSubscription,
	type CueSusFactorFailMode,
	type CueWebhookConfig,
	CUE_GATE_ON_UNAVAILABLE,
	parseCueOnBattery,
	CUE_BOUNDARY_PRESETS,
	CUE_GITHUB_LABEL_TARGETS,
	CUE_GITHUB_STATES,
	CUE_PERMISSION_MODES,
	CUE_SCHEDULE_DAYS,
	CUE_SHELL_ARG_MODES,
	CUE_SUSFACTOR_FAIL_MODES,
	DEFAULT_CUE_SETTINGS,
	cueInjectionThresholdProblem,
	resolveCommandLaneCap,
	resolveFailureAlertThreshold,
} from '../../../shared/cue';
import { parseCueAutoRunWorktree } from '../../../shared/cue/autorun-worktree';
import { asTierLevel } from '../../../shared/modelTiers';
import { parseRunOnTarget } from '../../../shared/local-models/run-on';
import { isRecord } from '../../../shared/typeGuards';

export interface PromptSpec {
	inline?: string;
	file?: string;
}

export interface CueSubscriptionDocument extends CueSubscription {
	promptSpec: PromptSpec;
	outputPromptSpec?: PromptSpec;
}

export interface CueConfigDocument {
	subscriptions: CueSubscriptionDocument[];
	settings: CueSettings;
	no_ancestor_fallback?: boolean;
}

export function readContainedCuePromptFile(
	projectRoot: string,
	promptFile: string
): string | undefined {
	// Defense-in-depth path containment: the YAML that specifies `prompt_file`
	// is project-owned, but a typo or hand-edit of `../../etc/passwd` should not
	// cause an arbitrary host file to be slurped and later substituted into an
	// agent prompt. Mirror the write-side guard in `cue-config-repository.ts`.
	const normalizedRoot = path.resolve(projectRoot);
	const absPath = path.isAbsolute(promptFile)
		? path.resolve(promptFile)
		: path.resolve(normalizedRoot, promptFile);
	// Canonicalize both paths via realpath before the containment check. This
	// asks the OS for the true path and handles, in one shot: case-insensitive
	// filesystems (macOS APFS/HFS+, Windows NTFS), Unicode normalization
	// differences (NFC vs NFD), and symlinks that could otherwise escape the
	// root without tripping a lowercase `startsWith` guard. `path.relative`
	// returns '' when the paths are equal (treated as inside - reading the
	// root directory as a file will simply fail downstream), a `..`-prefixed
	// path for POSIX escapes, and an absolute path on Windows when `realPath`
	// lives on a different drive or UNC share (no common base) - so we reject
	// any absolute rel too.
	//
	// The project's own `.maestro` directory is a second trusted root. Two
	// agents can share one Cue config by symlinking `.maestro` to another
	// checkout; the YAML is read through that link, so its prompt files must be
	// too. Without this, every prompt_file resolved outside the root, the
	// subscriptions loaded with empty prompts, and the pipeline editor refused
	// to save ("agent X is missing a prompt").
	let canonicalPath: string;
	try {
		const realPath = fs.realpathSync.native(absPath);
		const trustedRoots = [normalizedRoot, path.join(normalizedRoot, '.maestro')];
		const contained = trustedRoots.some((root) => {
			let realRoot: string;
			try {
				realRoot = fs.realpathSync.native(root);
			} catch {
				return false;
			}
			const rel = path.relative(realRoot, realPath);
			return rel === '' || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== '..');
		});
		if (!contained) return undefined;
		canonicalPath = realPath;
	} catch {
		return undefined;
	}
	try {
		// Read the canonicalized path, not absPath. If `promptFile` was a symlink
		// that pointed inside the root at check time, reading `absPath` would
		// re-follow the symlink at read time - letting an attacker swap the
		// symlink's target between the check and the read. Reading `realPath`
		// pins us to the file we actually validated.
		return fs.readFileSync(canonicalPath, 'utf-8');
	} catch {
		return undefined;
	}
}

/**
 * Pad single-digit hours to `HH:MM`. The validator accepts `H:MM` for user
 * convenience, but the scheduled trigger source compares times as zero-padded
 * strings, so unpadded values would silently never match the wall clock.
 * Leaves anything that doesn't look like `H:MM` / `HH:MM` untouched (the
 * validator handles those).
 */
function padScheduleTime(time: string): string {
	const match = time.match(/^(\d{1,2}):(\d{2})$/);
	if (!match) return time;
	return `${match[1].padStart(2, '0')}:${match[2]}`;
}

/**
 * Normalize `gh_labels` into a trimmed, de-duplicated string array. A bare
 * string is accepted as a one-element list so hand-written YAML can say
 * `gh_labels: needs-review` without the sequence syntax. Returns undefined for
 * anything that yields no usable labels, which the poller reads as "any label".
 */
function normalizeGhLabels(value: unknown): string[] | undefined {
	const raw =
		typeof value === 'string'
			? [value]
			: Array.isArray(value)
				? value.filter((entry): entry is string => typeof entry === 'string')
				: [];
	const labels = Array.from(new Set(raw.map((entry) => entry.trim()).filter(Boolean)));
	return labels.length > 0 ? labels : undefined;
}

function normalizeFilter(
	filterValue: unknown
): Record<string, string | number | boolean> | undefined {
	if (!isRecord(filterValue)) {
		return undefined;
	}

	const filterObj: Record<string, string | number | boolean> = {};
	for (const [key, value] of Object.entries(filterValue)) {
		if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
			filterObj[key] = value;
			continue;
		}
		return undefined;
	}

	return filterObj;
}

/**
 * Read the `webhook` block off a raw YAML subscription.
 *
 * Every field is optional at this layer - the validator is what rejects a
 * `webhook.received` subscription with no secret. Returning a partially
 * populated object keeps the two concerns separate: the normalizer only
 * guarantees the shape, never the semantics.
 */
function normalizeWebhook(webhookValue: unknown): CueWebhookConfig | undefined {
	if (!isRecord(webhookValue)) {
		return undefined;
	}
	const raw = webhookValue;
	const readString = (key: string): string | undefined => {
		const value = raw[key];
		return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
	};

	return {
		path: readString('path'),
		secret: readString('secret'),
		secret_env: readString('secret_env'),
		signature_header: readString('signature_header'),
	};
}

/**
 * Read a `command` field from a raw YAML subscription. Returns the parsed
 * CueCommand or undefined if the field is missing or shaped incorrectly (the
 * validator will flag invalid shapes; we just don't surface garbage).
 */
function asShellArgMode(value: unknown): CueShellArgMode | undefined {
	return typeof value === 'string' && (CUE_SHELL_ARG_MODES as readonly string[]).includes(value)
		? (value as CueShellArgMode)
		: undefined;
}

function asPermissionMode(value: unknown): CuePermissionMode | undefined {
	return typeof value === 'string' && (CUE_PERMISSION_MODES as readonly string[]).includes(value)
		? (value as CuePermissionMode)
		: undefined;
}

function asBoundaryPreset(value: unknown): CueBoundaryPreset | undefined {
	return typeof value === 'string' && (CUE_BOUNDARY_PRESETS as readonly string[]).includes(value)
		? (value as CueBoundaryPreset)
		: undefined;
}

function asSusFactorFailMode(value: unknown): CueSusFactorFailMode | undefined {
	return typeof value === 'string' &&
		(CUE_SUSFACTOR_FAIL_MODES as readonly string[]).includes(value)
		? (value as CueSusFactorFailMode)
		: undefined;
}

function asPositiveInteger(value: unknown): number | undefined {
	return typeof value === 'number' &&
		Number.isFinite(value) &&
		Number.isInteger(value) &&
		value >= 1
		? value
		: undefined;
}

function asNonNegativeInteger(value: unknown): number | undefined {
	return typeof value === 'number' &&
		Number.isFinite(value) &&
		Number.isInteger(value) &&
		value >= 0
		? value
		: undefined;
}

function asPositiveFinite(value: unknown): number | undefined {
	return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

function asStringList(value: unknown): string[] | undefined {
	if (!Array.isArray(value) || !value.every((entry: unknown) => typeof entry === 'string')) {
		return undefined;
	}
	const cleaned = (value as string[]).map((entry) => entry.trim()).filter(Boolean);
	return cleaned.length > 0 ? cleaned : undefined;
}

function normalizeCommand(
	rawCommand: unknown,
	subscriptionShellArgMode?: CueShellArgMode
): CueCommand | undefined {
	if (!isRecord(rawCommand)) {
		return undefined;
	}
	const cmd = rawCommand;
	if (cmd.mode === 'shell' && typeof cmd.shell === 'string' && cmd.shell.trim().length > 0) {
		// Reject empty/whitespace-only shell strings here to match the
		// validator. Without this, a normalized `{ mode: 'shell', shell: '' }`
		// could reach the executor and fail with a generic "no shell command"
		// error after validation has already passed.
		const shellArgMode = subscriptionShellArgMode ?? asShellArgMode(cmd.shell_arg_mode);
		return {
			mode: 'shell',
			shell: cmd.shell,
			...(shellArgMode ? { shell_arg_mode: shellArgMode } : {}),
		};
	}
	if (cmd.mode === 'cli' && isRecord(cmd.cli)) {
		const cli = cmd.cli;
		if (cli.command === 'send' && typeof cli.target === 'string') {
			return {
				mode: 'cli',
				cli: {
					command: 'send',
					target: cli.target,
					message: typeof cli.message === 'string' ? cli.message : undefined,
					...(typeof cli.new_tab === 'boolean' ? { new_tab: cli.new_tab } : {}),
					...(typeof cli.tab === 'string' && cli.tab.trim().length > 0 ? { tab: cli.tab } : {}),
				},
			};
		}
	}
	return undefined;
}

function normalizeNotify(rawNotify: unknown): CueNotifyConfig | undefined {
	if (!isRecord(rawNotify)) {
		return undefined;
	}
	const raw = rawNotify;
	const result: CueNotifyConfig = {};
	if (typeof raw.message === 'string') {
		result.message = raw.message;
	}
	if (typeof raw.sticky === 'boolean') {
		result.sticky = raw.sticky;
	}
	return result;
}

function normalizeAutoRun(rawAutoRun: unknown): CueAutoRunConfig | undefined {
	if (!isRecord(rawAutoRun)) {
		return undefined;
	}
	const raw = rawAutoRun;
	const documents =
		Array.isArray(raw.documents) &&
		raw.documents.every((value: unknown) => typeof value === 'string')
			? (raw.documents as string[])
			: undefined;
	if (!documents || documents.length === 0) {
		// A document-less autorun has nothing to launch. Returning undefined lets
		// the validator report it as a config error rather than the engine firing
		// a no-op run that looks successful in the activity log.
		return undefined;
	}

	const result: CueAutoRunConfig = { documents };
	if (
		Array.isArray(raw.reset_on_completion) &&
		raw.reset_on_completion.every((value: unknown) => typeof value === 'boolean') &&
		raw.reset_on_completion.length === documents.length
	) {
		result.reset_on_completion = raw.reset_on_completion as boolean[];
	}
	if (typeof raw.prompt === 'string') result.prompt = raw.prompt;
	if (typeof raw.loop_enabled === 'boolean') result.loop_enabled = raw.loop_enabled;
	if (typeof raw.max_loops === 'number' && Number.isInteger(raw.max_loops) && raw.max_loops >= 1) {
		result.max_loops = raw.max_loops;
	}
	if (typeof raw.model === 'string') result.model = raw.model;
	if (typeof raw.effort === 'string') result.effort = raw.effort;
	if (raw.run_on !== undefined) {
		const runOn = parseRunOnTarget(raw.run_on);
		if (runOn.ok) result.run_on = runOn.target;
	}
	if (raw.task_selection_mode === 'task' || raw.task_selection_mode === 'document') {
		result.task_selection_mode = raw.task_selection_mode;
	}
	if (typeof raw.ignore_model_hints === 'boolean') {
		result.ignore_model_hints = raw.ignore_model_hints;
	}
	if (typeof raw.auto_resume_on_error === 'boolean') {
		result.auto_resume_on_error = raw.auto_resume_on_error;
	}
	// Bounds are applied where the policy is resolved (`resolveAutoResumePolicy`),
	// the same place every other door into a run is clamped.
	if (typeof raw.auto_resume_after_min === 'number' && Number.isFinite(raw.auto_resume_after_min)) {
		result.auto_resume_after_min = raw.auto_resume_after_min;
	}
	if (typeof raw.max_auto_resumes === 'number' && Number.isFinite(raw.max_auto_resumes)) {
		result.max_auto_resumes = raw.max_auto_resumes;
	}
	if (raw.worktree !== undefined) {
		const worktree = parseCueAutoRunWorktree(raw.worktree);
		// An unusable block makes the whole payload unusable: carrying on without
		// it would run the documents in the owning agent's own checkout. The
		// validator reports why.
		if (!worktree.ok) return undefined;
		result.worktree = worktree.value;
	}
	return result;
}

// Keep malformed sources visible to validation without aborting unrelated subscriptions.
function normalizePluginSource(value: unknown) {
	try {
		return parseCuePluginSource(value);
	} catch {
		return undefined;
	}
}

function normalizeSubscription(
	sub: Record<string, unknown>,
	projectRoot: string
): CueSubscriptionDocument {
	const promptSpec: PromptSpec = {
		inline: typeof sub.prompt === 'string' ? sub.prompt : undefined,
		file: typeof sub.prompt_file === 'string' ? sub.prompt_file : undefined,
	};

	const outputPromptSpec: PromptSpec | undefined =
		typeof sub.output_prompt === 'string' || typeof sub.output_prompt_file === 'string'
			? {
					inline: typeof sub.output_prompt === 'string' ? sub.output_prompt : undefined,
					file: typeof sub.output_prompt_file === 'string' ? sub.output_prompt_file : undefined,
				}
			: undefined;

	const action: CueAction | undefined =
		sub.action === 'command' ||
		sub.action === 'prompt' ||
		sub.action === 'notify' ||
		sub.action === 'autorun'
			? (sub.action as CueAction)
			: undefined;
	const shellArgMode = asShellArgMode(sub.shell_arg_mode);
	const command = normalizeCommand(sub.command, shellArgMode);
	const notify = normalizeNotify(sub.notify);
	const autoRun = normalizeAutoRun(sub.auto_run);

	const resolvedPrompt =
		promptSpec.inline ??
		(promptSpec.file ? (readContainedCuePromptFile(projectRoot, promptSpec.file) ?? '') : '');
	// For command actions, the dispatcher uses `prompt` only as a sentinel that
	// the subscription has work to do. Back-fill from the command spec so the
	// subscription isn't silently dropped by the "no prompt → skip" gate.
	const commandSentinel = command
		? command.mode === 'shell'
			? command.shell
			: command.cli.target
		: '';
	// Autorun carries its work in `auto_run`, not in `prompt`. Back-fill the
	// same way `command` does so the dispatcher's "no prompt -> skip" gate
	// can't silently drop a scheduled run, and so the activity log shows what
	// was launched instead of a blank row.
	const autoRunSentinel = autoRun ? autoRun.documents.join(', ') : '';
	const prompt =
		action === 'command' && !resolvedPrompt
			? commandSentinel
			: action === 'autorun' && !resolvedPrompt
				? autoRunSentinel
				: resolvedPrompt;
	const outputPrompt =
		outputPromptSpec?.inline ??
		(outputPromptSpec?.file
			? readContainedCuePromptFile(projectRoot, outputPromptSpec.file)
			: undefined);

	// Resolve per-agent fan-out prompts. `fan_out_prompt_files` takes
	// precedence over inline `fan_out_prompts` - each slot is expanded from
	// its `.md` file so the runtime dispatch path keeps reading one
	// authoritative field (`fan_out_prompts[i]`). Falls back to the inline
	// array for legacy YAML written before Commit 7. When neither field is
	// present (e.g. a shared-prompt fan-out), `fan_out_prompts` stays
	// undefined and dispatch uses the shared `prompt`.
	const fanOutPromptFiles =
		Array.isArray(sub.fan_out_prompt_files) &&
		sub.fan_out_prompt_files.every((value: unknown) => typeof value === 'string')
			? (sub.fan_out_prompt_files as string[])
			: undefined;
	const inlineFanOutPrompts =
		Array.isArray(sub.fan_out_prompts) &&
		sub.fan_out_prompts.every((value: unknown) => typeof value === 'string')
			? (sub.fan_out_prompts as string[])
			: undefined;
	const resolvedFanOutPrompts = fanOutPromptFiles
		? fanOutPromptFiles.map((filePath, i) => {
				const fromFile = readContainedCuePromptFile(projectRoot, filePath);
				if (typeof fromFile === 'string') return fromFile;
				// File missing/unreadable - fall back to the inline array at
				// the same index (if a caller dual-wrote both) or an empty
				// string. Dispatch still has `prompt` as a final fallback.
				return inlineFanOutPrompts?.[i] ?? '';
			})
		: inlineFanOutPrompts;

	return {
		name: String(sub.name ?? ''),
		event: String(sub.event ?? '') as CueSubscription['event'],
		enabled: sub.enabled !== false,
		promptSpec,
		outputPromptSpec,
		prompt,
		output_prompt: outputPrompt,
		action,
		command,
		...(shellArgMode ? { shell_arg_mode: shellArgMode } : {}),
		auto_run: autoRun,
		interval_minutes: typeof sub.interval_minutes === 'number' ? sub.interval_minutes : undefined,
		schedule_times:
			Array.isArray(sub.schedule_times) &&
			sub.schedule_times.every((value: unknown) => typeof value === 'string')
				? (sub.schedule_times as string[]).map(padScheduleTime)
				: undefined,
		schedule_days:
			Array.isArray(sub.schedule_days) &&
			sub.schedule_days.every(
				(value: unknown) =>
					typeof value === 'string' && CUE_SCHEDULE_DAYS.includes(value as CueScheduleDay)
			)
				? (sub.schedule_days as CueScheduleDay[])
				: undefined,
		watch: typeof sub.watch === 'string' ? sub.watch : undefined,
		source_session:
			typeof sub.source_session === 'string' || Array.isArray(sub.source_session)
				? (sub.source_session as string | string[])
				: undefined,
		source_session_ids:
			typeof sub.source_session_ids === 'string' ||
			(Array.isArray(sub.source_session_ids) &&
				sub.source_session_ids.every((value: unknown) => typeof value === 'string'))
				? (sub.source_session_ids as string | string[])
				: undefined,
		source_sub:
			typeof sub.source_sub === 'string' ||
			(Array.isArray(sub.source_sub) &&
				sub.source_sub.every((value: unknown) => typeof value === 'string'))
				? (sub.source_sub as string | string[])
				: undefined,
		fan_out:
			Array.isArray(sub.fan_out) && sub.fan_out.every((value: unknown) => typeof value === 'string')
				? (sub.fan_out as string[])
				: undefined,
		fan_out_ids:
			Array.isArray(sub.fan_out_ids) &&
			sub.fan_out_ids.every((value: unknown) => typeof value === 'string')
				? (sub.fan_out_ids as string[])
				: undefined,
		fan_out_prompts: resolvedFanOutPrompts,
		fan_out_prompt_files: fanOutPromptFiles,
		filter: normalizeFilter(sub.filter),
		// The dispatch service reads both off the normalized subscription. A
		// blank gate is no gate: an empty condition has nothing to check.
		gate: typeof sub.gate === 'string' && sub.gate.trim().length > 0 ? sub.gate.trim() : undefined,
		gate_on_unavailable:
			typeof sub.gate_on_unavailable === 'string' &&
			(CUE_GATE_ON_UNAVAILABLE as readonly string[]).includes(sub.gate_on_unavailable)
				? (sub.gate_on_unavailable as CueGateOnUnavailable)
				: undefined,
		// Absent stays absent: it is the "apply the default" value, which the
		// dispatch service resolves per subscription (see
		// `resolveCueInjectionScreen`), not a `false`.
		screen_injection: typeof sub.screen_injection === 'boolean' ? sub.screen_injection : undefined,
		injection_threshold:
			cueInjectionThresholdProblem(sub.injection_threshold) === null
				? (sub.injection_threshold as number)
				: undefined,
		on_battery: parseCueOnBattery(sub.on_battery) ?? undefined,
		repo: typeof sub.repo === 'string' ? sub.repo : undefined,
		poll_minutes: typeof sub.poll_minutes === 'number' ? sub.poll_minutes : undefined,
		gh_state:
			typeof sub.gh_state === 'string' && CUE_GITHUB_STATES.includes(sub.gh_state as CueGitHubState)
				? (sub.gh_state as CueGitHubState)
				: undefined,
		webhook: normalizeWebhook(sub.webhook),
		...(sub.event === 'plugin.event' ? { plugin: normalizePluginSource(sub.plugin) } : {}),
		gh_label_target:
			typeof sub.gh_label_target === 'string' &&
			CUE_GITHUB_LABEL_TARGETS.includes(sub.gh_label_target as CueGitHubLabelTarget)
				? (sub.gh_label_target as CueGitHubLabelTarget)
				: undefined,
		gh_labels: normalizeGhLabels(sub.gh_labels),
		// The GitHub trigger source reads both off the normalized subscription.
		// Leaving them out here silently turned every YAML re-trigger sub into
		// fire-once-per-item, so follow-up comments never reached the agent.
		retrigger_on_comments:
			typeof sub.retrigger_on_comments === 'boolean' ? sub.retrigger_on_comments : undefined,
		max_notifications:
			typeof sub.max_notifications === 'number' &&
			Number.isInteger(sub.max_notifications) &&
			sub.max_notifications >= 0
				? sub.max_notifications
				: undefined,
		agent_id:
			typeof sub.agent_id === 'string' && sub.agent_id.trim().length > 0
				? sub.agent_id.trim()
				: undefined,
		label: typeof sub.label === 'string' ? sub.label : undefined,
		away_minutes:
			typeof sub.away_minutes === 'number' && Number.isFinite(sub.away_minutes)
				? sub.away_minutes
				: undefined,
		settle_minutes:
			typeof sub.settle_minutes === 'number' && Number.isFinite(sub.settle_minutes)
				? sub.settle_minutes
				: undefined,
		min_sleep_minutes:
			typeof sub.min_sleep_minutes === 'number' && Number.isFinite(sub.min_sleep_minutes)
				? sub.min_sleep_minutes
				: undefined,
		idle_minutes:
			typeof sub.idle_minutes === 'number' && Number.isFinite(sub.idle_minutes)
				? sub.idle_minutes
				: undefined,
		fire_at: typeof sub.fire_at === 'string' ? sub.fire_at : undefined,
		grace_minutes:
			typeof sub.grace_minutes === 'number' &&
			Number.isFinite(sub.grace_minutes) &&
			Number.isInteger(sub.grace_minutes) &&
			sub.grace_minutes >= 0
				? sub.grace_minutes
				: undefined,
		self_destruct_on_failure:
			typeof sub.self_destruct_on_failure === 'boolean' ? sub.self_destruct_on_failure : undefined,
		notify,
		// Defensive bounds: `loadCueConfig` skips validation, and a `0` here
		// expires every fan-in instantly. Non-positive / non-integer values
		// fall back to undefined → tracker uses settings.timeout_minutes default.
		fan_in_timeout_minutes:
			typeof sub.fan_in_timeout_minutes === 'number' &&
			Number.isFinite(sub.fan_in_timeout_minutes) &&
			Number.isInteger(sub.fan_in_timeout_minutes) &&
			sub.fan_in_timeout_minutes >= 1
				? sub.fan_in_timeout_minutes
				: undefined,
		fan_in_timeout_on_fail:
			sub.fan_in_timeout_on_fail === 'break' || sub.fan_in_timeout_on_fail === 'continue'
				? sub.fan_in_timeout_on_fail
				: undefined,
		include_output_from:
			Array.isArray(sub.include_output_from) &&
			sub.include_output_from.every((value: unknown) => typeof value === 'string')
				? (sub.include_output_from as string[])
				: undefined,
		forward_output_from:
			Array.isArray(sub.forward_output_from) &&
			sub.forward_output_from.every((value: unknown) => typeof value === 'string')
				? (sub.forward_output_from as string[])
				: undefined,
		// The run's model choice. Dropping these here would silently run every
		// subscription on the agent's default model while the YAML says otherwise.
		tier: asTierLevel(sub.tier),
		model: typeof sub.model === 'string' && sub.model.trim() ? sub.model.trim() : undefined,
		effort: asTierLevel(sub.effort),
		cli_output:
			typeof sub.cli_output === 'object' &&
			sub.cli_output !== null &&
			typeof (sub.cli_output as Record<string, unknown>).target === 'string' &&
			((sub.cli_output as Record<string, unknown>).target as string).trim() !== ''
				? { target: String((sub.cli_output as Record<string, unknown>).target).trim() }
				: undefined,
		// Passthrough the per-pipeline color so the renderer can round-trip
		// it through `cue:getGraphData`. Only hex strings of the form
		// `#RRGGBB` are accepted; malformed values are dropped here rather
		// than rendering a bad color on load.
		pipeline_color:
			typeof sub.pipeline_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(sub.pipeline_color)
				? sub.pipeline_color
				: undefined,
		// Passthrough the per-pipeline name so the renderer groups
		// subscriptions by the explicit field rather than the brittle
		// suffix convention.
		pipeline_name:
			typeof sub.pipeline_name === 'string' && sub.pipeline_name.length > 0
				? sub.pipeline_name
				: undefined,
		// Passthrough the visual-node identifiers so the renderer can
		// distinguish "two visual nodes pointing at the same agent" from
		// "one shared node with multiple inputs" on round-trip. Without
		// this passthrough the normalizer silently strips them and the
		// loader falls back to dedup-by-sessionName, re-merging visually
		// distinct nodes into one - the exact bug `target_node_key` was
		// added to fix.
		target_node_key:
			typeof sub.target_node_key === 'string' && sub.target_node_key.length > 0
				? sub.target_node_key
				: undefined,
		fan_out_node_keys:
			Array.isArray(sub.fan_out_node_keys) &&
			sub.fan_out_node_keys.every((value: unknown) => typeof value === 'string')
				? (sub.fan_out_node_keys as string[])
				: undefined,
		...(() => {
			const policyFields: Partial<CueSubscription> = {};
			const permissionMode = asPermissionMode(sub.permission_mode);
			if (permissionMode) policyFields.permission_mode = permissionMode;
			const sourceOutputMaxChars = asPositiveInteger(sub.source_output_max_chars);
			if (sourceOutputMaxChars !== undefined)
				policyFields.source_output_max_chars = sourceOutputMaxChars;
			const maxOutputChars = asPositiveInteger(sub.max_output_chars);
			if (maxOutputChars !== undefined) policyFields.max_output_chars = maxOutputChars;
			const webhookBodyMaxChars = asPositiveInteger(sub.webhook_body_max_chars);
			if (webhookBodyMaxChars !== undefined)
				policyFields.webhook_body_max_chars = webhookBodyMaxChars;
			const cliSendTimeoutMs = asPositiveInteger(sub.cli_send_timeout_ms);
			if (cliSendTimeoutMs !== undefined) policyFields.cli_send_timeout_ms = cliSendTimeoutMs;
			const fileDebounceMs = asNonNegativeInteger(sub.file_debounce_ms);
			if (fileDebounceMs !== undefined) policyFields.file_debounce_ms = fileDebounceMs;
			const debounceMs = asNonNegativeInteger(sub.debounce_ms);
			if (debounceMs !== undefined) policyFields.debounce_ms = debounceMs;
			const watchIgnore = asStringList(sub.watch_ignore);
			if (watchIgnore) policyFields.watch_ignore = watchIgnore;
			const selfEditCooldownMs = asNonNegativeInteger(sub.self_edit_cooldown_ms);
			if (selfEditCooldownMs !== undefined) policyFields.self_edit_cooldown_ms = selfEditCooldownMs;
			if (typeof sub.allow_self_retrigger === 'boolean') {
				policyFields.allow_self_retrigger = sub.allow_self_retrigger;
			}
			const maxRunsPerHour = asPositiveInteger(sub.max_runs_per_hour);
			if (maxRunsPerHour !== undefined) policyFields.max_runs_per_hour = maxRunsPerHour;
			return policyFields;
		})(),
	};
}

/** Normalizes settings independently of subscription validity, including config ownership. */
export function normalizeSettings(rawSettings: Record<string, unknown> | undefined): CueSettings {
	const commandLaneCap = resolveCommandLaneCap(rawSettings?.max_concurrent_commands);
	return {
		// Reject non-positive / non-finite / non-integer values defensively. The
		// validator rejects them too, but `loadCueConfig` (the legacy entry point)
		// skips validation, and a `0` here cascades into a `0 ms` run timeout
		// that aborts every dispatch immediately.
		timeout_minutes:
			typeof rawSettings?.timeout_minutes === 'number' &&
			Number.isFinite(rawSettings.timeout_minutes) &&
			Number.isInteger(rawSettings.timeout_minutes) &&
			rawSettings.timeout_minutes >= 1
				? // A file saved before the policy ceiling dropped loads with a
					// warning (see `validateSettings`); run it at the ceiling.
					Math.min(CUE_TIMEOUT_MINUTES_BOUNDS.maxAllowed, rawSettings.timeout_minutes)
				: DEFAULT_CUE_SETTINGS.timeout_minutes,
		timeout_on_fail:
			rawSettings?.timeout_on_fail === 'break' || rawSettings?.timeout_on_fail === 'continue'
				? rawSettings.timeout_on_fail
				: DEFAULT_CUE_SETTINGS.timeout_on_fail,
		max_concurrent:
			typeof rawSettings?.max_concurrent === 'number'
				? rawSettings.max_concurrent
				: DEFAULT_CUE_SETTINGS.max_concurrent,
		// Opt-in command lane. Spread so the key is ABSENT when off (unset, 0,
		// or out of range; `loadCueConfig` skips validation).
		...(commandLaneCap === undefined ? {} : { max_concurrent_commands: commandLaneCap }),
		queue_size:
			typeof rawSettings?.queue_size === 'number'
				? Math.min(CUE_QUEUE_SIZE_BOUNDS.maxAllowed, rawSettings.queue_size)
				: DEFAULT_CUE_SETTINGS.queue_size,
		// Pin which agent owns this cue.yaml when multiple agents share the
		// same projectRoot. Without this passthrough, the validator and
		// contract both accept `owner_agent_id` but `computeOwnershipWarning`
		// always sees `undefined` and silently falls through to the "first
		// agent wins" branch - the exact symptom reported in #912.
		owner_agent_id:
			typeof rawSettings?.owner_agent_id === 'string' && rawSettings.owner_agent_id.trim() !== ''
				? rawSettings.owner_agent_id.trim()
				: undefined,
		susfactor_enabled:
			typeof rawSettings?.susfactor_enabled === 'boolean'
				? rawSettings.susfactor_enabled
				: DEFAULT_CUE_SETTINGS.susfactor_enabled,
		// Clamp defensively: `loadCueConfig` skips validation, and a threshold of
		// 0 would block every item while 2 would block none. Out-of-range falls
		// back to the default rather than to a silently useless check.
		susfactor_threshold:
			typeof rawSettings?.susfactor_threshold === 'number' &&
			Number.isFinite(rawSettings.susfactor_threshold) &&
			rawSettings.susfactor_threshold > 0 &&
			rawSettings.susfactor_threshold <= 1
				? rawSettings.susfactor_threshold
				: DEFAULT_CUE_SETTINGS.susfactor_threshold,
		// Same defensive fallback: a negative or fractional count would make the
		// failure alert fire never or on a run count that cannot occur.
		failure_alert_threshold: resolveFailureAlertThreshold(
			rawSettings as Partial<CueSettings> | undefined
		),
		...(() => {
			const policySettings: Partial<CueSettings> = {};
			const preset = asBoundaryPreset(rawSettings?.preset);
			if (preset) policySettings.preset = preset;
			const maxGlobalConcurrent = asPositiveInteger(rawSettings?.max_global_concurrent);
			if (maxGlobalConcurrent !== undefined)
				policySettings.max_global_concurrent = maxGlobalConcurrent;
			const maxChainDepth = asPositiveInteger(rawSettings?.max_chain_depth);
			if (maxChainDepth !== undefined) policySettings.max_chain_depth = maxChainDepth;
			const maxChainRuns = asPositiveInteger(rawSettings?.max_chain_runs);
			if (maxChainRuns !== undefined) policySettings.max_chain_runs = maxChainRuns;
			const maxRunsPerHour = asPositiveInteger(rawSettings?.max_runs_per_hour);
			if (maxRunsPerHour !== undefined) policySettings.max_runs_per_hour = maxRunsPerHour;
			const circuitBreakerFailures = asPositiveInteger(rawSettings?.circuit_breaker_failures);
			if (circuitBreakerFailures !== undefined)
				policySettings.circuit_breaker_failures = circuitBreakerFailures;
			const circuitBreakerCooldownMinutes = asPositiveInteger(
				rawSettings?.circuit_breaker_cooldown_minutes
			);
			if (circuitBreakerCooldownMinutes !== undefined) {
				policySettings.circuit_breaker_cooldown_minutes = Math.min(
					CUE_CIRCUIT_BREAKER_COOLDOWN_BOUNDS.maxAllowed,
					circuitBreakerCooldownMinutes
				);
			}
			const maxCostUsdPerDay = asPositiveFinite(rawSettings?.max_cost_usd_per_day);
			if (maxCostUsdPerDay !== undefined) policySettings.max_cost_usd_per_day = maxCostUsdPerDay;
			const maxTokensPerDay = asPositiveInteger(rawSettings?.max_tokens_per_day);
			if (maxTokensPerDay !== undefined) policySettings.max_tokens_per_day = maxTokensPerDay;
			const susfactorFailMode = asSusFactorFailMode(rawSettings?.susfactor_fail_mode);
			if (susfactorFailMode) policySettings.susfactor_fail_mode = susfactorFailMode;
			const susfactorMaxChars = asPositiveInteger(rawSettings?.susfactor_max_chars);
			if (susfactorMaxChars !== undefined) policySettings.susfactor_max_chars = susfactorMaxChars;
			return policySettings;
		})(),
	};
}

export function parseCueConfigDocument(raw: string, projectRoot: string): CueConfigDocument | null {
	const parsed = yaml.load(raw) as Record<string, unknown> | null;
	if (!parsed || typeof parsed !== 'object') {
		return null;
	}

	const subscriptions: CueSubscriptionDocument[] = [];
	const rawSubscriptions = parsed.subscriptions;
	if (Array.isArray(rawSubscriptions)) {
		for (const sub of rawSubscriptions) {
			if (sub && typeof sub === 'object') {
				subscriptions.push(normalizeSubscription(sub as Record<string, unknown>, projectRoot));
			}
		}
	}

	return {
		subscriptions,
		settings: normalizeSettings(parsed.settings as Record<string, unknown> | undefined),
		no_ancestor_fallback:
			typeof parsed.no_ancestor_fallback === 'boolean' ? parsed.no_ancestor_fallback : undefined,
	};
}

/** Identifies an enabled subscription's warning without matching warning text or names. */
export interface CueHealthWarning {
	warningIndex: number;
	agentId?: string;
}

export interface MaterializedCueConfig {
	config: CueConfig;
	/**
	 * Non-fatal warnings surfaced during materialization (e.g. prompt_file references
	 * pointing at files that could not be read). Callers should log these to the user.
	 */
	warnings: string[];
	/** Positions in warnings and execution targets eligible for health notices. */
	healthWarnings: CueHealthWarning[];
}

/**
 * Converts a normalized document into runtime subscriptions and warning lists.
 * Retains all prompt-load warnings for logging, while only enabled subscriptions
 * contribute warnings eligible for health notices.
 */
export function materializeCueConfig(document: CueConfigDocument): MaterializedCueConfig {
	const warnings: string[] = [];
	const healthWarnings: CueHealthWarning[] = [];

	const subscriptions = document.subscriptions.map((sub) => {
		const warningStart = warnings.length;
		// Surface unresolved prompt_file references as warnings - the file existed
		// in the YAML but readPromptFile() returned undefined / empty.
		if (sub.promptSpec.file && !sub.promptSpec.inline && !sub.prompt) {
			warnings.push(
				`"${sub.name}" has prompt_file "${sub.promptSpec.file}" but the file was not found or resolved to empty/unreadable content - subscription will fail on trigger`
			);
		}
		if (sub.outputPromptSpec?.file && !sub.outputPromptSpec.inline && sub.output_prompt == null) {
			warnings.push(
				`"${sub.name}" has output_prompt_file "${sub.outputPromptSpec.file}" but the file was not found or resolved to empty/unreadable content`
			);
		}
		if (sub.enabled !== false) {
			for (let warningIndex = warningStart; warningIndex < warnings.length; warningIndex++) {
				healthWarnings.push({ warningIndex, agentId: sub.agent_id });
			}
		}

		const { promptSpec: _promptSpec, outputPromptSpec: _outputPromptSpec, ...subscription } = sub;
		return subscription as CueSubscription;
	});

	return {
		config: {
			subscriptions,
			settings: document.settings,
			...(document.no_ancestor_fallback !== undefined
				? { no_ancestor_fallback: document.no_ancestor_fallback }
				: {}),
		},
		warnings,
		healthWarnings,
	};
}
