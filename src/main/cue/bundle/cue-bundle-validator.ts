/**
 * Cue bundle validator - proves a bundle zip is intact, complete, and runnable
 * by this engine before anything is imported from it.
 *
 * Every check reports a structured issue (`code`, `message`, optional archive
 * `file`) rather than throwing, so a caller sees ALL the problems in one pass.
 * Only an archive that cannot be read at all throws.
 *
 * Like the exporter, this never imports Electron: the CLI loads it through a
 * dynamic `import()` and the engine-coupling ratchet covers this folder. The
 * running version is passed in by the caller rather than read from
 * `package.json`, so the check describes whichever program is actually asking.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as yaml from 'js-yaml';
import { compareVersions } from '../../../shared/pathUtils';
import {
	CUE_PROMPTS_DIR,
	LEGACY_CUE_CONFIG_PATH,
	MAESTRO_DIR,
	PLAYBOOKS_DIR,
} from '../../../shared/maestro-paths';
import { foldPathSegment } from '../../../shared/pathContainment';
import {
	CUE_BUNDLE_LOCAL_PATH,
	CUE_BUNDLE_GROK_RESOURCE_ROOTS,
	CUE_BUNDLE_GROK_RESOURCES_FORMAT,
	CUE_BUNDLE_GROK_RESOURCES_VERSION,
	CUE_BUNDLE_MANIFEST_PATH,
	CUE_BUNDLE_VERSION,
	classifyForbiddenBundleEntry,
	isAllowedWorkspaceWritePath,
	type CueBundleLocalData,
	type CueBundleManifest,
} from '../../../shared/cue-bundle-types';
import { isUnsafeZipEntryName, readZipArchiveBuffer } from '../../utils/zip-archive';
import { validateCueConfigDocument } from '../config/cue-config-validator';
import {
	describeSecretProblem,
	isValidSecretName,
	resolveSecrets,
	type SecretProblem,
	type SecretSource,
} from '../../../shared/serverSecrets';

export interface CueBundleValidationIssue {
	/** Stable kebab-case identifier, for scripts. */
	code: string;
	message: string;
	/** Archive path the issue is about, when there is one. */
	file?: string;
}

/**
 * Whether the machine running the validation supplies one required secret,
 * looked up exactly as a launch looks it up (`lookupSecret`). Names, sources
 * and paths only: the value is never part of it.
 */
export interface CueBundleSecretCheck {
	name: string;
	status: 'found' | 'missing' | 'unusable';
	/** Where the value was found. */
	source?: SecretSource;
	/** Why a secret file that exists cannot be used. */
	problem?: SecretProblem;
	/** The unusable file. */
	path?: string;
}

export interface CueBundleValidationResult {
	/** True when there are no errors. Warnings never invalidate a bundle. */
	valid: boolean;
	errors: CueBundleValidationIssue[];
	warnings: CueBundleValidationIssue[];
	/** The parsed manifest, when one could be read. */
	manifest?: CueBundleManifest;
	/** Each of `requirements.secrets` on this machine, sorted by name. Only with `checkEnv`. */
	secrets?: CueBundleSecretCheck[];
}

export interface CueBundleValidateOptions {
	/** Version of the program asking (the CLI passes its own). */
	runningVersion: string;
	/**
	 * Also check that THIS machine supplies each of `requirements.secrets`: a
	 * systemd credential, a `/run/secrets` file or an environment variable.
	 * One that is missing or unusable is a warning, since the bundle itself is
	 * fine; it is opt-in because a bundle is often checked on a desktop while
	 * its secrets exist only on the server it is for.
	 */
	checkEnv?: boolean;
	/** Environment consulted by `checkEnv` (and for `CREDENTIALS_DIRECTORY`). Defaults to `process.env`. */
	env?: NodeJS.ProcessEnv;
	/** Override the `/run/secrets` directory for `checkEnv`; `null` disables it. Tests use this. */
	runSecretsDir?: string | null;
}

/**
 * Codes of the issues about how a cue.yaml is written, independent of which
 * agents and files the bundle carries alongside it. The exporter refuses a
 * bundle with any of these, so a config that validates here is one that
 * exported.
 */
export const CUE_BUNDLE_CONFIG_ISSUE_CODES: ReadonlySet<string> = new Set([
	'cue-config-invalid',
	'name-has-colon',
	'sub-minute-heartbeat',
	'desktop-only-command',
]);

/**
 * The folders of a project's `.maestro` that a bundle may carry files in: Cue prompt files and Auto Run
 * documents. The third thing it owns there, the workspace's cue.yaml, is the one file the manifest declares.
 */
const MAESTRO_BUNDLE_FOLDERS: ReadonlySet<string> = new Set(
	[CUE_PROMPTS_DIR, PLAYBOOKS_DIR].map((dir) => dir.slice(MAESTRO_DIR.length + 1))
);

type RawSubscription = Record<string, unknown>;

function asStringList(value: unknown): string[] {
	if (typeof value === 'string') return value ? [value] : [];
	if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string' && !!v);
	return [];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parse an exact copy's `local.json`, or undefined when it is not the shape
 * {@link CueBundleLocalData} describes. Only the containers are checked here;
 * the importer checks each field it applies.
 */
export function parseCueBundleLocalData(bytes: Buffer): CueBundleLocalData | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes.toString('utf-8'));
	} catch {
		return undefined;
	}
	if (!isRecord(parsed) || !isRecord(parsed.workspaces) || !isRecord(parsed.agents)) {
		return undefined;
	}
	if (!Object.values(parsed.workspaces).every((v) => typeof v === 'string')) return undefined;
	if (!Object.values(parsed.agents).every(isRecord)) return undefined;
	return parsed as unknown as CueBundleLocalData;
}

/** A bundle zip's entries, read once and shared by the validator and the importer. */
export interface CueBundleArchive {
	/** File entries by normalized archive path. Unsafe names are left out. */
	entries: Map<string, Buffer>;
	/** Entry names that were absolute or parent-relative, in archive order. */
	unsafeNames: string[];
	/** Lowercase hex SHA-256 of the raw bundle archive bytes when read from disk. */
	sha256?: string;
}

/**
 * Read every file entry of the bundle at `bundlePath`. Throws only when the
 * file is missing, is not a readable zip, or trips the zip reader's caps.
 */
export function readCueBundleArchive(bundlePath: string): CueBundleArchive {
	const raw = fs.readFileSync(bundlePath);
	const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
	const zip = readZipArchiveBuffer(raw);
	const entries = new Map<string, Buffer>();
	const unsafeNames: string[] = [];
	for (const entry of zip.getEntries()) {
		if (entry.isDirectory) continue;
		if (isUnsafeZipEntryName(entry.entryName)) {
			unsafeNames.push(entry.entryName);
			continue;
		}
		entries.set(entry.entryName, entry.getData());
	}
	return { entries, unsafeNames, sha256 };
}

/**
 * Validate the bundle at `bundlePath`. Throws only when the file is missing or
 * is not a readable zip; every other problem is returned as an issue.
 */
export async function validateCueBundle(
	bundlePath: string,
	options: CueBundleValidateOptions
): Promise<CueBundleValidationResult> {
	return validateCueBundleArchive(readCueBundleArchive(bundlePath), options);
}

/** Validate a bundle already read with {@link readCueBundleArchive}. Never throws. */
export function validateCueBundleArchive(
	archive: CueBundleArchive,
	options: CueBundleValidateOptions
): CueBundleValidationResult {
	const { entries } = archive;
	const errors: CueBundleValidationIssue[] = [];
	const warnings: CueBundleValidationIssue[] = [];
	const error = (code: string, message: string, file?: string) =>
		errors.push(file ? { code, message, file } : { code, message });
	const warn = (code: string, message: string, file?: string) =>
		warnings.push(file ? { code, message, file } : { code, message });
	let secretChecks: CueBundleSecretCheck[] | undefined;
	const done = (manifest?: CueBundleManifest): CueBundleValidationResult => ({
		valid: errors.length === 0,
		errors,
		warnings,
		...(manifest ? { manifest } : {}),
		...(secretChecks ? { secrets: secretChecks } : {}),
	});

	for (const name of archive.unsafeNames) {
		error('unsafe-path', 'Archive entry has an absolute or parent-relative path', name);
	}

	// ─── Manifest ────────────────────────────────────────────────────────────
	const manifestBytes = entries.get(CUE_BUNDLE_MANIFEST_PATH);
	if (!manifestBytes) {
		error('manifest-missing', 'The archive has no manifest.json', CUE_BUNDLE_MANIFEST_PATH);
		return done();
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(manifestBytes.toString('utf-8'));
	} catch (e) {
		error(
			'manifest-invalid',
			`manifest.json is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
			CUE_BUNDLE_MANIFEST_PATH
		);
		return done();
	}
	if (
		!isRecord(parsed) ||
		!Array.isArray(parsed.files) ||
		!Array.isArray(parsed.agents) ||
		!Array.isArray(parsed.workspaces) ||
		!isRecord(parsed.requirements)
	) {
		error(
			'manifest-invalid',
			'manifest.json is missing one of files, agents, workspaces, or requirements',
			CUE_BUNDLE_MANIFEST_PATH
		);
		return done();
	}
	const manifest = parsed as unknown as CueBundleManifest;

	if (manifest.bundleVersion !== CUE_BUNDLE_VERSION) {
		error(
			'unsupported-bundle-version',
			`Bundle format version ${String(manifest.bundleVersion)} is not supported (expected ${CUE_BUNDLE_VERSION})`,
			CUE_BUNDLE_MANIFEST_PATH
		);
	}
	if (typeof manifest.minEngineVersion !== 'string' || !manifest.minEngineVersion) {
		error('manifest-invalid', 'manifest.json has no minEngineVersion', CUE_BUNDLE_MANIFEST_PATH);
	} else if (compareVersions(manifest.minEngineVersion, options.runningVersion) > 0) {
		error(
			'engine-too-old',
			`This bundle requires Cue engine ${manifest.minEngineVersion} or newer; this is ${options.runningVersion}`,
			CUE_BUNDLE_MANIFEST_PATH
		);
	}

	// ─── Integrity, both directions ──────────────────────────────────────────
	const listed = new Set<string>();
	for (const file of manifest.files) {
		if (!isRecord(file) || typeof file.path !== 'string') {
			error(
				'manifest-invalid',
				'manifest.files has an entry without a path',
				CUE_BUNDLE_MANIFEST_PATH
			);
			continue;
		}
		if (listed.has(file.path)) {
			error('duplicate-file', 'Listed more than once in manifest.files', file.path);
			continue;
		}
		listed.add(file.path);
		const bytes = entries.get(file.path);
		if (!bytes) {
			error('file-missing', 'Listed in manifest.files but absent from the archive', file.path);
			continue;
		}
		if (bytes.length !== file.size) {
			error(
				'size-mismatch',
				`Size is ${bytes.length} bytes; the manifest records ${String(file.size)}`,
				file.path
			);
		}
		const actual = crypto.createHash('sha256').update(bytes).digest('hex');
		if (actual !== file.sha256) {
			error('hash-mismatch', 'SHA-256 does not match the manifest', file.path);
		}
	}
	for (const name of [...entries.keys()].sort()) {
		if (name !== CUE_BUNDLE_MANIFEST_PATH && !listed.has(name)) {
			error('unlisted-file', 'Present in the archive but not listed in manifest.files', name);
		}
	}

	/** A path the manifest or a config points at must be a real archive entry. */
	const requireEntry = (archivePath: string, code: string, message: string, from?: string) => {
		if (isUnsafeZipEntryName(archivePath)) {
			error(
				'unsafe-path',
				`${message} has an absolute or parent-relative path: ${archivePath}`,
				from
			);
			return false;
		}
		if (!entries.has(archivePath)) {
			error(code, `${message} is missing from the archive: ${archivePath}`, from);
			return false;
		}
		return true;
	};

	// ─── Agents ──────────────────────────────────────────────────────────────
	const secrets = new Set(asStringList(manifest.requirements.secrets));
	const workspaceKeys = new Set(manifest.workspaces.filter(isRecord).map((w) => String(w.key)));
	const agentIds = new Set<string>();
	const agentNames = new Set<string>();
	for (const agent of manifest.agents) {
		if (!isRecord(agent) || typeof agent.id !== 'string') {
			error(
				'manifest-invalid',
				'manifest.agents has an entry without an id',
				CUE_BUNDLE_MANIFEST_PATH
			);
			continue;
		}
		agentIds.add(agent.id);
		if (typeof agent.name === 'string') agentNames.add(agent.name);
	}
	/** Resolve a reference that may hold an agent id or a display name. */
	const knowsAgent = (ref: string) => agentIds.has(ref) || agentNames.has(ref);

	const declaredAutoRunFoldersByWorkspace = new Map<string, string[]>();
	for (const agent of manifest.agents) {
		if (!isRecord(agent) || typeof agent.id !== 'string') continue;
		if (!workspaceKeys.has(String(agent.workspace))) {
			error(
				'unknown-workspace',
				`Agent "${String(agent.name)}" names workspace "${String(agent.workspace)}", which the bundle does not define`,
				CUE_BUNDLE_MANIFEST_PATH
			);
		}
		if (typeof agent.playbooks === 'string') {
			requireEntry(agent.playbooks, 'file-missing', `Playbooks for agent "${String(agent.name)}"`);
		}
		if (
			typeof agent.settings !== 'string' ||
			!requireEntry(agent.settings, 'file-missing', `Settings for agent "${String(agent.name)}"`)
		) {
			continue;
		}
		let parsedSettings: unknown;
		try {
			parsedSettings = JSON.parse(entries.get(agent.settings)!.toString('utf-8'));
		} catch {
			error('settings-invalid', 'Agent settings are not valid JSON', agent.settings);
			continue;
		}
		if (!isRecord(parsedSettings)) {
			error('settings-invalid', 'Agent settings must be a JSON object', agent.settings);
			continue;
		}
		if (parsedSettings.autoRun !== undefined) {
			if (!isRecord(parsedSettings.autoRun)) {
				error('settings-invalid', 'Agent settings autoRun must be an object', agent.settings);
			} else if (
				'workspace' in parsedSettings.autoRun &&
				typeof parsedSettings.autoRun.workspace === 'string' &&
				typeof parsedSettings.autoRun.path === 'string'
			) {
				const wsFolders =
					declaredAutoRunFoldersByWorkspace.get(parsedSettings.autoRun.workspace) ?? [];
				wsFolders.push(parsedSettings.autoRun.path);
				declaredAutoRunFoldersByWorkspace.set(parsedSettings.autoRun.workspace, wsFolders);
			} else if (
				!(
					'bundlePath' in parsedSettings.autoRun &&
					typeof parsedSettings.autoRun.bundlePath === 'string'
				)
			) {
				error(
					'settings-invalid',
					'Agent settings autoRun must specify { workspace, path } or { bundlePath }',
					agent.settings
				);
			}
		}
		const settingsEnv = isRecord(parsedSettings.env) ? parsedSettings.env : undefined;
		for (const key of asStringList(settingsEnv?.required)) {
			if (!secrets.has(key)) {
				error(
					'secret-not-declared',
					`Agent "${String(agent.name)}" requires ${key}, which is not in requirements.secrets`,
					agent.settings
				);
			}
		}
	}

	// ─── Exact copy ──────────────────────────────────────────────────────────
	if (manifest.local !== undefined) {
		if (manifest.local !== CUE_BUNDLE_LOCAL_PATH) {
			error(
				'manifest-invalid',
				`manifest.local must be "${CUE_BUNDLE_LOCAL_PATH}"`,
				CUE_BUNDLE_MANIFEST_PATH
			);
		} else if (requireEntry(manifest.local, 'file-missing', 'The exact copy data')) {
			const local = parseCueBundleLocalData(entries.get(manifest.local)!);
			if (!local) {
				error(
					'local-invalid',
					'local.json must hold a workspaces and an agents object',
					manifest.local
				);
			}
		}
	}

	// ─── Paths no bundle may write ───────────────────────────────────────────
	// Git metadata never travels: a hook or config under `.git` runs the next time git runs in the project.
	// A `.maestro` folder holds what Maestro acts on, so a bundle puts in it only what the format owns. The
	// cue.yaml is one of those, and it is merged with its shell commands shown first; the same file written
	// as a plain entry would skip that review. A name is read the way a file system may open it (any case,
	// either separator, no trailing dots), so a spelling cannot slip past.
	const declaredCueConfigs = new Set(
		manifest.workspaces
			.filter(isRecord)
			.flatMap((ws) => (typeof ws.cueConfig === 'string' ? [ws.cueConfig] : []))
	);
	const rejectedPathEntries = new Set<string>();
	// `maestr~1` is the NTFS 8.3 short name of `.maestro`; it opens the same folder on Windows.
	const MAESTRO_DIR_NAMES = new Set([MAESTRO_DIR, 'maestr~1']);
	for (const name of [...entries.keys()].sort()) {
		const forbidden = classifyForbiddenBundleEntry(name);
		if (forbidden) {
			error(forbidden.code, forbidden.reason, name);
			rejectedPathEntries.add(name);
		}
		if (declaredCueConfigs.has(name)) continue;
		const segments = name.split(/[/\\]/);
		// A root `maestro-cue.yaml` in a workspace is the legacy Cue config that the engine loads
		// when `.maestro/cue.yaml` is absent; written as an ordinary file it would bypass shell
		// command review and `--reject-shell-commands`.
		if (
			segments.length === 3 &&
			segments[0] === 'workspaces' &&
			foldPathSegment(segments[2]) === LEGACY_CUE_CONFIG_PATH
		) {
			error(
				'legacy-cue-config-path',
				`A bundle cannot carry an undeclared ${LEGACY_CUE_CONFIG_PATH} file; declare the workspace cue config in manifest.json instead`,
				name
			);
			rejectedPathEntries.add(name);
		}
		// Every `.maestro` in the path counts, so one nested inside an owned folder is held to the same rule.
		const unowned = segments.some(
			(segment, at) =>
				MAESTRO_DIR_NAMES.has(foldPathSegment(segment)) &&
				!(segments.length - at > 2 && MAESTRO_BUNDLE_FOLDERS.has(segments[at + 1]))
		);
		if (unowned) {
			error(
				'maestro-path-not-owned',
				`A .maestro folder in a bundle may hold only the cue.yaml the manifest declares and files under ${[...MAESTRO_BUNDLE_FOLDERS].map((folder) => `${folder}/`).join(' or ')}`,
				name
			);
			rejectedPathEntries.add(name);
		}
	}

	// ─── Workspaces' Grok resources ──────────────────────────────────────────
	const unknownGrokResourcePaths = new Set<string>();
	for (const ws of manifest.workspaces) {
		if (!isRecord(ws)) continue;
		const key = String(ws.key);
		const prefix = `workspaces/${key}/`;
		// Grok's account home never travels, whether or not the workspace declares
		// Grok resources: under `.grok/` only selected skill folders may appear.
		for (const name of entries.keys()) {
			if (!name.startsWith(`${prefix}.grok/`)) continue;
			if (name.startsWith(`${prefix}.grok/skills/`)) continue;
			error(
				'grok-account-file',
				'Grok account or unpinned project files (auth.json, config.toml, rules, agents) never travel in a bundle',
				name
			);
			rejectedPathEntries.add(name);
		}
		if (ws.grok !== undefined) validateGrokResources(ws.grok, key, prefix);
	}

	function validateGrokResources(grok: unknown, key: string, prefix: string): void {
		const label = `Workspace "${key}" Grok resources`;
		if (!isRecord(grok)) {
			error('grok-resources-invalid', `${label} are not an object`, CUE_BUNDLE_MANIFEST_PATH);
			return;
		}
		if (grok.format !== CUE_BUNDLE_GROK_RESOURCES_FORMAT) {
			error(
				'grok-resources-unknown-format',
				`${label} use format "${String(grok.format)}"; this engine reads only "${CUE_BUNDLE_GROK_RESOURCES_FORMAT}"`,
				CUE_BUNDLE_MANIFEST_PATH
			);
			return;
		}
		if (grok.version !== CUE_BUNDLE_GROK_RESOURCES_VERSION) {
			error(
				'grok-resources-unsupported-version',
				`${label} are version ${String(grok.version)}; this engine reads version ${CUE_BUNDLE_GROK_RESOURCES_VERSION}`,
				CUE_BUNDLE_MANIFEST_PATH
			);
			return;
		}
		if (typeof grok.schemaSource !== 'string' || !grok.schemaSource) {
			error('grok-resources-invalid', `${label} name no schemaSource`, CUE_BUNDLE_MANIFEST_PATH);
		}
		if (grok.verification !== 'unverified' && grok.verification !== 'verified') {
			error(
				'grok-resources-invalid',
				`${label} have verification "${String(grok.verification)}"; expected unverified or verified`,
				CUE_BUNDLE_MANIFEST_PATH
			);
		} else if (grok.verification === 'unverified') {
			warn(
				'grok-resources-unverified',
				`${label}: copying them does not prove Grok discovers them; native discovery is not qualified`,
				CUE_BUNDLE_MANIFEST_PATH
			);
		}

		if (!Array.isArray(grok.resources)) {
			error('grok-resources-invalid', `${label} have no resources list`, CUE_BUNDLE_MANIFEST_PATH);
		} else {
			for (const resource of grok.resources) validateGrokResource(resource, label, prefix);
		}

		if (grok.mcpServers !== undefined) {
			if (!Array.isArray(grok.mcpServers)) {
				error(
					'grok-resources-invalid',
					`${label}: mcpServers is not a list`,
					CUE_BUNDLE_MANIFEST_PATH
				);
			} else {
				for (const server of grok.mcpServers) validateGrokMcpServer(server, label);
			}
		}

		if (grok.unsupported !== undefined) {
			if (!Array.isArray(grok.unsupported)) {
				error(
					'grok-resources-invalid',
					`${label}: unsupported is not a list`,
					CUE_BUNDLE_MANIFEST_PATH
				);
				return;
			}
			for (const item of grok.unsupported) {
				if (
					!isRecord(item) ||
					typeof item.path !== 'string' ||
					typeof item.code !== 'string' ||
					typeof item.reason !== 'string' ||
					!item.reason
				) {
					error(
						'grok-resources-invalid',
						`${label}: an unsupported entry lacks a path, code or reason`,
						CUE_BUNDLE_MANIFEST_PATH
					);
					continue;
				}
				// Never silent: the user sees each resource that stayed behind.
				warn('grok-resource-unsupported', `${item.path}: ${item.reason}`, CUE_BUNDLE_MANIFEST_PATH);
			}
		}
	}

	function validateGrokResource(resource: unknown, label: string, prefix: string): void {
		if (
			!isRecord(resource) ||
			typeof resource.path !== 'string' ||
			typeof resource.root !== 'string'
		) {
			error(
				'grok-resources-invalid',
				`${label}: a resource lacks a root or path`,
				CUE_BUNDLE_MANIFEST_PATH
			);
			return;
		}
		const { path: resourcePath, root } = resource;
		const roots: readonly string[] | undefined = Object.prototype.hasOwnProperty.call(
			CUE_BUNDLE_GROK_RESOURCE_ROOTS,
			String(resource.kind)
		)
			? CUE_BUNDLE_GROK_RESOURCE_ROOTS[resource.kind as keyof typeof CUE_BUNDLE_GROK_RESOURCE_ROOTS]
			: undefined;
		if (!roots) {
			// A kind a newer exporter knows: shown, not imported.
			unknownGrokResourcePaths.add(`${prefix}${resourcePath}`);
			warn(
				'grok-resource-unsupported',
				`${resourcePath}: Grok resource kind "${String(resource.kind)}" is not supported by this engine and is not imported`,
				CUE_BUNDLE_MANIFEST_PATH
			);
			return;
		}
		if (resource.trust !== 'enabled' && resource.trust !== 'disabled') {
			error(
				'grok-resources-invalid',
				`${label}: ${resourcePath} has trust "${String(resource.trust)}"; expected enabled or disabled`,
				CUE_BUNDLE_MANIFEST_PATH
			);
		}
		if (isUnsafeZipEntryName(resourcePath) || resourcePath.includes('\\')) {
			error(
				'unsafe-path',
				`${label}: resource path is not workspace-relative: ${resourcePath}`,
				CUE_BUNDLE_MANIFEST_PATH
			);
			return;
		}
		const segments = resourcePath.split('/');
		const insideRoot =
			roots.includes(root) &&
			(resource.kind === 'instruction'
				? resourcePath === root
				: resourcePath.startsWith(`${root}/`) &&
					segments.length === root.split('/').length + 1 &&
					!segments.some((s) => s === '' || s === '.' || s === '..'));
		if (!insideRoot) {
			error(
				'grok-resource-outside-root',
				`${label}: ${resourcePath} is not a ${String(resource.kind)} under a selected Grok root (${roots.join(', ')})`,
				CUE_BUNDLE_MANIFEST_PATH
			);
			return;
		}
		const archivePath = `${prefix}${resourcePath}`;
		const present =
			resource.kind === 'instruction'
				? entries.has(archivePath)
				: [...entries.keys()].some((name) => name.startsWith(`${archivePath}/`));
		if (!present) {
			error('file-missing', `${label}: ${resourcePath} is missing from the archive`, archivePath);
		}
	}

	function validateGrokMcpServer(server: unknown, label: string): void {
		if (!isRecord(server) || typeof server.name !== 'string' || !server.name) {
			error(
				'grok-resources-invalid',
				`${label}: an MCP server has no name`,
				CUE_BUNDLE_MANIFEST_PATH
			);
			return;
		}
		const extra = Object.keys(server).filter((k) => !['name', 'enabled', 'secrets'].includes(k));
		if (extra.length > 0) {
			// Only names travel: a command, env, header or token field could hold a value.
			error(
				'grok-mcp-credential-field',
				`${label}: MCP server "${server.name}" carries ${extra.sort().join(', ')}; only name, enabled and secret names may travel`,
				CUE_BUNDLE_MANIFEST_PATH
			);
		}
		if (typeof server.enabled !== 'boolean') {
			error(
				'grok-resources-invalid',
				`${label}: MCP server "${server.name}" has no enabled state`,
				CUE_BUNDLE_MANIFEST_PATH
			);
		}
		if (!Array.isArray(server.secrets)) {
			error(
				'grok-resources-invalid',
				`${label}: MCP server "${server.name}" has no secrets list`,
				CUE_BUNDLE_MANIFEST_PATH
			);
			return;
		}
		for (const name of server.secrets) {
			if (typeof name !== 'string' || !isValidSecretName(name)) {
				error(
					'grok-mcp-secret-invalid',
					`${label}: MCP server "${server.name}" lists a secret that is not a valid secret name`,
					CUE_BUNDLE_MANIFEST_PATH
				);
			} else if (!secrets.has(name)) {
				error(
					'secret-not-declared',
					`${label}: MCP server "${server.name}" requires ${name}, which is not in requirements.secrets`,
					CUE_BUNDLE_MANIFEST_PATH
				);
			}
		}
	}

	// ─── Workspaces' cue.yaml ────────────────────────────────────────────────
	// Parse every config first: a `source_sub` may name a subscription declared
	// in another workspace, so the full set of names must exist before any
	// subscription is checked.
	const configs: Array<{ key: string; cuePath: string; doc: Record<string, unknown> }> = [];
	for (const ws of manifest.workspaces) {
		if (!isRecord(ws) || typeof ws.cueConfig !== 'string') continue;
		const cuePath = ws.cueConfig;
		if (!requireEntry(cuePath, 'file-missing', `cue.yaml for workspace "${String(ws.key)}"`)) {
			continue;
		}
		let doc: unknown;
		try {
			doc = yaml.load(entries.get(cuePath)!.toString('utf-8'));
		} catch (e) {
			error(
				'cue-config-invalid',
				`Not valid YAML: ${e instanceof Error ? e.message : String(e)}`,
				cuePath
			);
			continue;
		}
		const colonNameIndices = new Set<number>();
		const subMinuteHeartbeatIndices = new Set<number>();
		if (isRecord(doc) && Array.isArray(doc.subscriptions)) {
			for (let idx = 0; idx < doc.subscriptions.length; idx++) {
				const raw = doc.subscriptions[idx];
				if (!isRecord(raw)) continue;
				if (typeof raw.name === 'string' && raw.name.includes(':')) colonNameIndices.add(idx);
				if (typeof raw.interval_minutes === 'number' && raw.interval_minutes < 1) {
					subMinuteHeartbeatIndices.add(idx);
				}
			}
		}
		for (const message of validateCueConfigDocument(doc).errors) {
			const idxMatch = /^subscriptions\[(\d+)\]:/.exec(message);
			const subIdx = idxMatch ? Number(idxMatch[1]) : -1;
			// Dedicated bundle error codes (`name-has-colon`, `sub-minute-heartbeat`)
			// emit structured diagnostics for these two checks below; avoid reporting
			// the same issue twice under `cue-config-invalid`.
			if (
				subIdx >= 0 &&
				((colonNameIndices.has(subIdx) && message.includes('must not contain ":"')) ||
					(subMinuteHeartbeatIndices.has(subIdx) && message.includes('"interval_minutes"')))
			) {
				continue;
			}
			error('cue-config-invalid', message, cuePath);
		}
		if (isRecord(doc)) configs.push({ key: String(ws.key), cuePath, doc });
	}
	const subsOf = (doc: Record<string, unknown>) =>
		(Array.isArray(doc.subscriptions)
			? doc.subscriptions.filter(isRecord)
			: []) as RawSubscription[];
	const allSubscriptionNames = new Set(
		configs.flatMap(({ doc }) =>
			subsOf(doc).flatMap((sub) => (typeof sub.name === 'string' ? [sub.name] : []))
		)
	);

	// An agent bundle carries one agent, so a chain reaching outside it is
	// expected: the importer wires it to agents it already has. A pipeline
	// bundle claims to be the whole chain, so the same reference is a hole.
	const externalRef = manifest.kind === 'maestro-agent' ? warn : error;

	const declaredPromptFilesByWorkspace = new Map<string, Set<string>>();
	for (const { key, cuePath, doc } of configs) {
		const wsPromptFiles = declaredPromptFilesByWorkspace.get(key) ?? new Set<string>();
		declaredPromptFilesByWorkspace.set(key, wsPromptFiles);
		const owner = isRecord(doc.settings) ? doc.settings.owner_agent_id : undefined;
		if (typeof owner === 'string' && owner && !knowsAgent(owner)) {
			error(
				'unknown-agent',
				`settings.owner_agent_id "${owner}" is not an agent in this bundle`,
				cuePath
			);
		}

		for (const sub of subsOf(doc)) {
			const name = typeof sub.name === 'string' ? sub.name : '(unnamed)';
			const label = `Subscription "${name}"`;

			if (name.includes(':')) {
				error(
					'name-has-colon',
					`${label} contains ":", which Cue uses to separate agent and subscription in fan-in keys`,
					cuePath
				);
			}
			if (typeof sub.interval_minutes === 'number' && sub.interval_minutes < 1) {
				error(
					'sub-minute-heartbeat',
					`${label} fires every ${sub.interval_minutes} minutes; the minimum is 1`,
					cuePath
				);
			}
			if (isRecord(sub.command) && sub.command.mode === 'cli') {
				error(
					'desktop-only-command',
					`${label} uses command.mode "cli", which only runs inside the desktop app`,
					cuePath
				);
			}

			for (const id of asStringList(sub.agent_id)) {
				if (!agentIds.has(id)) {
					error(
						'unknown-agent',
						`${label} targets agent "${id}", which is not in this bundle`,
						cuePath
					);
				}
			}
			for (const ref of asStringList(sub.source_session)) {
				if (!knowsAgent(ref)) {
					externalRef(
						'unknown-agent',
						`${label} waits on source_session "${ref}", which is not in this bundle`,
						cuePath
					);
				}
			}
			for (const field of ['source_session_ids', 'fan_out_ids'] as const) {
				for (const id of asStringList(sub[field])) {
					if (!agentIds.has(id)) {
						externalRef(
							'unknown-agent',
							`${label} lists ${field} "${id}", which is not in this bundle`,
							cuePath
						);
					}
				}
			}
			for (const upstream of asStringList(sub.source_sub)) {
				if (!allSubscriptionNames.has(upstream)) {
					externalRef(
						'unknown-subscription',
						`${label} waits on source_sub "${upstream}", which no subscription in this bundle declares`,
						cuePath
					);
				}
			}

			const promptRefs = [
				...asStringList(sub.prompt_file),
				...asStringList(sub.output_prompt_file),
				...asStringList(sub.fan_out_prompt_files),
			];
			for (const ref of promptRefs) {
				wsPromptFiles.add(ref);
				requireEntry(
					`workspaces/${key}/${ref}`,
					'prompt-file-missing',
					`${label} prompt file "${ref}"`,
					cuePath
				);
			}

			const secretEnv = isRecord(sub.webhook) ? sub.webhook.secret_env : undefined;
			if (typeof secretEnv === 'string' && secretEnv && !secrets.has(secretEnv)) {
				error(
					'secret-not-declared',
					`${label} reads webhook.secret_env ${secretEnv}, which is not in requirements.secrets`,
					cuePath
				);
			}
		}
	}

	// ─── Workspace write allowlist (Tier 0 hard floor) ───────────────────────
	for (const name of [...entries.keys()].sort()) {
		if (!listed.has(name) || rejectedPathEntries.has(name)) continue;
		const ws = /^workspaces\/([^/]+)\/(.+)$/.exec(name);
		if (!ws) continue;
		const [, wsKey, relPosix] = ws;
		const isHeldBackGrok = [...unknownGrokResourcePaths].some(
			(held) => name === held || name.startsWith(`${held}/`)
		);
		if (isHeldBackGrok) continue;
		const allowed = isAllowedWorkspaceWritePath(relPosix, {
			declaredCueConfig: declaredCueConfigs.has(name),
			declaredPromptFiles: declaredPromptFilesByWorkspace.get(wsKey),
			declaredAutoRunFolders: declaredAutoRunFoldersByWorkspace.get(wsKey),
		});
		if (!allowed) {
			error(
				'workspace-path-not-allowed',
				`Workspace path "${relPosix}" is outside the allowed bundle write locations (.maestro/**, .claude/skills/**, CLAUDE.md, .claude/CLAUDE.md, .mcp.json, Grok skills/AGENTS.md, or declared prompt/Auto Run Markdown files)`,
				name
			);
		}
	}

	// ─── Importing machine's environment ─────────────────────────────────────
	// The same lookup a launch makes, so a secret supplied only as a file is not
	// reported missing. The values it reads are dropped here.
	if (options.checkEnv) {
		const resolved = resolveSecrets([...secrets], {
			env: options.env,
			runSecretsDir: options.runSecretsDir,
		});
		secretChecks = [
			...resolved.found.map(({ name, source }) => ({ name, status: 'found' as const, source })),
			...resolved.missing.map((name) => ({ name, status: 'missing' as const })),
			...resolved.unusable.map(({ name, problem, path }) => ({
				name,
				status: 'unusable' as const,
				problem,
				...(path ? { path } : {}),
			})),
		].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const check of secretChecks) {
			if (check.status === 'missing') {
				warnings.push({
					code: 'secret-unset',
					message: `${check.name} is not set in this environment`,
				});
			} else if (check.status === 'unusable') {
				warnings.push({
					code: 'secret-unusable',
					message: describeSecretProblem({
						name: check.name,
						problem: check.problem!,
						path: check.path,
					}),
				});
			}
		}
	}

	return done(manifest);
}
