/**
 * SessionListItem - Renders an individual Claude session row in the AgentSessionsBrowser
 *
 * This component displays a session with:
 * - Star button for favorites
 * - Quick resume button (visible on hover)
 * - Session name with inline rename capability
 * - First message preview
 * - Session origin pill (MAESTRO, AUTO, Relay, CLI)
 * - Session ID pill
 * - Stats (time, messages, size, cost)
 * - Content search match info (when searching)
 * - Active indicator badge
 *
 * @module components/SessionListItem
 */

import React from 'react';
import { isImeComposing } from '../utils/ime';
import {
	Star,
	Play,
	Edit3,
	Clock,
	MessageSquare,
	HardDrive,
	DollarSign,
	Search,
} from 'lucide-react';
import type { Theme } from '../types';
import { formatSize, formatRelativeTime } from '../utils/formatters';
import type { ClaudeSession } from '../hooks/agent/useSessionViewer';

/**
 * Search result info for content-based searches
 */
export interface SearchResultInfo {
	matchCount: number;
	matchPreview: string;
}

/**
 * Props for the SessionListItem component
 */
export interface SessionListItemProps {
	/** The Claude session data */
	session: ClaudeSession;
	/** Whether this row is the selected item for keyboard navigation */
	isSelected: boolean;
	/** Whether this session is starred */
	isStarred: boolean;
	/** Currently active Claude session ID (if any) */
	activeAgentSessionId: string | null;
	/** Whether this session row is currently being renamed */
	isRenaming: boolean;
	/** Current rename input value (only meaningful when isRenaming) */
	renameValue: string;
	/** Current search mode for conditional display */
	searchMode: 'title' | 'user' | 'assistant' | 'all';
	/** Current search query (used to highlight matches inside the preview) */
	searchQuery?: string;
	/** Search result info for content searches (optional) */
	searchResultInfo?: SearchResultInfo | null;
	/** Theme for styling */
	theme: Theme;
	/** Ref to attach to selected item */
	selectedItemRef: React.RefObject<HTMLButtonElement | HTMLDivElement | null>;
	/** Ref for rename input */
	renameInputRef: React.RefObject<HTMLInputElement>;
	/** Handler for clicking a session row */
	onSessionClick: (session: ClaudeSession) => void;
	/** Handler for toggling star status */
	onToggleStar: (sessionId: string, e: React.MouseEvent) => void;
	/** Handler for quick resume (without viewing details) */
	onQuickResume: (session: ClaudeSession, e: React.MouseEvent) => void;
	/** Handler for starting rename */
	onStartRename: (session: ClaudeSession, e: React.MouseEvent) => void;
	/** Handler for rename input change */
	onRenameChange: (value: string) => void;
	/** Handler for submitting rename */
	onSubmitRename: (sessionId: string) => void;
	/** Handler for canceling rename */
	onCancelRename: () => void;
}

/**
 * SessionListItem component for rendering a single session row
 */
/**
 * Render a preview string with case-insensitive occurrences of `query` visually
 * emphasized. Falls back to plain text if the query is empty or not present.
 */
function renderHighlightedPreview(
	preview: string,
	query: string | undefined,
	accentColor: string
): React.ReactNode {
	if (!query) return preview;
	const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const regex = new RegExp(`(${escaped})`, 'gi');
	const parts = preview.split(regex);
	if (parts.length === 1) return preview;
	let offset = 0;
	return parts.map((part) => {
		const key = offset;
		offset += part.length;
		return regex.test(part) ? (
			<mark
				key={key}
				style={{
					backgroundColor: accentColor,
					color: '#fff',
					padding: '0 2px',
					borderRadius: '2px',
					fontStyle: 'normal',
				}}
			>
				{part}
			</mark>
		) : (
			<span key={key}>{part}</span>
		);
	});
}

export const SessionListItem = React.memo(function SessionListItem({
	session,
	isSelected,
	isStarred,
	activeAgentSessionId,
	isRenaming,
	renameValue,
	searchMode,
	searchQuery,
	searchResultInfo,
	theme,
	selectedItemRef,
	renameInputRef,
	onSessionClick,
	onToggleStar,
	onQuickResume,
	onStartRename,
	onRenameChange,
	onSubmitRename,
	onCancelRename,
}: SessionListItemProps) {
	const isActive = activeAgentSessionId === session.sessionId;

	// An ACP agent tells neither, and zeros would read as facts.
	const sizesKnown = session.messageCount > 0 || session.sizeBytes > 0;
	return (
		<div
			ref={isSelected ? (selectedItemRef as React.RefObject<HTMLDivElement>) : null}
			onClick={() => onSessionClick(session)}
			className="w-full text-left px-6 py-4 flex items-start gap-4 hover:bg-white/5 transition-colors border-b group cursor-pointer"
			style={{
				backgroundColor: isSelected ? theme.colors.accent + '15' : 'transparent',
				borderColor: theme.colors.border + '50',
			}}
		>
			{/* Star button */}
			<button
				onClick={(e) => onToggleStar(session.sessionId, e)}
				className="p-1 -ml-1 rounded hover:bg-white/10 transition-colors shrink-0"
				title={isStarred ? 'Remove from favorites' : 'Add to favorites'}
			>
				<Star
					className="w-4 h-4"
					style={{
						color: isStarred ? theme.colors.warning : theme.colors.textDim,
						fill: isStarred ? theme.colors.warning : 'transparent',
					}}
				/>
			</button>

			{/* Quick Resume button */}
			<button
				onClick={(e) => onQuickResume(session, e)}
				className="p-1 rounded hover:bg-white/10 transition-colors shrink-0 opacity-0 group-hover:opacity-100"
				title="Resume session in new tab"
			>
				<Play className="w-4 h-4" style={{ color: theme.colors.success }} />
			</button>

			<div className="flex-1 min-w-0">
				{/* Session name row - inline rename input or display */}
				{isRenaming ? (
					<div className="flex items-center gap-1.5 mb-1">
						<input
							ref={renameInputRef}
							type="text"
							value={renameValue}
							onChange={(e) => onRenameChange(e.target.value)}
							onKeyDown={(e) => {
								e.stopPropagation();
								if (e.key === 'Enter' && !isImeComposing(e)) {
									e.preventDefault();
									onSubmitRename(session.sessionId);
								} else if (e.key === 'Escape' && !isImeComposing(e)) {
									e.preventDefault();
									onCancelRename();
								}
							}}
							onClick={(e) => e.stopPropagation()}
							onBlur={() => onSubmitRename(session.sessionId)}
							placeholder="Enter session name..."
							className="flex-1 bg-transparent outline-none text-sm font-semibold px-2 py-0.5 rounded border min-w-0"
							style={{
								color: theme.colors.accent,
								borderColor: theme.colors.accent,
								backgroundColor: theme.colors.bgActivity,
							}}
						/>
					</div>
				) : session.sessionName ? (
					<div className="flex items-center gap-1.5 mb-1 group/name">
						<span className="font-semibold text-sm truncate" style={{ color: theme.colors.accent }}>
							{session.sessionName}
						</span>
						<button
							onClick={(e) => onStartRename(session, e)}
							className="p-0.5 rounded opacity-0 group-hover/name:opacity-100 hover:bg-white/10 transition-all"
							title="Rename session"
						>
							<Edit3 className="w-3 h-3" style={{ color: theme.colors.accent }} />
						</button>
					</div>
				) : null}

				{/* First message / title row with optional rename button */}
				<div
					className={`flex items-center gap-1.5 ${session.sessionName ? 'mb-1' : 'mb-1.5'} group/title`}
				>
					<span
						className="font-medium truncate text-sm flex-1 min-w-0"
						style={{ color: session.sessionName ? theme.colors.textDim : theme.colors.textMain }}
					>
						{session.firstMessage || `Session ${session.sessionId.slice(0, 8)}...`}
					</span>
					{/* Rename button for sessions without a name (shows on hover) */}
					{!session.sessionName && !isRenaming && (
						<button
							onClick={(e) => onStartRename(session, e)}
							className="p-0.5 rounded opacity-0 group-hover/title:opacity-100 hover:bg-white/10 transition-all shrink-0"
							title="Add session name"
						>
							<Edit3 className="w-3 h-3" style={{ color: theme.colors.textDim }} />
						</button>
					)}
				</div>

				{/* Stats row: origin pill + session ID + stats + match info */}
				<div
					className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs"
					style={{ color: theme.colors.textDim }}
				>
					{/* Session origin pill */}
					{session.origin === 'user' && (
						<span
							className="text-2xs font-bold px-1.5 py-0.5 rounded"
							style={{
								backgroundColor: theme.colors.accent + '40',
								color: theme.colors.accentText,
							}}
							title="User-initiated through Maestro"
						>
							MAESTRO
						</span>
					)}
					{session.origin === 'auto' && (
						<span
							className="text-2xs font-bold px-1.5 py-0.5 rounded"
							style={{ backgroundColor: theme.colors.warning + '40', color: theme.colors.warning }}
							title="Auto-run session"
						>
							AUTO
						</span>
					)}
					{session.origin === 'relay' && (
						<span
							className="text-2xs font-bold px-1.5 py-0.5 rounded"
							style={{
								backgroundColor: theme.colors.accent + '40',
								color: theme.colors.accentText,
							}}
							title="Session initiated through Relay"
						>
							Relay
						</span>
					)}
					{!session.origin && (
						<span
							className="text-2xs font-bold px-1.5 py-0.5 rounded"
							style={{ backgroundColor: theme.colors.border, color: theme.colors.textMain }}
							title="Claude Code CLI session"
						>
							CLI
						</span>
					)}

					{/* Session ID pill */}
					<span
						className="text-2xs font-mono px-1.5 py-0.5 rounded"
						style={{ backgroundColor: theme.colors.border, color: theme.colors.textMain }}
					>
						{session.sessionId.startsWith('agent-')
							? `AGENT-${session.sessionId.split('-')[1]?.toUpperCase() || ''}`
							: session.sessionId.split('-')[0].toUpperCase()}
					</span>

					{/* Stats */}
					{session.modifiedAt && (
						<span className="flex items-center gap-1 whitespace-nowrap">
							<Clock className="w-3 h-3" />
							{formatRelativeTime(session.modifiedAt)}
						</span>
					)}
					{sizesKnown && (
						<>
							<span className="flex items-center gap-1 whitespace-nowrap">
								<MessageSquare className="w-3 h-3" />
								{session.messageCount}
							</span>
							<span className="flex items-center gap-1 whitespace-nowrap">
								<HardDrive className="w-3 h-3" />
								{formatSize(session.sizeBytes)}
							</span>
						</>
					)}

					{/* Cost per session */}
					{(session.costUsd ?? 0) > 0 && (
						<span
							className="flex items-center gap-1 font-mono whitespace-nowrap"
							style={{ color: theme.colors.success }}
						>
							<DollarSign className="w-3 h-3" />
							{(session.costUsd ?? 0).toFixed(2)}
						</span>
					)}
				</div>

				{/* Match row: shown only for content searches with results */}
				{searchResultInfo &&
					searchMode !== 'title' &&
					(searchResultInfo.matchCount > 0 || searchResultInfo.matchPreview) && (
						<div
							className="flex items-center gap-2 mt-1.5 text-xs min-w-0"
							style={{ color: theme.colors.textDim }}
						>
							{searchResultInfo.matchCount > 0 && (
								<span
									className="flex items-center gap-1 px-1.5 py-0.5 rounded shrink-0"
									style={{
										backgroundColor: theme.colors.accent + '30',
										color: theme.colors.accentText,
									}}
								>
									<Search className="w-3 h-3" />
									{searchResultInfo.matchCount}
								</span>
							)}
							{searchResultInfo.matchPreview && (
								<span className="truncate italic min-w-0" style={{ color: theme.colors.accent }}>
									"
									{renderHighlightedPreview(
										searchResultInfo.matchPreview,
										searchQuery,
										theme.colors.accent
									)}
									"
								</span>
							)}
						</div>
					)}
			</div>

			{/* Active indicator */}
			{isActive && (
				<span
					className="text-2xs px-2 py-0.5 rounded-full shrink-0"
					style={{ backgroundColor: theme.colors.success + '20', color: theme.colors.success }}
				>
					ACTIVE
				</span>
			)}
		</div>
	);
});
