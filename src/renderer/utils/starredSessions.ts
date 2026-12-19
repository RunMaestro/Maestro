/**
 * starredSessions.ts - shared helpers for persisting a tab's starred state and
 * broadcasting star changes so views that cache starred sessions (the Left Bar
 * "Starred Sessions" section) can refresh immediately.
 *
 * Why a bus: the Left Bar loads closed/named starred sessions from disk into a
 * local cache. Without a signal, that cache only refreshed when the agent count
 * changed, so starring/unstarring an open tab left a stale closed twin behind.
 * Every place that toggles a star calls persistTabStarred (open tabs) or
 * persistSessionStarred (closed sessions) so the cache stays in sync.
 */

import type { Session, AITab } from '../types';
import { getTabDisplayName } from './tabHelpers';
import { logger } from './logger';
import { captureException } from './sentry';
import { projectTabProvider, resolveTabNativeProvider } from './providerTabSessions';

/** Window event fired whenever any session's starred state changes. */
const STARRED_CHANGED_EVENT = 'maestro:starredSessionsChanged';

/** Broadcast that a session's starred state changed (after the disk write resolves). */
export function notifyStarredSessionsChanged(): void {
	if (typeof window === 'undefined') return;
	window.dispatchEvent(new CustomEvent(STARRED_CHANGED_EVENT));
}

/** Subscribe to star changes. Returns an unsubscribe function. */
export function onStarredSessionsChanged(handler: () => void): () => void {
	if (typeof window === 'undefined') return () => {};
	const listener = () => handler();
	window.addEventListener(STARRED_CHANGED_EVENT, listener);
	return () => window.removeEventListener(STARRED_CHANGED_EVENT, listener);
}

/** Identifies one provider session for a star write. */
export interface StarredSessionRef {
	agentId: string;
	projectPath: string;
	agentSessionId: string;
}

/**
 * Write one session's star to the store its provider reads from, then notify
 * listeners. Claude keeps stars in its own origins store and every other
 * provider uses the generic one, so a Claude star written to the generic store
 * succeeds silently and changes nothing. Every star write goes through here so
 * no caller has to know that. Rejects when the write fails.
 */
export async function persistSessionStarred(
	{ agentId, projectPath, agentSessionId }: StarredSessionRef,
	starred: boolean
): Promise<void> {
	if (agentId === 'claude-code') {
		await window.maestro.claude.updateSessionStarred(projectPath, agentSessionId, starred);
	} else {
		await window.maestro.agentSessions.setSessionStarred(
			agentId,
			projectPath,
			agentSessionId,
			starred
		);
	}
	notifyStarredSessionsChanged();
}

/**
 * Persist an open tab's starred state, reporting a failed write to Sentry.
 * No-op when the tab has no agentSessionId.
 */
export function persistTabStarred(session: Session, tab: AITab, starred: boolean): void {
	const agentId = resolveTabNativeProvider(tab, session);
	tab = projectTabProvider(session, tab, agentId).tab!;
	if (!tab.agentSessionId) return;
	persistSessionStarred(
		{ agentId, projectPath: session.projectRoot, agentSessionId: tab.agentSessionId },
		starred
	).catch((err) => {
		captureException(err, {
			extra: {
				sessionId: session.id,
				agentSessionId: tab.agentSessionId,
				agentType: agentId,
				operation: 'persist-tab-starred',
			},
		});
	});
}

/** Mirror starred transcripts at a confirmed close boundary before the provider can delete them. */
export function snapshotClosedTabTranscript(session: Session, tab: AITab): void {
	const provider = resolveTabNativeProvider(tab, session);
	tab = projectTabProvider(session, tab, provider).tab!;
	if (!tab.starred || !tab.agentSessionId || !session.projectRoot) return;
	void window.maestro.agentSessions
		.snapshotStarredTranscript(
			provider,
			session.projectRoot,
			tab.agentSessionId,
			getTabDisplayName(tab)
		)
		.catch((error) =>
			logger.warn('Failed to mirror starred transcript on close', undefined, error)
		);
}
