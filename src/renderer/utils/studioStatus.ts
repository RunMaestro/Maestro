/**
 * The one state a Left Bar row shows in Studio, for threads and agents alike,
 * and the word that names it. The words are the contract: a color or a dot
 * never carries a state on its own.
 */

import type { Session } from '../types';
import type { AttentionContext } from './sessionAttention';
import { hasUnreadVisibleTab } from './unifiedTabOrderUtils';

export type StudioStatus = 'waiting' | 'failed' | 'retrying' | 'working' | 'unread';

/** Most urgent first: how a closed project or group lists what it hides. */
export const STUDIO_STATUS_ORDER = ['waiting', 'failed', 'retrying', 'working', 'unread'] as const;

export const STUDIO_STATUS_WORDS: Record<StudioStatus, string> = {
	waiting: 'Needs you',
	failed: 'Failed',
	retrying: 'Retrying',
	working: 'Working',
	unread: 'Unread',
};

/** Work and news that live outside the Session record. */
export interface StudioStatusContext {
	isActive?: boolean;
	/** Auto Run, a headless turn or a consult is using the agent. */
	working?: boolean;
	/** Backing off after a provider outage. */
	retrying?: boolean;
	/** A finished Auto Run is waiting to be read. */
	unread?: boolean;
}

/** The order of the checks is the priority within one row. */
export function studioStatus(
	session: Session,
	{ isActive, working, retrying, unread }: StudioStatusContext = {}
): StudioStatus | null {
	if (session.state === 'waiting_input') return 'waiting';
	if (retrying) return 'retrying';
	if (working || session.state === 'busy' || session.aiTabs.some((tab) => tab.state === 'busy')) {
		return 'working';
	}
	if (session.state === 'error' || session.agentError) return 'failed';
	if (!isActive && (unread || hasUnreadVisibleTab(session.aiTabs))) return 'unread';
	return null;
}

/** {@link studioStatus} for a list that already holds the shared attention sets. */
export function studioStatusIn(
	session: Session,
	attention: AttentionContext,
	isActive: boolean
): StudioStatus | null {
	return studioStatus(session, {
		isActive,
		working:
			attention.batchSessionIds.has(session.id) ||
			(attention.headlessCounts?.[session.id] ?? 0) > 0,
		retrying: attention.stuckOutageIds.has(session.id),
	});
}
