/**
 * Shared options, validation, formatting, and live-WS/offline transport helpers
 * for the modular `maestro-cli crew` command suite.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
	CALLER_RUN_PROOF_FILE_ENV_VAR,
	readCallerAutoRunId,
	readCallerIdentity,
} from '../../../shared/agentDelegation';
import {
	CREW_AGENT_BLOCKED_WS_ACTIONS,
	CREW_WS_COMMAND_TYPE,
	CREW_WS_RESULT_TYPE,
	type CrewWsCommandAction,
	type CrewWsResultEnvelope,
} from '../../../shared/crew/ipc';
import { CREW_YEARBOOK_HORIZONS } from '../../../shared/crew/constants';
import type {
	CrewAnalyticsHorizon,
	CrewBanterKind,
	CrewBanterLevel,
	CrewContributionHorizon,
	CrewWindowMode,
	CrewWorkspaceScope,
	CrewYearbookHorizon,
} from '../../../shared/crew/types';
import { collectContributions } from '../../../shared/plugins/contributions';
import { validatePluginManifest } from '../../../shared/plugins/plugin-manifest';
import type { CrewService } from '../../../main/crew/crew-service';
import type { CrewCommandRunner } from '../../../main/crew/crew-setup-service';
import { hashWorkspacePath } from '../../../main/crew/path-safety';
import { ExitCode } from '../../exit-codes';
import { formatTextTable } from '../../output/formatter';
import { discoverCrewWorkspacesAndProviders } from '../../services/crew-discovery';
import { applyDataDirOption, requireDataDirOrExit } from '../../services/data-dir-option';
import { MaestroNotRunningError, withMaestroClient } from '../../services/maestro-client';
import { emitCodedError, failFromError, failPlain } from '../../services/session-command';
import {
	getConfigDir,
	readLiveSessions,
	readSettingValue,
	writeSettingValue,
} from '../../services/storage';
import { encoreDisabledCode, encoreDisabledMessage } from '../../utils/encore-gate';
import { resolveCliPath } from '../../utils/parse';

const CREW_WS_TIMEOUT_MS = 2 * 60_000;

const HORIZON_ALIASES: Readonly<Record<string, CrewContributionHorizon>> = {
	day: 'day',
	'1d': 'day',
	week: 'week',
	'1w': 'week',
	month: 'month',
	'1m': 'month',
	quarter: 'quarter',
	'1q': 'quarter',
	year: 'year',
	'1y': 'year',
};

const ANALYTICS_HORIZON_ALIASES: Readonly<Record<string, CrewAnalyticsHorizon>> = {
	'1w': '1w',
	week: '1w',
	'1m': '1m',
	month: '1m',
	'1q': '1q',
	quarter: '1q',
	'1y': '1y',
	year: '1y',
	all: 'all',
};

const STAMP_ALIASES: Readonly<Record<string, 'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted'>> = {
	mvp: 'MVP',
	'needs-coffee': 'Needs Coffee',
	'on-watch': 'On Watch',
	promoted: 'Promoted',
};

export const BANTER_KINDS: ReadonlySet<CrewBanterKind> = new Set([
	'poke',
	'roast',
	'hype',
	'pip',
	'watercooler',
]);

export const BANTER_LEVELS: ReadonlySet<CrewBanterLevel> = new Set([
	'off',
	'playful',
	'unhinged-lite',
]);

export interface CrewBaseOptions {
	json?: boolean;
	dataDir?: string;
}

export interface CrewCommonOptions extends CrewBaseOptions {
	workspace?: string;
	allWorkspaces?: boolean;
	sanitized?: boolean;
}

export interface ResolvedWorkspaceFilter {
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	explicitWorkspaceRoot?: string;
}

let offlineSetupRunnerOverride: CrewCommandRunner | undefined;
let offlineHomeDirOverride: string | undefined;

export function setCrewCliOfflineOverridesForTests(
	overrides: { setupCommandRunner?: CrewCommandRunner; homeDir?: string } | null
): void {
	offlineSetupRunnerOverride = overrides?.setupCommandRunner;
	offlineHomeDirOverride = overrides?.homeDir;
}

export const normalizeCrewHorizon = (raw: string): CrewContributionHorizon | null =>
	HORIZON_ALIASES[raw.trim().toLowerCase()] ?? null;

export const normalizeCrewStamp = (
	raw: string
): 'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted' | null =>
	STAMP_ALIASES[raw.trim().toLowerCase()] ?? null;

export function failCrew(
	message: string,
	options: { json?: boolean },
	exitCode: ExitCode = ExitCode.GeneralError,
	errorCode?: string
): never {
	if (errorCode) {
		return emitCodedError(message, errorCode, { json: Boolean(options.json), exitCode });
	}
	if (exitCode === ExitCode.GeneralError) return failPlain(message, options.json);
	return emitCodedError(message, 'INVALID_USAGE', { json: Boolean(options.json), exitCode });
}

export function failUsage(message: string, options: { json?: boolean }): never {
	return failCrew(message, options, ExitCode.InvalidUsage);
}

export function emitJsonIfRequested(options: { json?: boolean }, data: unknown): boolean {
	if (!options.json) return false;
	console.log(JSON.stringify(data, null, 2));
	return true;
}

export const terminalWidth = (): number | undefined =>
	process.stdout.isTTY && process.stdout.columns ? process.stdout.columns : undefined;

export const printCrewTable = (headers: string[], rows: string[][]): void =>
	console.log(formatTextTable(headers, rows, { maxWidth: terminalWidth() }));

export function writeExportFile(outputPathRaw: string, content: string): string {
	const resolved = resolveCliPath(outputPathRaw);
	fs.mkdirSync(path.dirname(resolved), { recursive: true });
	fs.writeFileSync(resolved, content, 'utf8');
	return resolved;
}

export function parseCsv(value: string | undefined): string[] | undefined {
	if (!value) return undefined;
	const parts = value
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	return parts.length > 0 ? parts : undefined;
}

/** Unified integer option parser supporting lower-bounded (`min`) and bounded (`min..max`) flags. */
export function parseCrewIntOption(
	raw: string | undefined,
	flagName: string,
	options: { json?: boolean },
	bounds: { min: number; max?: number }
): number | undefined {
	if (raw === undefined) return undefined;
	const trimmed = String(raw).trim();
	const rangeDesc =
		bounds.max !== undefined ? `integer ${bounds.min}..${bounds.max}` : `integer >= ${bounds.min}`;
	const num = /^-?\d+$/.test(trimmed) ? Number(trimmed) : NaN;
	if (
		!Number.isSafeInteger(num) ||
		num < bounds.min ||
		(bounds.max !== undefined && num > bounds.max)
	) {
		failUsage(`Invalid ${flagName} "${raw}". Expected ${rangeDesc}.`, options);
	}
	return num;
}

export function parseOptionalEnum<T extends string>(
	raw: string | undefined,
	guard: (value: string) => value is T,
	flagName: string,
	allowedLabel: string,
	options: { json?: boolean },
	transform: (s: string) => string = (s) => s.trim().toLowerCase()
): T | undefined {
	if (raw === undefined) return undefined;
	const normalized = transform(raw);
	if (!guard(normalized)) failUsage(`Invalid ${flagName} "${raw}". Use ${allowedLabel}.`, options);
	return normalized;
}

export function parseOptionalHorizon(
	raw: string | undefined,
	options: { json?: boolean },
	flagLabel = '--horizon'
): CrewContributionHorizon | undefined {
	if (raw === undefined) return undefined;
	const normalized = normalizeCrewHorizon(raw);
	if (!normalized) {
		failUsage(
			`Invalid ${flagLabel} "${raw}". Use day|week|month|quarter|year (or 1d|1w|1m|1q|1y).`,
			options
		);
	}
	return normalized;
}

export const parseOptionalWindowMode = (
	raw: string | undefined,
	options: { json?: boolean }
): CrewWindowMode | undefined =>
	parseOptionalEnum(
		raw,
		(v): v is CrewWindowMode => v === 'rolling' || v === 'calendar',
		'--mode',
		'rolling or calendar',
		options
	);

export const parseWindowMode = (
	raw: string | undefined,
	options: { json?: boolean },
	fallback: CrewWindowMode = 'rolling'
): CrewWindowMode => parseOptionalWindowMode(raw, options) ?? fallback;

export function parseAnalyticsHorizon(
	raw: string | undefined,
	options: { json?: boolean }
): CrewAnalyticsHorizon {
	if (!raw) return '1m';
	const mapped = ANALYTICS_HORIZON_ALIASES[raw.trim().toLowerCase()];
	if (!mapped) failUsage(`Invalid --horizon "${raw}". Use 1w, 1m, 1q, 1y, or all.`, options);
	return mapped;
}

export function parseYearbookHorizon(
	raw: string | undefined,
	options: { json?: boolean }
): CrewYearbookHorizon {
	const value = (raw ?? '1q').trim().toLowerCase();
	if ((CREW_YEARBOOK_HORIZONS as readonly string[]).includes(value)) {
		return value as CrewYearbookHorizon;
	}
	failUsage(
		`Invalid --horizon "${raw}". Use one of: ${CREW_YEARBOOK_HORIZONS.join(', ')}.`,
		options
	);
}

export function applyCrewDataDir(options: CrewBaseOptions): void {
	if (typeof options.dataDir === 'string' && options.dataDir.trim().length > 0) {
		applyDataDirOption(options.dataDir);
		requireDataDirOrExit({ json: options.json });
	}
}

export function resolveWorkspaceFilter(options: CrewCommonOptions): ResolvedWorkspaceFilter {
	applyCrewDataDir(options);
	if (options.allWorkspaces) return { workspaceScope: 'all' };
	if (!options.workspace) return { workspaceScope: 'current' };

	const target = options.workspace.trim();
	const matchedSession = readLiveSessions().find(
		(s) =>
			s.id === target ||
			s.name.toLowerCase() === target.toLowerCase() ||
			(s.cwd && path.resolve(s.cwd) === path.resolve(target))
	);
	if (matchedSession?.cwd) {
		const root = path.resolve(matchedSession.cwd);
		return {
			workspaceHash: hashWorkspacePath(root),
			workspaceScope: 'current',
			explicitWorkspaceRoot: root,
		};
	}

	const candidatePath = resolveCliPath(target);
	if (fs.existsSync(candidatePath) && fs.statSync(candidatePath).isDirectory()) {
		return {
			workspaceHash: hashWorkspacePath(candidatePath),
			workspaceScope: 'current',
			explicitWorkspaceRoot: candidatePath,
		};
	}
	return { workspaceHash: target, workspaceScope: 'current' };
}

export function scopeParams(
	ws: ResolvedWorkspaceFilter,
	options?: CrewCommonOptions & { enclave?: string; includeAllFlag?: boolean }
): Record<string, unknown> {
	return {
		workspaceHash: ws.workspaceHash,
		workspaceScope: ws.workspaceScope,
		...(options?.includeAllFlag ? { allWorkspaces: options.allWorkspaces === true } : {}),
		...(options?.enclave ? { enclaveId: options.enclave.trim() } : {}),
		...(options?.sanitized !== undefined ? { sanitized: options.sanitized === true } : {}),
	};
}

// ---------------------------------------------------------------------------
// Transport: Live Desktop WS (`crew_command`) with Offline `CrewService` Fallback
// ---------------------------------------------------------------------------

const OFFLINE_AGENT_BLOCKED_ACTIONS: ReadonlySet<string> = new Set<string>(
	CREW_AGENT_BLOCKED_WS_ACTIONS
);

export const isAgentSubprocessCaller = (
	env: Record<string, string | undefined> = process.env
): boolean =>
	Boolean(
		readCallerIdentity(env) ||
		readCallerAutoRunId(env) ||
		env[CALLER_RUN_PROOF_FILE_ENV_VAR]?.trim() ||
		env.MAESTRO_RUN_ID?.trim()
	);

function discoverOfflinePersonaPacks(configDir: string) {
	const pluginsRoot = path.join(configDir, 'plugins');
	if (!fs.existsSync(pluginsRoot)) return [];
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(pluginsRoot, { withFileTypes: true });
	} catch {
		return [];
	}
	const sources: Array<{
		pack: ReturnType<typeof collectContributions>['crewPersonaPacks'][number];
		pluginName: string;
		trustStatus: 'trusted' | 'unsigned' | 'untrusted' | 'invalid';
		pluginEnabled: boolean;
	}> = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
		const manifestPath = path.join(pluginsRoot, entry.name, 'plugin.json');
		if (!fs.existsSync(manifestPath)) continue;
		try {
			const parsed = validatePluginManifest(JSON.parse(fs.readFileSync(manifestPath, 'utf-8')));
			if (!parsed.manifest) continue;
			for (const pack of collectContributions(parsed.manifest).crewPersonaPacks) {
				sources.push({
					pack,
					pluginName: parsed.manifest.name,
					trustStatus: 'unsigned',
					pluginEnabled: false,
				});
			}
		} catch {
			// Ignore unreadable plugin manifests in offline fallback
		}
	}
	return sources;
}

type OfflineHandler = (service: CrewService, params: Record<string, unknown>) => unknown;

const OFFLINE_DISPATCH: Partial<Record<CrewWsCommandAction, OfflineHandler>> = {
	status: (s, p) => s.getStatus(p as never),
	roster: (s, p) => s.getRoster(p as never),
	dossier: (s, p) => s.getDossier(p as never),
	dossierExport: (s, p) => s.exportDossier(p as never),
	highlights: (s, p) => s.getHighlights(p as never),
	refreshHighlight: (s, p) => s.refreshHighlight(p as never),
	tasks: (s, p) => s.listTasks(p as never),
	diagramExport: (s, p) => s.exportDiagram(p as never),
	rosterAction: (s, p) => s.applyRosterAction(p as never),
	banter: (s, p) => s.triggerBanter(p as never),
	banterHistory: (s, p) => s.getBanterHistory(p as never),
	settingsGet: (s) => s.getSettings(),
	settingsSet: (s, p) => s.updateSettings(p as never),
	flashmobConfigGet: (s) => s.getFlashMobConfig(),
	flashmobConfigSet: (s, p) => s.updateFlashMobConfig(p as never, 'human-cli'),
	chaosDrill: (s) => s.runChaosDrill(),
	refresh: (s) => s.refresh(),
	setupStatus: (s) => s.getSetupStatus(),
	setupPreview: (s, p) => s.previewSetupInstall(p as never),
	setupInstall: (s, p) => s.installCrew(p as never),
	setupUpdate: (s, p) => s.updateCrew(p as never),
	setupValidate: (s) => s.validateCrewSetup(),
	setupCancel: (s) => s.cancelSetupInstall(),
	draftSquad: (s, p) => s.draftSquad(p as never),
	pushbackList: (s, p) => s.listPushbacks(p as never),
	pushbackResolve: (s, p) => s.resolvePushback(p as never, 'human-cli'),
	postureGet: (s, p) => s.getPosture(p as never),
	postureSet: (s, p) => s.setPosture(p as never, 'human-cli'),
	rigorSet: (s, p) => s.setPosture(p as never, 'human-cli'),
	autonomySet: (s, p) => s.setPosture(p as never, 'human-cli'),
	meterGet: (s, p) => s.getMeter(p as never),
	watchdogAck: (s, p) => s.acknowledgeWatchdogAlert(p as never),
	diffAttribution: (s, p) => s.getDiffAttribution(p as never),
	analyticsQuadrant: (s, p) => s.getEfficiencyQuadrant(p as never),
	analyticsChemistry: (s, p) => s.getChemistryMatrix(p as never),
	trophies: (s, p) => s.getTrophyCase(p as never),
	standupDigest: (s, p) => s.getStandupDigest(p as never),
	exportPlaybook: (s, p) => s.exportDagAsPlaybook(p as never),
	exportReview: (s, p) => s.exportExecutiveReview(p as never),
	exportYearbook: (s, p) => s.exportYearbook(p as never),
	packsList: (s) => s.listPersonaPacks(),
	packOptIn: (s, p) => s.setPersonaPackOptIn(p as never, true, 'human-cli'),
	packOptOut: (s, p) => s.setPersonaPackOptIn(p as never, false, 'human-cli'),
	federationPeers: (s) => s.listFederationPeers(),
	federationSnapshot: (s, p) => s.getFederationPeerSnapshot(p as never),
	modelEfficacy: (s, p) => s.getModelEfficacyReport(p as never),
	modelProfileUpdate: (s, p) => s.updateModelProfile(p as never),
	modelProfileReset: (s, p) =>
		s.resetModelProfile(typeof p.modelKey === 'string' ? p.modelKey : ''),
};

export async function runOfflineCrewAction<T>(
	action: CrewWsCommandAction,
	params: Record<string, unknown>,
	explicitWorkspaceRoot?: string
): Promise<T> {
	if (OFFLINE_AGENT_BLOCKED_ACTIONS.has(action) && isAgentSubprocessCaller(process.env)) {
		const err = Object.assign(
			new Error(`POLICY_DENIED: Agent-spawned callers cannot invoke Crew ${action}`),
			{ code: 'POLICY_DENIED', status: 403 }
		);
		throw err;
	}
	const handler = OFFLINE_DISPATCH[action];
	if (!handler) throw new Error(`Unsupported offline Crew action: ${action}`);

	const configDir = getConfigDir();
	const { workspaces, detectedProviders } = discoverCrewWorkspacesAndProviders(readLiveSessions(), {
		explicitWorkspaceRoot,
		fallbackWorkspaceRoot: process.cwd(),
	});

	const { CrewService } = await import('../../../main/crew/crew-service');
	const service = new CrewService({
		settingsStore: { get: readSettingValue, set: writeSettingValue },
		cacheDbPath: path.join(configDir, 'crew-cache.sqlite'),
		statsDbPath: path.join(configDir, 'stats.db'),
		homeDir: offlineHomeDirOverride,
		getActiveWorkspaces: () => workspaces,
		getDetectedProviders: () => detectedProviders,
		getRegisteredPersonaPacks: () => discoverOfflinePersonaPacks(configDir),
		setupCommandRunner: offlineSetupRunnerOverride,
		watchLedgerWal: false,
	});
	try {
		return (await handler(service, params)) as T;
	} finally {
		service.stopAll();
	}
}

function failIfDisabled(codeOrMessage: string | undefined, options: { json?: boolean }): void {
	if (codeOrMessage === 'CrewDisabled') {
		failCrew(
			encoreDisabledMessage('crew'),
			options,
			ExitCode.GeneralError,
			encoreDisabledCode('crew')
		);
	}
}

export async function callCrew<T>(
	action: CrewWsCommandAction,
	params: Record<string, unknown>,
	options: CrewBaseOptions & { explicitWorkspaceRoot?: string }
): Promise<T> {
	applyCrewDataDir(options);
	if (OFFLINE_AGENT_BLOCKED_ACTIONS.has(action) && isAgentSubprocessCaller(process.env)) {
		failCrew(
			`POLICY_DENIED: Agent-spawned callers cannot invoke Crew ${action}`,
			options,
			ExitCode.GeneralError,
			'POLICY_DENIED'
		);
	}
	try {
		const reply = await withMaestroClient((client) =>
			client.sendCommand<CrewWsResultEnvelope<T>>(
				{ type: CREW_WS_COMMAND_TYPE, action, params },
				CREW_WS_RESULT_TYPE,
				CREW_WS_TIMEOUT_MS
			)
		);
		if (!reply.success) {
			failIfDisabled(reply.code ?? reply.error, options);
			failCrew(
				reply.error || `crew ${action} failed`,
				options,
				ExitCode.GeneralError,
				reply.code || undefined
			);
		}
		return reply.data;
	} catch (error) {
		if (error instanceof MaestroNotRunningError) {
			try {
				return await runOfflineCrewAction<T>(action, params, options.explicitWorkspaceRoot);
			} catch (offlineErr) {
				const msg = offlineErr instanceof Error ? offlineErr.message : String(offlineErr);
				const code =
					offlineErr && typeof offlineErr === 'object' && 'code' in offlineErr
						? String((offlineErr as { code?: unknown }).code ?? '')
						: '';
				failIfDisabled(msg, options);
				failCrew(msg, options, ExitCode.GeneralError, code || undefined);
			}
		}
		failFromError(error, options.json);
	}
}

export function callScopedCrew<T>(
	action: CrewWsCommandAction,
	options: CrewCommonOptions,
	buildParams: (ws: ResolvedWorkspaceFilter) => Record<string, unknown>
): Promise<T> {
	const ws = resolveWorkspaceFilter(options);
	return callCrew<T>(action, buildParams(ws), {
		...options,
		explicitWorkspaceRoot: ws.explicitWorkspaceRoot,
	});
}
