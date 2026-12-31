/**
 * Builds the process-listener dependency object from main/index.ts module
 * state and wires it into the process-listeners module, plus the WakaTime
 * heartbeat listener.
 *
 * Extracted from main/index.ts's setupProcessListeners() (Phase 5
 * refactoring). Named as a sibling to process-listeners/ rather than nested
 * inside it, since process-listeners/index.ts already exports a function
 * literally named setupProcessListeners - nesting this here would create a
 * same-directory import that shadows itself.
 */

import type { ProcessManager } from '../process-manager';
import type { WebServer } from '../web-server';
import type { AgentDetector } from '../agents';
import type { CueEngine } from '../cue/cue-engine';
import type { PluginEventBusImpl } from '../plugins/plugin-event-bus';
import type { SafeSendFn } from '../utils/safe-send';
import type { WakaTimeManager } from '../wakatime-manager';
import type { getSettingsStore } from '../stores';
import { resolveEncoreFeatures } from '../../shared/encoreFeatureDefaults';
import { setupProcessListeners } from '../process-listeners';
import { setupWakaTimeListener } from '../process-listeners/wakatime-listener';
import { setupCotExportListener } from '../process-listeners/cot-export-listener';
import { getCotConfigStore } from '../cot-export/config-store';
import { peekCotAgentId, resolveCotTarget } from '../cot-export/resolve-agent';
import type { CotResolverDeps } from '../cot-export/resolve-agent';
import { getCotWriter } from '../cot-export/runtime';
import { getCrossAgentConsultParties } from '../cross-agent/cross-agent-router';
import { getSessionsStore } from '../stores/getters';
import { setupTokenSpeedListener } from '../process-listeners/token-speed-listener';
import { powerManager } from '../power-manager';
import { groupChatEmitters } from '../group-chat/emitters';
import { desktopGroupChatEngine, desktopLauncherFor } from '../group-chat/desktop-engine';
import {
	updateParticipant,
	loadGroupChat,
	updateGroupChat,
	getParticipant,
} from '../group-chat/group-chat-storage';
import {
	appendToGroupChatBuffer,
	getGroupChatBufferedOutput,
	clearGroupChatBuffer,
} from '../group-chat/output-buffer';
import { parseParticipantSessionId } from '../group-chat/session-parser';
import { extractTextFromStreamJson } from '../group-chat/output-parser';
import {
	REGEX_MODERATOR_SESSION,
	REGEX_AI_SUFFIX,
	REGEX_AI_TAB_ID,
	REGEX_BATCH_SESSION,
	REGEX_SYNOPSIS_SESSION,
	debugLog,
} from '../constants';
import { logger } from '../utils/logger';
import { capabilitySnapshots } from '../agents/capability-snapshot';
import { getAgentDefinition } from '../agents/definitions';
import { resolveAgentAccountDir } from '../agents/provider-account-dirs';
import {
	DEFAULT_CONTEXT_WINDOWS,
	FALLBACK_CONTEXT_WINDOW,
	getContextWindowForAgent,
} from '../../shared/agentConstants';
import type { AgentId } from '../../shared/agentIds';
import { findSessionForParticipantName } from '../../shared/group-chat-types';

export interface ProcessListenersWiringDependencies {
	getProcessManager: () => ProcessManager | null;
	getWebServer: () => WebServer | null;
	getAgentDetector: () => AgentDetector | null;
	getCueEngine: () => CueEngine | null;
	getPluginEventBus: () => PluginEventBusImpl | null;
	safeSend: SafeSendFn;
	settingsStore: ReturnType<typeof getSettingsStore>;
	wakatimeManager: WakaTimeManager;
}

export function wireProcessListeners(deps: ProcessListenersWiringDependencies): void {
	const processManager = deps.getProcessManager();
	if (!processManager) return;

	setupProcessListeners(processManager, {
		getProcessManager: deps.getProcessManager,
		getWebServer: deps.getWebServer,
		getAgentDetector: deps.getAgentDetector,
		safeSend: deps.safeSend,
		powerManager,
		groupChatEmitters,
		emitPluginEvent: (event) => deps.getPluginEventBus()?.emit(event),
		groupChatEngine: desktopGroupChatEngine,
		groupChatLauncherFor: desktopLauncherFor,
		groupChatStorage: {
			loadGroupChat,
			updateGroupChat,
			updateParticipant,
		},
		outputBuffer: {
			appendToGroupChatBuffer,
			getGroupChatBufferedOutput,
			clearGroupChatBuffer,
		},
		outputParser: {
			extractTextFromStreamJson,
			parseParticipantSessionId,
		},
		debugLog,
		patterns: {
			REGEX_MODERATOR_SESSION,
			REGEX_AI_SUFFIX,
			REGEX_AI_TAB_ID,
			REGEX_BATCH_SESSION,
			REGEX_SYNOPSIS_SESSION,
		},
		logger,
		getCueEngine: deps.getCueEngine,
		isCueEnabled: () => resolveEncoreFeatures(deps.settingsStore.get('encoreFeatures')).maestroCue,
		getSshRemoteByName: (name: string) => {
			const remotes = deps.settingsStore.get('sshRemotes', []);
			return remotes.find((r) => r.name === name) ?? null;
		},
		getParticipantAccountDir: (participantName: string) => {
			const sessions = getSessionsStore().get('sessions', []);
			const agent = findSessionForParticipantName(participantName, sessions);
			return agent && resolveAgentAccountDir(agent.id);
		},
		getAgentContextWindow: (agentId: string) => {
			// This provider-only callback cannot bind Grok metadata to the selected
			// account/model/version. Keep its canonical unknown fallback; explicit
			// user overrides are resolved separately by the launch/session callers.
			if (agentId === 'grok') return getContextWindowForAgent(agentId);

			// Prefer a runtime-discovered context window from the capability
			// snapshot if one was probed. Falls back to the static table and
			// finally to the agent definition's configOption default.
			const snapshot = capabilitySnapshots.get(agentId);
			if (typeof snapshot?.contextWindow === 'number' && snapshot.contextWindow > 0) {
				return snapshot.contextWindow;
			}
			const def = getAgentDefinition(agentId);
			const contextOpt = def?.configOptions?.find((o) => o.key === 'contextWindow');
			const fallbackDefault =
				typeof contextOpt?.default === 'number' ? contextOpt.default : FALLBACK_CONTEXT_WINDOW;
			return DEFAULT_CONTEXT_WINDOWS[agentId as AgentId] ?? fallbackDefault;
		},
	});

	// WakaTime heartbeat listener (query-complete -> heartbeat, exit -> cleanup)
	setupWakaTimeListener(processManager, deps.wakatimeManager, deps.settingsStore);

	setupTokenSpeedListener(processManager, deps.settingsStore);

	wireCotExportListener(processManager);
}

/**
 * Hooks the per-agent turn log up to the process manager, with the app's own
 * store, writer, and agent list. See `process-listeners/cot-export-listener.ts`.
 *
 * A fault here must not keep Maestro from starting, so it is caught. The log
 * line is plain on purpose: agents can read Maestro's logs.
 */
function wireCotExportListener(processManager: ProcessManager): void {
	try {
		const resolverDeps: CotResolverDeps = {
			getSessions: () => getSessionsStore().get('sessions', []),
			getGroupChatParticipant: getParticipant,
			getConsultParties: getCrossAgentConsultParties,
		};
		setupCotExportListener(processManager, {
			store: getCotConfigStore(),
			writer: getCotWriter(),
			resolver: {
				peekAgentId: (processSessionId) => peekCotAgentId(processSessionId, resolverDeps),
				resolveTarget: (processSessionId) => resolveCotTarget(processSessionId, resolverDeps),
			},
		});
	} catch (error) {
		logger.warn('A process turn listener could not be set up', 'ProcessListeners', {
			error: error instanceof Error ? error.name : typeof error,
		});
	}
}
