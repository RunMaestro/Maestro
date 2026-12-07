/**
 * Crew WebSocket Bridge Handler (`crew_command` -> `crew_result`, Phase 3-B).
 *
 * Thin validated pass-through to the single Electron-free `CrewService` facade
 * (`getCrewService()`), ensuring zero duplicated business logic across desktop IPC,
 * web-desktop, and `maestro-cli crew`.
 *
 * Security & Lifecycle Enforcements:
 * - Strict action allowlist (`isCrewWsCommandAction` from `src/shared/crew/ipc.ts`).
 * - CLI-only guard on host-mutating setup actions (`setupInstall`, `setupUpdate`, `setupCancel`).
 * - Payload size bound (`<= MAX_IPC_PAYLOAD_BYTES` = 256 KiB).
 * - Live `encoreFeatures.crew` check failing closed with `CrewDisabled`.
 */

import { logger } from '../../../utils/logger';
import { getSettingsStore } from '../../../stores';
import { isEncoreFeatureEnabled } from '../../../../shared/encoreFeatureDefaults';
import { serializedJsonByteLength } from '../../../../shared/jsonUtils';
import { MAX_IPC_PAYLOAD_BYTES } from '../../../../shared/crew/constants';
import {
	CREW_WS_RESULT_TYPE,
	isCrewWsCommandAction,
	type CrewBanterHistoryFilter,
	type CrewBanterRequest,
	type CrewDiagramExportRequest,
	type CrewDossierExportRequest,
	type CrewDossierRequest,
	type CrewHighlightsRequest,
	type CrewRefreshHighlightRequest,
	type CrewRosterFilter,
	type CrewSettingsPatch,
	type CrewSetupUpdateOptions,
	type CrewStatusRequest,
	type CrewTaskGraphRequest,
	type CrewTasksFilter,
	type CrewWsCommandAction,
} from '../../../../shared/crew/ipc';
import type { CrewRosterAction, CrewSetupInstallOptions } from '../../../../shared/crew/types';
import { getCrewService, type CrewService } from '../../../crew/crew-service';
import { LOG_CONTEXT } from './shared';
import type { MessageHandlerContext, WebClient, WebClientMessage } from './types';

/** Host-mutating One-Click Setup actions that answer authenticated `maestro-cli` clients only. */
const CLI_ONLY_ACTIONS: ReadonlySet<CrewWsCommandAction> = new Set<CrewWsCommandAction>([
	'setupInstall',
	'setupUpdate',
	'setupCancel',
]);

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

async function dispatchCrewAction(
	service: CrewService,
	action: CrewWsCommandAction,
	params: Record<string, unknown>
): Promise<unknown> {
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
			return service.updateSettings(params as unknown as CrewSettingsPatch);
		case 'chaosDrill':
			return service.runChaosDrill();
		case 'refresh':
			return service.refresh();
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

	// 3. Enforce live Encore feature flag fail-closed
	if (!isEncoreFeatureEnabled(getSettingsStore(), 'crew')) {
		reply({
			success: false,
			error: 'CrewDisabled',
			code: 'CrewDisabled',
		});
		return;
	}

	// 4. Restrict host-mutating setup actions to authenticated CLI clients
	if (CLI_ONLY_ACTIONS.has(action) && client.cli !== true) {
		reply({
			success: false,
			error: `Crew ${action} is available to maestro-cli only`,
			code: 'CliOnlyAction',
		});
		return;
	}

	// 5. Resolve shared CrewService singleton
	const service = getCrewService();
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
		const data = await dispatchCrewAction(service, action, readParams(message));
		reply({ success: true, data });
	} catch (error) {
		const errMessage = error instanceof Error ? error.message : String(error);
		const code = errMessage === 'CrewDisabled' ? 'CrewDisabled' : 'CrewCommandError';
		reply({ success: false, error: errMessage, code });
	}
}
