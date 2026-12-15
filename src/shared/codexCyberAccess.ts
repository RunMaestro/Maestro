/**
 * Codex "Cyber access program" (Daybreak) support.
 *
 * Codex accepts `--cyber-access-program <standard|daybreak_blue|daybreak_red>`
 * on `codex`, `codex exec` and `codex exec resume`, per turn. Maestro stores the
 * choice as a typed agent field (`Session.cyberAccessProgram`) instead of a
 * string in Custom Arguments, so it can be shown, validated against the model,
 * and set from the CLI. Off (unset) omits the flag and leaves the server default.
 *
 * Daybreak is only available on some models, and which ones varies by ACCOUNT.
 * Codex caches the account's answer in `$CODEX_HOME/models_cache.json`: every
 * model carries `available_access_programs.cyber` (the programs it accepts).
 * A Daybreak turn on a model that does not accept the program fails outright
 * ("Daybreak is unavailable for model ..."), so every check here reads that
 * cache rather than a hardcoded list.
 *
 * Pure and dependency-free: main, the CLI and the renderer all use it.
 */

/** The programs Maestro offers. `standard` is what Off already means. */
export const CODEX_CYBER_ACCESS_PROGRAMS = ['daybreak_blue', 'daybreak_red'] as const;

export type CodexCyberAccessProgram = (typeof CODEX_CYBER_ACCESS_PROGRAMS)[number];

/** The Codex CLI flag that carries the program. */
export const CODEX_CYBER_ACCESS_FLAG = '--cyber-access-program';

const PROGRAM_LABELS: Record<CodexCyberAccessProgram, string> = {
	daybreak_blue: 'Daybreak Blue',
	daybreak_red: 'Daybreak Red',
};

/** Options for a picker, Off first. `''` is Off. */
export const CODEX_CYBER_ACCESS_OPTIONS: ReadonlyArray<{
	value: CodexCyberAccessProgram | '';
	label: string;
}> = [
	{ value: '', label: 'Off' },
	...CODEX_CYBER_ACCESS_PROGRAMS.map((value) => ({ value, label: PROGRAM_LABELS[value] })),
];

export function isCodexCyberAccessProgram(value: unknown): value is CodexCyberAccessProgram {
	return (
		typeof value === 'string' && (CODEX_CYBER_ACCESS_PROGRAMS as readonly string[]).includes(value)
	);
}

/** Display label: `Off`, `Daybreak Blue`, `Daybreak Red`. */
export function codexCyberAccessLabel(program: string | null | undefined): string {
	return isCodexCyberAccessProgram(program) ? PROGRAM_LABELS[program] : 'Off';
}

/**
 * Read a user-typed value (CLI flag). Accepts `off` / `none` / `standard` / ``
 * as Off (`null`), and `daybreak_blue` / `daybreak-blue` / `blue` (same for
 * red). Returns `undefined` for anything else so the caller can reject it.
 */
export function parseCodexCyberAccessInput(
	input: string
): CodexCyberAccessProgram | null | undefined {
	const value = input.trim().toLowerCase().replace(/-/g, '_');
	if (value === '' || value === 'off' || value === 'none' || value === 'standard') return null;
	if (isCodexCyberAccessProgram(value)) return value;
	if (value === 'blue') return 'daybreak_blue';
	if (value === 'red') return 'daybreak_red';
	return undefined;
}

/** The CLI args for a program, or none when Off. */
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
// models_cache.json: which models accept which program, for THIS account
// ============================================================================

/** One model's access data from `models_cache.json`. */
export interface CodexModelAccess {
	slug: string;
	/** `visibility: "hide"`: not offered in pickers, still runnable. */
	hidden: boolean;
	/** `available_access_programs.cyber`: the programs this model accepts. */
	cyberPrograms: string[];
	/** `available_access_programs.daybreak_availability`, when present. */
	daybreakAvailability?: string;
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

/** True when this cached model accepts the program. */
export function codexModelSupportsProgram(
	model: CodexModelAccess,
	program: CodexCyberAccessProgram
): boolean {
	return model.cyberPrograms.includes(program);
}

/**
 * Whether a model can run under a program, from the account's cache:
 * - `compatible` / `incompatible`: the cache lists the model and says so.
 * - `missing`: the cache does not list the model (retired, or not on this account).
 * - `unknown`: no cache, or no model pinned (Codex picks its own default).
 * With no program, any listed model is `compatible`.
 */
export type CodexModelStatus = 'compatible' | 'incompatible' | 'missing' | 'unknown';

export function codexModelStatus(
	catalog: readonly CodexModelAccess[] | null | undefined,
	modelId: string | null | undefined,
	program?: CodexCyberAccessProgram | null
): CodexModelStatus {
	const model = modelId?.trim();
	if (!catalog || !model) return 'unknown';
	const entry = catalog.find((m) => m.slug === model);
	if (!entry) return 'missing';
	if (!program) return 'compatible';
	return codexModelSupportsProgram(entry, program) ? 'compatible' : 'incompatible';
}

/** The models a picker should offer under a program (hidden ones excluded). */
export function codexModelsForProgram(
	catalog: readonly CodexModelAccess[],
	program: CodexCyberAccessProgram
): string[] {
	return catalog
		.filter((m) => !m.hidden && codexModelSupportsProgram(m, program))
		.map((m) => m.slug);
}

/**
 * Keep a model list to the models that accept the program, plus `keep` (the
 * value already selected, so a picker never drops what it is showing). With no
 * catalog or no program the list is returned unchanged: unknown is not proof
 * of incompatibility.
 */
export function filterModelsForCyberProgram(
	models: readonly string[],
	catalog: readonly CodexModelAccess[] | null | undefined,
	program: CodexCyberAccessProgram | null | undefined,
	keep?: string
): string[] {
	if (!catalog || !program) return [...models];
	const allowed = new Set(
		catalog.filter((m) => codexModelSupportsProgram(m, program)).map((m) => m.slug)
	);
	return models.filter((m) => allowed.has(m) || (keep !== undefined && m === keep));
}

/**
 * The warning a settings surface shows for an agent's saved model, or `null`
 * when there is nothing to warn about (or nothing can be known).
 */
export function describeCodexModelIssue(
	catalog: readonly CodexModelAccess[] | null | undefined,
	modelId: string | null | undefined,
	program?: CodexCyberAccessProgram | null
): string | null {
	if (!catalog) return null;
	const model = modelId?.trim();
	const label = program ? codexCyberAccessLabel(program) : '';
	if (!model) {
		if (!program) return null;
		const supported = codexModelsForProgram(catalog, program);
		return (
			`No model is pinned, so Codex uses its default model, which may not support ${label}. ` +
			(supported.length > 0
				? `Pick one that does: ${supported.join(', ')}.`
				: `No model on this account supports ${label}.`)
		);
	}
	const status = codexModelStatus(catalog, model, program);
	if (status === 'missing') {
		return `${model} is not in this account's Codex model list. It may be retired; every turn will fail until you pick another model.`;
	}
	if (status === 'incompatible' && program) {
		const supported = codexModelsForProgram(catalog, program);
		return (
			`${model} does not support ${label} on this account, so every turn will fail. ` +
			(supported.length > 0
				? `Models that do: ${supported.join(', ')}.`
				: `No model on this account supports ${label}.`)
		);
	}
	return null;
}
