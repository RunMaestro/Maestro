import { getAgentDisplayName } from '../../agentMetadata';
import { errorText } from '../../serializeError';
import type { ToolType } from '../../types';
import { resolveTabProvider } from '../agents/providerSwap';
import { summarizeLimitations } from './limitations';
import { migrationHoldsTurns, translationSessionTabs, type TranslatableSession } from './session';
import { continueTabWithoutConversion, type SendingMessage } from './plain-text';
import type { TranslationFallback, TranslationReport, TranslationRequest } from './types';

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
 * A send that has to wait: a turn or another migration still owns the context. The owner keeps the
 * message, with its captured settings, and sends it again by itself. Nothing for the user to do.
 */
export class TranslationSendWaitError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'TranslationSendWaitError';
	}
}

/** What a host lends the shared translation gate. */
export interface TranslationSendHost {
	getSession(): TranslatableSession;
	translate(request: TranslationRequest): Promise<TranslationReport>;
	/** Whether a turn still runs on the tab this send is for. */
	isBusy(): Promise<boolean> | boolean;
	/** Write the agent, from its newest copy. */
	update(change: (session: TranslatableSession) => TranslatableSession): Promise<void> | void;
	/** The tab's whole transcript, loaded first when it is elsewhere. Rejects when it cannot be read. */
	readTranscript(tabId: string): Promise<readonly unknown[]>;
	/** Runs a deferred one-tab migration to its end by itself. A host that does not drops it here. */
	finishesDeferred?: boolean;
	/** The message being sent, when the transcript shows it already. */
	sending?: SendingMessage;
	onProgress?(source: ToolType | undefined): void;
	/** Whether a translate error means the host was not reached: nothing is known, so nothing falls back. */
	isUnreachable?(error: unknown): boolean;
	/** Why a conversation went as text, and what could not be told to the provider. For the log. */
	onNote?(note: string): void;
}

/** The provider a tab's waiting conversation came from: its last turn's when several are parked. */
function conversationSource(
	session: TranslatableSession,
	tabId: string,
	provider: ToolType
): ToolType {
	try {
		const source = pendingTranslationSource(session, tabId, provider);
		if (source && source !== 'ambiguous') return source;
	} catch {
		// No native identity to convert from; the tab still names its last provider.
	}
	const [tab] = translationSessionTabs(session, tabId);
	const parked = Object.entries(tab.providerSessions ?? {})
		.filter(([, slot]) => slot?.agentSessionId)
		.map(([id]) => id as ToolType);
	const known = [tab.turnProvider, tab.pendingTranslation, ...parked];
	return known.find((id) => id && id !== provider) ?? session.toolType;
}

/** Ask the host to translate, with a throw as a failed report: every failure has the same way out. */
async function ask(
	host: TranslationSendHost,
	request: TranslationRequest
): Promise<TranslationReport> {
	try {
		return await host.translate(request);
	} catch (error) {
		if (host.isUnreachable?.(error)) throw error;
		return { success: false, error: errorText(error) };
	}
}

/**
 * End a migration that failed or was cut off: finish it when its commit can still land, else undo
 * what it wrote. The service runs one operation per agent at a time, so one that is still running
 * ends first and is then found settled. True when the migration is committed.
 */
export async function settleUnfinishedMigration(host: TranslationSendHost): Promise<boolean> {
	const session = host.getSession();
	const migration = session.providerMigration;
	if (!migration) return false;
	const request = { agentId: session.id, destination: migration.destination };
	const recovered = await ask(host, { ...request, action: 'recover' });
	if (recovered.success && recovered.result?.state === 'committed') return true;
	const undone = await ask(host, { ...request, action: 'rollback' });
	if (!undone.success) host.onNote?.(`A failed conversion was not undone: ${undone.error}`);
	return false;
}

/**
 * Continue a tab on `provider` without a native conversion: `transcript` carries the conversation
 * as plain text, `fresh` sends without it. Only the user picks `fresh`. Returns one line per thing
 * that could not be carried.
 */
export async function continueWithoutConversion(
	host: TranslationSendHost,
	tabId: string,
	provider: ToolType,
	fallback: TranslationFallback,
	options: { chosen?: boolean } = {}
): Promise<string[]> {
	const known = await ask(host, {
		agentId: host.getSession().id,
		tabId,
		destination: provider,
		action: 'knowledge',
	});
	const transcript = fallback === 'transcript' ? await host.readTranscript(tabId) : undefined;
	await host.update((session) =>
		continueTabWithoutConversion(session, {
			tabId,
			from: conversationSource(session, tabId, provider),
			provider,
			transcript,
			sending: host.sending,
			chosen: options.chosen,
			knowledge: known.success ? { files: known.projectKnowledge } : undefined,
		})
	);
	return known.success
		? []
		: [
				`${getAgentDisplayName(provider)} was not told about this project's instructions, memory and skills: ${known.error ?? 'they could not be read'}`,
			];
}

/**
 * Convert the tab's conversation natively. Undefined once it committed, else why it could not run:
 * whatever it wrote is undone by then. Warnings are recorded with the plan and never ask anything.
 */
async function convertForSend(
	host: TranslationSendHost,
	tabId: string,
	provider: ToolType,
	hasNativeSession: () => boolean
): Promise<string | undefined> {
	// The service plans nothing over a migration that failed.
	if (host.getSession().providerMigration?.state === 'failed')
		await settleUnfinishedMigration(host);
	const request = { agentId: host.getSession().id, tabId, destination: provider };
	const { plan, error } = await ask(host, { ...request, action: 'plan' });
	if (plan?.status === 'deferred') throw waitForSourceTurn();
	const blocks = plan?.limitations.filter((limitation) => limitation.severity === 'block') ?? [];
	if (!plan || plan.status === 'blocked' || blocks.length > 0)
		return summarizeLimitations(blocks) || error || 'The conversion could not be planned.';
	const report = await ask(host, {
		...request,
		action: 'apply',
		planId: plan.id,
		acceptLimitations: true,
	});
	const state = report.result?.state;
	if (state === 'deferred') throw waitForSourceTurn();
	if (report.success && (state === 'committed' || state === 'noop'))
		return hasNativeSession() ? undefined : 'The conversion returned no session to resume.';
	// Another tab's deferral can take the agent between the plan and the apply.
	if (deferredTabMigration(host.getSession())) throw waitForSourceTurn();
	if ((await settleUnfinishedMigration(host)) && hasNativeSession()) return undefined;
	return report.error ?? report.result?.error ?? 'The conversion did not commit.';
}

/** A commit that landed and cannot be finished owns the agent: no turn may run beside it. */
function refuseStuckMigration({ providerMigration: migration }: TranslatableSession): void {
	if (!migrationHoldsTurns(migration) || migration?.state === 'deferred') return;
	throw new Error(
		`A provider conversion could be neither finished nor undone${migration?.error ? `: ${migration.error}` : '.'}`
	);
}

const waitForSourceTurn = () =>
	new TranslationSendWaitError(
		'Waiting for the source turn to finish before carrying its context.'
	);

/**
 * The gate every send passes, desktop and headless, before its message is spent: it gives the tab's
 * conversation to `provider` and answers the native session to resume.
 *
 * It asks nothing. The conversation converts natively, or goes as plain text when that cannot run,
 * and the transcript says which. It throws `TranslationSendWaitError` for a send that waits and then
 * goes by itself, and any other error only when the message cannot be sent at all.
 */
export async function prepareTabForSend(
	tabId: string,
	provider: ToolType,
	host: TranslationSendHost
): Promise<string | undefined> {
	const held = host.getSession().providerMigration;
	if (migrationHoldsTurns(held)) {
		const abandoned = held?.state !== 'deferred' || (!!held.tabId && !host.finishesDeferred);
		if (abandoned) {
			await settleUnfinishedMigration(host);
			refuseStuckMigration(host.getSession());
		} else if (migrationHoldsTab(host.getSession(), tabId, provider))
			throw new TranslationSendWaitError('Waiting for a provider conversion to finish.');
	}
	const nativeId = () => {
		const session = host.getSession();
		const [tab] = translationSessionTabs(session, tabId);
		return (
			(provider === resolveTabProvider(tab, session)
				? tab.agentSessionId
				: tab.providerSessions?.[provider]?.agentSessionId) || undefined
		);
	};
	const session = host.getSession();
	let source: ToolType | 'ambiguous' | undefined;
	let blocked: string | undefined;
	try {
		source = pendingTranslationSource(session, tabId, provider);
		if (source === 'ambiguous') blocked = 'Several parked providers hold a conversation.';
	} catch (error) {
		blocked = errorText(error);
	}
	if (!source && !blocked) return nativeId();
	if (await host.isBusy()) throw waitForSourceTurn();
	host.onProgress?.(conversationSource(session, tabId, provider));
	try {
		blocked ??= await convertForSend(host, tabId, provider, () => !!nativeId());
		if (blocked) {
			refuseStuckMigration(host.getSession());
			host.onNote?.(`Carrying the conversation as plain text: ${blocked}`);
			const notices = await continueWithoutConversion(host, tabId, provider, 'transcript');
			for (const notice of notices) host.onNote?.(notice);
		}
		return nativeId();
	} finally {
		host.onProgress?.(undefined);
	}
}
