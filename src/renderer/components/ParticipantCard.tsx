/**
 * ParticipantCard.tsx
 *
 * Displays a single group chat participant with their status,
 * session ID, context usage, stats, and cost.
 */

import {
	MessageSquare,
	Copy,
	Check,
	DollarSign,
	RotateCcw,
	UserMinus,
	Eye,
	EyeOff,
} from 'lucide-react';
import { useState, useCallback, useEffect, useRef, useMemo } from 'react';
import type { Theme, GroupChatParticipant, SessionState } from '../types';
import { getStatusColor } from '../utils/theme';
import { formatCost } from '../utils/formatters';
import { safeClipboardWrite } from '../utils/clipboard';
import { parsePeekOutput, formatPeekLines } from '../utils/peekOutputParser';
import { formatTimestamp, formatRelativeTime } from '../../shared/formatters';
import { DURATION_MS } from '../../shared/duration';
import { Spinner } from './ui/Spinner';
import { notifyToast } from '../stores/notificationStore';
import { logger } from '../utils/logger';
import { AgentModePill } from './SessionList/AgentModePill';
import { useSessionStore } from '../stores/sessionStore';
import { findSessionForParticipantName } from '../../shared/group-chat-types';

interface ParticipantCardProps {
	theme: Theme;
	participant: GroupChatParticipant;
	state: SessionState;
	color?: string;
	/** Tooltip for the cost pill */
	costTitle?: string;
	groupChatId?: string;
	onContextReset?: (participantName: string) => void;
	onRemove?: (participantName: string) => boolean | Promise<boolean>;
	liveOutput?: string;
}

/**
 * Recent activity uses the shared relative formatter (`just now` / `Xm ago`).
 * Older than an hour stays a clock time so a day-old participant does not
 * read as `23h ago` / `2d ago` (that would change the card's existing display).
 */
function formatParticipantActivity(timestamp: number): string {
	if (Date.now() - timestamp < DURATION_MS.hour) {
		return formatRelativeTime(timestamp);
	}
	return formatTimestamp(timestamp, 'time');
}

export function ParticipantCard({
	theme,
	participant,
	state,
	color,
	costTitle = 'Total cost',
	groupChatId,
	onContextReset,
	onRemove,
	liveOutput,
}: ParticipantCardProps): JSX.Element {
	const [copied, setCopied] = useState(false);
	const [isResetting, setIsResetting] = useState(false);
	const [isRemoving, setIsRemoving] = useState(false);
	const [confirmRemove, setConfirmRemove] = useState(false);
	const [peekOpen, setPeekOpen] = useState(false);
	const peekRef = useRef<HTMLPreElement>(null);
	// The agent this participant was added from: its mode pill is the one the Left Bar draws.
	const sourceAgent = useSessionStore((state) =>
		participant.sourceSessionId
			? state.sessions.find((s) => s.id === participant.sourceSessionId)
			: findSessionForParticipantName(participant.name, state.sessions)
	);

	// Parse raw JSONL into formatted output
	const formattedOutput = useMemo(() => {
		if (!liveOutput) return '';
		const trimmed = liveOutput.length > 50000 ? liveOutput.slice(-50000) : liveOutput;
		const parsed = parsePeekOutput(trimmed);
		return formatPeekLines(parsed);
	}, [liveOutput]);

	// Auto-scroll peek output to bottom
	useEffect(() => {
		if (peekOpen && peekRef.current) {
			peekRef.current.scrollTop = peekRef.current.scrollHeight;
		}
	}, [peekOpen, formattedOutput]);

	// Use agent's session ID (clean GUID) when available, otherwise show pending
	const agentSessionId = participant.agentSessionId;
	const isPending = !agentSessionId;

	const copySessionId = useCallback(async () => {
		if (agentSessionId) {
			await safeClipboardWrite(agentSessionId);
			setCopied(true);
			setTimeout(() => setCopied(false), 2000);
		}
	}, [agentSessionId]);

	// Determine if state should animate (busy or connecting)
	const shouldPulse = state === 'busy' || state === 'connecting';

	const getStatusLabel = (): string => {
		switch (state) {
			case 'busy':
				return 'Working';
			case 'error':
				return 'Error';
			case 'connecting':
				return 'Connecting';
			default:
				return 'Idle';
		}
	};

	// Only measured percentages are available; absent or sentinel values must not imply zero.
	const contextUsage =
		typeof participant.contextUsage === 'number' &&
		Number.isFinite(participant.contextUsage) &&
		participant.contextUsage >= 0
			? participant.contextUsage
			: undefined;

	// Always show reset button (useful for disconnected sessions, not just high context)
	const showResetButton = onContextReset && groupChatId && !isResetting;

	const handleReset = useCallback(async () => {
		if (!onContextReset || !groupChatId) return;
		setIsResetting(true);
		try {
			await onContextReset(participant.name);
		} finally {
			setIsResetting(false);
		}
	}, [onContextReset, groupChatId, participant.name]);

	const handleRemove = useCallback(async () => {
		if (!onRemove || !groupChatId) return;
		setIsRemoving(true);
		try {
			const removed = await onRemove(participant.name);
			if (!removed) {
				throw new Error(`Participant ${participant.name} was not removed`);
			}
			setConfirmRemove(false);
		} catch (error) {
			logger.error(`Failed to remove participant ${participant.name}:`, undefined, error);
			notifyToast({
				type: 'error',
				title: 'Group Chat',
				message: `Failed to remove ${participant.name}`,
			});
		} finally {
			setIsRemoving(false);
		}
	}, [onRemove, groupChatId, participant.name]);

	const showRemoveButton = onRemove && groupChatId && !isRemoving;

	return (
		<div
			className="rounded-lg border p-3"
			style={{
				backgroundColor: theme.colors.bgMain,
				borderColor: theme.colors.border,
				borderLeftWidth: '3px',
				borderLeftColor: color || theme.colors.accent,
			}}
		>
			{/* Row 1: status dot + name (full width) */}
			<div className="flex items-center gap-2">
				<div
					className={`w-2 h-2 rounded-full shrink-0 ${shouldPulse ? 'animate-pulse' : ''}`}
					style={{ backgroundColor: getStatusColor(state, theme) }}
					title={getStatusLabel()}
				/>
				<span className="font-medium" style={{ color: color || theme.colors.textMain }}>
					{participant.name}
				</span>
			</div>

			{/* Row 2: Pills row - mode pill + session ID pill */}
			<div className="flex items-center gap-2 mt-1.5 flex-wrap">
				{sourceAgent && <AgentModePill theme={theme} session={sourceAgent} />}
				{/* Session ID pill */}
				{isPending ? (
					<span
						className="text-2xs px-2 py-0.5 rounded-full shrink-0 italic"
						style={{
							backgroundColor: `${theme.colors.textDim}20`,
							color: theme.colors.textDim,
							border: `1px solid ${theme.colors.textDim}40`,
						}}
					>
						pending
					</span>
				) : (
					<button
						onClick={copySessionId}
						className="flex items-center gap-1 text-2xs px-2 py-0.5 rounded-full hover:opacity-80 transition-opacity cursor-pointer shrink-0"
						style={{
							backgroundColor: `${theme.colors.accent}20`,
							color: theme.colors.accent,
							border: `1px solid ${theme.colors.accent}40`,
						}}
						title={`Session: ${agentSessionId}\nClick to copy`}
					>
						<span className="font-mono">{agentSessionId.slice(0, 8).toUpperCase()}</span>
						{copied ? <Check className="w-2.5 h-2.5" /> : <Copy className="w-2.5 h-2.5" />}
					</button>
				)}
			</div>

			{/* Stats row: message count + last time (left), agent type (right) */}
			<div
				className="text-xs mt-1 flex items-center justify-between"
				style={{ color: theme.colors.textDim }}
			>
				<div className="flex items-center gap-2">
					{participant.messageCount !== undefined && participant.messageCount > 0 && (
						<span className="flex items-center gap-1" title="Messages sent">
							<MessageSquare className="w-3 h-3" />
							{participant.messageCount}
						</span>
					)}
					{participant.lastActivity && (
						<span title="Last activity">{formatParticipantActivity(participant.lastActivity)}</span>
					)}
				</div>
				<span>{participant.agentId}</span>
			</div>

			{/* Context gauge + optional cost */}
			<div className="flex-wrap mt-2 flex items-center gap-2">
				<div className="flex-1 min-w-[80px]">
					<div className="flex items-center justify-between mb-1">
						<span className="text-2xs" style={{ color: theme.colors.textDim }}>
							Context
						</span>
						<span className="text-2xs" style={{ color: theme.colors.textDim }}>
							{contextUsage !== undefined ? `${contextUsage}%` : 'Unavailable'}
						</span>
					</div>
					<div
						className="h-1 rounded-full overflow-hidden"
						style={{ backgroundColor: theme.colors.border }}
					>
						{contextUsage !== undefined && (
							<div
								className="h-full rounded-full transition-all"
								style={{
									width: `${contextUsage}%`,
									backgroundColor: contextUsage > 80 ? theme.colors.warning : theme.colors.accent,
								}}
							/>
						)}
					</div>
				</div>
				{/* Cost pill (optional) */}
				{participant.totalCost !== undefined && participant.totalCost > 0 && (
					<span
						className="flex items-center gap-0.5 text-2xs px-1.5 py-0.5 rounded shrink-0"
						style={{
							backgroundColor: `${theme.colors.success}20`,
							color: theme.colors.success,
						}}
						title={costTitle}
					>
						<DollarSign className="w-3 h-3" />
						{formatCost(participant.totalCost).slice(1)}
					</span>
				)}
				{/* Reset button */}
				{showResetButton && (
					<button
						onClick={handleReset}
						className="flex items-center gap-0.5 text-2xs px-1.5 py-0.5 rounded shrink-0 hover:opacity-80 transition-opacity cursor-pointer"
						style={{
							backgroundColor: `${theme.colors.warning}20`,
							color: theme.colors.warning,
							border: `1px solid ${theme.colors.warning}40`,
						}}
						title="Reset context: Summarize current session and start fresh"
					>
						<RotateCcw className="w-3 h-3" />
						Reset
					</button>
				)}
				{/* Reset in progress indicator */}
				{isResetting && (
					<span
						className="flex items-center gap-0.5 text-2xs px-1.5 py-0.5 rounded shrink-0 animate-pulse"
						style={{
							backgroundColor: `${theme.colors.warning}20`,
							color: theme.colors.warning,
						}}
					>
						<Spinner size={12} icon={RotateCcw} decorative />
						Resetting...
					</span>
				)}
				{/* Remove button */}
				{showRemoveButton && !confirmRemove && (
					<button
						onClick={() => setConfirmRemove(true)}
						className="flex items-center gap-0.5 text-2xs px-1.5 py-0.5 rounded shrink-0 hover:opacity-80 transition-opacity cursor-pointer"
						style={{
							backgroundColor: `${theme.colors.error}20`,
							color: theme.colors.error,
							border: `1px solid ${theme.colors.error}40`,
						}}
						title="Remove participant from group chat"
					>
						<UserMinus className="w-3 h-3" />
						Remove
					</button>
				)}
				{/* Remove confirmation */}
				{confirmRemove && !isRemoving && (
					<span className="flex items-center gap-1 text-2xs shrink-0">
						<button
							onClick={handleRemove}
							className="px-1.5 py-0.5 rounded cursor-pointer hover:opacity-80 transition-opacity"
							style={{
								backgroundColor: `${theme.colors.error}30`,
								color: theme.colors.error,
								border: `1px solid ${theme.colors.error}60`,
							}}
						>
							Confirm
						</button>
						<button
							onClick={() => setConfirmRemove(false)}
							className="px-1.5 py-0.5 rounded cursor-pointer hover:opacity-80 transition-opacity"
							style={{
								backgroundColor: `${theme.colors.textDim}20`,
								color: theme.colors.textDim,
							}}
						>
							Cancel
						</button>
					</span>
				)}
				{/* Remove in progress indicator */}
				{isRemoving && (
					<span
						className="flex items-center gap-0.5 text-2xs px-1.5 py-0.5 rounded shrink-0 animate-pulse"
						style={{
							backgroundColor: `${theme.colors.error}20`,
							color: theme.colors.error,
						}}
					>
						<UserMinus className="w-3 h-3" />
						Removing...
					</span>
				)}
				{/* Peek button - always visible */}
				<button
					onClick={() => setPeekOpen((v) => !v)}
					className="flex items-center gap-0.5 text-2xs px-1.5 py-0.5 rounded shrink-0 hover:opacity-80 transition-opacity cursor-pointer"
					style={{
						backgroundColor: peekOpen ? `${theme.colors.accent}25` : `${theme.colors.accent}10`,
						color: peekOpen ? theme.colors.accent : theme.colors.textDim,
						border: `1px solid ${peekOpen ? theme.colors.accent + '60' : theme.colors.border}`,
					}}
					title="Peek at live output"
				>
					{peekOpen ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
					Peek
				</button>
			</div>

			{/* Live output peek panel */}
			{peekOpen && (
				<pre
					ref={peekRef}
					className="mt-2 text-2xs leading-tight rounded p-2 overflow-y-auto overflow-x-hidden whitespace-pre-wrap break-words font-mono"
					style={{
						maxHeight: '200px',
						backgroundColor: `${theme.colors.bgMain}80`,
						color: theme.colors.textDim,
						border: `1px solid ${theme.colors.border}`,
					}}
				>
					{formattedOutput || '(no live output yet)'}
				</pre>
			)}
		</div>
	);
}
