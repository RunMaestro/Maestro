/**
 * The one way to reopen a past conversation (a provider session) as a tab from
 * outside App's hook tree.
 *
 * Reopening lives in `useAgentSessionManagement().handleResumeSession`: it reads
 * the transcript, dedupes against an open tab for the same session, and commits
 * the tab under its fresh-state guards. Search reopens tabs it only knows from
 * History, so it needs that same function, not a second copy. App registers it
 * once, the same way it registers the Auto Run resumer (`batchResumer.ts`).
 */

import type { UseAgentSessionManagementReturn } from '../hooks/agent/useAgentSessionManagement';

export type SessionResumer = UseAgentSessionManagementReturn['handleResumeSession'];

let sessionResumer: SessionResumer | null = null;

/** Wire the resume callback. Called by App with `handleResumeSession`, and with `null` on teardown. */
export function registerSessionResumer(fn: SessionResumer | null): void {
	sessionResumer = fn;
}

/** The registered resumer, or `null` when nothing is wired (tests, other windows). */
export function getSessionResumer(): SessionResumer | null {
	return sessionResumer;
}
