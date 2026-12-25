/**
 * quoteIntoComposer - "Quote in Message" from a surface that is not the chat.
 *
 * The transcript quotes straight into the composer under it (TerminalOutput's
 * own handler). A file tab has no composer under it: the AI tab's composer
 * only renders when that tab is the visible one. So quoting from File Preview
 * appends to the agent's active AI tab draft, switches the main window to that
 * tab, and asks the panel to put the caret in the composer. A Design Mode pick
 * goes to the same tab the same way, as a chip staged on it rather than text.
 */

import { appendBlockToDraft, appendQuoteToDraft, appendTextToDraft } from '../utils/quoteSelection';
import { clearLiveDraft, setLiveDraft } from '../utils/liveDraftStore';
import { useComposerInputStore } from '../stores/composerInputStore';
import {
	getSessionById,
	useSessionStore,
	updateAiTab,
	updateSessionWith,
} from '../stores/sessionStore';
import { useUIStore } from '../stores/uiStore';
import { aiTabFocusFields } from '../utils/tabFocusFields';
import { notifyToast } from '../stores/notificationStore';
import { collectLeafTabRefs, findLeafByTabRef, focusPaneInSession } from '../utils/panelLayout';
import { jumpToAgent } from './agentNavigation';
import { visibleAiTabs } from '../utils/unifiedTabOrderUtils';
import { getDraftText } from '../utils/tabHelpers';
import type { AITab, Session, StagedDesignPick } from '../types';

/**
 * The AI tab a quote lands in, and whether reaching it means leaving a tiled
 * group. Inside a group that has an AI pane, the quote goes to that pane (the
 * active AI tab when it is one of them) and the layout stays as it is; leaving
 * the group to show a standalone tab would undo the split the user built to
 * read the file beside the chat.
 *
 * `tabId` names the tab outright (a Design Mode pick card's "To" choice,
 * `browser-pick --ai-tab`): it is used when it is one of the agent's visible
 * AI tabs and null otherwise, never swapped for another tab. It stays in the
 * group on screen when it is one of the group's panes.
 */
export function resolveComposerTarget(
	session: Session,
	tabId?: string
): { tabId: string; inGroup: boolean } | null {
	const group = session.activeGroupId
		? session.tabGroups?.find((g) => g.id === session.activeGroupId)
		: undefined;
	const aiPanes = group
		? collectLeafTabRefs(group.layout)
				.filter((ref) => ref.type === 'ai')
				.map((ref) => ref.id)
		: [];
	if (tabId) {
		if (!visibleAiTabs(session.aiTabs).some((tab) => tab.id === tabId)) return null;
		return { tabId, inGroup: aiPanes.includes(tabId) };
	}
	const paneTabId = aiPanes.includes(session.activeTabId) ? session.activeTabId : aiPanes[0];
	if (paneTabId) return { tabId: paneTabId, inGroup: true };
	return session.activeTabId ? { tabId: session.activeTabId, inGroup: false } : null;
}

/** The AI tab a delivery lands in, and whether it is a pane of the tiled group on screen. */
export interface ComposerTargetTab {
	tab: AITab;
	inGroup: boolean;
}

/**
 * The AI tab a delivery to `sessionId` lands in ({@link resolveComposerTarget},
 * or `tabId` when the caller names one), or null when the agent is gone, has no
 * AI tab, or has no visible tab `tabId`. It says nothing about a miss: each
 * caller tells the user in its own words (a quote, a chip, a queued pick), so
 * the three cannot disagree on which tab a pick goes to.
 */
export function resolveComposerTargetTab(
	sessionId: string,
	tabId?: string
): ComposerTargetTab | null {
	const session = useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	const target = session ? resolveComposerTarget(session, tabId) : null;
	const tab = target ? session?.aiTabs.find((t) => t.id === target.tabId) : undefined;
	return target && tab ? { tab, inGroup: target.inGroup } : null;
}

/**
 * {@link resolveComposerTargetTab}, with a toast that says so when there is no
 * tab, rather than leave the user wondering where the delivery went.
 */
function findComposerTargetTab(
	sessionId: string,
	missingTabMessage: string,
	tabId?: string
): ComposerTargetTab | null {
	const target = resolveComposerTargetTab(sessionId, tabId);
	if (!target) {
		notifyToast({ color: 'yellow', title: 'Nothing to Quote Into', message: missingTabMessage });
	}
	return target;
}

function isActiveAgent(sessionId: string): boolean {
	return useSessionStore.getState().activeSessionId === sessionId;
}

/**
 * Whether the live composer slot holds `tabId`'s draft (or unowned text it
 * will adopt). It does only while this agent is the active one; anywhere else
 * the tab's saved draft is the source of truth.
 */
function liveSlotHoldsTab(sessionId: string, tabId: string): boolean {
	const { aiValueTabId } = useComposerInputStore.getState();
	return aiValueTabId === tabId || (isActiveAgent(sessionId) && aiValueTabId === null);
}

/**
 * Land the user in `tabId`'s composer: bring its agent on screen, show the tab
 * (or focus its pane in the tiled group on screen), and ask the panel to put
 * the caret there.
 */
function revealComposerTab(sessionId: string, tabId: string, inGroup: boolean): void {
	if (!isActiveAgent(sessionId)) {
		// A caller outside the agent on screen (`maestro-cli browser-pick
		// --focus` into a background browser, a diff review for another
		// agent) must also bring that agent up, or the focus request below
		// lands in the visible agent's composer. The switch loads the tab's
		// saved draft, which the caller has already written. `stayInTiledGroup`
		// keeps the layout the user built in that agent when the target is one
		// of its panes.
		jumpToAgent(sessionId, { tabId, stayInTiledGroup: inGroup });
	} else {
		updateSessionWith(sessionId, (s) => {
			if (!inGroup) return { ...s, ...aiTabFocusFields(tabId) };
			// Focus the AI pane, not just the tab: the composer is drawn for
			// the group's focused pane, so a file pane left focused hides it.
			const group = s.tabGroups?.find((g) => g.id === s.activeGroupId);
			const leaf = group ? findLeafByTabRef(group.layout, { type: 'ai', id: tabId }) : null;
			return group && leaf
				? focusPaneInSession(s, group.id, leaf.id)
				: { ...s, activeTabId: tabId };
		});
	}
	useUIStore.getState().requestTabFocus({ type: 'ai', id: tabId });
}

/** How {@link insertIntoAgentComposer} adds its text and where it leaves the user. */
export interface ComposerInsertOptions {
	/**
	 * `quote` prefixes every line with `> `; `block` appends the text as-is on
	 * its own lines; `text` continues the draft's last line, spaced as typed;
	 * `exact` appends the text exactly as given, spacing and line breaks included.
	 */
	format: 'quote' | 'block' | 'text' | 'exact';
	/** Images (data URLs) to stage on the same tab, deduped against what is staged. */
	images?: string[];
	/** False leaves the visible tab alone (CLI `--background`). Default true. */
	reveal?: boolean;
	/** Toast copy when the agent has no AI tab to take the text. */
	missingTabMessage?: string;
	/** The AI tab to write to, instead of the agent's composer target. */
	tabId?: string;
}

/**
 * Add `text` to the draft of `sessionId`'s active AI tab (the tiled group's
 * AI pane when a group is showing) or of `options.tabId`, stage any images on that tab, and by
 * default land the user in that composer.
 *
 * Returns the AI tab id, or null (and says so in a toast) when the agent is
 * gone or has no AI tab, rather than leave the user wondering where it went.
 */
export function insertIntoAgentComposer(
	sessionId: string,
	text: string,
	options: ComposerInsertOptions
): string | null {
	const target = findComposerTargetTab(
		sessionId,
		options.missingTabMessage ??
			'This agent has no AI tab. Open one, then quote the selection again.',
		options.tabId
	);
	if (!target) return null;
	const { tab, inGroup } = target;
	const tabId = tab.id;
	const append =
		options.format === 'quote'
			? appendQuoteToDraft
			: options.format === 'text'
				? appendTextToDraft
				: options.format === 'exact'
					? (draft: string, added: string) => draft + added
					: appendBlockToDraft;
	const reveal = options.reveal !== false;

	rewriteComposerDraft(sessionId, tab, (draft) => append(draft, text), {
		reveal,
		named: Boolean(options.tabId),
	});

	const images = options.images?.filter(Boolean) ?? [];
	if (images.length > 0) {
		updateAiTab(sessionId, tabId, (t) => {
			const staged = t.stagedImages ?? [];
			const fresh = images.filter((img) => !staged.includes(img));
			return fresh.length > 0 ? { ...t, stagedImages: [...staged, ...fresh] } : t;
		});
	}

	if (reveal) revealComposerTab(sessionId, tabId, inGroup);
	return tabId;
}

/**
 * Take `text` off the end of the draft {@link insertIntoAgentComposer} writes
 * to, only when the draft still ends with exactly it, and land the user in
 * that composer. The undo of an `exact` insert: what voice dictation's
 * "scratch that" asks for.
 *
 * @returns the AI tab id it was taken from; `false` when the draft does not
 *          end with `text` (nothing is written); null when the agent has no
 *          AI tab.
 */
export function eraseFromAgentComposer(sessionId: string, text: string): string | false | null {
	const target = resolveComposerTargetTab(sessionId);
	if (!target) return null;
	const { tab, inGroup } = target;
	const erased = rewriteComposerDraft(
		sessionId,
		tab,
		(draft) => (text && draft.endsWith(text) ? draft.slice(0, draft.length - text.length) : null),
		{ reveal: true }
	);
	if (!erased) return false;
	revealComposerTab(sessionId, tab.id, inGroup);
	return tab.id;
}

/**
 * Rewrite `tab`'s draft with `edit`, wherever its newest text lives, and leave
 * it in prose mode (typed or quoted text is never a shell command line).
 *
 * @param edit The new draft from the current one, or null to write nothing.
 * @param options.reveal False leaves a background agent's draft off the composer.
 * @param options.named The caller named `tab` outright. Unowned live text belongs
 *        to the tab on screen, so a named tab takes it only when it IS that tab.
 * @returns false when `edit` declined.
 */
function rewriteComposerDraft(
	sessionId: string,
	tab: AITab,
	edit: (draft: string) => string | null,
	{ reveal, named = false }: { reveal: boolean; named?: boolean }
): boolean {
	const tabId = tab.id;
	const composer = useComposerInputStore.getState();
	const ownsUnownedSlot = !named || getSessionById(sessionId)?.activeTabId === tabId;
	if (liveSlotHoldsTab(sessionId, tabId) && (composer.aiValueTabId === tabId || ownsUnownedSlot)) {
		// The live slot holds this tab's draft (or unowned text it will adopt):
		// edit what is on screen, which may be newer than tab.inputValue.
		const next = edit(composer.aiValue);
		if (next === null) return false;
		if (composer.aiCommandMode !== 'off') composer.setAiCommandMode('off');
		composer.setAiValue(next);
		composer.adoptAiDraft(tabId);
		// The live draft is what a send reads (`getDraftText`), so it is written
		// in the same step rather than left to the composer's own subscription.
		setLiveDraft(tabId, next);
		return true;
	}
	// The live slot belongs to another tab; its text is flushed to that tab on
	// its own timer. Build from this tab's newest text (a live-draft entry not
	// yet flushed, else the saved draft) and, when this agent is on screen, load
	// the result into the composer stamped with this tab as owner.
	const next = edit(getDraftText(tab));
	if (next === null) return false;
	// The entry would now shadow the saved draft written here.
	clearLiveDraft(tabId);
	updateAiTab(sessionId, tabId, { inputValue: next, commandMode: 'off' });
	if (isActiveAgent(sessionId) && reveal) composer.loadAiDraft(tabId, next, 'off');
	return true;
}

/** Where {@link stageDesignPickOnAgent} leaves the user. */
export interface DesignPickStageOptions {
	/** False leaves the visible tab alone ("Add and Pick Another", CLI `--background`). Default true. */
	reveal?: boolean;
	/** Toast copy when the agent has no AI tab to take the chip. */
	missingTabMessage?: string;
	/** The AI tab to stage on, instead of the agent's composer target. */
	tabId?: string;
}

/**
 * Stage a Design Mode pick as a chip on `sessionId`'s composer target (the AI
 * tab {@link resolveComposerTarget} picks, or `options.tabId`), after any chips
 * already there, and
 * by default land the user in that composer. The draft text is left as it is:
 * the chip is expanded into the message when it is sent.
 *
 * Returns the AI tab id, or null (and says so in a toast) when the agent is
 * gone or has no AI tab.
 */
export function stageDesignPickOnAgent(
	sessionId: string,
	pick: StagedDesignPick,
	options: DesignPickStageOptions = {}
): string | null {
	const target = findComposerTargetTab(
		sessionId,
		options.missingTabMessage ?? 'This agent has no AI tab. Open one, then pick again.',
		options.tabId
	);
	if (!target) return null;
	const { tab, inGroup } = target;
	// A chip is part of a message for the agent, and neither command rung sends
	// attachments, so the tab leaves command mode, as it does for a quote. The
	// live slot's mode is this tab's only while the slot holds its draft.
	if (liveSlotHoldsTab(sessionId, tab.id)) {
		const composer = useComposerInputStore.getState();
		if (composer.aiCommandMode !== 'off') composer.setAiCommandMode('off');
	}
	updateAiTab(sessionId, tab.id, (t) => ({
		...t,
		commandMode: 'off',
		stagedDesignPicks: [...(t.stagedDesignPicks ?? []), pick],
	}));
	if (options.reveal !== false) revealComposerTab(sessionId, tab.id, inGroup);
	return tab.id;
}

/**
 * Append `text` as a Markdown quote to the draft of `sessionId`'s active AI
 * tab, then land the user in that composer.
 *
 * Returns false (and says so in a toast) when the agent is gone or has no AI
 * tab, rather than leave the user wondering where the quote went.
 */
export function quoteIntoAgentComposer(sessionId: string, text: string): boolean {
	return insertIntoAgentComposer(sessionId, text, { format: 'quote' }) !== null;
}
