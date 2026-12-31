/**
 * @file tabExport.ts
 * @description Export utility for AI tab conversations.
 *
 * Thin domain adapter over htmlConversationExport.ts for individual tab
 * conversations, session metadata, and usage statistics.
 */

import type { AITab, LogEntry, Theme, UsageStats } from '../types';
import { getTabDisplayName } from './tabHelpers';
import { formatTimestamp } from '../../shared/formatters';
import { reportedInputTokens } from '../../shared/modelUsage';
import {
	computeTabConversationStats,
	formatConversationDuration,
} from '../../shared/tabConversationStats';
import {
	downloadHtmlExport,
	renderConversationExportHtml,
	renderExportMarkdown,
	type ExportDetailRow,
} from './htmlConversationExport';

/**
 * Get color for log entry source
 */
function getSourceColor(source: LogEntry['source'], theme: Theme): string {
	switch (source) {
		case 'user':
			return theme.colors.accent;
		case 'ai':
		case 'stdout':
			return theme.colors.success;
		case 'error':
		case 'stderr':
			return theme.colors.error;
		case 'system':
			return theme.colors.warning;
		case 'thinking':
			return theme.colors.textDim;
		case 'tool':
			return theme.colors.accentDim;
		default:
			return theme.colors.textMain;
	}
}

/**
 * Get display label for log entry source
 */
function getSourceLabel(source: LogEntry['source']): string {
	switch (source) {
		case 'user':
			return 'User';
		case 'ai':
		case 'stdout':
			return 'AI';
		case 'error':
		case 'stderr':
			return 'Error';
		case 'system':
			return 'System';
		case 'thinking':
			return 'Thinking';
		case 'tool':
			return 'Tool';
		default:
			return source;
	}
}

/**
 * Format usage stats for display
 */
function formatUsageStats(stats: UsageStats | undefined): string {
	if (!stats) return 'N/A';

	const parts: string[] = [];
	const inputTokens = reportedInputTokens(stats);
	if (inputTokens) parts.push(`${inputTokens.toLocaleString()} input`);
	if (stats.outputTokens) parts.push(`${stats.outputTokens.toLocaleString()} output`);
	if (stats.totalCostUsd) parts.push(`$${stats.totalCostUsd.toFixed(4)}`);

	return parts.length > 0 ? parts.join(' \u00b7 ') : 'N/A';
}

/**
 * Generate the HTML export content with theme colors
 */
export function generateTabExportHtml(
	tab: AITab,
	session: { name: string; cwd: string; toolType: string },
	theme: Theme
): string {
	// Counts and span come from the shared helper, so the figures printed here
	// are the same ones the Context Details popover shows live in the app.
	const conversation = computeTabConversationStats(tab.logs);
	const tabName = getTabDisplayName(tab);

	const details: ExportDetailRow[] = [];
	if (tab.agentSessionId) {
		details.push({ label: 'Session ID', value: tab.agentSessionId });
	}
	details.push(
		{ label: 'Session Name', value: session.name },
		{ label: 'Agent', value: session.toolType },
		{ label: 'Working Directory', value: session.cwd },
		{ label: 'Created', value: formatTimestamp(tab.createdAt, 'full') },
		{ label: 'Usage', value: formatUsageStats(tab.usageStats) }
	);

	return renderConversationExportHtml({
		documentTitle: `${tabName} - Maestro Tab Export`,
		heading: tabName,
		subtitle: `Tab Export - ${formatTimestamp(tab.createdAt, 'full')}`,
		statsColumns: 4,
		stats: [
			{ value: conversation.totalMessages, label: 'Messages' },
			{ value: conversation.userMessages, label: 'User' },
			{ value: conversation.aiMessages, label: 'AI' },
			{ value: formatConversationDuration(conversation.durationMs), label: 'Duration' },
		],
		details,
		messages: conversation.logs.map((log) => ({
			from: getSourceLabel(log.source),
			color: getSourceColor(log.source, theme),
			isUser: log.source === 'user',
			timestamp: log.timestamp,
			contentHtml: renderExportMarkdown(log.text),
			readOnly: log.readOnly,
		})),
		theme,
	});
}

/**
 * Download the tab conversation as an HTML file
 */
export async function downloadTabExport(
	tab: AITab,
	session: { name: string; cwd: string; toolType: string },
	theme: Theme
): Promise<void> {
	const html = generateTabExportHtml(tab, session, theme);

	const filename = tab.name
		? tab.name.replace(/[^a-z0-9]/gi, '-').toLowerCase()
		: tab.agentSessionId
			? tab.agentSessionId.split('-')[0].toLowerCase()
			: 'tab';

	downloadHtmlExport(html, `${filename}-export.html`);
}
