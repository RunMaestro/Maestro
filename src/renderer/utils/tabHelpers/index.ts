import { newEmptyTranscript } from '../../../shared/sessionTranscript';
// Tab helper functions for AI multi-tab support
// These helpers manage AITab state within Maestro sessions

import type { BrowserTab } from '../../../shared/browserPage';
import type { SketchTab } from '../../../shared/sketch/types';
import {
	Session,
	AITab,
	ClosedTab,
	ClosedTabEntry,
	FilePreviewTab,
	UnifiedTab,
	UnifiedTabRef,
	PanelLayoutNode,
	TabGroup,
	LogEntry,
	UsageStats,
	ToolType,
	ThinkingMode,
	QueuedItem,
} from '../../types';
import {
	formatSessionId,
	getTabDisplayName as libGetTabDisplayName,
} from '../../../shared/maestro-lib/store/tab-display';
import { generateId } from '../ids';
import { readLiftedTo } from '../../../shared/maestro-lib/agents/lift-pointer';
import { matchesNativeSessionBinding } from '../../../shared/maestro-lib/agents/providerSwap';
import { MAX_CLOSED_TAB_HISTORY } from '../../../shared/closedTabHistory';
import { DEFAULT_TAB_DEFAULTS, turnEntryIdFor } from '../../../shared/maestro-lib/agents/rules';
import type { MessagePin } from '../../../shared/messagePins';
import { foldParkedIntoOpenTabs } from '../../../shared/aiTabTurnState';
import { collectGroupMemberTabKeys } from '../../../shared/tabStripMembership';
import { getAutoRunFolderPath } from '../existingDocsDetector';
import { createTerminalTab, nextTerminalCoworkingId } from '../terminalTabHelpers';
import {
	agentHasVisibleTab,
	createBlankAiTab,
	ensureAgentHasVisibleTab,
	findActiveUnifiedTabIndex,
	getNavigableUnifiedTabOrder,
	hasUnreadVisibleTab,
	insertAfterActiveInUnifiedTabOrder,
	isAiTabHidden,
	visibleAiTabs,
} from '../unifiedTabOrderUtils';
import { useSettingsStore } from '../../stores/settingsStore';
import { useUIStore } from '../../stores/uiStore';
import { isWindowsPlatform } from '../platformUtils';
import {
	DEFAULT_BROWSER_TAB_URL,
	getBrowserTabTitle,
	isEphemeralBrowserTab,
	rehydrateBrowserTab,
} from '../browserTabPersistence';
import { getLiveDraft } from '../liveDraftStore';
import { hostedTabHoldsLine } from '../hostedTabLine';
import { migrationHoldsTab } from '../../../shared/maestro-lib/translation/send';
import { mapSnoozedAiTabs } from '../snoozedAiTabs';
import { getStuckTabIds } from '../stuckTabs';
import { codifyQueuedTurnSettings, resolveTabProvider } from '../providerTabSessions';
import {
	aiTabFocusFields,
	fileTabFocusFields,
	browserTabFocusFields,
	sketchTabFocusFields,
	terminalTabFocusFields,
	focusFieldsForTabRef,
	toggleReadOnlyModeFields,
	permissionModeFields,
	nextPermissionMode,
	setShowThinkingFields,
	standaloneFocusPatch,
} from './focusFields';
import {
	groupFocusFields,
	resolveFocusedPaneTabRef,
	findGroupPaneForTab,
	findGroupPaneForAiTab,
} from './groupFocus';
import { sentFromFields } from '../../services/thisComputer';

// Both live in unifiedTabOrderUtils so terminalTabHelpers can reach them without a
// circular import; re-exported here because tabHelpers is where callers look for
// tab visibility rules.
export {
	agentHasVisibleTab,
	createBlankAiTab,
	ensureAgentHasVisibleTab,
	getNavigableUnifiedTabOrder,
	hasUnreadVisibleTab,
	isAiTabHidden,
	visibleAiTabs,
};
export {
	aiTabFocusFields,
	fileTabFocusFields,
	browserTabFocusFields,
	sketchTabFocusFields,
	terminalTabFocusFields,
	focusFieldsForTabRef,
	toggleReadOnlyModeFields,
	permissionModeFields,
	nextPermissionMode,
	setShowThinkingFields,
	standaloneFocusPatch,
};
export { groupFocusFields, resolveFocusedPaneTabRef, findGroupPaneForTab };
export {
	createSketchTab,
	getSketchTabLabel,
	openSketchTab,
	renameSketchTab,
	type OpenSketchTabResult,
} from './sketchTabs';

/**
 * Reveal a hidden AI tab, permanently. Called when the user deliberately opens a
 * consult tab (via the attribution header's deep link). Returns the session
 * unchanged when the tab is absent or already visible, so callers can apply it
 * unconditionally without churning state.
 */
export function revealAiTab(session: Session, tabId: string): Session {
	const tab = session.aiTabs?.find((t) => t.id === tabId);
	if (!tab || !isAiTabHidden(tab)) return session;
	return {
		...session,
		aiTabs: session.aiTabs.map((t) =>
			t.id === tabId
				? {
						...t,
						hidden: false,
						...(t.relayConversation && {
							relayConversation: {
								...t.relayConversation,
								archivedAt: undefined,
								lastActivityAt: Date.now(),
							},
						}),
					}
				: t
		),
	};
}

/**
 * Build the unified tab list from a session's tab data.
 * Follows unifiedTabOrder, then appends any orphaned tabs as a safety net
 * (e.g., from migration or state corruption).
 *
 * Single source of truth - used by useTabHandlers and tabStore selectors.
 */
export function buildUnifiedTabs(session: Session): UnifiedTab[] {
	if (!session) return [];
	const { aiTabs, filePreviewTabs, browserTabs, terminalTabs, unifiedTabOrder } = session;

	// Hidden AI tabs are excluded up front, so neither the ordered walk below nor
	// the orphan fallback can re-surface them (the fallback would: a hidden tab
	// keeps its unifiedTabOrder ref, but dropping the ref instead would lose its
	// position on reveal).
	const aiTabMap = new Map(
		(aiTabs || []).filter((tab) => !isAiTabHidden(tab)).map((tab) => [tab.id, tab])
	);
	const fileTabMap = new Map((filePreviewTabs || []).map((tab) => [tab.id, tab]));
	const browserTabMap = new Map((browserTabs || []).map((tab) => [tab.id, tab]));
	const sketchTabMap = new Map((session.sketchTabs || []).map((tab) => [tab.id, tab]));
	const terminalTabMap = new Map((terminalTabs || []).map((tab) => [tab.id, tab]));
	// Groups are the 5th unified tab type: a tiled group appears as a single chip
	// referenced by a `group` ref in the order. Resolve those refs to their TabGroup.
	const groupMap = new Map((session.tabGroups || []).map((g) => [g.id, g]));

	const result: UnifiedTab[] = [];

	// Follow unified order for tabs that have entries
	for (const ref of unifiedTabOrder || []) {
		if (ref.type === 'ai') {
			const tab = aiTabMap.get(ref.id);
			if (tab) {
				result.push({ type: 'ai', id: ref.id, data: tab });
				aiTabMap.delete(ref.id);
			}
		} else if (ref.type === 'file') {
			const tab = fileTabMap.get(ref.id);
			if (tab) {
				result.push({ type: 'file', id: ref.id, data: tab });
				fileTabMap.delete(ref.id);
			}
		} else if (ref.type === 'browser') {
			const tab = browserTabMap.get(ref.id);
			if (tab) {
				result.push({ type: 'browser', id: ref.id, data: tab });
				browserTabMap.delete(ref.id);
			}
		} else if (ref.type === 'sketch') {
			const tab = sketchTabMap.get(ref.id);
			if (tab) {
				result.push({ type: 'sketch', id: ref.id, data: tab });
				sketchTabMap.delete(ref.id);
			}
		} else if (ref.type === 'group') {
			const group = groupMap.get(ref.id);
			if (group) {
				result.push({ type: 'group', id: ref.id, data: group });
				groupMap.delete(ref.id);
			}
		} else {
			const tab = terminalTabMap.get(ref.id);
			if (tab) {
				result.push({ type: 'terminal', id: ref.id, data: tab });
				terminalTabMap.delete(ref.id);
			}
		}
	}

	// Append any orphaned tabs not in unified order (data integrity fallback)
	for (const [id, tab] of aiTabMap) {
		result.push({ type: 'ai', id, data: tab });
	}
	for (const [id, tab] of fileTabMap) {
		result.push({ type: 'file', id, data: tab });
	}
	for (const [id, tab] of browserTabMap) {
		result.push({ type: 'browser', id, data: tab });
	}
	for (const [id, tab] of sketchTabMap) {
		result.push({ type: 'sketch', id, data: tab });
	}
	for (const [id, tab] of terminalTabMap) {
		result.push({ type: 'terminal', id, data: tab });
	}
	// Any group not represented by a ref in the order (e.g. created by a path that
	// didn't thread the ref, or a not-yet-normalized session): append so the group
	// chip is never lost from the strip. normalizeTabGroups backfills the ref on load.
	for (const [id, group] of groupMap) {
		result.push({ type: 'group', id, data: group });
	}

	// Hide tabs that are tiled into a group: the group's chip stands in for them in
	// the strip, so a tiled tab must not also appear as its own chip. Tiling removes
	// the ref from unifiedTabOrder, but the tab still lives in aiTabs/filePreviewTabs/
	// etc., so the orphan fallback above would otherwise re-surface it. One filter at
	// the end covers both entry paths. No groups -> no allocation, no filtering.
	const memberKeys = collectGroupMemberTabKeys(session);
	if (memberKeys.size === 0) return result;
	return result.filter((t) => !memberKeys.has(`${t.type}:${t.id}`));
}

/**
 * Ensure a tab ID is present in unifiedTabOrder.
 * Returns the order unchanged if already present, or with the tab appended.
 */
export function ensureInUnifiedTabOrder(
	unifiedTabOrder: UnifiedTabRef[],
	type: 'ai' | 'file' | 'browser' | 'sketch' | 'terminal',
	id: string
): UnifiedTabRef[] {
	const exists = unifiedTabOrder.some((ref) => ref.type === type && ref.id === id);
	if (exists) return unifiedTabOrder;
	return [...unifiedTabOrder, { type, id }];
}

/**
 * Get a repaired unifiedTabOrder that includes any orphaned tabs.
 * Follows the existing unifiedTabOrder, then appends tabs that exist in
 * aiTabs/filePreviewTabs but are missing from the order.
 *
 * This keeps navigation in sync with rendering (which uses buildUnifiedTabs).
 * Returns the original array unchanged if no orphans are found (no allocation).
 */
export function getRepairedUnifiedTabOrder(session: Session): UnifiedTabRef[] {
	const order = session.unifiedTabOrder || [];
	const aiTabs = session.aiTabs || [];
	const fileTabs = session.filePreviewTabs || [];
	const browserTabs = session.browserTabs || [];
	const sketchTabs = session.sketchTabs || [];
	const terminalTabs = session.terminalTabs || [];

	// Build sets of IDs that actually exist (for pruning stale entries)
	const liveAiIds = new Set(aiTabs.map((t) => t.id));
	const liveFileIds = new Set(fileTabs.map((t) => t.id));
	const liveBrowserIds = new Set(browserTabs.map((t) => t.id));
	const liveSketchIds = new Set(sketchTabs.map((t) => t.id));
	const liveTerminalIds = new Set(terminalTabs.map((t) => t.id));
	// Groups are the 5th unified type: a `group` ref is live while its TabGroup
	// exists. Tabs tiled INTO a group are represented by the group ref, so they must
	// NOT be re-appended as orphans below (that would double them in the strip and
	// desync navigation from what buildUnifiedTabs renders).
	const liveGroupIds = new Set((session.tabGroups || []).map((g) => g.id));
	const groupMemberKeys = collectGroupMemberTabKeys(session);

	// Prune stale entries and duplicates - refs whose tabs no longer exist, and
	// later duplicate refs for the same type+id (buildUnifiedTabs also skips both).
	// Without this, navigation indices diverge from the rendered tab bar.
	const seen = new Set<string>();
	const prunedOrder = order.filter((ref) => {
		const key = `${ref.type}:${ref.id}`;
		if (seen.has(key)) return false;
		seen.add(key);
		// A tab tiled into a group is represented by the group ref, never its own
		// standalone ref. buildUnifiedTabs filters these out at the end, so a lingering
		// member ref in the order stays invisible in the strip - but navigation would
		// still walk it, making Cmd+N / next-prev step through group members one by one
		// instead of treating the group as a single stop. Drop member refs here so the
		// navigable order matches exactly what the tab bar renders.
		if (ref.type !== 'group' && groupMemberKeys.has(key)) return false;
		if (ref.type === 'ai') return liveAiIds.has(ref.id);
		if (ref.type === 'file') return liveFileIds.has(ref.id);
		if (ref.type === 'browser') return liveBrowserIds.has(ref.id);
		if (ref.type === 'sketch') return liveSketchIds.has(ref.id);
		if (ref.type === 'group') return liveGroupIds.has(ref.id);
		return liveTerminalIds.has(ref.id);
	});

	// Track which live IDs are already in the pruned order
	const aiIdsInOrder = new Set<string>();
	const fileIdsInOrder = new Set<string>();
	const browserIdsInOrder = new Set<string>();
	const sketchIdsInOrder = new Set<string>();
	const terminalIdsInOrder = new Set<string>();
	for (const ref of prunedOrder) {
		if (ref.type === 'ai') aiIdsInOrder.add(ref.id);
		else if (ref.type === 'file') fileIdsInOrder.add(ref.id);
		else if (ref.type === 'browser') browserIdsInOrder.add(ref.id);
		else if (ref.type === 'sketch') sketchIdsInOrder.add(ref.id);
		else terminalIdsInOrder.add(ref.id);
	}

	// Collect orphaned tabs (exist in data but missing from order). Tabs tiled into a
	// group are intentionally absent from the order (the group ref stands in), so skip
	// them here - re-adding them would resurrect a duplicate standalone chip.
	const orphanedRefs: UnifiedTabRef[] = [];
	for (const tab of aiTabs) {
		if (!aiIdsInOrder.has(tab.id) && !groupMemberKeys.has(`ai:${tab.id}`)) {
			orphanedRefs.push({ type: 'ai', id: tab.id });
		}
	}
	for (const tab of fileTabs) {
		if (!fileIdsInOrder.has(tab.id) && !groupMemberKeys.has(`file:${tab.id}`)) {
			orphanedRefs.push({ type: 'file', id: tab.id });
		}
	}
	for (const tab of browserTabs) {
		if (!browserIdsInOrder.has(tab.id) && !groupMemberKeys.has(`browser:${tab.id}`)) {
			orphanedRefs.push({ type: 'browser', id: tab.id });
		}
	}
	for (const tab of sketchTabs) {
		if (!sketchIdsInOrder.has(tab.id) && !groupMemberKeys.has(`sketch:${tab.id}`)) {
			orphanedRefs.push({ type: 'sketch', id: tab.id });
		}
	}
	for (const tab of terminalTabs) {
		if (!terminalIdsInOrder.has(tab.id) && !groupMemberKeys.has(`terminal:${tab.id}`)) {
			orphanedRefs.push({ type: 'terminal', id: tab.id });
		}
	}

	// Return original if nothing changed (avoids allocation)
	if (prunedOrder.length === order.length && orphanedRefs.length === 0) return order;
	if (orphanedRefs.length === 0) return prunedOrder;
	return [...prunedOrder, ...orphanedRefs];
}

/**
 * Move the currently active tab to the first or last position in the unified tab
 * order. Works across ALL tab kinds (AI, file, browser, terminal) since it operates
 * on unifiedTabOrder, the single source of truth for visual tab position.
 *
 * Uses the repaired order so the move aligns with what TabBar renders and stale /
 * duplicate refs are pruned as a side effect. The active tab stays active - only its
 * position changes, so no active-tab-id fields are touched.
 *
 * Returns the original session unchanged (no allocation) when there are fewer than
 * two tabs, no active tab is present in the order, or the active tab already sits at
 * the target edge.
 *
 * @param session - The Maestro session
 * @param edge - 'start' moves the active tab to the first slot, 'end' to the last
 * @returns New session with the reordered unifiedTabOrder, or the original if it's a no-op
 */
export function moveActiveUnifiedTabToEdge(session: Session, edge: 'start' | 'end'): Session {
	const order = getRepairedUnifiedTabOrder(session);
	if (order.length < 2) return session;

	const activeIndex = findActiveUnifiedTabIndex(session, order);
	if (activeIndex === -1) return session;

	const targetIndex = edge === 'start' ? 0 : order.length - 1;
	if (activeIndex === targetIndex) return session;

	const newOrder = [...order];
	const [moved] = newOrder.splice(activeIndex, 1);
	if (edge === 'start') {
		newOrder.unshift(moved);
	} else {
		newOrder.push(moved);
	}

	return { ...session, unifiedTabOrder: newOrder };
}

/**
 * Move one unified tab to another tab's slot, addressed by tab id. This is the
 * drag-to-reorder gesture: a chip released on a sibling chip lands where that
 * sibling sits.
 *
 * Identity, not position, is what the caller passes, and that is the whole point.
 * The strip renders `buildUnifiedTabs`, which drops hidden AI tabs (unopened
 * cross-agent consults keep their ref in the order) and tabs tiled into a group.
 * A chip's index in the STRIP is therefore not its index in `unifiedTabOrder` -
 * a session with seven hidden consult tabs had every drag splicing a ref seven
 * slots away from the one the user grabbed, usually moving a hidden tab and
 * leaving the strip visibly unchanged. Resolving both ends by id is the only way
 * the two spaces cannot drift.
 *
 * Direction decides the landing side, the way a tab strip is expected to feel:
 * dragging forwards drops the tab just PAST the target, dragging backwards drops
 * it in the target's own slot.
 *
 * Returns the session unchanged when either id is absent from the order or the
 * two are the same tab.
 *
 * @param session - The Maestro session
 * @param sourceTabId - Id of the tab being dragged
 * @param targetTabId - Id of the tab it was dropped on
 * @returns New session with the reordered unifiedTabOrder, or the original if it's a no-op
 */
export function moveUnifiedTabToTarget(
	session: Session,
	sourceTabId: string,
	targetTabId: string
): Session {
	if (sourceTabId === targetTabId) return session;

	const order = getRepairedUnifiedTabOrder(session);
	const fromIndex = order.findIndex((ref) => ref.id === sourceTabId);
	const toIndex = order.findIndex((ref) => ref.id === targetTabId);
	if (fromIndex === -1 || toIndex === -1) return session;

	const newOrder = [...order];
	const [moved] = newOrder.splice(fromIndex, 1);
	// Re-find the target AFTER the removal rather than reusing toIndex: the splice
	// shifts everything past the source, and hidden refs may sit between the two.
	const landing = newOrder.findIndex((ref) => ref.id === targetTabId);
	newOrder.splice(fromIndex < toIndex ? landing + 1 : landing, 0, moved);

	return { ...session, unifiedTabOrder: newOrder };
}

/**
 * Get the initial name to show in the rename modal.
 * Returns empty string if no custom name is set (name is null),
 * or the custom name if user has set one.
 *
 * @param tab - The AI tab being renamed
 * @returns The name to pre-fill in the rename input (empty for auto-generated names)
 */
/**
 * Get the display name for a tab: its name, else its formatted provider session
 * id, else "New Session". The rule lives in `maestro-lib` so the TUI's tab
 * switcher labels an unnamed tab the same way.
 *
 * The `sessionAgentSessionId` parameter is accepted for signature compatibility
 * but intentionally ignored: borrowing it caused freshly-created sibling tabs
 * to inherit the previously-active tab's id (e.g. multiple OpenCode tabs all
 * displaying the same `SES_XXXX`).
 */
export function getTabDisplayName(tab: AITab, _sessionAgentSessionId?: string | null): string {
	return libGetTabDisplayName(tab);
}

export { formatSessionId };

/**
 * Whether a name is really just the id label {@link getTabDisplayName} falls back
 * to when a tab has no name at all (`8535E0E3`, `SES_4BCD`, `THR_ABC1`).
 *
 * Surfaces that RECORD a tab's display name - the history entry's `sessionName`,
 * the session-origins store - capture whatever was on screen, so an unnamed tab
 * records its own fallback. Anything that later restores a name from one of
 * those records has to ask this first: writing the label back as `tab.name`
 * turns a placeholder into a CUSTOM name, and a tab with a custom name is never
 * auto-named again. It renders identically, so the tab looks merely unnamed
 * while quietly having opted out of ever getting a real name.
 *
 * Compares against the formatter rather than matching a hex pattern: only one of
 * the four id shapes it produces is 8 hex characters, so a regex silently lets
 * the OpenCode and Codex labels through.
 */
export function isSessionIdLabel(name: string | null | undefined, agentSessionId?: string | null) {
	if (!name || !agentSessionId) return false;
	return name === formatSessionId(agentSessionId);
}

export function getInitialRenameValue(tab: AITab): string {
	return tab.name || '';
}

/**
 * The filename a file tab's content should be previewed AS: the tab's display
 * name with its extension re-attached.
 *
 * A `FilePreviewTab` stores the stem and the extension separately so the tab
 * strip can render them differently, but every content decision downstream of
 * `FilePreview` keys off the extension: markdown vs plain text, image, CSV,
 * JSONL, mermaid, HTML render, binary. Passing the bare `tab.name` silently
 * demotes a `.md` file to unformatted source, which is exactly what happened to
 * tiled file panes. Any caller building the `file` prop for `FilePreview` MUST
 * go through this rather than re-deriving the concatenation.
 */
export function getFileTabFileName(tab: Pick<FilePreviewTab, 'name' | 'extension'>): string {
	return `${tab.name}${tab.extension ?? ''}`;
}

/**
 * Attempt to extract a tab name from the user's message using fast client-side
 * pattern matching. This avoids spawning an expensive ephemeral agent for messages
 * that clearly reference a GitHub PR, issue, or similar identifiable resource.
 *
 * @param message - The user's input message
 * @returns A short tab name if a pattern matched, or null to fall back to agent naming
 */
export function extractQuickTabName(message: string): string | null {
	// GitHub PR URL: https://github.com/org/repo/pull/123
	const ghPrUrl = message.match(/github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/);
	if (ghPrUrl) {
		return `PR #${ghPrUrl[2]}`;
	}

	// GitHub issue URL: https://github.com/org/repo/issues/123
	const ghIssueUrl = message.match(/github\.com\/[^/]+\/([^/]+)\/issues\/(\d+)/);
	if (ghIssueUrl) {
		return `Issue #${ghIssueUrl[2]}`;
	}

	// GitHub discussion URL: https://github.com/org/repo/discussions/123
	const ghDiscussionUrl = message.match(/github\.com\/[^/]+\/([^/]+)\/discussions\/(\d+)/);
	if (ghDiscussionUrl) {
		return `Discussion #${ghDiscussionUrl[2]}`;
	}

	// Jira-style ticket: PROJ-1234
	const jiraTicket = message.match(/\b([A-Z][A-Z0-9]+-\d+)\b/);
	if (jiraTicket) {
		return jiraTicket[1];
	}

	// Linear-style ticket: PROJ-123 (shorter numbers)
	// Already covered by the Jira pattern above

	// Inline "PR #123" or "pull request #123" (not in a URL)
	const prRef = message.match(/\b(?:PR|pull request)\s*#(\d+)\b/i);
	if (prRef) {
		return `PR #${prRef[1]}`;
	}

	// Inline "issue #123"
	const issueRef = message.match(/\bissue\s*#(\d+)\b/i);
	if (issueRef) {
		return `Issue #${issueRef[1]}`;
	}

	return null;
}

/**
 * Whether a tab's composer holds staged attachments: images, or Design Mode
 * chips. Either one is a sendable draft on its own, with no text typed.
 */
export function hasStagedAttachments(tab: AITab): boolean {
	return (tab.stagedImages?.length ?? 0) > 0 || (tab.stagedDesignPicks?.length ?? 0) > 0;
}

/**
 * Check if a tab has draft content (unsent input, staged images, or Design
 * Mode chips).
 * Used for determining if a tab should be shown in "unread only" filter mode.
 *
 * Prefers the live textarea value from liveDraftStore (which the active tab
 * keeps current on every keystroke) over `tab.inputValue` (only synced on
 * blur/submit). This keeps the draft indicator and close confirmation in
 * sync with what's actually on screen.
 *
 * @param tab - The AI tab to check
 * @returns True if the tab has unsent text input or staged attachments
 */
export function hasDraft(tab: AITab): boolean {
	return getDraftText(tab).trim() !== '' || hasStagedAttachments(tab);
}

/**
 * The text of a tab's unsent draft, as it is on screen: the live textarea
 * value for the tab the composer is drafting for (liveDraftStore), else the
 * persisted `tab.inputValue`. Read this rather than `tab.inputValue`, which
 * lags the active tab's composer until blur, submit or tab switch.
 */
export function getDraftText(tab: AITab): string {
	const liveValue = getLiveDraft(tab.id);
	return liveValue !== undefined ? liveValue : (tab.inputValue ?? '');
}

/**
 * Check if a tab has an active (unfinished) wizard session.
 * Used to determine if closing the tab should show a confirmation modal.
 *
 * @param tab - The AI tab to check
 * @returns True if the tab has an active wizard that hasn't completed
 */
export function hasActiveWizard(tab: AITab): boolean {
	return tab.wizardState?.isActive === true;
}

/**
 * Check if a tab's active wizard has any user interaction.
 * Returns true if the user has sent messages, typed input, or staged images
 * or Design Mode chips.
 * Used to decide whether closing the wizard should show a confirmation dialog.
 *
 * @param tab - The AI tab to check
 * @returns True if the wizard has user interaction worth confirming loss of
 */
export function hasWizardInteraction(tab: AITab): boolean {
	if (!tab.wizardState?.isActive) return false;
	const hasUserMessages =
		tab.wizardState.conversationHistory?.some((m) => m.role === 'user') ?? false;
	const hasInput = (tab.inputValue ?? '').trim() !== '';
	return hasUserMessages || hasInput || hasStagedAttachments(tab);
}

/**
 * Collect the ids of AI tabs that have at least one queued execution item waiting
 * in the execution queue (a message or command targeting that tab). A tab with
 * pending queued work needs attention, so it must survive the unread filter and stay
 * reachable by keyboard navigation. Paused items still count - they remain queued,
 * awaiting the user. Centralized so every unread-filter surface agrees. Takes the
 * queue array (not the whole session) so callers can memoize on its stable identity.
 */
export function computeQueuedTabIds(queue: QueuedItem[]): Set<string> {
	const ids = new Set<string>();
	for (const item of queue ?? []) {
		ids.add(item.tabId);
	}
	return ids;
}

/**
 * Turn a wizard tab back into an ordinary AI tab WITHOUT losing anything.
 *
 * The inline wizard keeps its conversation in `tab.wizardState.conversationHistory`
 * and renders it through WizardConversationView, which is a completely separate
 * store from `tab.logs` / TerminalOutput. Dropping `wizardState` therefore drops
 * the entire wizard conversation and the provider session handle with it, leaving
 * a tab that looks empty. Every exit from wizard mode routes through here so the
 * transcript is flattened into the normal log first:
 *
 *   - Wizard completes (handleWizardComplete)
 *   - User clicks "Exit Wizard" or cancels document generation (handleExitWizard)
 *   - App restarts and the in-memory wizard state is gone (wizard sync effect)
 *
 * Deliberately excluded: closing the wizard TAB. That already warns the user that
 * progress will be lost, and the tab itself is going away.
 *
 * Idempotent - entries already present (matched by their `wizard-` prefixed id)
 * are not appended twice, so a second call after a racing state update is safe.
 *
 * @param tab - The AI tab holding the wizard
 * @param options.summary - Optional closing entry appended after the transcript
 * @returns A new tab with the wizard flattened, or the same tab if it has no wizard
 */
export function flattenWizardIntoTab(tab: AITab, options?: { summary?: LogEntry }): AITab {
	const wizardState = tab.wizardState;
	if (!wizardState) return tab;

	const existingIds = new Set(tab.logs.map((log) => log.id));
	const wizardLogEntries: LogEntry[] = (wizardState.conversationHistory ?? [])
		.map((msg) => ({
			id: `wizard-${msg.id}`,
			timestamp: msg.timestamp,
			source: (msg.role === 'user' ? 'user' : 'ai') as LogEntry['source'],
			text: msg.content,
			images: msg.images,
			delivered: true,
		}))
		.filter((entry) => !existingIds.has(entry.id));

	const trailing =
		options?.summary && !existingIds.has(options.summary.id) ? [options.summary] : [];

	return {
		...tab,
		logs: [...tab.logs, ...wizardLogEntries, ...trailing],
		// The wizard owns the provider session while it runs. Promote it so the
		// user can keep talking to the same context in the plain tab.
		agentSessionId: wizardState.agentSessionId || tab.agentSessionId,
		wizardState: undefined,
	};
}

/**
 * Filter a unified tab order down to the refs that TabBar actually displays when the
 * "unread only" tab filter is active. Applies the same two predicates TabBar.tsx does, so
 * keyboard jump shortcuts (Cmd+1..9, Cmd+0) stay aligned with the rendered tab strip.
 *
 * See {@link aiTabPassesUnreadFilter} and {@link nonAiTabPassesUnreadFilter} for the rules.
 *
 * @param session - The Maestro session supplying activeTabId / inputMode / aiTabs
 * @param order   - Unified tab order to filter (typically getRepairedUnifiedTabOrder(session))
 * @returns Filtered UnifiedTabRef[] in the same relative order
 */
export function filterUnifiedTabOrderForUnread(
	session: Session,
	order: UnifiedTabRef[]
): UnifiedTabRef[] {
	const settings = useSettingsStore.getState();
	const showStarred = settings.showStarredInUnreadFilter;
	const inputMode = session.inputMode ?? 'ai';
	const activeTabId = session.activeTabId ?? null;
	const queuedTabIds = computeQueuedTabIds(session.executionQueue);
	const stuckTabIds = getStuckTabIds(session.id);

	return order.filter((ref) => {
		if (ref.type === 'ai') {
			const tab = session.aiTabs.find((t) => t.id === ref.id);
			if (!tab) return false;
			return aiTabPassesUnreadFilter(
				tab,
				inputMode,
				activeTabId,
				showStarred,
				queuedTabIds,
				stuckTabIds
			);
		}
		// A group is shown iff ANY of its member tabs passes the unread filter (the
		// group chip stands in for its collapsed members, so it inherits their unread
		// state). Otherwise the whole group hides, like any other filtered-out tab.
		if (ref.type === 'group') {
			const group = session.tabGroups?.find((g) => g.id === ref.id);
			return group ? groupHasUnreadTabs(session, group) : false;
		}
		return nonAiTabPassesUnreadFilter(ref.type, ref.id, session, settings);
	});
}

/**
 * Shared predicate: does this file, browser, sketch or terminal tab pass the
 * "unread" filter? They have no unread state, so each kind passes only when its
 * opt-in setting is on, or when it is the active tab of its kind (never hide what
 * the user is looking at). A sketch has no opt-in setting yet, so only the active
 * one stays. TabBar and the keyboard filter both ask here.
 */
export function nonAiTabPassesUnreadFilter(
	kind: 'file' | 'browser' | 'sketch' | 'terminal',
	tabId: string,
	active: {
		activeFileTabId?: string | null;
		activeBrowserTabId?: string | null;
		activeSketchTabId?: string | null;
		activeTerminalTabId?: string | null;
	},
	settings: {
		showFilePreviewsInUnreadFilter: boolean;
		showBrowserTabsInUnreadFilter: boolean;
		showTerminalTabsInUnreadFilter: boolean;
	}
): boolean {
	switch (kind) {
		case 'file':
			return settings.showFilePreviewsInUnreadFilter || tabId === active.activeFileTabId;
		case 'browser':
			return settings.showBrowserTabsInUnreadFilter || tabId === active.activeBrowserTabId;
		case 'sketch':
			return tabId === (active.activeSketchTabId ?? null);
		case 'terminal':
			return settings.showTerminalTabsInUnreadFilter || tabId === active.activeTerminalTabId;
	}
}

/**
 * Shared predicate: does this AI tab pass the "unread" filter? An AI tab is kept
 * when it has unread messages, is busy (thinking), is the active tab in AI mode,
 * holds an unsent draft, has pending queued work, is stuck retrying a provider
 * outage, or (when the setting is on) is starred. Centralized so the TabBar display filter, navigation filter, and
 * group-unread rollup can never drift.
 */
export function aiTabPassesUnreadFilter(
	tab: AITab,
	inputMode: 'ai' | 'terminal' | undefined,
	activeTabId: string | null,
	showStarred: boolean,
	queuedTabIds?: ReadonlySet<string>,
	stuckTabIds?: ReadonlySet<string>
): boolean {
	return (
		tab.hasUnread ||
		tab.state === 'busy' ||
		(inputMode === 'ai' && tab.id === activeTabId) ||
		hasDraft(tab) ||
		(showStarred && !!tab.starred) ||
		(queuedTabIds?.has(tab.id) ?? false) ||
		(stuckTabIds?.has(tab.id) ?? false)
	);
}

/**
 * The one state a tab LIST row shows for an AI tab. Running wins over unread
 * (the reply is still arriving, the same rule the tab strip follows), and unread
 * wins over active, so a tab the user marked unread shows it even while open.
 */
export function aiTabRowStatus(
	tab: Pick<AITab, 'state' | 'hasUnread'>,
	isActive: boolean
): 'busy' | 'unread' | 'active' | null {
	if (tab.state === 'busy') return 'busy';
	if (tab.hasUnread) return 'unread';
	return isActive ? 'active' : null;
}

/**
 * True when any AI tab tiled into `group` passes the unread filter. Walks the
 * group's layout leaves and applies {@link aiTabPassesUnreadFilter} to each AI
 * member (non-AI panes have no unread state and never keep the group visible). Used
 * to decide whether the group chip survives the unread filter - the chip inherits
 * the unread state of the members it collapsed.
 */
export function groupHasUnreadTabs(session: Session, group: TabGroup): boolean {
	const settings = useSettingsStore.getState();
	const showStarred = settings.showStarredInUnreadFilter;
	const inputMode = session.inputMode ?? 'ai';
	const activeTabId = session.activeTabId ?? null;
	const queuedTabIds = computeQueuedTabIds(session.executionQueue);
	const stuckTabIds = getStuckTabIds(session.id);
	for (const ref of collectGroupLeafRefs(group)) {
		if (ref.type !== 'ai') continue;
		const tab = session.aiTabs.find((t) => t.id === ref.id);
		if (
			tab &&
			aiTabPassesUnreadFilter(tab, inputMode, activeTabId, showStarred, queuedTabIds, stuckTabIds)
		)
			return true;
	}
	return false;
}

/**
 * Build the set of group ids that survive the unread filter (any member is unread).
 * Precomputed once per render where the full session is in scope, then handed to the
 * TabBar so its display filter can gate group chips without re-walking every layout.
 */
export function computeUnreadGroupIds(session: Session): Set<string> {
	const ids = new Set<string>();
	for (const group of session.tabGroups ?? []) {
		if (groupHasUnreadTabs(session, group)) ids.add(group.id);
	}
	return ids;
}

/** Collect a group's layout leaf refs (local walk; avoids a panelLayout import cycle). */
function collectGroupLeafRefs(group: TabGroup): UnifiedTabRef[] {
	const out: UnifiedTabRef[] = [];
	const walk = (node: PanelLayoutNode): void => {
		if (node.kind === 'leaf') {
			out.push(node.tab);
			return;
		}
		node.children.forEach(walk);
	};
	walk(group.layout);
	return out;
}

/**
 * Get the list of navigable tabs based on filter settings.
 * When showUnreadOnly is true, only returns unread tabs and tabs with unsent drafts/staged images.
 * When false (default), returns all tabs.
 *
 * This helper consolidates the tab filtering logic used by navigation functions.
 *
 * @param session - The Maestro session containing tabs
 * @param showUnreadOnly - If true, filter to only unread tabs and tabs with drafts
 * @returns Array of navigable AITabs (may be empty if session has no tabs or filter excludes all)
 *
 * @example
 * // Get all tabs
 * const tabs = getNavigableTabs(session);
 *
 * @example
 * // Get only unread tabs and tabs with draft content
 * const unreadTabs = getNavigableTabs(session, true);
 */
export function getNavigableTabs(session: Session, showUnreadOnly = false): AITab[] {
	if (!session || !session.aiTabs || session.aiTabs.length === 0) {
		return [];
	}

	// Hidden tabs aren't in the strip, so no shortcut may land on one. The common
	// case is no hidden tabs at all: keep returning `session.aiTabs` by reference
	// then, since callers memoize on its identity.
	const visible = visibleAiTabs(session.aiTabs);

	if (showUnreadOnly) {
		const showStarred = useSettingsStore.getState().showStarredInUnreadFilter;
		const queuedTabIds = computeQueuedTabIds(session.executionQueue);
		const stuckTabIds = getStuckTabIds(session.id);
		// No active tab passed: this list is where to go NEXT, so being active is
		// not a reason to be in it.
		return visible.filter((tab) =>
			aiTabPassesUnreadFilter(tab, undefined, null, showStarred, queuedTabIds, stuckTabIds)
		);
	}

	return visible;
}

/**
 * Get the currently active AI tab for a session.
 * Returns the tab matching activeTabId, or the first tab if not found.
 * Returns undefined if the session has no tabs.
 *
 * @param session - The Maestro session
 * @returns The active AITab or undefined if no tabs exist
 */
export function getActiveTab(session: Pick<Session, 'aiTabs' | 'activeTabId'>): AITab | undefined {
	if (!session || !session.aiTabs || session.aiTabs.length === 0) {
		return undefined;
	}

	const activeTab = session.aiTabs.find((tab) => tab.id === session.activeTabId);
	if (activeTab) return activeTab;

	// Fallback when activeTabId doesn't match any tab (tab deletion, data
	// corruption, or a deliberately blank id). Prefer a tab the strip draws a chip
	// for: falling onto a hidden consult tab paints a conversation the user never
	// opened, with nothing in the strip to click back from. Only when every tab is
	// hidden does the first one still win, so callers keep getting a tab at all.
	return session.aiTabs.find((tab) => !isAiTabHidden(tab)) ?? session.aiTabs[0];
}

/**
 * The tab the single-view panel is currently rendering (ignores any active
 * group). Mirrors the main-panel routing: a terminal wins by inputMode, while
 * file, browser and sketch tabs keep `inputMode: 'ai'` but outrank the AI tab in
 * render precedence, so
 * this order mirrors what the panel actually paints. Null when nothing is
 * showing (an agent with no tabs).
 */
export function resolveSingleViewTabRef(session: Session): UnifiedTabRef | null {
	if (session.inputMode === 'terminal' && session.activeTerminalTabId) {
		return { type: 'terminal', id: session.activeTerminalTabId };
	}
	if (session.activeFileTabId) return { type: 'file', id: session.activeFileTabId };
	if (session.activeBrowserTabId) return { type: 'browser', id: session.activeBrowserTabId };
	if (session.activeSketchTabId) return { type: 'sketch', id: session.activeSketchTabId };
	const aiTab = getActiveTab(session);
	return aiTab ? { type: 'ai', id: aiTab.id } : null;
}

/** Whether `ref` is the standalone tab on screen. False while a tiled group has the panel. */
function isTabInFront(session: Session, ref: UnifiedTabRef): boolean {
	if (session.tabGroups?.some((group) => group.id === session.activeGroupId)) return false;
	const front = resolveSingleViewTabRef(session);
	return front?.type === ref.type && front.id === ref.id;
}

/**
 * Focus patch for the tabs `previous` had selected that are gone from `next`,
 * whoever closed them. Null when every selected tab is still open.
 */
function closedSelectionFocusPatch(previous: Session, next: Session): Partial<Session> | null {
	const unreadFilterActive = resolveUnreadFilterState();
	const isActiveAi = (tab: AITab) => tab.id === previous.activeTabId;
	const aiPatch =
		previous.aiTabs.some(isActiveAi) && !next.aiTabs.some(isActiveAi)
			? closedAiTabFocusPatch(previous, next, previous.activeTabId, unreadFilterActive)
			: null;

	const front = resolveSingleViewTabRef(previous);
	const frontClosed =
		front !== null &&
		front.type !== 'ai' &&
		front.type !== 'group' &&
		isTabInFront(previous, front) &&
		!next[NON_AI_TAB_FIELDS[front.type].tabs]?.some((tab) => tab.id === front.id);
	const frontPatch = frontClosed
		? closedTabFocusPatch(previous, next, front, unreadFilterActive)
		: null;

	return aiPatch || frontPatch ? { ...aiPatch, ...frontPatch } : null;
}

/**
 * Keep this client's selection valid after replacing or merging its tab
 * inventory. A selection whose tab is gone is dropped, in the precedence the
 * `*FocusFields` helpers write (terminal, file, browser, sketch, AI). When that leaves
 * nothing in front and there is no visible AI tab to fall back to, it lands on
 * a tab that is still there, as closing a tab does.
 *
 * Pass `previous`, this client's session before the change, whenever there is
 * one. If the tab in front, of any kind, is the one that went away, focus then
 * moves to its left neighbor, exactly as a close made here does. Without it the
 * closed tab's position is unknown and the first visible AI tab wins.
 */
export function getValidTabSelection(session: Session, previous?: Session) {
	const neighborPatch = previous ? closedSelectionFocusPatch(previous, session) : null;
	if (neighborPatch) session = { ...session, ...neighborPatch };

	const terminalMode = session.inputMode === 'terminal';
	let activeFileTabId =
		!terminalMode && session.filePreviewTabs?.some((tab) => tab.id === session.activeFileTabId)
			? session.activeFileTabId
			: null;
	let activeBrowserTabId =
		!terminalMode &&
		!activeFileTabId &&
		session.browserTabs?.some((tab) => tab.id === session.activeBrowserTabId)
			? session.activeBrowserTabId
			: null;
	// A sketch tab renders in AI mode below file and browser, and only while its
	// tab still exists.
	const activeSketchTabId =
		!terminalMode &&
		!activeFileTabId &&
		!activeBrowserTabId &&
		session.sketchTabs?.some((tab) => tab.id === session.activeSketchTabId)
			? (session.activeSketchTabId ?? null)
			: null;
	let activeTerminalTabId = session.terminalTabs?.some(
		(tab) => tab.id === session.activeTerminalTabId
	)
		? session.activeTerminalTabId
		: null;
	let inputMode = terminalMode && !activeTerminalTabId ? ('ai' as const) : session.inputMode;

	const aiTab = getActiveTab(session);
	const nothingInFront =
		inputMode !== 'terminal' &&
		!activeFileTabId &&
		!activeBrowserTabId &&
		!activeSketchTabId &&
		(!aiTab || isAiTabHidden(aiTab));
	if (nothingInFront) {
		if (session.filePreviewTabs?.[0]) {
			activeFileTabId = session.filePreviewTabs[0].id;
		} else if (session.browserTabs?.[0]) {
			activeBrowserTabId = session.browserTabs[0].id;
		} else if (session.terminalTabs?.[0]) {
			activeTerminalTabId = session.terminalTabs[0].id;
			inputMode = 'terminal';
		}
	}

	return {
		activeTabId: aiTab?.id ?? '',
		activeFileTabId,
		activeBrowserTabId,
		// Only written when the session tracks one, so a session from before Sketch
		// Book keeps its shape.
		...(session.activeSketchTabId !== undefined ? { activeSketchTabId } : {}),
		activeTerminalTabId,
		inputMode,
		// Set only when the neighbor is a tiled group, which then takes the panel.
		...(neighborPatch?.activeGroupId ? { activeGroupId: neighborPatch.activeGroupId } : {}),
	};
}

/**
 * Where a dequeued execution-queue item should run.
 *
 * - `'aiTab'`  - the tab it was queued against is still open (normal foreground send).
 * - `'orphan'` - the user closed that tab while the message was still queued, so it now
 *   lives in `orphanedThinkingTabs` and the send is fire-and-forget. Busy state and the
 *   user log MUST route there, never onto whatever tab happens to be active.
 * - `'active'` - the item has no resolvable tabId (legacy item, or the tab was
 *   hard-deleted) so we fall back to the active tab.
 */
export interface QueuedItemTarget {
	tabId: string;
	location: 'aiTab' | 'orphan' | 'active';
}

/**
 * Resolve which tab a dequeued {@link QueuedItem} runs on.
 *
 * Every dispatch path (onExit, interrupt, kill, queue recovery, debug release) shares
 * this resolver so a message queued on a since-closed tab can never leak into the
 * foreground conversation. The item carries the tabId it was queued against; we look in
 * `aiTabs` first, then `orphanedThinkingTabs` (closed-but-still-draining tabs), and only
 * fall back to the active tab when the item truly has nowhere else to go.
 *
 * Returns `null` only when the session has no aiTabs at all (caller decides what to do).
 */
export function resolveQueuedItemTarget(
	session: Session,
	item: Pick<QueuedItem, 'tabId'>
): QueuedItemTarget | null {
	if (item.tabId) {
		if (session.aiTabs?.some((tab) => tab.id === item.tabId)) {
			return { tabId: item.tabId, location: 'aiTab' };
		}
		const orphan = session.orphanedThinkingTabs?.find((tab) => tab.id === item.tabId);
		if (orphan) {
			return { tabId: orphan.id, location: 'orphan' };
		}
	}
	const active = getActiveTab(session);
	return active ? { tabId: active.id, location: 'active' } : null;
}

/**
 * True while hosting is off and a legacy lifted agent waits to come home. Its
 * local queue holds: a turn spawned here would resume the provider session the host owns. The
 * come-home job (`src/main/federation/come-home.ts`) clears the pointer, and the queue drains then.
 * With hosting on, nothing is held: sends go to the host (`hostedTargetOf()`) as before. Same
 * reading of the setting as `hostingEnabled()` in `services/hostedTurns.ts` (not imported: that
 * module imports this one). A component passes `hostingOn` from its own subscription to the
 * setting, so a change of it redraws what this decides.
 */
export function isAwaitingComeHome(
	session: Pick<Session, 'liftedTo'>,
	hostingOn: boolean = useSettingsStore.getState().federationHostedAgents === true
): boolean {
	if (hostingOn) return false;
	const pointer = readLiftedTo(session.liftedTo);
	return pointer !== undefined && !pointer.stationRemoteId;
}

/** Hold local queue items until the agent comes home or Federation is available again. */
export function isQueueHeldByHosting(session: Pick<Session, 'liftedTo'>): boolean {
	return (
		useSettingsStore.getState().federationHostedAgents !== true &&
		readLiftedTo(session.liftedTo) !== undefined
	);
}

/**
 * True when the tab a queued item would run on is already mid-turn or hosting holds its queue.
 *
 * The agent process is keyed per tab (`${sessionId}-ai-${tabId}`), so an agent can
 * read idle - or a parallel `-batch-` Auto Run task can exit - while that exact tab
 * is still running its own turn. Dispatching onto it makes main refuse the spawn
 * ("Agent process already running for session ...-ai-<tabId>", MAESTRO-ZS). Every
 * drain path checks this first and leaves the item queued; the busy tab's own exit
 * drains it.
 *
 * A hosted agent's tab is also busy while it holds its line here (`hostedTabHoldsLine()`):
 * a turn on its way to the host, or a consult waiting for its turn to start there. The tab
 * reads the host's state, idle until the host's first frame of that turn, and the next
 * item must not overtake it (U1).
 *
 * A provider migration that holds the tab (`migrationHoldsTab()`) holds it here too, BEFORE the
 * dequeue: once taken, a held item could only be refused, and the drain's look-back runs it
 * when the migration settles.
 */
export function isQueuedItemTargetBusy(
	session: Session,
	item: Pick<QueuedItem, 'tabId' | 'turnSettings'>
): boolean {
	if (isQueueHeldByHosting(session)) return true;
	const target = resolveQueuedItemTarget(session, item);
	if (!target) return false;
	if (hostedTabHoldsLine(session.id, target.tabId)) return true;
	const tab =
		session.aiTabs?.find((candidate) => candidate.id === target.tabId) ??
		session.orphanedThinkingTabs?.find((candidate) => candidate.id === target.tabId);
	if (tab?.state === 'busy') return true;
	return migrationHoldsTab(
		session,
		target.tabId,
		item.turnSettings?.provider ?? (tab ? resolveTabProvider(tab, session) : undefined)
	);
}

/**
 * Mark a tab as running a dequeued queue item: set it busy/thinking and, for message
 * items, append the user-visible log entry. Shared by every dispatch path so the
 * busy-state + log construction stays identical (and lands on the resolved target tab,
 * which may be an orphan - see {@link resolveQueuedItemTarget}).
 *
 * `session` is required because a dequeued turn is a SEND: it codifies the same
 * provider/model/effort stamp the direct composer path freezes, so the transcript
 * can attribute the response to the configuration it ran under. Without it, every
 * message typed while the agent was busy (the common case on a multi-tab agent,
 * where session-level busy sends the message to the queue) answered with no model
 * or effort pills at all.
 *
 * The model and effort come from the item's OWN capture (`turnSettings`, frozen
 * when the user queued it), not from the live tab/agent values - a queue drains
 * long after the user moved on to another model, and the pills must name the
 * configuration the turn actually spawns with. `codifyQueuedTurnSettings` falls
 * back to the live values only for items queued before this was captured.
 */
export function markTabRunningQueuedItem(tab: AITab, item: QueuedItem, session: Session): AITab {
	const next = markTabRunningTurn(tab, item, session);
	if (item.type === 'message' && (item.text || item.images?.length)) {
		// The id a Federation client named for it (`TurnInput.entryId`), read as a headless host
		// reads it: a resend of a message this tab already holds is that entry, written once.
		const entryId = turnEntryIdFor(tab, item.entryId, item.text ?? '', item.images);
		if (entryId && tab.logs.some((entry) => entry.id === entryId)) return next;
		const logEntry: LogEntry = {
			id: entryId ?? generateId(),
			timestamp: next.thinkingStartTime ?? Date.now(),
			source: 'user',
			text: item.text ?? '',
			images: item.images,
			...sentFromFields(item.originHost),
			// Stamped so a dispatch that throws before spawning can take this card
			// back out again - the prompt never reached a model, and leaving the
			// card behind makes the re-dispatch look like the user sent it twice.
			queuedItemId: item.id,
			...(item.typed && { typed: item.typed }),
			...(item.forceParallel && { forceParallel: true }),
			...(item.autoDrive && { autoDrive: true }),
			...(item.readOnlyMode && { readOnly: true }),
			...(item.turnSaveToHistory !== undefined && { saveToHistory: item.turnSaveToHistory }),
		};
		// The bubble drawn for it while it was kept for a host (`QueuedItem.keptEntryId`), still here
		// after a Move Back: the message runs here now, and that bubble becomes its entry, drawn once.
		const keptAt = item.keptEntryId
			? tab.logs.findIndex((entry) => entry.id === item.keptEntryId && entry.keptForHost)
			: -1;
		if (keptAt !== -1) {
			const logs = [...tab.logs];
			logs[keptAt] = { ...logEntry, id: tab.logs[keptAt].id };
			next.logs = logs;
			return next;
		}
		next.logs = [...tab.logs, logEntry];
	}
	return next;
}

/**
 * The queue items a busy tab's running work came from, by the `queuedItemId`
 * {@link markTabRunningQueuedItem} stamped on their user entries: the latest user
 * entry that started a turn, and each steer after it that the agent took as input of
 * its own (`steered`, `steerState: 'queued'`). Such a steer waits inside the turn while
 * that turn runs, then runs as the turn's follow-up in the same busy stretch, and the
 * tab records no start between the two, so a Stop in that stretch ends both (Greptile
 * and CodeRabbit on #2162). A steer the turn absorbed is part of it and named by none.
 * Empty for an idle tab and for a turn sent straight from the composer (no id).
 */
export function runningQueuedItemIds(tab: Pick<AITab, 'state' | 'logs'>): string[] {
	if (tab.state !== 'busy') return [];
	const steers: string[] = [];
	for (let index = tab.logs.length - 1; index >= 0; index--) {
		const entry = tab.logs[index];
		if (entry.source !== 'user') continue;
		if (!entry.steered) {
			return entry.queuedItemId ? [entry.queuedItemId, ...steers] : steers;
		}
		if (entry.steerState === 'queued' && entry.queuedItemId) steers.unshift(entry.queuedItemId);
	}
	return steers;
}

/**
 * {@link markTabRunningQueuedItem} for a tab the user closed. The new turn ends the
 * error the tab was left with, and nothing else clears it: the data listener only
 * reaches tabs in `aiTabs`.
 */
export function markOrphanRunningQueuedItem(
	orphans: AITab[],
	tabId: string,
	item: QueuedItem,
	session: Session,
	markRunning: typeof markTabRunningQueuedItem = markTabRunningQueuedItem
): AITab[] {
	return orphans.map((tab) =>
		tab.id === tabId ? { ...markRunning(tab, item, session), agentError: undefined } : tab
	);
}

/**
 * The busy-state half of {@link markTabRunningQueuedItem}, without the user log
 * entry.
 *
 * Split out for the ONE dispatch that must not append a user bubble: replaying a
 * turn the provider already refused (see `retryStore.replayAfterAuth`). That
 * message is in the transcript already - the original send put it there before
 * the turn died - so appending it again would show the user's prompt twice for a
 * single ask.
 *
 * Every dispatch still has to make this transition. A spawn whose tab reads idle
 * is a GHOST TURN: a real process running with no pulsing dot, no Thinking pill,
 * and no elapsed timer. The user sees a resumed agent doing nothing, sends
 * again, and that second message queues behind the invisible turn - which is
 * exactly what the auth-replay path did before this existed. Worse, the
 * busy-state is also what the dispatch guards read (`useQueueProcessing` skips a
 * tab that is `'busy'`, `ProcessManager` KILLS a live process when a second
 * spawn arrives on the same key), so a tab lying about being idle can lose work
 * in flight.
 */
export function markTabRunningTurn(tab: AITab, item: QueuedItem, session: Session): AITab {
	const now = Date.now();
	return {
		...tab,
		state: 'busy',
		thinkingStartTime: now,
		...codifyQueuedTurnSettings(item, tab, session),
	};
}

/**
 * Settle a tab that is no longer doing any work: mark it idle and recompute the
 * agent's own thinking state from whatever is still running.
 *
 * The inverse of {@link markTabRunningQueuedItem}. A tab's pulsing busy dot and
 * its row on the Thinking pill are driven by `tab.state === 'busy'` plus the
 * session's `state`/`busySource`/`thinkingStartTime`, which normally only the
 * process-exit listener clears. Any path that ends a turn WITHOUT a process exit
 * has to settle that state itself, or the tab blinks forever with nothing behind
 * it (see `cancelRetry` - a cancelled auto-retry whose resend never spawned).
 *
 * Keep a closed tab as an idle queue target while it still has queued work.
 * Once its queue is empty, settling the turn retires the orphan, whose messages
 * its closed-tab history entry keeps (`settleClosedTabCopy`).
 */
export function settleTabThinkingState(current: Session, tabId: string): Session {
	const session = settleClosedTabCopy(foldParkedIntoOpenTabs(current), tabId);
	const settle = (tab: AITab): AITab =>
		tab.id === tabId ? { ...tab, state: 'idle', thinkingStartTime: undefined } : tab;
	const aiTabs = session.aiTabs.map(settle);
	const hasQueuedWork = session.executionQueue?.some((item) => item.tabId === tabId);
	const orphans = session.orphanedThinkingTabs
		?.filter((tab) => tab.id !== tabId || hasQueuedWork)
		.map(settle);
	const stillThinking =
		aiTabs.some((tab) => tab.state === 'busy') || !!orphans?.some((tab) => tab.state === 'busy');

	return {
		...session,
		aiTabs,
		orphanedThinkingTabs: orphans?.length ? orphans : undefined,
		// 'error' is the blocking modal's state, not a thinking state - leave it be
		// so settling a tab can't dismiss an error the user still has to act on.
		state: stillThinking || session.state === 'error' ? session.state : 'idle',
		busySource: stillThinking ? session.busySource : undefined,
		thinkingStartTime: stillThinking ? session.thinkingStartTime : undefined,
	};
}

/**
 * The agent's state once something other than an AI turn stops occupying it: a
 * terminal-mode command, or a `maestro-cli` playbook run.
 *
 * Both take over the agent-level `state` while they run, but an AI tab can be
 * mid-turn underneath. Ending them hands the agent back to that turn rather
 * than to idle: going straight to idle (a failed command, `clear`, a playbook
 * finishing) painted a working agent "Ready" and hid its Thinking pill. A tab
 * closed mid-turn counts too, and `error` stays, as in `settleTabThinkingState`.
 * The elapsed timer restarts from the earliest running turn, not from the
 * command that just ended.
 */
export function settleAgentStateFromTabs(session: Session): Session {
	const running = [
		...(session.aiTabs?.filter((tab) => tab.state === 'busy') ?? []),
		...(session.orphanedThinkingTabs?.filter((tab) => tab.state === 'busy') ?? []),
	];
	const stillThinking = running.length > 0;
	const starts = running.flatMap((tab) => tab.thinkingStartTime ?? []);
	return {
		...session,
		state: session.state === 'error' ? 'error' : stillThinking ? 'busy' : 'idle',
		busySource: stillThinking ? 'ai' : undefined,
		thinkingStartTime: !stillThinking
			? undefined
			: starts.length > 0
				? Math.min(...starts)
				: session.thinkingStartTime,
	};
}

/**
 * A tab's own process produced output (text, a thinking chunk, a tool call),
 * which proves its turn is running: mark it busy if this client did not know.
 *
 * Event-driven, so it needs no polling, and it covers every path that starts a
 * turn without telling this client - a web-desktop browser drains its own
 * queue and nothing broadcasts that send to the desktop, whose tab inventory
 * then painted the live turn idle on every other client. It cannot strand a
 * tab: the main process emits a turn's output before its exit, and that exit
 * settles the tab. Returns the session itself when the tab is unknown or
 * already busy, so the common case writes nothing.
 */
export function markTabBusyFromOutput(session: Session, tabId: string): Session {
	const tab = session.aiTabs.find((t) => t.id === tabId);
	if (!tab || tab.state === 'busy') return session;

	const now = Date.now();
	const aiTabs = session.aiTabs.map((t) =>
		t.id === tabId ? { ...t, state: 'busy' as const, thinkingStartTime: now } : t
	);
	// The blocking error state and a running shell command own the agent-level
	// state; the tab still shows what it is doing.
	if (
		session.state === 'error' ||
		(session.state === 'busy' && session.busySource === 'terminal')
	) {
		return { ...session, aiTabs };
	}
	return {
		...session,
		aiTabs,
		state: 'busy',
		busySource: 'ai',
		thinkingStartTime: (session.state === 'busy' && session.thinkingStartTime) || now,
	};
}

/**
 * Bring the agent's AI busy state in line with tab states this client learned
 * from somewhere else: a web-desktop browser applying the desktop's tab
 * inventory. That snapshot carries each tab's state but not the agent's, and
 * the Left Bar dot and the Thinking pill read the agent's, so a phone drew a
 * tab mid-turn under a green "Ready" agent.
 *
 * Leaves alone what the tabs do not decide: the blocking `error` state, a
 * connecting agent, an agent waiting for the user's answer (its tab stays busy
 * while it asks), a running shell command, and a CLI playbook run. Returns
 * the session itself when nothing changes, so a steady snapshot writes nothing.
 */
export function syncAgentStateToTabs(session: Session): Session {
	if (
		session.state === 'error' ||
		session.state === 'connecting' ||
		session.state === 'waiting_input' ||
		session.cliActivity
	) {
		return session;
	}
	if (session.state === 'busy' && session.busySource === 'terminal') return session;

	const busyTabs = [
		...session.aiTabs.filter((tab) => tab.state === 'busy'),
		...(session.orphanedThinkingTabs ?? []).filter((tab) => tab.state === 'busy'),
	];
	if (busyTabs.length > 0) {
		if (session.state === 'busy' && session.busySource === 'ai') return session;
		const starts = busyTabs.map((tab) => tab.thinkingStartTime).filter((t): t is number => !!t);
		return {
			...session,
			state: 'busy',
			busySource: 'ai',
			thinkingStartTime:
				session.thinkingStartTime ?? (starts.length > 0 ? Math.min(...starts) : Date.now()),
		};
	}
	if (session.state !== 'busy') return session;
	return { ...session, state: 'idle', busySource: undefined, thinkingStartTime: undefined };
}

/**
 * Options for creating a new AI tab.
 */
export interface CreateTabOptions {
	origin?: AITab['origin'];
	agentSessionId?: string | null; // Native provider session UUID (null for new tabs)
	/** A native History conversation is pinned to its source provider. */
	sourceProvider?: ToolType;
	providerSessions?: AITab['providerSessions'];
	logs?: LogEntry[]; // Initial conversation history
	name?: string | null; // User-defined name (null = show UUID octet)
	starred?: boolean; // Whether session is starred
	usageStats?: UsageStats; // Token usage stats
	/** Pins read back with the conversation (see `AITab.pinnedMessages`). */
	pinnedMessages?: MessagePin[];
	saveToHistory?: boolean; // Whether to save synopsis to history after completions
	showThinking?: ThinkingMode; // Thinking display mode: 'off' | 'on' (temporary) | 'sticky' (persistent)
	/** When false, append the tab without making it active (background create).
	 *  The current active tab/file/browser/terminal/group and inputMode are all
	 *  preserved so the user's visible view never changes. Default true. */
	activate?: boolean;
	/** Create the tab with no chip in the strip (see `AITab.hidden`). A hidden
	 *  tab is never activated: focusing a tab the strip does not draw strands the
	 *  user on it, so this overrides `activate`. Default false. */
	hidden?: boolean;
	/** With `hidden`: the tab's turns end without a completion toast (see
	 *  `AITab.quietCompletion`). Ignored on a visible tab. Default false. */
	quietCompletion?: boolean;
	/** Adopt an id minted elsewhere instead of generating one. Callers are
	 *  the host admission adapter reserving an exact empty tab, and a web-desktop
	 *  client drawing the tab the DESKTOP just created for it
	 *  (see `createNewAITab`): the id has to match, or the inventory broadcast
	 *  that follows adds the same tab a second time under the desktop's id.
	 *  Omit everywhere else - a caller that passes an id it did not receive
	 *  from the owning renderer can collide with a live tab. */
	id?: string;
}

/**
 * Result of creating a new tab - contains both the new tab and updated session.
 */
export interface CreateTabResult {
	tab: AITab; // The newly created tab
	session: Session; // Updated session with the new tab added and set as active
}

/**
 * Create a new AI tab for a session.
 * The new tab is appended to the session's aiTabs array and set as the active tab.
 *
 * @param session - The Maestro session to add the tab to
 * @param options - Optional tab configuration (agentSessionId, logs, name, starred)
 * @returns Object containing the new tab and updated session
 *
 * @example
 * // Create a new empty tab
 * const { tab, session: updatedSession } = createTab(session);
 *
 * @example
 * // Create a tab for an existing Claude session
 * const { tab, session: updatedSession } = createTab(session, {
 *   agentSessionId: 'abc123',
 *   name: 'My Feature',
 *   starred: true,
 *   logs: existingLogs
 * });
 */
export function createTab(
	session: Session,
	options: CreateTabOptions = {}
): CreateTabResult | null {
	if (!session) {
		return null;
	}

	const {
		origin,
		agentSessionId = null,
		logs = newEmptyTranscript<LogEntry>(),
		name = null,
		starred = false,
		usageStats,
		pinnedMessages,
		// The one default for a new tab, shared with a hosted agent's new tab (`openHostedTab()`).
		saveToHistory = DEFAULT_TAB_DEFAULTS.saveToHistory,
		showThinking = DEFAULT_TAB_DEFAULTS.showThinking,
		activate: activateOption = true,
		hidden = false,
		quietCompletion = false,
		id,
	} = options;
	const activate = activateOption && !hidden;

	// Create the new tab with default values
	const provider = options.sourceProvider ?? session.toolType;
	const parked = { ...options.providerSessions };
	const sourceSlot = parked[provider];
	delete parked[provider];
	const newTab: AITab = {
		id: id ?? generateId(),
		...(origin ? { origin } : {}),
		agentSessionId,
		name,
		starred,
		logs,
		inputValue: '',
		stagedImages: [],
		usageStats,
		createdAt: Date.now(),
		state: 'idle',
		saveToHistory,
		showThinking,
		...(hidden ? { hidden: true } : {}),
		...(options.sourceProvider && { tabProvider: options.sourceProvider }),
		...(options.providerSessions && {
			providerSessions: parked,
			customModel: sourceSlot?.customModel,
			customEffort: sourceSlot?.customEffort,
			runOn: sourceSlot?.runOn,
			usageStats: usageStats ?? sourceSlot?.usageStats,
		}),
		...(hidden && quietCompletion ? { quietCompletion: true } : {}),
		...(pinnedMessages && pinnedMessages.length > 0 ? { pinnedMessages } : {}),
	};

	// Update the session with the new tab added. When `activate` is true (the
	// default) the new tab becomes the visible one via aiTabFocusFields, which
	// also clears the file/browser/terminal selections - each of those outranks
	// the AI tab in the render precedence, so leaving one set would keep the old
	// view on screen and the new tab would appear to do nothing.
	//
	// When `activate` is false this is a BACKGROUND create: every active-* id and
	// inputMode is left exactly as it was, so the tab lands in the tab bar the
	// way a browser opens a background tab and the human's view does not move.
	//
	// Either way the tab is inserted into unifiedTabOrder directly to the right
	// of the currently active tab, so "new tab" stays positional.
	const newTabRef = { type: 'ai' as const, id: newTab.id };
	const updatedSession: Session = {
		...session,
		aiTabs: [...(session.aiTabs || []), newTab],
		...(activate ? aiTabFocusFields(newTab.id) : {}),
		unifiedTabOrder: insertAfterActiveInUnifiedTabOrder(session, newTabRef),
	};

	return {
		tab: newTab,
		session: updatedSession,
	};
}

/**
 * Whether the tab strip is currently narrowed to unread tabs.
 *
 * Resolved from the UI store rather than threaded through every caller: the
 * `showUnreadOnly` argument was silently `false` at five of the six close
 * sites, so closing a tab under the filter picked a neighbor the user could not
 * see. Callers may still pass an explicit value (tests, or a surface that owns
 * its own filter state) and it wins.
 */
function resolveUnreadFilterState(explicit?: boolean): boolean {
	return explicit ?? useUIStore.getState().showUnreadOnly;
}

/** Where each non-AI tab kind keeps its tabs and its selection on a session. */
const NON_AI_TAB_FIELDS = {
	file: { tabs: 'filePreviewTabs', active: 'activeFileTabId' },
	browser: { tabs: 'browserTabs', active: 'activeBrowserTabId' },
	sketch: { tabs: 'sketchTabs', active: 'activeSketchTabId' },
	terminal: { tabs: 'terminalTabs', active: 'activeTerminalTabId' },
} as const;

type NonAiTabKind = keyof typeof NON_AI_TAB_FIELDS;

/** The nearest ref left of `closed` in `order` that `survives`, else the nearest right of it. */
function nearestSurvivingRef(
	order: UnifiedTabRef[],
	closed: UnifiedTabRef,
	survives: (ref: UnifiedTabRef) => boolean
): UnifiedTabRef | undefined {
	const closedIndex = order.findIndex((ref) => ref.type === closed.type && ref.id === closed.id);
	if (closedIndex === -1) return undefined;
	return (
		order.slice(0, closedIndex).filter(survives).pop() ??
		order.slice(closedIndex + 1).find(survives)
	);
}

/**
 * Focus patch for closing the tab (or tiled group) in front: the nearest
 * surviving tab to its left, else, when it led the strip, the nearest to its right.
 *
 * THE neighbor rule. Every close goes through it, whatever the tab's kind and
 * whoever closed it: a click or shortcut here, `maestro-cli`, or another client
 * (every AI tab close on Web-Desktop, which the desktop performs).
 *
 * Neighbors are read from `previous`, where the closed tab still holds its slot,
 * and must still exist in `next`. The order is the one the strip draws: under the
 * unread filter the filtered list is tried first, so a close never lands on a tab
 * the user cannot see, and hidden consult tabs are never candidates.
 *
 * Returns null when the closed tab has no slot in the strip (a pane of a tiled
 * group) or no neighbor survives.
 */
export function closedTabFocusPatch(
	previous: Session,
	next: Session,
	closed: UnifiedTabRef,
	unreadFilterActive = resolveUnreadFilterState()
): Partial<Session> | null {
	const openAiIds = new Set(visibleAiTabs(next.aiTabs).map((tab) => tab.id));
	const openKeys = new Set(getRepairedUnifiedTabOrder(next).map((ref) => `${ref.type}:${ref.id}`));
	const survives = (ref: UnifiedTabRef) =>
		ref.type === 'ai' ? openAiIds.has(ref.id) : openKeys.has(`${ref.type}:${ref.id}`);

	const order = getRepairedUnifiedTabOrder(previous);
	const neighbor =
		(unreadFilterActive
			? nearestSurvivingRef(filterUnifiedTabOrderForUnread(previous, order), closed, survives)
			: undefined) ??
		nearestSurvivingRef(getNavigableUnifiedTabOrder(previous, order), closed, survives);
	if (!neighbor) return null;
	if (neighbor.type !== 'group') return focusFieldsForTabRef(neighbor);
	const group = next.tabGroups?.find((g) => g.id === neighbor.id);
	return group ? groupFocusFields(group) : null;
}

/**
 * Focus patch for closing the selected AI tab. In front, it follows
 * {@link closedTabFocusPatch}. Behind a tab of another kind, or in a tiled group,
 * it is only remembered: the view must not move, so only `activeTabId` changes,
 * to the AI tab nearest to it.
 */
function closedAiTabFocusPatch(
	previous: Session,
	next: Session,
	tabId: string,
	unreadFilterActive: boolean
): Partial<Session> | null {
	const closed: UnifiedTabRef = { type: 'ai', id: tabId };
	const frontPatch = isTabInFront(previous, closed)
		? closedTabFocusPatch(previous, next, closed, unreadFilterActive)
		: null;
	if (frontPatch) return frontPatch;

	const openAiIds = new Set(visibleAiTabs(next.aiTabs).map((tab) => tab.id));
	const survives = (ref: UnifiedTabRef) => ref.type === 'ai' && openAiIds.has(ref.id);
	const neighbor =
		nearestSurvivingRef(getRepairedUnifiedTabOrder(previous), closed, survives) ??
		// A pane of a tiled group has no slot of its own in the strip, so use its
		// place among the AI tabs.
		nearestSurvivingRef(
			previous.aiTabs.map((tab) => ({ type: 'ai', id: tab.id })),
			closed,
			survives
		);
	return neighbor ? { activeTabId: neighbor.id } : null;
}

/**
 * Options for closing a tab.
 */
export interface CloseTabOptions {
	/** If true, skip adding to closed tab history (e.g., for wizard tabs) */
	skipHistory?: boolean;
	/**
	 * If true, do not tell main the tab went away. Set by snooze, which reuses
	 * closeTab() to hide a tab that comes back later - cancelling its armed
	 * dispatch callbacks would be wrong.
	 */
	preserveTabScopedWork?: boolean;
}

/**
 * Result of closing a tab - contains the closed tab info and updated session.
 */
export interface CloseTabResult {
	closedTab: ClosedTab; // The closed tab data with original index
	session: Session; // Updated session with tab removed
}

/**
 * Close an AI tab and optionally add it to the closed tab history.
 * The closed tab is stored in closedTabHistory for potential restoration via Cmd+Shift+T,
 * unless skipHistory is true (e.g., for wizard tabs which should not be restorable).
 * If the closed tab was in front, the tab to its left takes over, of any kind (see
 * {@link closedTabFocusPatch}). If it was active behind another tab, the view stays.
 * While the unread filter is on, the replacement is picked from the tabs that filter
 * actually shows, so a close never lands the user on a tab that is hidden from them.
 * Closing the last AI tab creates a fresh replacement only when the agent has no
 * other tabs (terminal/file/browser) left, so an agent can sit at zero AI tabs.
 *
 * @param current - The Maestro session containing the tab
 * @param tabId - The ID of the tab to close
 * @param showUnreadOnly - Override for the unread-filter state; omit to read the UI store
 * @param options - Optional close options (e.g., skipHistory for wizard tabs)
 * @returns Object containing the closed tab info and updated session, or null if tab not found
 *
 * @example
 * const result = closeTab(session, 'tab-123');
 * if (result) {
 *   const { closedTab, session: updatedSession } = result;
 *   logger.info(`Closed tab at index ${closedTab.index}`);
 * }
 *
 * @example
 * // Close wizard tab without adding to history
 * const result = closeTab(session, 'wizard-tab-id', false, { skipHistory: true });
 */
export function closeTab(
	current: Session,
	tabId: string,
	showUnreadOnly?: boolean,
	options: CloseTabOptions = {}
): CloseTabResult | null {
	if (!current || !current.aiTabs || current.aiTabs.length === 0) {
		return null;
	}
	const session = foldParkedIntoOpenTabs(current);

	const unreadFilterActive = resolveUnreadFilterState(showUnreadOnly);

	// Find the tab to close
	const tabIndex = session.aiTabs.findIndex((tab) => tab.id === tabId);
	if (tabIndex === -1) {
		return null;
	}

	const tabToClose = session.aiTabs[tabIndex];

	// Create closed tab entry with original index
	const closedTab: ClosedTab = {
		tab: { ...tabToClose },
		index: tabIndex,
		closedAt: Date.now(),
	};

	// Remove tab from aiTabs
	let updatedTabs = session.aiTabs.filter((tab) => tab.id !== tabId);

	// AI tabs the strip still draws a chip for. A hidden consult tab is a data
	// container with no chip, so it can neither keep the agent company nor be
	// switched to: counting one as a survivor leaves an empty strip with some
	// unrelated conversation rendered under it and no way back.
	const visibleUpdatedTabs = updatedTabs.filter((tab) => !isAiTabHidden(tab));

	// Tabs of other kinds that survive this close. Closing the last AI tab only
	// forces a fresh replacement when the agent would otherwise be left with no
	// tabs at all, so a brand new agent still always has a chat to type into.
	// Once the user has opened terminal/file/browser tabs, the agent is allowed to
	// sit at zero AI tabs instead of keeping a dead one around - the "+" menu is
	// still on screen to open whatever they want next.
	const otherTabCount =
		(session.filePreviewTabs?.length ?? 0) +
		(session.terminalTabs?.length ?? 0) +
		(session.browserTabs?.length ?? 0) +
		(session.sketchTabs?.length ?? 0);

	let newActiveTabId = session.activeTabId;
	// Selection changes when the closed tab was the active AI tab, in front or not.
	let neighborPatch: Partial<Session> | null = null;
	let createdFreshTab = false;
	let freshTabId = '';
	if (visibleUpdatedTabs.length === 0 && otherTabCount === 0) {
		const freshTab = createBlankAiTab();
		// Hidden consult tabs survive alongside the replacement - they are the
		// user's data, and revealing one later is still their call.
		updatedTabs = [...updatedTabs, freshTab];
		freshTabId = freshTab.id;
		newActiveTabId = freshTab.id;
		createdFreshTab = true;
	} else if (session.activeTabId === tabId) {
		neighborPatch = closedAiTabFocusPatch(
			session,
			{ ...session, aiTabs: updatedTabs },
			tabId,
			unreadFilterActive
		);
	}

	// No AI tab the user can see survives, so there is nothing for activeTabId to
	// point at. Covers every path above, including closing a non-active sole AI
	// tab. Hidden consult tabs do not count: leaving the id on one renders that
	// conversation with no chip anywhere in the strip.
	if (visibleUpdatedTabs.length === 0 && !createdFreshTab) {
		newActiveTabId = '';
	}

	// Add to closed tab history unless skipHistory is set (e.g., for wizard tabs)
	// Wizard tabs should not be restorable via Cmd+Shift+T
	const updatedHistory = options.skipHistory
		? session.closedTabHistory || []
		: [closedTab, ...(session.closedTabHistory || [])].slice(0, MAX_CLOSED_TAB_HISTORY);

	// Also remove from unifiedTabOrder to keep AI and file tabs in sync
	const updatedUnifiedTabOrder = (session.unifiedTabOrder || []).filter(
		(ref) => !(ref.type === 'ai' && ref.id === tabId)
	);

	// If we created a fresh tab, add it to unifiedTabOrder at the end
	let finalUnifiedTabOrder = updatedUnifiedTabOrder;
	if (createdFreshTab) {
		const freshTabRef: UnifiedTabRef = { type: 'ai', id: freshTabId };
		finalUnifiedTabOrder = [...updatedUnifiedTabOrder, freshTabRef];
	}

	// With no visible AI tabs left, activeTabId must stop pointing at the tab we
	// just removed. A dangling id makes a later switch back to AI mode render an
	// input area bound to a tab that no longer exists - and with hidden consult
	// tabs in the session it renders one of those instead, chipless. Non-AI
	// fallbacks otherwise keep activeTabId so returning to AI mode lands on the
	// same tab as before.
	const survivingActiveTabId = visibleUpdatedTabs.length === 0 ? '' : session.activeTabId;

	const baseSession: Session = {
		...session,
		aiTabs: updatedTabs,
		activeTabId: neighborPatch ? survivingActiveTabId : newActiveTabId,
		closedTabHistory: updatedHistory,
		unifiedTabOrder: finalUnifiedTabOrder,
	};
	const updatedSession: Session = { ...baseSession, ...neighborPatch };

	// Keep tracking the closed tab in orphanedThinkingTabs when it still has work
	// in flight, so the thinking pill stays visible and the tab survives as a
	// dispatch target until that work finishes. Two cases qualify:
	//   1. It was busy (an agent turn is mid-flight).
	//   2. It has queued items waiting (a message the user already sent that should
	//      still fire in the background - fire-and-forget).
	// The pill picks up BUSY orphans alongside busy aiTabs (see buildThinkingItems
	// in utils/thinkingItems.ts); a case-2 orphan idles until dispatch. The agent
	// exit/error listeners drop the orphan once its process is gone and its queue
	// is drained.
	const closedTabWasBusy = tabToClose.state === 'busy';
	const closedTabHasQueuedItems = (session.executionQueue ?? []).some(
		(item) => item.tabId === tabId
	);
	const shouldOrphanClosedTab = closedTabWasBusy || closedTabHasQueuedItems;
	const anyRemainingTabBusy = updatedTabs.some((tab) => tab.state === 'busy');
	const updatedOrphans: AITab[] | undefined = shouldOrphanClosedTab
		? [...(session.orphanedThinkingTabs ?? []), tabToClose]
		: session.orphanedThinkingTabs;
	const hasOrphans = (updatedOrphans?.length ?? 0) > 0;
	const sessionWithOrphans: Session =
		updatedOrphans === session.orphanedThinkingTabs
			? updatedSession
			: { ...updatedSession, orphanedThinkingTabs: updatedOrphans };
	// Only clear session-level busy state when nothing is thinking anywhere -
	// neither a remaining aiTab nor an orphaned-but-still-running tab.
	const finalSession =
		closedTabWasBusy &&
		!anyRemainingTabBusy &&
		!hasOrphans &&
		sessionWithOrphans.busySource === 'ai'
			? {
					...sessionWithOrphans,
					state: 'idle' as const,
					busySource: undefined,
					thinkingStartTime: undefined,
				}
			: sessionWithOrphans;

	// Tell main the tab is really gone so it can retire tab-scoped promises - today
	// that means cancelling dispatch callbacks armed against it, which would
	// otherwise wake their caller with a bogus `timeout` up to an hour later.
	// Skipped for a snoozed tab (it comes back) and for an orphaned one (its turn
	// is still running and the tab remains a valid dispatch target, so the real
	// exit will fire the callback with a real status).
	if (!options.preserveTabScopedWork && !shouldOrphanClosedTab) {
		window.maestro?.tabs?.notifyAiTabClosed?.(session.id, tabId);
	}

	// Queued items targeting the just-closed tab are intentionally preserved. A
	// message the user already sent fires in the background against the now-orphaned
	// tab (see the orphan-drain path in useAgentExitListener), so closing the tab is
	// fire-and-forget rather than a discard. The tab survives in orphanedThinkingTabs
	// to carry its agent session id for continuity and to be a valid dispatch target.
	return {
		closedTab,
		session: finalSession,
	};
}

/**
 * Result of restoring an orphaned (still-thinking) tab back into aiTabs.
 */
export interface RestoreOrphanedTabResult {
	tab: AITab;
	session: Session;
}

/**
 * Restore a tab from `orphanedThinkingTabs` back to `aiTabs` and make it active.
 * Used when the user clicks the thinking pill's tab link for a tab they closed
 * while its agent was still running - restoring brings it back into the tab bar
 * so streaming output resumes routing to the visible tab. The tab keeps its
 * original ID, so the still-running process re-attaches automatically.
 *
 * Its closed-tab entries go: the tab is open again, and the copy from the close would
 * later reopen as a second tab without the reply.
 */
export function restoreOrphanedTab(
	session: Session,
	tabId: string
): RestoreOrphanedTabResult | null {
	const parked = session.orphanedThinkingTabs?.find((tab) => tab.id === tabId);
	if (!parked) return null;
	const folded = foldParkedIntoOpenTabs(session);
	const open = folded.aiTabs.find((tab) => tab.id === tabId);
	const orphan = open ?? parked;
	const remainingOrphans = (folded.orphanedThinkingTabs ?? []).filter((tab) => tab.id !== tabId);
	return {
		tab: orphan,
		session: {
			...folded,
			aiTabs: open ? folded.aiTabs : [...folded.aiTabs, orphan],
			activeTabId: orphan.id,
			activeFileTabId: null,
			activeBrowserTabId: null,
			activeSketchTabId: null,
			activeTerminalTabId: null,
			inputMode: 'ai',
			unifiedTabOrder: ensureInUnifiedTabOrder(session.unifiedTabOrder || [], 'ai', orphan.id),
			orphanedThinkingTabs: remainingOrphans.length > 0 ? remainingOrphans : undefined,
			closedTabHistory: session.closedTabHistory?.filter((entry) => entry.tab.id !== tabId),
			unifiedClosedTabHistory: session.unifiedClosedTabHistory?.filter(
				(entry) => entry.type !== 'ai' || entry.tab.id !== tabId
			),
		},
	};
}

/**
 * A closed tab brought back under `id`. A turn belongs to its tab's id, so under a
 * new one none can be running: a tab closed mid-turn comes back idle, or it would
 * stay busy for good and refuse every message.
 */
function restoreTabAs(tab: AITab, id: string): AITab {
	return id === tab.id ? tab : { ...tab, id, state: 'idle', thinkingStartTime: undefined };
}

/**
 * The tab a turn writes to: an open one, or one closed mid-turn and still parked in
 * `orphanedThinkingTabs`. Pairs with {@link updateChatTabs}. Should both exist, the busy one is
 * the tab: its turn is what a caller acts on (see {@link foldParkedIntoOpenTabs}).
 */
export function findChatTab(session: Session, tabId: string): AITab | undefined {
	const isTab = (tab: AITab) => tab.id === tabId;
	const open = session.aiTabs.find(isTab);
	if (open?.state === 'busy') return open;
	const parked = session.orphanedThinkingTabs?.find(isTab);
	return parked?.state === 'busy' ? parked : (open ?? parked);
}

/**
 * Apply `update` to the tabs in `tabIds`, open or closed mid-turn. A tab closed mid-turn is parked
 * in `orphanedThinkingTabs` until its turn ends, and whatever the turn writes (text, thinking, tool
 * results) must land there: that is the only copy a reopen can show (see `settleClosedTabCopy`).
 */
export function updateChatTabs(
	session: Session,
	tabIds: { has: (tabId: string) => boolean },
	update: (tab: AITab) => AITab
): Session {
	const apply = (tab: AITab) => (tabIds.has(tab.id) ? update(tab) : tab);
	return {
		...session,
		aiTabs: session.aiTabs.map(apply),
		...(session.orphanedThinkingTabs?.some((tab) => tabIds.has(tab.id)) && {
			orphanedThinkingTabs: session.orphanedThinkingTabs.map(apply),
		}),
	};
}

/**
 * Bring the stored copies of a closed or snoozed tab up to date when its turn ends.
 *
 * A closed-tab history entry, or a snooze, is a copy made as the tab left the strip, so it lacks
 * everything the turn wrote after it, and the conversation id when this is the first turn. The
 * parked tab in `orphanedThinkingTabs` kept receiving the output (see {@link updateChatTabs}), so
 * the copy takes its messages over: the ones it had, local rows the provider never saw (`!` output,
 * system notes) included, plus the reply. Nothing is read back from the provider, so nothing can
 * fail or come twice. Call it BEFORE the parked tab is retired. `endLogs` is the caller's turn-end
 * cleanup, applied to the parked tab as well.
 *
 * Returns the session itself when no parked tab has this id.
 */
export function settleClosedTabCopy(
	session: Session,
	tabId: string,
	endLogs: (tab: AITab) => LogEntry[] = (tab) => tab.logs
): Session {
	const parked = session.orphanedThinkingTabs?.find((tab) => tab.id === tabId);
	if (!parked) return session;
	const logs = endLogs(parked);
	const settle = (tab: AITab): AITab => ({
		...tab,
		logs,
		// The provider can name the conversation after the close.
		agentSessionId: tab.agentSessionId ?? parked.agentSessionId,
		state: 'idle',
		thinkingStartTime: undefined,
	});
	return {
		...session,
		orphanedThinkingTabs: session.orphanedThinkingTabs?.map((tab) =>
			tab.id === tabId ? { ...tab, logs } : tab
		),
		closedTabHistory: session.closedTabHistory?.map((entry) =>
			entry.tab.id === tabId ? { ...entry, tab: settle(entry.tab) } : entry
		),
		unifiedClosedTabHistory: session.unifiedClosedTabHistory?.map((entry) =>
			entry.type === 'ai' && entry.tab.id === tabId ? { ...entry, tab: settle(entry.tab) } : entry
		),
		snoozedTabs: session.snoozedTabs?.map((entry) =>
			mapSnoozedAiTabs(entry, (tab) => (tab.id === tabId ? settle(tab) : tab))
		),
	};
}

/**
 * Result of reopening a closed tab.
 */
export interface ReopenTabResult {
	tab: AITab; // The reopened tab (either restored or existing duplicate)
	session: Session; // Updated session with tab restored/selected
	wasDuplicate: boolean; // True if we switched to an existing tab instead of restoring
}

/**
 * Reopen the most recently closed tab from the closed tab history.
 * Includes duplicate detection: if a tab with the same agentSessionId already exists,
 * switch to that existing tab instead of creating a duplicate.
 *
 * The tab is restored at its original index position if possible, otherwise appended to the end.
 * The reopened tab becomes the active tab.
 *
 * @param session - The Maestro session
 * @returns Object containing the reopened tab and updated session, or null if no closed tabs exist
 *
 * @example
 * const result = reopenClosedTab(session);
 * if (result) {
 *   const { tab, session: updatedSession, wasDuplicate } = result;
 *   if (wasDuplicate) {
 *     logger.info(`Switched to existing tab ${tab.id}`);
 *   } else {
 *     logger.info(`Restored tab ${tab.id} from history`);
 *   }
 * }
 */
export function reopenClosedTab(session: Session): ReopenTabResult | null {
	// Check if there's anything in the history
	if (!session.closedTabHistory || session.closedTabHistory.length === 0) {
		return null;
	}

	// Pop the most recently closed tab from history
	const [closedTabEntry, ...remainingHistory] = session.closedTabHistory;
	const tabToRestore = closedTabEntry.tab;

	// If this closed tab is still tracked as an orphan (i.e., it was busy when
	// closed and its agent is still streaming), pull it back from orphans
	// instead of creating a duplicate tab with a fresh ID. Reusing the original
	// ID lets the still-running process re-attach to the visible tab.
	const matchingOrphan = session.orphanedThinkingTabs?.find(
		(t) =>
			t.id === tabToRestore.id ||
			(!!t.agentSessionId &&
				t.agentSessionId === tabToRestore.agentSessionId &&
				resolveTabProvider(t, session) === resolveTabProvider(tabToRestore, session))
	);
	if (matchingOrphan) {
		const restored = restoreOrphanedTab(session, matchingOrphan.id);
		if (restored) {
			return {
				tab: restored.tab,
				session: { ...restored.session, closedTabHistory: remainingHistory },
				wasDuplicate: false,
			};
		}
	}

	// Check for duplicate: does a tab with the same agentSessionId already exist?
	// Note: null agentSessionId (new/empty tabs) are never considered duplicates
	if (tabToRestore.agentSessionId) {
		const existingTab = session.aiTabs.find(
			(tab) =>
				tab.agentSessionId === tabToRestore.agentSessionId &&
				resolveTabProvider(tab, session) === resolveTabProvider(tabToRestore, session)
		);

		if (existingTab) {
			// Duplicate found - switch to existing tab instead of restoring
			// Still remove from history since user "used" their undo
			return {
				tab: existingTab,
				session: {
					...session,
					activeTabId: existingTab.id,
					closedTabHistory: remainingHistory,
					unifiedTabOrder: ensureInUnifiedTabOrder(
						session.unifiedTabOrder || [],
						'ai',
						existingTab.id
					),
				},
				wasDuplicate: true,
			};
		}
	}

	// No duplicate - restore the tab
	// Generate a new ID to avoid any ID conflicts
	const restoredTab = restoreTabAs(tabToRestore, generateId());

	// Insert at original index if possible, otherwise append
	const insertIndex = Math.min(closedTabEntry.index, session.aiTabs.length);
	const updatedTabs = [
		...session.aiTabs.slice(0, insertIndex),
		restoredTab,
		...session.aiTabs.slice(insertIndex),
	];

	return {
		tab: restoredTab,
		session: {
			...session,
			aiTabs: updatedTabs,
			activeTabId: restoredTab.id,
			closedTabHistory: remainingHistory,
			unifiedTabOrder: ensureInUnifiedTabOrder(session.unifiedTabOrder || [], 'ai', restoredTab.id),
		},
		wasDuplicate: false,
	};
}

/**
 * Result of closing a file tab - contains the closed tab entry and updated session.
 */
export interface CloseFileTabResult {
	closedTabEntry: ClosedTabEntry; // The closed tab data with unified index
	session: Session; // Updated session with tab removed
}

/**
 * Close a file preview tab and add it to the unified closed tab history.
 * When the closed tab was active, selects the next tab in unifiedTabOrder.
 * Closing the agent's last visible tab lands on a fresh AI chat
 * (see ensureAgentHasVisibleTab).
 *
 * @param session - The Maestro session containing the file tab
 * @param tabId - The ID of the file tab to close
 * @returns Object containing the closed tab entry and updated session, or null if tab not found
 *
 * @example
 * const result = closeFileTab(session, 'file-tab-123');
 * if (result) {
 *   const { closedTabEntry, session: updatedSession } = result;
 *   logger.info(`Closed file tab at unified index ${closedTabEntry.unifiedIndex}`);
 * }
 */
function closeUnifiedNonAiTab(
	session: Session,
	tabId: string,
	kind: NonAiTabKind
): CloseFileTabResult | null {
	const fields = NON_AI_TAB_FIELDS[kind];
	const tabs: readonly { id: string }[] = session?.[fields.tabs] ?? [];
	const tabToClose = tabs.find((tab) => tab.id === tabId);
	if (!tabToClose) return null;

	const closed: UnifiedTabRef = { type: kind, id: tabId };
	const repairedOrder = getRepairedUnifiedTabOrder(session);
	const isClosed = (ref: UnifiedTabRef) => ref.type === kind && ref.id === tabId;
	const unifiedIndex = repairedOrder.findIndex(isClosed);
	// `kind` names the list `tabToClose` came from, so the pair is a valid entry.
	const closedTabEntry = {
		type: kind,
		tab: { ...tabToClose },
		unifiedIndex: unifiedIndex !== -1 ? unifiedIndex : repairedOrder.length,
		closedAt: Date.now(),
	} as ClosedTabEntry;

	const remainingTabs = tabs.filter((tab) => tab.id !== tabId);
	const next: Session = {
		...session,
		[fields.tabs]: remainingTabs,
		unifiedTabOrder: repairedOrder.filter((ref) => !isClosed(ref)),
		unifiedClosedTabHistory: [closedTabEntry, ...(session.unifiedClosedTabHistory || [])].slice(
			0,
			MAX_CLOSED_TAB_HISTORY
		),
	};

	let focusPatch: Partial<Session> = {};
	if (session[fields.active] === tabId) {
		focusPatch = closedTabFocusPatch(session, next, closed) ?? {
			activeFileTabId: null,
			activeBrowserTabId: null,
			activeSketchTabId: null,
			activeTerminalTabId: null,
			inputMode: 'ai',
		};
	} else if (kind === 'terminal' && remainingTabs.length === 0) {
		// Terminal mode with no terminal left would render nothing.
		focusPatch = { activeTerminalTabId: null, inputMode: 'ai' };
	}

	return {
		closedTabEntry,
		session: ensureAgentHasVisibleTab({ ...next, ...focusPatch }),
	};
}

export function closeFileTab(session: Session, tabId: string): CloseFileTabResult | null {
	return closeUnifiedNonAiTab(session, tabId, 'file');
}

export interface CloseBrowserTabResult {
	closedTabEntry: ClosedTabEntry;
	session: Session;
}

export function closeBrowserTab(session: Session, tabId: string): CloseBrowserTabResult | null {
	return closeUnifiedNonAiTab(session, tabId, 'browser');
}

export interface CloseSketchTabResult {
	closedTabEntry: ClosedTabEntry;
	session: Session;
}

/**
 * Close a Sketch Book tab. Only the tab goes: the sketch file and the live
 * `SketchSession` (room socket, bot) stay, so Cmd+Shift+T or reopening the
 * sketch brings the same drawing back.
 */
export function closeSketchTab(session: Session, tabId: string): CloseSketchTabResult | null {
	return closeUnifiedNonAiTab(session, tabId, 'sketch');
}

/**
 * Close a terminal tab. The caller kills its PTY.
 *
 * @returns New session with the tab removed, or the same session if it has no such tab
 */
export function closeTerminalTab(session: Session, tabId: string): Session {
	return closeUnifiedNonAiTab(session, tabId, 'terminal')?.session ?? session;
}

/**
 * Drop every trace of a DELETED sketch from an agent: each tab pointing at it
 * closes the way a click closes it, and no closed-tab entry is left behind
 * for Cmd+Shift+T to reopen onto a record that is gone. Returns the session
 * unchanged when nothing points at the sketch.
 */
export function forgetSketchInSession(session: Session, sketchId: string): Session {
	const pointsAt = (tab: { sketchId: string }) => tab.sketchId === sketchId;
	let next = session;
	for (const tab of session.sketchTabs ?? []) {
		if (pointsAt(tab)) next = closeSketchTab(next, tab.id)?.session ?? next;
	}
	const history = next.unifiedClosedTabHistory ?? [];
	const keptHistory = history.filter((entry) => entry.type !== 'sketch' || !pointsAt(entry.tab));
	if (keptHistory.length !== history.length) {
		next = { ...next, unifiedClosedTabHistory: keptHistory };
	}
	return next;
}

/**
 * Add an AI tab to the unified closed tab history.
 * This should be called when closing an AI tab to enable Cmd+Shift+T for all tab types.
 * Note: This only adds to the unified history - the existing closeTab function already
 * handles the legacy closedTabHistory for backwards compatibility.
 *
 * @param session - The Maestro session
 * @param aiTab - The AI tab being closed
 * @param unifiedIndex - The tab's position in unifiedTabOrder
 * @returns Updated session with the tab added to unified history
 */
export function addAiTabToUnifiedHistory(
	session: Session,
	aiTab: AITab,
	unifiedIndex: number
): Session {
	const closedTabEntry: ClosedTabEntry = {
		type: 'ai',
		tab: { ...aiTab },
		unifiedIndex,
		closedAt: Date.now(),
	};

	const updatedUnifiedHistory = [closedTabEntry, ...(session.unifiedClosedTabHistory || [])].slice(
		0,
		MAX_CLOSED_TAB_HISTORY
	);

	return {
		...session,
		unifiedClosedTabHistory: updatedUnifiedHistory,
	};
}

/**
 * Result of reopening a tab from unified closed tab history.
 */
export interface ReopenUnifiedClosedTabResult {
	tabType: 'ai' | 'file' | 'browser' | 'sketch' | 'terminal'; // Type of tab that was reopened
	tabId: string; // ID of the restored or existing tab
	session: Session; // Updated session with tab restored/selected
	wasDuplicate: boolean; // True if we switched to an existing tab instead of restoring
}

/**
 * `tab` placed at `unifiedIndex` of the strip (a closed tab's old slot), and among the AI tabs
 * after as many AI tabs as come before that slot. A tab of the same id already in the session is
 * moved there, not doubled, so a hosted reopen whose host update landed first (and appended it)
 * still returns to its slot. The index is clamped to the strip.
 */
export function insertAiTabAtUnifiedIndex(
	session: Pick<Session, 'aiTabs' | 'unifiedTabOrder'>,
	tab: AITab,
	unifiedIndex: number
): Pick<Session, 'aiTabs' | 'unifiedTabOrder'> {
	const order = (session.unifiedTabOrder ?? []).filter(
		(ref) => !(ref.type === 'ai' && ref.id === tab.id)
	);
	const aiTabs = session.aiTabs.filter((candidate) => candidate.id !== tab.id);
	const targetUnifiedIndex = Math.max(0, Math.min(unifiedIndex, order.length));
	// Count how many AI tabs come before this position
	let aiTabsBeforeIndex = 0;
	for (let i = 0; i < targetUnifiedIndex; i++) {
		if (order[i].type === 'ai') aiTabsBeforeIndex++;
	}
	const insertIndex = Math.min(aiTabsBeforeIndex, aiTabs.length);
	return {
		aiTabs: [...aiTabs.slice(0, insertIndex), tab, ...aiTabs.slice(insertIndex)],
		unifiedTabOrder: [
			...order.slice(0, targetUnifiedIndex),
			{ type: 'ai', id: tab.id },
			...order.slice(targetUnifiedIndex),
		],
	};
}

/**
 * Restore a closed AI tab into a session, handling orphan re-attach and
 * duplicate detection. Does NOT mutate either closed-tab history list - the
 * caller is responsible for popping/removing the entry it pulled this tab from
 * and patching the appropriate history field on the returned session. This is
 * the shared core behind both `reopenUnifiedClosedTab` (most-recent) and
 * `reopenClosedAiTabById` (targeted, e.g. clicking a notification toast whose
 * tab was since closed).
 *
 * @param session - The Maestro session
 * @param tabToRestore - The closed AI tab to restore
 * @param unifiedIndex - Original position in the unified tab order
 */
function restoreClosedAiTab(
	session: Session,
	tabToRestore: AITab,
	unifiedIndex: number,
	restoredTabId?: string
): ReopenUnifiedClosedTabResult {
	const ownershipMatches = (tab: AITab) =>
		(tab.nativeSessionBinding === undefined && tabToRestore.nativeSessionBinding === undefined) ||
		matchesNativeSessionBinding(tab.nativeSessionBinding, tabToRestore.nativeSessionBinding);
	// If this closed tab is still tracked as an orphan, restore the orphan
	// (preserving its original ID so the still-running agent re-attaches)
	// instead of creating a duplicate tab with a fresh ID.
	const matchingOrphan = session.orphanedThinkingTabs?.find(
		(t) =>
			(!restoredTabId || t.id === restoredTabId) &&
			ownershipMatches(t) &&
			(t.id === tabToRestore.id ||
				(!!t.agentSessionId &&
					t.agentSessionId === tabToRestore.agentSessionId &&
					resolveTabProvider(t, session) === resolveTabProvider(tabToRestore, session)))
	);
	if (matchingOrphan) {
		const restored = restoreOrphanedTab(session, matchingOrphan.id);
		if (restored) {
			return {
				tabType: 'ai',
				tabId: restored.tab.id,
				session: restored.session,
				wasDuplicate: false,
			};
		}
	}

	// A native ID may be shared by conversations from different accounts, hosts or providers.
	if (restoredTabId || tabToRestore.agentSessionId) {
		const existingTab = session.aiTabs.find((tab) =>
			restoredTabId
				? tab.id === restoredTabId
				: tab.agentSessionId === tabToRestore.agentSessionId &&
					resolveTabProvider(tab, session) === resolveTabProvider(tabToRestore, session) &&
					ownershipMatches(tab)
		);

		if (existingTab) {
			// Duplicate found - switch to existing tab instead of restoring
			return {
				tabType: 'ai',
				tabId: existingTab.id,
				session: {
					...session,
					activeTabId: existingTab.id,
					activeFileTabId: null,
					unifiedTabOrder: ensureInUnifiedTabOrder(session.unifiedTabOrder, 'ai', existingTab.id),
				},
				wasDuplicate: true,
			};
		}
	}

	// No duplicate - restore the tab
	const restoredTab = restoreTabAs(tabToRestore, restoredTabId ?? generateId());

	const placed = insertAiTabAtUnifiedIndex(session, restoredTab, unifiedIndex);

	return {
		tabType: 'ai',
		tabId: restoredTab.id,
		session: foldParkedIntoOpenTabs({
			...session,
			...placed,
			activeTabId: restoredTab.id,
			activeFileTabId: null,
		}),
		wasDuplicate: false,
	};
}

/**
 * Reopen a specific closed AI tab by its original tab ID, restoring it from
 * whichever closed-tab history list it lives in (unified first, legacy as a
 * fallback). Returns null when no closed AI tab with that ID is on record (it
 * was never closed, or has aged out of both histories).
 *
 * Used by the notification toast click path: a toast can carry the AI tab it
 * fired from, and if the user closed that tab before clicking the toast we
 * reopen it rather than silently landing on whatever tab happens to be active.
 *
 * @param session - The Maestro session that owned the tab
 * @param tabId - The original AITab.id recorded on the toast
 * @param restoredTabId - Desktop-minted id when adopting a confirmed browser reopen.
 */
export function reopenClosedAiTabById(
	session: Session,
	tabId: string,
	restoredTabId?: string
): ReopenUnifiedClosedTabResult | null {
	// Prefer the unified history (the current closed-tab store).
	const unifiedHistory = session.unifiedClosedTabHistory || [];
	const unifiedIdx = unifiedHistory.findIndex((e) => e.type === 'ai' && e.tab.id === tabId);
	if (unifiedIdx !== -1) {
		const entry = unifiedHistory[unifiedIdx] as Extract<ClosedTabEntry, { type: 'ai' }>;
		const remainingHistory = [
			...unifiedHistory.slice(0, unifiedIdx),
			...unifiedHistory.slice(unifiedIdx + 1),
		];
		const result = restoreClosedAiTab(session, entry.tab, entry.unifiedIndex, restoredTabId);
		return {
			...result,
			session: { ...result.session, unifiedClosedTabHistory: remainingHistory },
		};
	}

	// Fall back to the legacy AI-only history for older sessions. Legacy entries
	// predate unified ordering, so restore at the end of the unified order.
	const legacyHistory = session.closedTabHistory || [];
	const legacyIdx = legacyHistory.findIndex((e) => e.tab.id === tabId);
	if (legacyIdx !== -1) {
		const entry = legacyHistory[legacyIdx];
		const remainingLegacy = [
			...legacyHistory.slice(0, legacyIdx),
			...legacyHistory.slice(legacyIdx + 1),
		];
		const result = restoreClosedAiTab(
			session,
			entry.tab,
			session.unifiedTabOrder.length,
			restoredTabId
		);
		return {
			...result,
			session: { ...result.session, closedTabHistory: remainingLegacy },
		};
	}

	return null;
}

/**
 * Reopen the most recently closed tab from the unified closed tab history.
 * Handles both AI tabs and file preview tabs with appropriate duplicate detection:
 * - For AI tabs: checks if a tab with the same agentSessionId already exists
 * - For file tabs: checks if a tab with the same path already exists
 *
 * The tab is restored at its original unified index position if possible.
 * The reopened tab becomes the active tab.
 *
 * @param session - The Maestro session
 * @returns Object containing the reopened tab info and updated session, or null if no closed tabs exist
 *
 * @example
 * const result = reopenUnifiedClosedTab(session);
 * if (result) {
 *   const { tabType, tabId, session: updatedSession, wasDuplicate } = result;
 *   if (wasDuplicate) {
 *     logger.info(`Switched to existing ${tabType} tab ${tabId}`);
 *   } else {
 *     logger.info(`Restored ${tabType} tab ${tabId} from history`);
 *   }
 * }
 */
/**
 * Reopen the most recently closed tab into the standalone tab strip.
 *
 * `index` picks a deeper entry of the stack (`maestro-cli tab reopen --index`);
 * the default 0 is the Cmd+Shift+T head. An index past the end returns null.
 *
 * Tiling-aware callers should use `reopenClosedTabWithTiling` in panelLayout.ts,
 * which layers the tile restore on top of this (the dependency only works that
 * way round - panelLayout imports from this module, never the reverse).
 */
export function reopenUnifiedClosedTab(
	session: Session,
	index = 0
): ReopenUnifiedClosedTabResult | null {
	// Check if there's anything in the unified history
	if (!session.unifiedClosedTabHistory || session.unifiedClosedTabHistory.length === 0) {
		if (index !== 0) return null;
		// Fall back to legacy closedTabHistory for backwards compatibility
		const legacyResult = reopenClosedTab(session);
		if (legacyResult) {
			return {
				tabType: 'ai',
				tabId: legacyResult.tab.id,
				session: legacyResult.session,
				wasDuplicate: legacyResult.wasDuplicate,
			};
		}
		return null;
	}

	// Take the chosen entry (the most recently closed one by default) off the stack
	const history = session.unifiedClosedTabHistory;
	if (!Number.isInteger(index) || index < 0 || index >= history.length) return null;
	const closedEntry = history[index];
	const remainingHistory = [...history.slice(0, index), ...history.slice(index + 1)];

	if (closedEntry.type === 'ai') {
		// Restoring an AI tab. The shared helper handles orphan re-attach and
		// duplicate detection; we layer on the popped history afterward.
		const result = restoreClosedAiTab(session, closedEntry.tab, closedEntry.unifiedIndex);
		return {
			...result,
			session: { ...result.session, unifiedClosedTabHistory: remainingHistory },
		};
	} else if (closedEntry.type === 'file') {
		// Restoring a file tab
		const tabToRestore = closedEntry.tab;

		// Check for duplicate: does a tab with the same path already exist?
		const existingTab = session.filePreviewTabs.find((tab) => tab.path === tabToRestore.path);

		if (existingTab) {
			// Duplicate found - switch to existing tab instead of restoring
			return {
				tabType: 'file',
				tabId: existingTab.id,
				session: {
					...session,
					activeFileTabId: existingTab.id,
					activeBrowserTabId: null,
					activeSketchTabId: null,
					unifiedTabOrder: ensureInUnifiedTabOrder(session.unifiedTabOrder, 'file', existingTab.id),
					unifiedClosedTabHistory: remainingHistory,
				},
				wasDuplicate: true,
			};
		}

		// No duplicate - restore the tab
		// Reset navigation history to just the current file to avoid stale/corrupted breadcrumbs
		const restoredTab: FilePreviewTab = {
			...tabToRestore,
			id: generateId(),
			// Clear any unsaved edit content since we're restoring from history
			editContent: undefined,
			editMode: false,
			// Preserve contentEvicted so auto-rehydration reloads disk content on reopen,
			// while clearing transient in-flight/error markers from before close.
			isLoading: false,
			loadError: undefined,
			...(tabToRestore.contentEvicted ? { contentEvicted: true } : {}),
			// Reset breadcrumb history - start fresh with just the current file
			navigationHistory: [
				{ path: tabToRestore.path, name: tabToRestore.name, scrollTop: tabToRestore.scrollTop },
			],
			navigationIndex: 0,
		};

		// Add to filePreviewTabs
		const updatedFilePreviewTabs = [...session.filePreviewTabs, restoredTab];

		// Insert into unifiedTabOrder at the original position
		const targetUnifiedIndex = Math.min(closedEntry.unifiedIndex, session.unifiedTabOrder.length);
		const newTabRef: UnifiedTabRef = { type: 'file', id: restoredTab.id };
		const updatedUnifiedTabOrder = [
			...session.unifiedTabOrder.slice(0, targetUnifiedIndex),
			newTabRef,
			...session.unifiedTabOrder.slice(targetUnifiedIndex),
		];

		return {
			tabType: 'file',
			tabId: restoredTab.id,
			session: {
				...session,
				filePreviewTabs: updatedFilePreviewTabs,
				activeFileTabId: restoredTab.id,
				activeBrowserTabId: null,
				activeSketchTabId: null,
				unifiedTabOrder: updatedUnifiedTabOrder,
				unifiedClosedTabHistory: remainingHistory,
			},
			wasDuplicate: false,
		};
	} else if (closedEntry.type === 'browser') {
		const closedBrowserTab = closedEntry.tab as BrowserTab;
		// A durable tab comes back through the same rehydration a restart uses, so
		// an entry stored by an earlier run gets a valid partition and clean page
		// state. An incognito tab (closed in this run; it is never stored) keeps
		// its in-memory partition rather than being moved to the durable one.
		const restoredTab: BrowserTab = isEphemeralBrowserTab(closedBrowserTab)
			? {
					...closedBrowserTab,
					id: generateId(),
					url: closedBrowserTab.url || DEFAULT_BROWSER_TAB_URL,
					title: getBrowserTabTitle(
						closedBrowserTab.url || DEFAULT_BROWSER_TAB_URL,
						closedBrowserTab.title
					),
					webContentsId: undefined,
				}
			: { ...rehydrateBrowserTab(closedBrowserTab, session.id), id: generateId() };

		const updatedBrowserTabs = [...(session.browserTabs || []), restoredTab];
		const targetUnifiedIndex = Math.min(closedEntry.unifiedIndex, session.unifiedTabOrder.length);
		const newTabRef: UnifiedTabRef = { type: 'browser', id: restoredTab.id };
		const updatedUnifiedTabOrder = [
			...session.unifiedTabOrder.slice(0, targetUnifiedIndex),
			newTabRef,
			...session.unifiedTabOrder.slice(targetUnifiedIndex),
		];

		return {
			tabType: 'browser',
			tabId: restoredTab.id,
			session: {
				...session,
				browserTabs: updatedBrowserTabs,
				activeBrowserTabId: restoredTab.id,
				activeFileTabId: null,
				activeTabId: session.activeTabId,
				activeTerminalTabId: null,
				inputMode: 'ai',
				unifiedTabOrder: updatedUnifiedTabOrder,
				unifiedClosedTabHistory: remainingHistory,
			},
			wasDuplicate: false,
		};
	} else if (closedEntry.type === 'sketch') {
		// A sketch tab only points at a sketch, so reopening never touches the
		// drawing. A sketch already open in another tab is focused, not doubled.
		const existingTab = (session.sketchTabs || []).find(
			(tab) => tab.sketchId === closedEntry.tab.sketchId
		);
		if (existingTab) {
			return {
				tabType: 'sketch',
				tabId: existingTab.id,
				session: {
					...session,
					...sketchTabFocusFields(existingTab.id),
					unifiedTabOrder: ensureInUnifiedTabOrder(
						session.unifiedTabOrder,
						'sketch',
						existingTab.id
					),
					unifiedClosedTabHistory: remainingHistory,
				},
				wasDuplicate: true,
			};
		}
		const restoredTab: SketchTab = { ...closedEntry.tab, id: generateId() };
		const targetUnifiedIndex = Math.min(closedEntry.unifiedIndex, session.unifiedTabOrder.length);
		return {
			tabType: 'sketch',
			tabId: restoredTab.id,
			session: {
				...session,
				sketchTabs: [...(session.sketchTabs || []), restoredTab],
				...sketchTabFocusFields(restoredTab.id),
				unifiedTabOrder: [
					...session.unifiedTabOrder.slice(0, targetUnifiedIndex),
					{ type: 'sketch', id: restoredTab.id },
					...session.unifiedTabOrder.slice(targetUnifiedIndex),
				],
				unifiedClosedTabHistory: remainingHistory,
			},
			wasDuplicate: false,
		};
	} else {
		// Terminal tab restore: create a fresh terminal tab (old PTY is gone, can't restore).
		// Mint a coworkingId from the same session counter new terminal tabs use so the
		// restored tab keeps its term:N pill and stays visible to list_terminals (coworking
		// MCP); without it the tab would restore id-less and be filtered out of the registry.
		const closedTerminalTab = closedEntry.tab;
		const { coworkingId, nextCoworkingId } = nextTerminalCoworkingId(session);
		const freshTab = {
			...createTerminalTab(
				closedTerminalTab.shellType,
				closedTerminalTab.cwd,
				closedTerminalTab.name
			),
			coworkingId,
		};

		// Insert into unifiedTabOrder at the original position
		const targetUnifiedIndex = Math.min(closedEntry.unifiedIndex, session.unifiedTabOrder.length);
		const newTabRef: UnifiedTabRef = { type: 'terminal', id: freshTab.id };
		const updatedUnifiedTabOrder = [
			...session.unifiedTabOrder.slice(0, targetUnifiedIndex),
			newTabRef,
			...session.unifiedTabOrder.slice(targetUnifiedIndex),
		];

		return {
			tabType: 'terminal',
			tabId: freshTab.id,
			session: {
				...session,
				terminalTabs: [...(session.terminalTabs || []), freshTab],
				activeTerminalTabId: freshTab.id,
				unifiedTabOrder: updatedUnifiedTabOrder,
				unifiedClosedTabHistory: remainingHistory,
				inputMode: 'terminal',
				nextCoworkingId,
			},
			wasDuplicate: false,
		};
	}
}

/**
 * Land a session on one of its AI tabs - the shared "jump to this conversation"
 * transform behind every navigation affordance (notification toast, deep link,
 * the thinking status pill).
 *
 * Handles the three cases a jump can hit, in order:
 *   1. The tab is still open - reveal it first (a hidden cross-agent consult tab
 *      is reachable ONLY by a deliberate jump, so focusing a tab the strip won't
 *      render would strand the user), then activate it through setActiveTab so a
 *      tab living inside a tiled group focuses its pane instead of being orphaned.
 *   2. The tab was closed - restore it from the closed-tab history so the jump
 *      lands on that conversation rather than whatever tab happens to be active.
 *      A tab closed mid-turn that aged out of that history is still parked in
 *      `orphanedThinkingTabs` while its process runs, so it is restored from
 *      there (same id, so the running process re-attaches to the visible tab).
 *   3. No tabId (or it is gone everywhere) - just force the AI view.
 *
 * @param session - The session to update
 * @param tabId - The AI tab to land on. Omit to force the AI view only.
 */
export function focusAiTabInSession(session: Session, tabId?: string): Session {
	if (tabId && session.aiTabs?.some((t) => t.id === tabId)) {
		const revealed = revealAiTab(session, tabId);
		return setActiveTab(revealed, tabId)?.session ?? { ...revealed, ...aiTabFocusFields(tabId) };
	}
	if (tabId) {
		const reopened = reopenClosedAiTabById(session, tabId);
		if (reopened) {
			return { ...reopened.session, ...aiTabFocusFields(reopened.tabId) };
		}
		const restored = restoreOrphanedTab(session, tabId);
		if (restored) {
			return { ...restored.session, ...aiTabFocusFields(restored.tab.id) };
		}
	}
	return { ...session, ...aiTabFocusFields() };
}

/**
 * Detects the "closed the last tab" transition produced by closeTab(): when the
 * sole remaining AI tab is closed, closeTab() replaces it with a brand-new empty
 * tab, so the session still has exactly one AI tab but its id changed. Callers use
 * this to land the caret in the chat input on that fresh tab (same as a manual new
 * tab), without stealing focus on unrelated single-tab states like agent switches.
 *
 * @param prevSessionId - The active session id from the previous render.
 * @param prevAiTabIds  - The active session's AI tab ids from the previous render.
 * @param session       - The current active session.
 */
export function isSoleAiTabReplacement(
	prevSessionId: string | undefined,
	prevAiTabIds: readonly string[],
	session: Session | null | undefined
): boolean {
	return (
		!!session &&
		session.inputMode === 'ai' &&
		prevSessionId === session.id &&
		prevAiTabIds.length === 1 &&
		session.aiTabs.length === 1 &&
		session.aiTabs[0].id !== prevAiTabIds[0]
	);
}

/**
 * Result of setting the active tab.
 */
export interface SetActiveTabResult {
	tab: AITab; // The newly active tab
	session: Session; // Updated session with activeTabId changed
}

/**
 * Set the active AI tab for a session.
 * Changes which tab is currently displayed and receives input.
 *
 * @param session - The Maestro session
 * @param tabId - The ID of the tab to make active
 * @returns Object containing the active tab and updated session, or null if tab not found
 *
 * @example
 * const result = setActiveTab(session, 'tab-456');
 * if (result) {
 *   const { tab, session: updatedSession } = result;
 *   logger.info(`Now viewing tab: ${tab.name || tab.agentSessionId}`);
 * }
 */
export function setActiveTab(session: Session, tabId: string): SetActiveTabResult | null {
	// Validate that the session and tab exists
	if (!session || !session.aiTabs || session.aiTabs.length === 0) {
		return null;
	}

	const targetTab = session.aiTabs.find((tab) => tab.id === tabId);
	if (!targetTab) {
		return null;
	}

	// When the target AI tab is tiled inside a group, activate that group and focus
	// its pane rather than falling through to the standalone path. A group member has
	// no standalone chip and is excluded from buildUnifiedTabs, so the old behavior
	// (clear activeGroupId + set activeTabId via aiTabFocusFields) left the panel stuck
	// on whatever was showing. This mirrors the group branch in
	// navigateToUnifiedTabByIndex: set activeGroupId, sync focusedPaneId to the leaf and
	// activeTabId to the tab (so the shared input targets it), clear standalone ids.
	const groupPane = findGroupPaneForAiTab(session, tabId);
	if (groupPane) {
		return {
			tab: targetTab,
			session: {
				...session,
				tabGroups: session.tabGroups.map((g) =>
					g.id === groupPane.groupId ? { ...g, focusedPaneId: groupPane.leafId } : g
				),
				activeGroupId: groupPane.groupId,
				activeTabId: tabId,
				activeFileTabId: null,
				activeBrowserTabId: null,
				activeSketchTabId: null,
				activeTerminalTabId: null,
				inputMode: 'ai',
			},
		};
	}

	// If already active, no file/terminal tab and no group is active, and already in
	// AI mode, return current state. The activeGroupId guard mirrors
	// navigateToUnifiedTabByIndex: without it, a stale active group could satisfy this
	// no-op and leave the tiled view rendered instead of switching to the standalone tab.
	if (
		session.activeTabId === tabId &&
		session.activeFileTabId === null &&
		session.activeBrowserTabId === null &&
		!session.activeSketchTabId &&
		session.activeTerminalTabId === null &&
		session.activeGroupId == null &&
		session.inputMode === 'ai'
	) {
		return {
			tab: targetTab,
			session,
		};
	}

	// When selecting an AI tab, deselect any active file/terminal tab and switch to AI mode.
	// This ensures only one tab type (AI, file, or terminal) is active at a time, and
	// switching from terminal mode back to AI mode works by clicking any AI tab.
	// Clearing activeTerminalTabId is critical - getCurrentUnifiedTabIndex checks it first,
	// so a stale value causes next/prev tab navigation to start from the wrong position.
	return {
		tab: targetTab,
		session: {
			...session,
			...aiTabFocusFields(tabId),
		},
	};
}

/**
 * Get the tab that is currently in write mode (busy state) for a session.
 * In write-mode locking, only one tab can be busy at a time per Maestro session
 * to prevent file clobbering when multiple Claude sessions write to the same project.
 *
 * @param session - The Maestro session
 * @returns The busy AITab or undefined if no tab is in write mode
 *
 * @example
 * const busyTab = getWriteModeTab(session);
 * if (busyTab) {
 *   logger.info(`Tab ${busyTab.name || busyTab.agentSessionId} is currently writing`);
 *   // Disable input for other tabs
 * }
 */
export function getWriteModeTab(session: Session): AITab | undefined {
	if (!session || !session.aiTabs || session.aiTabs.length === 0) {
		return undefined;
	}

	return session.aiTabs.find((tab) => tab.state === 'busy');
}

/**
 * Get all tabs that are currently busy (in write mode) for a session.
 * While the system enforces single write-mode, multiple busy tabs can exist
 * temporarily when resuming already-running sessions.
 *
 * This is useful for the busy tab indicator which needs to show ALL busy tabs,
 * not just the first one found.
 *
 * Pass `{ includeOrphans: true }` to also count closed-but-still-thinking tabs
 * (those parked in `orphanedThinkingTabs`). Those tabs keep writing in the
 * background after the user closes them, so any single-writer gate must treat
 * them as live writers - excluding them lets a new write spawn concurrently with
 * an orphan, violating single-writer-per-agent.
 *
 * @param session - The Maestro session
 * @param options.includeOrphans - Also include busy orphaned (closed) tabs
 * @returns Array of busy AITabs (empty if none are busy)
 *
 * @example
 * const busyTabs = getBusyTabs(session);
 * if (busyTabs.length > 0) {
 *   // Show busy indicator with pills for each busy tab
 *   busyTabs.forEach(tab => {
 *     logger.info(`Tab ${tab.name || tab.agentSessionId} is busy`);
 *   });
 * }
 */
export function getBusyTabs(session: Session, options: { includeOrphans?: boolean } = {}): AITab[] {
	if (!session) {
		return [];
	}

	const tabs = options.includeOrphans
		? [...(session.aiTabs ?? []), ...(session.orphanedThinkingTabs ?? [])]
		: (session.aiTabs ?? []);

	return tabs.filter((tab) => tab.state === 'busy');
}

/**
 * The AI tab a "jump to this running agent" lands on: the tab doing the work.
 * Prefers the active tab when it is the busy one (the jump then changes nothing
 * but the agent), then the first busy tab in the strip, then a busy tab the user
 * closed mid-turn (`orphanedThinkingTabs`), which the jump reopens through
 * `focusAiTabInSession`. Hidden consult tabs are skipped: they answer in the
 * background, and a palette jump must not surface one.
 *
 * @returns undefined when no tab is busy (idle agent, or legacy agent-level busy).
 */
export function getRunningJumpTab(session: Session): AITab | undefined {
	const isRunning = (tab: AITab) => tab.state === 'busy' && !isAiTabHidden(tab);
	const openTabs = session.aiTabs ?? [];
	const activeTab = openTabs.find((tab) => tab.id === session.activeTabId);
	if (activeTab && isRunning(activeTab)) return activeTab;
	return openTabs.find(isRunning) ?? (session.orphanedThinkingTabs ?? []).find(isRunning);
}

/**
 * Navigate to the next tab in the session's tab list.
 * Wraps around to the first tab if currently on the last tab.
 * When showUnreadOnly is true, only cycles through unread tabs and tabs with drafts.
 *
 * @param session - The Maestro session
 * @param showUnreadOnly - If true, only navigate through unread tabs and tabs with drafts
 * @returns Object containing the new active tab and updated session, or null if less than 2 tabs
 *
 * @example
 * const result = navigateToNextTab(session);
 * if (result) {
 *   setSessions(prev => prev.map(s => s.id === session.id ? result.session : s));
 * }
 */
function navigateTabByDelta(
	session: Session,
	delta: 1 | -1,
	showUnreadOnly = false
): SetActiveTabResult | null {
	if (!session || !session.aiTabs || session.aiTabs.length < 2) return null;
	const navigableTabs = getNavigableTabs(session, showUnreadOnly);
	if (navigableTabs.length === 0) return null;

	const currentIndex = navigableTabs.findIndex((tab) => tab.id === session.activeTabId);
	if (currentIndex === -1) {
		const fallbackTab = delta > 0 ? navigableTabs[0] : navigableTabs[navigableTabs.length - 1];
		return { tab: fallbackTab, session: { ...session, activeTabId: fallbackTab.id } };
	}
	if (navigableTabs.length < 2) return null;

	const nextIndex = (currentIndex + delta + navigableTabs.length) % navigableTabs.length;
	const nextTab = navigableTabs[nextIndex];
	return { tab: nextTab, session: { ...session, activeTabId: nextTab.id } };
}

export function navigateToNextTab(
	session: Session,
	showUnreadOnly = false
): SetActiveTabResult | null {
	return navigateTabByDelta(session, 1, showUnreadOnly);
}

export function navigateToPrevTab(
	session: Session,
	showUnreadOnly = false
): SetActiveTabResult | null {
	return navigateTabByDelta(session, -1, showUnreadOnly);
}

/**
 * Navigate to a specific tab by its index (0-based).
 * Used for Cmd+1 through Cmd+8 shortcuts.
 * When showUnreadOnly is true, navigates within the filtered list (unread + drafts).
 *
 * @param session - The Maestro session
 * @param index - The 0-based index of the tab to navigate to
 * @param showUnreadOnly - If true, navigate within unread tabs and tabs with drafts
 * @returns Object containing the new active tab and updated session, or null if index out of bounds
 *
 * @example
 * // Navigate to the first tab (Cmd+1)
 * const result = navigateToTabByIndex(session, 0);
 * if (result) {
 *   setSessions(prev => prev.map(s => s.id === session.id ? result.session : s));
 * }
 */
export function navigateToTabByIndex(
	session: Session,
	index: number,
	showUnreadOnly = false
): SetActiveTabResult | null {
	if (!session || !session.aiTabs || session.aiTabs.length === 0) {
		return null;
	}

	const navigableTabs = getNavigableTabs(session, showUnreadOnly);

	// Check if index is within bounds
	if (index < 0 || index >= navigableTabs.length) {
		return null;
	}

	const targetTab = navigableTabs[index];

	// If already on this tab, return current state (no change needed)
	if (session.activeTabId === targetTab.id) {
		return {
			tab: targetTab,
			session,
		};
	}

	return {
		tab: targetTab,
		session: {
			...session,
			activeTabId: targetTab.id,
		},
	};
}

/**
 * Navigate to the last tab in the session's tab list.
 * Used for Cmd+0 shortcut.
 * When showUnreadOnly is true, navigates to the last tab in the filtered list (unread + drafts).
 *
 * @param session - The Maestro session
 * @param showUnreadOnly - If true, navigate to last unread/draft tab
 * @returns Object containing the new active tab and updated session, or null if no tabs
 *
 * @example
 * const result = navigateToLastTab(session);
 * if (result) {
 *   setSessions(prev => prev.map(s => s.id === session.id ? result.session : s));
 * }
 */
export function navigateToLastTab(
	session: Session,
	showUnreadOnly = false
): SetActiveTabResult | null {
	const navigableTabs = getNavigableTabs(session, showUnreadOnly);

	if (navigableTabs.length === 0) {
		return null;
	}

	const lastIndex = navigableTabs.length - 1;
	return navigateToTabByIndex(session, lastIndex, showUnreadOnly);
}

/**
 * Result of navigating to a unified tab (can be AI or file tab).
 */
export interface NavigateToUnifiedTabResult {
	type: 'ai' | 'file' | 'browser' | 'sketch' | 'terminal' | 'group';
	id: string;
	session: Session;
}

/**
 * Navigate to a tab by its index in the unified tab order.
 * Used for Cmd+1 through Cmd+9 shortcuts to jump to tabs by position.
 * Works with both AI tabs and file preview tabs in the unified tab system.
 *
 * @param session - The Maestro session
 * @param index - The 0-based index in unifiedTabOrder
 * @returns Object with the tab type, id, and updated session, or null if index out of bounds
 *
 * @example
 * // Navigate to the first tab (Cmd+1)
 * const result = navigateToUnifiedTabByIndex(session, 0);
 * if (result) {
 *   if (result.type === 'ai') {
 *     // AI tab - activeTabId is updated, activeFileTabId is cleared
 *   } else {
 *     // File tab - activeFileTabId is updated, activeTabId preserved
 *   }
 *   setSessions(prev => prev.map(s => s.id === session.id ? result.session : s));
 * }
 */
function isUnifiedTabRefFocused(session: Session, ref: UnifiedTabRef): boolean {
	switch (ref.type) {
		case 'ai':
			return (
				session.activeTabId === ref.id &&
				session.activeFileTabId === null &&
				session.activeBrowserTabId === null &&
				!session.activeSketchTabId &&
				session.activeTerminalTabId === null &&
				session.activeGroupId == null &&
				session.inputMode === 'ai'
			);
		case 'file':
			return (
				session.activeFileTabId === ref.id &&
				session.activeBrowserTabId === null &&
				session.activeTerminalTabId === null &&
				session.activeGroupId == null &&
				session.inputMode === 'ai'
			);
		case 'browser':
			return (
				session.activeBrowserTabId === ref.id &&
				session.activeFileTabId === null &&
				session.activeTerminalTabId === null &&
				session.activeGroupId == null &&
				session.inputMode === 'ai'
			);
		// Every id that outranks a sketch must be clear before this counts as a no-op.
		case 'sketch':
			return (
				session.activeSketchTabId === ref.id &&
				session.activeFileTabId === null &&
				session.activeBrowserTabId === null &&
				session.activeTerminalTabId === null &&
				session.activeGroupId == null &&
				session.inputMode === 'ai'
			);
		case 'group':
			return (
				session.activeGroupId === ref.id &&
				session.activeFileTabId === null &&
				session.activeBrowserTabId === null &&
				!session.activeSketchTabId &&
				session.activeTerminalTabId === null &&
				session.inputMode === 'ai'
			);
		case 'terminal':
			return session.activeTerminalTabId === ref.id && session.activeGroupId == null;
	}
}

/**
 * The tab strip as drawn, left to right: the refs Cmd+1 to Cmd+9 and Cmd+0 count
 * along, narrowed to the unread filter's tabs when it is on. Its length is how
 * many tabs a position ("tab three") can name.
 */
export function getStripUnifiedTabOrder(session: Session, showUnreadOnly = false): UnifiedTabRef[] {
	const navigableOrder = getNavigableUnifiedTabOrder(session, getRepairedUnifiedTabOrder(session));
	return showUnreadOnly ? filterUnifiedTabOrderForUnread(session, navigableOrder) : navigableOrder;
}

export function navigateToUnifiedTabByIndex(
	session: Session,
	index: number,
	showUnreadOnly = false
): NavigateToUnifiedTabResult | null {
	if (!session) return null;
	const repairedOrder = getRepairedUnifiedTabOrder(session);
	const effectiveOrder = getStripUnifiedTabOrder(session, showUnreadOnly);
	if (index < 0 || index >= effectiveOrder.length) return null;

	const targetTabRef = effectiveOrder[index];
	const repairedSession =
		repairedOrder !== session.unifiedTabOrder
			? { ...session, unifiedTabOrder: repairedOrder }
			: session;

	// Verify the referenced tab or group still exists before switching focus.
	let group: TabGroup | undefined;
	if (targetTabRef.type === 'ai') {
		if (!session.aiTabs.some((t) => t.id === targetTabRef.id)) return null;
	} else if (targetTabRef.type === 'file') {
		if (!session.filePreviewTabs.some((t) => t.id === targetTabRef.id)) return null;
	} else if (targetTabRef.type === 'browser') {
		if (!(session.browserTabs || []).some((t) => t.id === targetTabRef.id)) return null;
	} else if (targetTabRef.type === 'sketch') {
		if (!(session.sketchTabs || []).some((t) => t.id === targetTabRef.id)) return null;
	} else if (targetTabRef.type === 'group') {
		group = (session.tabGroups || []).find((g) => g.id === targetTabRef.id);
		if (!group) return null;
	} else {
		if (!(session.terminalTabs || []).some((t) => t.id === targetTabRef.id)) return null;
	}

	if (isUnifiedTabRefFocused(session, targetTabRef)) {
		return { type: targetTabRef.type, id: targetTabRef.id, session: repairedSession };
	}

	const focusPatch =
		targetTabRef.type === 'group'
			? groupFocusFields(group!)
			: focusFieldsForTabRef(targetTabRef, { clearGroup: true });

	return {
		type: targetTabRef.type,
		id: targetTabRef.id,
		session: { ...repairedSession, ...focusPatch },
	};
}

/**
 * Activate a specific tab by its kind and id, reusing the per-kind field logic
 * in navigateToUnifiedTabByIndex. Returns null when the tab no longer exists.
 *
 * Used by breadcrumb navigation (back/forward) to restore a previously-visited
 * tab of any kind (ai, file, browser, sketch, terminal).
 *
 * @param session - The Maestro session
 * @param tabKind - The kind of tab to activate
 * @param tabId - The id of the tab to activate
 */
export function navigateToUnifiedTabById(
	session: Session,
	tabKind: UnifiedTabRef['type'],
	tabId: string
): NavigateToUnifiedTabResult | null {
	// Index into the navigable order, the same list navigateToUnifiedTabByIndex
	// counts - a breadcrumb resolved against the persisted order would be off by
	// however many hidden refs sit to its left.
	const order = getNavigableUnifiedTabOrder(session, getRepairedUnifiedTabOrder(session));
	const index = order.findIndex((ref) => ref.type === tabKind && ref.id === tabId);
	if (index === -1) return null;
	// Pass showUnreadOnly=false: breadcrumb restore must reach the exact tab
	// regardless of the unread filter, and index is taken from the same
	// repaired order navigateToUnifiedTabByIndex uses in that mode.
	return navigateToUnifiedTabByIndex(session, index, false);
}

/**
 * Navigate to the last tab in the unified tab order.
 * Used for Cmd+0 shortcut.
 *
 * @param session - The Maestro session
 * @returns Object with the tab type, id, and updated session, or null if no tabs
 */
export function navigateToLastUnifiedTab(
	session: Session,
	showUnreadOnly = false
): NavigateToUnifiedTabResult | null {
	if (!session) return null;
	// Repaired order so orphaned tabs are reachable via Cmd+0, minus the refs the
	// strip doesn't render (a hidden tab must never be "the last tab"). With the
	// unread filter on, "last" means the last tab currently shown in the tab bar.
	const effectiveOrder = getStripUnifiedTabOrder(session, showUnreadOnly);

	// Find the last valid tab, skipping orphaned entries
	for (let i = effectiveOrder.length - 1; i >= 0; i--) {
		const result = navigateToUnifiedTabByIndex(session, i, showUnreadOnly);
		if (result) return result;
	}
	return null;
}

/**
 * Get the current index in the unified tab order.
 * Returns the index of the currently active tab (file tab if active, otherwise AI tab).
 *
 * @param session - The Maestro session
 * @returns The index in unifiedTabOrder, or -1 if not found
 */
function getCurrentUnifiedTabIndex(session: Session, effectiveOrder?: UnifiedTabRef[]): number {
	const order =
		effectiveOrder || getNavigableUnifiedTabOrder(session, getRepairedUnifiedTabOrder(session));
	return findActiveUnifiedTabIndex(session, order);
}

/**
 * Navigate to the next tab in the unified tab order.
 * Cycles through AI, file, terminal, and browser tabs in their visual order with wrap-around.
 *
 * When showUnreadOnly is true, walks within the same filtered list TabBar renders
 * (via filterUnifiedTabOrderForUnread) so keyboard navigation and display never diverge.
 *
 * @param session - The Maestro session
 * @param showUnreadOnly - If true, cycle only through tabs visible under the unread filter
 * @returns Object with the tab type, id, and updated session, or null if no navigation possible
 */
function navigateUnifiedTabByDelta(
	session: Session,
	delta: 1 | -1,
	showUnreadOnly = false
): NavigateToUnifiedTabResult | null {
	const navigableOrder = getNavigableUnifiedTabOrder(session, getRepairedUnifiedTabOrder(session));
	if (!session || navigableOrder.length < 2) return null;

	const effectiveOrder = showUnreadOnly
		? filterUnifiedTabOrderForUnread(session, navigableOrder)
		: navigableOrder;
	const length = effectiveOrder.length;
	if (length < 2) return null;

	const currentIndex = getCurrentUnifiedTabIndex(session, effectiveOrder);
	if (currentIndex === -1) {
		return navigateToUnifiedTabByIndex(session, delta > 0 ? 0 : length - 1, showUnreadOnly);
	}

	for (let offset = 1; offset < length; offset++) {
		const targetIndex = (currentIndex + delta * offset + length) % length;
		const result = navigateToUnifiedTabByIndex(session, targetIndex, showUnreadOnly);
		if (result) return result;
	}
	return null;
}

export function navigateToNextUnifiedTab(
	session: Session,
	showUnreadOnly = false
): NavigateToUnifiedTabResult | null {
	return navigateUnifiedTabByDelta(session, 1, showUnreadOnly);
}

export function navigateToPrevUnifiedTab(
	session: Session,
	showUnreadOnly = false
): NavigateToUnifiedTabResult | null {
	return navigateUnifiedTabByDelta(session, -1, showUnreadOnly);
}

/**
 * Navigate to the closest terminal tab in the unified tab order.
 * Searches outward from the current position, alternating right then left.
 * If no current tab is found, returns the first terminal tab.
 *
 * @param session - The Maestro session
 * @returns Object with the tab type, id, and updated session, or null if no terminal tabs exist
 */
export function navigateToClosestTerminalTab(session: Session): NavigateToUnifiedTabResult | null {
	const effectiveOrder = getNavigableUnifiedTabOrder(session, getRepairedUnifiedTabOrder(session));
	if (!session || effectiveOrder.length === 0) return null;

	// Find all terminal tab indices
	const terminalIndices: number[] = [];
	for (let i = 0; i < effectiveOrder.length; i++) {
		if (effectiveOrder[i].type === 'terminal') {
			terminalIndices.push(i);
		}
	}
	if (terminalIndices.length === 0) return null;

	// If already on a terminal tab, cycle to the next terminal tab (wrapping around)
	const currentIndex = getCurrentUnifiedTabIndex(session, effectiveOrder);
	if (currentIndex >= 0 && effectiveOrder[currentIndex]?.type === 'terminal') {
		if (terminalIndices.length === 1) {
			return navigateToUnifiedTabByIndex(session, currentIndex);
		}
		const currentPos = terminalIndices.indexOf(currentIndex);
		const nextPos = (currentPos + 1) % terminalIndices.length;
		return navigateToUnifiedTabByIndex(session, terminalIndices[nextPos]);
	}

	// Find closest terminal tab by distance from current position
	if (currentIndex >= 0) {
		let closest = terminalIndices[0];
		let minDist = Math.abs(currentIndex - closest);
		for (let i = 1; i < terminalIndices.length; i++) {
			const dist = Math.abs(currentIndex - terminalIndices[i]);
			if (dist < minDist) {
				minDist = dist;
				closest = terminalIndices[i];
			}
		}
		return navigateToUnifiedTabByIndex(session, closest);
	}

	// Fallback: navigate to first terminal tab
	return navigateToUnifiedTabByIndex(session, terminalIndices[0]);
}

/**
 * Options for creating a new AI tab at a specific position.
 */
export interface CreateTabAtPositionOptions extends CreateTabOptions {
	/** Insert the new tab after this tab ID */
	afterTabId: string;
}

/**
 * Create a new AI tab at a specific position in the session's tab list.
 * The new tab is inserted immediately after the specified tab.
 *
 * @param session - The Maestro session to add the tab to
 * @param options - Tab configuration including position (afterTabId)
 * @returns Object containing the new tab and updated session, or null on error
 *
 * @example
 * // Create a compacted tab right after the source tab
 * const result = createTabAtPosition(session, {
 *   afterTabId: sourceTab.id,
 *   name: 'Session Compacted 2024-01-15',
 *   logs: summarizedLogs,
 * });
 */
export function createTabAtPosition(
	session: Session,
	options: CreateTabAtPositionOptions
): CreateTabResult | null {
	const result = createTab(session, options);
	if (!result) return null;

	// Find the index of the afterTabId
	const afterIndex = result.session.aiTabs.findIndex((t) => t.id === options.afterTabId);
	if (afterIndex === -1) return result;

	// Move the new tab to be right after afterTabId
	const tabs = [...result.session.aiTabs];
	const newTabIndex = tabs.findIndex((t) => t.id === result.tab.id);

	// Only move if the new tab isn't already in the right position
	if (newTabIndex !== afterIndex + 1) {
		const [newTab] = tabs.splice(newTabIndex, 1);
		tabs.splice(afterIndex + 1, 0, newTab);
	}

	return {
		tab: result.tab,
		session: { ...result.session, aiTabs: tabs },
	};
}

/**
 * Options for creating a merged session from multiple context sources.
 */
export interface CreateMergedSessionOptions {
	/** Name for the new merged session */
	name: string;
	/** Project root directory for the new session */
	projectRoot: string;
	/** Agent type for the new session */
	toolType: ToolType;
	/** Pre-merged conversation logs to initialize the tab with */
	mergedLogs: LogEntry[];
	/** Aggregated usage stats from merged contexts (optional) */
	usageStats?: UsageStats;
	/** Group ID to assign the session to (optional) */
	groupId?: string;
	/** Whether to save completions to history (default: true) */
	saveToHistory?: boolean;
	/** Thinking display mode: 'off' | 'on' (temporary) | 'sticky' (persistent) */
	showThinking?: ThinkingMode;
}

/**
 * Result of creating a merged session.
 */
export interface CreateMergedSessionResult {
	/** The newly created session with merged context */
	session: Session;
	/** The ID of the active tab in the new session */
	tabId: string;
}

/**
 * Create a new Maestro session pre-populated with merged context logs.
 * This is used when merging multiple sessions/tabs into a unified context
 * or when transferring context to a different agent type.
 *
 * The merged session is created with:
 * - A single tab containing the merged logs
 * - State set to 'idle' (ready to receive new input)
 * - Standard session structure matching App.tsx createNewSession pattern
 *
 * @param options - Configuration for the merged session
 * @returns Object containing the new session and its active tab ID
 *
 * @example
 * const { session, tabId } = createMergedSession({
 *   name: 'Merged Context',
 *   projectRoot: '/path/to/project',
 *   toolType: 'claude-code',
 *   mergedLogs: groomedLogs,
 *   usageStats: combinedStats
 * });
 * // Add session to app state and initialize agent
 */
export function createMergedSession(
	options: CreateMergedSessionOptions
): CreateMergedSessionResult {
	const {
		name,
		projectRoot,
		toolType,
		mergedLogs,
		usageStats,
		groupId,
		saveToHistory = true,
		showThinking = 'off',
	} = options;

	const sessionId = generateId();
	const tabId = generateId();

	// Create the initial tab with merged logs
	const mergedTab: AITab = {
		id: tabId,
		agentSessionId: null, // Will be assigned when agent spawns
		name: null, // Auto-generated name based on session UUID octet
		starred: false,
		logs: mergedLogs,
		inputValue: '',
		stagedImages: [],
		usageStats,
		createdAt: Date.now(),
		state: 'idle',
		saveToHistory,
		showThinking,
	};

	// Create the merged session with standard structure
	// Matches the pattern from App.tsx createNewSession
	const initialMergeTerminalTab = createTerminalTab(
		useSettingsStore.getState().defaultShell || (isWindowsPlatform() ? 'powershell' : 'zsh'),
		projectRoot,
		null
	);
	const session: Session = {
		id: sessionId,
		name,
		groupId,
		toolType,
		state: 'idle',
		cwd: projectRoot,
		fullPath: projectRoot,
		projectRoot, // Used for session storage; moves only through withWorkingDirectory()
		createdAt: Date.now(),
		isGitRepo: false, // Will be updated by caller if needed
		aiLogs: [], // Deprecated - logs are in aiTabs
		shellLogs: [
			{
				id: generateId(),
				timestamp: Date.now(),
				source: 'system',
				text: 'Merged Context Session Ready.',
			},
		],
		workLog: [],
		contextUsage: 0,
		inputMode: toolType === 'terminal' ? 'terminal' : 'ai',
		aiPid: 0,
		terminalPid: 0,
		port: 3000 + Math.floor(Math.random() * 100),
		isLive: false,
		changedFiles: [],
		fileTree: [],
		fileExplorerExpanded: [],
		fileExplorerScrollPos: 0,
		fileTreeAutoRefreshInterval: 180, // Default: auto-refresh every 3 minutes
		shellCwd: projectRoot,
		aiCommandHistory: [],
		shellCommandHistory: [],
		executionQueue: [],
		activeTimeMs: 0,
		aiTabs: [mergedTab],
		activeTabId: tabId,
		closedTabHistory: [],
		filePreviewTabs: [],
		activeFileTabId: null,
		browserTabs: [],
		activeBrowserTabId: null,
		terminalTabs: [initialMergeTerminalTab],
		activeTerminalTabId: null,
		unifiedTabOrder: [
			{ type: 'ai' as const, id: tabId },
			{ type: 'terminal' as const, id: initialMergeTerminalTab.id },
		],
		unifiedClosedTabHistory: [],
		tabGroups: [],
		activeGroupId: null,
		// Default Auto Run folder path (user can change later)
		autoRunFolderPath: getAutoRunFolderPath(projectRoot),
		claudeInteractive: toolType === 'claude-code' ? { mode: 'api', modeReason: 'auto' } : undefined,
	};

	return { session, tabId };
}

/**
 * Result of goToNextUnreadTab navigation.
 * - `jumped`: true if we switched to a different session
 * - `clearedCurrent`: true if we cleared the current session's unread tabs
 * - `targetSessionId`: the session ID we jumped to (if jumped)
 * - `targetTabId`: the tab ID to activate in the target session (if jumped)
 */
export interface GoToNextUnreadResult {
	jumped: boolean;
	clearedCurrent: boolean;
	targetSessionId?: string;
	targetTabId?: string;
}

/**
 * Which way unread/draft navigation walks. `next` is Opt+Cmd+Down; `previous`
 * is the second press of Opt+Cmd+Up (Focus Active Tab), which has nothing left
 * to do once the tab is already centered and focused.
 */
export type UnreadNavDirection = 'next' | 'previous';

/**
 * Compute the next/previous unread/draft tab to jump to. Prefers a non-active
 * actionable tab in the current session (tab-level jump, no session change);
 * otherwise walks the other sessions in the ordered list in `direction`,
 * wrapping around.
 *
 * The two directions are exact mirrors: `next` reads tabs and sessions in list
 * order, `previous` reads them in reverse, so pressing one and then the other
 * lands you back where you started rather than in a third place.
 *
 * A tab with an active inline wizard counts as actionable: an unfinished wizard
 * is effectively a draft (it's meant to be completed into an Auto Run doc), so
 * the navigation should stop on it. Pass `isWizardActive` to opt into that.
 *
 * Does NOT mutate state - the caller applies the result via setSessions/setActiveSessionId.
 */
export function findUnreadSessionInDirection(
	orderedSessions: Session[],
	activeSessionId: string,
	direction: UnreadNavDirection,
	isWizardActive?: (tabId: string) => boolean
): GoToNextUnreadResult {
	const step = direction === 'next' ? 1 : -1;
	const currentIndex = orderedSessions.findIndex((s) => s.id === activeSessionId);
	const currentSession = orderedSessions.find((s) => s.id === activeSessionId);
	// A hidden consult tab has no chip, so it can never be an actionable stop:
	// jumping to one reveals a conversation the user never opened (the jump path
	// un-hides what it lands on), and it was answered in the background precisely
	// so it would not ask for attention.
	const isActionable = (tab: AITab) =>
		!isAiTabHidden(tab) && (tab.hasUnread || hasDraft(tab) || (isWizardActive?.(tab.id) ?? false));
	// Scanning the reversed array is what makes `previous` stop on the
	// actionable tab nearest the LEFT end of the strip instead of repeating the
	// forward pick.
	const inScanOrder = (tabs: AITab[]) => (direction === 'next' ? tabs : [...tabs].reverse());

	// 1) Tab-level jump within the current session: if there's an unread/draft
	//    tab here that isn't already active, switch to it without changing
	//    sessions. The shortcut is called "Next Unread / Draft *Tab*" - staying
	//    in the same session is the closest "next" when one exists.
	if (currentSession) {
		const inSessionTarget = inScanOrder(currentSession.aiTabs ?? []).find(
			(t) => t.id !== currentSession.activeTabId && isActionable(t)
		);
		if (inSessionTarget) {
			return {
				jumped: true,
				clearedCurrent: false,
				targetSessionId: currentSession.id,
				targetTabId: inSessionTarget.id,
			};
		}
	}

	const currentHasUnread = currentSession?.aiTabs?.some(isActionable) ?? false;

	// 2) Search through the other sessions in `direction`, wrapping around. The
	//    double modulo keeps the backward walk in range: a plain `%` on a
	//    negative index returns a negative index in JS.
	const count = orderedSessions.length;
	for (let i = 1; i <= count; i++) {
		const candidate = orderedSessions[(((currentIndex + step * i) % count) + count) % count];
		if (candidate.id !== activeSessionId && candidate.aiTabs?.some(isActionable)) {
			const firstUnreadTab = inScanOrder(candidate.aiTabs).find(isActionable);
			return {
				jumped: true,
				clearedCurrent: currentHasUnread,
				targetSessionId: candidate.id,
				targetTabId: firstUnreadTab?.id !== candidate.activeTabId ? firstUnreadTab?.id : undefined,
			};
		}
	}

	// Nothing actionable elsewhere. Don't silently clear the current session's
	// unread flags - if the user can see an unread badge here, they should be
	// able to find it (it would have been handled by step 1 above when present).
	return {
		jumped: false,
		clearedCurrent: false,
	};
}

/** Forward walk: see {@link findUnreadSessionInDirection}. */
export function findNextUnreadSession(
	orderedSessions: Session[],
	activeSessionId: string,
	isWizardActive?: (tabId: string) => boolean
): GoToNextUnreadResult {
	return findUnreadSessionInDirection(orderedSessions, activeSessionId, 'next', isWizardActive);
}

/** Backward walk: see {@link findUnreadSessionInDirection}. */
export function findPreviousUnreadSession(
	orderedSessions: Session[],
	activeSessionId: string,
	isWizardActive?: (tabId: string) => boolean
): GoToNextUnreadResult {
	return findUnreadSessionInDirection(orderedSessions, activeSessionId, 'previous', isWizardActive);
}
