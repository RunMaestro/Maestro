/**
 * Usage statistics listener.
 * Handles usage stats from AI responses, including group chat participant/moderator updates.
 */

import type { ProcessManager } from '../process-manager';
import { GROUP_CHAT_PREFIX, type ProcessListenerDependencies, type UsageStats } from './types';
import { FALLBACK_CONTEXT_WINDOW } from '../../shared/agentConstants';
import type { ToolType } from '../../shared/types';
import { appendUsageCapture } from './context-timeline-log';
import { resolveGaugeTokenStats } from '../../shared/contextOccupancy';
import {
	getGroupChatTurnAgentType,
	recordGroupChatTurnUsage,
} from '../group-chat/group-chat-turn-metrics';

/**
 * Sets up the usage listener for token/cost statistics.
 * Handles:
 * - Group chat participant usage updates
 * - Group chat moderator usage updates
 * - Regular process usage forwarding to renderer
 */
export function setupUsageListener(
	processManager: ProcessManager,
	deps: Pick<
		ProcessListenerDependencies,
		| 'safeSend'
		| 'outputParser'
		| 'groupChatEmitters'
		| 'groupChatStorage'
		| 'usageAggregator'
		| 'logger'
		| 'patterns'
	>
): void {
	const {
		safeSend,
		outputParser,
		groupChatEmitters,
		groupChatStorage,
		usageAggregator,
		logger,
		patterns,
	} = deps;
	const { REGEX_MODERATOR_SESSION } = patterns;

	/**
	 * How full the context window is after this event, or null when the event
	 * cannot say. Claude's top-level fields sum every API call of the turn, so the
	 * reading comes from the last call's snapshot, as it does for a normal tab. The
	 * agent type decides whether cached input is on top of the input or inside it.
	 * Without a snapshot a sum larger than the window is not a measurement.
	 */
	const readContext = (
		sessionId: string,
		usageStats: UsageStats
	): { contextUsage: number; tokenCount: number } | null => {
		const occupancy = resolveGaugeTokenStats(usageStats);
		const tokenCount = usageAggregator.calculateContextTokens(
			{
				inputTokens: occupancy.inputTokens ?? 0,
				outputTokens: occupancy.outputTokens ?? 0,
				cacheReadInputTokens: occupancy.cacheReadInputTokens ?? 0,
				cacheCreationInputTokens: occupancy.cacheCreationInputTokens ?? 0,
			},
			getGroupChatTurnAgentType(sessionId) as ToolType | undefined
		);
		const window =
			usageStats.contextWindow > 0 ? usageStats.contextWindow : FALLBACK_CONTEXT_WINDOW;
		if (tokenCount > window) return null;
		return { contextUsage: Math.round((tokenCount / window) * 100), tokenCount };
	};

	// Handle usage statistics from AI responses
	processManager.on('usage', (sessionId: string, usageStats: UsageStats) => {
		// Fast path: skip regex for non-group-chat sessions (performance optimization)
		// A window correction carries zeroed tokens and cost for a turn already
		// counted, so a group chat card reading it would drop to 0% and $0.
		const isGroupChatSession =
			sessionId.startsWith(GROUP_CHAT_PREFIX) && !usageStats.contextWindowCorrectionOnly;

		// Fold the event into this turn's ledger. The participant/moderator stats
		// below are a CONTEXT snapshot (how full the window is right now), which
		// is a different fact from how many tokens the turn burned - only the
		// ledger can answer the second one, and the chat's totals need it.
		if (isGroupChatSession) {
			recordGroupChatTurnUsage(sessionId, usageStats);
		}

		// Handle group chat participant usage - update participant stats
		const participantUsageInfo = isGroupChatSession
			? outputParser.parseParticipantSessionId(sessionId)
			: null;
		if (participantUsageInfo) {
			const { groupChatId, participantName } = participantUsageInfo;

			const context = readContext(sessionId, usageStats);

			// Update participant with usage stats (skip context update if accumulated)
			const updateData: {
				contextUsage?: number;
				tokenCount?: number;
				totalCost: number;
			} = {
				totalCost: usageStats.totalCostUsd,
			};
			if (context) {
				updateData.contextUsage = context.contextUsage;
				updateData.tokenCount = context.tokenCount;
			}

			groupChatStorage
				.updateParticipant(groupChatId, participantName, updateData)
				.then((updatedChat) => {
					// Emit participants changed so UI updates
					// Note: updateParticipant returns the updated chat, avoiding extra DB read
					groupChatEmitters.emitParticipantsChanged?.(groupChatId, updatedChat.participants);
				})
				.catch((err) => {
					logger.error('[GroupChat] Failed to update participant usage', 'ProcessListener', {
						error: String(err),
						participant: participantName,
					});
				});
			// Still send to renderer for consistency
		}

		// Handle group chat moderator usage - emit for UI
		const moderatorUsageMatch = isGroupChatSession
			? sessionId.match(REGEX_MODERATOR_SESSION)
			: null;
		if (moderatorUsageMatch) {
			const groupChatId = moderatorUsageMatch[1];
			// With no reading, -1 tells the handler to keep the previous values.
			// Cost is always updated.
			groupChatEmitters.emitModeratorUsage?.(groupChatId, {
				...(readContext(sessionId, usageStats) ?? { contextUsage: -1, tokenCount: -1 }),
				totalCost: usageStats.totalCostUsd,
			});
		}

		// Record the RAW capture before it goes out, and stamp the assigned seq
		// onto the very payload renderers receive. A renderer hydrating from the
		// main-side log can then dedup live events against hydrated ones by seq
		// instead of guessing (finding S1). Group-chat, Auto Run batch, and synopsis
		// events get a seq but are not kept: the timeline never shows them.
		usageStats.captureSeq = appendUsageCapture(sessionId, usageStats);

		safeSend('process:usage', sessionId, usageStats);
	});
}
