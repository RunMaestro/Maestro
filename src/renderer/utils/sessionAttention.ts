import type { Session } from '../types';
import { hasUnreadVisibleTab } from './unifiedTabOrderUtils';

/**
 * Inputs the "needs attention" predicate can't read off the Session itself:
 * whether an agent is auto-running an Auto Run batch, and whether it is stuck
 * auto-retrying an Agent Resilience outage. Both are tracked in separate stores
 * (batchStore / retryStore), so the caller passes them in as id sets.
 */
export interface AttentionContext {
	/** Started host-owned headless processes, independent of desktop state. */
	headlessCounts?: Readonly<Record<string, number>>;
	/** Session ids with an active Auto Run batch (the AUTO badge). */
	batchSessionIds: ReadonlySet<string>;
	/** Session ids stuck auto-retrying an outage. */
	stuckOutageIds: ReadonlySet<string>;
}

/**
 * Parse the comma-joined outage signature (see `useActiveOutageSessionSignature`
 * in retryStore) into a lookup set. An empty signature yields an empty set (no
 * phantom empty-string id).
 */
export function outageIdsFromSignature(signature: string): Set<string> {
	return new Set(signature ? signature.split(',') : []);
}

/**
 * Single source of truth for the Left Bar unread ("needs attention") filter.
 *
 * An agent needs attention when it has an unread AI tab, is busy, is in an
 * error state, is auto-running an Auto Run batch, or is stuck auto-retrying an
 * outage. Every Left Bar surface that filters by unread MUST route through here
 * so they never diverge: categorization (`useSessionCategories`), the bell
 * badge + rendered worktree children (`SessionList`), the jump-badge / nav
 * projection (`computeSortedSessions` via `SidebarNavSync`), the collapsed rail
 * (`SkinnySidebar`), and keyboard cycling (`useCycleSession`). A partial
 * reimplementation is how an auto-running worktree child ends up hidden while
 * its parent stays visible.
 *
 * The active-session carve-out is intentionally NOT here: each surface keeps
 * its own "always show the active agent (or its parent)" rule because the
 * semantics differ (parent-of-active rollup, active group chat, per-row), and
 * an active idle agent does not "need attention".
 */
/**
 * Three-way inbox classification used when folding active background work out
 * of the unread ("needs attention") Left Bar view:
 * - `needs_human`: unread visible tab, error state, or stuck resilience outage.
 * - `working`: actively running (busy, Auto Run batch, or headless process)
 *   with nothing currently asking for human input.
 * - `quiet`: idle and read.
 */
export type SessionInboxBucket = 'needs_human' | 'working' | 'quiet';

/**
 * True when an agent is actively waiting on human judgment (unread visible tab,
 * error state, or stuck auto-retrying an outage).
 */
export function sessionNeedsHumanAttention(session: Session, ctx: AttentionContext): boolean {
	// Visible tabs only: a hidden cross-agent consult tab draws no chip, so an
	// unread on one is a badge the user has no way to clear.
	if (hasUnreadVisibleTab(session.aiTabs)) return true;
	if (session.state === 'error') return true;
	if (ctx.stuckOutageIds.has(session.id)) return true;
	return false;
}

/**
 * True when an agent is executing work in the background (busy turn, Auto Run
 * batch, or host-owned headless process).
 */
export function sessionIsWorking(session: Session, ctx: AttentionContext): boolean {
	if (session.state === 'busy') return true;
	if ((ctx.headlessCounts?.[session.id] ?? 0) > 0) return true;
	if (ctx.batchSessionIds.has(session.id)) return true;
	return false;
}

/**
 * Classify a parent agent together with its worktree children for Inbox-Zero
 * triage. Any human-attention signal on parent or child wins over `working`.
 */
export function classifySessionInboxBucket(
	session: Session,
	children: readonly Session[] | undefined,
	ctx: AttentionContext
): SessionInboxBucket {
	if (
		sessionNeedsHumanAttention(session, ctx) ||
		(children?.some((child) => sessionNeedsHumanAttention(child, ctx)) ?? false)
	) {
		return 'needs_human';
	}
	if (
		sessionIsWorking(session, ctx) ||
		(children?.some((child) => sessionIsWorking(child, ctx)) ?? false)
	) {
		return 'working';
	}
	return 'quiet';
}

export function sessionNeedsAttention(session: Session, ctx: AttentionContext): boolean {
	return sessionNeedsHumanAttention(session, ctx) || sessionIsWorking(session, ctx);
}

/**
 * True when a parent agent should stay visible under the unread filter: it
 * needs attention itself, or any of its worktree children do (a busy or
 * auto-running worktree keeps the parent surfaced).
 */
export function sessionOrChildrenNeedAttention(
	session: Session,
	children: readonly Session[] | undefined,
	ctx: AttentionContext
): boolean {
	if (sessionNeedsAttention(session, ctx)) return true;
	return children?.some((child) => sessionNeedsAttention(child, ctx)) ?? false;
}
