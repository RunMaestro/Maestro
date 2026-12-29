/**
 * GroupChatInfoOverlay.tsx
 *
 * Info overlay for displaying Group Chat metadata, paths, and session IDs.
 * Provides copy-to-clipboard functionality for IDs and paths, and
 * an "Open in Finder" button for the chat directory.
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { safeClipboardWrite } from '../utils/clipboard';
import {
	Copy,
	FolderOpen,
	Users,
	MessageSquare,
	Bot,
	Clock,
	Coins,
	DollarSign,
	ExternalLink,
	Download,
} from 'lucide-react';
import { openUrl } from '../utils/openUrl';
import { buildMaestroUrl } from '../utils/buildMaestroUrl';
import type { Theme, GroupChat, GroupChatMessage, GroupChatHistoryEntry } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { Modal } from './ui/Modal';
import { GhostIconButton } from './ui/GhostIconButton';
import { StatCard } from './widgets/output/StatCard';
import { downloadGroupChatExport } from '../utils/groupChatExport';
import { logger } from '../utils/logger';
import { computeGroupChatActivity } from '../../shared/groupChatActivity';
import { formatCost, formatDurationCompact, formatTokens } from '../../shared/formatters';
import { hostShellAvailable } from '../services/hostShell';

interface GroupChatInfoOverlayProps {
	theme: Theme;
	isOpen: boolean;
	groupChat: GroupChat;
	messages: GroupChatMessage[];
	onClose: () => void;
	onOpenModeratorSession?: (sessionId: string) => void;
}

/**
 * Individual info row with label, value, and optional copy button
 */
interface InfoRowProps {
	theme: Theme;
	label: string;
	value: string;
	onCopy?: () => void;
}

function InfoRow({ theme, label, value, onCopy }: InfoRowProps) {
	return (
		<div className="flex items-start justify-between gap-4 py-2">
			<span className="text-sm shrink-0" style={{ color: theme.colors.textDim }}>
				{label}
			</span>
			<div className="flex items-center gap-2 min-w-0">
				<span
					className="text-sm font-mono truncate text-right"
					style={{ color: theme.colors.textMain }}
					title={value}
				>
					{value}
				</span>
				{onCopy && (
					<GhostIconButton
						onClick={onCopy}
						className="shrink-0"
						color={theme.colors.textDim}
						title="Copy to clipboard"
						ariaLabel="Copy to clipboard"
					>
						<Copy className="w-3 h-3" />
					</GhostIconButton>
				)}
			</div>
		</div>
	);
}

export function GroupChatInfoOverlay({
	theme,
	isOpen,
	groupChat,
	messages,
	onClose,
	onOpenModeratorSession,
}: GroupChatInfoOverlayProps): JSX.Element | null {
	const [isExporting, setIsExporting] = useState(false);
	const [history, setHistory] = useState<GroupChatHistoryEntry[]>([]);

	// Working time, tokens, and cost all come from the history log rather than
	// the chat log: a message carries no duration or usage, a turn does.
	useEffect(() => {
		if (!isOpen) return;
		let cancelled = false;
		window.maestro.groupChat
			.getHistory(groupChat.id)
			.then((entries) => {
				if (!cancelled) setHistory(entries);
			})
			.catch((error) => {
				logger.warn('Failed to load group chat history for stats:', undefined, error);
			});
		return () => {
			cancelled = true;
		};
	}, [isOpen, groupChat.id]);

	const copyToClipboard = useCallback(async (text: string) => {
		await safeClipboardWrite(text);
	}, []);

	const openInFinder = useCallback(() => {
		// Get the parent directory (remove /images from path)
		const chatDir = groupChat.imagesDir.replace(/\/images\/?$/, '');
		window.maestro.shell.openPath(chatDir);
	}, [groupChat.imagesDir]);

	const handleExport = useCallback(async () => {
		if (isExporting) return;
		setIsExporting(true);
		try {
			// Fetch history entries
			let history: GroupChatHistoryEntry[] = [];
			try {
				history = await window.maestro.groupChat.getHistory(groupChat.id);
			} catch (error) {
				logger.warn('Failed to fetch history for export:', undefined, error);
			}

			await downloadGroupChatExport(groupChat, messages, history, theme);
		} catch (error) {
			logger.error('Export failed:', undefined, error);
		} finally {
			setIsExporting(false);
		}
	}, [groupChat, messages, isExporting, theme]);

	// Calculate statistics
	const stats = useMemo(() => {
		const userMessages = messages.filter((m) => m.from === 'user').length;
		// Agent messages are those from participants (not user or moderator)
		const agentMessages = messages.filter(
			(m) => m.from !== 'user' && m.from !== 'moderator'
		).length;
		const moderatorMessages = messages.filter((m) => m.from === 'moderator').length;

		// Wall clock between the first and last message. Kept only as a caveat on
		// the working-time card: a chat is a room, not a task, so the span counts
		// every night it sat idle and must never be presented as effort.
		let spanMs = 0;
		if (messages.length >= 2) {
			spanMs =
				new Date(messages[messages.length - 1].timestamp).getTime() -
				new Date(messages[0].timestamp).getTime();
		}

		return {
			totalMessages: messages.length,
			userMessages,
			agentMessages,
			moderatorMessages,
			participantCount: groupChat.participants.length,
			spanMs,
		};
	}, [messages, groupChat.participants.length]);

	const activity = useMemo(() => computeGroupChatActivity(history), [history]);

	const workingTitle = useMemo(() => {
		const span = `Chat spans ${formatDurationCompact(stats.spanMs)} since the first message.`;
		if (!activity.totalTurns) return `No turns recorded yet. ${span}`;
		return activity.measuredTurns === activity.totalTurns
			? `Time agents spent working, idle gaps excluded. ${span}`
			: `Time agents spent working, idle gaps excluded. ${activity.totalTurns - activity.measuredTurns} of ${activity.totalTurns} turns have no measured time, so their work is estimated from how close together they ran. ${span}`;
	}, [activity, stats.spanMs]);

	if (!isOpen) return null;

	return (
		<Modal
			theme={theme}
			// The chat name lives here rather than in the header row, which had no
			// room for it on a phone. See GroupChatHeader's left zone.
			title={`Group Chat: ${groupChat.name}`}
			priority={MODAL_PRIORITIES.GROUP_CHAT_INFO}
			onClose={onClose}
			width={600}
			closeOnBackdropClick
		>
			<div className="space-y-4">
				{/* Statistics Cards */}
				<div className="grid grid-cols-3 phone:grid-cols-2 gap-3">
					<StatCard
						theme={theme}
						icon={Users}
						label="Agents"
						value={stats.participantCount}
						displayValue={String(stats.participantCount)}
					/>
					<StatCard
						theme={theme}
						icon={MessageSquare}
						label="Messages"
						value={stats.totalMessages}
						displayValue={String(stats.totalMessages)}
					/>
					<StatCard
						theme={theme}
						icon={Bot}
						label="Agent Replies"
						value={stats.agentMessages}
						displayValue={String(stats.agentMessages)}
					/>
					<div title={workingTitle}>
						<StatCard
							theme={theme}
							icon={Clock}
							label="Working"
							value={activity.workingTimeMs}
							displayValue={formatDurationCompact(activity.workingTimeMs)}
						/>
					</div>
					{/* Tokens and cost are omitted rather than zeroed when no turn
					    reported usage: a chat that predates per-turn accounting is
					    UNKNOWN, and a zero would read as free. */}
					<div
						title={
							activity.turnsWithTokens > 0
								? `${activity.tokenCount.toLocaleString()} tokens across ${activity.turnsWithTokens} of ${activity.totalTurns} turns (input, output, and cache).`
								: 'No turn in this chat reported token usage yet.'
						}
					>
						<StatCard
							theme={theme}
							icon={Coins}
							label="Tokens"
							value={activity.tokenCount}
							displayValue={activity.turnsWithTokens > 0 ? formatTokens(activity.tokenCount) : '-'}
						/>
					</div>
					<div
						title={
							activity.turnsWithCost > 0
								? `Covers ${activity.turnsWithCost} of ${activity.totalTurns} turns${activity.turnsWithEstimatedCost > 0 ? `, ${activity.turnsWithEstimatedCost} of them estimated from list prices` : ''}.`
								: 'No turn in this chat has a cost.'
						}
					>
						<StatCard
							theme={theme}
							icon={DollarSign}
							label="Cost"
							value={activity.costUsd}
							displayValue={activity.turnsWithCost > 0 ? formatCost(activity.costUsd) : '-'}
						/>
					</div>
				</div>

				<div className="border-t" style={{ borderColor: theme.colors.border }} />

				{/* Details Section */}
				<div className="space-y-1">
					<InfoRow
						theme={theme}
						label="Group Chat ID"
						value={groupChat.id}
						onCopy={() => copyToClipboard(groupChat.id)}
					/>

					<InfoRow
						theme={theme}
						label="Created"
						value={new Date(groupChat.createdAt).toLocaleString()}
					/>

					<InfoRow
						theme={theme}
						label="Chat Log"
						value={groupChat.logPath}
						onCopy={() => copyToClipboard(groupChat.logPath)}
					/>

					<InfoRow
						theme={theme}
						label="Images Directory"
						value={groupChat.imagesDir}
						onCopy={() => copyToClipboard(groupChat.imagesDir)}
					/>
				</div>

				<div className="border-t" style={{ borderColor: theme.colors.border }} />

				{/* Moderator Section */}
				<div className="space-y-1">
					<InfoRow theme={theme} label="Moderator Agent" value={groupChat.moderatorAgentId} />

					{/* Moderator Session - clickable to open in direct agent view */}
					<div className="flex items-start justify-between gap-4 py-2">
						<span className="text-sm shrink-0" style={{ color: theme.colors.textDim }}>
							Moderator Session
						</span>
						<div className="flex items-center gap-2 min-w-0">
							{groupChat.moderatorSessionId ? (
								<>
									<button
										onClick={() => {
											onOpenModeratorSession?.(groupChat.moderatorSessionId);
											onClose();
										}}
										className="text-sm font-mono truncate min-w-0 text-right hover:underline flex items-center gap-1"
										style={{ color: theme.colors.accent }}
										title="Open moderator session in direct agent view"
									>
										<span className="truncate max-w-[280px]">{groupChat.moderatorSessionId}</span>
										<ExternalLink className="w-3 h-3 shrink-0" />
									</button>
									<GhostIconButton
										onClick={() => copyToClipboard(groupChat.moderatorSessionId)}
										className="shrink-0"
										color={theme.colors.textDim}
										title="Copy to clipboard"
										ariaLabel="Copy to clipboard"
									>
										<Copy className="w-3 h-3" />
									</GhostIconButton>
								</>
							) : (
								<span
									className="text-sm font-mono truncate text-right"
									style={{ color: theme.colors.textMain }}
								>
									Not started
								</span>
							)}
						</div>
					</div>
				</div>

				{groupChat.participants.length > 0 && (
					<>
						<div className="border-t" style={{ borderColor: theme.colors.border }} />

						<div>
							<span className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								Participant Sessions
							</span>
							<div className="mt-2 space-y-1">
								{groupChat.participants.map((p) => (
									<InfoRow
										key={p.sessionId}
										theme={theme}
										label={p.name}
										value={p.sessionId}
										onCopy={() => copyToClipboard(p.sessionId)}
									/>
								))}
							</div>
						</div>
					</>
				)}

				<div
					className="border-t pt-4 flex flex-wrap justify-between gap-2 whitespace-nowrap"
					style={{ borderColor: theme.colors.border }}
				>
					{/* The host's file manager: not on the web interface */}
					{hostShellAvailable() ? (
						<button
							onClick={openInFinder}
							className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm hover:bg-white/5 transition-colors border"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
						>
							<FolderOpen className="w-4 h-4" />
							Open in Finder
						</button>
					) : (
						<span />
					)}
					<button
						onClick={handleExport}
						disabled={isExporting}
						className="flex items-center gap-2 px-4 py-2 rounded-lg text-sm hover:bg-white/5 transition-colors border disabled:opacity-50 disabled:cursor-not-allowed"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						<Download className={`w-4 h-4 ${isExporting ? 'animate-pulse' : ''}`} />
						{isExporting ? 'Exporting...' : 'Export HTML'}
					</button>
					<button
						onClick={() => openUrl(buildMaestroUrl('https://docs.runmaestro.ai/group-chat'))}
						className="flex items-center gap-1.5 px-4 py-2 rounded-lg text-sm hover:bg-white/5 transition-colors border"
						style={{
							borderColor: theme.colors.border,
							color: theme.colors.accent,
						}}
					>
						<ExternalLink className="w-4 h-4" />
						Read more
					</button>
				</div>
			</div>
		</Modal>
	);
}
