/**
 * Cue bundle - the versioned, portable archive format for a Cue pipeline or a
 * single agent.
 *
 * A bundle is a zip whose root holds `manifest.json` (this module's
 * {@link CueBundleManifest}) and a generated `README.md`. Everything else is
 * addressed by a WORKSPACE KEY rather than by an absolute path, so a bundle
 * carries no trace of the machine it was exported on and can be imported into
 * a project checked out anywhere:
 *
 * ```
 * manifest.json
 * README.md
 * layout/pipeline.json                     (pipeline bundles only)
 * agents/<agentId>.json                    agent settings
 * agents/<agentId>/playbooks.json          saved playbooks
 * workspaces/<key>/.maestro/cue.yaml       filtered subscriptions + settings
 * workspaces/<key>/<project-relative path> prompt files, Auto Run documents,
 *                                          Claude Code skills, .mcp.json, CLAUDE.md,
 *                                          selected Grok skills and AGENTS.md
 * autorun/<agentId>/<filename>.md          Auto Run documents outside the workspace
 * claude-memory/<key>/<name>.md            Claude Code auto memory for a workspace
 * local.json                               machine data, exact copies only (see below)
 * ```
 *
 * An EXACT COPY (`includeLocal`) also carries `local.json`
 * ({@link CueBundleLocalData}): secret values, binary paths and the folders
 * the agents lived in, so an agent exported, deleted and imported on the same
 * machine comes back as it was. It is the one file allowed to name local
 * paths, and an importer applies it only when asked.
 *
 * Keep this module runtime-agnostic: it is read by the exporter (main and
 * CLI), and later by an importer and any renderer surface that previews one.
 */

import type { AutoDriveSettings } from './autoDrive';
import type { CodexTransport } from './codexTransport';
import type { HarnessControlMode } from './maestro-lib/providers/native-control';
import { foldPathSegment, hasGitMetadataSegment } from './pathContainment';
import type { SessionInfo } from './types';

/** Bump only on a breaking change to the archive layout or this manifest. */
export const CUE_BUNDLE_VERSION = 1;

/**
 * Oldest Cue engine that can run what a bundle describes. An importer refuses a
 * bundle whose `minEngineVersion` is newer than itself instead of writing a
 * `cue.yaml` the local engine would half-understand.
 */
export const CUE_BUNDLE_MIN_ENGINE_VERSION = '0.18.0';

/** Archive file name of the manifest at the zip root. */
export const CUE_BUNDLE_MANIFEST_PATH = 'manifest.json';

/** Archive file name of the generated human summary at the zip root. */
export const CUE_BUNDLE_README_PATH = 'README.md';

/** Archive path of the pipeline's layout entry (pipeline bundles only). */
export const CUE_BUNDLE_LAYOUT_PATH = 'layout/pipeline.json';

/**
 * Archive folder holding Claude Code's auto memory, one subfolder per
 * workspace key. Claude keeps it outside the project
 * (`<config dir>/projects/<encoded project path>/memory`), so it cannot travel
 * under `workspaces/`.
 */
export const CUE_BUNDLE_CLAUDE_MEMORY_DIR = 'claude-memory';

/** Archive path of an exact copy's machine data ({@link CueBundleLocalData}). */
export const CUE_BUNDLE_LOCAL_PATH = 'local.json';

/** What a bundle captures: one visual pipeline, or one agent. */
export type CueBundleKind = 'maestro-pipeline' | 'maestro-agent';

/** One file stored in the archive, verifiable against its bytes. */
export interface CueBundleFileEntry {
	/** Archive path, forward-slash separated, never absolute, never `..`. */
	path: string;
	/** Lowercase hex SHA-256 of the stored bytes. */
	sha256: string;
	/** Size of the stored bytes. */
	size: number;
	/**
	 * The source file was executable (a skill's script); import sets the bit again, on a file under a
	 * skill folder only. The manifest is the bundle's own word, so the mark is ignored anywhere else.
	 */
	executable?: boolean;
}

/** Where a workspace's code came from, so an importer can tell the user what to clone. */
export interface CueBundleWorkspaceSource {
	/** `origin` remote with any userinfo or token stripped. */
	gitRemote?: string;
	/** Branch checked out at export time, when HEAD named one. */
	gitBranch?: string;
	/** Full commit SHA HEAD resolved to at export time (branch tip or detached HEAD). */
	gitRef?: string;
}

/**
 * One project root. Every agent and every file that lived under that root is
 * filed under its key, which is the ONLY name a bundle has for it.
 */
export interface CueBundleWorkspace {
	/** Deterministic slug of the project root's folder name (`-2`, `-3` on collision). */
	key: string;
	/** The project root's folder name, for display. */
	name: string;
	/** Archive path of this workspace's filtered cue.yaml, when it contributed one. */
	cueConfig?: string;
	source?: CueBundleWorkspaceSource;
	/** Claude Code assets exported with this workspace, when a Claude agent works in it. */
	claude?: CueBundleClaudeAssets;
	/** Grok project resources selected for this workspace, when a Grok agent works in it. */
	grok?: CueBundleGrokResources;
}

/** `format` of {@link CueBundleGrokResources}. Any other value is refused on import. */
export const CUE_BUNDLE_GROK_RESOURCES_FORMAT = 'grok-native-resources';

/**
 * Version of {@link CueBundleGrokResources}. Bump on any change an older
 * importer would misread; the validator refuses a version it does not know
 * instead of guessing what the resources mean.
 */
export const CUE_BUNDLE_GROK_RESOURCES_VERSION = 1;

/**
 * Pinned Grok source the project roots below follow (compat.rs
 * `skill_config_dirs`). Discovery by a real binary is not qualified yet, so an
 * export states `verification: 'unverified'` and the validator says so.
 */
export const CUE_BUNDLE_GROK_SCHEMA_SOURCE =
	'xai-org/grok-build@2bdd1d6a6369de0e8c68132ea4539e9abd9e14a8';

/**
 * Project roots a carried Grok resource may come from, by kind. These are the
 * resources the phase 06 translation collection carries (`collectTranslationResources`):
 * project instructions and project skills. Rules, agents and subagents have no
 * pinned loader and never travel as resources; they are listed in `unsupported`.
 * Account-global Grok files (`auth.json`, `config.toml`, anything else under the
 * Grok home) are never a resource.
 */
export const CUE_BUNDLE_GROK_RESOURCE_ROOTS = {
	/** An instruction root IS the file. */
	instruction: ['AGENTS.md', 'CLAUDE.md'],
	/** A skill is one folder directly under one of these roots. */
	skill: ['.grok/skills', '.agents/skills'],
} as const;

export type CueBundleGrokResourceKind = keyof typeof CUE_BUNDLE_GROK_RESOURCE_ROOTS;

/** One Grok project resource the bundle carries. Its files are listed in `files` like any other. */
export interface CueBundleGrokResource {
	kind: CueBundleGrokResourceKind;
	/** The selected root it came from, one of {@link CUE_BUNDLE_GROK_RESOURCE_ROOTS}. */
	root: string;
	/** Workspace-relative path: the instruction file, or the skill folder under `root`. */
	path: string;
	/**
	 * What the exporting machine's trust settings said of it. A `disabled`
	 * resource travels so a re-export keeps it, and is imported disabled.
	 */
	trust: 'enabled' | 'disabled';
}

/**
 * One Grok MCP server the workspace's agents use. Grok keeps MCP servers in
 * its account-global `config.toml`, which never travels: only the server's name,
 * its enabled state and the NAMES of the secrets it reads. Nothing else is a
 * valid field, so a value cannot ride along under another key.
 */
export interface CueBundleGrokMcpServer {
	name: string;
	enabled: boolean;
	/** Secret names, each also in `requirements.secrets`. */
	secrets: string[];
}

/** A Grok resource that was seen but not carried, and why. */
export interface CueBundleGrokUnsupportedResource {
	/** Workspace-relative path or root (`.grok/rules`). */
	path: string;
	/** Stable code, the translation limitation's when there is one (`grok-rules-unsupported`). */
	code: string;
	/** Shown to the user on import. */
	reason: string;
}

/**
 * Grok assets a workspace carries: selected project resources, MCP secret-name
 * requirements and the resources left behind. Versioned on its own, so a newer
 * description is refused rather than half-read by an older importer.
 */
export interface CueBundleGrokResources {
	format: typeof CUE_BUNDLE_GROK_RESOURCES_FORMAT;
	version: typeof CUE_BUNDLE_GROK_RESOURCES_VERSION;
	/** Pinned source the roots follow ({@link CUE_BUNDLE_GROK_SCHEMA_SOURCE}). */
	schemaSource: string;
	/** Whether a real Grok binary was shown to discover these resources. */
	verification: 'unverified' | 'verified';
	resources: CueBundleGrokResource[];
	mcpServers?: CueBundleGrokMcpServer[];
	unsupported?: CueBundleGrokUnsupportedResource[];
}

/**
 * Claude Code assets a workspace carries. The files themselves are listed in
 * `files` like any other; this records what they are, for display and import.
 */
export interface CueBundleClaudeAssets {
	/** Skill folder names under `.claude/skills/`. */
	skills?: string[];
	/** Server names in the exported `.mcp.json`. Secrets in it are `${VAR}` references. */
	mcpServers?: string[];
	/** Project memory files (`CLAUDE.md`, `.claude/CLAUDE.md`), workspace-relative. */
	projectMemory?: string[];
	/** Auto memory file names, stored under `claude-memory/<key>/`. */
	autoMemory?: string[];
}

/** Which Claude Code assets an export includes. Each defaults to on. */
export interface CueBundleClaudeAssetSelection {
	/** `.claude/skills/` */
	skills?: boolean;
	/** `.mcp.json`, with secret values replaced by `${VAR}` references */
	mcp?: boolean;
	/** `CLAUDE.md`, `.claude/CLAUDE.md` and Claude's auto memory, secret-looking tokens redacted */
	memory?: boolean;
}

/**
 * Agent record fields only an exact copy carries, in `local.json`: each can
 * hold a secret value or a path on the exporting machine. Applied verbatim,
 * absent ones included (an absent field clears the importing agent's).
 */
export const CUE_BUNDLE_LOCAL_AGENT_FIELDS = [
	// The agent's own record, verbatim: secrets and paths included, and absent
	// when it used the provider's variables instead.
	'customEnvVars',
	'customEnvVarsDisabled',
	'customPath',
	'customProviderPath',
	'maestroPPath',
	'sessionSshRemoteConfig',
	'additionalDirectories',
	'worktreeConfig',
	// Every other provider's parked settings (paths and env included).
	'providerOverrides',
	'bookmarked',
] as const;

export type CueBundleLocalAgentField = (typeof CUE_BUNDLE_LOCAL_AGENT_FIELDS)[number];

/** One agent's entry in `local.json`. */
export type CueBundleLocalAgent = Partial<Record<CueBundleLocalAgentField, unknown>> & {
	/** Absolute working directory, kept when it sat outside the project root. */
	cwd?: string;
	/** Absolute Auto Run folder, kept when it sat outside the project root. */
	autoRunFolderPath?: string;
};

/** Contents of `local.json`: what ties an exact copy to the machine it came from. */
export interface CueBundleLocalData {
	/** Workspace key -> the absolute folder it was on the exporting machine. */
	workspaces: Record<string, string>;
	/** Agent id -> its machine-bound fields. Every exported agent has an entry. */
	agents: Record<string, CueBundleLocalAgent>;
}

/** Agents an import adds and replaces, handed to the program that owns them. */
export interface CueBundleAgentChange {
	created: SessionInfo[];
	updated: SessionInfo[];
	/**
	 * The import applied an exact copy: an updated agent takes the
	 * {@link CUE_BUNDLE_LOCAL_AGENT_FIELDS} too, absent ones clearing its own.
	 */
	exact?: boolean;
}

/** One agent the bundle carries settings for. */
export interface CueBundleAgent {
	/** The agent's id on the exporting machine. Subscriptions reference it. */
	id: string;
	name: string;
	toolType: string;
	/** Key of the workspace the agent's project root maps to. */
	workspace: string;
	/** Archive path of the agent's settings file ({@link CueBundleAgentSettings}). */
	settings: string;
	/** Archive path of the agent's saved playbooks, when it has any. */
	playbooks?: string;
}

/** Location of an agent's Auto Run folder, without its absolute path. */
export type CueBundleAutoRunLocation =
	| {
			/** The folder sits inside a workspace. */
			workspace: string;
			/** Folder path relative to the workspace root ('' for the root itself). */
			path: string;
	  }
	| {
			/** The folder sat outside every workspace; its documents were copied here. */
			bundlePath: string;
	  };

/** Contents of `agents/<agentId>.json`. */
export interface CueBundleAgentSettings {
	id: string;
	name: string;
	toolType: string;
	workspace: string;
	/** Working directory relative to the workspace root ('' when it IS the root). */
	cwd?: string;
	autoRun?: CueBundleAutoRunLocation;
	customModel?: string;
	customEffort?: string;
	customArgs?: string;
	customContextWindow?: number;
	newSessionMessage?: string;
	nudgeMessage?: string;
	autoDrive?: AutoDriveSettings;
	enableMaestroP?: boolean;
	maestroPMode?: 'interactive' | 'dynamic';
	/** Provenance of `customContextWindow`. */
	contextWindowSource?: 'user-edited';
	retryOnAvailabilityErrors?: boolean;
	retryOnTokenExhaustion?: boolean;
	codexAutoResetOnExhaustion?: boolean;
	codexTransport?: CodexTransport;
	harnessControlMode?: HarnessControlMode;
	/** File tree auto-refresh interval in seconds (0 = off). */
	fileTreeAutoRefreshInterval?: number;
	/** Document Graph layout preference. */
	documentGraphLayout?: string;
	env?: {
		/** Non-secret variables, exported with their values. */
		values?: Record<string, string>;
		/** Secret variables. Only the NAME travels; the importer must supply a value. */
		required?: string[];
		/** Variables whose value was a path on the exporting machine. Name only. */
		machineSpecific?: string[];
	};
}

/** What the importing machine must provide before the bundle can run. */
export interface CueBundleRequirements {
	/** Distinct Cue event types the subscriptions listen on. */
	events: string[];
	/** Command-line tools the subscriptions or workspaces depend on (`gh`, `git`). */
	tools: string[];
	/** Environment variable names that must hold a secret on the importing machine. */
	secrets: string[];
}

/** Contents of `manifest.json`. */
export interface CueBundleManifest {
	bundleVersion: typeof CUE_BUNDLE_VERSION;
	kind: CueBundleKind;
	producer: { app: 'maestro'; version: string };
	minEngineVersion: string;
	/** Pipeline name (pipeline bundles) or agent name (agent bundles). */
	name: string;
	workspaces: CueBundleWorkspace[];
	agents: CueBundleAgent[];
	requirements: CueBundleRequirements;
	/** Every archive entry except the manifest itself, sorted by path. */
	files: CueBundleFileEntry[];
	/** Things the importer should tell the user (SSH agents, dangling references). */
	warnings?: string[];
	/**
	 * Archive path of `local.json`, set only on an exact copy. Its presence
	 * means the bundle holds secret values and local paths: not for sharing.
	 */
	local?: string;
	/**
	 * ISO-8601 export time. Omitted unless the caller pins one (`--created-at`
	 * or `SOURCE_DATE_EPOCH`), so two exports of the same data are identical.
	 */
	createdAt?: string;
}

/**
 * Agent fields an import sets. Updating an existing agent (a forced import)
 * replaces only these, so its tabs, history and run state stay as they are.
 */
export const CUE_BUNDLE_AGENT_FIELDS = [
	'name',
	'toolType',
	'cwd',
	'fullPath',
	'projectRoot',
	'shellCwd',
	'autoRunFolderPath',
	'customModel',
	'customEffort',
	'customArgs',
	'customContextWindow',
	'newSessionMessage',
	'nudgeMessage',
	'autoDrive',
	'enableMaestroP',
	'maestroPMode',
	'contextWindowSource',
	'retryOnAvailabilityErrors',
	'retryOnTokenExhaustion',
	'codexAutoResetOnExhaustion',
	'codexTransport',
	'harnessControlMode',
	'fileTreeAutoRefreshInterval',
	'documentGraphLayout',
	'customEnvVars',
	// Set to exactly the names the bundle's agent declares, and cleared when it
	// declares none, on the desktop path as on the file path.
	'requiredSecrets',
] as const;

/** Default file name for a bundle of `name`: `nightly-review.maestro-bundle.zip`. */
export function bundleFileName(name: string): string {
	const slug =
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '') || 'bundle';
	return `${slug}.maestro-bundle.zip`;
}

// ─── Bundle path security policy (Tier 0 hard floor) ────────────────────────

/**
 * Segment names forbidden anywhere in a Cue bundle (matched via `foldPathSegment`
 * so case, trailing dots/spaces, NTFS streams, and HFS+ format chars cannot bypass).
 */
export const FORBIDDEN_BUNDLE_SEGMENTS: ReadonlySet<string> = new Set([
	'.vscode',
	'.husky',
	'.githooks',
	'.github',
	'.ssh',
	'.envrc',
	'.npmrc',
	'.gitconfig',
	'.bashrc',
	'.zshrc',
	'.profile',
	'.bash_profile',
	'.zprofile',
	'.yarnrc',
	'.yarnrc.yml',
	'.pypirc',
]);

const MAESTRO_FOLDED_NAMES: ReadonlySet<string> = new Set(['.maestro', 'maestr~1']);

const CLAUDE_SETTINGS_FILE_RE = /^settings(?:\.[^/]+)?\.json$/;

export interface ForbiddenBundleEntryMatch {
	code: 'git-metadata-path' | 'forbidden-path';
	reason: string;
}

/**
 * Classify whether an archive entry path hits the Tier 0 forbidden list
 * (`.git`, `.claude/settings*.json`, `.vscode`, `.husky`, `.envrc`, `.npmrc`,
 * `.gitconfig`, `.ssh`, `.env*`, or arbitrary dotfiles). Returns null when clean.
 */
export function classifyForbiddenBundleEntry(
	archivePath: string
): ForbiddenBundleEntryMatch | null {
	if (hasGitMetadataSegment(archivePath)) {
		return {
			code: 'git-metadata-path',
			reason:
				'A bundle cannot carry git metadata: a hook or config under .git runs the next time git runs in the project',
		};
	}

	const segments = archivePath.split(/[/\\]/);
	for (let i = 0; i < segments.length; i++) {
		const segment = segments[i];
		if (!segment) continue;
		const folded = foldPathSegment(segment);
		if (FORBIDDEN_BUNDLE_SEGMENTS.has(folded)) {
			return {
				code: 'forbidden-path',
				reason: `A bundle cannot carry forbidden path segment "${segment}"`,
			};
		}
		if (folded === '.env' || folded.startsWith('.env.')) {
			return {
				code: 'forbidden-path',
				reason: `A bundle cannot carry environment file "${segment}"`,
			};
		}
		if (folded === '.claude' && i + 1 < segments.length) {
			const nextFolded = foldPathSegment(segments[i + 1]);
			if (CLAUDE_SETTINGS_FILE_RE.test(nextFolded)) {
				return {
					code: 'forbidden-path',
					reason: `A bundle cannot carry Claude settings file ".claude/${segments[i + 1]}"`,
				};
			}
		}
	}

	if (segments[0] === 'workspaces' && segments.length >= 3) {
		const wsSegments = segments.slice(2);
		const top = wsSegments[0];
		const topFolded = foldPathSegment(top);
		if (topFolded.startsWith('.')) {
			if (topFolded === '.maestro') {
				// Owned subfolder checks handle `.maestro/*`.
			} else if (topFolded === '.claude') {
				const second = wsSegments[1];
				const secondFolded = second ? foldPathSegment(second) : '';
				const isSkills = second === 'skills' && wsSegments.length >= 3;
				const isClaudeMd = second === 'CLAUDE.md' && wsSegments.length === 2;
				if (!isSkills && !isClaudeMd) {
					return {
						code: 'forbidden-path',
						reason: `Only .claude/skills/** and .claude/CLAUDE.md may travel under .claude/ (got "${wsSegments.join('/')}")`,
					};
				}
				if (secondFolded !== 'skills' && secondFolded !== 'claude.md') {
					return {
						code: 'forbidden-path',
						reason: `Only .claude/skills/** and .claude/CLAUDE.md may travel under .claude/ (got "${wsSegments.join('/')}")`,
					};
				}
			} else if (topFolded === '.mcp.json') {
				if (wsSegments.length !== 1 || top !== '.mcp.json') {
					return {
						code: 'forbidden-path',
						reason: `Only workspace-root .mcp.json may travel (got "${wsSegments.join('/')}")`,
					};
				}
			} else if (topFolded === '.grok') {
				// Validator's `grok-account-file` check enforces `.grok/skills/**` only.
			} else if (topFolded === '.agents') {
				if (wsSegments[1] !== 'skills' || wsSegments.length < 3) {
					return {
						code: 'forbidden-path',
						reason: `Only .agents/skills/** may travel under .agents/ (got "${wsSegments.join('/')}")`,
					};
				}
			} else {
				return {
					code: 'forbidden-path',
					reason: `A bundle cannot carry dotfile or hidden directory "${top}"`,
				};
			}
		}

		for (let i = 1; i < wsSegments.length; i++) {
			const seg = wsSegments[i];
			const folded = foldPathSegment(seg);
			if (MAESTRO_FOLDED_NAMES.has(folded)) continue;
			if (folded.startsWith('.')) {
				return {
					code: 'forbidden-path',
					reason: `A bundle cannot carry nested dotfile or hidden directory "${seg}"`,
				};
			}
		}
	}

	if (segments[0] === 'autorun' && segments.length >= 3) {
		for (let i = 2; i < segments.length; i++) {
			const seg = segments[i];
			const folded = foldPathSegment(seg);
			if (MAESTRO_FOLDED_NAMES.has(folded)) continue;
			if (folded.startsWith('.')) {
				return {
					code: 'forbidden-path',
					reason: `A bundle cannot carry dotfile or hidden directory "${seg}" in Auto Run documents`,
				};
			}
		}
	}

	return null;
}

/** True when an archive entry path is forbidden by the Tier 0 bundle path floor. */
export function isForbiddenBundleEntry(archivePath: string): boolean {
	return classifyForbiddenBundleEntry(archivePath) !== null;
}

export interface WorkspaceWriteAllowlistContext {
	/** True if this workspace declared `.maestro/cue.yaml` in `manifest.workspaces[].cueConfig`. */
	declaredCueConfig?: boolean;
	/** Root-relative POSIX prompt file paths declared in the workspace's `cue.yaml`. */
	declaredPromptFiles?: ReadonlySet<string>;
	/** Root-relative POSIX Auto Run folder paths declared by agents in this workspace. */
	declaredAutoRunFolders?: readonly string[];
}

/**
 * Strict workspace write allowlist (Tier 0 hard floor).
 * Only explicitly permitted Maestro, Claude, Grok skill/instruction, and declared
 * Markdown prompt / Auto Run document paths may be written into a workspace root.
 */
export function isAllowedWorkspaceWritePath(
	relPosix: string,
	context: WorkspaceWriteAllowlistContext = {}
): boolean {
	if (!relPosix || relPosix.includes('\0') || relPosix.includes('\\') || relPosix.startsWith('/')) {
		return false;
	}
	const segments = relPosix.split('/');
	if (segments.some((s) => s === '' || s === '.' || s === '..')) return false;
	if (isForbiddenBundleEntry(`workspaces/_/${relPosix}`)) return false;

	// Exact root files
	if (
		relPosix === 'CLAUDE.md' ||
		relPosix === '.claude/CLAUDE.md' ||
		relPosix === '.mcp.json' ||
		relPosix === 'AGENTS.md'
	) {
		return true;
	}

	// Declared .maestro/cue.yaml
	if (relPosix === '.maestro/cue.yaml') {
		return context.declaredCueConfig === true;
	}

	// Owned .maestro subfolders (prompts/ and playbooks/), rejecting nested .maestro
	if (
		(relPosix.startsWith('.maestro/prompts/') && relPosix.length > '.maestro/prompts/'.length) ||
		(relPosix.startsWith('.maestro/playbooks/') && relPosix.length > '.maestro/playbooks/'.length)
	) {
		return !segments.slice(2).some((s) => MAESTRO_FOLDED_NAMES.has(foldPathSegment(s)));
	}

	// Skill folders
	if (
		(relPosix.startsWith('.claude/skills/') && relPosix.length > '.claude/skills/'.length) ||
		(relPosix.startsWith('.grok/skills/') && relPosix.length > '.grok/skills/'.length) ||
		(relPosix.startsWith('.agents/skills/') && relPosix.length > '.agents/skills/'.length)
	) {
		return !segments.slice(2).some((s) => MAESTRO_FOLDED_NAMES.has(foldPathSegment(s)));
	}

	const hasDotSegment = segments.some((s) => foldPathSegment(s).startsWith('.'));
	const hasMaestroSegment = segments.some((s) => MAESTRO_FOLDED_NAMES.has(foldPathSegment(s)));

	// Declared prompt_file / output_prompt_file / fan_out_prompt_files (.md only, no dot-dirs)
	if (
		!hasDotSegment &&
		!hasMaestroSegment &&
		/\.md$/i.test(relPosix) &&
		context.declaredPromptFiles?.has(relPosix)
	) {
		return true;
	}

	// Declared workspace-contained Auto Run documents (.md only, no dot-dirs)
	if (!hasDotSegment && !hasMaestroSegment && /\.md$/i.test(relPosix)) {
		for (const folder of context.declaredAutoRunFolders ?? []) {
			if (folder === '' || relPosix.startsWith(`${folder}/`)) {
				return true;
			}
		}
	}

	return false;
}
