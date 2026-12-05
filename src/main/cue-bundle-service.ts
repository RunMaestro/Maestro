/**
 * Cue bundle export, inspection and import for the RUNNING desktop app.
 *
 * The Left Bar's Export Agent and Import Agent modals reach these through IPC
 * (`ipc/handlers/cue-bundle.ts`), and `maestro-cli bundle export|import`
 * reaches the same functions through the WebSocket bridge while the app runs,
 * so the two paths cannot drift. With the app closed the CLI calls the
 * exporter and importer directly.
 *
 * What differs from a closed-app import is where agents live: the app holds
 * them in memory and would overwrite `maestro-sessions.json`, so the agents
 * come from {@link CueBundleAppContext.getSessions} and new or updated ones
 * go back through {@link CueBundleAppContext.applyAgents}. See
 * `CueBundleImportHost` in the importer.
 *
 * Electron-free: the app's stores and paths are passed in.
 *
 * Every function returns an outcome instead of throwing, so an error's code
 * and details (a conflict list, say) survive IPC and the WebSocket, which
 * keep only an Error's message.
 */

import * as fs from 'fs';
import * as path from 'path';
import { resolveAgentId } from '../cli/services/storage';
import type { SessionInfo } from '../shared/types';
import type {
	CueBundleAgentChange,
	CueBundleClaudeAssetSelection,
	CueBundleManifest,
} from '../shared/cue-bundle-types';
import { CUE_BUNDLE_README_PATH } from '../shared/cue-bundle-types';
import { CueBundleExportInvalidError, exportCueBundle } from './cue/bundle/cue-bundle-exporter';
import {
	CueBundleImportError,
	importCueBundle,
	planCueBundleImport,
	type CueBundleImportOptions,
	type CueBundleImportPlan,
} from './cue/bundle/cue-bundle-importer';
import {
	parseCueBundleLocalData,
	readCueBundleArchive,
	validateCueBundleArchive,
	type CueBundleValidationIssue,
} from './cue/bundle/cue-bundle-validator';

/** The running app, as the bundle functions need it. */
export interface CueBundleAppContext {
	/** The app's data directory (`playbooks/`, pipeline layout, out-of-workspace Auto Run). */
	dataDir: string;
	/** Folder of `maestro-agent-configs.json`. */
	agentConfigsDir: string;
	/** The app's version, recorded in exports and checked against a bundle's minimum. */
	version: string;
	/** The app's agents right now. */
	getSessions(): SessionInfo[];
	/** Write pending agent changes to disk before an export reads them. */
	flushSessions?(): void;
	/** Add and update agents in the app (the renderer owns them). */
	applyAgents(change: CueBundleAgentChange): Promise<void>;
}

/** A refusal, as data. */
export interface CueBundleFailure {
	ok: false;
	/** Importer error code, or `BUNDLE_INVALID` / `EXPORT_FAILED` / `BUNDLE_UNREADABLE` / `INVALID_OPTIONS`. */
	code: string;
	message: string;
	details?: Record<string, unknown>;
}

export interface CueBundleExportRequest {
	/** Pipeline name or id. Exclusive with `agentId` and `agent`. */
	pipeline?: string;
	agentId?: string;
	/**
	 * Agent id, unique id prefix or name, resolved against the app's own
	 * agents (the CLI cannot see them when they sit in a custom sync folder).
	 */
	agent?: string;
	/** Absolute path of the zip to write. */
	outputPath: string;
	claudeAssets?: CueBundleClaudeAssetSelection;
	/** Agent exports: carry the agent's Cue subscriptions. Defaults to on. */
	includeCue?: boolean;
	/** Write an exact copy: secret values, binary paths and local folders included. */
	includeLocal?: boolean;
	allowInlineSecrets?: boolean;
	/** Pin `manifest.createdAt` (ISO-8601). */
	createdAt?: string;
}

export type CueBundleExportOutcome =
	| { ok: true; outputPath: string; size: number; sha256: string; manifest: CueBundleManifest }
	| CueBundleFailure;

export type CueBundleInspectOutcome =
	| {
			ok: true;
			bundlePath: string;
			/** Absent when the zip has no readable manifest; `errors` says why. */
			manifest?: CueBundleManifest;
			readme?: string;
			valid: boolean;
			errors: CueBundleValidationIssue[];
			warnings: CueBundleValidationIssue[];
			/**
			 * An exact copy's folders, workspace key -> where it was exported
			 * from, and whether that folder exists here. Lets an importer
			 * suggest them instead of asking.
			 */
			localWorkspaces?: Record<string, { path: string; exists: boolean }>;
	  }
	| CueBundleFailure;

export interface CueBundleImportRequest {
	/** Absolute path of the bundle zip. */
	bundlePath: string;
	/** Bundle workspace key -> absolute local folder. */
	workspaces: Record<string, string>;
	force?: boolean;
	refuseShellCommands?: boolean;
	allowShellCommands?: boolean;
	allowMcpCommands?: boolean;
	allowExecutables?: boolean;
	/** Pause all imported Cue triggers (`enabled: false`). Defaults to true. */
	startPaused?: boolean;
	/** Apply an exact copy's machine data. Defaults to false. */
	useLocal?: boolean;
	/** Left Bar group the created agents go in. */
	groupId?: string;
	/**
	 * SHA-256 of the reviewed/policy-checked archive. When set, apply refuses
	 * with `BUNDLE_CHANGED` if the file on disk no longer matches this digest.
	 */
	expectedBundleSha256?: string;
	/** Plan only. */
	dryRun?: boolean;
}

export type CueBundleImportOutcome =
	| { ok: true; plan: CueBundleImportPlan; applied: boolean }
	| CueBundleFailure;

function failure(error: unknown, fallbackCode: string): CueBundleFailure {
	if (error instanceof CueBundleImportError || error instanceof CueBundleExportInvalidError) {
		return { ok: false, code: error.code, message: error.message, details: error.details };
	}
	return {
		ok: false,
		code: fallbackCode,
		message: error instanceof Error ? error.message : String(error),
	};
}

function requireAbsolute(value: string | undefined, what: string): CueBundleFailure | undefined {
	if (!value || !path.isAbsolute(value)) {
		return { ok: false, code: 'INVALID_OPTIONS', message: `${what} must be an absolute path` };
	}
	return undefined;
}

/** Export a pipeline or an agent from the app's live agents. */
export async function exportBundleFromApp(
	ctx: CueBundleAppContext,
	request: CueBundleExportRequest
): Promise<CueBundleExportOutcome> {
	const invalid = requireAbsolute(request.outputPath, 'The output path');
	if (invalid) return invalid;
	try {
		ctx.flushSessions?.();
		let agentId = request.agentId;
		if (!agentId && request.agent) {
			try {
				agentId = resolveAgentId(request.agent, ctx.getSessions());
			} catch (error) {
				return failure(error, 'AGENT_NOT_FOUND');
			}
		}
		const result = await exportCueBundle({
			dataDir: ctx.dataDir,
			agentConfigsDir: ctx.agentConfigsDir,
			sessions: ctx.getSessions(),
			pipeline: request.pipeline,
			agentId,
			outputPath: request.outputPath,
			claudeAssets: request.claudeAssets,
			includeCue: request.includeCue,
			includeLocal: request.includeLocal,
			allowInlineSecrets: request.allowInlineSecrets,
			createdAt: request.createdAt,
			producerVersion: ctx.version,
		});
		return { ok: true, ...result };
	} catch (error) {
		return failure(error, 'EXPORT_FAILED');
	}
}

/** Read a bundle's manifest and README and validate it, without importing anything. */
export function inspectBundle(bundlePath: string, runningVersion: string): CueBundleInspectOutcome {
	const invalid = requireAbsolute(bundlePath, 'The bundle path');
	if (invalid) return invalid;
	try {
		const archive = readCueBundleArchive(bundlePath);
		const result = validateCueBundleArchive(archive, { runningVersion, checkEnv: false });
		const readme = archive.entries.get(CUE_BUNDLE_README_PATH)?.toString('utf-8');
		// Only a manifest the validator could read: a raw one with the wrong
		// shape (`{}`, say) would break whatever displays it.
		const manifest = result.manifest;
		const local =
			result.valid && manifest?.local
				? parseCueBundleLocalData(archive.entries.get(manifest.local)!)
				: undefined;
		const localWorkspaces = local
			? Object.fromEntries(
					Object.entries(local.workspaces).map(([key, folder]) => [
						key,
						{
							path: folder,
							exists:
								path.isAbsolute(folder) &&
								fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true,
						},
					])
				)
			: undefined;
		return {
			ok: true,
			bundlePath,
			...(manifest ? { manifest } : {}),
			...(readme !== undefined ? { readme } : {}),
			valid: result.valid,
			errors: result.errors,
			warnings: result.warnings,
			...(localWorkspaces ? { localWorkspaces } : {}),
		};
	} catch (error) {
		return failure(error, 'BUNDLE_UNREADABLE');
	}
}

function importOptions(
	ctx: CueBundleAppContext,
	request: CueBundleImportRequest
): CueBundleImportOptions {
	return {
		bundlePath: request.bundlePath,
		dataDir: ctx.dataDir,
		workspaces: request.workspaces,
		runningVersion: ctx.version,
		force: request.force,
		refuseShellCommands: request.refuseShellCommands,
		allowShellCommands: request.allowShellCommands,
		allowMcpCommands: request.allowMcpCommands,
		allowExecutables: request.allowExecutables,
		startPaused: request.startPaused,
		useLocal: request.useLocal,
		groupId: request.groupId,
		...(request.expectedBundleSha256 !== undefined
			? { expectedBundleSha256: request.expectedBundleSha256 }
			: {}),
		host: {
			sessions: ctx.getSessions(),
			applyAgents: (change) => ctx.applyAgents(change),
		},
	};
}

/**
 * Imports run one at a time, plan through agent hand-off. Two at once could
 * both merge into the same `.mcp.json` as it was before either wrote, and one
 * failing would roll its files back over the other's.
 */
let importQueue: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(task: () => Promise<T>): Promise<T> {
	const run = importQueue.then(task, task);
	importQueue = run.catch(() => undefined);
	return run;
}

/**
 * Import a bundle into the app, or with `dryRun` only plan it. A plan lists
 * conflicts; an import refuses them unless `force` is set.
 */
export function importBundleIntoApp(
	ctx: CueBundleAppContext,
	request: CueBundleImportRequest
): Promise<CueBundleImportOutcome> {
	return oneAtATime(() => importNow(ctx, request));
}

async function importNow(
	ctx: CueBundleAppContext,
	request: CueBundleImportRequest
): Promise<CueBundleImportOutcome> {
	const invalid = requireAbsolute(request.bundlePath, 'The bundle path');
	if (invalid) return invalid;
	for (const [key, folder] of Object.entries(request.workspaces ?? {})) {
		const bad = requireAbsolute(folder, `The folder for workspace "${key}"`);
		if (bad) return bad;
	}
	try {
		const options = importOptions(ctx, request);
		if (request.dryRun) {
			return { ok: true, plan: await planCueBundleImport(options), applied: false };
		}
		const result = await importCueBundle(options);
		return { ok: true, ...result };
	} catch (error) {
		return failure(error, 'WRITE_FAILED');
	}
}
