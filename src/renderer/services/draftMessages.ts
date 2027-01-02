/**
 * draftMessages - list, edit, send and delete the unsent drafts sitting in AI
 * tab composers across every agent.
 *
 * One service for both callers: the Draft Messages review modal (Cmd+K ->
 * "Review All Draft Messages") and `maestro-cli drafts`, so the two cannot
 * disagree on what counts as a draft or on what sending one does.
 *
 * What counts as a draft is `hasDraft()` (text, staged images, or Design Mode
 * chips), minus four kinds of composer content that are not a message for the
 * agent: a shell command line or an AI-command request (command mode `shell` /
 * `ai`; sending those in bulk would run commands nobody looked at), one of
 * Maestro's own commands (`/history`, `/wizard`, ...), a tab with an active
 * wizard (its input belongs to the wizard conversation), and a hidden tab.
 *
 * Sending never spawns anything. Each draft becomes the queue item the composer
 * would have built (Design Mode chips expanded, slash commands resolved) and is
 * appended to its agent's execution queue, whose drain starts an idle agent on
 * its next render and a busy one when its turn ends. That is the same path
 * `dispatch --queue` and a queued Design Mode pick take, so the drain's rules
 * (one writer per agent, retry and consult holds) all still apply.
 *
 * Module functions rather than a hook: the CLI listener runs outside React.
 */

import type { AITab, QueuedItem, Session } from '../types';
import type {
	DraftCommandBody,
	DraftCommandResult,
	DraftMessageSummary,
} from '../../shared/draftCommands';
import { useSessionStore, updateAiTab, updateSessionWith } from '../stores/sessionStore';
import type { StationAttachmentRequest } from '../../shared/stationChatAttachments';
import { formatFileMention } from '../../shared/mentionPatterns';
import { errorText } from '../../shared/serializeError';
import { requestFileTreeRefresh } from '../utils/fileTreeRefresh';
import { hasPendingRetry } from '../stores/retryStore';
import { useComposerInputStore } from '../stores/composerInputStore';
import { clearLiveDraft, setLiveDraft } from '../utils/liveDraftStore';
import { getDraftText, getTabDisplayName, hasActiveWizard, hasDraft } from '../utils/tabHelpers';
import { isAiTabHidden } from '../utils/unifiedTabOrderUtils';
import {
	normalizeComposerCommandMode,
	stripShellCommandEscape,
	type ComposerCommandMode,
} from '../utils/shellCommandInput';
import { parseMaestroBuiltinCommand } from '../../shared/maestroBuiltinCommands';
import { expandDesignPicks } from '../utils/designModePicker';
import { buildQueuedMessageItem, matchQueuedSlashCommand } from './queuedPrompt';
import { handQueuedItemToHost } from './hostedQueuedTurn';

/** What a bulk send or delete did. */
export interface DraftActionOutcome {
	/** The drafts acted on, as they were just before. */
	drafts: DraftMessageSummary[];
	/** Requested tab ids with no sendable draft; nothing was done for them. */
	missing: string[];
}

/**
 * The command mode of a tab's draft. The tab the composer is drafting for keeps
 * its mode in the composer store (written back to the tab only on a flush), so
 * that copy wins for it, as `getDraftText` prefers the live text.
 */
function draftCommandMode(tab: AITab): ComposerCommandMode {
	const composer = useComposerInputStore.getState();
	return composer.aiValueTabId === tab.id
		? composer.aiCommandMode
		: normalizeComposerCommandMode(tab.commandMode);
}

/** The draft's text as a send reads it: `\!foo` is the composer's escape for a literal `!foo`. */
function draftMessageText(tab: AITab): string {
	return stripShellCommandEscape(getDraftText(tab));
}

/** Whether a tab holds a draft this service lists and sends. See the module comment. */
export function isSendableDraft(session: Session, tab: AITab): boolean {
	return (
		!isAiTabHidden(tab) &&
		!hasActiveWizard(tab) &&
		draftCommandMode(tab) === 'off' &&
		hasDraft(tab) &&
		parseMaestroBuiltinCommand(draftMessageText(tab), session.toolType) === null
	);
}

function toDraftSummary(session: Session, tab: AITab): DraftMessageSummary {
	return {
		agentId: session.id,
		agentName: session.name,
		tabId: tab.id,
		tabName: getTabDisplayName(tab, session.agentSessionId),
		text: getDraftText(tab),
		imageCount: tab.stagedImages?.length ?? 0,
		designPickCount: tab.stagedDesignPicks?.length ?? 0,
		waits:
			session.state === 'busy' ||
			tab.state === 'busy' ||
			(session.executionQueue?.length ?? 0) > 0 ||
			hasPendingRetry(session.id, tab.id),
	};
}

/**
 * Every sendable draft in `sessions`, in agent order and then tab order.
 * Optionally scoped to one agent.
 */
export function collectDraftMessages(
	sessions: readonly Session[],
	sessionId?: string
): DraftMessageSummary[] {
	const drafts: DraftMessageSummary[] = [];
	for (const session of sessions) {
		if (sessionId && session.id !== sessionId) continue;
		for (const tab of session.aiTabs ?? []) {
			if (isSendableDraft(session, tab)) drafts.push(toDraftSummary(session, tab));
		}
	}
	return drafts;
}

/** The live agent and tab holding a sendable draft in `tabId`, or null. */
function findDraft(tabId: string, sessionId?: string): { session: Session; tab: AITab } | null {
	for (const session of useSessionStore.getState().sessions) {
		if (sessionId && session.id !== sessionId) continue;
		const tab = session.aiTabs?.find((t) => t.id === tabId);
		if (tab) return isSendableDraft(session, tab) ? { session, tab } : null;
	}
	return null;
}

/**
 * Replace a tab's draft text. The tab the composer is drafting for is written
 * through the composer store, or the textarea would keep showing (and later
 * flush back) the old text; any other tab's stale live-draft entry is dropped
 * so its persisted `inputValue` is what `getDraftText` reads.
 */
function writeDraftText(sessionId: string, tabId: string, text: string): void {
	const composer = useComposerInputStore.getState();
	if (composer.aiValueTabId === tabId) {
		composer.setAiValue(text);
		setLiveDraft(tabId, text);
	} else {
		clearLiveDraft(tabId);
	}
	updateAiTab(sessionId, tabId, (t) => (t.inputValue === text ? t : { ...t, inputValue: text }));
}

/**
 * Empty a tab's composer: text, staged images, and the Design Mode chips the
 * draft was read with (a chip staged since then is a newer draft and stays).
 */
function clearDraft(sessionId: string, tab: AITab): void {
	writeDraftText(sessionId, tab.id, '');
	const sentPickIds = new Set((tab.stagedDesignPicks ?? []).map((p) => p.id));
	updateAiTab(sessionId, tab.id, (t) => ({
		...t,
		stagedImages: [],
		stagedDesignPicks: (t.stagedDesignPicks ?? []).filter((p) => !sentPickIds.has(p.id)),
	}));
}

/**
 * The queue item a draft becomes, exactly as the composer builds it on Enter. A
 * draft that is one of the user's slash commands is queued as that command,
 * WITHOUT its attachments: a command cannot carry any, so the composer leaves
 * them staged and so does {@link sendDraftMessages}. Otherwise Design Mode chips
 * are expanded around the typed text (their screenshots after the staged
 * images, their page text kept out of `@mention` planning).
 */
function buildDraftQueueItem(session: Session, tab: AITab, byPerson: boolean): QueuedItem {
	const typedText = draftMessageText(tab);
	const typed = byPerson ? typedText : undefined;
	const slashCommand = matchQueuedSlashCommand(session, typedText);
	if (slashCommand) {
		return {
			...buildQueuedMessageItem({ session, tab, text: typedText, typed, slashCommand: true }),
			commandDescription: slashCommand.description,
		};
	}
	const stagedImages = tab.stagedImages ?? [];
	const picks = tab.stagedDesignPicks ?? [];
	if (picks.length > 0) {
		const expanded = expandDesignPicks(picks, typedText);
		return buildQueuedMessageItem({
			session,
			tab,
			text: expanded.text,
			typed,
			images: [...stagedImages, ...expanded.images],
			designPickPageText: expanded.pageText,
		});
	}
	return buildQueuedMessageItem({ session, tab, text: typedText, typed, images: stagedImages });
}

/** Up-arrow recall with `texts` added, by the composer's rules: trimmed, no blanks, no immediate repeat. */
function withRecall(history: readonly string[] | undefined, texts: readonly string[]): string[] {
	const next = [...(history ?? [])];
	for (const text of texts.map((t) => t.trim())) {
		if (text && next[next.length - 1] !== text) next.push(text);
	}
	return next.slice(-50);
}

/**
 * Resolve tab ids to live drafts, reading the store at action time rather than
 * from whatever snapshot the caller rendered. `sessionId` scopes the lookup.
 */
function resolveDrafts(
	tabIds: readonly string[],
	sessionId?: string
): { found: { session: Session; tab: AITab }[]; missing: string[] } {
	const found: { session: Session; tab: AITab }[] = [];
	const missing: string[] = [];
	for (const tabId of new Set(tabIds)) {
		const draft = findDraft(tabId, sessionId);
		if (draft) found.push(draft);
		else missing.push(tabId);
	}
	return { found, missing };
}

/**
 * Send the drafts in `tabIds`: queue each as its composer would have, then
 * empty the composer. A slash command takes only its text, so anything staged
 * beside it stays. A tab with no sendable draft is reported in `missing`.
 */
export function sendDraftMessages(
	tabIds: readonly string[],
	sessionId?: string,
	/** The person sends them. A script sending an unsent draft says nothing in their name. */
	byPerson = false
): DraftActionOutcome {
	const { found: candidates, missing } = resolveDrafts(tabIds, sessionId);
	const found = candidates.filter(({ tab }) => {
		if (!isStationAttachmentPending(tab.id)) return true;
		missing.push(tab.id);
		return false;
	});
	const itemsBySession = new Map<string, QueuedItem[]>();
	const typedBySession = new Map<string, string[]>();
	const commandTabIds = new Set<string>();
	for (const { session, tab } of found) {
		const items = itemsBySession.get(session.id) ?? [];
		const item = buildDraftQueueItem(session, tab, byPerson);
		if (item.type === 'command') commandTabIds.add(tab.id);
		items.push(item);
		itemsBySession.set(session.id, items);
		typedBySession.set(session.id, [
			...(typedBySession.get(session.id) ?? []),
			draftMessageText(tab),
		]);
	}
	for (const [id, items] of itemsBySession) {
		updateSessionWith(id, (s) => ({
			...s,
			executionQueue: [...(s.executionQueue ?? []), ...items],
			aiCommandHistory: withRecall(s.aiCommandHistory, typedBySession.get(id) ?? []),
		}));
		// A hosted agent's host runs its turns: each item goes there at once, as the
		// composer's send and `enqueuePromptForTab` do (a no-op for a local agent).
		for (const item of items) handQueuedItemToHost(id, item.id);
	}
	const drafts = found.map(({ session, tab }) => toDraftSummary(session, tab));
	for (const { session, tab } of found) {
		if (commandTabIds.has(tab.id)) writeDraftText(session.id, tab.id, '');
		else clearDraft(session.id, tab);
	}
	return { drafts, missing };
}

/** Discard the drafts in `tabIds`: text, staged images and Design Mode chips. */
export function deleteDraftMessages(
	tabIds: readonly string[],
	sessionId?: string
): DraftActionOutcome {
	const { found, missing } = resolveDrafts(tabIds, sessionId);
	const drafts = found.map(({ session, tab }) => toDraftSummary(session, tab));
	for (const { session, tab } of found) clearDraft(session.id, tab);
	return { drafts, missing };
}

/**
 * Replace the text of the draft in `tabId`, leaving its staged images and chips
 * alone. Returns the draft as it now is, or null when the tab holds no
 * sendable draft. Emptying the text of a text-only draft leaves no draft.
 */
export function editDraftMessage(
	tabId: string,
	text: string,
	sessionId?: string
): DraftMessageSummary | null {
	const draft = findDraft(tabId, sessionId);
	if (!draft) return null;
	writeDraftText(draft.session.id, tabId, text);
	const session = useSessionStore.getState().sessions.find((s) => s.id === draft.session.id);
	const tab = session?.aiTabs.find((t) => t.id === tabId);
	return session && tab ? toDraftSummary(session, tab) : null;
}

/**
 * Answer a `maestro-cli drafts` verb, through the same functions the modal
 * calls. Synchronous, like the snooze bridge: every verb is a store read or
 * write, and the IPC reply has a timeout on the other side.
 */
export function runRemoteDraftCommand(request: DraftCommandBody): DraftCommandResult {
	const { action, sessionId } = request;
	const scopedDrafts = () => collectDraftMessages(useSessionStore.getState().sessions, sessionId);

	switch (action) {
		case 'list':
			return { success: true, drafts: scopedDrafts() };

		case 'edit': {
			const tabId = request.tabIds?.[0];
			if (!tabId || request.text === undefined) {
				return { success: false, error: 'draft edit requires a tab id and the new text' };
			}
			const draft = editDraftMessage(tabId, request.text, sessionId);
			if (!draft) return { success: false, error: `No draft in tab ${tabId}` };
			return { success: true, drafts: [draft] };
		}

		case 'send':
		case 'delete': {
			// "Everything" is only ever an explicit `all`; an empty id list is nothing.
			const tabIds = request.all ? scopedDrafts().map((d) => d.tabId) : (request.tabIds ?? []);
			if (tabIds.length === 0 && !request.all) {
				return { success: false, error: `draft ${action} requires tab ids or all` };
			}
			const outcome =
				action === 'send'
					? sendDraftMessages(tabIds, sessionId)
					: deleteDraftMessages(tabIds, sessionId);
			return {
				success: true,
				drafts: outcome.drafts,
				...(outcome.missing.length > 0 ? { missing: outcome.missing } : {}),
			};
		}
	}
}

const pendingStationAttachments = new Set<string>();

export function isStationAttachmentPending(tabId: string): boolean {
	return pendingStationAttachments.has(tabId);
}

/** Drop and CLI attach use the same upload and amend only the original draft. */
export async function attachStationFilesToDraft(
	request: StationAttachmentRequest
): Promise<DraftCommandResult> {
	const findTab = () =>
		useSessionStore
			.getState()
			.sessions.find(({ id }) => id === request.sessionId)
			?.aiTabs.find(({ id }) => id === request.tabId);
	const acceptsAttachments = (tab: AITab | undefined): tab is AITab =>
		!!tab && !isAiTabHidden(tab) && !hasActiveWizard(tab) && draftCommandMode(tab) === 'off';

	if (!acceptsAttachments(findTab())) {
		return { success: false, error: 'Open an AI chat tab before attaching files.' };
	}
	if (isStationAttachmentPending(request.tabId)) {
		return {
			success: false,
			error: 'Wait for the current attachment upload before adding more files.',
		};
	}
	pendingStationAttachments.add(request.tabId);
	try {
		const attachment = await window.maestro.attachments.uploadToStation(request);
		if (attachment.paths.length > 0) {
			if (attachment.placement === 'project') requestFileTreeRefresh(request.sessionId);
			const tab = findTab();
			if (!acceptsAttachments(tab)) {
				return {
					success: false,
					attachment,
					error: 'Files copied, but the original chat no longer accepts attachments.',
				};
			}
			const text = getDraftText(tab);
			const mentions = attachment.paths.map(formatFileMention).join(' ');
			const separator = text && !/\s$/.test(text) ? ' ' : '';
			writeDraftText(request.sessionId, request.tabId, `${text}${separator}${mentions} `);
		}
		return {
			success: attachment.errors.length === 0,
			attachment,
			...(attachment.errors.length ? { error: attachment.errors.join('\n') } : {}),
		};
	} catch (error) {
		return { success: false, error: errorText(error) };
	} finally {
		pendingStationAttachments.delete(request.tabId);
	}
}
