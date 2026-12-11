/**
 * Cue bundle exporter - packs one visual pipeline (or one agent) into a
 * portable, deterministic zip described by `src/shared/cue-bundle-types.ts`.
 *
 * It reads Maestro's state straight off disk from an explicit `dataDir`, so it
 * runs with the desktop app closed, and it never imports Electron: the CLI
 * loads it through a dynamic `import()` (`src/cli/commands/bundle.ts`), and
 * the engine-coupling ratchet (`cue-electron-imports.test.ts`) covers this
 * folder too.
 *
 * Three guarantees, each enforced here rather than trusted to the caller:
 *
 * 1. **No secret values.** Agent env vars that look secret travel by NAME only
 *    (`env.required`), as do values shaped like a known credential (`sk-`,
 *    `ghp_`, ...) whatever their name, parked vars (`customEnvVarsDisabled`) never travel, and a
 *    literal `webhook.secret` refuses the export unless explicitly allowed.
 * 2. **No local paths.** Every absolute path is replaced by a workspace key plus
 *    a relative path, git remotes lose their userinfo, and a final guard scans
 *    every generated file for a known local root before anything is written.
 * 3. **Byte-identical output.** Entries are sorted, every entry carries the same
 *    fixed date, and `createdAt` is omitted unless the caller pins it.
 *
 * A workspace a Claude Code agent works in also carries its Claude assets
 * (skills, `.mcp.json`, memory), scrubbed by `cue-bundle-claude-assets.ts`.
 * A workspace a Grok agent works in carries its selected Grok project resources
 * (`collectGrokResources`): the phase 06 roots only, MCP servers by name and
 * secret names, and every resource left behind with its reason. Nothing under
 * the Grok account home is ever read.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import type ArchiverModule from 'archiver';
import * as yaml from 'js-yaml';
import type { Playbook, SessionInfo } from '../../../shared/types';
import type { CuePipeline, PipelineLayoutState } from '../../../shared/cue-pipeline-types';
import { CUE_CONFIG_PATH } from '../../../shared/maestro-paths';
import { hasGitMetadataSegment } from '../../../shared/pathContainment';
import { isStationPointer } from '../../../shared/maestro-lib/agents/lift-pointer';
import {
	effectiveAgentCustomEnvVars,
	resolveAgentAccountKey,
} from '../../../shared/providerProfiles';
import { isSecretEnvKey } from '../../../shared/agentEnvironment';
import {
	CUE_BUNDLE_LAYOUT_PATH,
	CUE_BUNDLE_LOCAL_AGENT_FIELDS,
	CUE_BUNDLE_LOCAL_PATH,
	CUE_BUNDLE_MANIFEST_PATH,
	CUE_BUNDLE_MIN_ENGINE_VERSION,
	CUE_BUNDLE_README_PATH,
	CUE_BUNDLE_VERSION,
	CUE_BUNDLE_GROK_RESOURCE_ROOTS,
	CUE_BUNDLE_GROK_RESOURCES_FORMAT,
	CUE_BUNDLE_GROK_RESOURCES_VERSION,
	CUE_BUNDLE_GROK_SCHEMA_SOURCE,
	classifyForbiddenBundleEntry,
	type CueBundleAgent,
	type CueBundleAgentSettings,
	type CueBundleClaudeAssetSelection,
	type CueBundleFileEntry,
	type CueBundleGrokMcpServer,
	type CueBundleGrokResource,
	type CueBundleGrokResources,
	type CueBundleGrokUnsupportedResource,
	type CueBundleKind,
	type CueBundleLocalAgent,
	type CueBundleLocalData,
	type CueBundleManifest,
	type CueBundleRequirements,
	type CueBundleWorkspace,
	type CueBundleWorkspaceSource,
} from '../../../shared/cue-bundle-types';
import { resolveCueConfigPath } from '../config/cue-config-repository';
import { resolveConfigOwner } from '../cue-session-state';
import { readSessionsStoreFile } from '../../stores/sessions-store-file';
import { readAgentConfigsStoreFile } from '../../stores/agent-configs-store-file';
import {
	MCP_CONFIG_FILE,
	collectClaudeAssets,
	mcpConfigReferences,
	resolveClaudeAssetSelection,
	scrubMcpConfig,
} from './cue-bundle-claude-assets';
import { redactCredentialTokens } from '../../../shared/agent-run/redact';
import {
	grokCompatScannerEnvName,
	readGrokNativeTrust,
} from '../../../shared/plugins/mcp-agent-config';
import { grokSubagentUnpinned } from '../../../shared/maestro-lib/translation/resources';
import {
	CUE_BUNDLE_CONFIG_ISSUE_CODES,
	validateCueBundleArchive,
	type CueBundleValidationIssue,
} from './cue-bundle-validator';
import { resolveConfigDirKeyFromEnv } from '../../../shared/maestro-lib/launch/interactive-mode';

/** Every entry gets this date, so the archive bytes depend only on content. */
export const CUE_BUNDLE_FIXED_MTIME = new Date('2026-01-01T00:00:00Z');

export interface CueBundleExportOptions {
	/** Maestro's data directory (`maestro-sessions.json`, `playbooks/`, layout file). */
	dataDir: string;
	/** Export this pipeline (matched by name, then id). Exclusive with `agentId`. */
	pipeline?: string;
	/** Export this agent. The caller resolves a user-typed name to an id first. */
	agentId?: string;
	/** Where to write the zip. Parent directories are created. */
	outputPath: string;
	/** Permit a literal `webhook.secret` in an exported subscription. */
	allowInlineSecrets?: boolean;
	/** Pin `manifest.createdAt` (ISO-8601). Wins over `SOURCE_DATE_EPOCH`. */
	createdAt?: string;
	/** Version string recorded as `manifest.producer.version`. */
	producerVersion?: string;
	/** Environment consulted for `SOURCE_DATE_EPOCH` and `CLAUDE_CONFIG_DIR`. Defaults to `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Claude Code assets to include for workspaces a Claude agent works in. Each defaults to on. */
	claudeAssets?: CueBundleClaudeAssetSelection;
	/** Claude's config directory, for auto memory. Defaults to `CLAUDE_CONFIG_DIR` or `~/.claude`. */
	claudeConfigDir?: string;
	/**
	 * The agents, when the caller holds them live (the desktop app, whose
	 * sessions may sit in a custom sync folder). Defaults to the data
	 * directory's `maestro-sessions.json`.
	 */
	sessions?: SessionInfo[];
	/** Folder of `maestro-agent-configs.json`, when it is not the data directory. */
	agentConfigsDir?: string;
	/**
	 * Agent exports only: carry the agent's Cue subscriptions. Defaults to on;
	 * off when Cue is disabled, so the bundle holds no cue.yaml at all.
	 */
	includeCue?: boolean;
	/**
	 * Make an EXACT COPY: also write `local.json` with the agents' secret
	 * values, binary paths, SSH settings, other providers' settings and the
	 * folders they lived in, so an import on this machine restores them as
	 * they were. The bundle then names local paths and holds secrets: it is a
	 * backup, not something to share.
	 */
	includeLocal?: boolean;
}

export interface CueBundleExportResult {
	outputPath: string;
	manifest: CueBundleManifest;
	/** Size of the written zip. */
	size: number;
	/** SHA-256 of the written zip. */
	sha256: string;
}

/**
 * A generated cue.yaml would fail `bundle validate`'s config checks (and so the
 * bundle would be refused by every import). `details.errors` holds every
 * problem; the message lists them too, naming each one's workspace and
 * subscription.
 */
export class CueBundleExportInvalidError extends Error {
	readonly code = 'BUNDLE_INVALID';
	constructor(
		message: string,
		readonly details: { errors: CueBundleValidationIssue[] }
	) {
		super(message);
		this.name = 'CueBundleExportInvalidError';
	}
}

/** Raw (un-normalized) subscription as it sits in cue.yaml. */
type RawSubscription = Record<string, unknown>;

interface RawCueDocument {
	subscriptions?: unknown;
	settings?: Record<string, unknown>;
}

interface WorkspaceBuild {
	root: string;
	key: string;
	subscriptions: RawSubscription[];
	settings?: Record<string, unknown>;
	contributedConfig: boolean;
}

// ─── Small pure helpers ─────────────────────────────────────────────────────

function toPosix(p: string): string {
	return p.split(path.sep).join('/');
}

function sha256(data: Buffer | string): string {
	return crypto.createHash('sha256').update(data).digest('hex');
}

function slugify(value: string): string {
	const slug = value
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '');
	return slug || 'workspace';
}

function asStringList(value: unknown): string[] {
	if (typeof value === 'string') return value ? [value] : [];
	if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && !!v);
	return [];
}

function sortedUnique(values: Iterable<string>): string[] {
	return [...new Set(values)].sort();
}

/**
 * True when `child` is `parent` or sits beneath it. Windows paths are compared
 * case-insensitively, since `C:\Proj` and `c:\proj` name the same folder there
 * and a case-sensitive check would call an Auto Run folder "outside" its root.
 */
export function isWithin(
	parent: string,
	child: string,
	platform: NodeJS.Platform = process.platform
): boolean {
	// `path.posix`, not `path`: on a Windows host `path` is `path.win32`, which
	// would fold case for the POSIX rules a non-win32 `platform` asks for.
	const p = platform === 'win32' ? path.win32 : path.posix;
	const fold = (s: string) => (platform === 'win32' ? s.toLowerCase() : s);
	const rel = p.relative(fold(parent), fold(child));
	return rel === '' || (!rel.startsWith('..') && !p.isAbsolute(rel));
}

/**
 * Value prefixes that mark a well-known credential (OpenAI/Anthropic `sk-`,
 * GitHub `ghp_` / `github_pat_`, Slack `xox*`). Catches a secret stored under
 * a name `isSecretEnvKey` does not recognize.
 */
const SECRET_VALUE_PREFIXES = ['sk-', 'ghp_', 'github_pat_', 'xox'];

function looksLikeSecretValue(value: unknown): boolean {
	return typeof value === 'string' && SECRET_VALUE_PREFIXES.some((p) => value.startsWith(p));
}

function readJsonFile<T>(filePath: string): T | undefined {
	try {
		return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as T;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw new Error(
			`Could not read ${path.basename(filePath)}: ${error instanceof Error ? error.message : String(error)}`
		);
	}
}

/**
 * Assign each project root a deterministic key: roots are sorted, then each
 * takes the slug of its folder name, with `-2`, `-3` on collision.
 */
export function assignWorkspaceKeys(roots: Iterable<string>): Map<string, string> {
	const keys = new Map<string, string>();
	const taken = new Set<string>();
	for (const root of sortedUnique(roots)) {
		const base = slugify(path.basename(root));
		let key = base;
		for (let n = 2; taken.has(key); n++) key = `${base}-${n}`;
		taken.add(key);
		keys.set(root, key);
	}
	return keys;
}

/**
 * Strip credentials from a git remote. `https://token@github.com/o/r` becomes
 * `https://github.com/o/r`; scp-style `git@host:o/r` is left alone, since `git`
 * there is a login name rather than a secret.
 */
export function scrubGitRemote(remote: string): string {
	const trimmed = remote.trim();
	if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return trimmed;
	try {
		const url = new URL(trimmed);
		if (/^https?:$/i.test(url.protocol)) url.username = '';
		url.password = '';
		url.search = '';
		url.hash = '';
		return url.toString();
	} catch {
		// Unparseable but scheme-shaped: drop anything that looks like userinfo.
		return trimmed.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, '$1');
	}
}

// ─── Git source info (read from .git directly, no process spawn) ────────────

function resolveGitDirs(root: string): { gitDir: string; commonDir: string } | null {
	const dotGit = path.join(root, '.git');
	let stat: fs.Stats;
	try {
		stat = fs.statSync(dotGit);
	} catch {
		return null;
	}
	let gitDir = dotGit;
	if (stat.isFile()) {
		const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf-8'));
		if (!match) return null;
		gitDir = path.resolve(root, match[1].trim());
	}
	let commonDir = gitDir;
	try {
		const common = fs.readFileSync(path.join(gitDir, 'commondir'), 'utf-8').trim();
		if (common) commonDir = path.resolve(gitDir, common);
	} catch {
		// Not a linked worktree.
	}
	return { gitDir, commonDir };
}

function readGitSource(root: string): CueBundleWorkspaceSource | undefined {
	const dirs = resolveGitDirs(root);
	if (!dirs) return undefined;
	const source: CueBundleWorkspaceSource = {};
	try {
		const config = fs.readFileSync(path.join(dirs.commonDir, 'config'), 'utf-8');
		const section = /\[remote\s+"origin"\]([^[]*)/.exec(config);
		const url = section && /^\s*url\s*=\s*(.+)$/m.exec(section[1]);
		if (url) source.gitRemote = scrubGitRemote(url[1]);
	} catch {
		// No config, no remote.
	}
	let head: string | undefined;
	try {
		head = fs.readFileSync(path.join(dirs.gitDir, 'HEAD'), 'utf-8').trim();
	} catch {
		// Unreadable HEAD: no branch, no commit.
	}
	if (head) {
		const ref = /^ref:\s*(\S+)$/.exec(head);
		if (ref) {
			const branch = /^refs\/heads\/(.+)$/.exec(ref[1]);
			if (branch) source.gitBranch = branch[1];
			const sha = resolveGitRef(dirs, ref[1]);
			if (sha) source.gitRef = sha;
		} else if (GIT_SHA_RE.test(head)) {
			source.gitRef = head.toLowerCase();
		}
	}
	return source.gitRemote || source.gitBranch || source.gitRef ? source : undefined;
}

/** A full SHA-1 or SHA-256 object name. */
const GIT_SHA_RE = /^[0-9a-f]{40}([0-9a-f]{24})?$/i;

/**
 * Resolve a symbolic ref (`refs/heads/main`) to its commit: the loose ref file
 * first (per-worktree dir, then the shared one), then `packed-refs`. Returns
 * undefined for an unborn branch.
 */
function resolveGitRef(
	dirs: { gitDir: string; commonDir: string },
	ref: string
): string | undefined {
	for (const dir of new Set([dirs.gitDir, dirs.commonDir])) {
		try {
			const value = fs.readFileSync(path.join(dir, ref), 'utf-8').trim();
			if (GIT_SHA_RE.test(value)) return value.toLowerCase();
		} catch {
			// Not a loose ref here.
		}
	}
	try {
		const packed = fs.readFileSync(path.join(dirs.commonDir, 'packed-refs'), 'utf-8');
		for (const line of packed.split(/\r?\n/)) {
			const [sha, name] = line.trim().split(/\s+/);
			if (name === ref && sha && GIT_SHA_RE.test(sha)) return sha.toLowerCase();
		}
	} catch {
		// No packed-refs.
	}
	return undefined;
}

// ─── Data loading ────────────────────────────────────────────────────────────

function readProviderEnv(dataDir: string, toolType: string): Record<string, string> | undefined {
	const env = readAgentConfigsStoreFile(dataDir).configs[toolType]?.customEnvVars;
	return env && typeof env === 'object' ? (env as Record<string, string>) : undefined;
}

function readPlaybooks(dataDir: string, agentId: string): Playbook[] {
	const file = readJsonFile<{ playbooks?: Playbook[] }>(
		path.join(dataDir, 'playbooks', `${agentId}.json`)
	);
	return Array.isArray(file?.playbooks) ? file.playbooks : [];
}

function findPipeline(dataDir: string, identifier: string): CuePipeline | undefined {
	const layout = readJsonFile<PipelineLayoutState>(path.join(dataDir, 'cue-pipeline-layout.json'));
	const pipelines = Array.isArray(layout?.pipelines) ? layout.pipelines : [];
	return pipelines.find((p) => p.name === identifier) ?? pipelines.find((p) => p.id === identifier);
}

function readCueDocument(root: string): RawCueDocument | undefined {
	const configPath = resolveCueConfigPath(root);
	if (!configPath) return undefined;
	let parsed: unknown;
	try {
		parsed = yaml.load(fs.readFileSync(configPath, 'utf-8'));
	} catch (error) {
		throw new Error(
			`Could not parse the Cue config in workspace "${path.basename(root)}": ${error instanceof Error ? error.message : String(error)}`
		);
	}
	return parsed && typeof parsed === 'object' ? (parsed as RawCueDocument) : undefined;
}

function rawSubscriptions(doc: RawCueDocument | undefined): RawSubscription[] {
	if (!doc || !Array.isArray(doc.subscriptions)) return [];
	return doc.subscriptions.filter(
		(s): s is RawSubscription => !!s && typeof s === 'object' && !Array.isArray(s)
	);
}

function agentRoot(session: SessionInfo): string {
	return path.resolve(session.projectRoot || session.cwd);
}

// ─── Prompt-file containment ─────────────────────────────────────────────────

/**
 * Resolve a prompt file referenced from cue.yaml and prove it stays inside the
 * project root, following symlinks. Returns the root-relative POSIX path.
 */
function resolveContainedFile(root: string, ref: string, what: string): string {
	const realRoot = fs.realpathSync(root);
	const candidate = path.isAbsolute(ref) ? path.resolve(ref) : path.resolve(root, ref);
	if (!isWithin(path.resolve(root), candidate) && !isWithin(realRoot, candidate)) {
		throw new Error(`${what} "${ref}" escapes its project root`);
	}
	let real: string;
	try {
		real = fs.realpathSync(candidate);
	} catch {
		throw new Error(`${what} "${ref}" does not exist`);
	}
	if (!isWithin(realRoot, real)) {
		throw new Error(`${what} "${ref}" resolves through a symlink outside its project root`);
	}
	if (!fs.statSync(real).isFile()) {
		throw new Error(`${what} "${ref}" is not a file`);
	}
	return toPosix(path.relative(realRoot, real));
}

// ─── The exporter ────────────────────────────────────────────────────────────

class BundleBuilder {
	readonly files = new Map<string, Buffer>();
	readonly warnings = new Set<string>();
	/** Archive paths whose source was executable; stored 0755 and flagged in the manifest. */
	readonly executables = new Set<string>();

	add(archivePath: string, content: Buffer | string): void {
		const forbidden = classifyForbiddenBundleEntry(archivePath);
		if (forbidden) {
			throw new Error(
				`Refusing to pack forbidden bundle path "${archivePath}": ${forbidden.reason}`
			);
		}
		const buf = typeof content === 'string' ? Buffer.from(content, 'utf-8') : content;
		const existing = this.files.get(archivePath);
		if (existing && !existing.equals(buf)) {
			throw new Error(`Two different files map to the same bundle path: ${archivePath}`);
		}
		this.files.set(archivePath, buf);
	}

	addJson(archivePath: string, value: unknown): void {
		this.add(archivePath, JSON.stringify(value, null, '\t') + '\n');
	}
}

function resolveCreatedAt(options: CueBundleExportOptions): string | undefined {
	if (options.createdAt) {
		const ms = Date.parse(options.createdAt);
		if (Number.isNaN(ms)) throw new Error(`Invalid --created-at value: ${options.createdAt}`);
		return new Date(ms).toISOString();
	}
	const epoch = (options.env ?? process.env).SOURCE_DATE_EPOCH;
	if (epoch !== undefined && epoch !== '') {
		const seconds = Number(epoch);
		if (!Number.isFinite(seconds)) throw new Error(`Invalid SOURCE_DATE_EPOCH: ${epoch}`);
		return new Date(seconds * 1000).toISOString();
	}
	return undefined;
}

/**
 * The agent an unassigned subscription runs on, by the runtime's own owner
 * rule (`resolveConfigOwner`): `settings.owner_agent_id` matched by id, then by
 * display name, among this root's agents; else the first candidate in
 * `maestro-sessions.json` (not a terminal agent, and with a cue.yaml). When
 * no agent runs them (an owner that matches nobody, or an ambiguous name),
 * there is no target, and a warning carries the runtime's reason if `subs`
 * has unassigned subscriptions.
 */
function resolveUnownedTarget(
	doc: RawCueDocument | undefined,
	root: string,
	sessions: SessionInfo[],
	subs: RawSubscription[],
	builder: BundleBuilder
): string | undefined {
	const owner = doc?.settings?.owner_agent_id;
	const { owner: target, problem } = resolveConfigOwner({
		projectRoot: root,
		sessions: sessions.map((s) => ({ ...s, projectRoot: agentRoot(s) })),
		hasCueConfig: (r) => resolveCueConfigPath(r) !== null,
		config: { settings: { owner_agent_id: typeof owner === 'string' ? owner : undefined } },
	});
	if (problem && subs.some((s) => !(typeof s.agent_id === 'string' && s.agent_id))) {
		builder.warnings.add(
			`cue.yaml in "${path.basename(root)}": ${problem} No agent was exported to run them.`
		);
	}
	return target?.id;
}

/**
 * A workspace's cue.yaml settings as the bundle carries them. An
 * `owner_agent_id` naming an agent the bundle leaves out is dropped when every
 * exported subscription there is pinned (`agent_id`): the owner decides only
 * who runs unpinned ones, so it means nothing to this bundle, and kept it
 * would fail validation and, merged into a folder with no owner of its own,
 * change who runs that folder's subscriptions. With an unpinned subscription
 * it stays, so the validator reports the owner the bundle is missing.
 */
function settingsForBundle(
	settings: Record<string, unknown>,
	subs: RawSubscription[],
	agents: SessionInfo[]
): Record<string, unknown> {
	const owner = settings.owner_agent_id;
	if (typeof owner !== 'string' || !owner) return settings;
	if (agents.some((a) => a.id === owner || a.name === owner)) return settings;
	if (!subs.every((s) => typeof s.agent_id === 'string' && s.agent_id)) return settings;
	const { owner_agent_id: _dropped, ...rest } = settings;
	return rest;
}

/**
 * Resolve one `source_session` entry the way the completion service matches
 * it (by id, else by display name). An id wins outright; a name matches every
 * agent carrying it. Unmatched entries pass through so the caller can warn.
 */
function resolveSourceSession(entry: string, sessions: SessionInfo[]): string[] {
	if (sessions.some((s) => s.id === entry)) return [entry];
	const byName = sessions.filter((s) => s.name === entry).map((s) => s.id);
	return byName.length > 0 ? byName : [entry];
}

/**
 * Every agent a set of subscriptions needs: its target (or `unownedTarget` for
 * a subscription with no `agent_id`), its fan-out targets, and the upstream
 * agents an `agent.completed` chain waits on.
 */
function referencedAgentIds(
	subs: RawSubscription[],
	sessions: SessionInfo[],
	unownedTarget?: string
): string[] {
	const ids: string[] = [];
	for (const sub of subs) {
		const targets = asStringList(sub.agent_id);
		if (targets.length === 0 && unownedTarget) targets.push(unownedTarget);
		ids.push(...targets);
		ids.push(...asStringList(sub.source_session_ids));
		for (const entry of asStringList(sub.source_session)) {
			ids.push(...resolveSourceSession(entry, sessions));
		}
		ids.push(...asStringList(sub.fan_out_ids));
	}
	return ids;
}

/** Rewrite one subscription's prompt-file references to root-relative paths, collecting the files. */
function collectPromptFiles(
	sub: RawSubscription,
	root: string,
	onFile: (relative: string) => void
): RawSubscription {
	const out: RawSubscription = { ...sub };
	const name = typeof sub.name === 'string' ? sub.name : '(unnamed)';
	for (const field of ['prompt_file', 'output_prompt_file'] as const) {
		const ref = sub[field];
		if (typeof ref === 'string' && ref) {
			const rel = resolveContainedFile(root, ref, `Subscription "${name}" ${field}`);
			out[field] = rel;
			onFile(rel);
		}
	}
	if (Array.isArray(sub.fan_out_prompt_files)) {
		out.fan_out_prompt_files = sub.fan_out_prompt_files.map((ref) => {
			if (typeof ref !== 'string' || !ref) return ref;
			const rel = resolveContainedFile(root, ref, `Subscription "${name}" fan_out_prompt_files`);
			onFile(rel);
			return rel;
		});
	}
	return out;
}

function buildAgentSettings(
	session: SessionInfo,
	agentConfigsDir: string,
	workspaceKey: string,
	root: string,
	autoRun: CueBundleAgentSettings['autoRun'],
	builder: BundleBuilder,
	mcpSecrets: readonly string[],
	/** An exact copy carries what the portable settings leave out; skip the "set it again" warnings. */
	exact: boolean
): CueBundleAgentSettings {
	const settings: CueBundleAgentSettings = {
		id: session.id,
		name: session.name,
		toolType: session.toolType,
		workspace: workspaceKey,
	};
	if (session.cwd) {
		const cwd = path.resolve(session.cwd);
		if (isWithin(root, cwd)) settings.cwd = toPosix(path.relative(root, cwd));
		else if (!exact)
			builder.warnings.add(
				`Agent "${session.name}" works outside its project root; its working directory was not exported.`
			);
	}
	if (autoRun) settings.autoRun = autoRun;
	if (session.customModel) settings.customModel = session.customModel;
	if (session.customEffort) settings.customEffort = session.customEffort;
	if (session.customArgs) settings.customArgs = session.customArgs;
	if (typeof session.customContextWindow === 'number') {
		settings.customContextWindow = session.customContextWindow;
	}
	if (session.newSessionMessage) settings.newSessionMessage = session.newSessionMessage;
	if (session.nudgeMessage) settings.nudgeMessage = session.nudgeMessage;
	if (typeof session.enableMaestroP === 'boolean') settings.enableMaestroP = session.enableMaestroP;
	if (session.maestroPMode) settings.maestroPMode = session.maestroPMode;
	const record = session as SessionInfo & {
		contextWindowSource?: 'user-edited';
		fileTreeAutoRefreshInterval?: number;
		documentGraphLayout?: string;
	};
	if (record.contextWindowSource) settings.contextWindowSource = record.contextWindowSource;
	for (const flag of [
		'retryOnAvailabilityErrors',
		'retryOnTokenExhaustion',
		'codexAutoResetOnExhaustion',
	] as const) {
		if (typeof session[flag] === 'boolean') settings[flag] = session[flag];
	}
	if (session.codexTransport) settings.codexTransport = session.codexTransport;
	if (session.harnessControlMode === 'native') settings.harnessControlMode = 'native';
	if (typeof record.fileTreeAutoRefreshInterval === 'number') {
		settings.fileTreeAutoRefreshInterval = record.fileTreeAutoRefreshInterval;
	}
	if (record.documentGraphLayout) settings.documentGraphLayout = record.documentGraphLayout;

	// The effective env is the agent's own record OR the provider's, never a
	// merge (`effectiveAgentCustomEnvVars`). Parked vars live in a separate
	// `*Disabled` record that is simply never read here.
	const env = effectiveAgentCustomEnvVars(
		session.customEnvVars,
		readProviderEnv(agentConfigsDir, session.toolType)
	);
	const values: Record<string, string> = {};
	const required: string[] = [];
	const machineSpecific: string[] = [];
	const secretByValue: string[] = [];
	for (const key of Object.keys(env).sort()) {
		const value = env[key];
		if (isSecretEnvKey(key)) required.push(key);
		else if (looksLikeSecretValue(value)) {
			required.push(key);
			secretByValue.push(key);
		} else if (typeof value === 'string' && (path.isAbsolute(value) || value.startsWith('~'))) {
			machineSpecific.push(key);
		} else values[key] = String(value);
	}
	// Names an imported agent declared without a value (`requiredSecrets`): a
	// server agent's secrets come from files or the environment, so they are on
	// the record by name and nowhere else. Without this a re-export would drop
	// the requirement the original bundle stated. A Claude agent also declares
	// the secrets its workspace's `.mcp.json` references (`mcpSecrets`): on a
	// server its launch carries only its own secrets, and Claude Code expands
	// the references from that environment. A Grok agent declares the secret
	// names its workspace's Grok MCP servers read, for the same reason.
	for (const name of [...(session.requiredSecrets ?? []), ...mcpSecrets]) {
		if (!required.includes(name) && !(name in values)) required.push(name);
	}
	required.sort();
	if (secretByValue.length > 0 && !exact) {
		builder.warnings.add(
			`Agent "${session.name}" sets ${secretByValue.join(', ')} to a value that looks like a credential; ${secretByValue.length === 1 ? 'it was' : 'they were'} exported by name only. Set ${secretByValue.length === 1 ? 'it' : 'them'} again after import.`
		);
	}
	if (machineSpecific.length > 0 && !exact) {
		builder.warnings.add(
			`Agent "${session.name}" sets ${machineSpecific.join(', ')} to a local path; set ${machineSpecific.length === 1 ? 'it' : 'them'} again after import.`
		);
	}
	if (Object.keys(values).length || required.length || machineSpecific.length) {
		settings.env = {
			...(Object.keys(values).length ? { values } : {}),
			...(required.length ? { required } : {}),
			...(machineSpecific.length ? { machineSpecific } : {}),
		};
	}
	return settings;
}

/**
 * An exact copy's machine-bound fields for one agent (`local.json`): the
 * {@link CUE_BUNDLE_LOCAL_AGENT_FIELDS} it has, verbatim, plus its working
 * directory and Auto Run folder when either sat outside the project root,
 * where the portable settings cannot name them.
 */
function buildLocalAgent(session: SessionInfo, root: string): CueBundleLocalAgent {
	const record = session as unknown as Record<string, unknown>;
	const local: CueBundleLocalAgent = {};
	for (const field of CUE_BUNDLE_LOCAL_AGENT_FIELDS) {
		if (record[field] !== undefined) local[field] = record[field];
	}
	if (session.cwd && !isWithin(root, path.resolve(session.cwd))) {
		local.cwd = path.resolve(session.cwd);
	}
	if (session.autoRunFolderPath && !isWithin(root, path.resolve(session.autoRunFolderPath))) {
		local.autoRunFolderPath = path.resolve(session.autoRunFolderPath);
	}
	return local;
}

// Grok project resources. The roots are the translation resource collection's
// (`collectTranslationResources`), as pinned in CUE_BUNDLE_GROK_RESOURCE_ROOTS.

/** A Grok resource file over this size, or past this count, is left out with a warning (the Claude skill limits). */
const MAX_GROK_RESOURCE_FILE_BYTES = 1024 * 1024;
const MAX_GROK_RESOURCE_FILES = 500;
/** The compat scanner that loads a project `.mcp.json` into Grok (pinned compat.rs). */
const GROK_PROJECT_MCP_SCANNER = grokCompatScannerEnvName('claude', 'mcps');

interface GrokResourceCollection {
	files: Array<{ archivePath: string; content: Buffer; executable?: boolean }>;
	/** Secret names the workspace's Grok MCP servers read. */
	secrets: string[];
	warnings: string[];
	/** The manifest block; undefined when the workspace has no Grok resource at all. */
	resources?: CueBundleGrokResources;
}

function lstatIfPresent(p: string): fs.Stats | undefined {
	try {
		return fs.lstatSync(p);
	} catch {
		return undefined;
	}
}

function sortedDirEntries(dir: string): fs.Dirent[] {
	// A skill kept as a git clone has a `.git` of its own; git metadata never travels in a bundle.
	return fs
		.readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.name !== '.DS_Store' && !hasGitMetadataSegment(entry.name))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Collect one workspace's Grok project resources for the Grok agents working
 * in it. Only regular files under real (not linked) folders of the workspace
 * travel, text redacted exactly as the Claude assets are; a link is listed as
 * unsupported, never followed. The project `.mcp.json` (loaded by Grok's
 * Claude compat scanner) travels scrubbed, and its servers are described by
 * name, the secret names they read, and whether the agents' environment leaves
 * that scanner on. Grok's own MCP servers live in its account-global
 * `config.toml`, which is never read, and neither is anything else under the
 * Grok home. `verification` stays `unverified` until Phase 11 qualifies
 * discovery by a real binary.
 */
function collectGrokResources(
	root: string,
	key: string,
	agentEnvs: Array<Record<string, string>>,
	includeMcp: boolean
): GrokResourceCollection {
	const files: GrokResourceCollection['files'] = [];
	const warnings: string[] = [];
	const resources: CueBundleGrokResource[] = [];
	const unsupported: CueBundleGrokUnsupportedResource[] = [];
	const mcpServers: CueBundleGrokMcpServer[] = [];
	const secrets = new Set<string>();
	const addFile = (rel: string) => {
		const abs = path.join(root, rel);
		let content = fs.readFileSync(abs);
		if (!content.subarray(0, 8000).includes(0)) {
			const { text, redacted } = redactCredentialTokens(content.toString('utf-8'));
			if (redacted > 0) {
				warnings.push(
					`Redacted ${redacted} secret-looking token${redacted === 1 ? '' : 's'} in ${key}/${rel}.`
				);
			}
			content = Buffer.from(text, 'utf-8');
		}
		const executable = (fs.statSync(abs).mode & 0o111) !== 0;
		files.push({
			archivePath: `workspaces/${key}/${rel}`,
			content,
			...(executable ? { executable } : {}),
		});
	};
	const linked = (rel: string) =>
		unsupported.push({
			path: rel,
			code: 'grok-resource-symlink',
			reason: 'it is a symbolic link; only regular files and folders inside the workspace travel',
		});
	/** Whether every segment of `rel` is a real directory, recording the first link met. */
	const realDirectory = (rel: string): boolean => {
		const parts = rel.split('/');
		for (let i = 1; i <= parts.length; i++) {
			const sub = parts.slice(0, i).join('/');
			const stat = lstatIfPresent(path.join(root, sub));
			if (stat?.isSymbolicLink()) {
				if (!unsupported.some((u) => u.path === sub)) linked(sub);
				return false;
			}
			if (!stat?.isDirectory()) return false;
		}
		return true;
	};

	for (const rel of CUE_BUNDLE_GROK_RESOURCE_ROOTS.instruction) {
		const stat = lstatIfPresent(path.join(root, rel));
		if (stat?.isSymbolicLink()) linked(rel);
		else if (stat?.isFile()) {
			addFile(rel);
			resources.push({ kind: 'instruction', root: rel, path: rel, trust: 'enabled' });
		}
	}

	let fileCount = 0;
	let truncated = false;
	for (const skillRoot of CUE_BUNDLE_GROK_RESOURCE_ROOTS.skill) {
		if (!realDirectory(skillRoot)) continue;
		for (const entry of sortedDirEntries(path.join(root, skillRoot))) {
			const rel = `${skillRoot}/${entry.name}`;
			if (entry.isSymbolicLink()) {
				linked(rel);
				continue;
			}
			if (!entry.isDirectory()) {
				unsupported.push({
					path: rel,
					code: 'grok-skill-not-folder',
					reason: `a Grok skill is one folder directly under ${skillRoot}`,
				});
				continue;
			}
			const skillFiles: string[] = [];
			let links = 0;
			const walk = (dirRel: string) => {
				for (const child of sortedDirEntries(path.join(root, dirRel))) {
					const childRel = `${dirRel}/${child.name}`;
					if (child.isSymbolicLink()) links++;
					else if (child.isDirectory()) walk(childRel);
					else if (!child.isFile()) continue;
					else if (fs.statSync(path.join(root, childRel)).size > MAX_GROK_RESOURCE_FILE_BYTES) {
						warnings.push(`Workspace "${key}": skipped ${childRel}, which is over 1 MB.`);
					} else if (fileCount >= MAX_GROK_RESOURCE_FILES) truncated = true;
					else {
						skillFiles.push(childRel);
						fileCount++;
					}
				}
			};
			walk(rel);
			if (links > 0) {
				warnings.push(
					`Workspace "${key}": skipped ${links} symbolic link${links === 1 ? '' : 's'} in ${rel}.`
				);
			}
			if (skillFiles.length === 0) continue;
			for (const file of skillFiles) addFile(file);
			resources.push({ kind: 'skill', root: skillRoot, path: rel, trust: 'enabled' });
		}
	}
	if (truncated) {
		warnings.push(
			`Workspace "${key}": its Grok skills have more than ${MAX_GROK_RESOURCE_FILES} files; only the first ${MAX_GROK_RESOURCE_FILES} were exported.`
		);
	}

	// Seen, never carried: their loader contract is not pinned (phase 06 limitations).
	const hasMarkdown = (rel: string) =>
		realDirectory(rel) &&
		(fs.readdirSync(path.join(root, rel), { recursive: true }) as string[]).some((name) =>
			name.toLowerCase().endsWith('.md')
		);
	if (hasMarkdown('.grok/rules')) {
		unsupported.push({
			path: '.grok/rules',
			code: 'grok-rules-unsupported',
			reason:
				"Grok's rule loader semantics are not pinned, so rules are not carried. The files stay in the project.",
		});
	}
	if (hasMarkdown('.grok/agents')) {
		const limitation = grokSubagentUnpinned('warning', '.grok/agents');
		unsupported.push({
			path: '.grok/agents',
			code: limitation.code,
			reason: limitation.message.slice('.grok/agents: '.length),
		});
	}

	const mcpStat = includeMcp ? lstatIfPresent(path.join(root, MCP_CONFIG_FILE)) : undefined;
	if (mcpStat?.isSymbolicLink()) linked(MCP_CONFIG_FILE);
	else if (mcpStat?.isFile()) {
		try {
			const scrubbed = scrubMcpConfig(fs.readFileSync(path.join(root, MCP_CONFIG_FILE), 'utf-8'));
			files.push({
				archivePath: `workspaces/${key}/${MCP_CONFIG_FILE}`,
				content: Buffer.from(scrubbed.content, 'utf-8'),
			});
			warnings.push(...scrubbed.warnings);
			const cells = agentEnvs.map(
				(env) => readGrokNativeTrust(env).scanners[GROK_PROJECT_MCP_SCANNER]
			);
			const enabled = !cells.includes('disabled');
			if (!enabled && cells.some((cell) => cell !== 'disabled')) {
				warnings.push(
					`Workspace "${key}": its Grok agents disagree on ${GROK_PROJECT_MCP_SCANNER}; its MCP servers are described as disabled.`
				);
			}
			const servers = (JSON.parse(scrubbed.content) as { mcpServers?: Record<string, unknown> })
				.mcpServers;
			for (const name of scrubbed.servers) {
				const serverSecrets = mcpConfigReferences(JSON.stringify(servers?.[name] ?? {})).filter(
					(ref) => scrubbed.secrets.includes(ref)
				);
				for (const ref of serverSecrets) secrets.add(ref);
				mcpServers.push({ name, enabled, secrets: serverSecrets });
			}
		} catch (error) {
			warnings.push(
				`Workspace "${key}": ${MCP_CONFIG_FILE} was left out (${error instanceof Error ? error.message : String(error)}).`
			);
		}
	}

	if (resources.length === 0 && mcpServers.length === 0 && unsupported.length === 0) {
		return { files, secrets: [], warnings };
	}
	return {
		files,
		secrets: [...secrets].sort(),
		warnings,
		resources: {
			format: CUE_BUNDLE_GROK_RESOURCES_FORMAT,
			version: CUE_BUNDLE_GROK_RESOURCES_VERSION,
			schemaSource: CUE_BUNDLE_GROK_SCHEMA_SOURCE,
			verification: 'unverified',
			resources,
			...(mcpServers.length > 0 ? { mcpServers } : {}),
			...(unsupported.length > 0 ? { unsupported } : {}),
		},
	};
}

/** Every `.md` under a folder, as folder-relative POSIX paths, sorted. */
function listMarkdownFiles(folder: string): string[] {
	const out: string[] = [];
	const walk = (dir: string) => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const full = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(full);
			else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
				out.push(toPosix(path.relative(folder, full)));
			}
		}
	};
	walk(folder);
	return out.sort();
}

/** Strings that must never appear in a generated file, each also in its JSON-escaped form. */
function forbiddenNeedles(roots: Iterable<string>): string[] {
	const needles = new Set<string>();
	for (const raw of roots) {
		if (!raw || raw.length < 2) continue;
		const resolved = path.resolve(raw);
		if (resolved === path.parse(resolved).root) continue;
		needles.add(resolved);
		needles.add(JSON.stringify(resolved).slice(1, -1));
		needles.add(toPosix(resolved));
	}
	return [...needles];
}

function assertNoLocalPaths(
	builder: BundleBuilder,
	generated: Set<string>,
	needles: string[]
): void {
	for (const archivePath of [...generated].sort()) {
		const text = builder.files.get(archivePath)?.toString('utf-8') ?? '';
		const hit = needles.find((needle) => text.includes(needle));
		if (hit) {
			throw new Error(
				`Refusing to export: ${archivePath} would contain the local path "${hit}". Make the reference project-relative and try again.`
			);
		}
	}
}

function buildReadme(manifest: Omit<CueBundleManifest, 'files'>): string {
	const kindLabel = manifest.kind === 'maestro-pipeline' ? 'Cue pipeline' : 'Maestro agent';
	const lines: string[] = [
		`# ${manifest.name}`,
		'',
		`A ${kindLabel} bundle exported from Maestro ${manifest.producer.version}. It needs Cue engine ${manifest.minEngineVersion} or newer.`,
		'',
		'## Agents',
		'',
		...manifest.agents.map((a) => `- **${a.name}** (${a.toolType}), workspace \`${a.workspace}\``),
		'',
		'## Workspaces',
		'',
		...manifest.workspaces.map((w) => {
			const remote = w.source?.gitRemote ? ` - clone from ${w.source.gitRemote}` : '';
			return `- \`${w.key}\` (${w.name})${remote}`;
		}),
		'',
		'## Requirements',
		'',
		`- Events: ${manifest.requirements.events.length ? manifest.requirements.events.map((e) => `\`${e}\``).join(', ') : 'none'}`,
		`- Tools: ${manifest.requirements.tools.length ? manifest.requirements.tools.map((t) => `\`${t}\``).join(', ') : 'none'}`,
		`- Secrets: ${manifest.requirements.secrets.length ? manifest.requirements.secrets.map((s) => `\`${s}\``).join(', ') : 'none'}`,
		'',
	];
	if (manifest.local) {
		lines.push(
			'## Exact copy',
			'',
			`This bundle also holds \`${manifest.local}\`: secret values, binary paths and the folders the agents lived in on the machine that exported it. It is a backup for that machine. Do not share it.`,
			''
		);
	} else if (manifest.requirements.secrets.length > 0) {
		lines.push(
			'Secret values are never included. Set each secret above as an environment variable on the machine that imports this bundle.',
			''
		);
	}
	if (manifest.warnings?.length) {
		lines.push('## Warnings', '', ...manifest.warnings.map((w) => `- ${w}`), '');
	}
	return lines.join('\n');
}

/**
 * Refuse a bundle whose cue.yaml `bundle validate` would reject
 * ({@link CUE_BUNDLE_CONFIG_ISSUE_CODES}), checked with the validator itself on
 * exactly the files about to be written. It sees only the generated cue.yaml,
 * so a broken subscription of some other pipeline in the same source file
 * never blocks this export.
 */
function assertBundleValid(
	builder: BundleBuilder,
	configs: ReadonlyMap<string, { key: string; subNames: unknown[] }>
): void {
	// Checked against the engine version the manifest itself requires, so the
	// answer does not depend on which program is exporting.
	const errors = validateCueBundleArchive(
		{ entries: builder.files, unsafeNames: [] },
		{ runningVersion: CUE_BUNDLE_MIN_ENGINE_VERSION }
	).errors.filter((issue) => CUE_BUNDLE_CONFIG_ISSUE_CODES.has(issue.code));
	if (errors.length === 0) return;
	// The config validator names a subscription by its index in the generated
	// file, which the user never sees; name it as the user wrote it instead.
	const lines: string[] = [];
	const issues = errors.map((issue) => {
		const config = issue.file ? configs.get(issue.file) : undefined;
		const message = issue.message.replace(/^subscriptions\[(\d+)\]/, (whole, index: string) => {
			const name = config?.subNames[Number(index)];
			return typeof name === 'string' && name ? `Subscription "${name}"` : whole;
		});
		const where = config ? `workspace "${config.key}"` : (issue.file ?? 'bundle');
		lines.push(`  [${issue.code}] ${where}: ${message}`);
		return { ...issue, message };
	});
	throw new CueBundleExportInvalidError(
		`Refusing to export: the Cue config would fail bundle validation with ${issues.length} error${issues.length === 1 ? '' : 's'}. Fix it and export again.\n${lines.join('\n')}`,
		{ errors: issues }
	);
}

async function writeZip(
	outputPath: string,
	files: Map<string, Buffer>,
	executables: ReadonlySet<string>
): Promise<void> {
	await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });
	const tmpPath = `${outputPath}.${process.pid}.tmp`;
	try {
		await new Promise<void>((resolve, reject) => {
			const output = fs.createWriteStream(tmpPath);
			const archiverMod = require('archiver') as typeof ArchiverModule & {
				default?: typeof ArchiverModule;
			};
			const archiver = archiverMod.default ?? archiverMod;
			const archive = archiver('zip', { zlib: { level: 9 } });
			output.on('close', () => resolve());
			output.on('error', reject);
			archive.on('error', reject);
			archive.on('warning', reject);
			archive.pipe(output);
			for (const name of [...files.keys()].sort()) {
				archive.append(files.get(name)!, {
					name,
					date: CUE_BUNDLE_FIXED_MTIME,
					mode: executables.has(name) ? 0o755 : 0o644,
				});
			}
			void archive.finalize();
		});
		await fs.promises.rename(tmpPath, outputPath);
	} catch (error) {
		await fs.promises.rm(tmpPath, { force: true });
		throw error;
	}
}

/**
 * Export a pipeline or an agent to a bundle zip. Throws with a user-facing
 * message on any refusal (ambiguous options, unknown pipeline, inline secret,
 * escaping prompt file, path leak), and with {@link CueBundleExportInvalidError}
 * when a generated cue.yaml would fail `bundle validate`. Nothing is written on a refusal.
 */
export async function exportCueBundle(
	options: CueBundleExportOptions
): Promise<CueBundleExportResult> {
	if (!!options.pipeline === !!options.agentId) {
		throw new Error('Pass exactly one of --pipeline or --agent');
	}
	if (!options.outputPath) throw new Error('An output path is required');
	const dataDir = path.resolve(options.dataDir);
	// Stored order is Cue's ownership order.
	const sessions = options.sessions ?? readSessionsStoreFile(dataDir).sessions;
	const agentConfigsDir = options.agentConfigsDir ? path.resolve(options.agentConfigsDir) : dataDir;
	const claudeSelection = resolveClaudeAssetSelection(options.claudeAssets);
	const claudeConfigDir =
		options.claudeConfigDir ?? resolveConfigDirKeyFromEnv(options.env ?? process.env);
	const sessionById = new Map(sessions.map((s) => [s.id, s]));
	const builder = new BundleBuilder();
	const createdAt = resolveCreatedAt(options);
	const includeCue = options.includeCue !== false;
	const exact = options.includeLocal === true;
	if (options.pipeline && !includeCue) {
		throw new Error('A pipeline export always carries its Cue subscriptions');
	}

	let kind: CueBundleKind;
	let bundleName: string;
	let pipeline: CuePipeline | undefined;
	const agentIds = new Set<string>();
	/** Kept subscriptions + settings, keyed by project root. */
	const configByRoot = new Map<
		string,
		{ subs: RawSubscription[]; settings?: Record<string, unknown> }
	>();
	const distinctRoots = sortedUnique(sessions.map(agentRoot));

	if (options.pipeline) {
		kind = 'maestro-pipeline';
		pipeline = findPipeline(dataDir, options.pipeline);
		bundleName = pipeline?.name ?? options.pipeline;
		for (const root of distinctRoots) {
			const doc = readCueDocument(root);
			const subs = rawSubscriptions(doc).filter((s) => s.pipeline_name === bundleName);
			if (subs.length === 0) continue;
			configByRoot.set(root, { subs, settings: doc?.settings });
			const unownedTarget = resolveUnownedTarget(doc, root, sessions, subs, builder);
			if (unownedTarget) agentIds.add(unownedTarget);
			for (const id of referencedAgentIds(subs, sessions, unownedTarget)) agentIds.add(id);
		}
		if (!pipeline && configByRoot.size === 0) {
			throw new Error(`Pipeline not found: ${options.pipeline}`);
		}
		if (configByRoot.size === 0) {
			builder.warnings.add(`Pipeline "${bundleName}" has no subscriptions in any cue.yaml.`);
		}
		if (!pipeline) {
			builder.warnings.add(
				`Pipeline "${bundleName}" has no saved layout; the editor will lay it out on import.`
			);
		}
	} else {
		kind = 'maestro-agent';
		const agent = sessionById.get(options.agentId!);
		if (!agent) throw new Error(`Agent not found: ${options.agentId}`);
		if (isStationPointer(agent.liftedTo)) {
			throw new Error(`"${agent.name}" belongs to a linked station. Export it from its host.`);
		}
		bundleName = agent.name;
		agentIds.add(agent.id);
		const root = agentRoot(agent);
		const doc = includeCue ? readCueDocument(root) : undefined;
		if (doc) {
			const unownedTarget = resolveUnownedTarget(
				doc,
				root,
				sessions,
				rawSubscriptions(doc),
				builder
			);
			const subs = rawSubscriptions(doc).filter((s) =>
				typeof s.agent_id === 'string' && s.agent_id
					? s.agent_id === agent.id
					: unownedTarget === agent.id
			);
			configByRoot.set(root, { subs, settings: doc.settings });
			const foreign = sortedUnique(referencedAgentIds(subs, sessions, unownedTarget)).filter(
				(id) => id !== agent.id
			);
			if (foreign.length > 0) {
				builder.warnings.add(
					`Subscriptions reference other agents that are not in this bundle: ${foreign.map((id) => sessionById.get(id)?.name ?? id).join(', ')}.`
				);
			}
		}
	}

	// Inline webhook secrets are refused before anything else is read.
	for (const { subs } of configByRoot.values()) {
		for (const sub of subs) {
			const webhook = sub.webhook as Record<string, unknown> | undefined;
			if (typeof webhook?.secret === 'string' && webhook.secret) {
				const name = typeof sub.name === 'string' ? sub.name : '(unnamed)';
				if (!options.allowInlineSecrets) {
					throw new Error(
						`Subscription "${name}" has a literal webhook.secret. Move it to webhook.secret_env, or pass --allow-inline-secrets to export it anyway.`
					);
				}
				builder.warnings.add(`Subscription "${name}" carries a literal webhook secret.`);
			}
		}
	}

	const includedAgents: SessionInfo[] = [];
	for (const id of [...agentIds].sort()) {
		const session = sessionById.get(id);
		if (session && isStationPointer(session.liftedTo)) {
			throw new Error(`"${session.name}" belongs to a linked station. Export it from its host.`);
		}
		if (session) includedAgents.push(session);
		else builder.warnings.add(`Subscriptions reference an agent that no longer exists: ${id}.`);
	}

	const workspaceRoots = sortedUnique([...configByRoot.keys(), ...includedAgents.map(agentRoot)]);
	const keyByRoot = assignWorkspaceKeys(workspaceRoots);
	const workspaces = new Map<string, WorkspaceBuild>();
	for (const root of workspaceRoots) {
		const config = configByRoot.get(root);
		workspaces.set(root, {
			root,
			key: keyByRoot.get(root)!,
			subscriptions: config?.subs ?? [],
			settings: config?.settings,
			contributedConfig: !!config,
		});
	}

	const generated = new Set<string>();
	const addGenerated = (archivePath: string, content: string) => {
		builder.add(archivePath, content);
		generated.add(archivePath);
	};

	// Workspace cue.yaml + prompt files.
	const manifestWorkspaces: CueBundleWorkspace[] = [];
	/** Generated cue.yaml path -> workspace key and its subscriptions' names, by index. */
	const generatedConfigs = new Map<string, { key: string; subNames: unknown[] }>();
	const events = new Set<string>();
	const secrets = new Set<string>();
	/** Workspace key -> secrets its exported `.mcp.json` references. */
	const mcpSecretsByKey = new Map<string, string[]>();
	/** Workspace key -> secrets its Grok MCP servers read; its Grok agents declare them. */
	const grokMcpSecretsByKey = new Map<string, string[]>();
	// Ordered by key, the bundle's only name for a project root. Ordering by the
	// root's absolute path would make the manifest depend on where the projects
	// happen to be checked out, so a bundle re-exported after an import into
	// other folders would not be the same bytes.
	const byKey = [...workspaces.values()].sort((a, b) =>
		a.key < b.key ? -1 : a.key > b.key ? 1 : 0
	);
	for (const ws of byKey) {
		const entry: CueBundleWorkspace = { key: ws.key, name: path.basename(ws.root) };
		if (ws.contributedConfig) {
			const subs = ws.subscriptions.map((sub) =>
				collectPromptFiles(sub, ws.root, (rel) => {
					builder.add(`workspaces/${ws.key}/${rel}`, fs.readFileSync(path.join(ws.root, rel)));
				})
			);
			for (const sub of subs) {
				if (typeof sub.event === 'string') events.add(sub.event);
				const secretEnv = (sub.webhook as Record<string, unknown> | undefined)?.secret_env;
				if (typeof secretEnv === 'string' && secretEnv) secrets.add(secretEnv);
			}
			const doc: Record<string, unknown> = {};
			if (ws.settings && typeof ws.settings === 'object') {
				const settings = settingsForBundle(ws.settings, subs, includedAgents);
				// Left empty only by the dropped owner: write no block at all.
				if (settings === ws.settings || Object.keys(settings).length > 0) doc.settings = settings;
			}
			doc.subscriptions = subs;
			const cuePath = `workspaces/${ws.key}/${CUE_CONFIG_PATH}`;
			addGenerated(cuePath, yaml.dump(doc, { lineWidth: -1, noRefs: true }));
			generatedConfigs.set(cuePath, { key: ws.key, subNames: subs.map((sub) => sub.name) });
			entry.cueConfig = cuePath;
		}
		const source = readGitSource(ws.root);
		if (source) entry.source = source;
		const claudeAgents = includedAgents.filter(
			(a) => a.toolType === 'claude-code' && agentRoot(a) === ws.root
		);
		if (claudeAgents.length > 0) {
			// Auto memory lives under the account the agent runs as, which its
			// own CLAUDE_CONFIG_DIR picks, not necessarily Maestro's default.
			const accounts = claudeAgents.map((a) => ({
				agent: a,
				dir:
					resolveAgentAccountKey(
						'claude-code',
						effectiveAgentCustomEnvVars(
							a.customEnvVars,
							readProviderEnv(agentConfigsDir, a.toolType)
						),
						undefined
					) ?? claudeConfigDir,
			}));
			if (new Set(accounts.map((a) => path.resolve(a.dir))).size > 1) {
				builder.warnings.add(
					`Workspace "${ws.key}": its Claude agents use different Claude accounts; memory was exported from ${accounts[0].agent.name}'s.`
				);
			}
			const claude = collectClaudeAssets({
				root: ws.root,
				key: ws.key,
				selection: claudeSelection,
				claudeConfigDir: path.resolve(accounts[0].dir),
			});
			for (const file of claude.files) {
				builder.add(file.archivePath, file.content);
				if (file.executable) builder.executables.add(file.archivePath);
			}
			for (const name of claude.secrets) secrets.add(name);
			mcpSecretsByKey.set(ws.key, claude.secrets);
			for (const warning of claude.warnings) builder.warnings.add(warning);
			if (claude.assets) entry.claude = claude.assets;
		}
		const grokAgents = includedAgents.filter(
			(a) => a.toolType === 'grok' && agentRoot(a) === ws.root
		);
		if (grokAgents.length > 0) {
			const grok = collectGrokResources(
				ws.root,
				ws.key,
				grokAgents.map((a) =>
					effectiveAgentCustomEnvVars(a.customEnvVars, readProviderEnv(agentConfigsDir, a.toolType))
				),
				claudeSelection.mcp
			);
			for (const file of grok.files) {
				builder.add(file.archivePath, file.content);
				if (file.executable) builder.executables.add(file.archivePath);
			}
			for (const name of grok.secrets) secrets.add(name);
			grokMcpSecretsByKey.set(ws.key, grok.secrets);
			for (const warning of grok.warnings) builder.warnings.add(warning);
			if (grok.resources) entry.grok = grok.resources;
		}
		manifestWorkspaces.push(entry);
	}

	// Agents: settings, playbooks, Auto Run documents.
	const manifestAgents: CueBundleAgent[] = [];
	for (const session of includedAgents) {
		const root = agentRoot(session);
		const wsKey = keyByRoot.get(root)!;
		if (session.sessionSshRemoteConfig?.enabled && !exact) {
			builder.warnings.add(
				`Agent "${session.name}" runs over SSH on the exporting machine; its remote configuration was not exported.`
			);
		}

		const folder = session.autoRunFolderPath ? path.resolve(session.autoRunFolderPath) : undefined;
		const folderInWorkspace = folder ? isWithin(root, folder) : false;
		let autoRun: CueBundleAgentSettings['autoRun'];
		if (folder) {
			autoRun = folderInWorkspace
				? { workspace: wsKey, path: toPosix(path.relative(root, folder)) }
				: { bundlePath: `autorun/${session.id}` };
		}
		const addDocument = (relToFolder: string) => {
			if (!folder) return;
			const abs = path.resolve(folder, relToFolder);
			if (!isWithin(folder, abs)) {
				throw new Error(
					`Agent "${session.name}" references a playbook document outside its Auto Run folder: ${relToFolder}`
				);
			}
			if (!fs.existsSync(abs)) {
				builder.warnings.add(
					`Agent "${session.name}" references a missing playbook document: ${relToFolder}.`
				);
				return;
			}
			const archivePath = folderInWorkspace
				? `workspaces/${wsKey}/${toPosix(path.relative(root, abs))}`
				: `autorun/${session.id}/${toPosix(relToFolder)}`;
			builder.add(archivePath, fs.readFileSync(abs));
		};

		const playbooks = readPlaybooks(dataDir, session.id);
		for (const playbook of playbooks) {
			for (const doc of playbook.documents ?? []) {
				if (typeof doc?.filename === 'string' && doc.filename) addDocument(`${doc.filename}.md`);
			}
		}
		if (kind === 'maestro-agent' && folder) {
			for (const rel of listMarkdownFiles(folder)) addDocument(rel);
		} else if (playbooks.length > 0 && !folder) {
			builder.warnings.add(
				`Agent "${session.name}" has playbooks but no Auto Run folder; its documents were not exported.`
			);
		}

		const settings = buildAgentSettings(
			session,
			agentConfigsDir,
			wsKey,
			root,
			autoRun,
			builder,
			session.toolType === 'claude-code'
				? (mcpSecretsByKey.get(wsKey) ?? [])
				: session.toolType === 'grok'
					? (grokMcpSecretsByKey.get(wsKey) ?? [])
					: [],
			exact
		);
		for (const key of settings.env?.required ?? []) secrets.add(key);
		const settingsPath = `agents/${session.id}.json`;
		addGenerated(settingsPath, JSON.stringify(settings, null, '\t') + '\n');
		const agentEntry: CueBundleAgent = {
			id: session.id,
			name: session.name,
			toolType: session.toolType,
			workspace: wsKey,
			settings: settingsPath,
		};
		if (playbooks.length > 0) {
			const playbooksPath = `agents/${session.id}/playbooks.json`;
			addGenerated(playbooksPath, JSON.stringify({ playbooks }, null, '\t') + '\n');
			agentEntry.playbooks = playbooksPath;
		}
		manifestAgents.push(agentEntry);
	}

	if (pipeline) {
		addGenerated(CUE_BUNDLE_LAYOUT_PATH, JSON.stringify(pipeline, null, '\t') + '\n');
	}

	// The one file allowed to name local paths, so it is added outside
	// `generated` and the path guard below never scans it.
	if (exact) {
		const local: CueBundleLocalData = { workspaces: {}, agents: {} };
		for (const ws of byKey) local.workspaces[ws.key] = ws.root;
		for (const session of includedAgents) {
			local.agents[session.id] = buildLocalAgent(session, agentRoot(session));
		}
		builder.addJson(CUE_BUNDLE_LOCAL_PATH, local);
	}

	const tools = new Set<string>();
	if ([...events].some((e) => e.startsWith('github.'))) tools.add('gh');
	if (manifestWorkspaces.some((w) => w.source?.gitRemote)) tools.add('git');
	const requirements: CueBundleRequirements = {
		events: sortedUnique(events),
		tools: sortedUnique(tools),
		secrets: sortedUnique(secrets),
	};

	const warnings = sortedUnique(builder.warnings);
	const head: Omit<CueBundleManifest, 'files'> = {
		bundleVersion: CUE_BUNDLE_VERSION,
		kind,
		producer: { app: 'maestro', version: options.producerVersion ?? '0.0.0-dev' },
		minEngineVersion: CUE_BUNDLE_MIN_ENGINE_VERSION,
		name: bundleName,
		workspaces: manifestWorkspaces,
		agents: manifestAgents,
		requirements,
		...(warnings.length ? { warnings } : {}),
		...(exact ? { local: CUE_BUNDLE_LOCAL_PATH } : {}),
		...(createdAt ? { createdAt } : {}),
	};
	addGenerated(CUE_BUNDLE_README_PATH, buildReadme(head));

	const files: CueBundleFileEntry[] = [...builder.files.keys()].sort().map((p) => {
		const buf = builder.files.get(p)!;
		return {
			path: p,
			sha256: sha256(buf),
			size: buf.length,
			...(builder.executables.has(p) ? { executable: true } : {}),
		};
	});
	const manifest: CueBundleManifest = { ...head, files };
	addGenerated(CUE_BUNDLE_MANIFEST_PATH, JSON.stringify(manifest, null, '\t') + '\n');

	// Last line of defense: no generated file may name a local root.
	const localRoots = [dataDir, os.homedir(), ...workspaceRoots];
	for (const s of includedAgents) {
		for (const p of [
			s.cwd,
			s.projectRoot,
			s.fullPath,
			s.customPath,
			s.maestroPPath,
			s.autoRunFolderPath,
		]) {
			if (p) localRoots.push(p);
		}
	}
	assertNoLocalPaths(builder, generated, forbiddenNeedles(localRoots));
	assertBundleValid(builder, generatedConfigs);

	const outputPath = path.resolve(options.outputPath);
	await writeZip(outputPath, builder.files, builder.executables);
	const zipBytes = await fs.promises.readFile(outputPath);
	return { outputPath, manifest, size: zipBytes.length, sha256: sha256(zipBytes) };
}
