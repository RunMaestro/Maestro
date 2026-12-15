/**
 * Cue environment variable sanitizer.
 *
 * Single responsibility: enforce Tier 0 `cue.floor.env-loader-blocklist` across
 * two distinct trust surfaces:
 *
 *   1. `BLOCKED_CUSTOM_ENV_VARS` (`sanitizeCustomEnvVars`): untrusted or
 *      user-supplied custom env overrides (from YAML, session config, or
 *      imported bundles). Blocks core system/shell overrides (`PATH`, `HOME`,
 *      `USER`, `SHELL`, `COMSPEC`, `PATHEXT`), proxy/TLS overrides, and all
 *      loader/hook/runtime injection variables (`LD_*`, `DYLD_*`, etc.), plus
 *      malformed names failing the POSIX identifier regex.
 *
 *   2. `BLOCKED_INHERITED_LOADER_VARS` (`sanitizeInheritedEnv`): inherited
 *      `process.env` handed to spawned Cue children (agent, shell, and CLI
 *      executors). Strips ONLY loader/hook/runtime injection variables (`LD_*`,
 *      `DYLD_*`, `BASH_ENV`, `ENV`, `ZDOTDIR`, `PROMPT_COMMAND`, `IFS`,
 *      `PYTHONSTARTUP`, `PYTHONPATH`, `RUBYOPT`, `PERL5OPT`,
 *      `JAVA_TOOL_OPTIONS`, `_JAVA_OPTIONS`, `GIT_SSH_COMMAND`,
 *      `GIT_EXEC_PATH`, `GIT_EXTERNAL_DIFF`, `SSH_ASKPASS`, `NODE_OPTIONS`,
 *      `ELECTRON_RUN_AS_NODE`, `NODE_TLS_REJECT_UNAUTHORIZED`) while
 *      preserving `PATH`, `HOME`, `USER`, `SHELL`, `COMSPEC`, `PATHEXT`, and
 *      other legitimate inherited environment variables.
 *
 * Comparison is CASE-INSENSITIVE (we uppercase the incoming name before
 * membership/prefix check). Windows env var lookup is case-insensitive (`Path`
 * and `PATH` refer to the same variable), so a case-sensitive blocklist would
 * let an attacker bypass the guard by spelling `Path` or `Ld_Preload`.
 * The returned `droppedNames` preserves the original casing of the input so
 * operators see what was actually rejected.
 */

import { CALLER_IDENTITY_ENV_VARS } from '../../shared/agentDelegation';

const BLOCKED_LOADER_PREFIXES: readonly string[] = ['LD_', 'DYLD_'];
const CALLER_IDENTITY_ENV_VAR_UPPER: ReadonlySet<string> = new Set(
	CALLER_IDENTITY_ENV_VARS.map((name) => name.toUpperCase())
);

/**
 * Loader, shell-hook, and runtime injection variables stripped from inherited
 * `process.env` before spawning Cue child processes. Never includes `PATH`,
 * `HOME`, `USER`, `SHELL`, `COMSPEC`, or `PATHEXT`.
 */
export const BLOCKED_INHERITED_LOADER_VARS: ReadonlySet<string> = new Set([
	'LD_PRELOAD',
	'LD_LIBRARY_PATH',
	'LD_AUDIT',
	'LD_DEBUG',
	'LD_DYNAMIC_WEAK',
	'LD_ORIGIN_PATH',
	'LD_PROFILE',
	'LD_SHOW_AUXV',
	'LD_USE_LOAD_BIAS',
	'DYLD_INSERT_LIBRARIES',
	'DYLD_LIBRARY_PATH',
	'DYLD_FRAMEWORK_PATH',
	'DYLD_FALLBACK_LIBRARY_PATH',
	'DYLD_FALLBACK_FRAMEWORK_PATH',
	'DYLD_FORCE_FLAT_NAMESPACE',
	'BASH_ENV',
	'ENV',
	'ZDOTDIR',
	'PROMPT_COMMAND',
	'IFS',
	'PYTHONSTARTUP',
	'PYTHONPATH',
	'RUBYOPT',
	'PERL5OPT',
	'JAVA_TOOL_OPTIONS',
	'_JAVA_OPTIONS',
	'GIT_SSH_COMMAND',
	'GIT_EXEC_PATH',
	'GIT_EXTERNAL_DIFF',
	'SSH_ASKPASS',
	'NODE_OPTIONS',
	'ELECTRON_RUN_AS_NODE',
	'NODE_TLS_REJECT_UNAUTHORIZED',
]);

/**
 * Untrusted/custom env override blocklist. Includes every inherited loader/hook
 * variable plus core OS/shell/proxy/TLS override variables.
 */
export const BLOCKED_CUSTOM_ENV_VARS: ReadonlySet<string> = new Set([
	...BLOCKED_INHERITED_LOADER_VARS,
	'PATH',
	'HOME',
	'USER',
	'SHELL',
	'COMSPEC',
	'PATHEXT',
	'HTTP_PROXY',
	'HTTPS_PROXY',
	'ALL_PROXY',
	'SSL_CERT_FILE',
	'NODE_EXTRA_CA_CERTS',
]);

const VALID_ENV_NAME_REGEX = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

export interface SanitizeEnvResult {
	/** Env vars that passed validation and blocklist checks. */
	sanitized: Record<string, string>;
	/** Names removed from the input (bad regex or blocked). Order preserved. */
	droppedNames: string[];
}

function hasBlockedLoaderPrefix(upperName: string): boolean {
	return BLOCKED_LOADER_PREFIXES.some((prefix) => upperName.startsWith(prefix));
}

/**
 * Whether `name` is blocked on inherited `process.env` (loader/hook vars only).
 * Matches case-insensitively against `BLOCKED_INHERITED_LOADER_VARS` and `LD_*` / `DYLD_*`.
 */
export function isBlockedInheritedLoaderEnvVar(name: string): boolean {
	const upper = name.toUpperCase();
	return BLOCKED_INHERITED_LOADER_VARS.has(upper) || hasBlockedLoaderPrefix(upper);
}

/**
 * Whether `name` is blocked on untrusted/user custom env overrides.
 * Matches case-insensitively against `BLOCKED_CUSTOM_ENV_VARS` and `LD_*` / `DYLD_*`.
 */
export function isBlockedCustomEnvVar(name: string): boolean {
	const upper = name.toUpperCase();
	return BLOCKED_CUSTOM_ENV_VARS.has(upper) || hasBlockedLoaderPrefix(upper);
}

/**
 * Sanitize a map of custom environment variables for safe spawn.
 *
 * Returns an always-non-null `sanitized` map and the list of dropped names
 * (empty when nothing was filtered). If `onLog` is provided, emits one warn
 * line per dropped name so the activity journal reflects the sanitization.
 *
 * A `null`/`undefined` input is treated as an empty map (no vars to sanitize)
 * and returns `{ sanitized: {}, droppedNames: [] }`.
 */
export function sanitizeCustomEnvVars(
	vars: Record<string, string> | undefined | null,
	onLog?: (level: string, message: string) => void
): SanitizeEnvResult {
	const sanitized: Record<string, string> = {};
	const droppedNames: string[] = [];

	if (!vars) {
		return { sanitized, droppedNames };
	}

	for (const [name, value] of Object.entries(vars)) {
		if (!VALID_ENV_NAME_REGEX.test(name)) {
			droppedNames.push(name);
			if (onLog) {
				onLog(
					'warn',
					`[CUE] Dropped custom env var "${name}" - name is not a valid POSIX identifier`
				);
			}
			continue;
		}
		// Uppercase before membership/prefix check so Windows-style casing variants
		// (`path`, `PaTh`, `dyld_insert_libraries`) cannot bypass the blocklist.
		// droppedNames still carries the original casing so the warn log matches
		// what the user actually typed.
		if (isBlockedCustomEnvVar(name)) {
			droppedNames.push(name);
			if (onLog) {
				onLog('warn', `[CUE] Dropped custom env var "${name}" - blocklisted for safety`);
			}
			continue;
		}
		sanitized[name] = value;
	}

	return { sanitized, droppedNames };
}

/**
 * Strip loader/hook/runtime injection variables (`BLOCKED_INHERITED_LOADER_VARS`
 * and `LD_*` / `DYLD_*`) from an inherited `process.env` snapshot while keeping
 * `PATH`, `HOME`, `USER`, `SHELL`, `COMSPEC`, `PATHEXT`, and Windows-specific
 * inherited keys intact.
 *
 * Callers that require internal Electron execution (e.g. `cue-cli-executor.ts`
 * or `maestro-p`) MUST apply this filter BEFORE stamping `ELECTRON_RUN_AS_NODE='1'`.
 */
export function sanitizeInheritedEnv(
	env: NodeJS.ProcessEnv | Record<string, string | undefined> | undefined | null,
	onLog?: (level: string, message: string) => void
): SanitizeEnvResult {
	const sanitized: Record<string, string> = {};
	const droppedNames: string[] = [];

	if (!env) {
		return { sanitized, droppedNames };
	}

	for (const [name, value] of Object.entries(env)) {
		if (value === undefined) continue;
		if (isBlockedInheritedLoaderEnvVar(name)) {
			droppedNames.push(name);
			if (onLog) {
				onLog('warn', `[CUE] Stripped inherited loader env var "${name}" - blocklisted for safety`);
			}
			continue;
		}
		if (CALLER_IDENTITY_ENV_VAR_UPPER.has(name.toUpperCase())) {
			droppedNames.push(name);
			continue;
		}
		sanitized[name] = value;
	}

	return { sanitized, droppedNames };
}

/**
 * Exposed for tests and for callers that need to consult the custom-override
 * blocklist without re-declaring it.
 */
export function getBlockedEnvVarNames(): ReadonlySet<string> {
	return BLOCKED_CUSTOM_ENV_VARS;
}

/**
 * Exposed for tests and callers inspecting the inherited-loader blocklist.
 */
export function getBlockedInheritedLoaderVarNames(): ReadonlySet<string> {
	return BLOCKED_INHERITED_LOADER_VARS;
}
