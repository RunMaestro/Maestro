import type { AgentConfig, AgentDefinition } from '../providers/definitions';
import type {
	AdditionalDirectory,
	AgentDiscoveryResult,
	AgentDiscoverySelection,
} from '../../types';
import { isAutoModel } from '../../autoModel';
import { describeEffortRejection, getEffortRejection } from '../../effortRejection';
import {
	readAntigravityModelEffortArgs,
	resolveAntigravityModelEffortArgs,
	resolveAntigravitySelection,
} from '../../antigravityModels';
import { isBlankEnvValue } from '../../agentEnvironment';
import { OPENCODE_VARIANT_FLAG, type OpenCodeEffortSupport } from '../../opencodeModelVariant';
import { logger } from '../host';

/** Fields applyAgentConfigOverrides actually reads. Accepting this narrower
 * shape lets CLI callers pass AgentDefinition (no capabilities/available). */
type AgentConfigOverridable = Pick<
	AgentConfig,
	| 'configOptions'
	| 'defaultEnvVars'
	| 'envGatedArgs'
	| 'readOnlyArgs'
	| 'readOnlyEnvOverrides'
	| 'resumeArgs'
	| 'batchModePrefix'
	| 'cyberAccessProgramArgs'
	| 'modelEffortArgs'
> &
	Partial<Pick<AgentConfig, 'id'>>;

const LOG_CONTEXT = '[AgentArgs]';

/** Native wire vocabulary, not a list of efforts supported by any one model. */
export const GROK_EFFORT_WIRE_VALUES = [
	'none',
	'minimal',
	'low',
	'medium',
	'high',
	'xhigh',
	'max',
] as const;

/**
 * Host-owned evidence for this launch's selected model, account, executable and
 * local/SSH target. The host must invalidate it when that context changes.
 * Discovery picker options include configured fallbacks and MUST NOT be used
 * as wireValues. Native menu-ID mapping/acknowledgement belongs to the transport.
 */
export type GrokEffortMenu = Pick<AgentDiscoveryResult, 'status'> &
	Required<Pick<AgentDiscoverySelection, 'model'>> & {
		wireValues: readonly (typeof GROK_EFFORT_WIRE_VALUES)[number][];
	};

export class GrokModelEffortError extends Error {
	readonly name = 'GrokModelEffortError';
}

/** Grok's value-taking selection aliases, before generic flag deduplication. */
function grokSelectionFlag(arg: string): 'model' | 'effort' | undefined {
	const flag = arg.split('=', 1)[0];
	if (flag === '-m' || flag === '--model') return 'model';
	if (flag === '--effort' || flag === '--reasoning-effort') return 'effort';
	return undefined;
}

/**
 * Validate the composed pre-prompt argv, keeping one authoritative selection.
 * No model/rung substitution: absent or stale menus preserve explicit non-none
 * requests for native validation, but cannot authorize none. This is not proof
 * that the native process acknowledges the requested model and effort.
 */
export function resolveGrokModelEffortArgs(args: string[], menu?: GrokEffortMenu): string[] {
	const selected: { model?: string; effort?: string } = {};
	const normalized: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--') {
			throw new GrokModelEffortError(
				'Grok launch arguments cannot end options before the generated model, effort and prompt flags.'
			);
		}
		const selection = grokSelectionFlag(arg);
		if (!selection) {
			// Refuse attached short-model syntax rather than overlook a model switch.
			if (arg.startsWith('-m') && !arg.startsWith('--')) {
				throw new GrokModelEffortError(
					'Use -m <model> or --model=<model> for Grok model selection.'
				);
			}
			normalized.push(arg);
			continue;
		}
		const equals = arg.indexOf('=');
		const raw = equals >= 0 ? arg.slice(equals + 1) : args[++i];
		const value = raw?.trim();
		if (!value || value.startsWith('-')) {
			throw new GrokModelEffortError(`Grok ${selection} selection requires a nonempty value.`);
		}
		// Native effort tokens match ignoring ASCII case; model IDs stay exact.
		const comparable =
			selection === 'effort' ? value.replace(/[A-Z]/g, (char) => char.toLowerCase()) : value;
		if (selected[selection] !== undefined) {
			if (selected[selection] !== comparable) {
				throw new GrokModelEffortError(
					`Conflicting Grok ${selection} selections. Configure one value across settings and custom arguments.`
				);
			}
			continue;
		}
		selected[selection] = comparable;
		normalized.push(selection === 'model' ? '-m' : '--reasoning-effort', value);
	}

	if (selected.effort !== undefined) {
		const rejection = getEffortRejection('grok', selected.effort);
		if (rejection) {
			throw new GrokModelEffortError(describeEffortRejection('Grok CLI', rejection));
		}
		const matchingMenu =
			menu?.status === 'discovered' &&
			selected.model !== undefined &&
			menu.model === selected.model;
		const wireValue = GROK_EFFORT_WIRE_VALUES.find((value) => value === selected.effort);
		if (matchingMenu && (wireValue === undefined || !menu.wireValues.includes(wireValue))) {
			throw new GrokModelEffortError(
				'Grok effort is not advertised as a wire value for the selected model. Choose a supported effort explicitly.'
			);
		}
		if (selected.effort === 'none' && !matchingMenu) {
			throw new GrokModelEffortError(
				'Grok effort "none" requires verified support for the selected model.'
			);
		}
	}
	return normalized;
}

/** Grok native selectors must describe the retained request before SSH hides argv.
 * Implicit continuation, injected IDs and forks cannot inherit its ownership. */
export function grokLaunchArgsProblem(
	args: readonly string[],
	nativeId?: string,
	cwd?: string
): string | undefined {
	const resumes: string[] = [];
	const directories: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (
			[
				'--continue',
				'-c',
				'--fork-session',
				'--session-id',
				'--worktree',
				'-w',
				'-r',
				'--',
			].includes(arg) ||
			['--continue=', '--fork-session=', '--session-id=', '--worktree=', '-r', '-w', '-c'].some(
				(prefix) => arg.startsWith(prefix)
			)
		) {
			return 'Grok implicit continuation, fork or workspace selectors cannot supply native launch ownership.';
		}
		for (const [flag, values] of [
			['--resume', resumes],
			['--cwd', directories],
		] as const) {
			if (arg === flag) values.push(args[++i] ?? '');
			else if (arg.startsWith(flag + '=')) values.push(arg.slice(flag.length + 1));
		}
	}
	if (
		resumes.length !== (nativeId ? 1 : 0) ||
		(nativeId && resumes[0] !== nativeId) ||
		(nativeId !== undefined && (!nativeId.trim() || /[\x00-\x1f\x7f]/.test(nativeId))) ||
		directories.length > 1 ||
		(directories.length === 1 && directories[0] !== cwd)
	) {
		return 'Grok resume or working-directory arguments do not match the retained launch request.';
	}
	return undefined;
}

export type BuildAgentArgsOptions = {
	baseArgs: string[];
	prompt?: string;
	cwd?: string;
	readOnlyMode?: boolean;
	/**
	 * Stands in for the agent's `readOnlyArgs` on this spawn, when it runs
	 * read-only. A Sketch Book restricted turn on a provider whose read-only
	 * mode blocks the sketch tools passes its own recipe here
	 * (`sketchRestrictedReadOnlyArgs()`); every other caller leaves it unset.
	 */
	readOnlyArgsOverride?: string[];
	modelId?: string;
	yoloMode?: boolean;
	permissionMode?: 'full' | 'standard' | 'readonly';
	agentSessionId?: string;
	/**
	 * Resume `agentSessionId` as a throwaway branch (the agent's
	 * `ephemeralForkArgs`): the turn sees the conversation, the conversation never
	 * sees the turn. Without `agentSessionId` the turn still saves nothing (the
	 * agent's `noPersistenceArgs`). Callers must check the agent declares both
	 * first; without them the turn would resume, and write into, the real
	 * session, or save a new one.
	 */
	ephemeralFork?: boolean;
	/**
	 * The session's Additional Directories. Providers that declare
	 * `supportsAdditionalDirectories` turn these into native grant flags; the rest
	 * ignore them here and rely on the system-prompt block instead.
	 */
	additionalDirectories?: AdditionalDirectory[];
	/**
	 * Force the agent's batch-mode args (batchModePrefix / batchModeArgs /
	 * jsonOutputArgs) to be applied even when `prompt` is an empty string. The
	 * default behavior gates these on `options.prompt` being truthy so that a
	 * bare interactive launch (no prompt) doesn't accidentally enable batch
	 * mode. Callers that NEVER launch interactive mode - e.g. Cue, which spawns
	 * with `stdio: ['ignore', 'pipe', 'pipe']` and no TTY - must set this so an
	 * empty-after-substitution prompt (e.g. `{{CUE_SOURCE_OUTPUT}}` resolving
	 * to `""` when the upstream run produced no parseable stdout) doesn't
	 * silently fall back to interactive mode and fail with
	 * "stdin is not a terminal".
	 */
	forceBatchMode?: boolean;
};

export type AgentConfigOverrides = {
	agentConfigValues?: Record<string, any>;
	sessionCustomModel?: string;
	sessionCustomEffort?: string;
	sessionCustomArgs?: string;
	sessionCustomEnvVars?: Record<string, string>;
	/**
	 * The agent's Cyber access program (Codex Daybreak), from its typed
	 * `cyberAccessProgram` field. Emitted through the agent's
	 * `cyberAccessProgramArgs`; ignored by providers without one. When set, a
	 * stale `--cyber-access-program` left in custom args is dropped so the CLI
	 * never sees the flag twice (Codex refuses a repeated flag).
	 */
	sessionCyberAccessProgram?: string;
	/**
	 * The env the process gets beneath the agent's own vars, from
	 * `inheritedSpawnEnv()`. Read only for the agent's `envGatedArgs` variable, so
	 * a value the user exported in their shell or set globally beats the agent
	 * default. Left undefined, only the default and the agent's vars count.
	 */
	inheritedEnv?: NodeJS.ProcessEnv;
	/** Optional host-scoped wire menu, checked against the final model flag. */
	grokEffortMenu?: GrokEffortMenu;
	/**
	 * Whether this spawn is read-only (plan mode). Config options are appended
	 * AFTER `buildAgentArgs()` has already emitted `readOnlyArgs`, so a config
	 * option or custom arg repeating one of those flags would win on the CLI and
	 * silently undo read-only enforcement (e.g. OpenCode's `--agent plan`
	 * followed by a user's `--agent build`). When set, those args are dropped.
	 */
	readOnlyMode?: boolean;
	/**
	 * Leave the session's and the agent's custom args off this spawn. A Sketch
	 * Book restricted turn sets it: its posture is the whole command line, and
	 * a user's `--add-dir` or `--mcp-config` would widen it.
	 */
	omitCustomArgs?: boolean;
	/**
	 * What the provider binary this turn runs can do with an effort level, from
	 * `withEffortSupport()`. Read only for an agent with `modelEffortArgs`. Left
	 * undefined (an SSH host, a failed lookup), the level is not sent.
	 */
	effortSupport?: OpenCodeEffortSupport;
};

export type AgentConfigResolution = {
	args: string[];
	effectiveCustomEnvVars?: Record<string, string>;
	customArgsSource: 'session' | 'agent' | 'none';
	customEnvSource: 'session' | 'agent' | 'none';
	modelSource: 'session' | 'agent' | 'default';
	modelId?: string;
	effort?: string;
};

/** Parse a space-separated custom args string into an array, respecting quoted segments. */
export function parseCustomArgs(customArgs?: string, grokSelections = false): string[] {
	if (!customArgs || typeof customArgs !== 'string') {
		return [];
	}

	const matches = [...customArgs.matchAll(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g)];
	if (grokSelections) {
		// The legacy tokenizer skips unmatched quotes. Do not let that silently
		// turn one Grok model/effort value into a different value plus positionals.
		let end = 0;
		for (const match of matches) {
			if (customArgs.slice(end, match.index).trim()) {
				throw new GrokModelEffortError('Grok custom arguments contain an unmatched quote.');
			}
			end = match.index + match[0].length;
		}
		if (customArgs.slice(end).trim()) {
			throw new GrokModelEffortError('Grok custom arguments contain an unmatched quote.');
		}
	}
	return matches.map(([arg]) => {
		if ((arg.startsWith('"') && arg.endsWith('"')) || (arg.startsWith("'") && arg.endsWith("'"))) {
			return arg.slice(1, -1);
		}
		// Grok's final selection validator also accepts --flag="quoted value".
		// Keep other providers' established tokenization unchanged.
		if (grokSelections && grokSelectionFlag(arg)) {
			const equals = arg.indexOf('=');
			const value = arg.slice(equals + 1);
			if (
				equals >= 0 &&
				((value.startsWith('"') && value.endsWith('"')) ||
					(value.startsWith("'") && value.endsWith("'")))
			) {
				return arg.slice(0, equals + 1) + value.slice(1, -1);
			}
		}
		return arg;
	});
}

/**
 * Split an agent's `readOnlyArgs` into the flag names it pins and, separately,
 * which of those flags actually take a value within that array (e.g.
 * `--sandbox` in `['--sandbox', 'read-only']`) versus boolean switches with
 * nothing after them there (e.g. `--skip-git-repo-check` at the end, or
 * immediately followed by another flag). `stripFlags` needs this distinction:
 * treating every pinned flag as value-taking makes it eat whatever unrelated
 * argument happens to follow a boolean switch in the user's own custom args.
 */
function classifyReadOnlyFlags(readOnlyArgs: string[]): {
	flags: Set<string>;
	valueTakingFlags: Set<string>;
} {
	const flags = new Set<string>();
	const valueTakingFlags = new Set<string>();
	for (let i = 0; i < readOnlyArgs.length; i++) {
		const arg = readOnlyArgs[i];
		if (!arg.startsWith('-')) continue;
		flags.add(arg);
		const next = readOnlyArgs[i + 1];
		if (next !== undefined && !next.startsWith('-')) {
			valueTakingFlags.add(arg);
		}
	}
	return { flags, valueTakingFlags };
}

/**
 * Drop every occurrence of `flags` (and, for flags in `valueTakingFlags`, the
 * value each one consumes) from an argument list. Handles both `--flag value`
 * and `--flag=value` spellings for value-taking flags. Used to keep read-only
 * args from being overridden by a later duplicate.
 */
function stripFlags(args: string[], flags: Set<string>, valueTakingFlags: Set<string>): string[] {
	if (flags.size === 0) {
		return args;
	}

	const kept: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		const equalsIndex = arg.indexOf('=');
		const flagName = equalsIndex > 0 ? arg.slice(0, equalsIndex) : arg;

		if (!flags.has(flagName)) {
			kept.push(arg);
			continue;
		}

		// `--flag=value` carries its value inline. `--flag value` only eats the
		// next token when this specific flag is known to take one - a boolean
		// switch must never consume an unrelated following argument.
		if (
			equalsIndex === -1 &&
			valueTakingFlags.has(flagName) &&
			i + 1 < args.length &&
			!args[i + 1].startsWith('-')
		) {
			i++;
		}
	}
	return kept;
}

/** Check whether jsonOutputArgs (exact sequence or flag key) are already present in the args list. */
function hasJsonOutputFlag(haystack: string[], jsonOutputArgs: string[]): boolean {
	if (jsonOutputArgs.length === 0) return true;

	// Check if the exact arg sequence is already present
	for (let i = 0; i <= haystack.length - jsonOutputArgs.length; i++) {
		let match = true;
		for (let j = 0; j < jsonOutputArgs.length; j++) {
			if (haystack[i + j] !== jsonOutputArgs[j]) {
				match = false;
				break;
			}
		}
		if (match) return true;
	}

	// Also check if the flag key (e.g., --format, --output-format) is already
	// present with a different value - avoid appending a conflicting duplicate
	// that the dedup step would mangle.
	const flagKey = jsonOutputArgs[0];
	if (flagKey?.startsWith('-') && jsonOutputArgs.length > 1) {
		return haystack.includes(flagKey);
	}

	return false;
}

/** Build the final CLI arguments for an agent process based on mode, config, and user options. */
export function buildAgentArgs(
	agent: AgentConfig | null | undefined,
	options: BuildAgentArgsOptions
): string[] {
	let finalArgs = [...options.baseArgs];

	if (!agent) {
		return finalArgs;
	}

	// Resolve effective permission level. permissionMode takes precedence over the
	// legacy readOnlyMode/yoloMode booleans when set explicitly.
	const isFullAccess =
		options.permissionMode === 'full' ||
		(options.permissionMode === undefined && options.yoloMode === true);
	const isReadOnly =
		options.permissionMode === 'readonly' ||
		(options.permissionMode === undefined && options.readOnlyMode === true);

	// Batch-mode gate: normally we infer "batch mode" from the presence of a
	// truthy prompt, so a bare interactive launch (no prompt) doesn't get batch
	// args it never asked for. Callers that never launch interactive mode pass
	// `forceBatchMode: true` so this path still fires when the prompt is an
	// empty string (e.g. a Cue template variable that resolved to nothing).
	const inBatchMode = Boolean(options.prompt) || options.forceBatchMode === true;

	if (agent.batchModePrefix && inBatchMode) {
		finalArgs = [...agent.batchModePrefix, ...finalArgs];
	}

	if (agent.batchModeArgs && inBatchMode) {
		// Skip batch mode args (e.g. -y, --dangerously-bypass-approvals-and-sandbox)
		// when in read-only mode. Batch mode args grant write/approval permissions
		// that conflict with read-only intent, regardless of whether the agent has
		// CLI-enforced read-only mode or prompt-only enforcement.
		if (
			!isReadOnly &&
			!(options.permissionMode === 'standard' && agent.skipBatchModeArgsInStandardMode)
		) {
			finalArgs = [...finalArgs, ...agent.batchModeArgs];
		}
	}

	// Only inject JSON output args when a prompt is provided (batch/non-interactive mode).
	// Interactive sessions must not receive these flags (e.g., Copilot rejects --output-format json
	// in interactive mode). Agents that need JSON output in interactive mode should include
	// the relevant flags in their base `args` or `batchModeArgs` instead.
	if (agent.jsonOutputArgs && inBatchMode && !hasJsonOutputFlag(finalArgs, agent.jsonOutputArgs)) {
		finalArgs = [...finalArgs, ...agent.jsonOutputArgs];
	}

	if (agent.workingDirArgs && options.cwd) {
		// Prepend so the directory flag lands before any subcommand (e.g. Codex
		// `exec`). Codex treats `-C` as a root-level global flag - placing it
		// after the subcommand makes it silently ignored (#959).
		finalArgs = [...agent.workingDirArgs(options.cwd), ...finalArgs];
	}

	if (isFullAccess) {
		// Prefer fullAccessArgs over the legacy yoloModeArgs alias.
		const fullArgs = agent.fullAccessArgs ?? agent.yoloModeArgs;
		if (fullArgs) {
			finalArgs = [...finalArgs, ...fullArgs];
		}
	} else if (isReadOnly) {
		const readOnlyArgs = options.readOnlyArgsOverride ?? agent.readOnlyArgs;
		if (readOnlyArgs) {
			finalArgs = [...finalArgs, ...readOnlyArgs];
		}
		if (agent.readOnlyCliEnforced === false) {
			logger.warn(
				`Agent ${agent.name}: read-only mode requested but no CLI-level enforcement available`,
				LOG_CONTEXT,
				{ agentId: agent.id }
			);
		}
	}
	// standard mode: no bypass args, no read-only args - agent uses its default permission model

	if (options.modelId && agent.modelArgs) {
		finalArgs = [...finalArgs, ...agent.modelArgs(options.modelId)];
	}

	// Deduplicate repeated flag-style arguments while preserving order.
	// Positional arguments (non-flags) are intentionally left untouched.
	const seenFlags = new Set<string>();
	const dedupe = (args: string[]): string[] =>
		args.filter((arg, index) => {
			// Keep Grok selection pairs intact until config/custom args are joined.
			// Dropping only a repeated flag would hide conflicts and orphan its value.
			const previous = args[index - 1];
			if (
				agent.id === 'grok' &&
				(grokSelectionFlag(arg) ||
					(previous && !previous.includes('=') && grokSelectionFlag(previous)))
			) {
				return true;
			}
			if (!arg.startsWith('-')) return true;
			if (seenFlags.has(arg)) return false;
			seenFlags.add(arg);
			return true;
		});

	// A fresh turn has nothing to fork, but a throwaway turn must still not
	// leave a session behind.
	if (options.ephemeralFork && !options.agentSessionId && agent.noPersistenceArgs) {
		finalArgs = [...finalArgs, ...agent.noPersistenceArgs];
	}

	const dedupedArgs = dedupe(finalArgs);
	const resumeArgs =
		options.agentSessionId && agent.resumeArgs
			? dedupe([
					...agent.resumeArgs(options.agentSessionId),
					...(options.ephemeralFork ? (agent.ephemeralForkArgs ?? []) : []),
				])
			: [];

	// Additional Directories skip the dedupe on purpose. Every provider expresses
	// a multi-directory grant by repeating its flag (`--add-dir a --add-dir b`),
	// and the dedupe above drops repeated flag tokens - it would keep the first
	// `--add-dir`, delete the second, and leave the orphaned path behind as a
	// stray positional that the CLI would read as the prompt.
	//
	// They go BEFORE the resume selector, never after it. Codex resumes with a
	// SUBCOMMAND (`exec ... resume <id>`), and a flag placed after a subcommand
	// belongs to that subcommand: `codex exec resume` has no `--add-dir`, so it
	// answered `unexpected argument '--add-dir' found` and exited 2 before doing
	// anything. A tab's first turn worked and every follow-up died in ~150ms.
	// The selector stays last so it is still ahead of the prompt, which callers
	// append after this function returns.
	return [
		...dedupedArgs,
		...buildAdditionalDirArgs(agent, options.additionalDirectories),
		...resumeArgs,
	];
}

/**
 * Translate the session's directory grants into provider-native CLI args.
 *
 * Returns [] for providers that have no native mechanism - they still receive
 * the grants through the `{{ADDITIONAL_DIRECTORIES}}` system-prompt block, which
 * is built independently of this path. Exported so the CLI spawner
 * (`src/cli/services/agent-spawner.ts`), which assembles args itself rather than
 * calling `buildAgentArgs`, produces byte-identical flags.
 */
export function buildAdditionalDirArgs(
	agent: Pick<AgentConfig, 'additionalDirArgs'> | AgentDefinition | null | undefined,
	dirs: AdditionalDirectory[] | undefined
): string[] {
	if (!agent?.additionalDirArgs || !dirs?.length) {
		return [];
	}
	return agent.additionalDirArgs(dirs);
}

/**
 * Move a SUBCOMMAND resume selector (Codex `resume <id>`) behind every other
 * argument, so nothing appended later lands inside the subcommand.
 *
 * A flag after a subcommand belongs to that subcommand, and `codex exec resume`
 * accepts only a subset of `exec`'s flags. `--add-dir`, `-s`, `--oss`, and
 * `-p` after it fail the turn with exit 2 before Codex does anything, so a
 * tab's first message works and every follow-up dies. Every `exec` flag is
 * honored ahead of `resume` (verified on codex-cli 0.162.1, including `-m`),
 * so the selector can always go last. Flag-style selectors (`--resume <id>`)
 * do not care about order and are returned untouched.
 */
export function placeResumeSelectorLast(
	agent: Pick<AgentConfig, 'resumeArgs' | 'batchModePrefix'> | null | undefined,
	args: string[]
): string[] {
	const template = agent?.resumeArgs?.('');
	const keyword = template?.[0];
	if (!template || !keyword || keyword.startsWith('-')) return args;

	// The subcommand comes after the batch-mode subcommand (`exec`), never in
	// front of it, so a path or value spelled like the keyword earlier on does
	// not match.
	const prefix = agent?.batchModePrefix ?? [];
	const searchFrom = prefix.length > 0 ? args.indexOf(prefix[prefix.length - 1]) + 1 : 0;
	const start = args.indexOf(keyword, searchFrom);
	const end = start + template.length;
	if (start < 0 || end > args.length || end === args.length) return args;

	return [...args.slice(0, start), ...args.slice(end), ...args.slice(start, end)];
}

/**
 * The env a spawned agent inherits beneath its own vars: this process's env,
 * then the global Shell Configuration vars. An SSH remote has its own
 * environment, so only the global vars cross to it.
 */
export function inheritedSpawnEnv(options: {
	remote: boolean;
	globalShellEnvVars?: Record<string, string>;
	/** This machine's env, for a caller that gathers its inputs up front. */
	processEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
	return {
		...(options.remote ? {} : (options.processEnv ?? process.env)),
		...(options.globalShellEnvVars ?? {}),
	};
}

/**
 * The agent's default env vars, with the variable that gates `envGatedArgs`
 * taken from the inherited env when it is set there. The merged record is laid
 * over the inherited env at spawn, so without this the agent default would beat
 * a value the user exported or set globally, and the args would disagree with
 * it. The user's own vars still go on top of the result.
 */
export function gatedDefaultEnvVars(
	agent: Pick<AgentConfig, 'defaultEnvVars' | 'envGatedArgs'> | null | undefined,
	inheritedEnv: NodeJS.ProcessEnv | undefined
): Record<string, string> | undefined {
	const envVar = agent?.envGatedArgs?.envVar;
	const inherited = envVar ? inheritedEnv?.[envVar] : undefined;
	if (!envVar || inherited === undefined || isBlankEnvValue(inherited)) {
		return agent?.defaultEnvVars;
	}
	return { ...agent?.defaultEnvVars, [envVar]: inherited };
}

/** Whether a CLI reads an on/off env value as on. Unset, blank and `0` are off. */
function isEnvFlagOn(value: string | undefined): boolean {
	return ['1', 'true', 'yes', 'on'].includes((value ?? '').trim().toLowerCase());
}

/**
 * The model args that carry `effort`, or null to run the model without it.
 *
 * The saved level belongs to whichever model the user picked it for, so it can
 * outlive that model. It is sent only when the chosen model lists it and stays
 * saved either way: naming a level the model or the installed CLI does not know
 * fails the turn, and leaving it off never does.
 */
function buildModelEffortArgs(
	build: NonNullable<AgentConfig['modelEffortArgs']>,
	model: unknown,
	effort: string,
	support: OpenCodeEffortSupport | undefined
): string[] | null {
	const modelRef = typeof model === 'string' ? model.trim() : '';
	const levels = modelRef ? support?.levelsFor(modelRef) : undefined;
	if (support && levels?.includes(effort)) return build(modelRef, effort, support.form);

	if (levels) {
		logger.info('Effort left off: the chosen model does not list it', LOG_CONTEXT, {
			model: modelRef,
			effort,
			levels,
		});
	} else {
		logger.warn(
			modelRef
				? "Effort left off: the model's levels are not known"
				: 'Effort left off: this provider needs a model to be chosen',
			LOG_CONTEXT,
			{ model: modelRef, effort }
		);
	}
	return null;
}

/** Apply agent configuration overrides (custom args, env vars, model selection) to base args. */
export function applyAgentConfigOverrides(
	agent: AgentConfigOverridable | AgentDefinition | AgentConfig | null | undefined,
	baseArgs: string[],
	overrides: AgentConfigOverrides
): AgentConfigResolution {
	let finalArgs = [...baseArgs];
	const agentConfigValues = overrides.agentConfigValues ?? {};
	let modelSource: AgentConfigResolution['modelSource'] = 'default';
	let modelEffortArgs: string[] | null = null;
	let modelId: string | undefined;
	let effort: string | undefined;

	// Flags that read-only mode pins (e.g. OpenCode's `--agent plan`). Config
	// options and custom args repeating one of these are dropped below so the
	// user's plan-mode intent isn't overridden later on the command line.
	const { flags: readOnlyPinnedFlags, valueTakingFlags: readOnlyValueTakingFlags } =
		overrides.readOnlyMode
			? classifyReadOnlyFlags(agent?.readOnlyArgs ?? [])
			: { flags: new Set<string>(), valueTakingFlags: new Set<string>() };

	if (agent && agent.configOptions) {
		for (const option of agent.configOptions) {
			if (!option.argBuilder) {
				continue;
			}

			let value: any;
			if (option.key === 'model') {
				// `auto` is Maestro's word for "route this turn", never a model a
				// provider knows. A launch that arrives here still carrying it came
				// from a surface with no Auto path, so it gets no session model and
				// runs on the agent's default, the same as a turn with no decision.
				const sessionModel = isAutoModel(overrides.sessionCustomModel)
					? undefined
					: overrides.sessionCustomModel;
				if (sessionModel !== undefined && sessionModel !== '') {
					value = sessionModel;
					modelSource = 'session';
				} else if (agentConfigValues[option.key] !== undefined) {
					value = agentConfigValues[option.key];
					modelSource = 'agent';
				} else {
					value = option.default;
					modelSource = 'default';
				}
				const savedEffort = overrides.sessionCustomEffort || agentConfigValues.reasoningEffort;
				if (agent.modelEffortArgs && savedEffort) {
					modelEffortArgs = buildModelEffortArgs(
						agent.modelEffortArgs,
						value,
						savedEffort,
						overrides.effortSupport
					);
				}
			} else if (
				(option.key === 'effort' || option.key === 'reasoningEffort') &&
				overrides.sessionCustomEffort !== undefined &&
				overrides.sessionCustomEffort !== ''
			) {
				// Empty means "cleared" and falls through to the agent-level config, the
				// same rule `model` uses above - and the same order the effort pill shows
				// (tab > agent override > agent config).
				value = overrides.sessionCustomEffort;
			} else {
				value =
					agentConfigValues[option.key] !== undefined
						? agentConfigValues[option.key]
						: option.default;
			}
			if (option.key === 'model' && typeof value === 'string' && value) modelId = value;
			if (
				(option.key === 'effort' || option.key === 'reasoningEffort') &&
				typeof value === 'string' &&
				value
			) {
				effort = value;
			}

			// Type assertion needed because AgentConfigOption is a discriminated union
			// and we're handling all types generically here
			const argBuilderFn = option.argBuilder as (value: unknown) => string[];
			const builtArgs = (option.key === 'model' ? modelEffortArgs : null) ?? argBuilderFn(value);
			const optionArgs = stripFlags(builtArgs, readOnlyPinnedFlags, readOnlyValueTakingFlags);

			if (optionArgs.length !== builtArgs.length) {
				logger.debug(
					`Dropped config option "${option.key}" args that conflict with read-only mode`,
					LOG_CONTEXT
				);
			}

			finalArgs = [...finalArgs, ...optionArgs];
		}
	}

	const effectiveCustomArgs = overrides.omitCustomArgs
		? undefined
		: (overrides.sessionCustomArgs ?? agentConfigValues.customArgs);
	let customArgsSource: AgentConfigResolution['customArgsSource'] = overrides.omitCustomArgs
		? 'none'
		: overrides.sessionCustomArgs
			? 'session'
			: agentConfigValues.customArgs
				? 'agent'
				: 'none';

	const cyberArgs =
		overrides.sessionCyberAccessProgram && agent?.cyberAccessProgramArgs
			? agent.cyberAccessProgramArgs(overrides.sessionCyberAccessProgram)
			: [];
	// Flags Maestro already set from a typed field. Codex refuses a repeated one
	// and OpenCode 1.x reads it as a list, so a copy in the custom args is dropped.
	const ownedFlags = new Set(cyberArgs.length > 0 ? [cyberArgs[0]] : []);
	if (modelEffortArgs?.includes(OPENCODE_VARIANT_FLAG)) ownedFlags.add(OPENCODE_VARIANT_FLAG);
	const parsedCustomArgs = stripFlags(
		stripFlags(
			parseCustomArgs(effectiveCustomArgs, agent?.id === 'grok'),
			readOnlyPinnedFlags,
			readOnlyValueTakingFlags
		),
		ownedFlags,
		ownedFlags
	);
	if (parsedCustomArgs.length > 0) {
		finalArgs = [...finalArgs, ...parsedCustomArgs];
	} else {
		customArgsSource = 'none';
	}
	finalArgs = [...finalArgs, ...cyberArgs];
	if (agent?.id === 'grok') {
		finalArgs = resolveGrokModelEffortArgs(finalArgs, overrides.grokEffortMenu);
	}
	if (agent?.id === 'antigravity') {
		// An effort-suffixed model id plus a different --effort is a hard error in
		// agy; resolve the pair here so every surface (tab, Auto Run hint, Cue,
		// custom args) sends one the CLI accepts. The SDK path reads modelId and
		// effort, so they get the same resolution.
		finalArgs = resolveAntigravityModelEffortArgs(finalArgs);
		// The SDK path sends modelId and effort, so they come from the same
		// last-wins flags the CLI reads; a configured value stands when no flag
		// names that axis.
		const flags = readAntigravityModelEffortArgs(finalArgs);
		const selected = resolveAntigravitySelection(flags.model ?? modelId, flags.effort ?? effort);
		modelId = selected.model;
		effort = selected.effort;
	}

	// Env vars: agent defaults (lowest), then ONE user-configured set on top. The
	// session's own vars REPLACE the provider-level set rather than layering over
	// it, so an agent that sets any var of its own receives none of the provider's.
	// Usage attribution follows the same rule (`effectiveAgentCustomEnvVars`).
	const userEnvVars =
		overrides.sessionCustomEnvVars ??
		(agentConfigValues.customEnvVars as Record<string, string> | undefined);
	const agentDefaultEnvVars = gatedDefaultEnvVars(agent, overrides.inheritedEnv);

	// Start with agent defaults, then layer on user config
	let effectiveCustomEnvVars: Record<string, string> | undefined;
	if (agentDefaultEnvVars || userEnvVars) {
		effectiveCustomEnvVars = {
			...(agentDefaultEnvVars || {}),
			...(userEnvVars || {}),
		};
	}

	// Read-only values come last, as at the desktop and CLI spawns: a user var must
	// not replace the config that keeps the turn read-only.
	if (overrides.readOnlyMode && agent?.readOnlyEnvOverrides) {
		effectiveCustomEnvVars = { ...effectiveCustomEnvVars, ...agent.readOnlyEnvOverrides };
	}

	const gate = agent?.envGatedArgs;
	if (gate && isEnvFlagOn(effectiveCustomEnvVars?.[gate.envVar])) {
		finalArgs = [...finalArgs, ...gate.args];
	}

	// Config options and custom args were appended after `buildAgentArgs()` put
	// the resume selector last; put it back behind them.
	finalArgs = placeResumeSelectorLast(agent, finalArgs);

	// An explicitly empty user record still replaces the provider environment.
	// Preserve it and its source so callers cannot restore that environment via
	// a fallback intended only for absent configuration.
	const hasEnvVars =
		userEnvVars != null ||
		(effectiveCustomEnvVars && Object.keys(effectiveCustomEnvVars).length > 0);
	const customEnvSource: AgentConfigResolution['customEnvSource'] = overrides.sessionCustomEnvVars
		? 'session'
		: agentConfigValues.customEnvVars
			? 'agent'
			: 'none';

	return {
		args: finalArgs,
		effectiveCustomEnvVars: hasEnvVars ? effectiveCustomEnvVars : undefined,
		customArgsSource,
		customEnvSource: hasEnvVars ? customEnvSource : 'none',
		modelSource,
		modelId,
		effort,
	};
}

/**
 * `args` naming `model` with the provider's own model flag (`modelArgs`): the
 * value of every such flag already in the list is replaced, and the flag is
 * appended when the list has none. Appended is where `applyAgentConfigOverrides`
 * puts a model, after any subcommand, which is where Codex reads `-m`.
 *
 * For a launch whose model is decided after its arguments were built (an agent's
 * model source). Replacing matters: a second flag beside the agent's stored
 * model leaves the CLI to pick one, and the stored model names something the
 * target's server does not serve.
 *
 * Reads `modelArgs` as `[flag, value]`, which is what every provider with a
 * model flag returns. Null for a provider that has none.
 */
export function replaceModelArg(
	agent: Pick<AgentDefinition, 'modelArgs'> | null | undefined,
	args: readonly string[],
	model: string
): string[] | null {
	const built = agent?.modelArgs?.(model);
	const flag = built?.[0];
	if (!built || !flag) return null;

	const next: string[] = [];
	let replaced = false;
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === flag) {
			next.push(flag, model);
			replaced = true;
			// The value that followed the flag is dropped with it.
			index++;
		} else if (arg.startsWith(`${flag}=`)) {
			next.push(`${flag}=${model}`);
			replaced = true;
		} else {
			next.push(arg);
		}
	}
	return replaced ? next : [...next, ...built];
}

/**
 * `args` with `subcommandArgs` placed where the provider's batch subcommand
 * reads its options: right after the subcommand (`batchModePrefix`) when the
 * list starts with it, and at the front for a launch that has none. For a
 * launch whose mode is decided after its arguments were built (an agent's Run
 * on target), and never appended, so they cannot land behind a `--` separator.
 * An argument the list already carries is not added a second time.
 */
export function placeSubcommandArgs(
	agent: Pick<AgentDefinition, 'batchModePrefix'> | null | undefined,
	args: readonly string[],
	subcommandArgs: readonly string[]
): string[] {
	const added = subcommandArgs.filter((arg) => !args.includes(arg));
	if (added.length === 0) return [...args];
	const prefix = agent?.batchModePrefix ?? [];
	const at =
		prefix.length > 0 && prefix.every((part, index) => args[index] === part) ? prefix.length : 0;
	return [...args.slice(0, at), ...added, ...args.slice(at)];
}

/** Resolve the effective context window size from session, agent config, or defaults. */
export function getContextWindowValue(
	agent: AgentConfig | null | undefined,
	agentConfigValues: Record<string, any>,
	sessionCustomContextWindow?: number
): number {
	// Session-level override takes priority
	if (typeof sessionCustomContextWindow === 'number' && sessionCustomContextWindow > 0) {
		return sessionCustomContextWindow;
	}
	// Fall back to agent-level config
	const contextWindowOption = agent?.configOptions?.find(
		(option) => option.key === 'contextWindow' && option.type === 'number'
	);
	// Extract default value, ensuring it's a number (contextWindow should always be a number config)
	const defaultValue = contextWindowOption?.default;
	const contextWindowDefault = typeof defaultValue === 'number' ? defaultValue : 0;
	return typeof agentConfigValues.contextWindow === 'number'
		? agentConfigValues.contextWindow
		: contextWindowDefault;
}

/**
 * Known YOLO/permission-bypass flags that should be filtered from base args
 * when running in read-only mode. Safety net for agents that embed these
 * flags in their base args without defining yoloModeArgs.
 */
const KNOWN_YOLO_FLAGS = new Set([
	'--dangerously-skip-permissions',
	'--dangerously-bypass-approvals-and-sandbox',
	'--skip-permissions-unsafe',
	'-y',
	'--allow-all',
]);

/**
 * Filters YOLO/permission-bypass flags from agent args for read-only mode.
 * Combines agent-specific yoloModeArgs with known static flags.
 */
export function filterYoloArgs(args: string[], agent: { yoloModeArgs?: string[] }): string[] {
	const yoloFlags = new Set(KNOWN_YOLO_FLAGS);
	if (agent.yoloModeArgs) {
		for (const flag of agent.yoloModeArgs) {
			yoloFlags.add(flag);
		}
	}
	return args.filter((arg) => !yoloFlags.has(arg));
}
