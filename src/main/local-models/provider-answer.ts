/**
 * One cheap, tool-less answer from a provider: for a Local Models task whose
 * Model Map slot is a provider (`runLocalTask` answered `use-provider`), or for a
 * job that always runs on the agent's own provider.
 *
 * The turn writes nothing: no tools, read-only, no tab and no transcript. A
 * provider that is missing, down, out of quota, or too slow is an ordinary
 * outcome and comes back as a reason a person can act on, never as a throw.
 */

import type Store from 'electron-store';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import type { HelperTurnLaunch } from '../../shared/helperTurnLaunch';
import {
	resolveSlotProvider,
	resolveTaskProvider,
	SESSION_PROVIDER_SLOT,
} from '../../shared/local-models/model-map';
import type { LocalModelAssignment, LocalModelTaskId } from '../../shared/local-models/tasks';
import type { HostedStatelessHelper } from '../../shared/maestro-lib/agents/hosted-launch';
import { cheapTurnSettings, helperTurnChatModel } from '../../shared/modelTiers';
import type { ToolType } from '../../shared/types';
import type { AgentDetector } from '../agents';
import type { MaestroSettings } from '../ipc/handlers/persistence';
import type { ProcessManager } from '../process-manager';
import type { AgentConfigsData } from '../stores/types';
import { groomContext } from '../utils/context-groomer';
import { createSshRemoteStoreAdapter } from '../utils/ssh-remote-resolver';
import { settingsReader } from './sources';

export interface ProviderAnswerDependencies {
	getProcessManager: () => ProcessManager | null;
	getAgentDetector: () => AgentDetector | null;
	agentConfigsStore: Store<AgentConfigsData>;
	settingsStore: Store<MaestroSettings>;
}

export interface ProviderAnswerRequest {
	/**
	 * The task whose Model Map slot names the provider. Leave it out for a job that
	 * runs on the agent's own provider whatever the Model Map says.
	 */
	taskId?: LocalModelTaskId;
	prompt: string;
	/** The agent the answer is about. */
	agentId: string;
	launch: HelperTurnLaunch;
	launchFeature: HostedStatelessHelper;
	timeoutMs: number;
	/** An agent's own choice for the task, in place of the stored assignment. */
	assignment?: LocalModelAssignment;
}

export type ProviderAnswer = { ok: true; response: string } | { ok: false; reason: string };

export async function answerOnProvider(
	request: ProviderAnswerRequest,
	deps: ProviderAnswerDependencies
): Promise<ProviderAnswer> {
	const { launch, taskId, agentId } = request;
	const provider = taskId
		? resolveTaskProvider(
				settingsReader(deps.settingsStore),
				taskId,
				launch.agentType,
				request.assignment
			)
		: resolveSlotProvider(SESSION_PROVIDER_SLOT, launch.agentType);
	const processManager = deps.getProcessManager();
	const agentDetector = deps.getAgentDetector();
	const agent = await agentDetector?.getAgent(provider.agentType);
	if (!processManager || !agentDetector || !agent?.available) {
		return {
			ok: false,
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
				prompt: request.prompt,
				readOnlyMode: true,
				disableTools: true,
				timeoutMs: request.timeoutMs,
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
				launchFeature: request.launchFeature,
			},
			processManager,
			agentDetector
		);
		return { ok: true, response };
	} catch (error) {
		return { ok: false, reason: error instanceof Error ? error.message : String(error) };
	}
}
