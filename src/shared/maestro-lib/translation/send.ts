import { getAgentDisplayName } from '../../agentMetadata';
import { truncateAtWordBoundary } from '../../formatters';
import type { ToolType } from '../../types';
import { resolveTabProvider } from '../agents/providerSwap';
import {
	blocksBesideNoConverter,
	boundTranslationHoldReason,
	limitationsNeedingAcceptance,
	summarizeLimitations,
	TRANSLATION_HOLD_REASON_MAX_CHARS,
	translationHasNoConverter,
	translationWarningsAccepted,
} from './limitations';
import { migrationHoldsTurns, translationSessionTabs, type TranslatableSession } from './session';
import type { TranslationReport, TranslationRequest } from './types';

/** The native source for a missing destination slot. Never guess between parked branches. */
export function pendingTranslationSource(
	session: TranslatableSession,
	tabId: string,
	destination: ToolType
): ToolType | 'ambiguous' | undefined {
	const [tab] = translationSessionTabs(session, tabId);
	// The user already chose to continue here without a conversion.
	if (tab.translationDeclinedFor === destination) return undefined;
	if (tab.pendingTranslation && tab.pendingTranslation !== destination) {
		const sourceId =
			tab.pendingTranslation === resolveTabProvider(tab, session)
				? tab.agentSessionId
				: tab.providerSessions?.[tab.pendingTranslation]?.agentSessionId;
		if (!sourceId && tab.state !== 'busy' && !tab.awaitingSessionId)
			throw new Error('Pending translation has no native source identity');
		return tab.pendingTranslation;
	}
	const destinationId =
		destination === resolveTabProvider(tab, session)
			? tab.agentSessionId
			: tab.providerSessions?.[destination]?.agentSessionId;
	if (destinationId) return undefined;
	if (tab.agentSessionId && resolveTabProvider(tab, session) !== destination)
		return resolveTabProvider(tab, session);
	const sources = Object.entries(tab.providerSessions ?? {}).filter(
		([provider, slot]) => provider !== destination && slot?.agentSessionId
	);
	if (sources.length > 1) return 'ambiguous';
	return sources[0]?.[0] as ToolType | undefined;
}

/** A deferred migration of one tab, which waits only on that tab's source turn. */
function deferredTabMigration(
	session: Pick<TranslatableSession, 'providerMigration'>
): string | undefined {
	const state = session.providerMigration;
	return state?.state === 'deferred' && state.tabId ? state.tabId : undefined;
}

/**
 * Whether the agent's provider migration holds a turn on `tabId`.
 *
 * Every migration state holds the whole agent, except a deferred migration of ONE tab: it waits
 * for that tab's source turn alone, so it holds that tab and any other tab that must translate
 * too (an agent runs one migration at a time). A tab with nothing to translate runs. Without
 * `provider` the second question is not asked: a spawn reaches main only after its send passed
 * the translation gate. An unreadable tab is held, never guessed.
 */
export function migrationHoldsTab(
	session: Pick<TranslatableSession, 'providerMigration'>,
	tabId: string | undefined
): boolean;
export function migrationHoldsTab(
	session: TranslatableSession,
	tabId: string | undefined,
	provider: ToolType | undefined
): boolean;
export function migrationHoldsTab(
	session: Pick<TranslatableSession, 'providerMigration'>,
	tabId: string | undefined,
	provider?: ToolType
): boolean {
	if (!migrationHoldsTurns(session.providerMigration)) return false;
	const deferredTabId = deferredTabMigration(session);
	if (!deferredTabId || !tabId || deferredTabId === tabId) return true;
	if (!provider) return false;
	try {
		return pendingTranslationSource(session as TranslatableSession, tabId, provider) !== undefined;
	} catch {
		return true;
	}
}

/**
 * A launch refusal: the owner must keep the message and its captured settings. Its message is
 * stored on the queued item and drawn on its card, so it is bounded here for every refusal.
 */
export class TranslationSendHeldError extends Error {
	constructor(
		message: string,
		readonly deferred = false,
		readonly report?: TranslationReport,
		/** Nothing converts this context, so no review can release it: the user picks a fallback. */
		readonly unsupported = false
	) {
		super(boundTranslationHoldReason(message));
		this.name = 'TranslationSendHeldError';
	}
}

const UNSUPPORTED_HOLD_CHOICE =
	'Choose how this tab continues: carry its transcript as plain text, or start fresh.';

function unsupportedHold(reason: string, report?: TranslationReport): TranslationSendHeldError {
	// The choice is what the user acts on, so a long reason gives way to it.
	const room = TRANSLATION_HOLD_REASON_MAX_CHARS - UNSUPPORTED_HOLD_CHOICE.length - 1;
	return new TranslationSendHeldError(
		`${truncateAtWordBoundary(reason, room)}\n${UNSUPPORTED_HOLD_CHOICE}`,
		false,
		report,
		true
	);
}

export interface TranslationSendHost {
	getSession(): TranslatableSession;
	translate(request: TranslationRequest): Promise<TranslationReport>;
	isBusy(): Promise<boolean> | boolean;
	onProgress?(source: ToolType | undefined): void;
}

/** Shared desktop/runtime gate, before consuming a message or assembling its resume arguments. */
export async function prepareTabForSend(
	tabId: string,
	provider: ToolType,
	host: TranslationSendHost
): Promise<string | undefined> {
	const session = host.getSession();
	const deferredTabId = deferredTabMigration(session);
	if (migrationHoldsTab(session, tabId, provider) && deferredTabId !== tabId)
		// Another tab's deferred migration settles on its own: this send waits for it, no review.
		throw deferredTabId
			? new TranslationSendHeldError(
					'Waiting for another tab to finish its context translation.',
					true
				)
			: new TranslationSendHeldError('Provider translation requires review before sending.');
	const nativeId = () => {
		const current = host.getSession();
		const [tab] = translationSessionTabs(current, tabId);
		return (
			(provider === resolveTabProvider(tab, current)
				? tab.agentSessionId
				: tab.providerSessions?.[provider]?.agentSessionId) || undefined
		);
	};
	// Plain-text context already waits for this provider, so there is nothing left to choose.
	const handedOff = () =>
		translationSessionTabs(host.getSession()).find((tab) => tab.id === tabId)
			?.pendingProviderHandoff?.toProvider === provider;
	let source: ToolType | undefined;
	try {
		const pending = pendingTranslationSource(session, tabId, provider);
		if (pending === 'ambiguous')
			throw new Error('Multiple parked source providers; none can be picked for translation');
		source = pending;
	} catch (error) {
		if (handedOff()) return nativeId();
		throw unsupportedHold(`${error instanceof Error ? error.message : String(error)}.`);
	}
	if (!source) return nativeId();
	if (await host.isBusy())
		throw new TranslationSendHeldError(
			'Waiting for the source turn to finish before translating context.',
			true
		);
	host.onProgress?.(source);
	try {
		const request: TranslationRequest = {
			agentId: session.id,
			tabId,
			destination: provider,
			action: 'plan',
		};
		const preflight = await host.translate(request);
		const plan = preflight.plan;
		if (!preflight.success || !plan)
			throw new TranslationSendHeldError(
				preflight.error ?? 'Translation preflight failed.',
				false,
				preflight
			);
		if (translationHasNoConverter(plan)) {
			if (handedOff()) return nativeId();
			throw unsupportedHold(
				[
					`${getAgentDisplayName(source)} conversations cannot be converted for ${getAgentDisplayName(provider)}.`,
					summarizeLimitations(blocksBesideNoConverter(plan)),
				]
					.filter(Boolean)
					.join('\n'),
				preflight
			);
		}
		if (plan.status === 'deferred')
			throw new TranslationSendHeldError(
				'Waiting for the source turn to finish before translating context.',
				true,
				preflight
			);
		if (
			plan.status === 'blocked' ||
			plan.limitations.some((l) => l.severity === 'block') ||
			!translationWarningsAccepted(plan, host.getSession().providerMigration)
		)
			throw new TranslationSendHeldError(
				`Review context translation before sending this message.\n${summarizeLimitations([
					...plan.limitations.filter((limitation) => limitation.severity === 'block'),
					...limitationsNeedingAcceptance(plan.limitations),
				])}`.trim(),
				false,
				preflight
			);
		const report = await host.translate({
			...request,
			action: 'apply',
			planId: plan.id,
			acceptLimitations: true,
		});
		if (!report.success || report.result?.state !== 'committed')
			throw new TranslationSendHeldError(
				report.error ?? report.result?.error ?? 'Context translation did not commit.',
				report.result?.state === 'deferred',
				report
			);
		const resumed = nativeId();
		if (!resumed)
			throw new TranslationSendHeldError(
				'Context translation returned no native session to resume.',
				false,
				report
			);
		return resumed;
	} finally {
		host.onProgress?.(undefined);
	}
}
