import React, { type RefObject } from 'react';
import { List } from 'lucide-react';
import { Spinner } from '../../ui/Spinner';
import { EmptyStatePlaceholder } from '../../ui/EmptyStatePlaceholder';
import { PATRON_ART } from '../../../constants/patronArt';
import { ACP_SEARCH_LIMIT, type AcpHistoryGap } from '../../../../shared/acp/history';
import { SessionListItem, type SearchResultInfo } from '../../SessionListItem';
import type { Theme } from '../../../types';
import type { AgentSession } from '../../../hooks/agent/useSessionViewer';
import type { SearchMode } from '../types';

interface SessionListViewProps {
	loading: boolean;
	/** Why the list could not be loaded. */
	loadError?: string | null;
	/** Why this agent has no list at all. */
	historyGap?: AcpHistoryGap;
	sessions: AgentSession[];
	filteredSessions: AgentSession[];
	selectedIndex: number;
	starredSessions: Set<string>;
	activeAgentSessionId: string | null;
	renamingSessionId: string | null;
	renameValue: string;
	searchMode: SearchMode;
	search: string;
	isLoadingMoreSessions: boolean;
	hasMoreSessions: boolean;
	totalSessionCount: number;
	agentId: string;
	theme: Theme;
	sessionsContainerRef: RefObject<HTMLDivElement>;
	selectedItemRef: RefObject<HTMLButtonElement | HTMLDivElement | null>;
	renameInputRef: RefObject<HTMLInputElement>;
	getSearchResultInfo: (sessionId: string) => SearchResultInfo | undefined;
	onSessionsScroll: React.UIEventHandler<HTMLDivElement>;
	onViewSession: (session: AgentSession) => void;
	onToggleStar: (sessionId: string, e: React.MouseEvent) => void;
	onQuickResume: (session: AgentSession, e: React.MouseEvent) => void;
	onStartRename: (session: AgentSession, e: React.MouseEvent) => void;
	onRenameChange: (value: string) => void;
	onSubmitRename: (sessionId: string) => void;
	onCancelRename: () => void;
}

export const SessionListView = React.memo(function SessionListView({
	loading,
	loadError,
	historyGap,
	sessions,
	filteredSessions,
	selectedIndex,
	starredSessions,
	activeAgentSessionId,
	renamingSessionId,
	renameValue,
	searchMode,
	search,
	isLoadingMoreSessions,
	hasMoreSessions,
	totalSessionCount,
	agentId,
	theme,
	sessionsContainerRef,
	selectedItemRef,
	renameInputRef,
	getSearchResultInfo,
	onSessionsScroll,
	onViewSession,
	onToggleStar,
	onQuickResume,
	onStartRename,
	onRenameChange,
	onSubmitRename,
	onCancelRename,
}: SessionListViewProps) {
	const isEmpty = sessions.length === 0;
	const emptyTitle = isEmpty
		? (historyGap?.title ??
			(loadError
				? 'Could not load the sessions'
				: `No ${agentId === 'claude-code' ? 'Claude' : 'agent'} sessions found for this project`))
		: 'No sessions match your search';
	// An ACP agent sends whole conversations to be searched, so only some are.
	const searchIsPartial =
		agentId === 'acp' &&
		searchMode !== 'title' &&
		search.trim() !== '' &&
		sessions.length > ACP_SEARCH_LIMIT;
	return (
		<div
			ref={sessionsContainerRef}
			className="flex-1 overflow-y-auto scrollbar-thin"
			onScroll={onSessionsScroll}
		>
			{searchIsPartial && (
				<div className="px-6 pt-3 text-xs" style={{ color: theme.colors.textDim }}>
					Message text is searched in the newest {ACP_SEARCH_LIMIT} sessions only. Titles are
					searched in all of them.
				</div>
			)}
			{loading ? (
				<div className="flex items-center justify-center py-12">
					<Spinner size={24} color={theme.colors.textDim} />
				</div>
			) : filteredSessions.length === 0 ? (
				<EmptyStatePlaceholder
					theme={theme}
					icon={<List className="w-12 h-12" />}
					art={isEmpty ? PATRON_ART.sessions : undefined}
					title={emptyTitle}
					description={isEmpty ? (historyGap?.description ?? loadError ?? undefined) : undefined}
				/>
			) : (
				<div className="py-2">
					{filteredSessions.map((session, i) => (
						<SessionListItem
							key={session.sessionId}
							session={session}
							isSelected={i === selectedIndex}
							isStarred={starredSessions.has(session.sessionId)}
							activeAgentSessionId={activeAgentSessionId}
							isRenaming={renamingSessionId === session.sessionId}
							renameValue={renamingSessionId === session.sessionId ? renameValue : ''}
							searchMode={searchMode}
							searchQuery={search}
							searchResultInfo={getSearchResultInfo(session.sessionId)}
							theme={theme}
							selectedItemRef={selectedItemRef}
							renameInputRef={renameInputRef}
							onSessionClick={onViewSession}
							onToggleStar={onToggleStar}
							onQuickResume={onQuickResume}
							onStartRename={onStartRename}
							onRenameChange={onRenameChange}
							onSubmitRename={onSubmitRename}
							onCancelRename={onCancelRename}
						/>
					))}
					{(isLoadingMoreSessions || hasMoreSessions) && !search && (
						<div className="py-4 flex justify-center items-center">
							{isLoadingMoreSessions ? (
								<div className="flex items-center gap-2">
									<Spinner size={16} color={theme.colors.accent} />
									<span className="text-xs" style={{ color: theme.colors.textDim }}>
										Loading more sessions...
									</span>
								</div>
							) : (
								<span className="text-xs" style={{ color: theme.colors.textDim }}>
									{sessions.length} of {totalSessionCount} sessions loaded
								</span>
							)}
						</div>
					)}
				</div>
			)}
		</div>
	);
});
