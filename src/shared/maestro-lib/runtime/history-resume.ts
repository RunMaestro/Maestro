import { observeGrokLaunchScope, type GrokLaunchScopePorts } from '../../agentAccountDir';
import { canonicalJson } from '../../canonicalJson';
import {
	stripSynopsisTurns,
	transcriptMessagesToLogEntries,
	TRANSCRIPT_RESUME_READ_LIMIT,
	type TranscriptMessage,
} from '../../transcriptMessages';
import { matchesNativeSessionBinding, type NativeSessionBinding } from '../agents/providerSwap';
import { buildAgentEnvironment } from '../launch/env';
import { grokLaunchArgsProblem, parseCustomArgs } from '../launch/agent-args';
import type { MaestroPaths } from '../paths/resolve';
import { getAgentDefinition } from '../providers/definitions';
import { readAgentConfigsStore, readSettingsStore } from '../store/read-stores';
import type { AgentRecord } from '../store/records';
import { toTurnAgent } from '../turns/records';

/** The installed host supplies the same scoped Grok transcript adapter as the desktop. */
export type ReadNativeHistory = (
	projectPath: string,
	sessionId: string,
	options: { configDir: string; limit: number; nativeSessionBinding: NativeSessionBinding }
) => Promise<{
	messages: TranscriptMessage[];
	source?: { provider: string; status: string };
	nativeSessionBinding?: NativeSessionBinding;
}>;

/** Resolve the host's current launch selection, without probing or starting the provider. */
export function createNativeHistoryReader(
	paths: MaestroPaths,
	ports: GrokLaunchScopePorts,
	read: ReadNativeHistory
) {
	return async (
		record: AgentRecord,
		binding: Extract<NativeSessionBinding, { state: 'bound' }>
	) => {
		const agent = toTurnAgent(record);
		const definition = getAgentDefinition('grok');
		if (
			!agent ||
			agent.toolType !== 'grok' ||
			!definition ||
			agent.sessionSshRemoteConfig?.enabled ||
			binding.provider !== 'grok' ||
			binding.host.kind !== 'local'
		)
			return null;

		const select = () => {
			const settings = readSettingsStore(paths.settingsFile);
			const configs = readAgentConfigsStore(paths.agentConfigsFile);
			if (
				(settings.status !== 'ok' && settings.status !== 'missing') ||
				(configs.status !== 'ok' && configs.status !== 'missing')
			)
				return null;
			const config = configs.status === 'ok' ? configs.data.configs?.grok : undefined;
			const args = parseCustomArgs(
				agent.customArgs ??
					(typeof config?.customArgs === 'string' ? config.customArgs : undefined),
				true
			);
			if (grokLaunchArgsProblem(args, undefined, agent.cwd)) return null;
			const env = buildAgentEnvironment({
				surface: 'desktop',
				defaultEnvVars: definition.defaultEnvVars,
				sessionCustomEnvVars: agent.customEnvVars,
				agentCustomEnvVars: config?.customEnvVars as Record<string, string> | undefined,
				globalShellEnvVars:
					settings.status === 'ok'
						? (settings.data.shellEnvVars as Record<string, string> | undefined)
						: undefined,
				isResuming: true,
			});
			return {
				args,
				env: { GROK_HOME: env.GROK_HOME, HOME: env.HOME, USERPROFILE: env.USERPROFILE },
			};
		};
		const selection = select();
		if (!selection) return null;
		const observed = await observeGrokLaunchScope(
			{ cwd: agent.cwd },
			null,
			selection.env,
			selection.args,
			ports
		);
		if (
			observed.scope.state !== 'bound' ||
			!observed.accountDir ||
			!matchesNativeSessionBinding(binding, {
				...observed.scope,
				nativeSessionId: binding.nativeSessionId,
			})
		) {
			return null;
		}
		const result = await read(observed.scope.cwd, binding.nativeSessionId, {
			configDir: observed.accountDir,
			limit: TRANSCRIPT_RESUME_READ_LIMIT,
			nativeSessionBinding: binding,
		});
		if (
			ports.local.installationId() !== binding.host.identity ||
			!(await observed.recheck?.()) ||
			canonicalJson(select()) !== canonicalJson(selection) ||
			result.source?.provider !== 'grok' ||
			result.source.status !== 'available' ||
			!matchesNativeSessionBinding(binding, result.nativeSessionBinding)
		)
			return null;
		return transcriptMessagesToLogEntries(stripSynopsisTurns(result.messages));
	};
}
