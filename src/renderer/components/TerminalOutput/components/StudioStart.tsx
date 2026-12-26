import { memo, useEffect } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { Session } from '../../../types';
import { jumpToAgent } from '../../../services/agentNavigation';
import { requestPrefetchSession } from '../../../services/webTranscriptCache';
import { useSessionStore } from '../../../stores/sessionStore';
import { stripMarkdown } from '../../../../shared/markdown';
import {
	getSessionActivityTimestamp,
	isArchivedConversation,
	projectPlacement,
	studioActivityAge,
} from '../../../utils/studioThreads';
import { StudioChangesCard } from './StudioChangesCard';

const RECENT = 3;

/** Where a thread ended: the last thing it said, on one line, and the chat it said it in. */
function lastSentence(session: Session): { said: string; tabId?: string } {
	let last: { text: string; timestamp: number; tabId: string } | undefined;
	for (const tab of session.aiTabs) {
		if (tab.hidden) continue;
		const answers = tab.logs.filter((log) => log.source === 'stdout' || log.source === 'ai');
		const answer = answers[answers.length - 1];
		if (answer && (!last || answer.timestamp > last.timestamp)) {
			last = { text: answer.text, timestamp: answer.timestamp, tabId: tab.id };
		}
	}
	const lines = last ? stripMarkdown(last.text).trim().split(/\n+/) : [];
	return { said: lines[lines.length - 1]?.trim() ?? '', tabId: last?.tabId };
}

/** This project's newest threads at rest. Work that runs, waits or failed has its own place. */
function restingHere(sessions: readonly Session[], sessionId: string): Session[] {
	const here = sessions.find((session) => session.id === sessionId);
	if (!here) return [];
	const project = projectPlacement(here).key;
	return sessions
		.filter(
			(session) =>
				session.id !== sessionId &&
				session.state === 'idle' &&
				!session.agentError &&
				!session.isPianola &&
				!isArchivedConversation(session) &&
				projectPlacement(session).key === project
		)
		.sort((a, b) => getSessionActivityTimestamp(b) - getSessionActivityTimestamp(a))
		.slice(0, RECENT);
}

/**
 * What a new thread can say that the Left Bar does not: the work lying
 * uncommitted in this folder, and where its last threads ended. With nothing to
 * add it draws nothing, and it steps aside with the first letter typed.
 */
export const StudioStart = memo(function StudioStart({
	sessionId,
	onReview,
}: {
	sessionId: string;
	onReview?: () => void;
}) {
	const recent = useSessionStore(useShallow((s) => restingHere(s.sessions, sessionId)));
	const unread = recent.filter((session) => session.deferredContent?.tabIds.length);
	const unreadIds = unread.map((session) => session.id).join();
	// A browser reads a transcript when it needs one, and here it needs the last line.
	useEffect(() => {
		for (const id of unreadIds ? unreadIds.split(',') : []) requestPrefetchSession(id);
	}, [unreadIds]);
	const ended = recent.flatMap((session) => {
		const { said, tabId } = lastSentence(session);
		return said ? [{ session, said, tabId }] : [];
	});

	return (
		<div data-studio-start>
			{onReview && <StudioChangesCard sessionId={sessionId} onReview={onReview} />}
			{ended.length > 0 && (
				<section aria-label="Where the last threads here ended">
					<h3>Where the last threads here ended</h3>
					{ended.map(({ session, said, tabId }) => (
						<button
							key={session.id}
							type="button"
							title={`${session.name}, ${studioActivityAge(getSessionActivityTimestamp(session))} ago`}
							onClick={() => jumpToAgent(session.id, { tabId })}
						>
							<span>{said}</span>
							<small>{session.name}</small>
						</button>
					))}
				</section>
			)}
		</div>
	);
});
