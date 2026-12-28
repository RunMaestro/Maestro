/**
 * Builds the background turn of a Cue run whose agent runs only over ACP. `buildSpawnSpec()`
 * builds a CLI run, and such an agent has none.
 *
 * The engine also runs without Electron, so the function that runs the turn is handed in
 * (`CueExecutionConfig.runAcpTurn`), and this file takes only types from it.
 */

import type { AcpBackgroundRun, AcpBackgroundRunResult } from '../agents/acp-background-run';
import { getAgentCapabilities, getAgentDefinition } from '../agents';
import { providerDisabledReason } from '../../shared/providerEncoreGate';
import { resolveSecrets } from '../../shared/serverSecrets';
import { presentDirectories } from '../../shared/maestro-lib/launch/cwd';
import { describeUndeliveredSecrets } from '../../shared/maestro-lib/launch/launch-plan';
import { applyAgentConfigOverrides } from '../utils/agent-args';
import { applySystemPromptDelivery } from '../utils/system-prompt-delivery';
import { sanitizeCustomEnvVars } from './cue-env-sanitizer';
import type { CueExecutionConfig } from './cue-executor';
import { resolveCueSpawnPermissionMode } from './cue-spawn-builder';

export type CueAcpTurnRunner = (run: AcpBackgroundRun) => Promise<AcpBackgroundRunResult>;

/** A turn, or the reason for the user why there is none. Holds secrets, so never log it. */
export type CueAcpTurnBuild = { ok: true; run: AcpBackgroundRun } | { ok: false; message: string };

export async function buildCueAcpTurn(
	config: CueExecutionConfig,
	prompt: string
): Promise<CueAcpTurnBuild> {
	const { toolType, session, onLog } = config;
	const definition = getAgentDefinition(toolType);
	if (!definition) return { ok: false, message: `Unknown agent type: ${toolType}` };
	const disabled = providerDisabledReason(toolType, config.getEncoreFeatures);
	if (disabled) return { ok: false, message: disabled };
	const permission = await resolveCueSpawnPermissionMode(config);
	if (!permission.ok) return permission;

	const capabilities = getAgentCapabilities(toolType);
	const agent = { ...definition, available: true, path: config.customPath, capabilities };
	const resolved = applyAgentConfigOverrides(agent, definition.args, {
		agentConfigValues: config.agentConfigValues ?? {},
		sessionCustomModel: config.customModel,
		sessionCustomEffort: config.customEffort,
		sessionCustomArgs: config.customArgs,
		sessionCustomEnvVars: config.customEnvVars,
		readOnlyMode: permission.mode === 'readonly',
	});
	const sessionId = `cue-run-${config.runId}`;
	const onRemote = !!config.sshRemoteConfig?.enabled;
	const delivered = await applySystemPromptDelivery({
		args: resolved.args,
		prompt,
		systemPrompt: config.appendSystemPrompt,
		supportsAppendSystemPrompt: capabilities.supportsAppendSystemPrompt,
		isResume: false,
		isSshSession: onRemote,
		sessionId,
		agentId: toolType,
		logContext: '[CueAcpTurn]',
	});

	const declaredSecrets = config.requiredSecrets ?? [];
	const secrets = resolveSecrets(onRemote ? [] : declaredSecrets);
	// A secret this computer holds never leaves it, as with every other provider.
	const undelivered = describeUndeliveredSecrets(session.name, {
		injected: onRemote ? [] : secrets.found,
		missing: secrets.missing,
		unusable: secrets.unusable,
		notDeliveredToRemote: onRemote ? declaredSecrets : [],
	});
	if (undelivered) onLog('warn', `[CUE] ${undelivered}`);

	return {
		ok: true,
		run: {
			sessionId,
			cwd: config.projectRoot,
			prompt: delivered.prompt,
			ownerAgentId: session.id,
			command: config.customPath,
			args: delivered.args,
			customEnvVars: {
				...secrets.values,
				...sanitizeCustomEnvVars(resolved.effectiveCustomEnvVars, onLog).sanitized,
			},
			modelId: config.customModel,
			effort: config.customEffort,
			permissionMode: permission.mode,
			audience: 'background',
			sshRemoteConfig: config.sshRemoteConfig,
			isCueRun: true,
			// Only the remote can tell which of its directories are there.
			additionalDirectories: onRemote
				? session.additionalDirectories
				: presentDirectories(session.additionalDirectories),
			timeoutMs: config.timeoutMs,
			signal: config.signal,
		},
	};
}
