/**
 * Crew WebSocket Bridge Handler (`crew_command` -> `crew_result`, Phase 3-B).
 *
 * Thin validated pass-through to the single Electron-free `CrewService` facade
 * (lazy-loaded via `src/main/crew/lifecycle.ts` so disabled hosts import zero
 * Crew modules and zero `better-sqlite3` bindings).
 *
 * Security & Lifecycle Enforcements:
 * - Strict action allowlist (`isCrewWsCommandAction` from `src/shared/crew/ipc.ts`).
 * - Agent-spawned CLI caller blocklist (`CREW_AGENT_BLOCKED_WS_ACTIONS`, 403 `POLICY_DENIED`).
 * - Desktop-only refusal on `chaosDrill` (`DesktopOnlyAction`).
 * - CLI-only guard on host-mutating setup/config actions (`CliOnlyAction`).
 * - Remote web refusal on `settingsSet` mutations to `localInference.endpoint`.
 * - Registered Maestro workspace containment on `validateRepoFilePath`.
 * - Trusted audit actor derivation (`human-cli` vs `human-web`) on every mutation.
 * - Payload size bound (`<= MAX_IPC_PAYLOAD_BYTES` = 256 KiB).
 * - Live `encoreFeatures.crew` check failing closed with `CrewDisabled`.
 */

import * as crypto from 'crypto';
import * as path from 'path';
import { logger } from '../../../utils/logger';
import { realpathThroughAncestor } from '../../../../shared/pathUtils';
import { getSettingsStore } from '../../../stores';
import { hostCallerRuns } from '../../../agent-run/caller-identity';
import { isEncoreFeatureEnabled } from '../../../../shared/encoreFeatureDefaults';
import { serializedJsonByteLength } from '../../../../shared/jsonUtils';
import { MAX_IPC_PAYLOAD_BYTES } from '../../../../shared/crew/constants';
import {
	CREW_AGENT_BLOCKED_WS_ACTIONS,
	CREW_WS_RESULT_TYPE,
	isCrewWsCommandAction,
	type CrewAnalyticsRequest,
	type CrewBanterHistoryFilter,
	type CrewBanterRequest,
	type CrewDiagramExportRequest,
	type CrewDiffAttributionRequest,
	type CrewDossierExportRequest,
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
	type CrewResolveWorkspaceHashRequest,
	type CrewResolveWorkspaceHashResult,
	type CrewRosterFilter,
	type CrewSettingsPatch,
	type CrewSetupUpdateOptions,
	type CrewStandupDigestRequest,
	type CrewStatusRequest,
	type CrewTaskGraphRequest,
	type CrewTasksFilter,
	type CrewTrophiesRequest,
	type CrewValidateRepoFilePathRequest,
	type CrewWatchdogAckRequest,
	type CrewWsCommandAction,
	type CrewYearbookRequest,
} from '../../../../shared/crew/ipc';
import type {
	CrewFlashMobRuntimeConfigPatch,
	CrewModelProfilePatchRequest,
	CrewPlaybookExportRequest,
	CrewPushbackResolveRequest,
	CrewRosterAction,
	CrewSetupInstallOptions,
} from '../../../../shared/crew/types';
import type { CrewService } from '../../../crew/crew-service';
import { ensureCrewServiceAsync, isRegisteredMaestroWorkspaceRoot } from '../../../crew/lifecycle';
import { LOG_CONTEXT } from './shared';
import type { MessageHandlerContext, WebClient, WebClientMessage } from './types';

/** Actions strictly desktop-only (never executable over WS `crew_command` or remote web bridge). */
const DESKTOP_ONLY_ACTIONS: ReadonlySet<CrewWsCommandAction> = new Set<CrewWsCommandAction>([
	'chaosDrill',
]);

/** Host setup, Federation mirror, & harness profile write actions that answer authenticated `maestro-cli` clients only (NEVER web-desktop). */
const CLI_ONLY_ACTIONS: ReadonlySet<CrewWsCommandAction> = new Set<CrewWsCommandAction>([
	'setupPreview',
	'setupInstall',
	'setupUpdate',
	'setupCancel',
	'federationPeers',
	'federationSnapshot',
	'modelProfileUpdate',
	'modelProfileReset',
	'flashmobConfigSet',
]);

/** Floor #6 (P0): Crew mutation / probe actions strictly blocked for agent-spawned CLI callers. */
const AGENT_BLOCKED_ACTIONS: ReadonlySet<string> = new Set<string>(CREW_AGENT_BLOCKED_WS_ACTIONS);

const DEFAULT_SETUP_INSTALL_OPTIONS: CrewSetupInstallOptions = {
	preset: 'all',
	antigravityMode: 'skills',
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readParams(message: WebClientMessage): Record<string, unknown> {
	if (isPlainRecord(message.params)) {
		return message.params;
	}
	return {};
}

function hasLocalInferenceEndpointMutation(params: Record<string, unknown>): boolean {
	const localInference = params.localInference;
	if (!isPlainRecord(localInference)) return false;
	return 'endpoint' in localInference;
}

function resolveCrewWorkspaceHashOnHost(
	req?: CrewResolveWorkspaceHashRequest
): CrewResolveWorkspaceHashResult {
	const raw = typeof req?.workspacePath === 'string' ? req.workspacePath.trim() : '';
	if (!raw || raw.includes('\0')) return { workspaceHash: null };
	const canonical = req?.isRemote
		? (() => {
				const winDriveMatch = /^([A-Za-z]:)([\\/].*)?$/.exec(raw);
				if (winDriveMatch) {
					const drive = winDriveMatch[1].toLowerCase();
					const resolved: string[] = [];
					for (const part of (winDriveMatch[2] ?? '\\').split(/[\\/]+/)) {
						if (!part || part === '.') continue;
						if (part === '..') resolved.pop();
						else resolved.push(part);
					}
					return resolved.length === 0 ? `${drive}\\` : `${drive}\\${resolved.join('\\')}`;
				}
				const norm = path.posix.normalize(raw);
				return norm.length > 1 && norm.endsWith('/') ? norm.slice(0, -1) : norm;
			})()
		: (() => {
				const resolved = realpathThroughAncestor(path.resolve(raw));
				return /^[A-Z]:[\\/]/.test(resolved)
					? `${resolved[0].toLowerCase()}${resolved.slice(1)}`
					: resolved;
			})();
	return {
		workspaceHash: crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16),
	};
}

async function dispatchCrewAction(
	service: CrewService,
	action: CrewWsCommandAction,
	params: Record<string, unknown>,
	caller: 'cli' | 'web'
): Promise<unknown> {
	const actor: 'human-cli' | 'human-web' = caller === 'cli' ? 'human-cli' : 'human-web';
	switch (action) {
		case 'status':
			return service.getStatus(params as unknown as CrewStatusRequest);
		case 'roster':
			return service.getRoster(params as unknown as CrewRosterFilter);
		case 'dossier':
			return service.getDossier(params as unknown as CrewDossierRequest);
		case 'dossierExport':
			return service.exportDossier(params as unknown as CrewDossierExportRequest);
		case 'highlights':
			return service.getHighlights(params as unknown as CrewHighlightsRequest);
		case 'refreshHighlight':
			return service.refreshHighlight(params as unknown as CrewRefreshHighlightRequest);
		case 'tasks':
			return service.listTasks(params as unknown as CrewTasksFilter);
		case 'taskGraph':
			return service.getTaskGraph(params as unknown as CrewTaskGraphRequest);
		case 'diagramExport':
			return service.exportDiagram(params as unknown as CrewDiagramExportRequest);
		case 'rosterAction':
			return service.applyRosterAction(params as unknown as CrewRosterAction);
		case 'banter':
			return service.triggerBanter(params as unknown as CrewBanterRequest);
		case 'banterHistory':
			return service.getBanterHistory(params as unknown as CrewBanterHistoryFilter);
		case 'settingsGet':
			return service.getSettings();
		case 'settingsSet':
			if (caller === 'web' && hasLocalInferenceEndpointMutation(params)) {
				throw new Error('Refused Crew localInference.endpoint mutation from remote web caller');
			}
			return service.updateSettings(params as unknown as CrewSettingsPatch, { caller });
		case 'flashmobConfigGet':
			return service.getFlashMobConfig();
		case 'flashmobConfigSet':
			return service.updateFlashMobConfig(
				params as unknown as CrewFlashMobRuntimeConfigPatch,
				actor
			);
		case 'chaosDrill':
			throw new Error('Crew chaosDrill is desktop-only and unavailable over WebSocket');
		case 'refresh':
			return service.refresh();
		case 'resolveWorkspaceHash':
			return resolveCrewWorkspaceHashOnHost(params as unknown as CrewResolveWorkspaceHashRequest);
		case 'setupStatus':
			return service.getSetupStatus();
		case 'setupPreview':
			return service.previewSetupInstall({
				...DEFAULT_SETUP_INSTALL_OPTIONS,
				...(params as Partial<CrewSetupInstallOptions>),
			});
		case 'setupInstall':
			return service.installCrew({
				...DEFAULT_SETUP_INSTALL_OPTIONS,
				...(params as Partial<CrewSetupInstallOptions>),
			});
		case 'setupUpdate':
			return service.updateCrew(params as unknown as CrewSetupUpdateOptions);
		case 'setupValidate':
			return service.validateCrewSetup();
		case 'setupCancel':
			return service.cancelSetupInstall();
		case 'draftSquad':
			return service.draftSquad(params as unknown as CrewDraftSquadRequest);
		case 'pushbackList':
			return service.listPushbacks(params as unknown as CrewPushbackListRequest);
		case 'pushbackResolve':
			return service.resolvePushback(params as unknown as CrewPushbackResolveRequest, actor);
		case 'postureGet':
			return service.getPosture(params as unknown as CrewPostureGetRequest);
		case 'postureSet':
		case 'rigorSet':
		case 'autonomySet':
			return service.setPosture(params as unknown as CrewPostureSetRequest, actor);
		case 'meterGet':
			return service.getMeter(params as unknown as CrewMeterRequest);
		case 'watchdogAck':
			return service.acknowledgeWatchdogAlert(params as unknown as CrewWatchdogAckRequest);
		case 'diffAttribution':
			return service.getDiffAttribution(params as unknown as CrewDiffAttributionRequest);
		case 'validateRepoFilePath': {
			const req = params as unknown as CrewValidateRepoFilePathRequest;
			const relPath = typeof req?.relPath === 'string' ? req.relPath : '';
			const sshRemoteId =
				typeof req?.sshRemoteId === 'string' && req.sshRemoteId.trim().length > 0
					? req.sshRemoteId.trim()
					: null;
			if (!isRegisteredMaestroWorkspaceRoot(req?.repoRoot, { sshRemoteId })) {
				return {
					ok: false,
					relPath,
					reason: 'outside_root' as const,
					detail: 'Repository root is not a registered Maestro workspace',
				};
			}
			return service.validateRepoFilePath(req);
		}
		case 'analyticsQuadrant':
			return service.getEfficiencyQuadrant(params as unknown as CrewAnalyticsRequest);
		case 'analyticsChemistry':
			return service.getChemistryMatrix(params as unknown as CrewAnalyticsRequest);
		case 'trophies':
			return service.getTrophyCase(params as unknown as CrewTrophiesRequest);
		case 'modelEfficacy':
			return service.getModelEfficacyReport(params as unknown as CrewModelEfficacyRequest);
		case 'modelProfileUpdate':
			return service.updateModelProfile(params as unknown as CrewModelProfilePatchRequest);
		case 'modelProfileReset': {
			const modelKey = typeof params.modelKey === 'string' ? params.modelKey : '';
			const expectedUpdatedAt =
				typeof params.expectedUpdatedAt === 'string' || params.expectedUpdatedAt === null
					? params.expectedUpdatedAt
					: undefined;
			return service.resetModelProfile(
				expectedUpdatedAt !== undefined ? { modelKey, expectedUpdatedAt } : { modelKey }
			);
		}
		case 'standupDigest':
			return service.getStandupDigest(params as unknown as CrewStandupDigestRequest);
		case 'exportPlaybook':
			return service.exportDagAsPlaybook(params as unknown as CrewPlaybookExportRequest);
		case 'exportReview':
			return service.exportExecutiveReview(params as unknown as CrewExecutiveReviewRequest);
		case 'exportYearbook':
			return service.exportYearbook(params as unknown as CrewYearbookRequest);
		case 'packsList':
			return service.listPersonaPacks();
		case 'packOptIn':
			return service.setPersonaPackOptIn(
				params as unknown as CrewPersonaPackToggleRequest,
				true,
				actor
			);
		case 'packOptOut':
			return service.setPersonaPackOptIn(
				params as unknown as CrewPersonaPackToggleRequest,
				false,
				actor
			);
		case 'federationPeers':
			return service.listFederationPeers();
		case 'federationSnapshot':
			return service.getFederationPeerSnapshot(params as unknown as CrewFederationSnapshotRequest);
	}
}

export async function handleCrewCommand(
	ctx: MessageHandlerContext,
	client: WebClient,
	message: WebClientMessage
): Promise<void> {
	const reply = (payload: Record<string, unknown>) => {
		ctx.send(client, {
			type: CREW_WS_RESULT_TYPE,
			...payload,
			requestId: message.requestId,
		});
	};

	// 1. Bound incoming payload size before inspecting or touching CrewService
	const payloadBytes = serializedJsonByteLength(message);
	if (payloadBytes === null || payloadBytes > MAX_IPC_PAYLOAD_BYTES) {
		reply({
			success: false,
			error: `Crew command payload exceeds ${MAX_IPC_PAYLOAD_BYTES} byte limit`,
			code: 'PayloadTooLarge',
		});
		return;
	}

	// 2. Enforce strict action allowlist
	const action = message.action;
	if (!isCrewWsCommandAction(action)) {
		reply({
			success: false,
			error: `Unknown Crew action: ${typeof action === 'string' && action ? action : '(none)'}`,
			code: 'InvalidAction',
		});
		return;
	}

	// 3. Enforce live Encore feature flag fail-closed (before loading any Crew modules)
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'crew')) {
		reply({
			success: false,
			error: 'CrewDisabled',
			code: 'CrewDisabled',
		});
		return;
	}

	// 4. Floor #6 (P0): Block agent-spawned CLI callers from mutations, probes, and self-tests
	if (AGENT_BLOCKED_ACTIONS.has(action) && hostCallerRuns.isRunClient(client)) {
		logger.warn(
			`[Web] Blocked agent-caller Crew mutation action=${action} client=${client.id} (POLICY_DENIED)`,
			LOG_CONTEXT
		);
		reply({
			success: false,
			status: 403,
			error: `POLICY_DENIED: Agent-spawned callers cannot invoke Crew ${action}`,
			code: 'POLICY_DENIED',
		});
		return;
	}

	// 5. Refuse strictly desktop-only actions over WebSocket
	if (DESKTOP_ONLY_ACTIONS.has(action)) {
		reply({
			success: false,
			error: `Crew ${action} is desktop-only and unavailable over WebSocket`,
			code: 'DesktopOnlyAction',
		});
		return;
	}

	// 6. Restrict host-mutating setup/config actions to authenticated CLI clients
	if (CLI_ONLY_ACTIONS.has(action) && client.cli !== true) {
		reply({
			success: false,
			error: `Crew ${action} is available to maestro-cli only`,
			code: 'CliOnlyAction',
		});
		return;
	}

	// 7. Lazily resolve shared CrewService singleton
	const service = await ensureCrewServiceAsync();
	if (!service) {
		reply({
			success: false,
			error: 'CrewServiceUnavailable',
			code: 'CrewServiceUnavailable',
		});
		return;
	}

	logger.info(`[Web] Received crew_command: action=${action}`, LOG_CONTEXT);

	try {
		const data = await dispatchCrewAction(
			service,
			action,
			readParams(message),
			client.cli === true ? 'cli' : 'web'
		);
		reply({ success: true, data });
	} catch (error) {
		const errMessage = error instanceof Error ? error.message : String(error);
		const code = errMessage === 'CrewDisabled' ? 'CrewDisabled' : 'CrewCommandError';
		reply({ success: false, error: errMessage, code });
	}
}
