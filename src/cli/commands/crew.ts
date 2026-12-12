/**
 * Maestro Crew CLI commands (`maestro-cli crew ...`, Phase 3-C).
 *
 * Constitutional parity rules (`docs/agent-guides/CLI-UI-PARITY.md` & `board.md` Post #18/#19):
 * - One Implementation: routes live requests over WS `crew_command` -> `CrewService`,
 *   and falls back seamlessly to the Electron-free `CrewService` when Maestro Desktop
 *   is not running (zero duplicated business logic).
 * - No Dialogs on CLI Path: every `--output` and `--repos-dir` resolves via `resolveCliPath()`.
 * - Zero-Footprint Encore Gating: registered through `encoreCommand(program, 'crew', 'crew', flags)`
 *   so `maestro-cli crew` is invisible in `--help`, `reference`, and `completions` while off.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Command } from 'commander';
import {
	CALLER_RUN_PROOF_FILE_ENV_VAR,
	readCallerAutoRunId,
	readCallerIdentity,
} from '../../shared/agentDelegation';
import {
	CREW_AGENT_BLOCKED_WS_ACTIONS,
	CREW_WS_COMMAND_TYPE,
	CREW_WS_RESULT_TYPE,
	type CrewAnalyticsRequest,
	type CrewBanterHistoryFilter,
	type CrewBanterRequest,
	type CrewDiagramExportRequest,
	type CrewDiagramExportResult,
	type CrewDiffAttributionRequest,
	type CrewDossierExportRequest,
	type CrewDossierExportResult,
	type CrewDossierRequest,
	type CrewDraftSquadRequest,
	type CrewExecutiveReviewRequest,
	type CrewFederationSnapshotRequest,
	type CrewHighlightsRequest,
	type CrewMeterRequest,
	type CrewModelEfficacyRequest,
	type CrewPersonaPackToggleRequest,
	type CrewPostureGetRequest,
	type CrewPostureSetRequest,
	type CrewPushbackListRequest,
	type CrewRefreshHighlightRequest,
	type CrewRosterFilter,
	type CrewSettingsPatch,
	type CrewSetupCancelResult,
	type CrewSetupUpdateOptions,
	type CrewStandupDigestRequest,
	type CrewStatusRequest,
	type CrewTaskGraphRequest,
	type CrewTasksFilter,
	type CrewTrophiesRequest,
	type CrewValidateRepoFilePathRequest,
	type CrewWatchdogAckRequest,
	type CrewWatchdogAckResult,
	type CrewWsCommandAction,
	type CrewWsResultEnvelope,
	type CrewYearbookRequest,
} from '../../shared/crew/ipc';
import {
	CREW_MODEL_BOARD_CEREMONIES,
	CREW_MODEL_EFFORTS,
	CREW_MODEL_MCP_MODES,
	CREW_MODEL_PROMPT_WEIGHTS,
	CREW_MODEL_VERIFIER_PROVIDERS,
	CREW_REVIEW_EXPORT_FORMATS,
	CREW_SETUP_PRESETS,
	CREW_YEARBOOK_EXPORT_FORMATS,
	CREW_YEARBOOK_HORIZONS,
	isCrewModelBoardCeremony,
	isCrewModelEffort,
	isCrewModelMcpMode,
	isCrewModelPromptWeight,
	isCrewModelVerifierProvider,
	isCrewPostureAutonomyLevel,
	isCrewRigorLevel,
	isCrewSquadDraftPreset,
	isValidCrewModelKey,
	MAX_MODEL_CUSTOM_GUIDANCE_CHARS,
	normalizeCrewPostureAutonomy,
} from '../../shared/crew/constants';
import type {
	CrewAnalyticsHorizon,
	CrewBanterEvent,
	CrewBanterKind,
	CrewBanterLevel,
	CrewChaosDrillReport,
	CrewChemistryReport,
	CrewContributionHighlight,
	CrewContributionHorizon,
	CrewDiffAttributionMap,
	CrewDossier,
	CrewExecutiveReview,
	CrewExecutiveReviewFormat,
	CrewFederationPeerSnapshot,
	CrewFederationPeerSummary,
	CrewFlashMobRuntimeConfigPatch,
	CrewLocalInferenceConfig,
	CrewLocalInferenceProtocol,
	CrewMeterSnapshot,
	CrewModelEfficacyLens,
	CrewModelEfficacyReport,
	CrewModelProfileConfig,
	CrewModelProfileMutationReceipt,
	CrewModelProfilePatchRequest,
	CrewPersonaPackSummary,
	CrewPersonaProfile,
	CrewPlaybookExportReceipt,
	CrewPlaybookExportRequest,
	CrewPostureAutonomyLevel,
	CrewPostureConfig,
	CrewPushbackAction,
	CrewPushbackItem,
	CrewPushbackReceipt,
	CrewPushbackResolveRequest,
	CrewQuadrantReport,
	CrewRigorLevel,
	CrewRosterAction,
	CrewSettings,
	CrewSetupInstallOptions,
	CrewSetupInstallPlan,
	CrewSetupPreset,
	CrewSetupReadiness,
	CrewSetupValidationReceipt,
	CrewSquadDraft,
	CrewSquadDraftPreset,
	CrewSquadVerificationMode,
	CrewStandupDigest,
	CrewStatusSummary,
	CrewTaskSession,
	CrewTrophyCase,
	CrewWindowMode,
	CrewWorkspaceScope,
	CrewYearbookCard,
	CrewYearbookFormat,
	CrewYearbookHorizon,
} from '../../shared/crew/types';
import type { EncoreFeatureDefaults } from '../../shared/encoreFeatureDefaults';
import { collectContributions } from '../../shared/plugins/contributions';
import { validatePluginManifest } from '../../shared/plugins/plugin-manifest';
import type { CrewCommandRunner } from '../../main/crew/crew-setup-service';
import { hashWorkspacePath } from '../../main/crew/path-safety';
import { ExitCode, exitWith } from '../exit-codes';
import { formatTextTable } from '../output/formatter';
import { MaestroNotRunningError, withMaestroClient } from '../services/maestro-client';
import { failFromError } from '../services/session-command';
import {
	getConfigDir,
	readLiveSessions,
	readSettingValue,
	writeSettingValue,
} from '../services/storage';
import { encoreCommand, encoreDisabledCode, encoreDisabledMessage } from '../utils/encore-gate';
import { resolveCliPath } from '../utils/parse';

// ---------------------------------------------------------------------------
// Constants & Normalization Helpers
// ---------------------------------------------------------------------------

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

const BANTER_KINDS: ReadonlySet<CrewBanterKind> = new Set([
	'poke',
	'roast',
	'hype',
	'pip',
	'watercooler',
]);

const BANTER_LEVELS: ReadonlySet<CrewBanterLevel> = new Set(['off', 'playful', 'unhinged-lite']);

const SETUP_PRESETS: ReadonlySet<CrewSetupPreset> = new Set(CREW_SETUP_PRESETS);

const LOCAL_INFERENCE_PROTOCOLS: ReadonlySet<CrewLocalInferenceProtocol> = new Set([
	'ollama',
	'openai_compatible',
]);

export interface CrewCommonOptions {
	workspace?: string;
	allWorkspaces?: boolean;
	sanitized?: boolean;
	json?: boolean;
}

/** Optional test hook to inject a stub command runner into offline `CrewService` runs. */
let offlineSetupRunnerOverride: CrewCommandRunner | undefined;
let offlineHomeDirOverride: string | undefined;

export function setCrewCliOfflineOverridesForTests(
	overrides: { setupCommandRunner?: CrewCommandRunner; homeDir?: string } | null
): void {
	offlineSetupRunnerOverride = overrides?.setupCommandRunner;
	offlineHomeDirOverride = overrides?.homeDir;
}

export function normalizeCrewHorizon(raw: string): CrewContributionHorizon | null {
	const key = raw.trim().toLowerCase();
	return HORIZON_ALIASES[key] ?? null;
}

export function normalizeCrewStamp(
	raw: string
): 'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted' | null {
	const key = raw.trim().toLowerCase();
	return STAMP_ALIASES[key] ?? null;
}

function fail(
	message: string,
	options: { json?: boolean },
	code: ExitCode = ExitCode.GeneralError,
	extra: Record<string, unknown> = {}
): never {
	if (options.json) {
		console.log(JSON.stringify({ success: false, error: message, ...extra }));
	} else {
		console.error(`Error: ${message}`);
	}
	return exitWith(code);
}

function parseCsv(value: string | undefined): string[] | undefined {
	if (!value) return undefined;
	const parts = value
		.split(',')
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	return parts.length > 0 ? parts : undefined;
}

function parsePositiveInt(
	raw: string | undefined,
	flagName: string,
	options: { json?: boolean },
	min = 1
): number | undefined {
	if (raw === undefined) return undefined;
	if (!/^\d+$/.test(raw.trim())) {
		fail(`${flagName} expects an integer >= ${min}, got "${raw}"`, options, ExitCode.InvalidUsage);
	}
	const num = Number(raw.trim());
	if (!Number.isSafeInteger(num) || num < min) {
		fail(`${flagName} expects an integer >= ${min}, got "${raw}"`, options, ExitCode.InvalidUsage);
	}
	return num;
}

interface ResolvedWorkspaceFilter {
	workspaceHash?: string;
	workspaceScope?: CrewWorkspaceScope;
	explicitWorkspaceRoot?: string;
}

function resolveWorkspaceFilter(options: CrewCommonOptions): ResolvedWorkspaceFilter {
	if (options.allWorkspaces) {
		return { workspaceScope: 'all' };
	}
	if (!options.workspace) {
		return { workspaceScope: 'current' };
	}

	const target = options.workspace.trim();
	const sessions = readLiveSessions();
	const matchedSession = sessions.find(
		(s) =>
			s.id === target ||
			s.name.toLowerCase() === target.toLowerCase() ||
			(s.cwd && path.resolve(s.cwd) === path.resolve(target))
	);
	if (matchedSession && matchedSession.cwd) {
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

	return {
		workspaceHash: target,
		workspaceScope: 'current',
	};
}

// ---------------------------------------------------------------------------
// Transport: Live Desktop WS (`crew_command`) with Offline `CrewService` Fallback
// ---------------------------------------------------------------------------

/** Floor #6 & Floor #9 (P0): Crew mutation actions strictly blocked for agent-spawned CLI callers (offline parity). */
const OFFLINE_AGENT_BLOCKED_ACTIONS: ReadonlySet<string> = new Set<string>(
	CREW_AGENT_BLOCKED_WS_ACTIONS
);

/**
 * Detect whether the current CLI invocation is running inside a Maestro-spawned agent subprocess
 * (checking `readCallerIdentity()`, `readCallerAutoRunId()`, caller run proof file, and `MAESTRO_RUN_ID`).
 */
export function isAgentSubprocessCaller(
	env: Record<string, string | undefined> = process.env
): boolean {
	if (readCallerIdentity(env)) return true;
	if (readCallerAutoRunId(env)) return true;
	if (
		typeof env[CALLER_RUN_PROOF_FILE_ENV_VAR] === 'string' &&
		env[CALLER_RUN_PROOF_FILE_ENV_VAR].trim().length > 0
	) {
		return true;
	}
	if (typeof env.MAESTRO_RUN_ID === 'string' && env.MAESTRO_RUN_ID.trim().length > 0) {
		return true;
	}
	return false;
}

export async function runOfflineCrewAction<T>(
	action: CrewWsCommandAction,
	params: Record<string, unknown>,
	explicitWorkspaceRoot?: string
): Promise<T> {
	// Floor #6 (P0): Enforce the exact same agent-caller blocklist offline when Desktop is stopped.
	if (OFFLINE_AGENT_BLOCKED_ACTIONS.has(action) && isAgentSubprocessCaller(process.env)) {
		const err = new Error(
			`POLICY_DENIED: Agent-spawned callers cannot invoke Crew ${action}`
		) as Error & { code?: string; status?: number };
		err.code = 'POLICY_DENIED';
		err.status = 403;
		throw err;
	}

	const configDir = getConfigDir();
	const sessions = readLiveSessions();
	const workspaces: Array<{ workspaceId: string; workspaceRoot: string }> = [];
	const seen = new Set<string>();

	const pushWorkspace = (id: string, root: string) => {
		const resolved = path.resolve(root);
		if (seen.has(resolved)) return;
		seen.add(resolved);
		workspaces.push({ workspaceId: id, workspaceRoot: resolved });
	};

	if (explicitWorkspaceRoot) {
		pushWorkspace('cli-workspace', explicitWorkspaceRoot);
	}
	for (const s of sessions) {
		const legacySsh = (s as { sshRemoteConfig?: { enabled?: boolean } }).sshRemoteConfig;
		if (s.liftedTo || s.sessionSshRemoteConfig?.enabled || legacySsh?.enabled) continue;
		if (typeof s.cwd === 'string' && s.cwd.trim()) {
			pushWorkspace(s.id, s.cwd);
		}
	}
	if (workspaces.length === 0) {
		pushWorkspace('cwd', process.cwd());
	}

	const detectedProviders = Array.from(
		new Set(
			sessions
				.map((s) => (typeof s.toolType === 'string' ? s.toolType.trim() : ''))
				.filter((t) => t.length > 0)
		)
	);

	const discoverOfflinePersonaPacks = () => {
		const pluginsRoot = path.join(configDir, 'plugins');
		if (!fs.existsSync(pluginsRoot)) return [];
		const sources: Array<{
			pack: ReturnType<typeof collectContributions>['crewPersonaPacks'][number];
			pluginName: string;
			trustStatus: 'trusted' | 'unsigned' | 'untrusted' | 'invalid';
			pluginEnabled: boolean;
		}> = [];
		let entries: fs.Dirent[] = [];
		try {
			entries = fs.readdirSync(pluginsRoot, { withFileTypes: true });
		} catch {
			return [];
		}
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
			const manifestPath = path.join(pluginsRoot, entry.name, 'plugin.json');
			if (!fs.existsSync(manifestPath)) continue;
			try {
				const raw: unknown = JSON.parse(fs.readFileSync(manifestPath, 'utf-8'));
				const parsed = validatePluginManifest(raw);
				if (!parsed.manifest) continue;
				const collected = collectContributions(parsed.manifest);
				for (const pack of collected.crewPersonaPacks) {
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
	};

	const { CrewService } = await import('../../main/crew/crew-service');
	const service = new CrewService({
		settingsStore: {
			get: (key: string) => readSettingValue(key),
			set: (key: string, value: unknown) => {
				writeSettingValue(key, value);
			},
		},
		cacheDbPath: path.join(configDir, 'crew-cache.sqlite'),
		statsDbPath: path.join(configDir, 'stats.db'),
		homeDir: offlineHomeDirOverride,
		getActiveWorkspaces: () => workspaces,
		getDetectedProviders: () => detectedProviders,
		getRegisteredPersonaPacks: discoverOfflinePersonaPacks,
		setupCommandRunner: offlineSetupRunnerOverride,
		watchLedgerWal: false,
	});

	try {
		switch (action) {
			case 'status':
				return (await service.getStatus(params as unknown as CrewStatusRequest)) as T;
			case 'roster':
				return service.getRoster(params as unknown as CrewRosterFilter) as T;
			case 'dossier':
				return (await service.getDossier(params as unknown as CrewDossierRequest)) as T;
			case 'dossierExport':
				return (await service.exportDossier(params as unknown as CrewDossierExportRequest)) as T;
			case 'highlights':
				return (await service.getHighlights(params as unknown as CrewHighlightsRequest)) as T;
			case 'refreshHighlight':
				return (await service.refreshHighlight(
					params as unknown as CrewRefreshHighlightRequest
				)) as T;
			case 'tasks':
				return service.listTasks(params as unknown as CrewTasksFilter) as T;
			case 'taskGraph':
				return service.getTaskGraph(params as unknown as CrewTaskGraphRequest) as T;
			case 'diagramExport':
				return service.exportDiagram(params as unknown as CrewDiagramExportRequest) as T;
			case 'rosterAction':
				return (await service.applyRosterAction(params as unknown as CrewRosterAction)) as T;
			case 'banter':
				return (await service.triggerBanter(params as unknown as CrewBanterRequest)) as T;
			case 'banterHistory':
				return service.getBanterHistory(params as unknown as CrewBanterHistoryFilter) as T;
			case 'settingsGet':
				return service.getSettings() as T;
			case 'settingsSet':
				return service.updateSettings(params as unknown as CrewSettingsPatch) as T;
			case 'flashmobConfigGet':
				return service.getFlashMobConfig() as T;
			case 'flashmobConfigSet':
				return service.updateFlashMobConfig(
					params as unknown as CrewFlashMobRuntimeConfigPatch,
					'human-cli'
				) as T;
			case 'chaosDrill':
				return (await service.runChaosDrill()) as T;
			case 'refresh':
				return (await service.refresh()) as T;
			case 'setupStatus':
				return (await service.getSetupStatus()) as T;
			case 'setupPreview':
				return (await service.previewSetupInstall(
					params as unknown as CrewSetupInstallOptions
				)) as T;
			case 'setupInstall':
				return (await service.installCrew(params as unknown as CrewSetupInstallOptions)) as T;
			case 'setupUpdate':
				return (await service.updateCrew(params as unknown as CrewSetupUpdateOptions)) as T;
			case 'setupValidate':
				return (await service.validateCrewSetup()) as T;
			case 'setupCancel':
				return service.cancelSetupInstall() as T;
			case 'draftSquad':
				return service.draftSquad(params as unknown as CrewDraftSquadRequest) as T;
			case 'pushbackList':
				return service.listPushbacks(params as unknown as CrewPushbackListRequest) as T;
			case 'pushbackResolve':
				return (await service.resolvePushback(
					params as unknown as CrewPushbackResolveRequest,
					'human-cli'
				)) as T;
			case 'postureGet':
				return service.getPosture(params as unknown as CrewPostureGetRequest) as T;
			case 'postureSet':
			case 'rigorSet':
			case 'autonomySet':
				return (await service.setPosture(
					params as unknown as CrewPostureSetRequest,
					'human-cli'
				)) as T;
			case 'meterGet':
				return service.getMeter(params as unknown as CrewMeterRequest) as T;
			case 'watchdogAck':
				return service.acknowledgeWatchdogAlert(params as unknown as CrewWatchdogAckRequest) as T;
			case 'diffAttribution':
				return (await service.getDiffAttribution(
					params as unknown as CrewDiffAttributionRequest
				)) as T;
			case 'validateRepoFilePath':
				return service.validateRepoFilePath(
					params as unknown as CrewValidateRepoFilePathRequest
				) as T;
			case 'analyticsQuadrant':
				return service.getEfficiencyQuadrant(params as unknown as CrewAnalyticsRequest) as T;
			case 'analyticsChemistry':
				return service.getChemistryMatrix(params as unknown as CrewAnalyticsRequest) as T;
			case 'trophies':
				return service.getTrophyCase(params as unknown as CrewTrophiesRequest) as T;
			case 'standupDigest':
				return (await service.getStandupDigest(params as unknown as CrewStandupDigestRequest)) as T;
			case 'exportPlaybook':
				return (await service.exportDagAsPlaybook(
					params as unknown as CrewPlaybookExportRequest
				)) as T;
			case 'exportReview':
				return service.exportExecutiveReview(params as unknown as CrewExecutiveReviewRequest) as T;
			case 'exportYearbook':
				return service.exportYearbook(params as unknown as CrewYearbookRequest) as T;
			case 'packsList':
				return service.listPersonaPacks() as T;
			case 'packOptIn':
				return service.setPersonaPackOptIn(
					params as unknown as CrewPersonaPackToggleRequest,
					true,
					'human-cli'
				) as T;
			case 'packOptOut':
				return service.setPersonaPackOptIn(
					params as unknown as CrewPersonaPackToggleRequest,
					false,
					'human-cli'
				) as T;
			case 'federationPeers':
				return service.listFederationPeers() as T;
			case 'federationSnapshot':
				return (await service.getFederationPeerSnapshot(
					params as unknown as CrewFederationSnapshotRequest
				)) as T;
			case 'modelEfficacy':
				return service.getModelEfficacyReport(params as unknown as CrewModelEfficacyRequest) as T;
			case 'modelProfileUpdate':
				return service.updateModelProfile(params as unknown as CrewModelProfilePatchRequest) as T;
			case 'modelProfileReset':
				return service.resetModelProfile(
					typeof params.modelKey === 'string' ? params.modelKey : ''
				) as T;
		}
	} finally {
		service.stopAll();
	}
}

async function callCrew<T>(
	action: CrewWsCommandAction,
	params: Record<string, unknown>,
	options: { json?: boolean; explicitWorkspaceRoot?: string }
): Promise<T> {
	// Floor #6 & CREW-ME-02: Enforce agent-spawned caller blocklist on BOTH online and offline paths.
	if (OFFLINE_AGENT_BLOCKED_ACTIONS.has(action) && isAgentSubprocessCaller(process.env)) {
		fail(
			`POLICY_DENIED: Agent-spawned callers cannot invoke Crew ${action}`,
			options,
			ExitCode.GeneralError,
			{ code: 'POLICY_DENIED' }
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
			if (reply.code === 'CrewDisabled' || reply.error === 'CrewDisabled') {
				fail(encoreDisabledMessage('crew'), options, ExitCode.GeneralError, {
					code: encoreDisabledCode('crew'),
				});
			}
			fail(reply.error || `crew ${action} failed`, options, ExitCode.GeneralError, {
				...(reply.code ? { code: reply.code } : {}),
			});
		}
		return reply.data;
	} catch (error) {
		if (error instanceof MaestroNotRunningError) {
			try {
				return await runOfflineCrewAction<T>(action, params, options.explicitWorkspaceRoot);
			} catch (offlineErr) {
				const msg = offlineErr instanceof Error ? offlineErr.message : String(offlineErr);
				const offlineCode =
					offlineErr && typeof offlineErr === 'object' && 'code' in offlineErr
						? String((offlineErr as { code?: unknown }).code ?? '')
						: '';
				if (msg === 'CrewDisabled') {
					fail(encoreDisabledMessage('crew'), options, ExitCode.GeneralError, {
						code: encoreDisabledCode('crew'),
					});
				}
				fail(msg, options, ExitCode.GeneralError, {
					...(offlineCode ? { code: offlineCode } : {}),
				});
			}
		}
		failFromError(error, options.json);
	}
}

// ---------------------------------------------------------------------------
// Formatting Helpers
// ---------------------------------------------------------------------------

function terminalWidth(): number | undefined {
	return process.stdout.isTTY && process.stdout.columns ? process.stdout.columns : undefined;
}

function writeExportFile(outputPathRaw: string, content: string): string {
	const resolved = resolveCliPath(outputPathRaw);
	fs.mkdirSync(path.dirname(resolved), { recursive: true });
	fs.writeFileSync(resolved, content, 'utf8');
	return resolved;
}

// ---------------------------------------------------------------------------
// Command Implementations
// ---------------------------------------------------------------------------

export async function crewStatus(options: CrewCommonOptions & { remote?: string }): Promise<void> {
	if (options.remote) {
		const peerId = options.remote.trim();
		if (!peerId) {
			fail('A non-empty peer ID is required for --remote.', options, ExitCode.InvalidUsage);
		}
		const snapshot = await callCrew<CrewFederationPeerSnapshot | null>(
			'federationSnapshot',
			{ peerId },
			{ json: options.json }
		);
		if (!snapshot) {
			fail(
				`No hosted remote Crew mirror found for peer "${peerId}".`,
				options,
				ExitCode.GeneralError
			);
		}
		if (options.json) {
			console.log(JSON.stringify(snapshot, null, 2));
			return;
		}
		console.log(`Maestro Crew (HOSTED · ${snapshot.hostLabel}, Read-Only Mirror):`);
		console.log(`  Peer ID:            ${snapshot.peerId}`);
		console.log(
			`  Connection:         ${snapshot.connectionState}${snapshot.stale ? ' (stale)' : ''}${snapshot.offline ? ' (offline)' : ''}`
		);
		console.log(
			`  Latency:            ${snapshot.latencyMs !== null ? `${snapshot.latencyMs}ms` : '--'}`
		);
		console.log(`  Mirrored tasks:     ${snapshot.tasks.length}`);
		console.log(`  Mirrored roster:    ${snapshot.roster.length}`);
		console.log(`  Active alerts:      ${snapshot.alerts.length}`);
		return;
	}

	const ws = resolveWorkspaceFilter(options);
	const status = await callCrew<CrewStatusSummary>(
		'status',
		{ workspaceHash: ws.workspaceHash, workspaceScope: ws.workspaceScope },
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(status, null, 2));
		return;
	}
	console.log(`Maestro Crew: ${status.enabled ? 'ENABLED' : 'DISABLED'}`);
	console.log(
		`  Setup ready:        ${status.setupReady ? 'yes' : 'no (run `maestro-cli crew setup status`)'}`
	);
	console.log(`  Ledger connected:   ${status.ledgerConnected ? 'yes' : 'no'}`);
	console.log(`  Watched workspaces: ${status.watchedWorkspaceCount}`);
	console.log(`  Active tasks:       ${status.activeTaskCount}`);
	console.log(`  Hired / Engaged:    ${status.hiredPersonaCount} / ${status.engagedPersonaCount}`);
	console.log(
		`  Audited VV:         ${status.reconciliation.totalAuditedVv.toFixed(2)} (Reconciled tokens: ${status.reconciliation.totalReconciledTokens.toLocaleString()})`
	);
}

export async function crewRoster(
	options: CrewCommonOptions & { installedOnly?: boolean; squad?: string }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const roster = await callCrew<CrewPersonaProfile[]>(
		'roster',
		{
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			installedOnly: options.installedOnly === true,
			...(options.squad ? { squad: options.squad } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(roster, null, 2));
		return;
	}
	if (roster.length === 0) {
		console.log('No Crew personas matched.');
		return;
	}
	const rows = roster.map((p) => [
		p.id,
		p.nickname ? `${p.displayName} ("${p.nickname}")` : p.displayName,
		p.squad,
		p.hired ? 'hired' : 'benched',
		p.engagementStatus,
		p.installed ? 'yes' : 'no',
		p.banterLevel,
	]);
	console.log(
		formatTextTable(['ID', 'Name', 'Squad', 'Roster', 'Status', 'Installed', 'Banter'], rows, {
			maxWidth: terminalWidth(),
		})
	);
}

export async function crewDossier(
	persona: string | undefined,
	options: CrewCommonOptions & { horizon?: string; mode?: string }
): Promise<void> {
	if (!persona || !persona.trim()) {
		fail(
			'Missing <persona>. Example: maestro-cli crew dossier rainmaker',
			options,
			ExitCode.InvalidUsage
		);
	}
	let horizon: CrewContributionHorizon | undefined;
	if (options.horizon !== undefined) {
		const normalized = normalizeCrewHorizon(options.horizon);
		if (!normalized) {
			fail(
				`Invalid --horizon "${options.horizon}". Use day|week|month|quarter|year (or 1d|1w|1m|1q|1y).`,
				options,
				ExitCode.InvalidUsage
			);
		}
		horizon = normalized;
	}
	const windowMode: CrewWindowMode | undefined =
		options.mode === 'rolling' || options.mode === 'calendar' ? options.mode : undefined;
	if (options.mode !== undefined && !windowMode) {
		fail(
			`Invalid --mode "${options.mode}". Use rolling or calendar.`,
			options,
			ExitCode.InvalidUsage
		);
	}

	const ws = resolveWorkspaceFilter(options);
	const dossier = await callCrew<CrewDossier>(
		'dossier',
		{
			personaId: persona.trim().toLowerCase(),
			...(horizon ? { horizon } : {}),
			...(windowMode ? { windowMode } : {}),
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			sanitized: options.sanitized === true,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(dossier, null, 2));
		return;
	}
	const m = dossier.auditedMetrics;
	const targetHorizon = horizon ?? 'week';
	const hl = dossier.highlights[targetHorizon];
	console.log(
		`${dossier.profile.displayName} (${dossier.profile.handle}) - ${dossier.profile.squad}`
	);
	console.log(`  Audited VV:       ${m.totalAuditedVv.toFixed(2)}`);
	console.log(
		`  First-Pass Gate:  ${m.firstPassGateRatePct !== null ? `${m.firstPassGateRatePct.toFixed(1)}% (${m.firstPassGatePassedCount}/${m.firstPassGateEvaluatedCount})` : 'n/a'}`
	);
	console.log(`  VV / USD:         ${m.vvPerUsd !== null ? m.vvPerUsd.toFixed(2) : 'n/a'}`);
	console.log(
		`  Billable Tokens:  ${m.billableTokens.toLocaleString()} (Gross: ${m.grossTokens.toLocaleString()})`
	);
	console.log(`  Sample Tier:      ${m.sampleTier} (n=${m.verifiedRunsCount})`);
	console.log(
		`  Spotlight (${targetHorizon}): ${hl.title}${hl.cisScore !== null ? ` [CIS ${hl.cisScore}]` : ''} - ${hl.summary}`
	);
}

export async function crewDossierExport(
	persona: string,
	options: CrewCommonOptions & {
		output: string;
		format?: string;
		horizon?: string;
		mode?: string;
		includeBanter?: boolean;
	}
): Promise<void> {
	if (!options.output || !options.output.trim()) {
		fail('Missing required --output <path>.', options, ExitCode.InvalidUsage);
	}
	const resolvedOut = resolveCliPath(options.output);
	let format: 'md' | 'json';
	if (options.format !== undefined) {
		const f = options.format.trim().toLowerCase();
		if (f !== 'md' && f !== 'json') {
			fail(`Invalid --format "${options.format}". Use md or json.`, options, ExitCode.InvalidUsage);
		}
		format = f;
	} else {
		format = resolvedOut.toLowerCase().endsWith('.json') ? 'json' : 'md';
	}

	let horizon: CrewContributionHorizon | undefined;
	if (options.horizon !== undefined) {
		const normalized = normalizeCrewHorizon(options.horizon);
		if (!normalized) {
			fail(
				`Invalid --horizon "${options.horizon}". Use day|week|month|quarter|year (or 1d|1w|1m|1q|1y).`,
				options,
				ExitCode.InvalidUsage
			);
		}
		horizon = normalized;
	}

	const ws = resolveWorkspaceFilter(options);
	const result = await callCrew<CrewDossierExportResult>(
		'dossierExport',
		{
			personaId: persona.trim().toLowerCase(),
			...(horizon ? { horizon } : {}),
			...(options.mode === 'rolling' || options.mode === 'calendar'
				? { windowMode: options.mode }
				: {}),
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			format,
			includeBanter: options.includeBanter === true,
			sanitized: options.sanitized === true,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	const writtenPath = writeExportFile(resolvedOut, result.content);
	if (options.json) {
		console.log(
			JSON.stringify(
				{
					success: true,
					outputPath: writtenPath,
					personaId: result.personaId,
					format: result.format,
					includeBanter: result.includeBanter,
					sanitized: result.sanitized,
					bytes: Buffer.byteLength(result.content, 'utf8'),
					generatedAtMs: result.generatedAtMs,
				},
				null,
				2
			)
		);
		return;
	}
	console.log(`Exported ${result.personaId} dossier (${result.format}) to ${writtenPath}`);
}

export async function crewHighlight(
	persona: string,
	options: CrewCommonOptions & {
		horizon?: string;
		mode?: string;
		refresh?: boolean;
		ai?: boolean;
	}
): Promise<void> {
	let horizon: CrewContributionHorizon | undefined;
	if (options.horizon !== undefined) {
		const normalized = normalizeCrewHorizon(options.horizon);
		if (!normalized) {
			fail(
				`Invalid --horizon "${options.horizon}". Use day|week|month|quarter|year (or 1d|1w|1m|1q|1y).`,
				options,
				ExitCode.InvalidUsage
			);
		}
		horizon = normalized;
	}
	const windowMode: CrewWindowMode | undefined =
		options.mode === 'rolling' || options.mode === 'calendar' ? options.mode : undefined;
	if (options.mode !== undefined && !windowMode) {
		fail(
			`Invalid --mode "${options.mode}". Use rolling or calendar.`,
			options,
			ExitCode.InvalidUsage
		);
	}

	const ws = resolveWorkspaceFilter(options);
	if (options.refresh) {
		const targetHorizon = horizon ?? 'week';
		const refreshed = await callCrew<CrewContributionHighlight>(
			'refreshHighlight',
			{
				personaId: persona.trim().toLowerCase(),
				horizon: targetHorizon,
				...(windowMode ? { windowMode } : {}),
				ai: options.ai === true,
				workspaceHash: ws.workspaceHash,
				workspaceScope: ws.workspaceScope,
			},
			{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
		);
		if (options.json) {
			console.log(JSON.stringify(refreshed, null, 2));
			return;
		}
		console.log(
			`[${refreshed.horizon.toUpperCase()}] ${refreshed.title}${refreshed.cisScore !== null ? ` (CIS ${refreshed.cisScore})` : ''}`
		);
		console.log(`  ${refreshed.summary}`);
		return;
	}

	const all = await callCrew<Record<CrewContributionHorizon, CrewContributionHighlight>>(
		'highlights',
		{
			personaId: persona.trim().toLowerCase(),
			...(horizon ? { horizon } : {}),
			...(windowMode ? { windowMode } : {}),
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			sanitized: options.sanitized === true,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (horizon) {
		const item = all[horizon];
		if (options.json) {
			console.log(JSON.stringify(item, null, 2));
			return;
		}
		console.log(
			`[${item.horizon.toUpperCase()}] ${item.title}${item.cisScore !== null ? ` (CIS ${item.cisScore})` : ''}`
		);
		console.log(`  ${item.summary}`);
		return;
	}

	if (options.json) {
		console.log(JSON.stringify(all, null, 2));
		return;
	}
	for (const h of ['day', 'week', 'month', 'quarter', 'year'] as const) {
		const item = all[h];
		console.log(
			`[${h.toUpperCase()}] ${item.title}${item.cisScore !== null ? ` (CIS ${item.cisScore})` : ''} - ${item.summary}`
		);
	}
}

export async function crewPinHighlight(
	persona: string,
	horizonRaw: string,
	candidateIdRaw: string,
	options: CrewCommonOptions & { mode?: string }
): Promise<void> {
	const horizon = normalizeCrewHorizon(horizonRaw);
	if (!horizon) {
		fail(
			`Invalid horizon "${horizonRaw}". Use day|week|month|quarter|year (or 1d|1w|1m|1q|1y).`,
			options,
			ExitCode.InvalidUsage
		);
	}
	const windowMode: CrewWindowMode | undefined =
		options.mode === 'rolling' || options.mode === 'calendar' ? options.mode : undefined;
	if (options.mode !== undefined && !windowMode) {
		fail(
			`Invalid --mode "${options.mode}". Use rolling or calendar.`,
			options,
			ExitCode.InvalidUsage
		);
	}
	const candidateId =
		candidateIdRaw.trim().toLowerCase() === 'clear' ? null : candidateIdRaw.trim();
	const ws = resolveWorkspaceFilter(options);
	const workspaceScopeKey = ws.workspaceScope === 'all' ? 'all' : (ws.workspaceHash ?? 'current');
	const profile = await callCrew<CrewPersonaProfile>(
		'rosterAction',
		{
			action: 'pinHighlight',
			personaId: persona.trim().toLowerCase(),
			horizon,
			candidateId,
			...(windowMode ? { windowMode } : {}),
			...(ws.workspaceScope ? { workspaceScope: ws.workspaceScope } : {}),
			...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
			workspaceScopeKey,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(
			JSON.stringify({ success: true, personaId: profile.id, horizon, candidateId }, null, 2)
		);
		return;
	}
	console.log(
		candidateId
			? `Pinned ${horizon} highlight for ${profile.displayName} to ${candidateId}.`
			: `Cleared pinned ${horizon} highlight for ${profile.displayName}.`
	);
}

export async function crewTasks(
	options: CrewCommonOptions & { activeOnly?: boolean; limit?: string }
): Promise<void> {
	const limit = parsePositiveInt(options.limit, '--limit', options, 1);
	const ws = resolveWorkspaceFilter(options);
	const tasks = await callCrew<CrewTaskSession[]>(
		'tasks',
		{
			activeOnly: options.activeOnly === true,
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			...(limit !== undefined ? { limit } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(tasks, null, 2));
		return;
	}
	if (tasks.length === 0) {
		console.log('No Crew tasks found.');
		return;
	}
	const rows = tasks.map((t) => [
		t.taskId,
		t.title,
		t.status,
		`${t.progressPct}%`,
		t.gateLedgerBadge,
		t.engagedPersonaIds.join(', ') || '-',
	]);
	console.log(
		formatTextTable(['Task ID', 'Title', 'Status', 'Progress', 'Gate Ledger', 'Personas'], rows, {
			maxWidth: terminalWidth(),
		})
	);
}

export async function crewDiagram(
	taskId: string,
	options: CrewCommonOptions & {
		view?: string;
		atStep?: string;
		format?: string;
		output?: string;
	}
): Promise<void> {
	const viewRaw = (options.view ?? 'activity').trim().toLowerCase();
	if (viewRaw !== 'sequence' && viewRaw !== 'activity') {
		fail(
			`Invalid --view "${options.view}". Use sequence or activity.`,
			options,
			ExitCode.InvalidUsage
		);
	}
	const formatRaw = (options.format ?? 'mermaid').trim().toLowerCase();
	if (formatRaw !== 'json' && formatRaw !== 'mermaid' && formatRaw !== 'svg') {
		fail(
			`Invalid --format "${options.format}". Use json, mermaid, or svg.`,
			options,
			ExitCode.InvalidUsage
		);
	}
	const atStep = parsePositiveInt(options.atStep, '--at-step', options, 0);
	const ws = resolveWorkspaceFilter(options);

	const result = await callCrew<CrewDiagramExportResult>(
		'diagramExport',
		{
			taskId: taskId.trim(),
			view: viewRaw,
			format: formatRaw,
			...(atStep !== undefined ? { atStep } : {}),
			sanitized: options.sanitized === true,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.output) {
		const writtenPath = writeExportFile(options.output, result.content);
		if (options.json) {
			console.log(
				JSON.stringify(
					{
						success: true,
						outputPath: writtenPath,
						taskId: result.taskId,
						view: result.view,
						format: result.format,
						sanitized: result.sanitized,
						bytes: Buffer.byteLength(result.content, 'utf8'),
					},
					null,
					2
				)
			);
			return;
		}
		console.log(`Exported ${result.view} diagram (${result.format}) to ${writtenPath}`);
		return;
	}

	if (options.json) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}
	console.log(result.content);
}

export async function crewHireOrBench(
	action: 'hire' | 'bench',
	persona: string,
	options: CrewCommonOptions
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const profile = await callCrew<CrewPersonaProfile>(
		'rosterAction',
		{
			action,
			personaId: persona.trim().toLowerCase(),
			...(ws.workspaceHash ? { scopeKey: ws.workspaceHash } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(profile, null, 2));
		return;
	}
	console.log(`${action === 'hire' ? 'Hired' : 'Benched'} ${profile.displayName} (${profile.id}).`);
}

export async function crewAlterEgo(
	persona: string,
	variant: string,
	options: CrewCommonOptions
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const profile = await callCrew<CrewPersonaProfile>(
		'rosterAction',
		{
			action: 'setAlterEgo',
			personaId: persona.trim().toLowerCase(),
			alterEgoId: variant.trim(),
			...(ws.workspaceHash ? { scopeKey: ws.workspaceHash } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(profile, null, 2));
		return;
	}
	console.log(
		`Set alter-ego for ${profile.displayName} to ${profile.activeAlterEgoId ?? variant}.`
	);
}

export async function crewNickname(
	persona: string,
	name: string,
	options: CrewCommonOptions
): Promise<void> {
	const nickname = name.trim().toLowerCase() === 'clear' ? null : name.trim();
	const ws = resolveWorkspaceFilter(options);
	const profile = await callCrew<CrewPersonaProfile>(
		'rosterAction',
		{
			action: 'setNickname',
			personaId: persona.trim().toLowerCase(),
			nickname,
			...(ws.workspaceHash ? { scopeKey: ws.workspaceHash } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(profile, null, 2));
		return;
	}
	console.log(
		nickname
			? `Set nickname for ${profile.displayName} to "${profile.nickname}".`
			: `Cleared nickname for ${profile.displayName}.`
	);
}

export async function crewKudos(
	persona: string,
	note: string,
	options: CrewCommonOptions & { stamp?: string; task?: string; taskTitle?: string }
): Promise<void> {
	let stamp: 'MVP' | 'Needs Coffee' | 'On Watch' | 'Promoted' | undefined;
	if (options.stamp !== undefined) {
		const parsed = normalizeCrewStamp(options.stamp);
		if (!parsed) {
			fail(
				`Invalid --stamp "${options.stamp}". Use mvp, needs-coffee, on-watch, or promoted.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		stamp = parsed;
	}
	const taskId = options.task?.trim() || undefined;
	const taskTitle = options.taskTitle?.trim() || undefined;
	const ws = resolveWorkspaceFilter(options);
	const profile = await callCrew<CrewPersonaProfile>(
		'rosterAction',
		{
			action: 'kudos',
			personaId: persona.trim().toLowerCase(),
			note,
			...(stamp ? { stamp } : {}),
			...(taskId ? { taskId } : {}),
			...(taskTitle ? { taskTitle } : {}),
			...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(
			JSON.stringify(
				{
					success: true,
					profile,
					stamp: stamp ?? null,
					...(taskId ? { taskId } : {}),
					...(taskTitle ? { taskTitle } : {}),
					nonVvBadge: true,
				},
				null,
				2
			)
		);
		return;
	}
	const taskSuffix = taskTitle ? ` for "${taskTitle}"` : taskId ? ` (task ${taskId})` : '';
	console.log(
		`Recorded non-VV kudos for ${profile.displayName}${stamp ? ` [${stamp}]` : ''}${taskSuffix}.`
	);
}

export async function crewBanter(
	persona: string,
	options: CrewCommonOptions & { kind?: string; target?: string; ai?: boolean; message?: string }
): Promise<void> {
	const userMessage = options.message?.trim() || undefined;
	const kind = (options.kind ?? (userMessage ? 'watercooler' : 'poke'))
		.trim()
		.toLowerCase() as CrewBanterKind;
	if (!BANTER_KINDS.has(kind)) {
		fail(
			`Invalid --kind "${options.kind}". Use poke, roast, hype, pip, or watercooler.`,
			options,
			ExitCode.InvalidUsage
		);
	}
	const ws = resolveWorkspaceFilter(options);
	const event = await callCrew<CrewBanterEvent>(
		'banter',
		{
			kind,
			personaId: persona.trim().toLowerCase(),
			...(options.target ? { targetPersonaId: options.target.trim().toLowerCase() } : {}),
			...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
			ai: options.ai === true,
			...(userMessage ? { userMessage } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(event, null, 2));
		return;
	}
	console.log(`[${event.kind.toUpperCase()} | Non-VV] ${event.personaId}: ${event.reply}`);
}

export async function crewWatercooler(
	options: CrewCommonOptions & { persona?: string; limit?: string }
): Promise<void> {
	const limit = parsePositiveInt(options.limit, '--limit', options, 1);
	const ws = resolveWorkspaceFilter(options);
	const events = await callCrew<CrewBanterEvent[]>(
		'banterHistory',
		{
			...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
			...(limit !== undefined ? { limit } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(events, null, 2));
		return;
	}
	if (events.length === 0) {
		console.log('No watercooler banter recorded yet.');
		return;
	}
	for (const ev of events) {
		console.log(`[${ev.kind}] ${ev.personaId}: ${ev.reply}`);
	}
}

export async function crewBanterLevel(
	levelRaw: string | undefined,
	options: CrewCommonOptions & { persona?: string }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	if (!levelRaw) {
		const settings = await callCrew<CrewSettings>(
			'settingsGet',
			{},
			{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
		);
		if (options.json) {
			console.log(JSON.stringify({ banterLevel: settings.defaultBanterLevel }, null, 2));
			return;
		}
		console.log(`Banter level: ${settings.defaultBanterLevel}`);
		return;
	}

	const level = levelRaw.trim().toLowerCase() as CrewBanterLevel;
	if (!BANTER_LEVELS.has(level)) {
		fail(
			`Invalid banter level "${levelRaw}". Use off, playful, or unhinged-lite.`,
			options,
			ExitCode.InvalidUsage
		);
	}

	if (options.persona) {
		const profile = await callCrew<CrewPersonaProfile>(
			'rosterAction',
			{
				action: 'setBanterLevel',
				personaId: options.persona.trim().toLowerCase(),
				banterLevel: level,
				...(ws.workspaceHash ? { scopeKey: ws.workspaceHash } : {}),
			},
			{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
		);
		if (options.json) {
			console.log(JSON.stringify(profile, null, 2));
			return;
		}
		console.log(`Set banter level for ${profile.displayName} to ${profile.banterLevel}.`);
		return;
	}

	const settings = await callCrew<CrewSettings>(
		'settingsSet',
		{ defaultBanterLevel: level },
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(settings, null, 2));
		return;
	}
	console.log(`Set default Crew banter level to ${settings.defaultBanterLevel}.`);
}

function parseLocalInferenceJsonPatch(
	rawValue: string,
	options: { json?: boolean }
): Partial<CrewLocalInferenceConfig> {
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawValue);
	} catch {
		fail(
			'Setting "localInference" expects a JSON object (e.g. \'{"enabled":true,"protocol":"ollama"}\') or use dotted keys localInference.enabled|protocol|endpoint|model.',
			options,
			ExitCode.InvalidUsage
		);
	}
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		fail('Setting "localInference" expects a JSON object.', options, ExitCode.InvalidUsage);
	}
	const rec = parsed as Record<string, unknown>;
	const allowedKeys = new Set(['enabled', 'protocol', 'endpoint', 'model']);
	const out: Partial<CrewLocalInferenceConfig> = {};
	for (const [k, v] of Object.entries(rec)) {
		if (!allowedKeys.has(k)) {
			fail(
				`Unknown localInference field "${k}". Allowed fields: enabled, protocol, endpoint, model.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		if (k === 'enabled') {
			if (typeof v !== 'boolean') {
				fail('localInference.enabled expects a boolean.', options, ExitCode.InvalidUsage);
			}
			out.enabled = v;
		} else if (k === 'protocol') {
			if (
				typeof v !== 'string' ||
				!LOCAL_INFERENCE_PROTOCOLS.has(v as CrewLocalInferenceProtocol)
			) {
				fail(
					`Invalid localInference.protocol "${String(v)}". Use ollama or openai_compatible.`,
					options,
					ExitCode.InvalidUsage
				);
			}
			out.protocol = v as CrewLocalInferenceProtocol;
		} else if (k === 'endpoint') {
			if (typeof v !== 'string' || !v.trim()) {
				fail(
					'localInference.endpoint expects a non-empty loopback URL string.',
					options,
					ExitCode.InvalidUsage
				);
			}
			out.endpoint = v.trim();
		} else if (k === 'model') {
			if (typeof v !== 'string') {
				fail('localInference.model expects a string.', options, ExitCode.InvalidUsage);
			}
			out.model = v.trim();
		}
	}
	if (Object.keys(out).length === 0) {
		fail(
			'Setting "localInference" JSON object must specify at least one field (enabled, protocol, endpoint, or model).',
			options,
			ExitCode.InvalidUsage
		);
	}
	return out;
}

function parseSettingPatch(
	key: string,
	rawValue: string,
	options: { json?: boolean }
): CrewSettingsPatch {
	const parseBool = (v: string): boolean => {
		const norm = v.trim().toLowerCase();
		if (norm === 'true' || norm === '1' || norm === 'on') return true;
		if (norm === 'false' || norm === '0' || norm === 'off') return false;
		fail(`Setting "${key}" expects true or false, got "${v}".`, options, ExitCode.InvalidUsage);
	};

	switch (key) {
		case 'configDirOverride':
			return {
				configDirOverride:
					rawValue === 'null' || rawValue === 'clear' || !rawValue.trim()
						? null
						: resolveCliPath(rawValue),
			};
		case 'reposDirOverride':
			return {
				reposDirOverride:
					rawValue === 'null' || rawValue === 'clear' || !rawValue.trim()
						? null
						: resolveCliPath(rawValue),
			};
		case 'defaultBanterLevel': {
			const lvl = rawValue.trim().toLowerCase() as CrewBanterLevel;
			if (!BANTER_LEVELS.has(lvl)) {
				fail(`Invalid defaultBanterLevel "${rawValue}".`, options, ExitCode.InvalidUsage);
			}
			return { defaultBanterLevel: lvl };
		}
		case 'banterMode':
			if (rawValue !== 'deterministic' && rawValue !== 'ai_spiced') {
				fail(
					`Invalid banterMode "${rawValue}". Use deterministic or ai_spiced.`,
					options,
					ExitCode.InvalidUsage
				);
			}
			return { banterMode: rawValue };
		case 'spotlightAiPolishEnabled':
			return { spotlightAiPolishEnabled: parseBool(rawValue) };
		case 'spotlightProvider':
			return { spotlightProvider: rawValue.trim() };
		case 'powerUserMode':
		case 'powerUser':
			return { powerUserMode: parseBool(rawValue) };
		case 'customDraftDirectiveTemplate':
			return {
				customDraftDirectiveTemplate:
					rawValue === 'null' || rawValue === 'clear' || !rawValue.trim() ? null : rawValue,
			};
		case 'localInference':
			return { localInference: parseLocalInferenceJsonPatch(rawValue, options) };
		case 'localInference.enabled':
			return { localInference: { enabled: parseBool(rawValue) } };
		case 'localInference.protocol': {
			const proto = rawValue.trim().toLowerCase() as CrewLocalInferenceProtocol;
			if (!LOCAL_INFERENCE_PROTOCOLS.has(proto)) {
				fail(
					`Invalid localInference.protocol "${rawValue}". Use ollama or openai_compatible.`,
					options,
					ExitCode.InvalidUsage
				);
			}
			return { localInference: { protocol: proto } };
		}
		case 'localInference.endpoint': {
			const trimmed = rawValue.trim();
			if (!trimmed) {
				fail(
					'Setting "localInference.endpoint" expects a non-empty loopback URL.',
					options,
					ExitCode.InvalidUsage
				);
			}
			return { localInference: { endpoint: trimmed } };
		}
		case 'localInference.model':
			return {
				localInference: {
					model: rawValue === 'null' || rawValue === 'clear' ? '' : rawValue.trim(),
				},
			};
		case 'workspaceScope':
			if (rawValue !== 'current' && rawValue !== 'all') {
				fail(
					`Invalid workspaceScope "${rawValue}". Use current or all.`,
					options,
					ExitCode.InvalidUsage
				);
			}
			return { workspaceScope: rawValue };
		case 'defaultWindowMode':
			if (rawValue !== 'rolling' && rawValue !== 'calendar') {
				fail(
					`Invalid defaultWindowMode "${rawValue}". Use rolling or calendar.`,
					options,
					ExitCode.InvalidUsage
				);
			}
			return { defaultWindowMode: rawValue };
		case 'showLiveStatusBarChip':
			return { showLiveStatusBarChip: parseBool(rawValue) };
		case 'notifyOnGateRejection':
			return { notifyOnGateRejection: parseBool(rawValue) };
		case 'autonomyLevel':
			return fail('Setting "autonomyLevel" is read-only in MVP.', options, ExitCode.InvalidUsage);
		default:
			return fail(`Unknown Crew setting "${key}".`, options, ExitCode.InvalidUsage);
	}
}

export function formatCrewSettingLines(key: string, value: unknown): string[] {
	if (value === null || value === undefined) {
		return [`${key}: null`];
	}
	if (Array.isArray(value)) {
		return [`${key}: ${JSON.stringify(value)}`];
	}
	if (typeof value === 'object') {
		const entries = Object.entries(value as Record<string, unknown>);
		if (entries.length === 0) {
			return [`${key}: {}`];
		}
		const lines: string[] = [];
		for (const [subKey, subVal] of entries) {
			lines.push(...formatCrewSettingLines(`${key}.${subKey}`, subVal));
		}
		return lines;
	}
	if (typeof value === 'string' && value.length === 0) {
		return [`${key}: ""`];
	}
	return [`${key}: ${String(value)}`];
}

export async function crewSettingsGet(options: CrewCommonOptions): Promise<void> {
	const settings = await callCrew<CrewSettings>('settingsGet', {}, { json: options.json });
	if (options.json) {
		console.log(JSON.stringify(settings, null, 2));
		return;
	}
	for (const [k, v] of Object.entries(settings)) {
		for (const line of formatCrewSettingLines(k, v)) {
			console.log(line);
		}
	}
}

export async function crewSettingsSet(
	key: string,
	value: string,
	options: CrewCommonOptions
): Promise<void> {
	const patch = parseSettingPatch(key, value, options);
	const updated = await callCrew<CrewSettings>('settingsSet', patch as Record<string, unknown>, {
		json: options.json,
	});
	if (options.json) {
		console.log(JSON.stringify(updated, null, 2));
		return;
	}
	console.log(`Updated Crew setting ${key}.`);
}

export async function crewSetupStatus(options: { json?: boolean }): Promise<void> {
	const readiness = await callCrew<CrewSetupReadiness>('setupStatus', {}, { json: options.json });
	if (options.json) {
		console.log(JSON.stringify(readiness, null, 2));
		return;
	}
	console.log(`Crew Setup Readiness: ${readiness.ready ? 'READY' : 'INCOMPLETE'}`);
	console.log(`  git:                ${readiness.hasGit ? 'ok' : 'missing'}`);
	console.log(`  node >= 18:         ${readiness.hasNode18Plus ? 'ok' : 'missing/unsupported'}`);
	console.log(`  crew-flashmob CLI:  ${readiness.cliInstalled ? 'ok' : 'missing'}`);
	console.log(
		`  Personas installed: ${readiness.installedPersonaIds.length} / ${readiness.expectedPersonaCount}`
	);
	if (readiness.missingComponents.length > 0) {
		console.log('  Missing components:');
		for (const item of readiness.missingComponents) {
			console.log(`    - [${item.kind}] ${item.label}: ${item.detail}`);
		}
	}
}

export async function crewSetupInstall(options: {
	preset?: string;
	persona?: string;
	harness?: string;
	allHarnesses?: boolean;
	antigravityMode?: string;
	reposDir?: string;
	dryRun?: boolean;
	json?: boolean;
}): Promise<void> {
	const presetRaw = (options.preset ?? 'all').trim().toLowerCase() as CrewSetupPreset;
	if (!SETUP_PRESETS.has(presetRaw)) {
		fail(
			`Invalid --preset "${options.preset}". Use ${CREW_SETUP_PRESETS.join('|')}.`,
			options,
			ExitCode.InvalidUsage
		);
	}
	const agMode = (options.antigravityMode ?? 'skills').trim().toLowerCase();
	if (agMode !== 'skills' && agMode !== 'agents') {
		fail(
			`Invalid --antigravity-mode "${options.antigravityMode}". Use skills or agents.`,
			options,
			ExitCode.InvalidUsage
		);
	}

	const installOpts: CrewSetupInstallOptions = {
		preset: presetRaw,
		personas: parseCsv(options.persona),
		harnesses: parseCsv(options.harness),
		allHarnesses: options.allHarnesses === true,
		antigravityMode: agMode,
		reposDir: options.reposDir ? resolveCliPath(options.reposDir) : undefined,
		dryRun: options.dryRun === true,
	};

	if (options.dryRun) {
		const plan = await callCrew<CrewSetupInstallPlan>(
			'setupPreview',
			installOpts as unknown as Record<string, unknown>,
			{ json: options.json }
		);
		if (options.json) {
			console.log(JSON.stringify(plan, null, 2));
			return;
		}
		console.log(
			`Crew Setup Dry-Run Plan (preset=${plan.options.preset}, antigravity=${plan.options.antigravityMode})`
		);
		console.log(`  Target repo: ${plan.repoTargetLabel}`);
		console.log(`  Personas:    ${plan.personasToInstall.join(', ') || '(none)'}`);
		console.log(`  Harnesses:   ${plan.harnessesToConfigure.join(', ') || '(none)'}`);
		return;
	}

	const receipt = await callCrew<CrewSetupValidationReceipt>(
		'setupInstall',
		installOpts as unknown as Record<string, unknown>,
		{ json: options.json }
	);
	if (options.json) {
		console.log(JSON.stringify(receipt, null, 2));
		return;
	}
	console.log(`Crew Setup Install: ${receipt.passed ? 'VERIFIED READY' : 'NEEDS ATTENTION'}`);
	for (const check of receipt.checks) {
		console.log(`  [${check.passed ? 'PASS' : 'FAIL'}] ${check.label}: ${check.detail}`);
	}
	if (receipt.chaosDrill) {
		console.log(`  Chaos drill: ${receipt.chaosDrill.passed ? 'BULLETPROOF' : 'FAULT'}`);
	}
}

export async function crewSetupUpdate(options: {
	harness?: string;
	allHarnesses?: boolean;
	antigravityMode?: string;
	reposDir?: string;
	dryRun?: boolean;
	json?: boolean;
}): Promise<void> {
	let agMode: 'skills' | 'agents' | undefined;
	if (options.antigravityMode !== undefined) {
		const normalized = options.antigravityMode.trim().toLowerCase();
		if (normalized !== 'skills' && normalized !== 'agents') {
			fail(
				`Invalid --antigravity-mode "${options.antigravityMode}". Use skills or agents.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		agMode = normalized;
	}

	const updateOpts: CrewSetupUpdateOptions = {
		harnesses: parseCsv(options.harness),
		allHarnesses: options.allHarnesses === true,
		...(agMode ? { antigravityMode: agMode } : {}),
		reposDir: options.reposDir ? resolveCliPath(options.reposDir) : undefined,
		dryRun: options.dryRun === true,
	};

	const receipt = await callCrew<CrewSetupValidationReceipt>(
		'setupUpdate',
		updateOpts as unknown as Record<string, unknown>,
		{ json: options.json }
	);
	if (options.json) {
		console.log(JSON.stringify(receipt, null, 2));
		return;
	}
	console.log(`Crew Setup Update: ${receipt.passed ? 'VERIFIED READY' : 'NEEDS ATTENTION'}`);
}

export async function crewSetupValidate(options: { json?: boolean }): Promise<void> {
	const receipt = await callCrew<CrewSetupValidationReceipt>(
		'setupValidate',
		{},
		{ json: options.json }
	);
	if (options.json) {
		console.log(JSON.stringify(receipt, null, 2));
		return;
	}
	console.log(`Crew Setup Validation: ${receipt.passed ? 'VERIFIED READY' : 'FAILED'}`);
	for (const check of receipt.checks) {
		console.log(`  [${check.passed ? 'PASS' : 'FAIL'}] ${check.label}: ${check.detail}`);
	}
	if (receipt.chaosDrill) {
		console.log(`  Chaos drill: ${receipt.chaosDrill.passed ? 'BULLETPROOF' : 'FAULT'}`);
	}
}

export async function crewSetupCancel(options: { json?: boolean }): Promise<void> {
	const result = await callCrew<CrewSetupCancelResult>('setupCancel', {}, { json: options.json });
	if (options.json) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}
	console.log(
		result.cancelled
			? 'Cancelled in-flight Crew setup operation.'
			: 'No active Crew setup operation to cancel.'
	);
}

export async function crewChaosDrill(options: { json?: boolean }): Promise<void> {
	const report = await callCrew<CrewChaosDrillReport>('chaosDrill', {}, { json: options.json });
	if (options.json) {
		console.log(JSON.stringify(report, null, 2));
		return;
	}
	console.log(`Chaos Drill: ${report.passed ? 'BULLETPROOF' : 'FAULT'} (${report.durationMs}ms)`);
	for (const check of report.checks) {
		console.log(`  [${check.passed ? 'PASS' : 'FAIL'}] ${check.id}: ${check.detail}`);
	}
}

export async function crewRefresh(options: CrewCommonOptions): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const status = await callCrew<CrewStatusSummary>(
		'refresh',
		{},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);
	if (options.json) {
		console.log(JSON.stringify(status, null, 2));
		return;
	}
	console.log(
		`Refreshed Crew telemetry (tasks: ${status.activeTaskCount}, hired: ${status.hiredPersonaCount}, audited VV: ${status.reconciliation.totalAuditedVv.toFixed(2)}).`
	);
}

// ---------------------------------------------------------------------------
// Commander Registration (`encoreCommand` gated on `encoreFeatures.crew`)
// ---------------------------------------------------------------------------

function addScopeOptions(cmd: Command): Command {
	return cmd
		.option('--workspace <id>', 'Scope to a specific workspace ID, agent name, or local path')
		.option('--all-workspaces', 'Include telemetry across all workspaces')
		.option('--sanitized', 'Redact workspace names/codenames with DLP verification stamp')
		.option('--json', 'Output as JSON (for scripting)');
}

/**
 * Register the entire `maestro-cli crew` command tree behind `encoreCommand()`.
 * Hidden from `--help`, `reference`, and `completions` while `encoreFeatures.crew` is off.
 */
export function registerCrewCommands(
	program: Command,
	encoreFlags: EncoreFeatureDefaults
): Command {
	const crewCmd = encoreCommand(program, 'crew', 'crew', encoreFlags).description(
		'Maestro Crew: live FlashMob UML diagrams, audited persona dossiers, spotlights, banter, and One-Click Setup'
	);

	addScopeOptions(
		crewCmd
			.command('status')
			.description('Show Crew plugin status, setup readiness, and VV totals')
			.option('--remote <peer-id>', 'Inspect read-only hosted Crew mirror status for a remote peer')
	).action((options) => crewStatus(options));

	addScopeOptions(
		crewCmd
			.command('roster')
			.description('List Crew personas with hired/benched and live engagement status')
			.option('--installed-only', 'Show only locally installed personas')
			.option('--squad <squad>', 'Filter by squad name')
	).action((options) => crewRoster(options));

	const dossierCmd = addScopeOptions(
		crewCmd
			.command('dossier [persona]')
			.description('Inspect an audited persona dossier with 5-horizon contribution spotlights')
			.option('--horizon <horizon>', 'Focus horizon: day|week|month|quarter|year|1d|1w|1m|1q|1y')
			.option('--mode <mode>', 'Window mode: rolling | calendar')
	).action((persona, options) => crewDossier(persona, options));

	addScopeOptions(
		dossierCmd
			.command('export <persona>')
			.description('Export a persona dossier to Markdown or JSON without UI dialogs')
			.requiredOption('-o, --output <path>', 'Output file path (resolved against shell cwd)')
			.option('--format <format>', 'Output format: md | json')
			.option('--horizon <horizon>', 'Focus horizon: day|week|month|quarter|year|1d|1w|1m|1q|1y')
			.option('--mode <mode>', 'Window mode: rolling | calendar')
			.option('--include-banter', 'Append non-audited banter/kudos section (INV-CREW-FUN-01)')
	).action((persona, options) => crewDossierExport(persona, { ...dossierCmd.opts(), ...options }));

	addScopeOptions(
		crewCmd
			.command('highlight <persona>')
			.description('Show or refresh 5-horizon CIS contribution spotlights for a persona')
			.option('--horizon <horizon>', 'Horizon: day|week|month|quarter|year|1d|1w|1m|1q|1y')
			.option('--mode <mode>', 'Window mode: rolling | calendar')
			.option('--refresh', 'Force recomputation of the selected horizon')
			.option('--ai', 'Request opt-in fail-closed zero-tool AI polish when refreshing')
	).action((persona, options) => crewHighlight(persona, options));

	addScopeOptions(
		crewCmd
			.command('pin-highlight <persona> <horizon> <candidate-id>')
			.description('Pin a spotlight candidate ID (or "clear" to unpin; never alters VV)')
			.option('--mode <mode>', 'Window mode: rolling | calendar')
	).action((persona, horizon, candidateId, options) =>
		crewPinHighlight(persona, horizon, candidateId, options)
	);

	addScopeOptions(
		crewCmd
			.command('tasks')
			.description('List discovered Crew / FlashMob task sessions')
			.option('--active-only', 'Show only non-completed tasks')
			.option('--limit <n>', 'Maximum tasks to return (1..200)')
	).action((options) => crewTasks(options));

	addScopeOptions(
		crewCmd
			.command('diagram <task-id>')
			.description('Project or export a task UML diagram (sequence or activity view)')
			.option('--view <view>', 'Diagram view: sequence | activity (default: activity)')
			.option('--at-step <n>', 'Replay diagram state at step index <n>')
			.option('--format <format>', 'Output format: json | mermaid | svg (default: mermaid)')
			.option('-o, --output <path>', 'Write diagram output to a file path (no dialogs)')
	).action((taskId, options) => crewDiagram(taskId, options));

	addScopeOptions(
		crewCmd.command('hire <persona>').description('Hire a Crew persona onto the active roster')
	).action((persona, options) => crewHireOrBench('hire', persona, options));

	addScopeOptions(
		crewCmd.command('bench <persona>').description('Bench a Crew persona on the active roster')
	).action((persona, options) => crewHireOrBench('bench', persona, options));

	addScopeOptions(
		crewCmd
			.command('alter-ego <persona> <variant>')
			.description('Switch a persona to one of its registered alter-egos')
	).action((persona, variant, options) => crewAlterEgo(persona, variant, options));

	addScopeOptions(
		crewCmd
			.command('nickname <persona> <name>')
			.description('Set a persona nickname (or "clear" to remove it)')
	).action((persona, name, options) => crewNickname(persona, name, options));

	addScopeOptions(
		crewCmd
			.command('kudos <persona> <note>')
			.description('Record non-VV manager kudos and optional stamp for a persona')
			.option('--stamp <stamp>', 'Optional manager stamp: mvp|needs-coffee|on-watch|promoted')
			.option('--task <id>', 'Optional task ID to link kudos for reward reinforcement')
			.option('--task-title <title>', 'Optional human-readable title of the rewarded task')
	).action((persona, note, options) => crewKudos(persona, note, options));

	addScopeOptions(
		crewCmd
			.command('banter <persona>')
			.description('Trigger an in-character playful banter interaction (INV-CREW-FUN-01)')
			.option(
				'--kind <kind>',
				'Banter kind: poke | roast | hype | pip | watercooler (default: poke, or watercooler with --message)'
			)
			.option('--target <persona>', 'Optional second persona for cross-banter')
			.option('--message <text>', 'Optional user message for interactive Watercooler banter chat')
			.option('--ai', 'Request opt-in fail-closed AI-spiced banter when enabled')
	).action((persona, options) => crewBanter(persona, options));

	addScopeOptions(
		crewCmd
			.command('watercooler')
			.description('Show recent Crew watercooler banter history')
			.option('--persona <persona>', 'Filter history to one persona')
			.option('--limit <n>', 'Maximum banter entries to display')
	).action((options) => crewWatercooler(options));

	addScopeOptions(
		crewCmd
			.command('banter-level [level]')
			.description('Get or set banter level: off | playful | unhinged-lite')
			.option('--persona <persona>', 'Target a single persona instead of the global default')
	).action((level, options) => crewBanterLevel(level, options));

	const settingsCmd = crewCmd
		.command('settings')
		.description('Read or update Maestro Crew plugin settings');

	settingsCmd
		.command('get')
		.description('Read current Crew plugin settings')
		.option('--json', 'Output as JSON (for scripting)')
		.action((options) => crewSettingsGet(options));

	settingsCmd
		.command('set <key> <value>')
		.description('Update one mutable Crew plugin setting')
		.option('--json', 'Output as JSON (for scripting)')
		.action((key, value, options) => crewSettingsSet(key, value, options));

	const setupCmd = crewCmd
		.command('setup')
		.description('Check readiness, install, update, and validate local Crew & harnesses');

	setupCmd
		.command('status')
		.description('Run a fast read-only readiness probe listing any missing Crew components')
		.option('--json', 'Output as JSON (for scripting)')
		.action((options) => crewSetupStatus(options));

	setupCmd
		.command('install')
		.description('Install CrewFlashMob, personas, and harness sync (use --dry-run to preview)')
		.option(
			'--preset <preset>',
			'Persona preset: all|founding-5|executive|build|ops|growth|custom',
			'all'
		)
		.option('--persona <csv>', 'Comma-separated persona IDs to install')
		.option('--harness <csv>', 'Comma-separated harness IDs to sync')
		.option('--all-harnesses', 'Sync all supported local harnesses')
		.option('--antigravity-mode <mode>', 'Antigravity mode: skills (1x) | agents (4x)', 'skills')
		.option('--repos-dir <path>', 'Target directory for CrewFlashMob checkout')
		.option('--dry-run', 'Preview target repos, personas, and paths without mutating disk')
		.option('--json', 'Output as JSON (for scripting)')
		.action((options) => crewSetupInstall(options));

	setupCmd
		.command('update')
		.description('Fast-forward update local CrewFlashMob checkout and re-sync harnesses')
		.option('--harness <csv>', 'Comma-separated harness IDs to re-sync')
		.option('--all-harnesses', 'Re-sync all supported local harnesses')
		.option('--antigravity-mode <mode>', 'Antigravity mode: skills (1x) | agents (4x)')
		.option('--repos-dir <path>', 'Target directory for CrewFlashMob checkout')
		.option('--dry-run', 'Preview update without mutating disk')
		.option('--json', 'Output as JSON (for scripting)')
		.action((options) => crewSetupUpdate(options));

	setupCmd
		.command('validate')
		.description('Run doctor, status, plan smoke check, and Maestro chaos-drill')
		.option('--json', 'Output as JSON (for scripting)')
		.action((options) => crewSetupValidate(options));

	setupCmd
		.command('cancel')
		.description('Cancel an in-flight Crew setup installation or update')
		.option('--json', 'Output as JSON (for scripting)')
		.action((options) => crewSetupCancel(options));

	crewCmd
		.command('chaos-drill')
		.description('Run the ephemeral adversarial security self-test against the Crew pipeline')
		.option('--json', 'Output as JSON (for scripting)')
		.action((options) => crewChaosDrill(options));

	addScopeOptions(
		crewCmd
			.command('refresh')
			.description('Force a fresh Crew snapshot across ledger, workspaces, and Maestro stats')
	).action((options) => crewRefresh(options));

	// Phase 6 Operational Control Loop & Watchdog Parity Verbs (CP-07-03)
	addScopeOptions(
		crewCmd
			.command('draft')
			.description(
				'Compute a pre-flight squad draft, relative token weight, and [CREW-DRAFT] preamble'
			)
			.option(
				'--preset <id>',
				'Squad preset: auto|founding-5|core-build|fast-spike|security-red-team|ops|growth|all|custom'
			)
			.option('--personas <csv>', 'Comma-separated persona slugs (1..8)')
			.option(
				'--verify <mode>',
				'Verification mode: none|single_verifier|cross_family_verifier|full_3_gate_flashmob'
			)
			.option('--waves <n>', 'Expected wave count (1..5)')
			.option('--autonomy <level>', 'Autonomy level: autopilot|critical-only|strategic|boardroom')
			.option('--mode <mode>', 'Target mode: composer | autorun', 'composer')
	).action((options) => crewDraft(options));

	const pushbackCmd = crewCmd
		.command('pushback')
		.description('List and resolve [CREW-PUSHBACK] decision cards (SafeGate hard-blocks locked)');

	addScopeOptions(
		pushbackCmd
			.command('list')
			.description('List open (or all) Crew pushback decision cards')
			.option('--include-resolved', 'Include previously resolved pushbacks')
	).action((options) => crewPushbackList(options));

	addScopeOptions(
		pushbackCmd
			.command('approve <id>')
			.description('Approve a Crew pushback decision card')
			.option('--persona <slug>', 'Persona slug that raised the pushback')
			.option('--reason <text>', 'Optional approval note (<= 500 chars)')
	).action((id, options) => crewPushbackResolve('approve', id, options));

	addScopeOptions(
		pushbackCmd
			.command('override <id>')
			.description('Override a non-SafeGate pushback decision card (requires --reason)')
			.requiredOption('--reason <text>', 'Mandatory override rationale (<= 500 chars)')
			.option('--persona <slug>', 'Persona slug that raised the pushback')
	).action((id, options) => crewPushbackResolve('override', id, options));

	addScopeOptions(
		pushbackCmd
			.command('guidance <id>')
			.description('Provide human guidance for a Crew pushback decision card (requires --reason)')
			.requiredOption('--reason <text>', 'Mandatory guidance text (<= 500 chars)')
			.option('--persona <slug>', 'Persona slug that raised the pushback')
	).action((id, options) => crewPushbackResolve('guidance', id, options));

	const postureCmd = crewCmd
		.command('posture')
		.description('Inspect or update editable Crew Rigor & Autonomy posture overrides');

	addScopeOptions(
		postureCmd
			.command('get')
			.description('Read effective workspace Rigor & Autonomy posture')
			.option('--persona <slug>', 'Inspect overrides including a specific persona')
	).action((options) => crewPostureGet(options));

	addScopeOptions(
		postureCmd
			.command('set')
			.description('Persist workspace or per-persona Rigor/Autonomy overrides in Maestro cache')
			.option('--rigor <level>', 'Rigor level: off | lite | full | paranoid')
			.option(
				'--autonomy <level>',
				'Autonomy level: autopilot | critical-only | strategic | boardroom'
			)
			.option('--persona <slug>', 'Scope rigor override to one persona')
			.option('--clear', 'Clear override and inherit default posture')
	).action((options) => crewPostureSet(options));

	addScopeOptions(
		crewCmd
			.command('meter')
			.description('Show live [crew-meter] token burn projections and Watchdog alerts')
			.option('--watch', 'Stream periodic meter snapshots until interrupted')
			.option('--interval <ms>', 'Polling interval in ms when --watch is set (default: 2000)')
			.option('--persona <slug>', 'Filter meters and alerts to one persona')
			.option('--include-acknowledged', 'Include acknowledged Watchdog alerts')
	).action((options) => crewMeter(options));

	const watchdogCmd = crewCmd
		.command('watchdog')
		.description('Manage Crew anomaly Watchdog alerts');

	addScopeOptions(
		watchdogCmd
			.command('ack <alert-id>')
			.description('Acknowledge/snooze a Watchdog alert for the rest of its active run')
			.option('--persona <slug>', 'Optional persona slug associated with the alert')
			.option('--run <key>', 'Optional run or slice key associated with the alert')
	).action((alertId, options) => crewWatchdogAck(alertId, options));

	const federationCmd = crewCmd
		.command('federation')
		.description('Inspect read-only hosted Crew mirrors across federated SSH peers');

	federationCmd
		.command('peers')
		.description('List federated remote peers with hosted Crew mirror status')
		.option('--json', 'Output as JSON (for scripting)')
		.action((options) => crewFederationPeers(options));

	// Phase 7 Local Analytics, Diff Attribution & Trophy Case Parity Verbs (CP-08-03)
	addScopeOptions(
		crewCmd
			.command('diff-attribution')
			.description('Resolve per-file Crew attribution for a git diff (<= 200 files)')
			.option('--ref <rev>', 'Git ref or commit range to inspect')
			.option('--files <csv>', 'Comma-separated repo-relative file paths to attribute')
	).action((options) => crewDiffAttribution(options));

	const analyticsCmd = crewCmd
		.command('analytics')
		.description('$0 local Crew analytics (Cost-to-VV Quadrant & Team Chemistry Matrix)');

	addScopeOptions(
		analyticsCmd
			.command('quadrant')
			.description('Compute the Cost-to-VV Efficiency Quadrant scatter report')
			.option('--horizon <horizon>', 'Horizon: 1w | 1m | 1q | 1y | all', '1m')
			.option('--mode <mode>', 'Window mode: rolling | calendar', 'rolling')
			.option('--enclave <id>', 'Restrict query to a specific regulated enclave compartment')
	).action((options) => crewAnalyticsQuadrant(options));

	addScopeOptions(
		analyticsCmd
			.command('chemistry')
			.description('Compute the Writer x Verifier Team Chemistry & Friction Matrix')
			.option('--horizon <horizon>', 'Horizon: 1w | 1m | 1q | 1y | all', '1m')
			.option('--mode <mode>', 'Window mode: rolling | calendar', 'rolling')
			.option('--enclave <id>', 'Restrict query to a specific regulated enclave compartment')
	).action((options) => crewAnalyticsChemistry(options));

	addScopeOptions(
		crewCmd
			.command('trophies <persona>')
			.description('Show the 5 canonical receipt-backed personal milestones for a persona')
			.option('--enclave <id>', 'Restrict query to a specific regulated enclave compartment')
	).action((persona, options) => crewTrophies(persona, options));

	// Phase 8 Workflow Reuse & Sanitized Executive Exports Parity Verbs (CP-09-02)
	addScopeOptions(
		crewCmd
			.command('standup')
			.description('Generate a $0 deterministic Shift Handoff / Crew Standup digest')
			.option('--days <n>', 'Lookback window in days (1-30, default: 7)')
			.option('--ai-polish', 'Opt-in fail-closed zero-tool AI polish (requires noToolsArgs)')
			.option('--enclave <id>', 'Restrict query to a specific regulated enclave compartment')
	).action((options) => crewStandup(options));

	addScopeOptions(
		crewCmd
			.command('export-playbook <task-id>')
			.description(
				'Export a completed passing Crew DAG as a Draft Auto Run Markdown playbook (never auto-runs)'
			)
			.option('--output <path>', 'Output file path (resolved via resolveCliPath)')
			.option('--name <name>', 'Optional Draft playbook display name')
			.option('--dry-run', 'Preview generated playbook files without writing to disk')
	).action((taskId, options) => crewExportPlaybook(taskId, options));

	const exportCmd = crewCmd
		.command('export')
		.description('Export sanitized Crew Executive Impact Reviews and Yearbook Cards');

	addScopeOptions(
		exportCmd
			.command('review')
			.description('Export a strictly audited Executive Impact Review (md or json)')
			.option('--horizon <horizon>', 'Horizon: 1w | 1m | 1q | 1y', '1q')
			.option('--format <format>', 'Output format: md | json', 'md')
			.option('--mode <mode>', 'Window mode: rolling | calendar', 'rolling')
			.option('--output <path>', 'Output file path (resolved via resolveCliPath)')
			.option('--enclave <id>', 'Restrict query to a specific regulated enclave compartment')
	).action((options) => crewExportReview(options));

	exportCmd
		.command('yearbook')
		.description('Export a Crew Yearbook Card (md, svg, or json; defaults to --sanitized)')
		.option('--horizon <horizon>', 'Horizon: 1w | 1m | 1q | 1y', '1q')
		.option('--format <format>', 'Output format: md | svg | json', 'md')
		.option('--mode <mode>', 'Window mode: rolling | calendar', 'rolling')
		.option('--output <path>', 'Output file path (resolved via resolveCliPath)')
		.option(
			'--sanitized',
			'Redact project names, IDs, and secrets with REDACTION VERIFIED (default)'
		)
		.option('--unsanitized', 'Include raw workspace/effort names for internal local review')
		.option('--no-blooper', 'Omit the Watercooler Non-VV Blooper Award section')
		.option('--theme <polarity>', 'SVG theme polarity: dark | light', 'dark')
		.option('--workspace <id>', 'Scope to a specific workspace ID, agent name, or local path')
		.option('--all-workspaces', 'Include telemetry across all workspaces')
		.option('--enclave <id>', 'Restrict query to a specific regulated enclave compartment')
		.option('--json', 'Output structured JSON receipt to stdout')
		.action((options) => crewExportYearbook(options));

	// Phase 9 Tier-0 Community Persona Flavor Packs (CP-10-01)
	const packsCmd = crewCmd
		.command('packs')
		.description('List and manage explicit opt-in for Tier-0 Crew persona flavor packs');

	packsCmd
		.command('list')
		.description(
			'List installed Tier-0 Crew persona flavor packs with provenance and opt-in status'
		)
		.option('--json', 'Output structured JSON')
		.action((options) => crewPacksList(options));

	packsCmd
		.command('opt-in <pack-id>')
		.description('Explicitly opt in a Tier-0 community Crew persona flavor pack')
		.option('--json', 'Output structured JSON')
		.action((packId: string, options) => crewPackOptIn(packId, options));

	packsCmd
		.command('opt-out <pack-id>')
		.description('Opt out a Tier-0 community Crew persona flavor pack')
		.option('--json', 'Output structured JSON')
		.action((packId: string, options) => crewPackOptOut(packId, options));

	// Model Efficacy Analytics & Harness Profile Overrides (CREW-ME-02)
	const modelsCmd = crewCmd
		.command('models')
		.description('Inspect $0 local Model Efficacy analytics and manage harness profile overrides');

	addScopeOptions(
		modelsCmd
			.command('summary', { isDefault: true })
			.description(
				'Show per-model Strengths, Weaknesses, Verified Pass %, Median Speed, Cost/Pass & Tuning'
			)
			.option('--lens <lens>', 'Grouping lens: domain | taskShape', 'domain')
			.option('--horizon <horizon>', 'Horizon: 1w | 1m | 1q | 1y | all', 'all')
			.option('--split-versions', 'Split rows by model version instead of grouping versions')
			.option('--enclave <id>', 'Restrict query to a specific regulated enclave compartment')
	).action((options) => crewModelsSummary(options));

	modelsCmd
		.command('profile-set <model-key>')
		.description(
			'Atomically update a harness tuning override in $CREW_CONFIG_DIR/model-profiles.json'
		)
		.option('--prompt-weight <weight>', `Prompt weight: ${CREW_MODEL_PROMPT_WEIGHTS.join(' | ')}`)
		.option('--prefer-single-below <n>', 'Prefer single-agent below slice count (integer 0..12)')
		.option(
			'--board-ceremony <mode>',
			`Board ceremony mode: ${CREW_MODEL_BOARD_CEREMONIES.join(' | ')}`
		)
		.option('--mcp-tools <mode>', `MCP tool mode: ${CREW_MODEL_MCP_MODES.join(' | ')}`)
		.option('--verifier-ratio <n>', 'Verifier-to-worker ratio (integer 1..8)')
		.option(
			'--preferred-verifier <provider>',
			`Preferred verifier provider: ${CREW_MODEL_VERIFIER_PROVIDERS.join(' | ')}`
		)
		.option('--max-slices <n>', 'Max slices per wave (integer 1..16)')
		.option('--effort <level>', `Reasoning effort: ${CREW_MODEL_EFFORTS.join(' | ')} | none`)
		.option('--custom-guidance <text>', 'Optional custom guidance note (<= 240 chars)')
		.option('--json', 'Output structured JSON')
		.action((modelKey: string, options) => crewModelsProfileSet(modelKey, options));

	modelsCmd
		.command('profile-reset <model-key>')
		.description(
			'Atomically remove a custom harness tuning override from $CREW_CONFIG_DIR/model-profiles.json'
		)
		.option('--json', 'Output structured JSON')
		.action((modelKey: string, options) => crewModelsProfileReset(modelKey, options));

	return crewCmd;
}

// ---------------------------------------------------------------------------
// Phase 6 Control Loop & Watchdog Command Handlers (CP-07-03)
// ---------------------------------------------------------------------------

export async function crewDraft(
	options: CrewCommonOptions & {
		preset?: string;
		personas?: string;
		verify?: string;
		waves?: string;
		autonomy?: string;
		mode?: string;
	}
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	let presetId: CrewSquadDraftPreset | undefined;
	if (options.preset) {
		const raw = options.preset.trim().toLowerCase();
		if (!isCrewSquadDraftPreset(raw)) {
			fail(
				`Invalid --preset "${options.preset}". Use auto, founding-5, core-build, fast-spike, security-red-team, ops, growth, all, or custom.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		presetId = raw;
	}

	const personas = options.personas
		? options.personas
				.split(',')
				.map((s) => s.trim().toLowerCase())
				.filter(Boolean)
		: undefined;

	let autonomy: CrewPostureAutonomyLevel | undefined;
	if (options.autonomy) {
		const raw = options.autonomy.trim().toLowerCase().replace(/_/g, '-');
		if (!isCrewPostureAutonomyLevel(raw)) {
			fail(
				`Invalid --autonomy "${options.autonomy}". Use autopilot, critical-only, strategic, or boardroom.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		autonomy = raw;
	}

	const waves = parsePositiveInt(options.waves, '--waves', options, 1);
	const targetMode = options.mode === 'autorun' ? 'autorun' : 'composer';

	const draft = await callCrew<CrewSquadDraft>(
		'draftSquad',
		{
			...(presetId ? { presetId } : {}),
			...(personas ? { personas } : {}),
			...(options.verify ? { verificationMode: options.verify as CrewSquadVerificationMode } : {}),
			...(waves !== undefined ? { expectedWaves: waves } : {}),
			...(autonomy ? { autonomy } : {}),
			targetMode,
			...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(draft, null, 2));
		return;
	}

	const rosterSummary =
		draft.presetId === 'auto' && draft.personas.length === 0
			? 'auto (Crew analyzes prompt & picks minimal team)'
			: draft.personas.join(', ');
	console.log(
		`Squad Draft (${draft.presetId}): ${rosterSummary} | ${draft.weightEstimate.label}: ~${draft.weightEstimate.relativeWeight.toFixed(1)}x (${draft.weightEstimate.weightTier}, ${draft.weightEstimate.confidence})`
	);
	if (draft.weightEstimate.historicalCostBandNote) {
		console.log(draft.weightEstimate.historicalCostBandNote);
	}
	console.log('\nPreamble:');
	console.log(draft.preamble);
}

export async function crewPushbackList(
	options: CrewCommonOptions & { includeResolved?: boolean }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const items = await callCrew<CrewPushbackItem[]>(
		'pushbackList',
		{
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			includeResolved: options.includeResolved === true,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(items, null, 2));
		return;
	}

	if (items.length === 0) {
		console.log('No Crew pushbacks found.');
		return;
	}

	const rows = items.map((item) => [
		item.pushbackId,
		item.personaId,
		item.safeGateHardBlock ? `${item.severity} (SafeGate)` : item.severity,
		item.status,
		item.askSummary.slice(0, 80),
	]);
	console.log(
		formatTextTable(['ID', 'Persona', 'Severity', 'Status', 'Summary'], rows, {
			maxWidth: terminalWidth(),
		})
	);
}

export async function crewPushbackResolve(
	action: CrewPushbackAction,
	id: string,
	options: CrewCommonOptions & { persona?: string; reason?: string }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const reason = options.reason?.trim();
	if ((action === 'override' || action === 'guidance') && !reason) {
		fail(
			`${action === 'override' ? 'Override' : 'Guidance'} requires a non-empty --reason explanation.`,
			options,
			ExitCode.InvalidUsage
		);
	}

	const receipt = await callCrew<CrewPushbackReceipt>(
		'pushbackResolve',
		{
			pushbackId: id.trim(),
			action,
			expectedStatus: 'open',
			...(reason ? { reason } : {}),
			...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
			...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (!receipt.ok) {
		fail(
			receipt.error || `Pushback ${action} failed (${receipt.errorCode ?? 'ERROR'})`,
			options,
			ExitCode.GeneralError,
			{ ...(receipt.errorCode ? { code: receipt.errorCode } : {}) }
		);
	}

	if (options.json) {
		console.log(JSON.stringify(receipt, null, 2));
		return;
	}

	console.log(
		`Pushback ${receipt.pushbackId} ${receipt.status} (persisted to ${receipt.persistedTo}${receipt.crewCliSynced ? ', synced via crew CLI' : ', local journal'}).`
	);
}

export async function crewPostureGet(
	options: CrewCommonOptions & { persona?: string }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const posture = await callCrew<CrewPostureConfig>(
		'postureGet',
		{
			...(ws.workspaceHash ? { workspaceId: ws.workspaceHash } : {}),
			...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(posture, null, 2));
		return;
	}

	console.log(
		`Crew Posture (${posture.workspaceId}): rigor=${posture.rigor} | autonomy=${posture.autonomy} | source=${posture.source} (${posture.persistenceTarget})`
	);
	const overrides = Object.entries(posture.personaRigorOverrides);
	if (overrides.length > 0) {
		console.log(
			`Per-persona rigor overrides: ${overrides.map(([p, r]) => `${p}=${r}`).join(', ')}`
		);
	}
}

export async function crewPostureSet(
	options: CrewCommonOptions & {
		rigor?: string;
		autonomy?: string;
		persona?: string;
		clear?: boolean;
	}
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	let rigor: CrewRigorLevel | undefined;
	if (options.rigor !== undefined) {
		const raw = options.rigor.trim().toLowerCase();
		if (!isCrewRigorLevel(raw)) {
			fail(
				`Invalid --rigor "${options.rigor}". Use off, lite, full, or paranoid.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		rigor = raw;
	}

	let autonomy: CrewPostureAutonomyLevel | undefined;
	if (options.autonomy !== undefined) {
		const raw = options.autonomy.trim().toLowerCase().replace(/_/g, '-');
		if (!isCrewPostureAutonomyLevel(raw)) {
			fail(
				`Invalid --autonomy "${options.autonomy}". Use autopilot, critical-only, strategic, or boardroom.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		autonomy = normalizeCrewPostureAutonomy(raw);
	}

	if (!options.clear && rigor === undefined && autonomy === undefined) {
		fail(
			'Specify --rigor <level>, --autonomy <level>, or --clear.',
			options,
			ExitCode.InvalidUsage
		);
	}

	const action: CrewWsCommandAction =
		rigor !== undefined && autonomy === undefined
			? 'rigorSet'
			: autonomy !== undefined && rigor === undefined
				? 'autonomySet'
				: 'postureSet';

	const updated = await callCrew<CrewPostureConfig>(
		action,
		{
			...(ws.workspaceHash ? { workspaceId: ws.workspaceHash } : {}),
			...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
			...(rigor !== undefined ? { rigor } : {}),
			...(autonomy !== undefined ? { autonomy } : {}),
			...(options.clear ? { clearOverride: true } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(updated, null, 2));
		return;
	}

	console.log(
		`Updated Crew Posture (${updated.workspaceId}): rigor=${updated.rigor} | autonomy=${updated.autonomy} (${updated.persistenceTarget}).`
	);
}

export async function crewMeter(
	options: CrewCommonOptions & {
		watch?: boolean;
		interval?: string;
		persona?: string;
		includeAcknowledged?: boolean;
		maxIterations?: number;
	}
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const intervalMs = parsePositiveInt(options.interval, '--interval', options, 250) ?? 2000;

	const renderOnce = async (): Promise<void> => {
		const snapshot = await callCrew<CrewMeterSnapshot>(
			'meterGet',
			{
				workspaceId: ws.workspaceHash,
				workspaceScope: ws.workspaceScope,
				...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
				includeAcknowledged: options.includeAcknowledged === true,
			},
			{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
		);

		if (options.json) {
			console.log(JSON.stringify(snapshot, null, 2));
			return;
		}

		if (snapshot.meters.length === 0 && snapshot.alerts.length === 0) {
			console.log('No active [crew-meter] streams or Watchdog alerts.');
			return;
		}

		if (snapshot.meters.length > 0) {
			const rows = snapshot.meters.map((m) => [
				m.personaId,
				m.runOrSliceKey,
				String(m.kTurns),
				m.observedBillableTokens.toLocaleString(),
				m.billableTokensPerMin !== null ? `${m.billableTokensPerMin}/m` : 'warming',
				m.estimatedCostUsd !== null ? `$${m.estimatedCostUsd.toFixed(2)}` : 'Unpriced model',
			]);
			console.log(
				formatTextTable(
					['Persona', 'Run / Slice', 'Turns', 'Billable Tok', 'Burn Rate', 'Projected +3T'],
					rows,
					{ maxWidth: terminalWidth() }
				)
			);
		}

		if (snapshot.alerts.length > 0) {
			console.log('\nActive Watchdog Alerts:');
			for (const alert of snapshot.alerts) {
				const reason = alert.invLlm07Reason ?? alert.triggeredRules.join(', ');
				console.log(
					`- [${alert.severity.toUpperCase()}] ${alert.personaId} (${alert.runOrSliceKey}): ${reason}`
				);
			}
		}
	};

	await renderOnce();

	if (options.watch) {
		const maxLoops = options.maxIterations ?? Number.POSITIVE_INFINITY;
		let count = 1;
		while (count < maxLoops) {
			await new Promise<void>((resolve) => setTimeout(resolve, intervalMs));
			await renderOnce();
			count += 1;
		}
	}
}

export async function crewWatchdogAck(
	alertId: string,
	options: CrewCommonOptions & { persona?: string; run?: string }
): Promise<void> {
	const trimmed = alertId.trim();
	if (!trimmed) {
		fail('An alert-id argument is required.', options, ExitCode.InvalidUsage);
	}
	const ws = resolveWorkspaceFilter(options);
	const result = await callCrew<CrewWatchdogAckResult>(
		'watchdogAck',
		{
			alertId: trimmed,
			...(options.run ? { runOrSliceKey: options.run.trim() } : {}),
			...(options.persona ? { personaId: options.persona.trim().toLowerCase() } : {}),
			...(ws.workspaceHash ? { workspaceId: ws.workspaceHash } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(result, null, 2));
		return;
	}

	console.log(
		result.acknowledged
			? `Acknowledged Watchdog alert ${result.alertId}.`
			: `Watchdog alert ${result.alertId} was not found or already acknowledged.`
	);
}

export async function crewFederationPeers(options: { json?: boolean }): Promise<void> {
	const peers = await callCrew<CrewFederationPeerSummary[]>(
		'federationPeers',
		{},
		{ json: options.json }
	);
	if (options.json) {
		console.log(JSON.stringify(peers, null, 2));
		return;
	}
	if (peers.length === 0) {
		console.log('No federated Crew peers configured.');
		return;
	}
	const rows = peers.map((p) => [
		p.peerId,
		p.hostLabel,
		`${p.connectionState}${p.stale ? ' (stale)' : ''}${p.offline ? ' (offline)' : ''}`,
		p.latencyMs !== null ? `${p.latencyMs}ms` : '--',
		String(p.activeTaskCount),
		String(p.alertCount),
	]);
	console.log(
		formatTextTable(['Peer ID', 'Host', 'State', 'Latency', 'Tasks', 'Alerts'], rows, {
			maxWidth: terminalWidth(),
		})
	);
}

// ---------------------------------------------------------------------------
// Phase 7 Local Analytics, Diff Attribution & Trophy Handlers (CP-08-03)
// ---------------------------------------------------------------------------

function normalizeAnalyticsHorizon(
	raw: string | undefined,
	options: { json?: boolean }
): CrewAnalyticsHorizon {
	if (!raw) return '1m';
	const key = raw.trim().toLowerCase();
	const mapped = ANALYTICS_HORIZON_ALIASES[key];
	if (!mapped) {
		fail(`Invalid --horizon "${raw}". Use 1w, 1m, 1q, 1y, or all.`, options, ExitCode.InvalidUsage);
	}
	return mapped;
}

function normalizeAnalyticsWindowMode(
	raw: string | undefined,
	options: { json?: boolean }
): CrewWindowMode {
	if (!raw) return 'rolling';
	const key = raw.trim().toLowerCase();
	if (key !== 'rolling' && key !== 'calendar') {
		fail(`Invalid --mode "${raw}". Use rolling or calendar.`, options, ExitCode.InvalidUsage);
	}
	return key;
}

export async function crewDiffAttribution(
	options: CrewCommonOptions & { ref?: string; files?: string }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const files = parseCsv(options.files);
	const map = await callCrew<CrewDiffAttributionMap>(
		'diffAttribution',
		{
			...(ws.workspaceHash ? { workspaceHash: ws.workspaceHash } : {}),
			...(ws.explicitWorkspaceRoot ? { cwd: ws.explicitWorkspaceRoot } : {}),
			...(options.ref ? { ref: options.ref.trim() } : {}),
			...(files ? { files } : {}),
			sanitized: options.sanitized === true,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(map, null, 2));
		return;
	}

	const entries = Object.values(map.files);
	if (entries.length === 0) {
		console.log('No diff files found for Crew attribution.');
		return;
	}

	const rows = entries.map((f) => [
		f.relPath,
		f.provenance,
		f.authorPersonaId ?? '-',
		f.verifierPersonaId ?? '-',
		f.receiptRef ?? '-',
	]);
	console.log(
		formatTextTable(['File', 'Provenance', 'Author', 'Verifier', 'Receipt'], rows, {
			maxWidth: terminalWidth(),
		})
	);
	if (map.truncatedCount > 0) {
		console.log(`Note: ${map.truncatedCount} additional files omitted (cap: ${map.fileCap}).`);
	}
}

export async function crewAnalyticsQuadrant(
	options: CrewCommonOptions & { horizon?: string; mode?: string; enclave?: string }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const horizon = normalizeAnalyticsHorizon(options.horizon, options);
	const windowMode = normalizeAnalyticsWindowMode(options.mode, options);

	const report = await callCrew<CrewQuadrantReport>(
		'analyticsQuadrant',
		{
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			allWorkspaces: options.allWorkspaces === true,
			...(options.enclave ? { enclaveId: options.enclave.trim() } : {}),
			horizon,
			windowMode,
			sanitized: options.sanitized === true,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(report, null, 2));
		return;
	}

	console.log(
		`Crew Cost-to-VV Quadrant (${report.scope.horizon}, ${report.xAxisMode}, threshold=${report.thresholdMode})`
	);
	if (report.scope.enclaveIsolationNotice) {
		console.log(`Scope: ${report.scope.enclaveIsolationNotice}`);
	}

	if (report.points.length === 0) {
		console.log(
			`No personas meet the n >= 5 verified run threshold yet (${report.lowSampleBench.length} on Low-Sample Bench).`
		);
		return;
	}

	const rows = report.points.map((p) => [
		p.displayName,
		p.archetype,
		String(p.nEvaluated),
		p.xValue.toFixed(2),
		`${p.firstPassGateRatePct.toFixed(1)}%`,
		p.totalAuditedVv.toFixed(1),
	]);
	console.log(
		formatTextTable(
			['Persona', 'Archetype', 'Runs (n)', 'X Yield', '1st-Pass', 'Audited VV'],
			rows,
			{
				maxWidth: terminalWidth(),
			}
		)
	);
	if (report.lowSampleBench.length > 0) {
		console.log(
			`Low-Sample Bench (n < 5): ${report.lowSampleBench.map((b) => `${b.personaId}(${b.nEvaluated})`).join(', ')}`
		);
	}
}

export async function crewAnalyticsChemistry(
	options: CrewCommonOptions & { horizon?: string; mode?: string; enclave?: string }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const horizon = normalizeAnalyticsHorizon(options.horizon, options);
	const windowMode = normalizeAnalyticsWindowMode(options.mode, options);

	const report = await callCrew<CrewChemistryReport>(
		'analyticsChemistry',
		{
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			allWorkspaces: options.allWorkspaces === true,
			...(options.enclave ? { enclaveId: options.enclave.trim() } : {}),
			horizon,
			windowMode,
			sanitized: options.sanitized === true,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(report, null, 2));
		return;
	}

	console.log(
		`Crew Chemistry Matrix (${report.scope.horizon}, ${report.cells.length} directed pairs)`
	);
	if (report.scope.enclaveIsolationNotice) {
		console.log(`Scope: ${report.scope.enclaveIsolationNotice}`);
	}

	if (report.cells.length === 0) {
		console.log('No directed Writer x Verifier pairs recorded in this window.');
		return;
	}

	const rows = report.cells.map((c) => [
		`${c.writerPersonaId} -> ${c.verifierPersonaId}`,
		String(c.sharedSlices),
		c.pairFirstPassRatePct !== null ? `${c.pairFirstPassRatePct.toFixed(1)}%` : 'n/a',
		c.combinedCostPerAcceptedSliceUsd !== null
			? `$${c.combinedCostPerAcceptedSliceUsd.toFixed(2)}`
			: 'n/a',
		c.rubberStampBadge ?? c.sampleTier,
	]);
	console.log(
		formatTextTable(['Writer -> Verifier', 'Slices', '1st-Pass', 'Cost/Slice', 'Signal'], rows, {
			maxWidth: terminalWidth(),
		})
	);
	if (report.bestDuo) {
		console.log(
			`Best Duo: ${report.bestDuo.writerPersonaId} -> ${report.bestDuo.verifierPersonaId} (${report.bestDuo.reason})`
		);
	}
}

export async function crewTrophies(
	persona: string,
	options: CrewCommonOptions & { enclave?: string }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const trophyCase = await callCrew<CrewTrophyCase>(
		'trophies',
		{
			personaId: persona.trim().toLowerCase(),
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			allWorkspaces: options.allWorkspaces === true,
			...(options.enclave ? { enclaveId: options.enclave.trim() } : {}),
			sanitized: options.sanitized === true,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(trophyCase, null, 2));
		return;
	}

	console.log(
		`Crew Trophy Case for ${trophyCase.personaId} (${trophyCase.unlockedCount}/${trophyCase.totalCount} unlocked)`
	);
	const rows = trophyCase.trophies.map((t) => [
		t.title,
		t.unlocked ? 'UNLOCKED' : `${Math.round(t.progressPct)}%`,
		t.summaryLine,
		String(t.proofIds.length),
	]);
	console.log(
		formatTextTable(['Milestone', 'Status', 'Evidence', 'Receipts'], rows, {
			maxWidth: terminalWidth(),
		})
	);
}

// ---------------------------------------------------------------------------
// Phase 8 Workflow Reuse & Sanitized Executive Export Handlers (CP-09-02)
// ---------------------------------------------------------------------------

function normalizeYearbookHorizon(
	raw: string | undefined,
	options: { json?: boolean }
): CrewYearbookHorizon {
	const value = (raw ?? '1q').trim().toLowerCase();
	if ((CREW_YEARBOOK_HORIZONS as readonly string[]).includes(value)) {
		return value as CrewYearbookHorizon;
	}
	fail(
		`Invalid --horizon "${raw}". Use one of: ${CREW_YEARBOOK_HORIZONS.join(', ')}.`,
		options,
		ExitCode.InvalidUsage
	);
}

export async function crewStandup(
	options: CrewCommonOptions & { days?: string; aiPolish?: boolean; enclave?: string }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	let days: number | undefined;
	if (options.days !== undefined) {
		const parsed = Number.parseInt(options.days, 10);
		if (!Number.isFinite(parsed) || parsed < 1 || parsed > 30) {
			fail(
				'Invalid --days value. Must be an integer between 1 and 30.',
				options,
				ExitCode.InvalidUsage
			);
		}
		days = parsed;
	}

	const digest = await callCrew<CrewStandupDigest>(
		'standupDigest',
		{
			...(days !== undefined ? { days } : {}),
			aiPolish: options.aiPolish === true,
			sanitized: options.sanitized === true,
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			allWorkspaces: options.allWorkspaces === true,
			...(options.enclave ? { enclaveId: options.enclave.trim() } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(digest, null, 2));
		return;
	}

	console.log(digest.markdown.trimEnd());
	if (digest.aiFallbackReason) {
		console.log(`\nNote: ${digest.aiFallbackReason}`);
	}
}

export async function crewExportPlaybook(
	taskId: string,
	options: CrewCommonOptions & { output?: string; name?: string; dryRun?: boolean }
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const resolvedOutput = options.output ? resolveCliPath(options.output) : undefined;
	const receipt = await callCrew<CrewPlaybookExportReceipt>(
		'exportPlaybook',
		{
			taskId: taskId.trim(),
			...(resolvedOutput ? { outputPath: resolvedOutput } : {}),
			...(options.name ? { playbookName: options.name.trim() } : {}),
			dryRun: options.dryRun === true,
			sanitized: options.sanitized === true,
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (!receipt.ok) {
		fail(receipt.error ?? 'Failed to export Crew DAG playbook', options, ExitCode.GeneralError);
	}

	if (options.json) {
		console.log(JSON.stringify(receipt, null, 2));
		return;
	}

	console.log(
		`Draft Playbook "${receipt.playbookName}" (${receipt.totalTasks} tasks across ${receipt.writtenFiles.length} file${receipt.writtenFiles.length === 1 ? '' : 's'})`
	);
	console.log(`Notice: ${receipt.untrustedBanner} (Draft only - never auto-run).`);
	if (resolvedOutput) {
		console.log(`Output: ${resolvedOutput}${receipt.dryRun ? ' (dry-run, not written)' : ''}`);
	} else {
		for (const file of receipt.writtenFiles) {
			console.log(
				`\n--- ${file.relativePath} (${file.taskCount} tasks) ---\n${file.previewMarkdown}`
			);
		}
	}
}

export async function crewExportReview(
	options: CrewCommonOptions & {
		horizon?: string;
		format?: string;
		mode?: string;
		output?: string;
		enclave?: string;
	}
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const horizon = normalizeYearbookHorizon(options.horizon, options);
	const windowMode = normalizeAnalyticsWindowMode(options.mode, options);
	const formatRaw = (options.format ?? 'md').trim().toLowerCase();
	if (!(CREW_REVIEW_EXPORT_FORMATS as readonly string[]).includes(formatRaw)) {
		fail(
			`Invalid --format "${options.format}". Use one of: ${CREW_REVIEW_EXPORT_FORMATS.join(', ')}.`,
			options,
			ExitCode.InvalidUsage
		);
	}
	const format = formatRaw as CrewExecutiveReviewFormat;

	const review = await callCrew<CrewExecutiveReview>(
		'exportReview',
		{
			horizon,
			windowMode,
			format,
			sanitized: options.sanitized === true,
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			allWorkspaces: options.allWorkspaces === true,
			...(options.enclave ? { enclaveId: options.enclave.trim() } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	let outputPath: string | null = null;
	if (options.output) {
		outputPath = resolveCliPath(options.output);
		fs.mkdirSync(path.dirname(outputPath), { recursive: true });
		fs.writeFileSync(outputPath, review.renderedContent, 'utf-8');
	}

	if (options.json) {
		console.log(JSON.stringify(outputPath ? { ...review, outputPath } : review, null, 2));
		return;
	}

	if (outputPath) {
		console.log(
			`Wrote Crew Executive Impact Review (${review.horizon}, ${review.format}) to ${outputPath}`
		);
		return;
	}

	console.log(review.renderedContent.trimEnd());
}

export async function crewExportYearbook(
	options: CrewCommonOptions & {
		horizon?: string;
		format?: string;
		mode?: string;
		output?: string;
		unsanitized?: boolean;
		blooper?: boolean;
		theme?: string;
		enclave?: string;
	}
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const horizon = normalizeYearbookHorizon(options.horizon, options);
	const windowMode = normalizeAnalyticsWindowMode(options.mode, options);
	const formatRaw = (options.format ?? 'md').trim().toLowerCase();
	if (!(CREW_YEARBOOK_EXPORT_FORMATS as readonly string[]).includes(formatRaw)) {
		fail(
			`Invalid --format "${options.format}". Use one of: ${CREW_YEARBOOK_EXPORT_FORMATS.join(', ')}.`,
			options,
			ExitCode.InvalidUsage
		);
	}
	const format = formatRaw as CrewYearbookFormat;
	const themeRaw = (options.theme ?? 'dark').trim().toLowerCase();
	if (themeRaw !== 'dark' && themeRaw !== 'light') {
		fail(`Invalid --theme "${options.theme}". Use dark or light.`, options, ExitCode.InvalidUsage);
	}
	// Privacy invariant: Yearbook defaults to sanitized=true unless --unsanitized is passed.
	const sanitized = options.unsanitized === true && options.sanitized !== true ? false : true;

	const card = await callCrew<CrewYearbookCard>(
		'exportYearbook',
		{
			horizon,
			windowMode,
			format,
			sanitized,
			includeBlooper: options.blooper !== false,
			themePolarity: themeRaw,
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			allWorkspaces: options.allWorkspaces === true,
			...(options.enclave ? { enclaveId: options.enclave.trim() } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	let outputPath: string | null = null;
	if (options.output) {
		outputPath = resolveCliPath(options.output);
		fs.mkdirSync(path.dirname(outputPath), { recursive: true });
		fs.writeFileSync(outputPath, card.renderedContent, 'utf-8');
	}

	if (options.json) {
		console.log(JSON.stringify(outputPath ? { ...card, outputPath } : card, null, 2));
		return;
	}

	if (outputPath) {
		console.log(
			`Wrote Crew Yearbook (${card.horizon}, ${card.format}, sanitized=${card.sanitized}) to ${outputPath}`
		);
		return;
	}

	console.log(card.renderedContent.trimEnd());
}

// ---------------------------------------------------------------------------
// Phase 9 Tier-0 Community Persona Flavor Packs Handlers (CP-10-01)
// ---------------------------------------------------------------------------

export async function crewPacksList(options: { json?: boolean }): Promise<void> {
	const packs = await callCrew<CrewPersonaPackSummary[]>('packsList', {}, { json: options.json });
	if (options.json) {
		console.log(JSON.stringify(packs, null, 2));
		return;
	}
	if (packs.length === 0) {
		console.log('No Tier-0 Crew persona flavor packs installed.');
		return;
	}
	const rows = packs.map((p) => [
		p.packId,
		p.label,
		p.provenanceBadge,
		p.optedIn ? 'opted-in' : 'disabled',
		p.active ? 'active' : 'inactive',
		String(p.personaCount),
	]);
	console.log(
		formatTextTable(['Pack ID', 'Label', 'Provenance', 'Opt-In', 'Status', 'Personas'], rows)
	);
}

export async function crewPackOptIn(packId: string, options: { json?: boolean }): Promise<void> {
	const trimmed = packId.trim();
	if (!trimmed) {
		fail('A pack-id argument is required.', options, ExitCode.InvalidUsage);
	}
	const summary = await callCrew<CrewPersonaPackSummary>(
		'packOptIn',
		{ packId: trimmed },
		{ json: options.json }
	);
	if (options.json) {
		console.log(JSON.stringify(summary, null, 2));
		return;
	}
	console.log(
		`Opted in Crew persona pack "${summary.packId}" (${summary.provenanceBadge}, active=${summary.active}).`
	);
}

export async function crewPackOptOut(packId: string, options: { json?: boolean }): Promise<void> {
	const trimmed = packId.trim();
	if (!trimmed) {
		fail('A pack-id argument is required.', options, ExitCode.InvalidUsage);
	}
	const summary = await callCrew<CrewPersonaPackSummary>(
		'packOptOut',
		{ packId: trimmed },
		{ json: options.json }
	);
	if (options.json) {
		console.log(JSON.stringify(summary, null, 2));
		return;
	}
	console.log(
		`Opted out Crew persona pack "${summary.packId}" (${summary.provenanceBadge}, active=${summary.active}).`
	);
}

// ---------------------------------------------------------------------------
// Model Efficacy Analytics & Harness Profile Override Handlers (CREW-ME-02)
// ---------------------------------------------------------------------------

function normalizeModelEfficacyLens(
	raw: string | undefined,
	options: { json?: boolean }
): CrewModelEfficacyLens {
	if (!raw) return 'domain';
	const key = raw.trim().toLowerCase();
	if (key === 'domain') return 'domain';
	if (key === 'taskshape' || key === 'task-shape' || key === 'task_shape') return 'taskShape';
	fail(`Invalid --lens "${raw}". Use domain or taskShape.`, options, ExitCode.InvalidUsage);
}

function parseBoundedIntOption(
	raw: string | undefined,
	flag: string,
	min: number,
	max: number,
	options: { json?: boolean }
): number | undefined {
	if (raw === undefined) return undefined;
	const trimmed = String(raw).trim();
	if (!/^-?\d+$/.test(trimmed)) {
		fail(
			`Invalid ${flag} "${raw}". Expected integer ${min}..${max}.`,
			options,
			ExitCode.InvalidUsage
		);
	}
	const num = Number.parseInt(trimmed, 10);
	if (!Number.isInteger(num) || num < min || num > max) {
		fail(
			`Invalid ${flag} "${raw}". Expected integer ${min}..${max}.`,
			options,
			ExitCode.InvalidUsage
		);
	}
	return num;
}

function formatModelSpeedMs(ms: number): string {
	if (!Number.isFinite(ms) || ms <= 0) return '--';
	const sec = ms / 1000;
	return sec >= 120 ? `${(sec / 60).toFixed(1)}m` : `${Math.round(sec)}s`;
}

export async function crewModelsSummary(
	options: CrewCommonOptions & {
		lens?: string;
		horizon?: string;
		splitVersions?: boolean;
		enclave?: string;
	}
): Promise<void> {
	const ws = resolveWorkspaceFilter(options);
	const lens = normalizeModelEfficacyLens(options.lens, options);
	const horizon = normalizeAnalyticsHorizon(options.horizon ?? 'all', options);
	const groupVersions = options.splitVersions !== true;

	const report = await callCrew<CrewModelEfficacyReport>(
		'modelEfficacy',
		{
			lens,
			horizon,
			groupVersions,
			workspaceHash: ws.workspaceHash,
			workspaceScope: ws.workspaceScope,
			allWorkspaces: options.allWorkspaces === true,
			...(options.enclave ? { enclaveId: options.enclave.trim() } : {}),
		},
		{ json: options.json, explicitWorkspaceRoot: ws.explicitWorkspaceRoot }
	);

	if (options.json) {
		console.log(JSON.stringify(report, null, 2));
		return;
	}

	const headerParts = [
		report.lens,
		`horizon=${report.horizon}`,
		`scope=${report.workspaceScope}`,
		`versions=${report.groupVersions ? 'grouped' : 'split'}`,
		`runs=${report.totalRuns}`,
		...((report.liveRunCount ?? 0) > 0 ? [`live=${report.liveRunCount}`] : []),
		...((report.inProgressRunCount ?? 0) > 0 ? [`in_progress=${report.inProgressRunCount}`] : []),
		`models=${report.modelsTracked}`,
	];
	console.log(`Crew Model Efficacy (${headerParts.join(', ')})`);
	if (report.enclaveNotice) {
		console.log(`Notice: ${report.enclaveNotice}`);
	}
	if (report.byModel.length === 0) {
		console.log('No model efficacy runs recorded for this scope/horizon.');
		return;
	}

	const rows = report.byModel.map((m) => {
		const inProgressCount = m.overall.inProgressCount ?? 0;
		const isInProgressOnly = m.overall.n === 0 && inProgressCount > 0;
		const runsCell = isInProgressOnly
			? `LIVE (${inProgressCount} active)`
			: inProgressCount > 0
				? `${m.overall.n} (+${inProgressCount} active)`
				: String(m.overall.n);
		const passCell = isInProgressOnly
			? 'in progress'
			: `${Math.round(m.overall.passRate)}% (${m.overall.passes}/${m.overall.n})`;
		return [
			m.key,
			runsCell,
			passCell,
			formatModelSpeedMs(m.overall.medianMs),
			m.overall.costPerPass !== null ? `$${m.overall.costPerPass.toFixed(2)}` : '--',
			m.strengths
				.slice(0, 2)
				.map((s) => `${s.bucketShort} (${s.score})`)
				.join(', ') || '--',
			m.weaknesses
				.slice(0, 2)
				.map((w) => `${w.bucketShort} (${w.score})`)
				.join(', ') || '--',
		];
	});

	console.log(
		formatTextTable(
			['Model', 'Runs', 'Verified Pass %', 'Median Speed', 'Cost/Pass', 'Good At', 'Weak At'],
			rows,
			{ maxWidth: terminalWidth() }
		)
	);

	if (report.recommendations.length > 0) {
		console.log(`\nTuning Recommendations (${report.recommendations.length}):`);
		for (const rec of report.recommendations) {
			console.log(`- ${rec.modelId} [${rec.taskType}] (n=${rec.sampleN}): ${rec.evidence}`);
		}
	}

	if (report.warnings.length > 0) {
		console.log('\nWarnings:');
		for (const warning of report.warnings) {
			console.log(`- ${warning}`);
		}
	}
}

export async function crewModelsProfileSet(
	modelKey: string,
	options: {
		promptWeight?: string;
		preferSingleBelow?: string;
		boardCeremony?: string;
		mcpTools?: string;
		verifierRatio?: string;
		preferredVerifier?: string;
		maxSlices?: string;
		effort?: string;
		customGuidance?: string;
		json?: boolean;
	}
): Promise<void> {
	const cleanKey = modelKey.trim().toLowerCase();
	if (!isValidCrewModelKey(cleanKey)) {
		fail(
			`Invalid model key "${modelKey}". Expected lowercase alphanumeric/._:/- identifier (1..64 chars).`,
			options,
			ExitCode.InvalidUsage
		);
	}

	const patch: Partial<Omit<CrewModelProfileConfig, 'updatedAt'>> = {};

	if (options.promptWeight !== undefined) {
		const pw = options.promptWeight.trim().toLowerCase();
		if (!isCrewModelPromptWeight(pw)) {
			fail(
				`Invalid --prompt-weight "${options.promptWeight}". Use ${CREW_MODEL_PROMPT_WEIGHTS.join(', ')}.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		patch.promptWeight = pw;
	}

	const preferSingle = parseBoundedIntOption(
		options.preferSingleBelow,
		'--prefer-single-below',
		0,
		12,
		options
	);
	if (preferSingle !== undefined) {
		patch.preferSingleBelowSlices = preferSingle;
	}

	if (options.boardCeremony !== undefined) {
		const bc = options.boardCeremony.trim().toLowerCase();
		if (!isCrewModelBoardCeremony(bc)) {
			fail(
				`Invalid --board-ceremony "${options.boardCeremony}". Use ${CREW_MODEL_BOARD_CEREMONIES.join(', ')}.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		patch.boardCeremony = bc;
	}

	if (options.mcpTools !== undefined) {
		const mode = options.mcpTools.trim().toLowerCase();
		if (!isCrewModelMcpMode(mode)) {
			fail(
				`Invalid --mcp-tools "${options.mcpTools}". Use ${CREW_MODEL_MCP_MODES.join(', ')}.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		patch.mcpTools = mode;
	}

	const verifierRatio = parseBoundedIntOption(
		options.verifierRatio,
		'--verifier-ratio',
		1,
		8,
		options
	);
	if (verifierRatio !== undefined) {
		patch.verifierRatio = verifierRatio;
	}

	if (options.preferredVerifier !== undefined) {
		const provider = options.preferredVerifier.trim().toLowerCase();
		if (!isCrewModelVerifierProvider(provider)) {
			fail(
				`Invalid --preferred-verifier "${options.preferredVerifier}". Use ${CREW_MODEL_VERIFIER_PROVIDERS.join(', ')}.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		patch.preferredVerifierProvider = provider;
	}

	const maxSlices = parseBoundedIntOption(options.maxSlices, '--max-slices', 1, 16, options);
	if (maxSlices !== undefined) {
		patch.maxSlicesPerWave = maxSlices;
	}

	if (options.effort !== undefined) {
		const effortRaw = options.effort.trim().toLowerCase();
		if (effortRaw === 'none' || effortRaw === 'null' || effortRaw === '') {
			patch.effort = null;
		} else if (isCrewModelEffort(effortRaw)) {
			patch.effort = effortRaw;
		} else {
			fail(
				`Invalid --effort "${options.effort}". Use ${CREW_MODEL_EFFORTS.join(', ')}, or none.`,
				options,
				ExitCode.InvalidUsage
			);
		}
	}

	if (options.customGuidance !== undefined) {
		if (options.customGuidance.length > MAX_MODEL_CUSTOM_GUIDANCE_CHARS) {
			fail(
				`--custom-guidance exceeds ${MAX_MODEL_CUSTOM_GUIDANCE_CHARS} character limit.`,
				options,
				ExitCode.InvalidUsage
			);
		}
		patch.customGuidance = options.customGuidance;
	}

	if (Object.keys(patch).length === 0) {
		fail(
			'Specify at least one profile field (--prompt-weight, --prefer-single-below, --board-ceremony, --mcp-tools, --verifier-ratio, --preferred-verifier, --max-slices, --effort, or --custom-guidance).',
			options,
			ExitCode.InvalidUsage
		);
	}

	const receipt = await callCrew<CrewModelProfileMutationReceipt>(
		'modelProfileUpdate',
		{ modelKey: cleanKey, patch },
		{ json: options.json }
	);

	if (options.json) {
		console.log(JSON.stringify(receipt, null, 2));
		return;
	}

	console.log(
		`Updated model profile "${receipt.modelKey}" (updatedAt=${receipt.updatedAt}): ${JSON.stringify(patch)}`
	);
}

export async function crewModelsProfileReset(
	modelKey: string,
	options: { json?: boolean }
): Promise<void> {
	const cleanKey = modelKey.trim().toLowerCase();
	if (!isValidCrewModelKey(cleanKey)) {
		fail(
			`Invalid model key "${modelKey}". Expected lowercase alphanumeric/._:/- identifier (1..64 chars).`,
			options,
			ExitCode.InvalidUsage
		);
	}

	const receipt = await callCrew<CrewModelProfileMutationReceipt>(
		'modelProfileReset',
		{ modelKey: cleanKey },
		{ json: options.json }
	);

	if (options.json) {
		console.log(JSON.stringify(receipt, null, 2));
		return;
	}

	console.log(
		receipt.removed
			? `Reset custom model profile "${receipt.modelKey}" back to defaults.`
			: `No custom model profile existed for "${receipt.modelKey}" (already at defaults).`
	);
}
