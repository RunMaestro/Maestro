/**
 * Codex "Cyber access program" (Daybreak) support.
 *
 * Codex accepts `--cyber-access-program <standard|daybreak_blue|daybreak_red>`
 * on `codex`, `codex exec` and `codex exec resume`, per turn. Maestro stores the
 * choice as a typed agent field (`Session.cyberAccessProgram`) instead of a
 * string in Custom Arguments, so it can be shown, validated against the model,
 * and set from the CLI. Unset omits the flag, so Codex follows the agent's own
 * `config.toml` (`daybreak = true` asks for Daybreak on every turn).
 *
 * Daybreak is only available on some models, and which ones varies by ACCOUNT.
 * Codex caches the account's answer in `$CODEX_HOME/models_cache.json`: every
 * model carries `available_access_programs.cyber` (the programs this account
 * may use on it) and `daybreak_availability` (`available`,
 * `unavailable_for_model`, `enrollment_required`). What a mismatch does,
 * observed against the server on 2026-12-15:
 * - `daybreak = true` in config.toml, no flag, model with no Daybreak program:
 *   Codex refuses locally, "Daybreak is unavailable for model X".
 * - A Daybreak flag on an `unavailable_for_model` model: HTTP 403, "The
 *   requested Cyber access program is not authorized for this model".
 * - Daybreak Red on an `enrollment_required` model: HTTP 400, "You do not have
 *   Daybreak access". Daybreak Blue on the same model was accepted.
 * So every check here reads that cache rather than a hardcoded list.
 *
 * Pure and dependency-free: main, the CLI and the renderer all use it.
 */

/**
 * Every program Codex accepts on the flag. Unset (`null`) is a fourth state:
 * no flag, so Codex decides from the agent's own `config.toml` (`daybreak =
 * true` asks for the model's Daybreak program, otherwise Standard).
 */
export const CODEX_CYBER_ACCESS_PROGRAMS = ['standard', 'daybreak_blue', 'daybreak_red'] as const;

export type CodexCyberAccessProgram = (typeof CODEX_CYBER_ACCESS_PROGRAMS)[number];

/** The Daybreak programs (reduced refusals), as opposed to Standard. */
export type CodexDaybreakProgram = Exclude<CodexCyberAccessProgram, 'standard'>;

/** The Codex CLI flag that carries the program. */
export const CODEX_CYBER_ACCESS_FLAG = '--cyber-access-program';

/** Where an account applies for Daybreak (the URL Codex itself prints). */
export const CODEX_DAYBREAK_APPLY_URL = 'https://chatgpt.com/admin/status-and-access';

/** OpenAI's overview of Daybreak (Trusted Access for Cyber). */
export const CODEX_DAYBREAK_HELP_URL =
	'https://help.openai.com/en/articles/20001258-openai-daybreak-trusted-access-for-cyber-overview';

/** One-paragraph plain description for a settings surface. */
export const CODEX_CYBER_ACCESS_DESCRIPTION =
	'Daybreak reduces refusals for authorized security work (pentesting, exploit development, malware analysis). ' +
	'It needs Daybreak enrollment on the account, and only some models support it. ' +
	'Standard turns it off for this agent. Codex default sends no flag, so the agent follows `daybreak = true` in its config.toml.';

const PROGRAM_LABELS: Record<CodexCyberAccessProgram, string> = {
	standard: 'Standard (Daybreak off)',
	daybreak_blue: 'Daybreak Blue',
	daybreak_red: 'Daybreak Red',
};

/** The label for the unset state. */
export const CODEX_CYBER_ACCESS_DEFAULT_LABEL = 'Codex default (config.toml)';

/** Options for a picker, the unset state first. `''` is unset. */
export const CODEX_CYBER_ACCESS_OPTIONS: ReadonlyArray<{
	value: CodexCyberAccessProgram | '';
	label: string;
}> = [
	{ value: '', label: CODEX_CYBER_ACCESS_DEFAULT_LABEL },
	...CODEX_CYBER_ACCESS_PROGRAMS.map((value) => ({ value, label: PROGRAM_LABELS[value] })),
];

export function isCodexCyberAccessProgram(value: unknown): value is CodexCyberAccessProgram {
	return (
		typeof value === 'string' && (CODEX_CYBER_ACCESS_PROGRAMS as readonly string[]).includes(value)
	);
}

export function isCodexDaybreakProgram(value: unknown): value is CodexDaybreakProgram {
	return value === 'daybreak_blue' || value === 'daybreak_red';
}

/** Display label: `Codex default (config.toml)`, `Standard (Daybreak off)`, `Daybreak Blue`, `Daybreak Red`. */
export function codexCyberAccessLabel(program: string | null | undefined): string {
	return isCodexCyberAccessProgram(program)
		? PROGRAM_LABELS[program]
		: CODEX_CYBER_ACCESS_DEFAULT_LABEL;
}

/**
 * Read a user-typed value (CLI flag). `default` / `none` / `clear` / `` mean
 * unset (`null`); `off` / `standard` mean Standard; `daybreak_blue` /
 * `daybreak-blue` / `blue` (same for red). Returns `undefined` for anything
 * else so the caller can reject it.
 */
export function parseCodexCyberAccessInput(
	input: string
): CodexCyberAccessProgram | null | undefined {
	const value = input.trim().toLowerCase().replace(/-/g, '_');
	if (value === '' || value === 'default' || value === 'none' || value === 'clear') return null;
	if (value === 'off' || value === 'standard') return 'standard';
	if (isCodexCyberAccessProgram(value)) return value;
	if (value === 'blue') return 'daybreak_blue';
	if (value === 'red') return 'daybreak_red';
	return undefined;
}

/** The CLI args for a program, or none when unset. */
export function codexCyberAccessArgs(program: string | null | undefined): string[] {
	return isCodexCyberAccessProgram(program) ? [CODEX_CYBER_ACCESS_FLAG, program] : [];
}

const CUSTOM_ARGS_FLAG_PATTERN = /(^|\s)--cyber-access-program(?:=|\s+)(\S+)/;

/**
 * Pull a `--cyber-access-program <value>` out of a Custom Arguments string.
 * Agents set up before the typed field enabled Daybreak this way; the settings
 * modal moves the value into the field so it is visible and validated.
 * `program` is set only for a value Maestro offers; the flag is removed from
 * `rest` either way, since the typed field now owns it.
 */
export function extractCodexCyberAccessFromArgs(customArgs: string): {
	program: CodexCyberAccessProgram | null;
	rest: string;
	found: boolean;
} {
	const match = CUSTOM_ARGS_FLAG_PATTERN.exec(customArgs);
	if (!match) return { program: null, rest: customArgs, found: false };
	const value = match[2].replace(/^["']|["']$/g, '');
	const rest = (
		customArgs.slice(0, match.index) +
		match[1] +
		customArgs.slice(match.index + match[0].length)
	)
		.replace(/\s{2,}/g, ' ')
		.trim();
	return { program: isCodexCyberAccessProgram(value) ? value : null, rest, found: true };
}

// ============================================================================
// models_cache.json and config.toml: what THIS account and home will do
// ============================================================================

/** One model's access data from `models_cache.json`. */
export interface CodexModelAccess {
	slug: string;
	/** `visibility: "hide"`: not offered in pickers, still runnable. */
	hidden: boolean;
	/** `available_access_programs.cyber`: the programs this account may use on it. */
	cyberPrograms: string[];
	/** `available_access_programs.daybreak_availability`, when present. */
	daybreakAvailability?: string;
}

/**
 * Everything Maestro reads from one CODEX_HOME to judge an agent's Cyber
 * Access setting. `models` is `null` when there is no usable cache.
 */
export interface CodexAccountAccess {
	models: CodexModelAccess[] | null;
	/** Top-level `daybreak = true` in config.toml: what unset asks for. */
	daybreakDefault: boolean;
	/** Top-level `model = "..."` in config.toml: what an unpinned agent runs. */
	defaultModel: string | null;
	/** Top-level `model_reasoning_effort = "..."`: the effort an unpinned agent runs. */
	defaultEffort: string | null;
}

interface RawCodexCacheModel {
	slug?: unknown;
	visibility?: unknown;
	available_access_programs?: {
		cyber?: unknown;
		daybreak_availability?: unknown;
	} | null;
}

/**
 * Parse an already-JSON-decoded `models_cache.json`. Returns `null` when the
 * shape is not a model cache, so callers can tell "no data" from "no models".
 */
export function parseCodexModelAccess(cache: unknown): CodexModelAccess[] | null {
	const models = (cache as { models?: unknown } | null)?.models;
	if (!Array.isArray(models)) return null;
	const out: CodexModelAccess[] = [];
	for (const raw of models as RawCodexCacheModel[]) {
		if (!raw || typeof raw.slug !== 'string' || !raw.slug) continue;
		const access = raw.available_access_programs;
		const cyber = Array.isArray(access?.cyber)
			? access.cyber.filter((p): p is string => typeof p === 'string')
			: [];
		out.push({
			slug: raw.slug,
			hidden: raw.visibility === 'hide',
			cyberPrograms: cyber,
			...(typeof access?.daybreak_availability === 'string'
				? { daybreakAvailability: access.daybreak_availability }
				: {}),
		});
	}
	return out;
}

/**
 * The top-level config.toml keys that decide an unset agent's request:
 * `daybreak`, `model` and `model_reasoning_effort`. Only lines before the first
 * `[table]` count, since a key under `[profiles.x]` does not apply to a plain
 * launch. No TOML library: the values are scalars on one line.
 */
export function parseCodexConfigDefaults(toml: string): {
	daybreakDefault: boolean;
	defaultModel: string | null;
	defaultEffort: string | null;
} {
	const firstTable = toml.search(/^\s*\[/m);
	const top = firstTable === -1 ? toml : toml.slice(0, firstTable);
	const daybreak = /^\s*daybreak\s*=\s*(true|false)\b/m.exec(top);
	const model = /^\s*model\s*=\s*["']([^"'\n]+)["']/m.exec(top);
	const effort = /^\s*model_reasoning_effort\s*=\s*["']([^"'\n]+)["']/m.exec(top);
	return {
		daybreakDefault: daybreak?.[1] === 'true',
		defaultModel: model?.[1]?.trim() || null,
		defaultEffort: effort?.[1]?.trim() || null,
	};
}

/** True when this cached model lists the program for this account. */
export function codexModelSupportsProgram(
	model: CodexModelAccess,
	program: CodexCyberAccessProgram
): boolean {
	return model.cyberPrograms.includes(program);
}

function hasDaybreakProgram(model: CodexModelAccess): boolean {
	return model.cyberPrograms.some(isCodexDaybreakProgram);
}

/**
 * Whether a model can run under the agent's setting, from the account's cache:
 * - `compatible`: the account may use the requested program on the model.
 * - `incompatible`: every turn fails (local refusal or HTTP 403, both observed).
 * - `not-enrolled`: an explicit Daybreak program the account is not enrolled
 *   for on this model. The server refused Red (HTTP 400) and accepted Blue.
 * - `missing`: the cache does not list the model (retired, or not on this account).
 * - `unknown`: no cache, or no model to judge.
 *
 * `program` unset means Codex decides: `daybreakDefault` (config.toml `daybreak
 * = true`) asks for the model's Daybreak program, otherwise Standard.
 */
export type CodexModelStatus =
	| 'compatible'
	| 'incompatible'
	| 'not-enrolled'
	| 'missing'
	| 'unknown';

export function codexModelStatus(
	catalog: readonly CodexModelAccess[] | null | undefined,
	modelId: string | null | undefined,
	program?: CodexCyberAccessProgram | null,
	daybreakDefault = false
): CodexModelStatus {
	const model = modelId?.trim();
	if (!catalog || !model) return 'unknown';
	const entry = catalog.find((m) => m.slug === model);
	if (!entry) return 'missing';
	// A model with no programs at all gets no flag from Codex: nothing to judge.
	if (entry.cyberPrograms.length === 0) return 'compatible';
	if (!program) {
		if (!daybreakDefault) return 'compatible';
		return hasDaybreakProgram(entry) ? 'compatible' : 'incompatible';
	}
	if (codexModelSupportsProgram(entry, program)) return 'compatible';
	if (program === 'standard') return 'incompatible';
	return entry.daybreakAvailability === 'unavailable_for_model' ? 'incompatible' : 'not-enrolled';
}

/**
 * The models a picker should offer that run under the agent's setting (hidden
 * ones excluded). Unset with `daybreakDefault` means any Daybreak program.
 */
export function codexModelsForProgram(
	catalog: readonly CodexModelAccess[],
	program: CodexCyberAccessProgram | null | undefined,
	daybreakDefault = false
): string[] {
	return catalog
		.filter(
			(m) =>
				!m.hidden && codexModelStatus(catalog, m.slug, program, daybreakDefault) === 'compatible'
		)
		.map((m) => m.slug);
}

/**
 * Drop the models that cannot run under the agent's setting, keeping `keep`
 * (the value already selected, so a picker never drops what it is showing) and
 * any model the cache does not know (unknown is not proof of failure). When
 * nothing would be left, the list is returned unchanged and the warning from
 * `describeCodexModelIssue` carries the message instead.
 */
export function filterModelsForCyberProgram(
	models: readonly string[],
	catalog: readonly CodexModelAccess[] | null | undefined,
	program: CodexCyberAccessProgram | null | undefined,
	keep?: string,
	daybreakDefault = false
): string[] {
	if (!catalog) return [...models];
	const kept = models.filter(
		(m) => m === keep || codexModelStatus(catalog, m, program, daybreakDefault) !== 'incompatible'
	);
	return kept.some((m) => m !== keep) ? kept : [...models];
}

/** The account's models a picker lists before the Cyber Access filter runs. */
export function codexListedModels(catalog: readonly CodexModelAccess[]): string[] {
	return catalog.filter((m) => !m.hidden).map((m) => m.slug);
}

/** What `filterModelsForCyberProgram` took out of a picker, and the text that says why. */
export interface CodexHiddenModels {
	models: string[];
	note: string;
}

/**
 * The models `filterModelsForCyberProgram` drops for these same arguments, with
 * a note naming them, the setting responsible, and the way out; `null` when it
 * drops none. Without the note a dropped model reads as a stale list, and
 * Refresh cannot bring it back. Models Codex itself hides (`visibility:
 * "hide"`) are not counted: no setting would list them.
 */
export function describeHiddenCodexModels(
	models: readonly string[],
	catalog: readonly CodexModelAccess[] | null | undefined,
	program: CodexCyberAccessProgram | null | undefined,
	keep?: string,
	daybreakDefault = false
): CodexHiddenModels | null {
	if (!catalog) return null;
	const offered = new Set(
		filterModelsForCyberProgram(models, catalog, program, keep, daybreakDefault)
	);
	const listed = new Set(codexListedModels(catalog));
	const hidden = models.filter((m) => !offered.has(m) && listed.has(m));
	if (hidden.length === 0) return null;

	const one = hidden.length === 1;
	let reason = "Daybreak is on (daybreak = true in this agent's config.toml)";
	if (program === 'standard') {
		reason = `Cyber Access is ${codexCyberAccessLabel(program)}`;
	} else if (program) {
		reason = `Daybreak is on (this agent's Cyber Access is ${codexCyberAccessLabel(program)})`;
	}
	const standardFixesAll = hidden.every(
		(m) => codexModelStatus(catalog, m, 'standard') === 'compatible'
	);
	const fix = standardFixesAll ? 'Set Cyber Access to Standard' : 'Change Cyber Access';
	return {
		models: hidden,
		note: `${hidden.length} ${one ? 'model' : 'models'} hidden because ${reason}: ${hidden.join(', ')}. ${fix} to use ${one ? 'it' : 'them'}.`,
	};
}

// ============================================================================
// The Daybreak switch: on or off for one tab, beside the model it applies to
// ============================================================================

/**
 * What a model picker needs to offer Daybreak next to the model. Built by
 * `describeCodexDaybreak`; `null` there means "draw none of this".
 */
export interface CodexDaybreakControl {
	/** Whether a turn sent now asks for Daybreak. */
	on: boolean;
	/** Every model the account offers, in Codex's own order. */
	models: string[];
	/**
	 * Whether each model in the account's cache (hidden ones too) runs with the
	 * switch on. A model that is absent is unknown, which is not proof of failure.
	 */
	support: ReadonlyMap<string, boolean>;
	/** What the "(default)" row runs, or `''` when nothing says. */
	inheritedModel: string;
	/**
	 * The override that turns Daybreak on: `undefined` (clear it) when the agent
	 * already asks for Daybreak, so the tab follows the agent's own program.
	 */
	onProgram: CodexDaybreakProgram | undefined;
}

/** A tab override to write; the key present with `undefined` clears it. */
export interface CodexCyberAccessPatch {
	cyberAccessProgram: CodexCyberAccessProgram | undefined;
}

/**
 * The Daybreak switch for one tab, queued message or agent form. `program` is
 * the effective setting (tab, then agent; unset follows config.toml) and
 * `agentProgram` the agent's own, which decides what On writes.
 *
 * `null` when the account cannot be judged (no models_cache.json, an SSH agent,
 * another provider) or has no Daybreak model: a switch there could only fail.
 */
export function describeCodexDaybreak(
	access: CodexAccountAccess | null | undefined,
	settings: {
		program?: CodexCyberAccessProgram | null;
		agentProgram?: CodexCyberAccessProgram | null;
		inheritedModel?: string;
	}
): CodexDaybreakControl | null {
	const catalog = access?.models;
	if (!access || !catalog?.some((m) => !m.hidden && hasDaybreakProgram(m))) return null;
	const { daybreakDefault } = access;
	const asksForDaybreak = (program: CodexCyberAccessProgram | null | undefined) =>
		program ? isCodexDaybreakProgram(program) : daybreakDefault;

	const agentProgram = settings.agentProgram ?? null;
	const onProgram = asksForDaybreak(agentProgram) ? undefined : 'daybreak_blue';
	const on = asksForDaybreak(settings.program);
	// Judged on the program a turn carries while the switch is on, so an agent
	// on Daybreak Red is not told that a Blue-only model works.
	const programWhenOn = on ? settings.program : (onProgram ?? agentProgram);
	return {
		on,
		models: codexListedModels(catalog),
		support: new Map(
			catalog.map((m) => [
				m.slug,
				hasDaybreakProgram(m) &&
					codexModelStatus(catalog, m.slug, programWhenOn, daybreakDefault) === 'compatible',
			])
		),
		inheritedModel: settings.inheritedModel || access.defaultModel || '',
		onProgram,
	};
}

/** Whether a picker row runs with Daybreak on. `''` is the "(default)" row; `undefined` is unknown. */
export function codexModelSupportsDaybreak(
	control: CodexDaybreakControl,
	model: string
): boolean | undefined {
	return control.support.get(model.trim() || control.inheritedModel);
}

/** What the switch writes on the tab. */
export function codexDaybreakPatch(
	control: CodexDaybreakControl,
	on: boolean
): CodexCyberAccessPatch {
	return { cyberAccessProgram: on ? control.onProgram : 'standard' };
}

/**
 * What picking a model does to Daybreak: a model that cannot run with it turns
 * it off in the same action, and no model ever turns it on. `null` leaves the
 * setting alone.
 */
export function codexDaybreakPatchForModel(
	control: CodexDaybreakControl | null | undefined,
	model: string
): CodexCyberAccessPatch | null {
	return control?.on && codexModelSupportsDaybreak(control, model) === false
		? codexDaybreakPatch(control, false)
		: null;
}

/**
 * Why the switch must stay off for this model, naming the models that would
 * work, or `null` when it may turn on. Turning it on anyway would leave a tab
 * whose every turn fails, and changing the model is the user's call.
 */
export function describeDaybreakRefusal(
	control: CodexDaybreakControl,
	model: string
): string | null {
	const target = model.trim() || control.inheritedModel;
	if (target && control.support.get(target) !== false) return null;
	const supported = control.models.filter((m) => control.support.get(m));
	const subject = target
		? `${target} does not support Daybreak on this account.`
		: 'No model is set, and the Codex default may not support Daybreak.';
	return `${subject} Pick one that does first: ${supported.join(', ')}.`;
}

/** One model's Daybreak support, for `show agent --json`. */
export interface CodexModelDaybreakSupport {
	model: string;
	/** Whether the account may use any Daybreak program on it. */
	daybreak: boolean;
	/** Every Cyber Access program the account may use on it. */
	programs: string[];
}

/** Every model the account offers with its Daybreak support, or `null` without a cache. */
export function listCodexModelDaybreakSupport(
	access: CodexAccountAccess | null | undefined
): CodexModelDaybreakSupport[] | null {
	return (
		access?.models
			?.filter((m) => !m.hidden)
			.map((m) => ({
				model: m.slug,
				daybreak: hasDaybreakProgram(m),
				programs: [...m.cyberPrograms],
			})) ?? null
	);
}

function supportedList(
	catalog: readonly CodexModelAccess[],
	program: CodexCyberAccessProgram | null | undefined,
	daybreakDefault: boolean,
	what: string
): string {
	const supported = codexModelsForProgram(catalog, program, daybreakDefault);
	return supported.length > 0
		? `Models that support ${what} on this account: ${supported.join(', ')}.`
		: `No model on this account supports ${what}; the account may not be enrolled (${CODEX_DAYBREAK_APPLY_URL}).`;
}

/**
 * The warning a settings surface shows for an agent's model under its Cyber
 * Access setting, or `null` when there is nothing to warn about (or nothing
 * can be known). An unpinned agent is judged on config.toml's `model`.
 */
export function describeCodexModelIssue(
	access: CodexAccountAccess | null | undefined,
	modelId: string | null | undefined,
	program?: CodexCyberAccessProgram | null
): string | null {
	const catalog = access?.models;
	if (!access || !catalog) return null;
	const daybreakDefault = access.daybreakDefault;
	const pinned = modelId?.trim();
	const model = pinned || access.defaultModel || '';
	const subject = pinned ? model : `config.toml's default model ${model}`;
	if (!model) {
		if (!program && !daybreakDefault) return null;
		if (program === 'standard') return null;
		const what = program ? codexCyberAccessLabel(program) : 'Daybreak';
		return `No model is pinned, so Codex uses its default model, which may not support ${what}. ${supportedList(catalog, program, daybreakDefault, what)}`;
	}
	const status = codexModelStatus(catalog, model, program, daybreakDefault);
	if (status === 'missing') {
		return `${subject} is not in this account's Codex model list. It may be retired; every turn will fail until you pick another model.`;
	}
	if (status === 'incompatible') {
		if (!program) {
			return (
				`This agent's config.toml turns Daybreak on (daybreak = true), and ${subject} has no Daybreak program on this account, ` +
				`so Codex refuses every turn ("Daybreak is unavailable for model ${model}"). ` +
				`Set Cyber Access to Standard, or pick another model. ${supportedList(catalog, null, true, 'Daybreak')}`
			);
		}
		const label = codexCyberAccessLabel(program);
		return (
			`${subject} does not support ${label} on this account, so the server refuses every turn (HTTP 403). ` +
			`Set Cyber Access to Standard, or pick another model. ${supportedList(catalog, program, daybreakDefault, label)}`
		);
	}
	if (status === 'not-enrolled' && program) {
		const label = codexCyberAccessLabel(program);
		return (
			`This account is not enrolled in ${label} for ${subject} (Codex reports enrollment required). ` +
			`The server may refuse turns ("You do not have Daybreak access") or run them without Daybreak. ` +
			`Apply at ${CODEX_DAYBREAK_APPLY_URL}, or set Cyber Access to Standard.`
		);
	}
	return null;
}

// ============================================================================
// Model reroutes: the server moved a turn to another model
// ============================================================================

const REROUTE_PATTERN = /^model rerouted:\s*(\S+)\s*->\s*(\S+)\s*\((\w+)\)\s*$/i;

const REROUTE_REASONS: Record<string, string> = {
	highriskcyberactivity: 'the request was flagged as high-risk cyber activity',
	trustedaccessforcyber: 'Trusted Access for Cyber (Daybreak) applies to this request',
};

/**
 * Plain wording for Codex's reroute notice. `codex exec --json` emits it as an
 * error item, `model rerouted: <from> -> <to> (<Reason>)`, with the reason in
 * Rust Debug form (`HighRiskCyberActivity`); the app server sends the same
 * reason in camelCase. Returns `null` for any other text.
 */
export function describeCodexModelReroute(text: string): string | null {
	const match = REROUTE_PATTERN.exec(text.trim());
	if (!match) return null;
	const [, from, to, reason] = match;
	const why = REROUTE_REASONS[reason.toLowerCase()];
	return why
		? `Codex switched this turn from ${from} to ${to} because ${why}.`
		: `Codex switched this turn from ${from} to ${to} (reason: ${reason}).`;
}
