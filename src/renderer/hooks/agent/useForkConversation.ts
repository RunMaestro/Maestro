import { useCallback } from 'react';
import type { LogEntry } from '../../types';
import { isTranscriptParked } from '../../../shared/parkedTranscript';
import { TRANSCRIPT_NOT_LOADED } from '../../services/parkedTranscripts';
import {
	createTabAtPosition,
	getTabDisplayName,
	getActiveTab,
	permissionModeFields,
	settleTabThinkingState,
} from '../../utils/tabHelpers';
import { filterYoloArgs } from '../../utils/agentArgs';
import { resolveTabPermissionMode } from '../../../shared/agentMetadata';
import { notifyToast } from '../../stores/notificationStore';
import { mapSessionTab, updateSessionWith, useSessionStore } from '../../stores/sessionStore';
import { captureException } from '../../utils/sentry';
import {
	codifyTurnSettings,
	projectTabProvider,
	resolveTabNativeProvider,
} from '../../utils/providerTabSessions';
import { prepareMaestroSystemPrompt } from '../../utils/spawnHelpers';
import { resolveTurnProvider } from '../../../shared/maestro-lib/agents/providerSwap';
import { hostedTargetOf, startHostedConversation } from '../../services/hostedTurns';

/**
 * Fork conversation at a log id into a new AI tab.
 *
 * PERF: Reads sessions / activeSessionId via getState() at click time so App
 * does not need a reactive `sessions` subscription for this handler.
 */
export function useForkConversation() {
	return useCallback((logId: string) => {
		const { sessions, activeSessionId } = useSessionStore.getState();
		const session = sessions.find((s) => s.id === activeSessionId);
		if (!session) return;

		const sourceTab = getActiveTab(session);
		if (!sourceTab) return;
		if (isTranscriptParked(sourceTab)) {
			// Only the newest rows are here. A fork would leave out the conversation before them.
			notifyToast({ type: 'error', title: 'Cannot Fork', message: TRANSCRIPT_NOT_LOADED });
			return;
		}

		// 1. Resolve the raw log index from the log ID.
		//    The caller passes a log ID (not a visual index) so that search-filtering
		//    and consecutive-entry collapsing in the UI cannot shift the fork point.
		const rawLogIndex = sourceTab.logs.findIndex((l) => l.id === logId);
		if (rawLogIndex === -1) return;

		if (
			resolveTabNativeProvider(sourceTab, session) === 'grok' ||
			resolveTurnProvider(sourceTab, session) === 'grok'
		) {
			// The path below is a prompt-based context fork. Rendered log indices
			// cannot identify Grok's native targetPromptIndex or preserve its tool
			// ancestry. Do not substitute it for an unavailable native mutation.
			const busy = sourceTab.state === 'busy' || sourceTab.awaitingSessionId;
			notifyToast({
				type: 'warning',
				title: busy ? 'Grok conversation is busy' : 'Grok native fork unavailable',
				message: busy
					? 'Wait for the current turn to finish or stop it before forking. Native Grok forks are not yet supported in Maestro.'
					: 'Maestro cannot yet fork Grok native history at this message. Use Grok CLI to create a native fork, then open that session in Maestro. Copying text into a new prompt would create a separate context conversation.',
				sessionId: session.id,
				tabId: sourceTab.id,
			});
			return;
		}

		// AI responses may span multiple raw stdout entries when chunks arrive
		// more than 500ms apart (see useBatchedSessionUpdates). The UI's
		// `collapsedLogs` merges consecutive non-user/tool/thinking entries into
		// one visual block keyed by the FIRST entry's id, so the clicked logId
		// points at the first chunk. Extend endIndex forward through the rest of
		// that block so the fork context includes the full AI response.
		let endIndex = rawLogIndex;
		const clickedSource = sourceTab.logs[rawLogIndex].source;
		if (clickedSource !== 'user' && clickedSource !== 'tool' && clickedSource !== 'thinking') {
			while (
				endIndex + 1 < sourceTab.logs.length &&
				sourceTab.logs[endIndex + 1].source !== 'user' &&
				sourceTab.logs[endIndex + 1].source !== 'tool' &&
				sourceTab.logs[endIndex + 1].source !== 'thinking'
			) {
				endIndex++;
			}
		}

		const slicedLogs = sourceTab.logs.slice(0, endIndex + 1);
		if (slicedLogs.length === 0) return;

		// 2. Format sliced logs as context (user, ai, stdout, and tool sources).
		//    In AI mode, AI response text is stored with source='stdout'
		//    (see useBatchedSessionUpdates), so stdout maps to 'Assistant' here.
		//    Only source='tool' represents actual tool output.
		const formattedContext = slicedLogs
			.filter(
				(log) =>
					log.text &&
					log.text.trim() &&
					(log.source === 'user' ||
						log.source === 'ai' ||
						log.source === 'stdout' ||
						log.source === 'tool')
			)
			.map((log) => {
				const role =
					log.source === 'user' ? 'User' : log.source === 'tool' ? 'Tool Output' : 'Assistant';
				return `${role}: ${log.text}`;
			})
			.join('\n\n');

		// 3. Build the context message (similar to Send-to-Agent)
		const sourceDisplayName = getTabDisplayName(sourceTab);
		const sessionName = session.name || session.projectRoot.split('/').pop() || 'Unknown';
		const forkTabName = `Forked: ${sourceDisplayName}`;

		const contextMessage = formattedContext
			? `# Forked Conversation

The following is a conversation forked from "${sessionName}" (tab: "${sourceDisplayName}") at message ${rawLogIndex + 1} of ${sourceTab.logs.length}. This is the conversation history up to the fork point.

---

${formattedContext}

---

# Continue

You are continuing this conversation from the fork point above. Briefly acknowledge the context and ask what the user would like to explore from here.`
			: 'No context available from the forked conversation.';

		// 4. Create a new AI tab within the existing session, right after the source tab
		const forkNotice: LogEntry = {
			id: `fork-notice-${Date.now()}`,
			timestamp: Date.now(),
			source: 'system',
			text: `Forked from tab "${sourceDisplayName}" at message ${rawLogIndex + 1} of ${sourceTab.logs.length}`,
		};

		// The fork carries the source tab's permission mode, resolved by the one rule
		// the toolbar pill and the composer use, stamped on the new tab so its pill and
		// this first turn agree. Never left implicit: a spawn with no mode plans
		// `standard`, which is not what the source tab shows.
		const forkPermissionMode = resolveTabPermissionMode(sourceTab);
		const estimatedTokens = slicedLogs
			.filter((log) => log.text && log.source !== 'system')
			.reduce((sum, log) => sum + Math.round((log.text?.length || 0) / 4), 0);
		const tokenInfo = estimatedTokens > 0 ? ` (~${estimatedTokens.toLocaleString()} tokens)` : '';
		const forkedToast = (tabId: string) =>
			notifyToast({
				type: 'success',
				title: 'Conversation Forked',
				message: `"${sourceDisplayName}" → "${forkTabName}"${tokenInfo}`,
				sessionId: session.id,
				tabId,
			});

		// A hosted agent's fork is the same tab in the same place; its host opens it and runs the
		// first turn, and records the context message as the tab's first user message.
		if (hostedTargetOf(session)) {
			void startHostedConversation(session, {
				afterTabId: sourceTab.id,
				name: forkTabName,
				prompt: contextMessage,
				fields: {
					logs: [forkNotice],
					saveToHistory: sourceTab.saveToHistory,
					...permissionModeFields(forkPermissionMode),
				},
			}).then((tabId) => {
				if (tabId) forkedToast(tabId);
			});
			return;
		}

		const userContextLog: LogEntry = {
			id: `fork-context-${Date.now()}`,
			timestamp: Date.now(),
			source: 'user',
			text: contextMessage,
		};

		const tabResult = createTabAtPosition(session, {
			afterTabId: sourceTab.id,
			name: forkTabName,
			logs: [forkNotice, userContextLog],
			saveToHistory: sourceTab.saveToHistory,
		});
		if (!tabResult) return;

		// A fork continues the source harness, independent of the agent default.
		tabResult.tab.tabProvider = resolveTabNativeProvider(sourceTab, session);
		const launchSession = projectTabProvider(session, tabResult.tab).agent;
		const newTabId = tabResult.tab.id;
		const sourceTabId = sourceTab.id;

		// 5. Commit new tab onto the live session (avoid stale snapshot spread).
		//    Mark the tab as busy since we're about to spawn.
		updateSessionWith(session.id, (s) => {
			const hasNewTab = s.aiTabs.some((t) => t.id === newTabId);
			let updatedTabs = s.aiTabs;
			const currentOrder = s.unifiedTabOrder || [];
			let updatedOrder = currentOrder;
			if (!hasNewTab) {
				const sourceIdx = s.aiTabs.findIndex((t) => t.id === sourceTabId);
				const insertIdx = sourceIdx >= 0 ? sourceIdx + 1 : s.aiTabs.length;
				const busyTab = {
					...tabResult.tab,
					...codifyTurnSettings(tabResult.tab, session),
					...permissionModeFields(forkPermissionMode),
					state: 'busy' as const,
					thinkingStartTime: Date.now(),
					awaitingSessionId: true,
				};
				updatedTabs = [...s.aiTabs.slice(0, insertIdx), busyTab, ...s.aiTabs.slice(insertIdx)];
				const newTabRef = { type: 'ai' as const, id: newTabId };
				if (!currentOrder.some((ref) => ref.type === 'ai' && ref.id === newTabId)) {
					const sourceOrderIdx = currentOrder.findIndex(
						(ref) => ref.type === 'ai' && ref.id === sourceTabId
					);
					updatedOrder =
						sourceOrderIdx >= 0
							? [
									...currentOrder.slice(0, sourceOrderIdx + 1),
									newTabRef,
									...currentOrder.slice(sourceOrderIdx + 1),
								]
							: [...currentOrder, newTabRef];
				}
			}
			return {
				...s,
				state: 'busy',
				busySource: 'ai',
				thinkingStartTime: Date.now(),
				aiTabs: updatedTabs,
				activeTabId: newTabId,
				activeFileTabId: null,
				activeBrowserTabId: null,
				activeSketchTabId: null,
				activeTerminalTabId: null,
				inputMode: 'ai' as const,
				unifiedTabOrder: updatedOrder,
			};
		});

		// 6. Toast
		forkedToast(newTabId);

		// 7. Spawn agent async (follows Send-to-Agent pattern)
		(async () => {
			try {
				const agent = await window.maestro.agents.get(launchSession.toolType);
				if (!agent) throw new Error(`${launchSession.toolType} agent not found`);

				const isReadOnly = forkPermissionMode === 'readonly';
				const baseArgs = agent.args ?? [];
				const commandToUse = agent.path || agent.command;
				if (!commandToUse) {
					throw new Error(`${launchSession.toolType} agent has no command configured`);
				}

				const effectivePrompt = contextMessage;

				const appendSystemPrompt = await prepareMaestroSystemPrompt({
					session: launchSession,
					activeTabId: newTabId,
				});

				const spawnSessionId = `${session.id}-ai-${newTabId}`;
				await window.maestro.process.spawn({
					sessionId: spawnSessionId,
					toolType: launchSession.toolType,
					cwd: session.cwd,
					command: commandToUse,
					args: isReadOnly ? filterYoloArgs(baseArgs, agent) : [...baseArgs],
					prompt: effectivePrompt,
					appendSystemPrompt,
					readOnlyMode: isReadOnly,
					permissionMode: forkPermissionMode,
					sessionCustomPath: launchSession.customPath,
					sessionCustomArgs: launchSession.customArgs,
					sessionAdditionalDirectories: session.additionalDirectories,
					sessionCustomEnvVars: launchSession.customEnvVars,
					sessionCustomModel: launchSession.customModel,
					sessionCustomEffort: launchSession.customEffort,
					sessionCyberAccessProgram: launchSession.cyberAccessProgram,
					sessionCustomContextWindow: launchSession.customContextWindow,
					sessionSshRemoteConfig: session.sessionSshRemoteConfig,
				});
			} catch (error) {
				captureException(error, {
					extra: {
						sessionId: session.id,
						toolType: launchSession.toolType,
						newTabId,
						operation: 'fork-conversation-spawn',
					},
				});
				const errorLog: LogEntry = {
					id: `error-${Date.now()}`,
					timestamp: Date.now(),
					source: 'system',
					text: `Error: Failed to spawn agent - ${(error as Error).message}`,
				};
				// Settle only the fork's tab: another tab mid-turn keeps the agent busy.
				updateSessionWith(session.id, (s) =>
					settleTabThinkingState(
						{
							...s,
							aiTabs: mapSessionTab(s.aiTabs, newTabId, (tab) => ({
								...tab,
								awaitingSessionId: false,
								logs: [...tab.logs, errorLog],
							})),
						},
						newTabId
					)
				);
			}
		})();
	}, []);
}
