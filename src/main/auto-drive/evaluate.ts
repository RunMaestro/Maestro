/**
 * Auto Drive's decision: read a finished turn against an agent's instructions.
 *
 * The model is the agent's own choice, else the `auto-drive` Local Models task.
 * A local model or an endpoint answers through the task router. A Model Map slot
 * left on a provider answers as one cheap, tool-less turn of that provider, the
 * way tab naming and AI command mode do.
 *
 * Nothing here falls back: a model that cannot answer is `unavailable`, with a
 * reason a person can act on, and the turn waits for the user. An answer that is
 * not a clear decision stops for the same reason (see `shared/autoDrive.ts`).
 */

import type Store from 'electron-store';
import {
	AUTO_DRIVE_CONTEXT_TOKENS,
	AUTO_DRIVE_LABEL,
	AUTO_DRIVE_MAX_TOKENS,
	AUTO_DRIVE_REPLY_SCHEMA,
	AUTO_DRIVE_TASK_ID,
	autoDriveAssignment,
	formatAutoDriveInput,
	parseAutoDriveReply,
	type AutoDriveSettings,
	type AutoDriveTurn,
	type AutoDriveVerdict,
} from '../../shared/autoDrive';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import type { ClaudeTokenSourceFields } from '../../shared/claudeTokenMode';
import { extractJsonObject } from '../../shared/jsonUtils';
import { resolveTaskProvider } from '../../shared/local-models/model-map';
import { cheapTurnSettings, helperTurnChatModel } from '../../shared/modelTiers';
import type { ToolType } from '../../shared/types';
import type { AgentDetector } from '../agents';
import type { MaestroSettings } from '../ipc/handlers/persistence';
import { settingsReader } from '../local-models/sources';
import { runLocalTask } from '../local-models/task-router';
import type { ProcessManager } from '../process-manager';
import { getPrompt } from '../prompt-manager';
import type { AgentConfigsData } from '../stores/types';
import { groomContext } from '../utils/context-groomer';
import { logger } from '../utils/logger';
import { createSshRemoteStoreAdapter } from '../utils/ssh-remote-resolver';

const LOG_CONTEXT = '[AutoDrive]';

/** Long enough for a cold local model to load and read a long reply. */
export const AUTO_DRIVE_TIMEOUT_MS = 2 * 60 * 1000;

/** How the agent launches, for a slot that is a provider. The fields a chat spawn uses. */
export interface AutoDriveAgentLaunch {
	agentType: string;
	cwd: string;
	sessionSshRemoteConfig?: {
		enabled: boolean;
		remoteId: string | null;
		workingDirOverride?: string;
	};
	customPath?: string;
	customArgs?: string;
	customEnvVars?: Record<string, string>;
	customModel?: string;
	claudeTokenSource?: ClaudeTokenSourceFields;
}

export interface AutoDriveRequest {
	agentId: string;
	settings: AutoDriveSettings;
	turn: AutoDriveTurn;
	launch: AutoDriveAgentLaunch;
}

export interface AutoDriveDependencies {
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	agentConfigsStore: Store<AgentConfigsData>;
	settingsStore: Store<MaestroSettings>;
}

export type AutoDriveDecision =
	| AutoDriveVerdict
	| { action: 'off' }
	| { action: 'unavailable'; reason: string };

/**
 * Decide one finished turn. Throws only for an unclassified failure inside the
 * model engine, which is a bug (see `runLocalTask`).
 */
export async function evaluateAutoDrive(
	request: AutoDriveRequest,
	deps: AutoDriveDependencies
): Promise<AutoDriveDecision> {
	const system = getPrompt('auto-drive');
	const prompt = formatAutoDriveInput(request.settings.instructions, request.turn);
	const assignment = autoDriveAssignment(request.settings);

	const verdict = await runLocalTask(AUTO_DRIVE_TASK_ID, {
		system,
		prompt,
		maxTokens: AUTO_DRIVE_MAX_TOKENS,
		contextTokens: AUTO_DRIVE_CONTEXT_TOKENS,
		jsonSchema: AUTO_DRIVE_REPLY_SCHEMA,
		signal: AbortSignal.timeout(AUTO_DRIVE_TIMEOUT_MS),
		agentId: request.agentId,
		...(assignment ? { assignment } : {}),
	});

	switch (verdict.status) {
		case 'off':
			return { action: 'off' };
		case 'use-provider':
			return decideOnProvider(`${system}\n\n${prompt}`, request, deps);
		case 'cancelled':
			return {
				action: 'unavailable',
				reason: `The ${AUTO_DRIVE_LABEL} model took too long to answer.`,
			};
		case 'unavailable':
			logger.warn('Turn not checked: model unavailable', LOG_CONTEXT, {
				agentId: request.agentId,
				code: verdict.code,
				reason: verdict.reason,
			});
			return { action: 'unavailable', reason: verdict.reason };
		case 'ok':
			return readReply(verdict.json ?? extractJsonObject(verdict.text));
	}
}

/** An answer that is not a decision leaves the turn for the user, and says so. */
function readReply(json: unknown): AutoDriveDecision {
	return (
		parseAutoDriveReply(json) ?? {
			action: 'unavailable',
			reason: `The ${AUTO_DRIVE_LABEL} model did not give a decision Maestro could read.`,
		}
	);
}

/** The slot is a provider: one cheap answer from it, with no tools and nothing written. */
async function decideOnProvider(
	prompt: string,
	request: AutoDriveRequest,
	deps: AutoDriveDependencies
): Promise<AutoDriveDecision> {
	const { launch, settings, agentId } = request;
	const provider = resolveTaskProvider(
		settingsReader(deps.settingsStore),
		AUTO_DRIVE_TASK_ID,
		launch.agentType,
		autoDriveAssignment(settings)
	);
	const processManager = deps.getProcessManager();
	const agentDetector = deps.getAgentDetector();
	const agent = await agentDetector?.getAgent(provider.agentType);
	if (!processManager || !agentDetector || !agent?.available) {
		return {
			action: 'unavailable',
			reason: `${getAgentDisplayName(provider.agentType)} is not available on this computer.`,
		};
	}

	const own = provider.changesProvider ? undefined : launch;
	const cheap = cheapTurnSettings(provider.agentType as ToolType);
	const isRemote = launch.sessionSshRemoteConfig?.enabled === true;
	try {
		const { response } = await groomContext(
			{
				projectRoot: launch.cwd,
				agentType: provider.agentType,
				prompt,
				readOnlyMode: true,
				disableTools: true,
				timeoutMs: AUTO_DRIVE_TIMEOUT_MS,
				sessionSshRemoteConfig: launch.sessionSshRemoteConfig,
				sshStore: isRemote ? createSshRemoteStoreAdapter(deps.settingsStore) : undefined,
				sessionCustomPath: own?.customPath,
				sessionCustomArgs: own?.customArgs,
				sessionCustomEnvVars: own?.customEnvVars,
				// A model the user mapped decides; else the provider's cheap tier; else
				// the model this agent's chat turns use.
				sessionCustomModel:
					provider.modelId ||
					(cheap.model ??
						helperTurnChatModel({
							chatModel: launch.customModel,
							agentType: launch.agentType,
							effectiveAgentType: provider.agentType,
							utilityModelId: provider.modelId,
						})),
				sessionCustomEffort: cheap.effort,
				claudeTokenSource: own?.claudeTokenSource,
				agentConfigValues: deps.agentConfigsStore.get('configs', {})[provider.agentType] || {},
				ownerAgentId: agentId,
				launchFeature: 'auto-drive',
			},
			processManager,
			agentDetector
		);
		return readReply(extractJsonObject(response));
	} catch (error) {
		// A provider that is down, out of quota, or too slow is an ordinary outcome.
		const reason = error instanceof Error ? error.message : String(error);
		logger.warn('Turn not checked: provider gave no answer', LOG_CONTEXT, { agentId, reason });
		return { action: 'unavailable', reason };
	}
}
