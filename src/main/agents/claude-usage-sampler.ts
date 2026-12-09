/**
 * Claude Usage Sampler
 *
 * Reads Anthropic's OAuth usage endpoint first (`claude-oauth-usage.ts`), and
 * falls back to a `maestro-p --status` spawn when that read is unavailable.
 * Either way it is a swallow-everything async function that returns a
 * `UsageSnapshot` (the camelCase store shape) or `null` on any failure. The mode selector consults the snapshot whenever the per-agent
 * Batch Mode toggle is on; the snapshot store caches it per canonical
 * `CLAUDE_CONFIG_DIR` key.
 *
 * Design choices baked in:
 *
 * - Spawn shape: `process.execPath` invokes the bundled `maestro-p.js` (passed
 *   as `binPath`), so we don't depend on a global `maestro-p` shim on PATH and
 *   the binary's node-script-with-shebang packaging stays valid on Windows
 *   where shebangs aren't honored.
 *
 * - SSH limitation: this spawn is always LOCAL - it does NOT honor a session's
 *   `sshRemoteConfig` / `wrapSpawnWithSsh`, so the snapshot reflects the local
 *   account keyed by `CLAUDE_CONFIG_DIR`, never a remote host's Claude account.
 *   Consumers that act per remote session (notably Auto-Resume On Limit's
 *   `probeAvailability`) must NOT trust this snapshot for an SSH-backed session;
 *   they fall back to a resume-as-probe interval attempt instead.
 *
 * - Env precedence: `process.env` < `customEnvVars` < explicit `configDir`.
 *   Explicit `configDir` wins so a caller cannot accidentally smuggle a
 *   `CLAUDE_CONFIG_DIR` through `customEnvVars` that contradicts the path the
 *   spawner picked. `MAESTRO_CLAUDE_BIN` is intentionally the caller's
 *   responsibility (the spawner already knows the real claude binary path and
 *   threads it via `customEnvVars`).
 *
 * - `configDirKey` canonicalization: we key the returned snapshot by
 *   `resolveConfigDirKey(childEnv)`, NOT by the wire envelope's `config_dir`
 *   echo. The wrapper writes whatever string the maestro-p binary picked
 *   (`process.env.CLAUDE_CONFIG_DIR ?? path.join(os.homedir(), '.claude')`),
 *   which is the same precedence the store uses but exposed to path-form
 *   drift across hosts; pinning the key locally keeps every consumer aligned.
 *
 * - Wire→store transform: snake_case maps to camelCase here so the rest of
 *   Maestro never sees the wire shape. `sampledAt` is set at parse time on
 *   the sampling host (not lifted from the wire) because the TTL clock is
 *   owned here, not by the binary.
 *
 * - Tolerance: scan stdout for the first line that starts with `{` instead
 *   of blindly `JSON.parse(stdout)`. Node 22 occasionally writes
 *   `(node:1234) DeprecationWarning: ...` to stdout, and we don't want a
 *   single stderr-shaped line to nuke an otherwise-good sample.
 *
 * - Failure modes: never throws. Every error path (spawn `ENOENT`, timeout,
 *   non-zero exit, empty stdout, malformed JSON, missing wire fields)
 *   resolves to `null` and emits a Sentry breadcrumb with stage + binPath +
 *   configDir + reason. Full env and full stdout are intentionally NOT
 *   included in the Sentry payload - env leaks PATH / shell vars, stdout
 *   could carry account-level usage data.
 *
 * - execFile choice: node's `execFile` via `util.promisify`, not the
 *   project's `execFileNoThrow`. The helper's options shape requires either
 *   `env` OR an `ExecOptions` carrying `input`/`timeout` (the two are
 *   mutually exclusive), and extending it would be adjacent-system
 *   refactoring out of scope.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import os from 'os';
import path from 'path';
import { promisify } from 'util';

import { isWindows } from '../../shared/platformDetection';
import { captureMessage } from '../utils/sentry';
import { getSnapshot, resolveConfigDirKey, type UsageSnapshot } from '../stores/claudeUsageStore';
import { readClaudeAccountIdentity } from './claude-account-identity';
import { MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV } from './claudeSpawnCore';
import { harnessRulesSpawnEnv } from '../../shared/harness-rules/handoff';
import {
	CLAUDE_OAUTH_USAGE_DEFAULT_TIMEOUT_MS,
	fetchClaudeOAuthUsage,
	type ClaudeOAuthUsage,
} from './claude-oauth-usage';
import { countClaudeResetGrants } from '../../shared/claudeResetGrants';
import { isBlankEnvValue } from '../../shared/agentEnvironment';

const execFileAsync = promisify(execFile);

/** Default timeout - comfortably wider than maestro-p's internal /usage budget. */
const DEFAULT_TIMEOUT_MS = 30_000;

/** maxBuffer cap. The real payload is <1KB; 1MB is paranoia. */
const MAX_BUFFER_BYTES = 1 * 1024 * 1024;

export interface SampleUsageOptions {
	/** Absolute path to `maestro-p.js` (the bundled script, not a PATH lookup). */
	binPath: string;
	/**
	 * Override the `CLAUDE_CONFIG_DIR` passed to the spawn. Wins over any
	 * `customEnvVars.CLAUDE_CONFIG_DIR` smuggled in via the env block.
	 */
	configDir?: string;
	/**
	 * Canonical config-dir key to sample without injecting `CLAUDE_CONFIG_DIR`
	 * into the child env (used for remembered default `~/.claude` accounts and
	 * default-login replays).
	 */
	configDirKey?: string;
	/**
	 * Whether `CLAUDE_CONFIG_DIR` was explicitly set by the agent. Preserved
	 * separately from the resolved directory so default-login accounts never
	 * flip to `true` or fall back to hashed-only Keychain lookup.
	 */
	explicitConfigDir?: boolean;
	/**
	 * Per-spawn env overrides layered onto `process.env`. The caller is
	 * responsible for setting `MAESTRO_CLAUDE_BIN` here when the real claude
	 * binary is not on PATH.
	 */
	customEnvVars?: Record<string, string>;
	/** Override the default 30s wall-clock budget. */
	timeoutMs?: number;
}

/**
 * The wire shape `maestro-p --status` emits on stdout. Local to this module;
 * the store / selector only ever see the canonical camelCase `UsageSnapshot`.
 *
 * `auth_state` is optional for back-compat with older maestro-p builds that
 * didn't emit the field - readers treat its absence as `'authenticated'`.
 */
// `resets_at` is optional per window - claude paints no "Resets ..." row for a
// window with nothing running in it, and rejecting the envelope over that
// discarded the panel's real percentages (see the parser's module docblock).
// `session` is optional too: claude 2.1.317 stopped painting the 5-hour window.
interface StatusWireEnvelope {
	type: 'status';
	auth_state?: 'authenticated' | 'unauthenticated';
	config_dir: string;
	session?: { percent: number; resets_at?: string };
	week_all_models: { percent: number; resets_at?: string };
	/** `unread` marks the parser's 0% placeholder for a section it could not read. */
	week_sonnet_only: { percent: number; resets_at?: string; label?: string; unread?: true };
}

/** Name of the folder, under the OS temp dir, that every `/usage` probe runs in. */
export const USAGE_PROBE_DIR_NAME = 'maestro-claude-usage-probe';

/**
 * The folder `maestro-p --status` starts claude in, created on demand.
 *
 * Every existing location is wrong for it. The home and temp dirs put claude's
 * folder-trust prompt on "No, exit", so the probe quits before /usage renders.
 * An agent's project folder loads that project's hooks, MCP servers, and
 * CLAUDE.md on every refresh tick. So the probe gets a folder of its own, and
 * maestro-p answers the trust prompt for it (it answers every directory-trust
 * prompt "Yes"). claude records that trust per account on the first probe and skips the
 * prompt from then on.
 *
 * Trust grants claude read, edit, and execute rights in the folder, so it must
 * be one no other user can plant a `.claude/settings.json` hook in: a real
 * directory (not a symlink), owned by this user, not group- or world-writable.
 * A look-alike pre-created in a shared `/tmp` fails the check and the sample is
 * skipped instead of trusted. Never the temp dir itself: claude treats every
 * subfolder of a trusted folder as trusted.
 *
 * Resolves to null when the folder cannot be created or fails a check.
 */
export async function ensureUsageProbeDir(baseDir = os.tmpdir()): Promise<string | null> {
	return ensurePrivateProbeDir(USAGE_PROBE_DIR_NAME, baseDir);
}

/**
 * A folder named `name` under `baseDir` (the OS temp dir by default), created
 * on demand and held to the checks ensureUsageProbeDir explains: a real
 * directory owned by this user and writable by no one else. Null when it cannot
 * be created or fails a check.
 */
export async function ensurePrivateProbeDir(
	name: string,
	baseDir = os.tmpdir()
): Promise<string | null> {
	const dir = path.join(baseDir, name);
	try {
		await fs.promises.mkdir(dir, { mode: 0o700 });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return null;
	}
	let stat: fs.Stats;
	try {
		stat = await fs.promises.lstat(dir);
	} catch {
		return null;
	}
	if (stat.isSymbolicLink() || !stat.isDirectory()) return null;
	if (!isWindows()) {
		if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;
		if ((stat.mode & 0o022) !== 0) return null;
	}
	return dir;
}

/**
 * Run `maestro-p --status`, parse the wire envelope, and return a
 * canonicalized `UsageSnapshot`. Resolves to `null` on any failure - see the
 * module docblock for the full list of swallowed failure modes.
 */
export async function sampleUsage(opts: SampleUsageOptions): Promise<UsageSnapshot | null> {
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const deadlineMs = Date.now() + timeoutMs;
	const childEnv = buildMaestroPProbeEnv(opts.customEnvVars, opts.configDir);
	// A remembered default `~/.claude` account or a default-login replay is
	// sampled WITHOUT `CLAUDE_CONFIG_DIR`, even when Maestro's own env has one:
	// on macOS Claude Code files the Keychain login under a different service
	// name when the variable is set, so inheriting it would read the wrong login.
	if (
		opts.configDir === undefined &&
		(opts.explicitConfigDir === false ||
			(opts.configDirKey !== undefined && opts.explicitConfigDir !== true)) &&
		opts.customEnvVars?.CLAUDE_CONFIG_DIR === undefined
	) {
		delete childEnv.CLAUDE_CONFIG_DIR;
	}

	// The canonical key for WHICH account this sample is about. Resolved before
	// the spawn because the failure paths below need it too: `CLAUDE_CONFIG_DIR`
	// can arrive via `customEnvVars` rather than `opts.configDir`, and keying off
	// `opts.configDir` alone collapses two such accounts onto the same
	// home-directory key - one broken account would then mute the other's reports
	// and name the wrong directory in the breadcrumb.
	const hasExplicitEnv =
		opts.configDir !== undefined ||
		(childEnv.CLAUDE_CONFIG_DIR !== undefined && !isBlankEnvValue(childEnv.CLAUDE_CONFIG_DIR));
	const explicitConfigDir: boolean | undefined =
		'explicitConfigDir' in opts ? opts.explicitConfigDir : hasExplicitEnv;
	const configDirKey =
		opts.configDirKey && opts.configDir === undefined && !hasExplicitEnv
			? opts.configDirKey
			: resolveConfigDirKey(childEnv);

	// First choice: Anthropic's OAuth usage endpoint, using the sign-in Claude
	// Code stored for this dir. Sub-second, no TUI, and it carries the reset
	// grants. Any failure (no stored sign-in, expired token, older store
	// format, endpoint change) falls through to the probe below, which works
	// on every Claude Code version and renews an expired token as it runs.
	// Skipped when the agent's env supplies its own credential: the stored
	// sign-in could then be a different account than the one the agent uses.
	if (!hasEnvCredential(childEnv)) {
		const apiRemainingMs = deadlineMs - Date.now();
		if (apiRemainingMs <= 0) {
			void reportFailure('spawn', opts, configDirKey, 'timeout');
			return null;
		}
		const apiBudgetMs = Math.min(apiRemainingMs, CLAUDE_OAUTH_USAGE_DEFAULT_TIMEOUT_MS);
		const api = await fetchClaudeOAuthUsage(configDirKey, apiBudgetMs, explicitConfigDir);
		if (api.ok) return toApiSnapshot(configDirKey, api.usage, explicitConfigDir);
	}

	// Start claude in the private probe folder, where maestro-p answers the
	// folder-trust prompt (see buildMaestroPProbeEnv). See ensureUsageProbeDir
	// for why neither the caller's working directory nor the home dir will do.
	const probeDir = await ensureUsageProbeDir();
	if (!probeDir) {
		void reportFailure('spawn', opts, configDirKey, 'usage probe folder is missing or not private');
		return null;
	}

	const probeRemainingMs = deadlineMs - Date.now();
	if (probeRemainingMs <= 0) {
		void reportFailure('spawn', opts, configDirKey, 'timeout');
		return null;
	}

	let stdout: string;
	try {
		const result = await execFileAsync(process.execPath, [opts.binPath, '--status'], {
			cwd: probeDir,
			env: childEnv,
			encoding: 'utf8',
			maxBuffer: MAX_BUFFER_BYTES,
			timeout: probeRemainingMs,
		});
		stdout = result.stdout;
	} catch (err) {
		void reportFailure('spawn', opts, configDirKey, classifySpawnError(err));
		return null;
	}

	return parseStatusOutput(stdout, opts, configDirKey, explicitConfigDir);
}

/**
 * The environment for running the bundled maestro-p from the main process in a
 * probe folder Maestro owns (the usage sampler, the TUI canary): `process.env`
 * plus `customEnvVars`, `CLAUDE_CONFIG_DIR` set to `configDir` when given, and
 * the four settings every such spawn needs, each explained below.
 */
export function buildMaestroPProbeEnv(
	customEnvVars?: Record<string, string>,
	configDir?: string
): NodeJS.ProcessEnv {
	const childEnv: NodeJS.ProcessEnv = { ...process.env, ...(customEnvVars ?? {}) };
	if (configDir !== undefined) {
		childEnv.CLAUDE_CONFIG_DIR = configDir;
	}

	// `process.execPath` is the Electron binary in a packaged app. Running it
	// against a `.js` script without this flag launches a second GUI instance
	// instead of executing the script as Node - so `maestro-p --status` would
	// never run and the snapshot would always be null. Every other execPath
	// node-script spawn in the app sets this (see `cue-cli-executor.ts`,
	// `maestro-cli-manager.ts`); the sampler was missing it.
	childEnv.ELECTRON_RUN_AS_NODE = '1';

	// Hard guarantee: this read-only `/usage` probe must never be able to launch
	// the Claude OAuth browser. When a config dir holds an expired / needs-consent
	// token (distinct from fully-logged-out, which claude renders inline as
	// "Not logged in · Run /login"), launching the TUI kicks off the OAuth consent
	// flow and opens a browser window - intolerable on an unattended background
	// refresh tick. claude's URL opener uses `$BROWSER` as the launch command when
	// set and does NOT fall back to the system opener, so pointing it at a no-op
	// (`/usr/bin/true` on unix; a nonexistent path on Windows fails closed the same
	// way) makes the consent flow open nothing. The sampler then just times out and
	// skips that account. Login still happens normally in real interactive Claude
	// sessions - those spawn through the process manager, not this sampler.
	childEnv.BROWSER = '/usr/bin/true';

	// Current maestro-p always answers claude's folder-trust prompt "Yes". Every
	// maestro-p spawn still sets this for an older maestro-p that reads it.
	childEnv[MAESTRO_P_ACCEPT_WORKSPACE_TRUST_ENV] = '1';

	// The verified harness rules pack, when one is stored, so a probe (and the TUI
	// canary, which shares this env) answers the dialogs a real turn would.
	Object.assign(childEnv, harnessRulesSpawnEnv('local'));

	// `maestro-p.js` is shipped via `extraResources` at the resources root and
	// `require('node-pty')` (left external by its esbuild bundle). From outside
	// the asar, Node can't find node-pty without help. Point NODE_PATH at the
	// IN-ASAR node_modules (`<resources>/app.asar/node_modules`), NOT the
	// unpacked copy: node-pty's JS loads from the asar (Electron's patched fs
	// reads it; the native `pty.node` is auto-redirected to app.asar.unpacked),
	// and critically node-pty computes its `spawn-helper` path by doing
	// `helperPath.replace('app.asar', 'app.asar.unpacked')`. If we hand it the
	// already-unpacked path, that replace double-applies to
	// `app.asar.unpacked.unpacked` and the helper exec fails with
	// "posix_spawn failed: No such file or directory" - which silently broke
	// every Claude usage sample in packaged builds (empty store, no dashboard
	// tab). Feeding the asar path lets node-pty rewrite it once, correctly.
	// Mirrors resolveClaudeSpawnMode.ts. Only applies to the packaged app; in
	// dev `resourcesPath` is empty and node-pty resolves from the project tree.
	if (typeof process.resourcesPath === 'string' && process.resourcesPath.length > 0) {
		const asarModules = path.join(process.resourcesPath, 'app.asar', 'node_modules');
		childEnv.NODE_PATH = childEnv.NODE_PATH
			? `${asarModules}${path.delimiter}${childEnv.NODE_PATH}`
			: asarModules;
	}

	return childEnv;
}

/** Parse `maestro-p --status` stdout into a snapshot; null (reported) when it does not parse. */
async function parseStatusOutput(
	stdout: string,
	opts: SampleUsageOptions,
	configDirKey: string,
	explicitConfigDir: boolean | undefined
): Promise<UsageSnapshot | null> {
	if (!stdout || stdout.trim().length === 0) {
		void reportFailure('parse', opts, configDirKey, 'empty stdout');
		return null;
	}

	const jsonLine = extractFirstJsonLine(stdout);
	if (jsonLine === null) {
		void reportFailure('parse', opts, configDirKey, 'no json object line found');
		return null;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(jsonLine);
	} catch (err) {
		void reportFailure(
			'parse',
			opts,
			configDirKey,
			`json parse: ${err instanceof Error ? err.message : String(err)}`
		);
		return null;
	}

	if (!isStatusWireEnvelope(parsed)) {
		void reportFailure('parse', opts, configDirKey, 'wire shape rejected by type guard');
		return null;
	}

	// WHO this config dir is logged in as, read straight from
	// `<configDir>/.claude.json`. Stamped onto the snapshot rather than looked
	// up at render time so the dashboard's label and its percentages always
	// describe the same moment: `/login` can repoint a dir at another account
	// between samples, and a row captioned with the new account over the old
	// account's bars would be a worse lie than the directory name it replaces.
	// Best-effort - null just falls back to the directory name downstream.
	const identity = await readClaudeAccountIdentity(configDirKey);

	return {
		sampledAt: new Date().toISOString(),
		configDirKey,
		source: 'probe',
		...(explicitConfigDir !== undefined ? { explicitConfigDir } : {}),
		authState: parsed.auth_state ?? 'authenticated',
		...(identity?.email ? { accountEmail: identity.email } : {}),
		...(identity?.accountUuid ? { accountUuid: identity.accountUuid } : {}),
		...(identity?.organizationName ? { organizationName: identity.organizationName } : {}),
		...(parsed.session ? { session: toStoreWindow(parsed.session) } : {}),
		weekAllModels: toStoreWindow(parsed.week_all_models),
		weekSonnetOnly: parsed.week_sonnet_only.unread
			? keepLastSecondaryWeekReading(configDirKey, parsed.week_sonnet_only)
			: toStoreSecondaryWeek(parsed.week_sonnet_only),
	};
}

/** Env vars that make Claude Code use a credential other than its stored sign-in. */
const ENV_CREDENTIAL_KEYS = [
	'CLAUDE_CODE_OAUTH_TOKEN',
	'ANTHROPIC_API_KEY',
	'ANTHROPIC_AUTH_TOKEN',
];

function hasEnvCredential(env: NodeJS.ProcessEnv): boolean {
	return ENV_CREDENTIAL_KEYS.some((key) => {
		const value = env[key];
		return value !== undefined && !isBlankEnvValue(value);
	});
}

/** An OAuth usage reading as a store snapshot, stamped with the dir's identity. */
async function toApiSnapshot(
	configDirKey: string,
	usage: ClaudeOAuthUsage,
	explicitConfigDir: boolean | undefined
): Promise<UsageSnapshot> {
	const identity = await readClaudeAccountIdentity(configDirKey);
	return {
		sampledAt: new Date().toISOString(),
		configDirKey,
		source: 'api',
		...(explicitConfigDir !== undefined ? { explicitConfigDir } : {}),
		authState: 'authenticated',
		...(identity?.email ? { accountEmail: identity.email } : {}),
		...(identity?.accountUuid ? { accountUuid: identity.accountUuid } : {}),
		...(identity?.organizationName ? { organizationName: identity.organizationName } : {}),
		...(usage.session ? { session: usage.session } : {}),
		weekAllModels: usage.weekAllModels,
		weekSonnetOnly: usage.weekSonnetOnly,
		...(usage.resetGrants ? { resetGrants: countClaudeResetGrants(usage.resetGrants) } : {}),
	};
}

/** Wire secondary weekly window to its store shape, keeping the scraped label. */
function toStoreSecondaryWeek(
	window: StatusWireEnvelope['week_sonnet_only']
): UsageSnapshot['weekSonnetOnly'] {
	return {
		...toStoreWindow(window),
		...(window.label ? { label: window.label } : {}),
	};
}

/**
 * The parser could not read the secondary weekly window this pass and shipped a
 * flagged 0% placeholder. Keep the account's last real reading while it still
 * describes the current window (its reset is still ahead): usage only grows
 * inside a window, so that reading is a floor, where the placeholder is simply
 * wrong. With no such reading the placeholder stands.
 */
function keepLastSecondaryWeekReading(
	configDirKey: string,
	placeholder: StatusWireEnvelope['week_sonnet_only']
): UsageSnapshot['weekSonnetOnly'] {
	const fallback = toStoreSecondaryWeek(placeholder);
	let previous: UsageSnapshot | null;
	try {
		previous = getSnapshot(configDirKey);
	} catch {
		// The cache is context here, not a dependency; a read failure must not
		// cost the sample (the module contract is that sampling never throws).
		return fallback;
	}
	const previousResetsAtMs = previous?.weekSonnetOnly.resetsAt
		? Date.parse(previous.weekSonnetOnly.resetsAt)
		: Number.NaN;
	if (!previous || !Number.isFinite(previousResetsAtMs) || previousResetsAtMs <= Date.now()) {
		return fallback;
	}
	return previous.weekSonnetOnly;
}

/**
 * snake_case wire window to camelCase store window. Absent `resets_at` stays
 * absent rather than becoming `undefined`-valued, so the persisted JSON is the
 * same shape it always was for windows that do carry a reset.
 */
function toStoreWindow(window: { percent: number; resets_at?: string }): {
	percent: number;
	resetsAt?: string;
} {
	return {
		percent: window.percent,
		...(window.resets_at ? { resetsAt: window.resets_at } : {}),
	};
}

/**
 * Locate the first line whose first non-whitespace character is `{`. Tolerates
 * a leading `(node:1234) DeprecationWarning: ...` and any other stderr-shaped
 * prefix node may have leaked onto stdout.
 */
function extractFirstJsonLine(stdout: string): string | null {
	for (const line of stdout.split(/\r?\n/)) {
		if (line.trimStart().startsWith('{')) {
			return line;
		}
	}
	return null;
}

/**
 * Verify the parsed wire object carries every field the camelCase mapping
 * reads. A single missing or wrong-typed field discards the whole sample -
 * a half-populated snapshot would be worse than no snapshot at all.
 */
function isStatusWireEnvelope(obj: unknown): obj is StatusWireEnvelope {
	if (!obj || typeof obj !== 'object') return false;
	const e = obj as Record<string, unknown>;
	if (e.type !== 'status') return false;
	if (typeof e.config_dir !== 'string') return false;
	// `auth_state` is optional; when present it must be one of two values.
	// Anything else is malformed and we reject the whole envelope rather
	// than coercing - a half-typed wire is worse than a missing sample.
	if (
		e.auth_state !== undefined &&
		e.auth_state !== 'authenticated' &&
		e.auth_state !== 'unauthenticated'
	) {
		return false;
	}
	// The session window may be absent (no 5-hour bar on the panel), but when
	// present it must be well-formed like the other two.
	return (
		(e.session === undefined || isWireWindow(e.session)) &&
		isWireWindow(e.week_all_models) &&
		isWireWindow(e.week_sonnet_only)
	);
}

// `resets_at` and `label` are accepted only as strings when present; a window
// carrying just a percentage is valid (see the StatusWireEnvelope comment).
function isWireWindow(value: unknown): value is { percent: number; resets_at?: string } {
	if (!value || typeof value !== 'object') return false;
	const w = value as Record<string, unknown>;
	if (typeof w.percent !== 'number') return false;
	if (w.resets_at !== undefined && typeof w.resets_at !== 'string') return false;
	return w.label === undefined || typeof w.label === 'string';
}

/**
 * Map a spawn-stage exception onto a short reason string. ENOENT / EACCES /
 * timeout each get a stable token so Sentry aggregations stay clean; anything
 * else is included verbatim from the error message.
 */
function classifySpawnError(err: unknown): string {
	if (!err || typeof err !== 'object') {
		return `unknown: ${String(err)}`;
	}
	const e = err as { code?: string; killed?: boolean; signal?: string; message?: string };
	if (e.code === 'ENOENT') return 'ENOENT';
	if (e.code === 'EACCES') return 'EACCES';
	// node's execFile sets killed=true and signal='SIGTERM' when its own
	// timeout fires; absence of `code` distinguishes this from a non-zero
	// process exit that happens to carry a signal field.
	if (e.killed && !e.code) return 'timeout';
	if (typeof e.code === 'string') return `exit: ${e.code}`;
	if (typeof e.code === 'number') return `exit: ${e.code}`;
	return e.message ? `error: ${e.message}` : 'unknown';
}

/**
 * When each failure signature was last reported, per config dir. Every
 * signature keeps its own clock: a dir that alternates between two failures
 * (seen in the field as `exit: 1` and `exit: 143` on the same account) would
 * otherwise look "new" on every flip and report on every tick.
 * Module-level because the sampler is a set of free functions sharing one
 * process; `resetFailureReportingForTests` clears it between cases.
 */
const lastReportedFailure = new Map<string, Map<string, number>>();

/**
 * Re-report a failure that has not changed only this often. Long enough that a
 * permanently broken account costs a handful of events per day instead of one
 * per tick, short enough that an ongoing outage is still visible in Sentry.
 */
export const FAILURE_REREPORT_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Decide whether this failure is worth reporting, and record it either way.
 *
 * The sampler runs on a timer and keeps running after a failure, so a config
 * dir that is broken for a week reported the identical warning on every single
 * tick - one install produced over ten thousand of them, which is most of the
 * project's Sentry volume (MAESTRO-Q2). We report the FIRST occurrence of each
 * distinct (stage, reason) signature per config dir, re-report an unchanged one
 * every `FAILURE_REREPORT_INTERVAL_MS`, and suppress the rest.
 *
 * A successful sample does NOT reset the clock. It used to, and an account that
 * flaps (fail, succeed, fail) then reported on every failing tick. The interval
 * already bounds how long a recurring failure stays quiet, so nothing is hidden
 * for longer than `FAILURE_REREPORT_INTERVAL_MS`.
 *
 * Note what this deliberately does NOT do: it makes no claim that any exit code
 * is expected. Every distinct failure a user hits still reaches Sentry, and a
 * regression that hits many installs still shows up as many events, one per
 * install, instead of being buried under one install's repeats.
 */
function shouldReportFailure(configDirKey: string, signature: string, now: number): boolean {
	let reported = lastReportedFailure.get(configDirKey);
	if (!reported) {
		reported = new Map();
		lastReportedFailure.set(configDirKey, reported);
	}
	const reportedAt = reported.get(signature);
	if (reportedAt !== undefined && now - reportedAt < FAILURE_REREPORT_INTERVAL_MS) {
		return false;
	}
	reported.set(signature, now);
	return true;
}

/** Test-only: drop all remembered failure signatures. */
export function resetFailureReportingForTests(): void {
	lastReportedFailure.clear();
}

/**
 * Emit a Sentry warning breadcrumb with the safe subset of context - stage,
 * binPath, configDir, reason. Full env / full stdout are deliberately omitted.
 *
 * Repeats of an unchanged failure are dropped - see `shouldReportFailure`.
 */
async function reportFailure(
	stage: 'spawn' | 'parse',
	opts: SampleUsageOptions,
	configDirKey: string,
	reason: string
): Promise<void> {
	if (!shouldReportFailure(configDirKey, `${stage}|${reason}`, Date.now())) {
		return;
	}
	await captureMessage('maestro-p --status sample failed', 'warning', {
		stage,
		binPath: opts.binPath,
		configDir: configDirKey,
		reason,
	});
}
