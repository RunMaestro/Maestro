/**
 * The one state a Left Bar row shows in Studio, for threads and agents alike,
 * and the word that names it. The words are the contract: a color or a dot
 * never carries a state on its own.
 */

import type { Session } from '../types';
import type { AttentionContext } from './sessionAttention';
import type { PermissionRequestUI } from '../stores/permissionRequestStore';
import { describeAction } from '../components/PermissionPrompt/describeRequest';
import { inlineErrorText } from '../../shared/failureScreen';
import { revealHiddenCharacters } from '../../shared/stringUtils';
import { hasUnreadVisibleTab } from './unifiedTabOrderUtils';
import { openRequests, toolAction } from './studioWaiting';

export type StudioStatus = 'waiting' | 'failed' | 'retrying' | 'working' | 'done' | 'unread';

/** Visual lifecycle tone used by glyphs, header pills, and the live orchestra pulse. */
export type StudioTone = StudioStatus | 'ready';

/** The states that need a person. They gather above the list and carry the strongest alert cue. */
export type StudioAttentionKind = 'waiting' | 'failed';

/** Most urgent first: how a closed project or group lists what it hides. */
export const STUDIO_STATUS_ORDER = [
	'waiting',
	'failed',
	'retrying',
	'working',
	'done',
	'unread',
] as const;

export const STUDIO_STATUS_WORDS: Record<StudioStatus, string> = {
	waiting: 'Needs you',
	failed: 'Failed',
	retrying: 'Retrying',
	working: 'Working',
	done: 'Done',
	unread: 'Unread',
};

export const STUDIO_TONE_WORDS: Record<StudioTone, string> = {
	...STUDIO_STATUS_WORDS,
	ready: 'Ready',
};

/** True when a tab's loaded logs have a completed assistant answer as its latest turn. */
export function tabHasCompletedReply(_session: Session, tab: Session['aiTabs'][number]): boolean {
	for (let i = tab.logs.length - 1; i >= 0; i -= 1) {
		const source = tab.logs[i]?.source;
		if (source === 'stdout' || source === 'ai') return true;
		if (source === 'user') return false;
	}
	return false;
}

/** True when any visible AI tab in the session has a completed assistant answer. */
export function sessionHasCompletedReply(session: Session): boolean {
	return session.aiTabs.some((tab) => !tab.hidden && tabHasCompletedReply(session, tab));
}

/** Resolve the visual lifecycle tone for a sidebar row (idle completed rows show Done; untouched rows show Ready). */
export function studioRowTone(session: Session, status: StudioStatus | null): StudioTone {
	if (status) return status;
	return sessionHasCompletedReply(session) ? 'done' : 'ready';
}

/** Resolve the active thread's live header tone so header and sidebar stay synchronized. */
export function studioHeaderTone(
	session: Session,
	activeTab: Session['aiTabs'][number] | null,
	isAutoMode: boolean,
	batchErrorPaused: boolean,
	isAutoRunResuming = false
): StudioTone {
	if (session.state === 'waiting_input') return 'waiting';
	if (batchErrorPaused && isAutoRunResuming) return 'retrying';
	if (batchErrorPaused) return 'failed';
	if (isAutoRunResuming) return 'retrying';
	const failed = session.state === 'error' || Boolean(session.agentError);
	if (failed && session.aiTabs.some((tab) => tab.agentError && tab.state !== 'busy')) {
		return 'failed';
	}
	if (isAutoMode || session.state === 'busy' || activeTab?.state === 'busy') {
		return 'working';
	}
	if (failed) return 'failed';
	if (activeTab ? tabHasCompletedReply(session, activeTab) : sessionHasCompletedReply(session)) {
		return 'done';
	}
	return 'ready';
}

/** What the Left Bar knows about every agent beyond its Session record. */
export interface StudioStatusContext extends AttentionContext {
	/** Auto Runs stopped on an error that only a person can continue. */
	autoRunStoppedIds?: ReadonlySet<string>;
	/** Auto Runs stopped on an error that will try again by themselves. */
	autoRunResumingIds?: ReadonlySet<string>;
	/** Agents answering another agent's consult. */
	consultedIds?: ReadonlySet<string>;
	/** Agents whose finished Auto Run is waiting to be read. */
	reviewIds?: ReadonlySet<string>;
}

/** The order of the checks is the priority within one row. */
export function studioStatusIn(
	session: Session,
	context: StudioStatusContext,
	isActive: boolean
): StudioStatus | null {
	const { id } = session;
	if (session.state === 'waiting_input') return 'waiting';
	if (context.autoRunStoppedIds?.has(id)) return 'failed';
	if (context.stuckOutageIds.has(id) || context.autoRunResumingIds?.has(id)) return 'retrying';
	// One chat failed and does not run again: its other chats at work do not make that less urgent.
	const failed = session.state === 'error' || !!session.agentError;
	if (failed && session.aiTabs.some((tab) => tab.agentError && tab.state !== 'busy')) {
		return 'failed';
	}
	if (
		context.batchSessionIds.has(id) ||
		(context.headlessCounts?.[id] ?? 0) > 0 ||
		context.consultedIds?.has(id) ||
		session.state === 'busy' ||
		session.aiTabs.some((tab) => tab.state === 'busy')
	) {
		return 'working';
	}
	if (failed) return 'failed';
	if (
		!isActive &&
		(context.reviewIds?.has(id) ||
			session.aiTabs.some(
				(tab) => tab.hasUnread && !tab.hidden && tabHasCompletedReply(session, tab)
			))
	) {
		return 'done';
	}
	if (!isActive && hasUnreadVisibleTab(session.aiTabs)) {
		return 'unread';
	}
	return null;
}

export function needsPerson(status: StudioStatus | null): status is StudioAttentionKind {
	return status === 'waiting' || status === 'failed';
}

/**
 * What a thread wants, or why it stopped, in one line. The desktop app holds the
 * request itself. A browser never receives it, so there the kind of request is
 * read from the tool calls the transcript already shows.
 */
export function studioAttentionReason(
	session: Session,
	kind: StudioAttentionKind,
	request?: PermissionRequestUI
): string {
	if (kind === 'failed') {
		const error = session.agentError ?? session.aiTabs.find((tab) => tab.agentError)?.agentError;
		if (error) return inlineErrorText(error.message);
		return session.state === 'error' ? 'The last turn did not finish' : 'Auto Run stopped';
	}
	if (request) {
		if (request.kind === 'question') return request.questions?.[0]?.question ?? 'Asks a question';
		const detail = revealHiddenCharacters(describeAction(request)).text;
		return `${toolAction(request.toolName).verb} ${detail}`;
	}
	const wants = new Set(
		session.aiTabs.flatMap((tab) => openRequests(tab.logs)).map((tool) => toolAction(tool).summary)
	);
	const [only] = wants;
	return only && wants.size === 1 ? only : 'Waiting for your answer';
}
