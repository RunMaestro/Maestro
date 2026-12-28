import type { AITab, Session } from '../types';
import { isMirroredWizard } from './wizardMirror';

/**
 * Live wizard activity for one AI tab, keyed by tab id.
 *
 * `useInlineWizard` owns the only copy of this that is authoritative for wizards run by
 * this renderer: it holds the conversation session and the streaming state for each one.
 * `AITab.wizardState` is the drawn copy of it (the sync effect in `useWizardHandlers`), and
 * a wizard that ends while its tab is in the background can leave a stale one. Read activity
 * from here, not from that copy. The one exception is a wizard the DESKTOP runs, seen on the
 * web interface: this renderer has no record of it, so its mirror is the source
 * (`isMirroredWizard()`), and both readers below include it.
 */
export interface WizardTabActivity {
	/** Agent (`Session.id`) that owns the wizard tab. */
	sessionId: string | null;
	/** True while the wizard is writing Auto Run documents. Drives the wand's pulse. */
	isGeneratingDocs: boolean;
}

/** Shared empty map so provider-less consumers don't allocate one per render. */
export const NO_WIZARD_TABS: ReadonlyMap<string, WizardTabActivity> = new Map();

/** The wizard running on `tab` right now, here or on the desktop this client mirrors. */
export function wizardActivityOf(
	activity: ReadonlyMap<string, WizardTabActivity>,
	tab: Pick<AITab, 'id' | 'wizardState'>
): Pick<WizardTabActivity, 'isGeneratingDocs'> | undefined {
	return (
		activity.get(tab.id) ??
		(isMirroredWizard(tab)
			? { isGeneratingDocs: tab.wizardState?.isGeneratingDocs ?? false }
			: undefined)
	);
}

/**
 * Roll per-tab wizard activity up to the agents that own it, keeping ONLY tabs that
 * are still open in the tab strip.
 *
 * The liveness check is the point. Wizard state lives in a hook map keyed by tab id
 * and every path that makes a tab go away (close, close-all, snooze, agent delete) has
 * to remember to evict its entry; one that forgets used to strand an entry whose
 * `isActive` stayed true forever, and the Left Bar rendered a wand for an agent with no
 * wizard tab in it and no way to reach one. Filtering at read time means a forgotten
 * eviction can no longer produce a wand that points at nothing.
 *
 * Snoozed tabs deliberately do NOT count: the tab is not in the strip, so a wand on
 * the agent row would be the same lie.
 */
export function rollUpWizardActivityToSessions(
	activity: ReadonlyMap<string, WizardTabActivity>,
	sessions: Session[]
): Map<string, { isGeneratingDocs: boolean }> {
	const bySession = new Map<string, { isGeneratingDocs: boolean }>();
	const add = (sessionId: string, isGeneratingDocs: boolean) =>
		bySession.set(sessionId, {
			isGeneratingDocs: (bySession.get(sessionId)?.isGeneratingDocs ?? false) || isGeneratingDocs,
		});

	for (const [tabId, info] of activity) {
		if (!info.sessionId) continue;
		const session = sessions.find((s) => s.id === info.sessionId);
		if (!session?.aiTabs?.some((tab) => tab.id === tabId)) continue;
		add(info.sessionId, info.isGeneratingDocs);
	}
	for (const session of sessions) {
		for (const tab of session.aiTabs ?? []) {
			if (isMirroredWizard(tab)) add(session.id, tab.wizardState?.isGeneratingDocs ?? false);
		}
	}

	return bySession;
}
