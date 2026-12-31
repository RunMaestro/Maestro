import { getAgentDisplayName } from '../../agentMetadata';
import { formatCountNoun } from '../../formatters';
import { buildInjectedContext, type ContextInjectionResult } from '../../injectedContext';
import type { ToolType } from '../../types';
import { generateUUID } from '../../uuid';
import type { LogEntryRecord } from '../store/transcript';
import {
	mapAgentAiTabs,
	projectKnowledgePatch,
	translationSessionTabs,
	type TranslatableSession,
	type TranslationTab,
} from './session';
import type { ProjectKnowledge } from './types';

/** The message a send carries. A desktop shows it in the transcript before the send runs. */
export interface SendingMessage {
	/** Its transcript entry. */
	entryId?: string;
	/** Its queued item, which the transcript entry of a queued message names. */
	queuedItemId?: string;
}

/** The line that opens a conversation handed from one provider to another as plain text. */
export function providerHandoffHeader(fromProvider: ToolType, toProvider: ToolType): string {
	return `[Conversation handoff from ${getAgentDisplayName(fromProvider)} to ${getAgentDisplayName(toProvider)}. Continue seamlessly from the prior turns below.]`;
}

function isSending(entry: LogEntryRecord, sending: SendingMessage | undefined): boolean {
	return Boolean(
		sending &&
		((sending.entryId && entry.id === sending.entryId) ||
			(sending.queuedItemId && entry.queuedItemId === sending.queuedItemId))
	);
}

/** The one line the user sees, naming whatever did not fit. */
function carriedAsTextLine(from: ToolType, carried: ContextInjectionResult | undefined): string {
	const source = getAgentDisplayName(from);
	if (!carried) return `No earlier conversation in this tab to carry over from ${source}`;
	const left = [
		carried.omittedForBudget > 0 &&
			`${formatCountNoun(carried.omittedForBudget, 'earlier entry', 'earlier entries')} did not fit`,
		carried.newestCut && 'the newest entry was cut to fit',
		carried.omittedImages > 0 && `${formatCountNoun(carried.omittedImages, 'image')} left out`,
	].filter(Boolean);
	return `Conversation carried over from ${source} as plain text${left.length ? ` (${left.join(', ')})` : ''}`;
}

/** Whether the transcript already says this carry, with no reply since: a send that failed and ran again. */
function alreadyMarked(logs: readonly LogEntryRecord[], from: ToolType, to: ToolType): boolean {
	for (let i = logs.length - 1; i >= 0; i--) {
		const { source, contextTranslation: marker } = logs[i];
		if (source === 'ai' || source === 'stdout') return false;
		if (marker)
			return (
				'asText' in marker && marker.source.provider === from && marker.destination.provider === to
			);
	}
	return false;
}

function withCarriedLine(
	tab: TranslationTab,
	/** The whole transcript: a parked tab's own `logs` hold only what came since. */
	transcript: readonly LogEntryRecord[],
	from: ToolType,
	to: ToolType,
	carried: ContextInjectionResult | undefined,
	sending: SendingMessage | undefined
): unknown[] {
	const logs = (tab.logs ?? []) as LogEntryRecord[];
	if (alreadyMarked(transcript, from, to)) return logs;
	const line: LogEntryRecord = {
		id: generateUUID(),
		timestamp: Date.now(),
		source: 'system',
		text: carriedAsTextLine(from, carried),
		contextTranslation: { asText: true, source: { provider: from }, destination: { provider: to } },
	};
	// The conversation came before the message that needed it.
	const at = logs.findIndex((entry) => isSending(entry, sending));
	return at === -1 ? [...logs, line] : [...logs.slice(0, at), line, ...logs.slice(at)];
}

/**
 * The agent with one tab continuing on `provider` without a native conversion.
 *
 * With `transcript` the visible conversation waits on the tab as plain text
 * (`pendingProviderHandoff`) and goes ahead of its next message; without it the tab starts fresh.
 * The source provider's session stays parked either way, so switching back resumes it.
 */
export function continueTabWithoutConversion<T extends TranslatableSession>(
	session: T,
	options: {
		tabId: string;
		from: ToolType;
		provider: ToolType;
		/** The tab's whole transcript. */
		transcript?: readonly unknown[];
		/** Left out of the text: it is the message the text goes ahead of. */
		sending?: SendingMessage;
		/** The user chose this, so no later send converts the tab for this provider. */
		chosen?: boolean;
		/** The project files the provider does not load by itself; absent leaves what is known. */
		knowledge?: { files: ProjectKnowledge | undefined };
	}
): T {
	const { tabId, from, provider, sending } = options;
	const [tab] = translationSessionTabs(session, tabId);
	const rows = options.transcript as readonly LogEntryRecord[] | undefined;
	const wasGrok =
		from === 'grok' ||
		!!tab.providerSessions?.grok?.agentSessionId ||
		!!rows?.some((entry) => entry.turnProvider === 'grok');
	const carried =
		rows &&
		buildInjectedContext(
			rows.filter((entry) => !isSending(entry, sending)),
			{
				header: providerHandoffHeader(from, provider),
				// Any Grok turn in the transcript keeps the redaction its export has.
				sourceAgentType: wasGrok ? 'grok' : from,
				target: session,
				targetTab: tab,
				targetProvider: provider,
			}
		);
	const settle = (candidate: TranslationTab): TranslationTab => {
		if (candidate.id !== tabId) return candidate;
		// Text that already waits for this provider is never dropped for an empty transcript.
		const waiting =
			rows && candidate.pendingProviderHandoff?.toProvider === provider
				? candidate.pendingProviderHandoff
				: undefined;
		const handoff = carried
			? { fromProvider: from, toProvider: provider, context: carried.text }
			: waiting;
		return {
			...candidate,
			pendingTranslation: undefined,
			pendingProviderHandoff: handoff,
			...(options.chosen && { translationDeclinedFor: provider }),
			...(rows &&
				(carried || !waiting) && {
					logs: withCarriedLine(candidate, rows, from, provider, carried, sending),
				}),
		};
	};
	return {
		...session,
		...(options.knowledge && projectKnowledgePatch(session, provider, options.knowledge.files)),
		...mapAgentAiTabs(session, settle),
	};
}

/** The plain text that waits on a tab for `provider`, for a turn whose prompt carries it. */
export function waitingHandoffText(
	tab: Pick<TranslationTab, 'pendingProviderHandoff'> | undefined,
	provider: string
): string | undefined {
	const handoff = tab?.pendingProviderHandoff;
	return handoff?.toProvider === provider ? handoff.context : undefined;
}

/** The tab once `provider` answered a prompt that carried its waiting text. */
export function withoutSpentHandoff<T extends object>(tab: T, provider: string): T {
	const handoff = (tab as Pick<TranslationTab, 'pendingProviderHandoff'>).pendingProviderHandoff;
	return handoff?.toProvider === provider ? { ...tab, pendingProviderHandoff: undefined } : tab;
}
