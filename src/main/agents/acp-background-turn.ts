/**
 * How every `acp` turn outside a chat starts: grooming, tab names, group chat and consults
 * plan the whole launch here, and `process:spawn` shares {@link acpTurnFields} with them.
 *
 * Such a turn has a process and an ACP session of its own. It never carries the id of an
 * earlier session, so it cannot write into the user's conversation, and its process ends
 * with the turn (`AcpTurn`). It gets no MCP servers: it has no tab for them to act on.
 */

import { ACP_NO_COMMAND_MESSAGE } from '../../shared/maestro-lib/harness/acp/failure';
import { resolveAgentOwnCommand } from '../../shared/maestro-lib/launch/agent-binary';
import { acpPresetIdFor } from '../../shared/acp/presets';
import type { CapabilityAgent } from '../../shared/acp/capabilities';
import type { AcpTurnAudience, ProcessConfig, SpawnPermissionMode } from '../process-manager/types';
import { getSessionsStore, getSettingsStore } from '../stores';
import { recordAcpCapabilities } from './acp-capabilities';

export const ACP_BACKGROUND_SSH_MESSAGE =
	'ACP agents run only on this computer for now, and this one is set to run on an SSH remote. Nothing was started.';

/** The saved agent a turn runs for, as far as its launch needs it. */
export type SavedAcpAgent = CapabilityAgent & {
	id?: string;
	customModel?: string;
	customEffort?: string;
};

export interface AcpTurnFieldsInput {
	/** The agent's saved record, or undefined for a turn that no agent owns. */
	savedAgent: SavedAcpAgent | undefined;
	permissionMode: SpawnPermissionMode;
	audience: AcpTurnAudience;
	sshRemoteId?: string;
}

/**
 * Who a `process:spawn` turn runs for. A turn in a tab has a user to ask. Any other turn of an
 * agent has not. One that no agent owns (a wizard) is Maestro's own.
 */
export function acpSpawnAudience(turn: {
	tabId: string | undefined;
	querySource: ProcessConfig['querySource'];
	savedAgent: SavedAcpAgent | undefined;
}): AcpTurnAudience {
	if (turn.tabId) return turn.querySource === 'auto' ? 'background' : 'user';
	return turn.savedAgent ? 'background' : 'maestro';
}

/** The fields every `acp` turn carries, in a chat or not. */
export function acpTurnFields({
	savedAgent,
	permissionMode,
	audience,
	sshRemoteId,
}: AcpTurnFieldsInput): Pick<
	ProcessConfig,
	'harnessControlMode' | 'acpPresetId' | 'acpTurnAudience' | 'permissionMode' | 'onAcpSession'
> {
	return {
		harnessControlMode: 'native',
		acpPresetId: acpPresetIdFor('acp', savedAgent?.acpPresetId),
		acpTurnAudience: audience,
		// The process was not started in a mode, so a turn must always name one.
		permissionMode,
		// Under the agent's saved settings, because every reader looks its capabilities up by
		// those. An agent that is not saved yet is recorded on its next turn.
		onAcpSession: savedAgent
			? (initializeResult, observed) =>
					void recordAcpCapabilities(savedAgent, initializeResult, observed, sshRemoteId)
			: undefined,
	};
}

export interface AcpBackgroundTurnInput {
	sessionId: string;
	cwd: string;
	prompt: string | undefined;
	/** The saved agent the turn runs for. Its record fills in what the caller does not have. */
	ownerAgentId?: string;
	/** The command that starts the agent. */
	command?: string;
	/** The agent's own arguments, resolved by `applyAgentConfigOverrides()`. */
	args: string[];
	/** The agent's own variables, resolved the same way. Settings' shell variables go under them. */
	customEnvVars?: Record<string, string>;
	modelId?: string;
	effort?: string;
	permissionMode: SpawnPermissionMode;
	audience: Exclude<AcpTurnAudience, 'user'>;
	sshRemoteConfig?: { enabled?: boolean } | null;
}

/** A launch, or the reason for the user why there is none. Holds secrets, so never log it. */
export type AcpBackgroundTurnPlan =
	| { ok: true; config: ProcessConfig }
	| { ok: false; error: string };

export async function planAcpBackgroundTurn(
	input: AcpBackgroundTurnInput
): Promise<AcpBackgroundTurnPlan> {
	if (input.sshRemoteConfig?.enabled) return { ok: false, error: ACP_BACKGROUND_SSH_MESSAGE };

	const savedAgent = savedAcpAgent(input.ownerAgentId);
	const command = await resolveAgentOwnCommand(
		input.command?.trim() || savedAgent?.customPath || ''
	);
	if (!command) return { ok: false, error: ACP_NO_COMMAND_MESSAGE };

	return {
		ok: true,
		config: {
			sessionId: input.sessionId,
			toolType: 'acp',
			cwd: input.cwd,
			command,
			args: [],
			nativeAcpArgs: input.args,
			prompt: input.prompt,
			shellEnvVars: getSettingsStore().get('shellEnvVars', {}),
			customEnvVars: input.customEnvVars,
			modelId: input.modelId || savedAgent?.customModel || undefined,
			effort: input.effort || savedAgent?.customEffort || undefined,
			...acpTurnFields({
				savedAgent,
				permissionMode: input.permissionMode,
				audience: input.audience,
			}),
		},
	};
}

function savedAcpAgent(agentId: string | undefined): SavedAcpAgent | undefined {
	if (!agentId) return undefined;
	const sessions = getSessionsStore().get('sessions', []) as SavedAcpAgent[];
	// The turn can run on another provider than its agent (a utility agent).
	return sessions.find(({ id, toolType }) => id === agentId && toolType === 'acp');
}
