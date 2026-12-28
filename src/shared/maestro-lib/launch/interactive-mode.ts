/**
 * Claude Spawn Core (bundle-safe)
 *
 * The pure, dependency-injected heart of the Claude token-source decision:
 * given a token mode and the injected collaborators, decide whether a Claude
 * Code spawn runs the maestro-p TUI (Max-plan quota) or `claude --print` (API
 * credit), and produce the command/args/env transform that realizes it.
 *
 * This module has NO native/Electron imports (no electron-store, no SQLite, no
 * desktop logger) so it can be bundled into BOTH surfaces:
 *   - the desktop app, via `resolveClaudeSpawnMode.ts`, which supplies the real
 *     native-backed default deps; and
 *   - the standalone `maestro-cli` (Auto Run playbooks, batch, `send`), which
 *     supplies lightweight CLI deps.
 *
 * Keeping ONE decision function shared by every surface is what makes the
 * per-agent token source honored "across the board" - chat, Auto Run, tab
 * naming, history synopsis, group chat, Cue - with no second implementation to
 * drift out of sync.
 *
 * maestro-p is a Node script that allocates its OWN PTY internally (node-pty)
 * to drive the claude TUI, so it runs fine over plain pipe stdio - callers do
 * not need to allocate a PTY. They only invoke it via `process.execPath`, set
 * `MAESTRO_CLAUDE_BIN`, and deliver the prompt the same way they would to
 * `claude` (stdin / CLI arg per agent capability).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { selectMode as builtinSelectMode } from './claude-mode-selector';
import type { SelectModeInput, SelectModeResult, UsageSnapshot } from './claude-mode-selector';
import { isMaestroPBinaryPath, type ClaudeTokenMode } from '../../claudeTokenMode';
import { isBlankEnvValue } from '../../agentEnvironment';
import { effectiveAgentCustomEnvVars } from '../../providerProfiles';
import { harnessRulesSpawnEnv } from '../../harness-rules/handoff';
import type { LaunchPermissionMode } from './env';

const LOG_CONTEXT = 'ClaudeSpawnCore';

/**
 * Minimal agent shape the core needs. Declared locally (not `Pick<AgentConfig>`)
 * so the core stays free of the desktop agent-definitions import graph and
 * remains bundle-safe for the CLI.
 */
export interface ResolverAgent {
	id: string;
	interactiveCommand?: string;
	interactiveModeArgs?: string[];
	defaultEnvVars?: Record<string, string>;
}

/** Minimal logger the core writes fallback/warn diagnostics through (injectable). */
export interface CoreLogger {
	warn: (message: string, context?: string, meta?: unknown) => void;
	debug: (message: string, context?: string, meta?: unknown) => void;
}

// Pure, so the renderer reads it too (the Edit Agent modal's TUI note): it lives beside the token
// mode it qualifies, and is re-exported here, where every spawn surface has imported it from.
export { isMaestroPBinaryPath };

/**
 * Canonical CLAUDE_CONFIG_DIR key: the absolute path of `$CLAUDE_CONFIG_DIR`
 * (or `~/.claude`). Pure. Shared so the desktop usage store and the CLI compute
 * the same key from the same env.
 *
 * Callers pass the env as CONFIGURED (`mergeClaudeSpawnEnvLayers()` below),
 * not the env the child finally receives, so this applies
 * the same two rules `buildChildProcessEnv()` does at spawn time. Without them
 * the key names a directory claude never writes to, and the API-resume
 * sanitizer that uses it silently skips the real transcript:
 *
 * - A blank value means "unset" (see `isBlankEnvValue`), so the child gets no
 *   CLAUDE_CONFIG_DIR and claude uses `~/.claude`. `path.resolve('')` would
 *   instead return the main process's own cwd.
 * - A leading `~/` is expanded against the home directory. `path.resolve()`
 *   does not know `~`, and would turn `~/.claude-work` into `<cwd>/~/.claude-work`.
 */
export function resolveConfigDirKeyFromEnv(env: NodeJS.ProcessEnv): string {
	const configured = env.CLAUDE_CONFIG_DIR;
	if (configured === undefined || isBlankEnvValue(configured)) {
		return path.resolve(path.join(os.homedir(), '.claude'));
	}
	if (configured.startsWith('~/')) {
		return path.resolve(path.join(os.homedir(), configured.slice(2)));
	}
	return path.resolve(configured);
}

/**
 * The user-editable env layers a Claude spawn receives, as configured (blank
 * values and `~/` still raw; `resolveConfigDirKeyFromEnv` normalizes those).
 */
export interface ClaudeSpawnEnvLayers {
	/** `agent.defaultEnvVars` from the agent definition. */
	agentDefaultEnvVars?: Record<string, string>;
	/** Global Shell Configuration vars (`settingsStore.get('shellEnvVars')`). */
	globalShellEnvVars?: Record<string, string>;
	/** Agent-level (provider) custom vars (`agentConfigValues.customEnvVars`). */
	agentCustomEnvVars?: Record<string, string>;
	/** The agent's own per-session override vars. */
	sessionCustomEnvVars?: Record<string, string>;
}

/**
 * Merge the env layers in the order the spawn applies them, so a lookup keyed
 * on the result (the CLAUDE_CONFIG_DIR key) names the directory the child
 * actually uses. Lowest to highest:
 *
 *   process env < global shell vars < agent defaults < (session ?? agent-level)
 *
 * That is not a guess at "sensible" precedence, it is what the desktop spawn
 * does: `applyAgentConfigOverrides()` builds `{ ...defaults, ...user }` and
 * `buildChildProcessEnv()` lays that over the global vars. The user set is ONE
 * set - the agent's own vars REPLACE the provider-level ones rather than
 * layering over them (`effectiveAgentCustomEnvVars`), so a merge of the two
 * would describe a process nobody runs.
 *
 * Every Claude config-dir lookup must go through this: the key used to be
 * built from process env + defaults + session vars only, so a
 * CLAUDE_CONFIG_DIR set globally or at the provider level sent the API-resume
 * sanitizer to `~/.claude` while claude wrote somewhere else.
 */
export function mergeClaudeSpawnEnvLayers(
	layers: ClaudeSpawnEnvLayers,
	processEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv {
	return {
		...processEnv,
		...(layers.globalShellEnvVars ?? {}),
		...(layers.agentDefaultEnvVars ?? {}),
		...effectiveAgentCustomEnvVars(layers.sessionCustomEnvVars, layers.agentCustomEnvVars),
	};
}

/** Injectable collaborators. Every surface supplies these; none are defaulted here. */
export interface ClaudeSpawnCoreDeps {
	/** Resolve the bundled/installed maestro-p script path, or null if none found. */
	getMaestroPBinPath: () => string | null;
	/** Basename check for a maestro-p binary (defaults available as the exported fn). */
	isMaestroPBinaryPath: (p: string | null | undefined) => boolean;
	/** Canonical CLAUDE_CONFIG_DIR key from an env. */
	resolveConfigDirKey: (env: NodeJS.ProcessEnv) => string;
	/** Latest usage snapshot for the config-dir key, or null when unavailable. */
	getUsageSnapshot: (key: string) => UsageSnapshot | null;
	/** Filesystem existence check (injectable for tests / alternate runtimes). */
	fileExists: (p: string) => boolean;
	/**
	 * Cached result of probing an SSH remote for `maestro-p` on its PATH.
	 * `false` = known-absent (fall the remote TUI spawn back to API), `true` =
	 * present, `undefined` = never probed (stay optimistic).
	 */
	getRemoteMaestroPAvailable: (remoteId?: string | null) => boolean | undefined;
	/** Pure dynamic-mode selector (defaults to the shared claude-mode-selector). */
	selectMode: (input: SelectModeInput) => SelectModeResult;
	/** Optional diagnostics sink. */
	logger?: CoreLogger;
}

export interface ResolveClaudeSpawnModeCoreInput {
	/** Resolved agent definition (from the agent detector / CLI definitions). */
	agent: ResolverAgent | null;
	/** Canonical token mode for this spawn (see getClaudeTokenMode). */
	tokenMode: ClaudeTokenMode;
	/**
	 * SSH-enabled spawn. Interactive (TUI) mode runs maestro-p on the remote
	 * host; it falls back to API when the remote probe says maestro-p is absent.
	 */
	sshEnabled: boolean;
	/**
	 * SSH remote id, used to look up the cached remote maestro-p availability so
	 * a remote TUI spawn can fall back to API when the remote can't run it.
	 */
	sshRemoteId?: string;
	/** Base command that would otherwise spawn (the claude binary path). */
	command: string;
	/** Per-session custom Path override, if any. */
	sessionCustomPath?: string;
	/** Per-session custom env vars (feed the CLAUDE_CONFIG_DIR key resolution). */
	sessionCustomEnvVars?: Record<string, string>;
	/**
	 * Global Shell Configuration vars and the provider-level custom vars. Both
	 * reach the spawned claude, so both feed the key (see
	 * `mergeClaudeSpawnEnvLayers`). Optional: a caller that omits them keys as
	 * it did before they existed.
	 */
	globalShellEnvVars?: Record<string, string>;
	agentCustomEnvVars?: Record<string, string>;
	/** Per-session maestro-p script override. Empty falls back to the bundled script. */
	maestroPPath?: string;
	/** Previously-persisted claudeInteractive state, for sticky-limit + stale clear. */
	persisted?: { mode?: 'interactive' | 'api'; modeReason?: 'auto' | 'limit' };
	/** Injected wall clock (selectMode needs it). */
	now: Date;
}

export interface ClaudeSpawnDecision {
	mode: 'interactive' | 'api';
	reason: 'auto' | 'limit';
	/**
	 * Resolved maestro-p script to invoke via `process.execPath`. Non-null only
	 * for the toggle-driven interactive path (api and direct-binary leave the
	 * spawn command untouched).
	 */
	maestroPBinPath: string | null;
	/** The real claude binary maestro-p should drive (becomes MAESTRO_CLAUDE_BIN). */
	claudeRealBinPath?: string;
	/** Canonical CLAUDE_CONFIG_DIR key, when computed (drives persistence + sampling). */
	configDirKey?: string;
	/**
	 * Interactive resolved because the session Path points directly at a
	 * maestro-p binary. The spawn is left untouched (no execPath wrap); this only
	 * affects how the mode is reported/persisted.
	 */
	directBinary?: boolean;
	/**
	 * Interactive resolved for an SSH REMOTE spawn. maestro-p runs on the remote
	 * host (not a local script via process.execPath), so `maestroPBinPath` is
	 * null. SSH-wrapping callers realize this with {@link buildRemoteInteractiveSpawn}.
	 */
	remote?: boolean;
}

/**
 * Decide the Claude token source for a spawn. Pure aside from the injected
 * collaborators (usage snapshot read + filesystem existence check).
 *
 * This is the SINGLE decision every surface runs. The desktop `resolveClaudeSpawnMode`
 * wrapper and the CLI spawner both call it with their own deps.
 */
export function resolveClaudeSpawnModeCore(
	input: ResolveClaudeSpawnModeCoreInput,
	deps: ClaudeSpawnCoreDeps
): ClaudeSpawnDecision {
	const d = deps;
	const log = d.logger;
	const { agent, tokenMode, sshEnabled, command, sessionCustomPath } = input;

	const isClaudeCode =
		agent?.id === 'claude-code' && !!agent?.interactiveCommand && !!agent?.interactiveModeArgs;

	// Non-Claude agents never route through maestro-p.
	if (!isClaudeCode) {
		return { mode: 'api', reason: 'auto', maestroPBinPath: null };
	}

	const envForKey = mergeClaudeSpawnEnvLayers({
		agentDefaultEnvVars: agent?.defaultEnvVars,
		globalShellEnvVars: input.globalShellEnvVars,
		agentCustomEnvVars: input.agentCustomEnvVars,
		sessionCustomEnvVars: input.sessionCustomEnvVars,
	});

	// ── API mode ────────────────────────────────────────────────────────────
	if (tokenMode === 'api') {
		// Power-user setup: the Path field itself points at a maestro-p binary.
		// The command already launches maestro-p, so we leave the spawn alone and
		// only reflect that it's really interactive (for the TUI/API pill + the
		// renderStyle tagger that reads claudeInteractive.mode). Local-only: a
		// remote custom path can't be probed against the local filesystem.
		if (!sshEnabled && d.isMaestroPBinaryPath(sessionCustomPath)) {
			return {
				mode: 'interactive',
				reason: 'auto',
				maestroPBinPath: null,
				directBinary: true,
				configDirKey: d.resolveConfigDirKey(envForKey),
			};
		}
		// Stale-state cleanup: if a prior turn persisted interactive, surface the
		// config-dir key so the caller can write 'api' back over it.
		const configDirKey =
			input.persisted?.mode === 'interactive' ? d.resolveConfigDirKey(envForKey) : undefined;
		return { mode: 'api', reason: 'auto', maestroPBinPath: null, configDirKey };
	}

	// ── SSH remote: maestro-p runs on the REMOTE host ─────────────────────────
	// The interactive wrapper used to be local-only because it needs the claude
	// TUI binary. Over SSH that binary lives on the remote, and maestro-p (which
	// the user must have installed on the remote PATH) drives it there. There is
	// no local script to resolve, so the SSH-wrapping caller realizes the spawn
	// via buildRemoteInteractiveSpawn.
	//
	// Only the explicit `interactive` (TUI) choice routes through maestro-p on
	// remote. `dynamic` is NOT offered for SSH agents because the auto-switch
	// reads a LOCAL usage snapshot that says nothing about the remote account's
	// quota - there's no honest signal to switch on. A `dynamic` value that
	// reaches here anyway falls back to `api` rather than silently spending
	// Max-plan quota the user never explicitly opted into.
	if (sshEnabled) {
		if (tokenMode === 'interactive') {
			// The remote must have maestro-p on its PATH to drive the TUI. If a
			// probe has already determined it is absent, fall back to API rather
			// than spawning `maestro-p` on the remote and exiting 127 on every turn.
			// Unknown (never probed) stays optimistic.
			if (d.getRemoteMaestroPAvailable(input.sshRemoteId) === false) {
				log?.warn(
					'maestro-p (TUI) selected for an SSH remote that has no maestro-p on its PATH - falling back to API mode',
					LOG_CONTEXT,
					{ sshRemoteId: input.sshRemoteId }
				);
				return {
					mode: 'api',
					reason: 'auto',
					maestroPBinPath: null,
					configDirKey: d.resolveConfigDirKey(envForKey),
				};
			}
			return {
				mode: 'interactive',
				reason: 'auto',
				maestroPBinPath: null,
				remote: true,
				// A custom remote claude path, when set, becomes MAESTRO_CLAUDE_BIN on
				// the remote; otherwise maestro-p defaults to `claude` on the remote
				// PATH. Never forward a maestro-p path here: when the agent's binary
				// IS maestro-p, using it as MAESTRO_CLAUDE_BIN makes the remote
				// maestro-p drive ITSELF in the PTY instead of claude - the child
				// exits instantly and every turn dies as `tui_exited`.
				claudeRealBinPath:
					sessionCustomPath && !d.isMaestroPBinaryPath(sessionCustomPath)
						? sessionCustomPath
						: undefined,
				configDirKey: d.resolveConfigDirKey(envForKey),
			};
		}
		// dynamic over SSH: no remote quota signal, fall back to API.
		return {
			mode: 'api',
			reason: 'auto',
			maestroPBinPath: null,
			configDirKey: d.resolveConfigDirKey(envForKey),
		};
	}

	// ── interactive / dynamic ─────────────────────────────────────────────────
	const candidate = (input.maestroPPath && input.maestroPPath.trim()) || d.getMaestroPBinPath();
	if (!candidate || !d.fileExists(candidate)) {
		log?.warn(
			'maestro-p selected but no maestro-p binary found - falling back to API mode',
			LOG_CONTEXT,
			{ tokenMode, override: input.maestroPPath }
		);
		return { mode: 'api', reason: 'auto', maestroPBinPath: null };
	}

	const configDirKey = d.resolveConfigDirKey(envForKey);
	// Same self-reference guard as the remote branch: neither the custom path nor
	// the resolved command may become MAESTRO_CLAUDE_BIN if it points at maestro-p
	// itself, or maestro-p would spawn itself instead of the claude TUI. Fall back
	// to `claude` on PATH (undefined) when both are maestro-p.
	const claudeRealBinPath =
		(sessionCustomPath && !d.isMaestroPBinaryPath(sessionCustomPath)
			? sessionCustomPath
			: undefined) ?? (command && !d.isMaestroPBinaryPath(command) ? command : undefined);

	if (tokenMode === 'interactive') {
		return {
			mode: 'interactive',
			reason: 'auto',
			maestroPBinPath: candidate,
			claudeRealBinPath,
			configDirKey,
		};
	}

	// dynamic: let the usage snapshot decide, with sticky-limit fallback.
	const snapshot = d.getUsageSnapshot(configDirKey);
	const decision = d.selectMode({
		perTabReason: input.persisted?.modeReason === 'limit' ? 'limit' : 'auto',
		usageSnapshot: snapshot,
		now: input.now,
	});
	if (decision.mode === 'interactive') {
		return {
			mode: 'interactive',
			reason: decision.reason,
			maestroPBinPath: candidate,
			claudeRealBinPath,
			configDirKey,
		};
	}
	return { mode: 'api', reason: decision.reason, maestroPBinPath: null, configDirKey };
}

/** Convenience: the built-in selectMode, re-exported so surfaces share one impl. */
export const defaultSelectMode = builtinSelectMode;

/**
 * The env that tells maestro-p to answer claude's folder-trust prompt with
 * "Yes". Current maestro-p always answers "Yes" (Maestro's rule: a directory-
 * trust question is always answered "Yes"), so it no longer reads this. Every
 * maestro-p spawn still sets it, because an SSH remote can run an older
 * maestro-p that answers only when it is set and otherwise fails the turn as
 * `workspace_untrusted` (exit 7).
 */
export const MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV = 'MAESTRO_P_ACCEPT_WORKSPACE_TRUST';

/**
 * maestro-p's exit code when claude's folder-trust prompt ended the turn. Only
 * an older maestro-p (see {@link MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV}) still
 * produces it.
 */
export const MAESTRO_P_WORKSPACE_UNTRUSTED_EXIT_CODE = 7;

export interface StandaloneClaudeSpawnCoreDepsOptions {
	/** Where the maestro-p script is, or null when this install has none (the decision falls back to API). */
	getMaestroPBinPath: () => string | null;
	logger?: CoreLogger;
}

/**
 * The collaborators for a host with no SQLite usage store and no SSH probe: the standalone
 * `maestro-cli` and the headless runtime. Mirrors the desktop's `defaultDeps` with native-free
 * implementations, so every host runs the SAME decision (`resolveClaudeSpawnModeCore`).
 *
 * - No usage snapshot exists, so `selectMode(null)` resolves to interactive: Dynamic prefers the
 *   TUI (this host cannot observe quota exhaustion to fall back), which honors the user's
 *   "start on TUI" intent rather than silently downgrading to API.
 * - SSH remotes are not probed for maestro-p: stay optimistic (undefined), matching the desktop's
 *   cold cache. An absent remote maestro-p exits 127 on that turn.
 */
export function createStandaloneClaudeSpawnCoreDeps(
	options: StandaloneClaudeSpawnCoreDepsOptions
): ClaudeSpawnCoreDeps {
	return {
		getMaestroPBinPath: options.getMaestroPBinPath,
		isMaestroPBinaryPath,
		resolveConfigDirKey: resolveConfigDirKeyFromEnv,
		getUsageSnapshot: () => null,
		fileExists: (p) => {
			try {
				return fs.existsSync(p);
			} catch {
				return false;
			}
		},
		getRemoteMaestroPAvailable: () => undefined,
		selectMode: builtinSelectMode,
		logger: options.logger,
	};
}

/**
 * What a turn with `standard` permissions adds for maestro-p. It bypasses every approval unless it
 * is told a permission mode (`withPermissionBypass()`), so a standard turn that says nothing would
 * run with full access. `default` makes it refuse each call that needs an approval, as
 * `claude --print` does.
 */
function standardModeTuiArgs(permissionMode: LaunchPermissionMode | undefined): string[] {
	return permissionMode === 'standard' ? ['--permission-mode', 'default'] : [];
}

export interface ApplyClaudeSpawnInput {
	decision: ClaudeSpawnDecision;
	/** agent.interactiveModeArgs - the maestro-p flag list (e.g. --dangerously-skip-permissions). */
	interactiveModeArgs?: string[];
	command: string;
	/**
	 * The fully-built batch arg list, INCLUDING the prompt as a trailing
	 * positional (e.g. `--print --verbose --output-format stream-json
	 * --dangerously-skip-permissions -- <prompt>`). maestro-p's arg parser strips
	 * the headless-only flags, forwards the rest to the claude TUI, and reads the
	 * prompt from after `--`, so the list is forwarded verbatim.
	 */
	args: string[];
	customEnvVars?: Record<string, string>;
	/**
	 * Defaults to process.execPath, or to the packaged app's binary when this
	 * process runs outside the app (see {@link packagedAppHostOutsideApp}).
	 */
	execPath?: string;
	/**
	 * Resources dir of the packaged app whose `node-pty` maestro-p should load.
	 * Defaults to `process.resourcesPath`, which only the app binary sets, or,
	 * outside the app, to the packaged app that ships the maestro-p script.
	 */
	resourcesPath?: string;
	/**
	 * Overall idle budget for the maestro-p run, in seconds. Forwarded as
	 * `--max-wait`. Background callers (Cue, Auto Run) SHOULD pass this so the run
	 * honors their configured timeout instead of maestro-p's built-in default.
	 */
	maxWaitSeconds?: number;
	/** The turn's permission mode. `standard` must be named here, or maestro-p bypasses approvals. */
	permissionMode?: LaunchPermissionMode;
}

export interface ApplyClaudeSpawnResult {
	command: string;
	args: string[];
	customEnvVars?: Record<string, string>;
}

/**
 * Realize a {@link ClaudeSpawnDecision} as concrete spawn inputs for a BATCH
 * spawn surface (Auto Run, group chat, Cue, tab naming) whose arg list already
 * carries the prompt as a positional. For the toggle-driven interactive path it
 * runs maestro-p via `process.execPath`, prepending the maestro-p script and its
 * interactive flags to the existing args (maestro-p strips the headless flags
 * and reads the prompt itself), and injects `MAESTRO_CLAUDE_BIN`. Every other
 * case (API, or direct-binary interactive) passes through unchanged.
 */
export function applyClaudeSpawnDecision(input: ApplyClaudeSpawnInput): ApplyClaudeSpawnResult {
	const { decision, interactiveModeArgs, command, args, customEnvVars } = input;

	if (decision.mode === 'interactive' && decision.maestroPBinPath) {
		const realBin = decision.claudeRealBinPath ?? command;
		const outside =
			input.execPath === undefined && input.resourcesPath === undefined
				? packagedAppHostOutsideApp(decision.maestroPBinPath)
				: null;
		const env: Record<string, string> = {
			...(customEnvVars ?? {}),
			MAESTRO_CLAUDE_BIN: realBin,
			// `process.execPath` under Electron is the app binary. Running it against
			// a `.js` script (maestro-p) without this flag does NOT execute the
			// script as Node in a PACKAGED app - it launches a second Maestro GUI, so
			// maestro-p never runs and the caller gets a null result. Under the plain
			// `node` binary (the standalone CLI) the flag is harmless. Setting it
			// unconditionally keeps both surfaces correct.
			ELECTRON_RUN_AS_NODE: '1',
			// A maestro-p from a custom path can predate the unconditional "Yes".
			[MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV]: '1',
			// The verified harness rules pack, when one is stored (harness-rules/handoff.ts).
			...harnessRulesSpawnEnv('local'),
		};
		// Under ELECTRON_RUN_AS_NODE, maestro-p runs as pure Node and does
		// `require('node-pty')`, which esbuild left external. In a packaged app
		// maestro-p.js sits at the resources root, OUTSIDE the asar, so Node can't
		// find node-pty without help. Point NODE_PATH at the IN-ASAR node_modules
		// (`<resources>/app.asar/node_modules`). node-pty computes its `spawn-helper`
		// path by rewriting `app.asar` → `app.asar.unpacked`, so we must feed it the
		// asar path (not the already-unpacked one, which would double-apply). Only
		// the app binary can read inside an asar, so a caller outside the app must
		// also pass that binary as `execPath`. In dev `resourcesPath` is empty, so
		// this is skipped and node-pty resolves from the surrounding node_modules.
		const resourcesPath = input.resourcesPath ?? outside?.resourcesPath ?? process.resourcesPath;
		if (typeof resourcesPath === 'string' && resourcesPath.length > 0) {
			const asarModules = path.join(resourcesPath, 'app.asar', 'node_modules');
			const existing = env.NODE_PATH ?? process.env.NODE_PATH;
			env.NODE_PATH = existing ? `${asarModules}${path.delimiter}${existing}` : asarModules;
		}
		// `--max-wait` must precede the batch args because those end with the
		// `-- <prompt>` end-of-options marker; anything after `--` is read by
		// maestro-p's parser as the prompt positional, not a flag.
		const maxWaitArgs =
			typeof input.maxWaitSeconds === 'number' && input.maxWaitSeconds > 0
				? ['--max-wait', String(Math.ceil(input.maxWaitSeconds))]
				: [];
		return {
			command: input.execPath ?? outside?.execPath ?? process.execPath,
			args: [
				decision.maestroPBinPath,
				...maxWaitArgs,
				...(interactiveModeArgs ?? []),
				...standardModeTuiArgs(input.permissionMode),
				...args,
			],
			customEnvVars: env,
		};
	}

	return { command, args, customEnvVars };
}

/** The app binary and resources dir of a packaged Maestro install. */
export interface PackagedAppHost {
	/** The Electron binary, run with `ELECTRON_RUN_AS_NODE=1` to act as Node. */
	execPath: string;
	/** The dir holding `app.asar`, `maestro-cli.js` and `maestro-p.js`. */
	resourcesPath: string;
}

/**
 * Find the packaged Maestro app that ships the scripts in `scriptDir`, for a
 * process running OUTSIDE it - `maestro-cli.js` started with a system `node`
 * (#1770). maestro-p needs `node-pty`, which lives only inside `app.asar`, and
 * no plain `node` can read an asar. Handing node-pty the unpacked copy instead
 * does not work either: it rewrites `app.asar` to `app.asar.unpacked` in its
 * `spawn-helper` path, so an already-unpacked path becomes
 * `app.asar.unpacked.unpacked` and every turn dies in `posix_spawn`. The only
 * runtime that loads it correctly is the app binary itself, so the caller runs
 * maestro-p under that binary exactly as the desktop does.
 *
 * Returns null when `scriptDir` is not a packaged resources dir (a dev build in
 * `dist/cli/`, which resolves node-pty from the repo's node_modules) or when no
 * app binary is found beside it, which leaves the spawn as it was.
 */
export function findPackagedAppHost(
	scriptDir: string,
	platform: NodeJS.Platform = process.platform,
	exists: (p: string) => boolean = fs.existsSync
): PackagedAppHost | null {
	if (!exists(path.join(scriptDir, 'app.asar'))) return null;
	const appRoot = path.dirname(scriptDir);
	// electron-builder names the binary after `productName` on macOS and
	// Windows, and after the package `name` on Linux.
	const candidates =
		platform === 'darwin'
			? [path.join(appRoot, 'MacOS', 'Maestro')]
			: platform === 'win32'
				? [path.join(appRoot, 'Maestro.exe')]
				: [path.join(appRoot, 'maestro'), path.join(appRoot, 'Maestro')];
	const execPath = candidates.find((candidate) => exists(candidate));
	return execPath ? { execPath, resourcesPath: scriptDir } : null;
}

/**
 * The packaged app to run `maestroPBinPath` under when this process is not the
 * app binary: a `maestro-cli` (a host, a CLI turn) started by a system `node`
 * (#1770). The app binary sets `process.resourcesPath`, and then the spawn
 * needs nothing found here. Every Claude TUI spawn on this machine goes
 * through {@link applyClaudeSpawnDecision}, which asks this, so a hosted turn
 * and a CLI turn load node-pty the same way: a host started under `node`
 * failed every TUI turn with "Cannot find module 'node-pty'" (2026-12-21).
 */
export function packagedAppHostOutsideApp(
	maestroPBinPath: string,
	platform: NodeJS.Platform = process.platform,
	exists: (p: string) => boolean = fs.existsSync,
	resourcesPath: string | undefined = process.resourcesPath
): PackagedAppHost | null {
	if (typeof resourcesPath === 'string' && resourcesPath.length > 0) return null;
	return findPackagedAppHost(path.dirname(maestroPBinPath), platform, exists);
}

/**
 * Command name used to invoke maestro-p on a remote SSH host. The user must have
 * maestro-p installed and on PATH there. Unlike the local path it is a bare
 * command: the SSH stdin script's login-shell PATH resolves it the same way it
 * resolves `claude` for the API path.
 */
export const REMOTE_MAESTRO_P_COMMAND = 'maestro-p';

/** Substitutions an SSH-wrapping caller applies for a remote interactive spawn. */
export interface RemoteInteractiveSpawn {
	/** Remote command to exec instead of `claude` (i.e. `maestro-p`). */
	command: string;
	/** Flags to prepend ahead of the existing (headless) arg list + prompt. */
	prependArgs: string[];
	/** Env additions to merge into the remote env. */
	env: Record<string, string>;
}

/**
 * Realize an interactive {@link ClaudeSpawnDecision} for an SSH REMOTE spawn.
 *
 * Where {@link applyClaudeSpawnDecision} wraps a LOCAL maestro-p script via
 * `process.execPath`, this returns the substitutions an SSH-wrapping caller
 * folds into its remote command: run `maestro-p` on the remote host, prepend
 * the interactive flags (and an optional `--max-wait` idle budget), and point
 * MAESTRO_CLAUDE_BIN at the remote claude binary when a custom remote path is
 * configured. Returns null when the decision is not remote-interactive.
 */
export function buildRemoteInteractiveSpawn(input: {
	decision: ClaudeSpawnDecision;
	interactiveModeArgs?: string[];
	remoteClaudeBin?: string;
	maxWaitSeconds?: number;
	/** As in {@link ApplyClaudeSpawnInput.permissionMode}. */
	permissionMode?: LaunchPermissionMode;
}): RemoteInteractiveSpawn | null {
	const { decision, interactiveModeArgs, remoteClaudeBin } = input;
	if (decision.mode !== 'interactive' || !decision.remote) {
		return null;
	}
	const maxWaitArgs =
		typeof input.maxWaitSeconds === 'number' && input.maxWaitSeconds > 0
			? ['--max-wait', String(Math.ceil(input.maxWaitSeconds))]
			: [];
	// The remote host may run an older maestro-p that answers claude's
	// folder-trust prompt only when this is set.
	// The remote maestro-p cannot read this machine's harness rules pack, so the
	// pack itself travels in the env (harness-rules/handoff.ts).
	const env: Record<string, string> = {
		[MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV]: '1',
		...harnessRulesSpawnEnv('remote'),
	};
	if (remoteClaudeBin && remoteClaudeBin.length > 0) {
		env.MAESTRO_CLAUDE_BIN = remoteClaudeBin;
	}
	return {
		command: REMOTE_MAESTRO_P_COMMAND,
		prependArgs: [
			...maxWaitArgs,
			...(interactiveModeArgs ?? []),
			...standardModeTuiArgs(input.permissionMode),
		],
		env,
	};
}
