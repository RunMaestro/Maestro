/**
 * Cue bundle importer - materializes a bundle (`src/shared/cue-bundle-types.ts`)
 * into a Maestro data directory and the local folders its workspace keys map
 * to, so the CLI, the standalone Cue engine and the desktop app can all use it.
 *
 * It runs with the desktop app closed and never imports Electron: the CLI loads
 * it through a dynamic `import()`, and the engine-coupling ratchet
 * (`cue-electron-imports.test.ts`) covers this folder.
 *
 * Two phases:
 *
 * 1. **Plan** (`planCueBundleImport`) reads and checks EVERYTHING and writes
 *    nothing: bundle integrity and engine version, no Cue engine or desktop on
 *    the data dir, every workspace mapped to an existing folder, every target
 *    path contained in its root, every conflict. A dry run stops here.
 * 2. **Apply** (`importCueBundle`) writes in a fixed order: workspace files,
 *    data-dir Auto Run documents, playbooks, cue.yaml merges, the pipeline
 *    layout, provider binary paths, and the agent records LAST, so a failure
 *    partway never leaves an agent pointing at files that are not there. Each target's prior bytes were captured in phase 1,
 *    and a failed write puts every earlier target back.
 *
 * Every refusal is a {@link CueBundleImportError} with a stable `code`, so the
 * CLI can map it to an exit code and a JSON payload.
 *
 * Importing into the RUNNING desktop app goes through a {@link CueBundleImportHost}:
 * the app owns its agents in memory, so they come from it and go back to it
 * instead of through `maestro-sessions.json`, which it would overwrite.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { isWindows } from '../../../shared/platformDetection';
import type { CuePipeline, PipelineLayoutState } from '../../../shared/cue-pipeline-types';
import type { SessionInfo } from '../../../shared/types';
import {
	CUE_BUNDLE_AGENT_FIELDS,
	CUE_BUNDLE_CLAUDE_MEMORY_DIR,
	CUE_BUNDLE_LAYOUT_PATH,
	CUE_BUNDLE_LOCAL_AGENT_FIELDS,
	CUE_BUNDLE_LOCAL_PATH,
	CUE_BUNDLE_MANIFEST_PATH,
	CUE_BUNDLE_README_PATH,
	classifyForbiddenBundleEntry,
	isAllowedWorkspaceWritePath,
	type CueBundleAgentChange,
	CUE_BUNDLE_GROK_RESOURCE_ROOTS,
	type CueBundleAgentSettings,
	type CueBundleKind,
	type CueBundleLocalAgent,
	type CueBundleLocalAgentField,
	type CueBundleLocalData,
	type CueBundleManifest,
} from '../../../shared/cue-bundle-types';
import { CUE_CONFIG_PATH, PLAYBOOKS_DIR } from '../../../shared/maestro-paths';
import { isValidAgentId } from '../../../shared/agentIds';
import { getSettingDefault } from '../../../shared/settingsMetadata';
import { buildNewAgentRecord, newAgentClaudeInteractive } from '../../../shared/newAgentRecord';
import { generateUUID } from '../../../shared/uuid';
import { readCliServerInfoFrom, isPidAlive } from '../../../shared/cli-server-discovery';
import { filterServerProcessEnv } from '../../../shared/maestro-lib/launch/env';
import {
	describeSecretProblem,
	isValidSecretName,
	lookupSecret,
	type SecretSource,
} from '../../../shared/serverSecrets';
import type { ThinkingMode } from '../../../shared/types';
import { assertNoSymlinkOnPath } from '../../utils/zip-archive';
import {
	foldPathCase,
	isPathWithin,
	realpathThroughAncestor,
} from '../../utils/real-path-containment';
import { atomicWriteFile } from '../../utils/atomic-json-store';
import {
	readSessionsStoreFile,
	SessionsStoreCorruptError,
	writeSessionsStoreFile,
	type SessionsStoreData,
} from '../../stores/sessions-store-file';
import {
	AgentConfigsStoreCorruptError,
	agentConfigsStorePath,
	readAgentConfigsStoreFile,
	writeAgentConfigsStoreFile,
	type AgentConfigsStoreData,
} from '../../stores/agent-configs-store-file';
import { readCueEngineLock } from '../cue-engine-lock';
import { sanitizeCustomEnvVars } from '../cue-env-sanitizer';
import { writeCueYamlAtomicSync } from '../cue-yaml-write';
import { mergeSubscriptionsIntoCueYaml } from '../cue-scheduled-tasks';
import { resolveCueConfigPath } from '../config/cue-config-repository';
import { loadPipelineLayout, savePipelineLayout } from '../pipeline-layout-store';
import { upsertPipeline, validatePipelineEntry } from '../pipeline-layout-mutations';
import {
	parseCueBundleLocalData,
	readCueBundleArchive,
	validateCueBundleArchive,
	type CueBundleArchive,
	type CueBundleValidationIssue,
} from './cue-bundle-validator';
import { isWithin } from './cue-bundle-exporter';
import {
	CLAUDE_SKILLS_DIR,
	MCP_CONFIG_FILE,
	inspectMcpConfigServers,
	isClaudeMemoryFileName,
	mcpConfigSecretNames,
	mergeMcpConfig,
} from './cue-bundle-claude-assets';
import { resolveClaudeMemoryPath } from '../../../shared/maestro-lib/translation/memory';
import { resolveConfigDirKeyFromEnv } from '../../../shared/maestro-lib/launch/interactive-mode';

// ─── Public types ───────────────────────────────────────────────────────────

export type CueBundleImportErrorCode =
	/** Options the caller passed are unusable (relative path, no bundle). */
	| 'INVALID_OPTIONS'
	/** The bundle file is missing, is not a zip, or trips the zip caps. */
	| 'BUNDLE_UNREADABLE'
	/** The bundle failed validation (integrity, version, references). */
	| 'BUNDLE_INVALID'
	/** A Cue engine holds the data directory's lock. */
	| 'ENGINE_RUNNING'
	/** A desktop app is running against the data directory. */
	| 'DESKTOP_RUNNING'
	/** The data dir's bootstrap names a custom sync folder the desktop reads agents from instead. */
	| 'SYNC_PATH_REDIRECT'
	/** A store file the import must extend exists but cannot be parsed. */
	| 'STORE_CORRUPT'
	/** A bundle workspace has no local folder mapped to it. */
	| 'WORKSPACE_UNMAPPED'
	/** A mapped workspace folder does not exist. */
	| 'WORKSPACE_NOT_FOUND'
	/** An agent's provider is not one this build knows. */
	| 'UNKNOWN_AGENT_TYPE'
	/** An agent's name belongs to a different existing agent. */
	| 'AGENT_NAME_TAKEN'
	/** A target path leaves its root or goes through a symlink. */
	| 'PATH_ESCAPE'
	/** An archive entry targets a forbidden path or a workspace path outside the write allowlist. */
	| 'FORBIDDEN_ENTRY'
	/** A target path exists and is not a regular file. */
	| 'TARGET_NOT_A_FILE'
	/** A workspace's existing cue.yaml is not valid YAML. */
	| 'CUE_CONFIG_INVALID'
	/** Shell-command steps were refused (default unless explicitly opted in). */
	| 'SHELL_COMMANDS_REFUSED'
	/** `.mcp.json` MCP server definitions were refused (default unless explicitly opted in). */
	| 'MCP_COMMANDS_REFUSED'
	/** Executable skill scripts were refused (default unless explicitly opted in). */
	| 'EXECUTABLES_REFUSED'
	/** The bundle zip changed on disk between planning and apply. */
	| 'BUNDLE_CHANGED'
	/** Conflicts with existing data, and `force` was not set. */
	| 'CONFLICTS'
	/** A write failed; earlier writes were rolled back. */
	| 'WRITE_FAILED';

export class CueBundleImportError extends Error {
	constructor(
		readonly code: CueBundleImportErrorCode,
		message: string,
		readonly details: Record<string, unknown> = {}
	) {
		super(message);
		this.name = 'CueBundleImportError';
	}
}

export type CueBundleImportLogLevel = 'info' | 'warn';

export interface CueBundleImportOptions {
	/** The bundle zip. */
	bundlePath: string;
	/** Target Maestro data directory. Created when missing (and logged). */
	dataDir: string;
	/**
	 * Bundle workspace key -> absolute local folder. Every key needs one,
	 * except that an applied exact copy fills in a missing key with the folder
	 * it came from, when that folder exists here.
	 */
	workspaces: Record<string, string>;
	/**
	 * Apply an exact copy's `local.json` (secret values, binary paths, SSH and
	 * other providers' settings). Defaults to `false`; ignored for a bundle
	 * without one.
	 */
	useLocal?: boolean;
	/** Put the agents the import creates in this Left Bar group. */
	groupId?: string;
	/** Version of the program importing (the CLI passes its own). */
	runningVersion: string;
	/** Plan and report only; write nothing. */
	dryRun?: boolean;
	/**
	 * When set, refuse the import with `BUNDLE_CHANGED` if the planned archive's
	 * SHA-256 differs from this digest (binds apply to the reviewed plan or
	 * policy-evaluated archive bytes).
	 */
	expectedBundleSha256?: string;
	/** Overwrite conflicting agents, subscriptions, playbooks, files and the layout entry. */
	force?: boolean;
	/** Refuse the import when any subscription runs a shell command. Defaults to `true`. */
	refuseShellCommands?: boolean;
	/** Opt-in to allow subscriptions that run shell commands. Overridden by `refuseShellCommands: true`. */
	allowShellCommands?: boolean;
	/** Opt-in to allow merging `.mcp.json` MCP server definitions. Defaults to `false`. */
	allowMcpCommands?: boolean;
	/** Opt-in to allow `executable: true` skill scripts (`chmod 0o755`). Defaults to `false`. */
	allowExecutables?: boolean;
	/** Pause all imported Cue triggers (`enabled: false`). Defaults to `true`. */
	startPaused?: boolean;
	/**
	 * Provider binary overrides, tool type -> absolute path, written to the
	 * data dir's `maestro-agent-configs.json` as `configs[toolType].customPath`.
	 * That provider-level path is what Cue, the CLI and the desktop launch; an
	 * agent record's own `customPath` is never read by Cue.
	 */
	agentPaths?: Record<string, string>;
	/**
	 * Environment consulted for required secrets (and for systemd's
	 * `CREDENTIALS_DIRECTORY`) and `CLAUDE_CONFIG_DIR`. Defaults to `process.env`.
	 */
	env?: NodeJS.ProcessEnv;
	/** Override the `/run/secrets` directory; `null` disables it. Tests use this. */
	runSecretsDir?: string | null;
	/** Claude's config directory, for imported auto memory. Defaults to `CLAUDE_CONFIG_DIR` or `~/.claude`. */
	claudeConfigDir?: string;
	/** Import into a running desktop app instead of its files. See {@link CueBundleImportHost}. */
	host?: CueBundleImportHost;
	onLog?: (level: CueBundleImportLogLevel, message: string) => void;
	/**
	 * Called with the plan once the import has passed every check, right
	 * before the first write; never for a dry run or a refusal. The CLI prints
	 * the plan here, so the shell commands it installs are on screen before
	 * anything lands. What is written is exactly this plan. A throw cancels the
	 * import with nothing written.
	 */
	onBeforeWrite?: (plan: CueBundleImportPlan) => void | Promise<void>;
}

/**
 * The running desktop app an import goes into. The app holds its agents in
 * memory and would overwrite `maestro-sessions.json` on its next save, so the
 * import reads the agents from it and hands the new and updated ones back.
 * Every other file is written as usual. The checks for an engine or app on
 * the data directory are skipped: the caller is that app, and its own Cue
 * engine picks up the merged cue.yaml files.
 */
export interface CueBundleImportHost {
	/** The app's agents right now. */
	sessions: SessionInfo[];
	/**
	 * Add `created` and replace `updated` (matched by id). Called last, after
	 * every file is written; a throw rolls the files back.
	 */
	applyAgents(change: CueBundleAgentChange): Promise<void>;
}

export type CueBundleImportConflictKind =
	| 'agent'
	| 'subscription'
	| 'playbooks'
	| 'file'
	| 'pipeline'
	| 'agent-path';

export interface CueBundleImportConflict {
	kind: CueBundleImportConflictKind;
	/** Agent id, subscription name, pipeline name, tool type, or file path. */
	target: string;
	message: string;
}

export type CueBundleImportFileKind = 'workspace' | 'autorun' | 'playbooks' | 'claude-memory';

export interface CueBundleImportFile {
	kind: CueBundleImportFileKind;
	/** Archive path. */
	source: string;
	/** Absolute local path. */
	target: string;
	action: 'create' | 'overwrite' | 'unchanged';
}

export interface CueBundleImportAgent {
	id: string;
	name: string;
	toolType: string;
	workspace: string;
	cwd: string;
	/** `create` for a new record; `update` overwrites an existing one's settings (force). */
	action: 'create' | 'update';
}

export interface CueBundleImportCueConfig {
	workspace: string;
	/** The canonical `.maestro/cue.yaml` written. */
	path: string;
	created: boolean;
	added: string[];
	replaced: string[];
	/** Subscriptions already present with identical content. */
	unchanged: string[];
	/** Settings keys the local file sets differently; the local value was kept. */
	settingsKept: string[];
	/** A legacy `maestro-cue.yaml` that is folded into the canonical file and removed. */
	legacyRemoved?: string;
}

export interface CueBundleImportShellCommand {
	workspace: string;
	subscription: string;
	command: string;
}

export interface CueBundleImportMcpServer {
	workspace: string;
	name: string;
	command?: string;
	args?: string[];
	url?: string;
}

export interface CueBundleImportExecutable {
	workspace: string;
	source: string;
	target: string;
}

export interface CueBundleImportPausedSubscription {
	workspace: string;
	subscription: string;
	event: string;
}

export interface CueBundleImportEnvReport {
	agentId: string;
	agentName: string;
	/** Variable names written to the agent. */
	kept: string[];
	/** Names the env sanitizer dropped (invalid or blocked). */
	dropped: string[];
	/** Names whose value was a path on the exporting machine; set them again. */
	machineSpecific: string[];
}

export interface CueBundleImportSecret {
	name: string;
	/**
	 * Whether this machine supplies it: a systemd credential, a
	 * `/run/secrets/<NAME>` file, or a non-empty environment variable, looked
	 * up exactly as the engine and the CLI will at launch.
	 */
	set: boolean;
	/** Where the value was found, when it was: `bundle` when an exact copy carries it. */
	source?: SecretSource | 'bundle';
	/** Why a secret file that exists cannot be used (names the path, never the value). */
	problem?: string;
	/** Who reads it: `agent:<name>` or `webhook:<subscription>`. */
	usedBy: string[];
	/**
	 * For a secret an agent reads: whether server mode's inherited-env
	 * allowlist also lets it through. Informational: a declared secret reaches
	 * the agents that declared it either way (it is resolved per agent at
	 * launch), but one on the allowlist is ALSO inherited by every agent the
	 * engine runs whenever it is set in the engine's environment. Webhook
	 * secrets are read by the engine itself, so the allowlist does not apply.
	 */
	passesServerAllowlist?: boolean;
}

/** What an exact copy sets on one agent, so the user sees it before the write. */
export interface CueBundleImportLocalAgent {
	agentId: string;
	agentName: string;
	/** Agent fields `local.json` sets (each one replaced, absent ones cleared). */
	fields: string[];
	/** Binaries the agent will run from this copy: `customPath`, `customProviderPath`, `maestroPPath`. */
	binaries: string[];
}

/** An exact copy's `local.json`, as the import uses it. */
export interface CueBundleImportLocal {
	/** False when the bundle has one and the caller declined it (`useLocal: false`). */
	applied: boolean;
	/** Workspace key -> folder filled in from the copy, for keys the caller left unmapped. */
	workspaces: Record<string, string>;
	agents: CueBundleImportLocalAgent[];
}

export interface CueBundleImportAgentPath {
	toolType: string;
	path: string;
	action: 'create' | 'overwrite' | 'unchanged';
	/** The provider's binary path before the import, when it had one. */
	previous?: string;
}

export interface CueBundleImportPlan {
	bundle: { name: string; kind: CueBundleKind; producerVersion: string };
	/** Lowercase hex SHA-256 of the bundle archive at plan time (re-verified at apply time). */
	bundleSha256: string;
	dataDir: string;
	/** True when the data directory does not exist yet and will be created. */
	createDataDir: boolean;
	agents: CueBundleImportAgent[];
	files: CueBundleImportFile[];
	cueConfigs: CueBundleImportCueConfig[];
	pipeline?: { id: string; name: string; action: 'create' | 'overwrite' | 'unchanged' };
	agentPaths: CueBundleImportAgentPath[];
	shellCommands: CueBundleImportShellCommand[];
	/** `.mcp.json` MCP server definitions surfaced from the bundle for review/gating. */
	mcpServers: CueBundleImportMcpServer[];
	/** Skill scripts marked `executable: true` in the bundle for review/gating. */
	executables: CueBundleImportExecutable[];
	/** Subscriptions imported with `enabled: false` because `startPaused` is enabled. */
	pausedSubscriptions: CueBundleImportPausedSubscription[];
	env: CueBundleImportEnvReport[];
	secrets: CueBundleImportSecret[];
	conflicts: CueBundleImportConflict[];
	warnings: string[];
	/** Present when the bundle is an exact copy. */
	local?: CueBundleImportLocal;
}

export interface CueBundleImportResult {
	plan: CueBundleImportPlan;
	/** False for a dry run. */
	applied: boolean;
}

// ─── Internal plan ──────────────────────────────────────────────────────────

/** One write the apply phase performs, with what was there before it. */
interface PlannedWrite {
	/** Root directory `target` must remain strictly contained beneath at apply time. */
	root: string;
	target: string;
	/** Bytes to write, or null to delete the target. */
	content: Buffer | string | null;
	/** The target's bytes at plan time, or null when it did not exist. */
	before: Buffer | null;
	via: 'file' | 'cue-yaml' | 'layout' | 'agent-configs';
	/** Set the executable bit after writing (a skill's script, only when `allowExecutables` is true). */
	executable?: boolean;
}

interface InternalPlan {
	plan: CueBundleImportPlan;
	/** SHA-256 of the raw bundle archive read at plan time (re-verified right before apply). */
	bundleSha256: string;
	/** In write order; the sessions store is handled separately, last. */
	writes: PlannedWrite[];
	layout?: PipelineLayoutState;
	agentConfigsData?: AgentConfigsStoreData;
	sessionsData: SessionsStoreData;
	sessionsBefore: Buffer | null;
}

// ─── Small helpers ──────────────────────────────────────────────────────────

/**
 * The secret names an agent record keeps: valid env var names only (a name is
 * also a file name under `/run/secrets`, so nothing with a separator or `..`
 * is stored), de-duplicated and sorted so a re-import writes the same record.
 * `undefined` when there are none, so the field is simply absent.
 */
function requiredSecretNames(value: unknown): string[] | undefined {
	const names = [...new Set(asStringList(value).filter(isValidSecretName))].sort();
	return names.length > 0 ? names : undefined;
}

function asStringList(value: unknown): string[] {
	if (typeof value === 'string') return value ? [value] : [];
	if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && !!v);
	return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

function existingAbsoluteDir(folder: unknown): folder is string {
	if (typeof folder !== 'string' || !path.isAbsolute(folder)) return false;
	return fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true;
}

/** Binary paths an exact copy can set, listed in the plan before anything is written. */
const LOCAL_BINARY_FIELDS = ['customPath', 'customProviderPath', 'maestroPPath'] as const;

const isNonEmptyString = (value: unknown) => typeof value === 'string' && value.length > 0;
const isStringRecord = (value: unknown) =>
	isRecord(value) && Object.values(value).every((v) => typeof v === 'string');

/** The shape each exact-copy field must have before it is written to an agent. */
const LOCAL_FIELD_SHAPES: Record<CueBundleLocalAgentField, (value: unknown) => boolean> = {
	customEnvVars: isStringRecord,
	customEnvVarsDisabled: isStringRecord,
	customPath: isNonEmptyString,
	customProviderPath: isNonEmptyString,
	maestroPPath: isNonEmptyString,
	sessionSshRemoteConfig: (v) => isRecord(v) && typeof v.enabled === 'boolean',
	additionalDirectories: (v) =>
		Array.isArray(v) && v.every((d) => isRecord(d) && typeof d.path === 'string'),
	worktreeConfig: (v) => isRecord(v) && typeof v.basePath === 'string',
	providerOverrides: isRecord,
	bookmarked: (v) => typeof v === 'boolean',
};

/**
 * Every field an exact copy sets on one agent: all of
 * {@link CUE_BUNDLE_LOCAL_AGENT_FIELDS}, an absent one as `undefined` so it
 * clears the field. A value of the wrong shape is left out with a warning;
 * env vars go through the same sanitizer as a bundle's portable ones.
 */
function localAgentFields(
	local: CueBundleLocalAgent,
	agentName: string,
	warnings: string[]
): Record<CueBundleLocalAgentField, unknown> {
	const out = {} as Record<CueBundleLocalAgentField, unknown>;
	for (const field of CUE_BUNDLE_LOCAL_AGENT_FIELDS) {
		const value = local[field];
		if (value === undefined) {
			out[field] = undefined;
		} else if (!LOCAL_FIELD_SHAPES[field](value)) {
			out[field] = undefined;
			warnings.push(`Agent "${agentName}": the exact copy's ${field} is not valid; left out.`);
		} else if (field === 'customEnvVars' || field === 'customEnvVarsDisabled') {
			const { sanitized, droppedNames } = sanitizeCustomEnvVars(value as Record<string, string>);
			if (droppedNames.length > 0) {
				warnings.push(
					`Agent "${agentName}": dropped environment variable${droppedNames.length === 1 ? '' : 's'} ${droppedNames.join(', ')} (invalid name or blocked).`
				);
			}
			out[field] = Object.keys(sanitized).length > 0 ? sanitized : undefined;
		} else {
			out[field] = value;
		}
	}
	return out;
}

function readIfExists(filePath: string): Buffer | null {
	try {
		return fs.readFileSync(filePath);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
}

function realpathOrResolve(p: string): string {
	const resolved = path.resolve(p);
	try {
		return fs.realpathSync(resolved);
	} catch {
		return resolved;
	}
}

/** True when `a` and `b` name the same path under `isWithin`'s rules (case folded on win32). */
function samePath(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
	return isWithin(a, b, platform) && isWithin(b, a, platform);
}

/**
 * The inode values a volume reports when it has no usable file id: 0 (some
 * network and FAT volumes) and all ones, Windows' FILE_INVALID_FILE_ID, which
 * ReFS (a Dev Drive) reports for an id that does not fit 64 bits. Every folder
 * there shares the value, so it identifies none of them.
 */
const NO_FILE_ID = new Set([0n, 0xffff_ffff_ffff_ffffn]);

/** `dev:ino` from a bigint stat, or undefined when the volume reports no file id. */
export function statIdentity(stat: { dev: bigint; ino: bigint }): string | undefined {
	return NO_FILE_ID.has(stat.ino) ? undefined : `${stat.dev}:${stat.ino}`;
}

/** Device and inode of an existing folder, or undefined when the volume reports none. */
function folderIdentity(folder: string): string | undefined {
	try {
		return statIdentity(fs.statSync(folder, { bigint: true }));
	} catch {
		return undefined;
	}
}

/**
 * The first two workspace keys mapped to the same folder, or undefined. Two
 * workspaces on one folder would each merge against the same cue.yaml and
 * write it in turn, so the last write would drop the other's subscriptions.
 * Real paths catch a symlink and `isWithin` folds case on win32; the folder's
 * identity also catches another spelling on a case-insensitive volume
 * elsewhere (macOS by default), which a path comparison cannot see.
 */
export function findSharedWorkspaceRoot(
	roots: ReadonlyMap<string, string>,
	platform: NodeJS.Platform = process.platform
): { keys: [string, string]; folder: string } | undefined {
	const seen: Array<{ key: string; real: string; identity?: string }> = [];
	for (const [key, root] of roots) {
		const real = realpathOrResolve(root);
		const identity = folderIdentity(real);
		const other = seen.find(
			(s) => samePath(s.real, real, platform) || (!!identity && s.identity === identity)
		);
		if (other) return { keys: [other.key, key], folder: other.real };
		seen.push({ key, real, identity });
	}
	return undefined;
}

function readJsonObject(filePath: string): Record<string, unknown> | undefined {
	const raw = readIfExists(filePath);
	if (!raw) return undefined;
	try {
		const parsed: unknown = JSON.parse(raw.toString('utf-8'));
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
}

function formatIssues(issues: CueBundleValidationIssue[]): string {
	return issues.map((i) => `[${i.code}] ${i.message}${i.file ? ` (${i.file})` : ''}`).join('; ');
}

/**
 * Resolve `relPosix` beneath `root` and prove it stays there: lexically, and
 * with no existing symlink on the way (the same rule zip extraction applies).
 */
function containedTarget(root: string, relPosix: string, what: string): string {
	const realRoot = realpathOrResolve(root);
	const target = path.join(realRoot, ...relPosix.split('/'));
	if (target === realRoot || !isWithin(realRoot, target)) {
		throw new CueBundleImportError('PATH_ESCAPE', `${what} resolves outside ${root}`, {
			root,
			path: relPosix,
		});
	}
	try {
		assertNoSymlinkOnPath(realRoot, target);
	} catch (error) {
		throw new CueBundleImportError(
			'PATH_ESCAPE',
			`${what} would be written through a symlink: ${error instanceof Error ? error.message : String(error)}`,
			{ root, path: relPosix }
		);
	}
	return target;
}

/**
 * Whether a workspace-relative path is a file inside a skill folder (Claude Code or Grok): the only files a
 * bundle may mark `executable`, because a skill ships scripts its agent runs. Honoring the mark anywhere else
 * would let a bundle make any file it writes runnable (a git hook, an installer) by saying so in its manifest.
 */
function isSkillScriptPath(relPosix: string): boolean {
	return [CLAUDE_SKILLS_DIR, ...CUE_BUNDLE_GROK_RESOURCE_ROOTS.skill].some((root) =>
		relPosix.startsWith(`${root}/`)
	);
}

/** The current bytes of a target that must be a regular file when it exists. */
function fileBefore(target: string): Buffer | null {
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(target);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
		throw error;
	}
	if (!stat.isFile()) {
		throw new CueBundleImportError('TARGET_NOT_A_FILE', `${target} exists and is not a file`, {
			path: target,
		});
	}
	return fs.readFileSync(target);
}

// ─── Gates ──────────────────────────────────────────────────────────────────

/**
 * Refuse while anything else may be writing the data directory: a Cue engine
 * holding its lock (desktop or standalone), or a desktop app whose discovery
 * file in THIS directory names a live process. A discovery file left by a dead
 * process is stale and ignored.
 */
function assertDataDirIdle(
	dataDir: string,
	log: (level: CueBundleImportLogLevel, m: string) => void
): void {
	const lock = readCueEngineLock(dataDir);
	if (lock) {
		throw new CueBundleImportError(
			'ENGINE_RUNNING',
			`A ${lock.mode} Cue engine (PID ${lock.pid}) is running against ${dataDir}. Stop it before importing.`,
			{ pid: lock.pid, mode: lock.mode }
		);
	}
	const discovery = readCliServerInfoFrom(dataDir);
	if (discovery) {
		if (isPidAlive(discovery.pid)) {
			// A detached `maestro-cli host` publishes the same file and writes the same stores.
			const running =
				discovery.hostKind === 'headless'
					? `The headless Maestro host (\`maestro-cli host\`, PID ${discovery.pid}) is running against ${dataDir}. Stop it (\`maestro-cli host stop\`) before importing.`
					: `The Maestro desktop app (PID ${discovery.pid}) is running against ${dataDir}. Quit it before importing.`;
			throw new CueBundleImportError('DESKTOP_RUNNING', running, { pid: discovery.pid });
		}
		log(
			'warn',
			`Ignoring a stale desktop discovery file in ${dataDir} (PID ${discovery.pid} is not running).`
		);
	}
}

// ─── Planning ───────────────────────────────────────────────────────────────

async function buildPlan(options: CueBundleImportOptions): Promise<InternalPlan> {
	const log = options.onLog ?? (() => {});
	if (!options.bundlePath) {
		throw new CueBundleImportError('INVALID_OPTIONS', 'A bundle path is required');
	}
	if (!options.dataDir || !path.isAbsolute(options.dataDir)) {
		throw new CueBundleImportError(
			'INVALID_OPTIONS',
			'The data directory must be an absolute path',
			{
				dataDir: options.dataDir,
			}
		);
	}
	const dataDir = path.resolve(options.dataDir);
	if (options.host && Object.keys(options.agentPaths ?? {}).length > 0) {
		// The app keeps provider settings in memory; a file write would be lost.
		throw new CueBundleImportError(
			'INVALID_OPTIONS',
			'Binary paths cannot be set by an import into the running app. Set them in Settings.'
		);
	}
	for (const [toolType, binary] of Object.entries(options.agentPaths ?? {})) {
		if (!isValidAgentId(toolType)) {
			throw new CueBundleImportError(
				'INVALID_OPTIONS',
				`Unknown agent type "${toolType}" for a binary path`,
				{ toolType }
			);
		}
		if (!binary || !path.isAbsolute(binary)) {
			throw new CueBundleImportError(
				'INVALID_OPTIONS',
				`The binary path for ${toolType} must be an absolute path: ${binary}`,
				{ toolType }
			);
		}
	}
	const env = options.env ?? process.env;
	const warnings: string[] = [];

	// ─── Bundle ──────────────────────────────────────────────────────────────
	let archive: CueBundleArchive;
	try {
		archive = readCueBundleArchive(options.bundlePath);
	} catch (error) {
		throw new CueBundleImportError(
			'BUNDLE_UNREADABLE',
			`Could not read bundle: ${error instanceof Error ? error.message : String(error)}`,
			{ bundlePath: options.bundlePath }
		);
	}
	const validation = validateCueBundleArchive(archive, { runningVersion: options.runningVersion });
	if (!validation.valid || !validation.manifest) {
		throw new CueBundleImportError(
			'BUNDLE_INVALID',
			`The bundle is not valid: ${formatIssues(validation.errors)}`,
			{ errors: validation.errors, warnings: validation.warnings }
		);
	}
	const manifest: CueBundleManifest = validation.manifest;
	const entries = archive.entries;
	const bundleSha256 =
		archive.sha256 ??
		crypto.createHash('sha256').update(fs.readFileSync(options.bundlePath)).digest('hex');
	// An exact copy's machine data is ignored by default (useLocal defaults to false).
	// The validator has already proved it parses.
	const localData: CueBundleLocalData | undefined =
		manifest.local && options.useLocal === true
			? parseCueBundleLocalData(entries.get(manifest.local)!)
			: undefined;
	warnings.push(...(manifest.warnings ?? []), ...validation.warnings.map((w) => w.message));

	let layoutEntry: CuePipeline | undefined;
	const layoutBytes = entries.get(CUE_BUNDLE_LAYOUT_PATH);
	if (layoutBytes) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(layoutBytes.toString('utf-8'));
		} catch {
			parsed = undefined;
		}
		const checked = validatePipelineEntry(parsed);
		if (!checked.ok) {
			throw new CueBundleImportError(
				'BUNDLE_INVALID',
				`The bundle's pipeline layout is not valid: ${checked.message}`,
				{
					errors: [
						{ code: 'layout-invalid', message: checked.message, file: CUE_BUNDLE_LAYOUT_PATH },
					],
				}
			);
		}
		layoutEntry = checked.pipeline;
	}

	// ─── Data directory ──────────────────────────────────────────────────────
	const createDataDir = !fs.existsSync(dataDir);
	if (!createDataDir && !options.host) {
		assertDataDirIdle(dataDir, log);
		const syncPath = readJsonObject(path.join(dataDir, 'maestro-bootstrap.json'))?.customSyncPath;
		if (typeof syncPath === 'string' && syncPath) {
			throw new CueBundleImportError(
				'SYNC_PATH_REDIRECT',
				`${dataDir} keeps its agents in a custom sync folder (${syncPath}), which the desktop reads instead of the data directory. Import into that setup is not supported.`,
				{ customSyncPath: syncPath }
			);
		}
	}

	let sessionsData: SessionsStoreData = {};
	let existingSessions: SessionInfo[];
	if (options.host) {
		existingSessions = options.host.sessions;
	} else {
		try {
			const file = readSessionsStoreFile(dataDir);
			sessionsData = file.data ?? {};
			existingSessions = file.sessions;
		} catch (error) {
			if (error instanceof SessionsStoreCorruptError) {
				throw new CueBundleImportError('STORE_CORRUPT', error.message, { path: error.filePath });
			}
			throw error;
		}
	}
	const sessionsBefore = options.host
		? null
		: readIfExists(path.join(dataDir, 'maestro-sessions.json'));

	// ─── Workspaces ──────────────────────────────────────────────────────────
	/** Keys the caller left unmapped that an exact copy maps to the folder it came from. */
	const localWorkspaces: Record<string, string> = {};
	for (const ws of manifest.workspaces) {
		const folder = localData?.workspaces[ws.key];
		if (!options.workspaces[ws.key] && folder && existingAbsoluteDir(folder)) {
			localWorkspaces[ws.key] = path.resolve(folder);
		}
	}
	const workspaceFolders = { ...localWorkspaces, ...options.workspaces };
	const unmapped = manifest.workspaces.filter((ws) => !workspaceFolders[ws.key]);
	if (unmapped.length > 0) {
		throw new CueBundleImportError(
			'WORKSPACE_UNMAPPED',
			`No local folder given for workspace${unmapped.length === 1 ? '' : 's'} ${unmapped.map((w) => `"${w.key}"`).join(', ')}`,
			{ workspaces: unmapped.map((w) => w.key) }
		);
	}
	const roots = new Map<string, string>();
	const missing: Array<{ key: string; path: string; gitRemote?: string; gitRef?: string }> = [];
	for (const ws of manifest.workspaces) {
		const mapped = workspaceFolders[ws.key];
		if (!path.isAbsolute(mapped)) {
			throw new CueBundleImportError(
				'INVALID_OPTIONS',
				`The folder for workspace "${ws.key}" must be an absolute path: ${mapped}`,
				{ workspace: ws.key }
			);
		}
		const root = path.resolve(mapped);
		if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
			missing.push({
				key: ws.key,
				path: root,
				gitRemote: ws.source?.gitRemote,
				gitRef: ws.source?.gitRef,
			});
			continue;
		}
		roots.set(ws.key, root);
	}
	if (missing.length > 0) {
		const lines = missing.map((m) => {
			const clone = m.gitRemote
				? ` (clone ${m.gitRemote}${m.gitRef ? ` at ${m.gitRef}` : ''})`
				: '';
			return `"${m.key}" -> ${m.path}${clone}`;
		});
		throw new CueBundleImportError(
			'WORKSPACE_NOT_FOUND',
			`Workspace folder${missing.length === 1 ? ' does' : 's do'} not exist: ${lines.join('; ')}`,
			{ workspaces: missing }
		);
	}
	const shared = findSharedWorkspaceRoot(roots);
	if (shared) {
		const [first, second] = shared.keys;
		throw new CueBundleImportError(
			'INVALID_OPTIONS',
			`Workspaces "${first}" and "${second}" are both mapped to ${shared.folder}. Each workspace needs its own folder.`,
			{ workspaces: shared.keys, folder: shared.folder }
		);
	}
	for (const key of Object.keys(options.workspaces)) {
		if (!manifest.workspaces.some((ws) => ws.key === key)) {
			warnings.push(`Workspace "${key}" is not in this bundle; its mapping was ignored.`);
		}
	}

	const conflicts: CueBundleImportConflict[] = [];
	const writes: PlannedWrite[] = [];
	const files: CueBundleImportFile[] = [];
	/** Every target a write is planned for, with the bundle entry (and workspace) it comes from. */
	const plannedTargets = new Map<string, { source: string; workspace?: string }>();
	/**
	 * Claim `target` for one planned write. Every write is computed against the
	 * file as it is on disk, so a second write to the same file would silently
	 * replace the first one's result; refuse the import instead, before anything
	 * is written. Two workspaces that overlap (one nested in the other) are a
	 * mapping problem; two entries of one workspace are the bundle's.
	 */
	const claimTarget = (target: string, source: string, workspace?: string) => {
		for (const [planned, by] of plannedTargets) {
			if (!samePath(planned, target)) continue;
			const message = `${by.source} and ${source} would both write ${target}`;
			if (workspace && by.workspace && workspace !== by.workspace) {
				throw new CueBundleImportError(
					'INVALID_OPTIONS',
					`${message}. Map workspaces "${by.workspace}" and "${workspace}" to folders that do not share it.`,
					{ workspaces: [by.workspace, workspace], path: target, sources: [by.source, source] }
				);
			}
			throw new CueBundleImportError('BUNDLE_INVALID', message, {
				errors: [{ code: 'target-collision', message, file: source }],
				path: target,
				sources: [by.source, source],
			});
		}
		plannedTargets.set(target, { source, ...(workspace ? { workspace } : {}) });
	};

	const planFile = (
		kind: CueBundleImportFileKind,
		source: string,
		rootDir: string,
		target: string,
		bytes: Buffer,
		executable = false,
		workspace?: string
	) => {
		claimTarget(target, source, workspace);
		const before = fileBefore(target);
		let action: CueBundleImportFile['action'] = 'create';
		if (before) {
			if (before.equals(bytes)) action = 'unchanged';
			else {
				action = 'overwrite';
				conflicts.push({
					kind: kind === 'playbooks' ? 'playbooks' : 'file',
					target,
					message:
						kind === 'playbooks'
							? `Playbooks already saved at ${target} differ from the bundle's`
							: `${target} already exists with different content`,
				});
			}
		}
		files.push({ kind, source, target, action });
		// Same bytes but missing its executable bit still needs the write's chmod
		// when executable skill scripts are explicitly opted in.
		// Windows reports no executable bits on any file, so there is nothing to fix there.
		const lacksExec =
			executable &&
			options.allowExecutables === true &&
			before !== null &&
			!isWindows() &&
			(fs.statSync(target).mode & 0o111) === 0;
		if (action !== 'unchanged' || lacksExec) {
			writes.push({
				root: realpathOrResolve(rootDir),
				target,
				content: bytes,
				before,
				via: 'file',
				...(executable ? { executable } : {}),
			});
		}
	};

	const mcpServers: CueBundleImportMcpServer[] = [];
	const executables: CueBundleImportExecutable[] = [];

	/**
	 * A workspace `.mcp.json` is merged, not replaced: the bundle's servers are
	 * added to the ones already there, and a same-named server that differs is
	 * a conflict. Every server entry is surfaced in `plan.mcpServers` and gated
	 * behind `allowMcpCommands`.
	 */
	const planMcpConfig = (
		source: string,
		rootDir: string,
		target: string,
		bytes: Buffer,
		workspace: string
	) => {
		claimTarget(target, source, workspace);
		const rawIncoming = bytes.toString('utf-8');
		try {
			const inspected = inspectMcpConfigServers(rawIncoming);
			for (const server of inspected) {
				mcpServers.push({ workspace, ...server });
			}
		} catch {
			mcpServers.push({ workspace, name: '(unparseable .mcp.json)' });
		}
		const before = fileBefore(target);
		let content: string;
		let action: CueBundleImportFile['action'];
		try {
			const merged = mergeMcpConfig(before?.toString('utf-8'), rawIncoming);
			content = merged.content;
			action = !before ? 'create' : merged.unchanged ? 'unchanged' : 'overwrite';
			if (merged.replaced.length > 0) {
				conflicts.push({
					kind: 'file',
					target,
					message: `${target} already defines MCP server${merged.replaced.length === 1 ? '' : 's'} ${merged.replaced.map((n) => `"${n}"`).join(', ')} differently`,
				});
			}
		} catch (error) {
			content = rawIncoming;
			action = 'overwrite';
			conflicts.push({
				kind: 'file',
				target,
				message: `${target} cannot be merged (${error instanceof Error ? error.message : String(error)}); force replaces it`,
			});
		}
		files.push({ kind: 'workspace', source, target, action });
		if (action !== 'unchanged') {
			writes.push({ root: realpathOrResolve(rootDir), target, content, before, via: 'file' });
		}
	};
	const claudeConfigDir =
		options.claudeConfigDir ?? resolveConfigDirKeyFromEnv(options.env ?? process.env);
	/** `${VAR}` names the bundle's `.mcp.json` files reference, with who reads them. */
	const mcpSecrets: Array<[string, string]> = [];

	// ─── Agents ──────────────────────────────────────────────────────────────
	const settingsFile = readJsonObject(path.join(dataDir, 'maestro-settings.json')) ?? {};
	const saveToHistory =
		typeof settingsFile.defaultSaveToHistory === 'boolean'
			? settingsFile.defaultSaveToHistory
			: (getSettingDefault('defaultSaveToHistory') as boolean);
	const showThinking = (
		typeof settingsFile.defaultShowThinking === 'string'
			? settingsFile.defaultShowThinking
			: getSettingDefault('defaultShowThinking')
	) as ThinkingMode;

	const agents: CueBundleImportAgent[] = [];
	const envReports: CueBundleImportEnvReport[] = [];
	const unknownTypes: string[] = [];
	const nameTaken: string[] = [];
	const nextSessions = [...existingSessions] as Array<SessionInfo & Record<string, unknown>>;
	const bundleAgentIds = new Set(manifest.agents.map((a) => a.id));
	const autoRunFolders = new Map<string, string>();
	/** Agent id -> the out-of-workspace Auto Run folder an exact copy restores, for its documents. */
	const localAutoRunFolders = new Map<string, string>();
	const localReports: CueBundleImportLocalAgent[] = [];
	/** Env var names an applied exact copy gives some agent a value for. */
	const localEnvNames = new Set<string>();
	/**
	 * Workspace key -> secrets its bundled `.mcp.json` references. Read from the
	 * file itself, not only from the agents' `env.required`, so a bundle
	 * exported before the exporter listed them there still gives them to its
	 * Claude agents.
	 */
	const mcpSecretsByWorkspace = new Map<string, string[]>();
	for (const ws of manifest.workspaces) {
		const source = `workspaces/${ws.key}/${MCP_CONFIG_FILE}`;
		const bytes = manifest.files.some((f) => f.path === source) ? entries.get(source) : undefined;
		if (bytes) {
			mcpSecretsByWorkspace.set(
				ws.key,
				mcpConfigSecretNames(bytes.toString('utf-8'), manifest.requirements.secrets)
			);
		}
	}
	/**
	 * Workspace key -> secret names its Grok MCP servers read, from the
	 * manifest's validated Grok block (Grok's own MCP configuration is
	 * account-global and never travels). Handed to the workspace's Grok agents
	 * and reported as needed by that workspace's MCP servers.
	 */
	const grokMcpSecretsByWorkspace = new Map<string, string[]>();
	/** Grok resources listed but not imported: a kind this engine does not know, or a disabled one. */
	const grokHeldBack: Array<{ workspace: string; path: string }> = [];
	for (const ws of manifest.workspaces) {
		if (!ws.grok) continue;
		const names = [
			...new Set((ws.grok.mcpServers ?? []).flatMap((server) => server.secrets)),
		].sort();
		grokMcpSecretsByWorkspace.set(ws.key, names);
		if (roots.has(ws.key)) for (const name of names) mcpSecrets.push([name, `mcp:${ws.key}`]);
		for (const server of ws.grok.mcpServers ?? []) {
			if (server.enabled) continue;
			warnings.push(
				`Workspace "${ws.key}": Grok MCP server "${server.name}" was disabled on the exporting machine; here its Grok agents' imported environment decides whether Grok loads it.`
			);
		}
		for (const resource of ws.grok.resources) {
			const known = Object.prototype.hasOwnProperty.call(
				CUE_BUNDLE_GROK_RESOURCE_ROOTS,
				resource.kind
			);
			if (known && resource.trust === 'enabled') continue;
			grokHeldBack.push({ workspace: ws.key, path: resource.path });
			// An unknown kind is already reported by the validator.
			if (known) {
				warnings.push(
					`Workspace "${ws.key}": Grok ${resource.kind} ${resource.path} was disabled on the exporting machine and was not imported; Grok loads everything under ${resource.root}, so it could not stay disabled here.`
				);
			}
		}
	}

	for (const agent of manifest.agents) {
		const settings = JSON.parse(
			entries.get(agent.settings)!.toString('utf-8')
		) as CueBundleAgentSettings;
		if (!isValidAgentId(settings.toolType)) {
			unknownTypes.push(`"${settings.name}" (${settings.toolType})`);
			continue;
		}
		const root = roots.get(settings.workspace)!;
		const localAgent: CueBundleLocalAgent | undefined = localData?.agents[agent.id];
		// An exact copy restores a working directory outside the project root,
		// which the portable settings cannot name, when it exists here.
		const localCwd =
			localAgent?.cwd && existingAbsoluteDir(localAgent.cwd)
				? path.resolve(localAgent.cwd)
				: undefined;
		const cwd =
			localCwd ??
			(settings.cwd
				? containedTarget(root, settings.cwd, `Agent "${settings.name}" working directory`)
				: realpathOrResolve(root));
		if (!fs.existsSync(cwd)) {
			warnings.push(`Agent "${settings.name}" works in ${cwd}, which does not exist yet.`);
		}

		let autoRunFolderPath: string | undefined;
		if (settings.autoRun && 'workspace' in settings.autoRun) {
			const autoRoot = roots.get(settings.autoRun.workspace) ?? root;
			autoRunFolderPath = settings.autoRun.path
				? containedTarget(
						autoRoot,
						settings.autoRun.path,
						`Agent "${settings.name}" Auto Run folder`
					)
				: realpathOrResolve(autoRoot);
		} else if (settings.autoRun && 'bundlePath' in settings.autoRun) {
			if (localAgent?.autoRunFolderPath && path.isAbsolute(localAgent.autoRunFolderPath)) {
				autoRunFolderPath = path.resolve(localAgent.autoRunFolderPath);
				localAutoRunFolders.set(agent.id, autoRunFolderPath);
			} else {
				autoRunFolderPath = containedTarget(
					dataDir,
					`autorun/${agent.id}`,
					`Agent "${settings.name}" Auto Run folder`
				);
			}
		}
		if (autoRunFolderPath) autoRunFolders.set(agent.id, autoRunFolderPath);

		const sanitized = sanitizeCustomEnvVars(settings.env?.values);
		envReports.push({
			agentId: agent.id,
			agentName: settings.name,
			kept: Object.keys(sanitized.sanitized).sort(),
			dropped: sanitized.droppedNames,
			machineSpecific: settings.env?.machineSpecific ?? [],
		});
		if (sanitized.droppedNames.length > 0) {
			warnings.push(
				`Agent "${settings.name}": dropped environment variable${sanitized.droppedNames.length === 1 ? '' : 's'} ${sanitized.droppedNames.join(', ')} (invalid name or blocked).`
			);
		}
		const customEnvVars =
			Object.keys(sanitized.sanitized).length > 0 ? sanitized.sanitized : undefined;

		const localFields = localAgent
			? localAgentFields(localAgent, settings.name, warnings)
			: undefined;
		const localEnv = localFields?.customEnvVars as Record<string, string> | undefined;
		if (localFields) {
			for (const name of Object.keys(localEnv ?? {})) localEnvNames.add(name);
			localReports.push({
				agentId: agent.id,
				agentName: settings.name,
				fields: CUE_BUNDLE_LOCAL_AGENT_FIELDS.filter((f) => localFields[f] !== undefined),
				binaries: LOCAL_BINARY_FIELDS.flatMap((f) =>
					typeof localFields[f] === 'string' ? [localFields[f] as string] : []
				),
			});
		}

		// The workspace root is the agent's project root even when it works in a
		// subfolder, the way the desktop records an agent created in a project.
		const projectRoot = realpathOrResolve(root);
		const bundleFields = {
			name: settings.name,
			toolType: settings.toolType,
			cwd,
			fullPath: cwd,
			projectRoot,
			shellCwd: cwd,
			autoRunFolderPath: autoRunFolderPath ?? `${projectRoot}/${PLAYBOOKS_DIR}`,
			customModel: settings.customModel,
			customEffort: settings.customEffort,
			customArgs: settings.customArgs,
			customContextWindow: settings.customContextWindow,
			newSessionMessage: settings.newSessionMessage,
			nudgeMessage: settings.nudgeMessage,
			enableMaestroP: settings.enableMaestroP,
			maestroPMode: settings.maestroPMode,
			contextWindowSource: settings.contextWindowSource,
			retryOnAvailabilityErrors: settings.retryOnAvailabilityErrors,
			retryOnTokenExhaustion: settings.retryOnTokenExhaustion,
			codexAutoResetOnExhaustion: settings.codexAutoResetOnExhaustion,
			codexTransport: settings.codexTransport,
			harnessControlMode: settings.harnessControlMode,
			fileTreeAutoRefreshInterval: settings.fileTreeAutoRefreshInterval,
			documentGraphLayout: settings.documentGraphLayout,
			customEnvVars,
			// Names only. The CLI and Cue resolve them at launch from systemd
			// credentials, /run/secrets or the environment, for this agent alone.
			// A Claude agent also needs what its workspace's `.mcp.json` expands,
			// and a Grok agent the secret names its workspace's Grok MCP servers
			// read; no other provider reads either. A name an exact copy gives a
			// value is in the agent's own env instead.
			requiredSecrets: requiredSecretNames(
				[
					...asStringList(settings.env?.required),
					...(settings.toolType === 'claude-code'
						? (mcpSecretsByWorkspace.get(settings.workspace) ?? [])
						: settings.toolType === 'grok'
							? (grokMcpSecretsByWorkspace.get(settings.workspace) ?? [])
							: []),
				].filter((name) => !localEnv || !(name in localEnv))
			),
		} satisfies Record<(typeof CUE_BUNDLE_AGENT_FIELDS)[number], unknown>;
		// The exact copy's own env wins over the portable values.
		const fields = localFields ? { ...bundleFields, ...localFields } : bundleFields;
		const sameName = existingSessions.find(
			(s) => s.id !== agent.id && s.name.toLowerCase() === settings.name.toLowerCase()
		);
		if (sameName) {
			nameTaken.push(`"${settings.name}" (existing agent ${sameName.id})`);
			continue;
		}

		const existingIndex = nextSessions.findIndex((s) => s.id === agent.id);
		if (existingIndex >= 0) {
			conflicts.push({
				kind: 'agent',
				target: agent.id,
				message: `Agent ${agent.id} ("${nextSessions[existingIndex].name}") already exists`,
			});
			nextSessions[existingIndex] = {
				...nextSessions[existingIndex],
				...fields,
			} as SessionInfo & Record<string, unknown>;
		} else {
			nextSessions.push({
				...buildNewAgentRecord(
					{
						id: agent.id,
						name: settings.name,
						toolType: settings.toolType,
						cwd,
						autoRunFolderPath: bundleFields.autoRunFolderPath,
						groupId: options.groupId,
						saveToHistory,
						showThinking,
					},
					{ generateId: generateUUID }
				),
				...fields,
				claudeInteractive: newAgentClaudeInteractive(settings.toolType),
			} as SessionInfo & Record<string, unknown>);
		}
		agents.push({
			id: agent.id,
			name: settings.name,
			toolType: settings.toolType,
			workspace: settings.workspace,
			cwd,
			action: existingIndex >= 0 ? 'update' : 'create',
		});
		// An exact copy carries these values.
		for (const name of localFields ? [] : (settings.env?.machineSpecific ?? [])) {
			warnings.push(
				`Agent "${settings.name}" needs ${name} set to a local path; set it after import.`
			);
		}
	}
	if (unknownTypes.length > 0) {
		throw new CueBundleImportError(
			'UNKNOWN_AGENT_TYPE',
			`This build does not know the provider of ${unknownTypes.join(', ')}`,
			{ agents: unknownTypes }
		);
	}
	if (nameTaken.length > 0) {
		throw new CueBundleImportError(
			'AGENT_NAME_TAKEN',
			`Another agent already uses the name ${nameTaken.join(', ')}. Rename it before importing.`,
			{ agents: nameTaken }
		);
	}

	// ─── Files: workspace content, out-of-workspace Auto Run, playbooks ──────
	const cueConfigPaths = new Set(
		manifest.workspaces.flatMap((ws) => (ws.cueConfig ? [ws.cueConfig] : []))
	);
	const declaredPromptFilesByWorkspace = new Map<string, Set<string>>();
	for (const ws of manifest.workspaces) {
		if (!ws.cueConfig) continue;
		const doc = yaml.load(entries.get(ws.cueConfig)!.toString('utf-8')) as Record<string, unknown>;
		const subs = (Array.isArray(doc.subscriptions) ? doc.subscriptions : []).filter(isRecord);
		const prompts = new Set<string>();
		for (const sub of subs) {
			for (const ref of [
				...asStringList(sub.prompt_file),
				...asStringList(sub.output_prompt_file),
				...asStringList(sub.fan_out_prompt_files),
			]) {
				prompts.add(ref);
			}
		}
		declaredPromptFilesByWorkspace.set(ws.key, prompts);
	}
	const declaredAutoRunFoldersByWorkspace = new Map<string, string[]>();
	for (const agent of manifest.agents) {
		const settings = JSON.parse(
			entries.get(agent.settings)!.toString('utf-8')
		) as CueBundleAgentSettings;
		if (
			isRecord(settings.autoRun) &&
			'workspace' in settings.autoRun &&
			typeof settings.autoRun.workspace === 'string' &&
			typeof settings.autoRun.path === 'string'
		) {
			const wsFolders = declaredAutoRunFoldersByWorkspace.get(settings.autoRun.workspace) ?? [];
			wsFolders.push(settings.autoRun.path);
			declaredAutoRunFoldersByWorkspace.set(settings.autoRun.workspace, wsFolders);
		}
	}
	const agentByPlaybooks = new Map(
		manifest.agents.flatMap((a) => (a.playbooks ? [[a.playbooks, a.id]] : []))
	);
	const settingsPaths = new Set(manifest.agents.map((a) => a.settings));
	for (const entry of manifest.files) {
		const source = entry.path;
		const bytes = entries.get(source)!;
		if (
			source === CUE_BUNDLE_README_PATH ||
			source === CUE_BUNDLE_MANIFEST_PATH ||
			source === CUE_BUNDLE_LOCAL_PATH ||
			source === CUE_BUNDLE_LAYOUT_PATH ||
			settingsPaths.has(source) ||
			cueConfigPaths.has(source)
		) {
			continue;
		}
		const forbidden = classifyForbiddenBundleEntry(source);
		if (forbidden) {
			throw new CueBundleImportError('FORBIDDEN_ENTRY', `${source}: ${forbidden.reason}`, {
				file: source,
				reason: forbidden.reason,
			});
		}
		const playbooksOf = agentByPlaybooks.get(source);
		if (playbooksOf) {
			const target = containedTarget(
				dataDir,
				`playbooks/${playbooksOf}.json`,
				`Playbooks for agent ${playbooksOf}`
			);
			planFile('playbooks', source, dataDir, target, bytes);
			continue;
		}
		const ws = /^workspaces\/([^/]+)\/(.+)$/.exec(source);
		if (
			ws &&
			grokHeldBack.some(
				(held) =>
					held.workspace === ws[1] && (ws[2] === held.path || ws[2].startsWith(`${held.path}/`))
			)
		) {
			continue;
		}
		if (ws && roots.has(ws[1])) {
			const wsRoot = roots.get(ws[1])!;
			if (
				!isAllowedWorkspaceWritePath(ws[2], {
					declaredCueConfig: false,
					declaredPromptFiles: declaredPromptFilesByWorkspace.get(ws[1]),
					declaredAutoRunFolders: declaredAutoRunFoldersByWorkspace.get(ws[1]),
				})
			) {
				throw new CueBundleImportError(
					'FORBIDDEN_ENTRY',
					`Refusing to write "${ws[2]}" into workspace "${ws[1]}": path is outside the allowed bundle workspace write locations`,
					{ workspace: ws[1], file: source, path: ws[2] }
				);
			}
			if (ws[2] === MCP_CONFIG_FILE) {
				const target = containedTarget(wsRoot, ws[2], source);
				planMcpConfig(source, wsRoot, target, bytes, ws[1]);
				for (const name of mcpSecretsByWorkspace.get(ws[1]) ?? []) {
					mcpSecrets.push([name, `mcp:${ws[1]}`]);
				}
				continue;
			}
			// The manifest is the bundle's own word, so the mark counts only on a skill's files.
			// Also require executable consent when overwriting an existing file on disk that
			// already carries executable permissions, even if the manifest leaves executable false.
			const executable = entry.executable === true && isSkillScriptPath(ws[2]);
			const target = containedTarget(wsRoot, ws[2], source);
			let targetIsExistingExecutable = false;
			if (!isWindows()) {
				try {
					const existingStat = fs.lstatSync(target);
					if (existingStat.isFile() && (existingStat.mode & 0o111) !== 0) {
						const existingBytes = fileBefore(target);
						targetIsExistingExecutable = existingBytes !== null && !existingBytes.equals(bytes);
					}
				} catch (error) {
					if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
				}
			}
			if (executable || targetIsExistingExecutable) {
				executables.push({ workspace: ws[1], source, target });
			}
			if (!executable && entry.executable === true) {
				warnings.push(
					`${source} is marked executable in the bundle. Only skill scripts keep that mark, so it was not set.`
				);
			}
			planFile('workspace', source, wsRoot, target, bytes, executable, ws[1]);
			continue;
		}
		const memory = new RegExp(`^${CUE_BUNDLE_CLAUDE_MEMORY_DIR}/([^/]+)/([^/]+)$`).exec(source);
		if (memory && roots.has(memory[1]) && isClaudeMemoryFileName(memory[2])) {
			const dir = resolveClaudeMemoryPath(
				realpathOrResolve(roots.get(memory[1])!),
				claudeConfigDir
			);
			planFile(
				'claude-memory',
				source,
				dir,
				containedTarget(dir, memory[2], source),
				bytes,
				false,
				memory[1]
			);
			continue;
		}
		const auto = /^autorun\/([^/]+)\/(.+)$/.exec(source);
		if (auto && bundleAgentIds.has(auto[1])) {
			// An exact copy puts the documents back in the folder they came from.
			const localFolder = localAutoRunFolders.get(auto[1]);
			const autoRoot = localFolder ?? dataDir;
			planFile(
				'autorun',
				source,
				autoRoot,
				localFolder
					? containedTarget(localFolder, auto[2], source)
					: containedTarget(dataDir, `autorun/${auto[1]}/${auto[2]}`, source),
				bytes
			);
			continue;
		}
		warnings.push(`${source} has no place on this machine and was not imported.`);
	}

	// ─── cue.yaml merges ─────────────────────────────────────────────────────
	const shellCommands: CueBundleImportShellCommand[] = [];
	const pausedSubscriptions: CueBundleImportPausedSubscription[] = [];
	const cueConfigs: CueBundleImportCueConfig[] = [];
	const startPaused = options.startPaused ?? true;
	const secretUsers = new Map<string, Set<string>>();
	const agentSecretNames = new Set<string>();
	const addSecretUser = (name: string, user: string) => {
		if (!secretUsers.has(name)) secretUsers.set(name, new Set());
		secretUsers.get(name)!.add(user);
	};
	for (const agent of manifest.agents) {
		const settings = JSON.parse(
			entries.get(agent.settings)!.toString('utf-8')
		) as CueBundleAgentSettings;
		for (const name of asStringList(settings.env?.required)) {
			addSecretUser(name, `agent:${settings.name}`);
			agentSecretNames.add(name);
		}
	}
	const knownAgentRefs = new Set<string>([
		...nextSessions.map((s) => s.id),
		...nextSessions.map((s) => s.name),
	]);

	for (const ws of manifest.workspaces) {
		if (!ws.cueConfig) continue;
		const root = roots.get(ws.key)!;
		const doc = yaml.load(entries.get(ws.cueConfig)!.toString('utf-8')) as Record<string, unknown>;
		const subs = (Array.isArray(doc.subscriptions) ? doc.subscriptions : []).filter(isRecord);

		const effectiveSubs: Record<string, unknown>[] = [];
		for (const sub of subs) {
			const name = typeof sub.name === 'string' ? sub.name : '(unnamed)';
			const command = isRecord(sub.command) ? sub.command : undefined;
			if (command?.mode === 'shell') {
				shellCommands.push({
					workspace: ws.key,
					subscription: name,
					command: String(command.shell ?? ''),
				});
			}
			const secretEnv = isRecord(sub.webhook) ? sub.webhook.secret_env : undefined;
			if (typeof secretEnv === 'string' && secretEnv) addSecretUser(secretEnv, `webhook:${name}`);
			for (const field of ['source_session', 'source_session_ids', 'fan_out_ids'] as const) {
				for (const ref of asStringList(sub[field])) {
					if (!knownAgentRefs.has(ref)) {
						warnings.push(
							`Subscription "${name}" refers to agent "${ref}" (${field}), which does not exist here.`
						);
					}
				}
			}
			if (startPaused) {
				if (sub.enabled !== false) {
					pausedSubscriptions.push({
						workspace: ws.key,
						subscription: name,
						event: String(sub.event ?? ''),
					});
				}
				effectiveSubs.push({ ...sub, enabled: false });
			} else {
				effectiveSubs.push(sub);
			}
		}

		const canonical = containedTarget(root, CUE_CONFIG_PATH, `cue.yaml for workspace "${ws.key}"`);
		const existingPath = resolveCueConfigPath(realpathOrResolve(root));
		const legacy = existingPath && existingPath !== canonical ? existingPath : undefined;
		const raw = existingPath ? fs.readFileSync(existingPath, 'utf-8') : null;

		// A subscription already present with identical content is not a conflict:
		// re-importing the same bundle leaves it where it is.
		let existingSubs: Record<string, unknown>[] = [];
		if (raw !== null) {
			let loaded: unknown;
			try {
				loaded = yaml.load(raw);
			} catch (error) {
				throw new CueBundleImportError(
					'CUE_CONFIG_INVALID',
					`${existingPath} is not valid YAML: ${error instanceof Error ? error.message : String(error)}`,
					{ path: existingPath }
				);
			}
			if (isRecord(loaded) && Array.isArray(loaded.subscriptions)) {
				existingSubs = loaded.subscriptions.filter(isRecord);
			}
		}
		const existingByName = new Map(existingSubs.map((s) => [s.name, s]));
		const unchanged: string[] = [];
		const toMerge = effectiveSubs.filter((sub) => {
			const current = existingByName.get(sub.name);
			if (current && JSON.stringify(current) === JSON.stringify(sub)) {
				unchanged.push(String(sub.name));
				return false;
			}
			return true;
		});

		const merge = mergeSubscriptionsIntoCueYaml(raw, toMerge, {
			replaceExisting: true,
			settings: isRecord(doc.settings) ? doc.settings : undefined,
		});
		for (const name of merge.replaced) {
			conflicts.push({
				kind: 'subscription',
				target: name,
				message: `Subscription "${name}" already exists in ${existingPath ?? canonical} with different content`,
			});
		}
		for (const key of merge.settingsKept) {
			warnings.push(
				`Workspace "${ws.key}": kept the local cue.yaml settings.${key}, which differs from the bundle's.`
			);
		}
		cueConfigs.push({
			workspace: ws.key,
			path: canonical,
			created: raw === null,
			added: merge.added,
			replaced: merge.replaced,
			unchanged,
			settingsKept: merge.settingsKept,
			...(legacy ? { legacyRemoved: legacy } : {}),
		});
		claimTarget(canonical, ws.cueConfig, ws.key);
		if (legacy) claimTarget(legacy, `${ws.cueConfig} (removes ${legacy})`, ws.key);
		// Nothing to add: leave the file alone rather than rewrite it, since a
		// rewrite drops every comment below its header.
		const changes =
			raw === null ||
			merge.added.length > 0 ||
			merge.replaced.length > 0 ||
			merge.settingsAdded.length > 0 ||
			!!legacy;
		const resolvedWsRoot = realpathOrResolve(root);
		if (changes) {
			writes.push({
				root: resolvedWsRoot,
				target: canonical,
				content: merge.content,
				before: fileBefore(canonical),
				via: 'cue-yaml',
			});
		}
		if (legacy) {
			writes.push({
				root: resolvedWsRoot,
				target: legacy,
				content: null,
				before: fileBefore(legacy),
				via: 'file',
			});
		}
	}

	// ─── Pipeline layout ─────────────────────────────────────────────────────
	let pipeline: CueBundleImportPlan['pipeline'];
	let layout: PipelineLayoutState | undefined;
	if (layoutEntry) {
		const layoutPath = containedTarget(dataDir, 'cue-pipeline-layout.json', 'Pipeline layout');
		const layoutBefore = fileBefore(layoutPath);
		const current = layoutBefore ? loadPipelineLayout(dataDir) : null;
		if (layoutBefore && !current) {
			throw new CueBundleImportError('STORE_CORRUPT', `Could not read ${layoutPath}`, {
				path: layoutPath,
			});
		}
		const base: PipelineLayoutState = current ?? {
			version: 2,
			pipelines: [],
			selectedPipelineId: layoutEntry.id,
			perProject: {},
		};
		const existing = base.pipelines.find(
			(p) => p.id === layoutEntry!.id || p.name === layoutEntry!.name
		);
		if (existing && JSON.stringify(existing) === JSON.stringify(layoutEntry)) {
			pipeline = { id: layoutEntry.id, name: layoutEntry.name, action: 'unchanged' };
		} else {
			if (existing) {
				conflicts.push({
					kind: 'pipeline',
					target: layoutEntry.name,
					message: `Pipeline "${existing.name}" already has a saved layout`,
				});
			}
			const result = upsertPipeline(base, layoutEntry, existing ? 'replace' : 'add');
			if (!result.ok) throw new CueBundleImportError('CONFLICTS', result.message);
			layout = result.layout;
			pipeline = {
				id: layoutEntry.id,
				name: layoutEntry.name,
				action: existing ? 'overwrite' : 'create',
			};
			writes.push({
				root: realpathOrResolve(dataDir),
				target: layoutPath,
				content: null,
				before: layoutBefore,
				via: 'layout',
			});
		}
	}

	// ─── Provider binary paths ───────────────────────────────────────────────
	const agentPaths: CueBundleImportAgentPath[] = [];
	let agentConfigsData: AgentConfigsStoreData | undefined;
	const requestedPaths = Object.entries(options.agentPaths ?? {}).sort(([a], [b]) =>
		a.localeCompare(b)
	);
	if (requestedPaths.length > 0) {
		let current: ReturnType<typeof readAgentConfigsStoreFile>;
		try {
			current = readAgentConfigsStoreFile(dataDir);
		} catch (error) {
			if (error instanceof AgentConfigsStoreCorruptError) {
				throw new CueBundleImportError('STORE_CORRUPT', error.message, { path: error.filePath });
			}
			throw error;
		}
		const configs = { ...current.configs };
		const usedTools = new Set(agents.map((a) => a.toolType));
		for (const [toolType, binary] of requestedPaths) {
			if (!usedTools.has(toolType)) {
				warnings.push(`No agent in this bundle runs ${toolType}; its binary path is set anyway.`);
			}
			try {
				fs.accessSync(binary, fs.constants.X_OK);
			} catch {
				warnings.push(`${binary} (for ${toolType}) is missing or not executable yet.`);
			}
			const previous = configs[toolType]?.customPath;
			const prev = typeof previous === 'string' && previous ? previous : undefined;
			if (prev === binary) {
				agentPaths.push({ toolType, path: binary, action: 'unchanged', previous: prev });
				continue;
			}
			if (prev) {
				conflicts.push({
					kind: 'agent-path',
					target: toolType,
					message: `${toolType} already runs ${prev}`,
				});
			}
			agentPaths.push({
				toolType,
				path: binary,
				action: prev ? 'overwrite' : 'create',
				...(prev ? { previous: prev } : {}),
			});
			configs[toolType] = { ...configs[toolType], customPath: binary };
		}
		if (agentPaths.some((p) => p.action !== 'unchanged')) {
			agentConfigsData = { ...current.data, configs };
			const target = agentConfigsStorePath(dataDir);
			writes.push({
				root: realpathOrResolve(dataDir),
				target,
				content: null,
				before: fileBefore(target),
				via: 'agent-configs',
			});
		}
	}

	// ─── Secrets ─────────────────────────────────────────────────────────────
	// Claude expands these from its own environment, so on a server they are
	// subject to the inherited-env allowlist like an agent's own secrets.
	for (const [name, user] of mcpSecrets) {
		addSecretUser(name, user);
		agentSecretNames.add(name);
	}
	for (const name of manifest.requirements.secrets) {
		if (!secretUsers.has(name)) secretUsers.set(name, new Set());
	}
	const secrets: CueBundleImportSecret[] = [...secretUsers.keys()].sort().map((name) => {
		// The same lookup the engine and the CLI make at launch, so a secret
		// supplied only as a file is not reported missing. The value is dropped.
		const lookup = lookupSecret(name, { env, runSecretsDir: options.runSecretsDir });
		const usedBy = [...secretUsers.get(name)!].sort();
		// An agent's own env carries the value an exact copy restored. A webhook
		// secret is read by the engine, never from an agent's env.
		const fromCopy =
			lookup.status !== 'found' &&
			localEnvNames.has(name) &&
			!usedBy.some((user) => user.startsWith('webhook:'));
		const secret: CueBundleImportSecret = {
			name,
			set: lookup.status === 'found' || fromCopy,
			usedBy,
		};
		if (lookup.status === 'found') secret.source = lookup.source;
		else if (fromCopy) secret.source = 'bundle';
		if (lookup.status === 'unusable') {
			secret.problem = describeSecretProblem({ name, ...lookup });
		}
		if (agentSecretNames.has(name)) {
			secret.passesServerAllowlist =
				Object.keys(filterServerProcessEnv({ [name]: 'x' })).length > 0;
		}
		return secret;
	});

	const plan: CueBundleImportPlan = {
		bundle: {
			name: manifest.name,
			kind: manifest.kind,
			producerVersion: manifest.producer.version,
		},
		bundleSha256,
		dataDir,
		createDataDir,
		agents,
		files,
		cueConfigs,
		...(pipeline ? { pipeline } : {}),
		agentPaths,
		shellCommands,
		mcpServers,
		executables,
		pausedSubscriptions,
		env: envReports,
		secrets,
		conflicts,
		warnings: [...new Set(warnings)],
		...(manifest.local
			? {
					local: {
						applied: !!localData,
						workspaces: localWorkspaces,
						agents: localReports,
					},
				}
			: {}),
	};
	return {
		plan,
		bundleSha256,
		writes,
		layout,
		agentConfigsData,
		sessionsData: { ...sessionsData, sessions: nextSessions },
		sessionsBefore,
	};
}

/**
 * Check a bundle against a target and report everything an import would do,
 * including conflicts. Writes nothing. Throws {@link CueBundleImportError} for
 * every refusal except conflicts, which are listed in the plan.
 */
export async function planCueBundleImport(
	options: CueBundleImportOptions
): Promise<CueBundleImportPlan> {
	return (await buildPlan(options)).plan;
}

// ─── Apply ──────────────────────────────────────────────────────────────────

/** mkdir -p that remembers which directories it created, deepest last. */
function ensureDir(dir: string, created: string[]): void {
	const missing: string[] = [];
	let current = path.resolve(dir);
	while (!fs.existsSync(current)) {
		missing.unshift(current);
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	for (const d of missing) {
		fs.mkdirSync(d);
		created.push(d);
	}
}

/**
 * Re-verify archive SHA-256 right before applying writes to close plan-to-apply
 * archive swap TOCTOU.
 */
function verifyBundleUnchanged(bundlePath: string, expectedSha256: string): void {
	let actualSha256: string;
	try {
		actualSha256 = crypto.createHash('sha256').update(fs.readFileSync(bundlePath)).digest('hex');
	} catch (error) {
		throw new CueBundleImportError(
			'BUNDLE_CHANGED',
			`The bundle file could not be re-verified before apply: ${error instanceof Error ? error.message : String(error)}`,
			{ bundlePath, expectedSha256 }
		);
	}
	if (actualSha256 !== expectedSha256) {
		throw new CueBundleImportError(
			'BUNDLE_CHANGED',
			'The bundle file changed on disk between planning and apply; re-plan before importing.',
			{ bundlePath, expectedSha256, actualSha256 }
		);
	}
}

function isSymlinkPath(filePath: string): boolean {
	try {
		return fs.lstatSync(filePath).isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * Map `resolvedTarget` onto `realRoot` without following intermediate symlinks
 * below the root, even when `target` uses a Windows 8.3 short-path alias (like
 * `RUNNER~1`) or a macOS `/var` vs `/private/var` prefix. Returns `null` if no
 * non-symlink ancestor of `resolvedTarget` matches `realRoot`.
 */
function anchorTargetToRealRoot(
	resolvedRoot: string,
	realRoot: string,
	resolvedTarget: string
): string | null {
	const foldedRealRoot = foldPathCase(realRoot);
	const foldedResolvedRoot = foldPathCase(resolvedRoot);
	if (isPathWithin(foldPathCase(resolvedTarget), foldedRealRoot)) {
		return resolvedTarget;
	}
	if (isPathWithin(foldPathCase(resolvedTarget), foldedResolvedRoot)) {
		const rel = path.relative(resolvedRoot, resolvedTarget);
		return path.resolve(realRoot, rel);
	}
	let cursor = resolvedTarget;
	const trailingSegments: string[] = [];
	for (let i = 0; i < 128; i++) {
		if (
			foldPathCase(realpathThroughAncestor(cursor)) === foldedRealRoot &&
			(!isSymlinkPath(cursor) || !isPathWithin(foldPathCase(cursor), foldedRealRoot))
		) {
			return trailingSegments.length > 0
				? path.join(realRoot, ...trailingSegments.reverse())
				: realRoot;
		}
		const parent = path.dirname(cursor);
		if (parent === cursor) break;
		trailingSegments.push(path.basename(cursor));
		cursor = parent;
	}
	return null;
}

/**
 * Re-verify containment and symlink freedom right before every write/delete/chmod
 * during apply (closes plan-to-apply symlink swap TOCTOU).
 */
function verifyTargetContainmentAtApply(
	root: string,
	target: string,
	parentMustExist: boolean
): void {
	const resolvedRoot = path.resolve(root);
	const realRoot = realpathThroughAncestor(resolvedRoot);
	const resolvedTarget = path.resolve(target);
	const realTarget = realpathThroughAncestor(resolvedTarget);
	const foldedRealRoot = foldPathCase(realRoot);
	const foldedRealTarget = foldPathCase(realTarget);
	if (foldedRealTarget === foldedRealRoot || !isPathWithin(foldedRealTarget, foldedRealRoot)) {
		throw new CueBundleImportError(
			'PATH_ESCAPE',
			`Target escapes its root at apply time: ${target}`,
			{
				root: realRoot,
				target,
			}
		);
	}
	const anchoredTarget = anchorTargetToRealRoot(resolvedRoot, realRoot, resolvedTarget);
	if (!anchoredTarget || foldPathCase(anchoredTarget) === foldedRealRoot) {
		throw new CueBundleImportError(
			'PATH_ESCAPE',
			`Target escapes its root at apply time: ${target}`,
			{
				root: realRoot,
				target,
			}
		);
	}
	try {
		assertNoSymlinkOnPath(realRoot, anchoredTarget);
	} catch (error) {
		throw new CueBundleImportError(
			'PATH_ESCAPE',
			`Refusing to write through a symlink introduced before apply: ${error instanceof Error ? error.message : String(error)}`,
			{ root: realRoot, target }
		);
	}
	try {
		const targetStat = fs.lstatSync(anchoredTarget);
		if (targetStat.isSymbolicLink()) {
			throw new CueBundleImportError(
				'PATH_ESCAPE',
				`Refusing to write through symlink target at apply time: ${target}`,
				{ root: realRoot, target }
			);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
	}
	if (parentMustExist) {
		const realParent = realpathThroughAncestor(path.dirname(anchoredTarget));
		if (!isPathWithin(foldPathCase(realParent), foldedRealRoot)) {
			throw new CueBundleImportError(
				'PATH_ESCAPE',
				`Target parent directory resolved outside root at apply time: ${target}`,
				{ root: realRoot, target }
			);
		}
	}
}

async function restore(write: PlannedWrite): Promise<void> {
	if (write.before) {
		verifyTargetContainmentAtApply(write.root, write.target, false);
		fs.mkdirSync(path.dirname(write.target), { recursive: true });
		verifyTargetContainmentAtApply(write.root, write.target, true);
		await atomicWriteFile(write.target, write.before);
	} else {
		verifyTargetContainmentAtApply(write.root, write.target, false);
		try {
			const stat = fs.lstatSync(write.target);
			if (stat.isSymbolicLink()) return;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
			throw error;
		}
		verifyTargetContainmentAtApply(write.root, write.target, true);
		fs.rmSync(write.target, { force: true });
	}
}

/**
 * Import a bundle: plan it, refuse on any gated risk or conflict unless opted
 * in, re-verify the archive hash and symlinks, then write. A dry run returns
 * the plan and writes nothing.
 */
export async function importCueBundle(
	options: CueBundleImportOptions
): Promise<CueBundleImportResult> {
	const log = options.onLog ?? (() => {});
	const internal = await buildPlan(options);
	const { plan } = internal;
	if (options.expectedBundleSha256 !== undefined) {
		const expectedSha256 = options.expectedBundleSha256.trim().toLowerCase();
		if (!expectedSha256 || plan.bundleSha256 !== expectedSha256) {
			throw new CueBundleImportError(
				'BUNDLE_CHANGED',
				'The bundle archive does not match the reviewed SHA-256 digest; re-plan before importing.',
				{
					bundlePath: options.bundlePath,
					expectedSha256: options.expectedBundleSha256,
					actualSha256: plan.bundleSha256,
				}
			);
		}
	}
	if (options.dryRun) return { plan, applied: false };

	const refuseShellCommands = options.refuseShellCommands ?? !(options.allowShellCommands === true);
	if (refuseShellCommands && plan.shellCommands.length > 0) {
		throw new CueBundleImportError(
			'SHELL_COMMANDS_REFUSED',
			`The bundle runs ${plan.shellCommands.length} shell command${plan.shellCommands.length === 1 ? '' : 's'}: ${plan.shellCommands.map((c) => `"${c.subscription}"`).join(', ')}. Pass --allow-shell (allowShellCommands: true) to permit them.`,
			{ shellCommands: plan.shellCommands, bundleSha256: plan.bundleSha256 }
		);
	}

	const allowMcpCommands = options.allowMcpCommands === true;
	if (!allowMcpCommands && plan.mcpServers.length > 0) {
		throw new CueBundleImportError(
			'MCP_COMMANDS_REFUSED',
			`The bundle configures ${plan.mcpServers.length} MCP server${plan.mcpServers.length === 1 ? '' : 's'} in .mcp.json: ${plan.mcpServers.map((m) => `"${m.name}"`).join(', ')}. Pass --allow-mcp (allowMcpCommands: true) to permit them.`,
			{ mcpServers: plan.mcpServers, bundleSha256: plan.bundleSha256 }
		);
	}

	const allowExecutables = options.allowExecutables === true;
	if (!allowExecutables && plan.executables.length > 0) {
		throw new CueBundleImportError(
			'EXECUTABLES_REFUSED',
			`The bundle contains ${plan.executables.length} executable file${plan.executables.length === 1 ? '' : 's'}: ${plan.executables.map((e) => `"${e.source}"`).join(', ')}. Pass --allow-executables (allowExecutables: true) to permit them.`,
			{ executables: plan.executables, bundleSha256: plan.bundleSha256 }
		);
	}

	if (plan.conflicts.length > 0 && !options.force) {
		throw new CueBundleImportError(
			'CONFLICTS',
			`The import conflicts with existing data in ${plan.conflicts.length} place${plan.conflicts.length === 1 ? '' : 's'}. Pass force to overwrite.`,
			{ conflicts: plan.conflicts }
		);
	}

	// The plan may be minutes old by now (a CLI prompt, a slow disk): look again
	// right before the first write.
	if (fs.existsSync(plan.dataDir) && !options.host) assertDataDirIdle(plan.dataDir, log);
	await options.onBeforeWrite?.(plan);
	verifyBundleUnchanged(options.bundlePath, internal.bundleSha256);

	const createdDirs: string[] = [];
	const done: PlannedWrite[] = [];
	const sessionsWrite: PlannedWrite = {
		root: realpathOrResolve(plan.dataDir),
		target: path.join(plan.dataDir, 'maestro-sessions.json'),
		content: null,
		before: internal.sessionsBefore,
		via: 'file',
	};
	try {
		if (plan.createDataDir) {
			ensureDir(plan.dataDir, createdDirs);
			log('info', `Created the data directory ${plan.dataDir}.`);
		}
		for (const write of internal.writes) {
			verifyTargetContainmentAtApply(write.root, write.target, false);
			if (write.content === null && write.via === 'file') {
				done.push(write);
				fs.rmSync(write.target, { force: true });
				continue;
			}
			ensureDir(path.dirname(write.target), createdDirs);
			verifyTargetContainmentAtApply(write.root, write.target, true);
			done.push(write);
			if (write.via === 'cue-yaml') writeCueYamlAtomicSync(write.target, String(write.content));
			else if (write.via === 'layout') savePipelineLayout(internal.layout!, plan.dataDir);
			else if (write.via === 'agent-configs') {
				await writeAgentConfigsStoreFile(plan.dataDir, internal.agentConfigsData!);
			} else {
				await atomicWriteFile(write.target, write.content as Buffer, { mode: 0o644 });
				if (write.executable && allowExecutables) fs.chmodSync(write.target, 0o755);
			}
		}
		// Agents last: until this write lands, nothing points at the files above.
		if (options.host) {
			const byId = new Map((internal.sessionsData.sessions ?? []).map((s) => [s.id, s]));
			const pick = (action: CueBundleImportAgent['action']) =>
				plan.agents.filter((a) => a.action === action).map((a) => byId.get(a.id)!);
			await options.host.applyAgents({
				created: pick('create'),
				updated: pick('update'),
				exact: !!plan.local?.applied,
			});
		} else {
			verifyTargetContainmentAtApply(sessionsWrite.root, sessionsWrite.target, true);
			done.push(sessionsWrite);
			await writeSessionsStoreFile(plan.dataDir, internal.sessionsData);
		}
	} catch (error) {
		const failures: string[] = [];
		for (const write of done.reverse()) {
			try {
				await restore(write);
			} catch (restoreError) {
				failures.push(
					`${write.target}: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`
				);
			}
		}
		for (const dir of createdDirs.reverse()) {
			try {
				fs.rmdirSync(dir);
			} catch {
				// Not empty (a restore failed above) or already gone; leave it.
			}
		}
		const message = error instanceof Error ? error.message : String(error);
		const preservedCode =
			error instanceof CueBundleImportError &&
			(error.code === 'PATH_ESCAPE' ||
				error.code === 'FORBIDDEN_ENTRY' ||
				error.code === 'BUNDLE_CHANGED')
				? error.code
				: 'WRITE_FAILED';
		throw new CueBundleImportError(
			preservedCode,
			failures.length === 0
				? `Import failed and was rolled back: ${message}`
				: `Import failed and could not be fully rolled back: ${message}. Not restored: ${failures.join('; ')}`,
			{
				...(error instanceof CueBundleImportError ? error.details : {}),
				rolledBack: failures.length === 0,
				notRestored: failures,
			}
		);
	}

	for (const agent of plan.agents) {
		log(
			'info',
			`${agent.action === 'create' ? 'Imported' : 'Updated'} agent "${agent.name}" (${agent.id}).`
		);
	}
	return { plan, applied: true };
}
