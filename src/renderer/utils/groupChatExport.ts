/**
 * @file groupChatExport.ts
 * @description Export utility for Group Chat conversations.
 *
 * Thin domain adapter over htmlConversationExport.ts that computes group chat
 * statistics, participant metadata, and embedded images.
 */

import type { GroupChat, GroupChatMessage, GroupChatHistoryEntry, Theme } from '../types';
import {
	formatCost,
	formatDurationCompact,
	formatTokens,
	formatTimestamp,
} from '../../shared/formatters';
import { computeGroupChatActivity } from '../../shared/groupChatActivity';
import { escapeHtml } from '../../shared/stringUtils';
import {
	downloadHtmlExport,
	renderConversationExportHtml,
	renderExportMarkdown,
} from './htmlConversationExport';
import { logger } from './logger';

const PARTICIPANTS_CSS = `
    .participants {
      display: flex;
      flex-wrap: wrap;
      gap: 0.5rem;
    }

    .participant {
      display: flex;
      align-items: center;
      gap: 0.5rem;
      background-color: var(--bg-secondary);
      padding: 0.5rem 0.75rem;
      border-radius: 0.375rem;
      font-size: 0.875rem;
    }

    .participant-color {
      width: 0.75rem;
      height: 0.75rem;
      border-radius: 50%;
    }

    .participant-name {
      font-weight: 500;
    }

    .participant-agent {
      color: var(--text-dim);
      font-size: 0.75rem;
    }
`;

/**
 * Wall clock between the first and last message.
 *
 * Reported alongside working time, never instead of it: a group chat is a room
 * rather than a task, so its span counts every night it sat idle.
 */
function formatSpan(messages: GroupChatMessage[]): string {
	if (messages.length < 2) return '0m';

	const firstTimestamp = new Date(messages[0].timestamp).getTime();
	const lastTimestamp = new Date(messages[messages.length - 1].timestamp).getTime();
	return formatDurationCompact(lastTimestamp - firstTimestamp);
}

/**
 * Get participant color or default
 */
function getParticipantColor(groupChat: GroupChat, from: string, theme: Theme): string {
	if (from === 'user') return theme.colors.accent;
	if (from === 'moderator') return theme.colors.warning;

	const participant = groupChat.participants.find(
		(p) => p.name.toLowerCase() === from.toLowerCase()
	);
	return participant?.color || theme.colors.textDim;
}

/**
 * Generate the HTML export content with theme colors
 */
export function generateGroupChatExportHtml(
	groupChat: GroupChat,
	messages: GroupChatMessage[],
	history: GroupChatHistoryEntry[],
	images: Record<string, string>,
	theme: Theme
): string {
	const agentMessages = messages.filter((m) => m.from !== 'user' && m.from !== 'moderator').length;

	// Working time, tokens, and cost come from the history log rather than the
	// chat log - a message carries no duration or usage, a turn does - and use
	// the same math the info overlay shows, so an export can't disagree with the
	// app about how much work the chat did.
	const activity = computeGroupChatActivity(history);
	const span = formatSpan(messages);

	const participantsHtml = groupChat.participants
		.map(
			(p) => `
      <div class="participant">
        <span class="participant-color" style="background-color: ${p.color || theme.colors.textDim}"></span>
        <span class="participant-name">${escapeHtml(p.name)}</span>
        <span class="participant-agent">${escapeHtml(p.agentId)}</span>
      </div>`
		)
		.join('\n');

	const extraSectionsHtml =
		groupChat.participants.length > 0
			? `
    <section class="section">
      <h2 class="section-title">Participants</h2>
      <div class="participants">
        ${participantsHtml}
      </div>
    </section>
`
			: '';

	return renderConversationExportHtml({
		documentTitle: `${groupChat.name} - Maestro Group Chat Export`,
		heading: groupChat.name,
		subtitle: `Group Chat Export - ${formatTimestamp(groupChat.createdAt, 'full')}`,
		statsColumns: 3,
		stats: [
			{ value: groupChat.participants.length, label: 'Agents' },
			{ value: messages.length, label: 'Messages' },
			{ value: agentMessages, label: 'Agent Replies' },
			{
				value: formatDurationCompact(activity.workingTimeMs),
				label: 'Working',
				title: `Time agents spent working, idle gaps excluded. Chat spans ${span} since the first message.`,
			},
			// A dash rather than a zero: a chat whose turns reported no usage is
			// unknown, not free.
			{
				value: activity.turnsWithTokens > 0 ? formatTokens(activity.tokenCount) : '-',
				label: 'Tokens',
			},
			{
				value: activity.turnsWithCost > 0 ? formatCost(activity.costUsd) : '-',
				label: 'Cost',
			},
		],
		details: [
			{ label: 'Group Chat ID', value: groupChat.id },
			{ label: 'Created', value: formatTimestamp(groupChat.createdAt, 'full') },
			{ label: 'Moderator', value: groupChat.moderatorAgentId },
		],
		extraCss: PARTICIPANTS_CSS,
		extraSectionsHtml,
		messages: messages.map((msg) => ({
			from: msg.from,
			color: getParticipantColor(groupChat, msg.from, theme),
			isUser: msg.from === 'user',
			timestamp: msg.timestamp,
			contentHtml: renderExportMarkdown(msg.content, images),
			readOnly: msg.readOnly,
		})),
		theme,
	});
}

/**
 * Download the group chat as an HTML file
 */
export async function downloadGroupChatExport(
	groupChat: GroupChat,
	messages: GroupChatMessage[],
	history: GroupChatHistoryEntry[],
	theme: Theme
): Promise<void> {
	// Fetch images from the main process
	let images: Record<string, string> = {};
	try {
		images = await window.maestro.groupChat.getImages(groupChat.id);
	} catch (error) {
		logger.warn('Failed to fetch images for export:', undefined, error);
	}

	const html = generateGroupChatExportHtml(groupChat, messages, history, images, theme);
	const filename = `${groupChat.name.replace(/[^a-z0-9]/gi, '-').toLowerCase()}-export.html`;
	downloadHtmlExport(html, filename);
}
