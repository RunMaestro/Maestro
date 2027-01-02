import {
	migrationHoldsTab,
	continueWithoutConversion,
	prepareTabForSend,
	settleUnfinishedMigration,
	type TranslationSendHost,
} from '../../shared/maestro-lib/translation/send';
import type { SendingMessage } from '../../shared/maestro-lib/translation/plain-text';
import { isBridgeTransportError } from '../../shared/bridgeError';
import { notifyToast } from '../stores/notificationStore';
import { probeSessionAiProcesses } from './process';
import { useSessionStore, updateSessionWith } from '../stores/sessionStore';
import { isWebDesktop } from '../utils/runtimeContext';
import { canonicalJson } from '../../shared/canonicalJson';
import { limitationsNeedingAcceptance } from '../../shared/maestro-lib/translation/limitations';
import {
	commitTranslationSession,
	recordTranslationCommit,
	translationSessionTabs,
	migrationHoldsTurns,
} from '../../shared/maestro-lib/translation/session';
import {
	providerOverridesFor,
	resolveTabProvider,
	switchAgentProvider,
} from '../../shared/maestro-lib/agents/providerSwap';
import type {
	TranslationFallback,
	TranslationReport,
	TranslationRequest,
} from '../../shared/maestro-lib/translation/types';
import type { Session, ToolType } from '../types';
import { logger } from '../utils/logger';
import { TRANSCRIPT_NOT_LOADED, withTabTranscript } from './parkedTranscripts';
import { prepareSessionForPersistence } from '../hooks/utils/useDebouncedPersistence';
import { flushSessionPersistenceNow, hasSessionPersistenceFlush } from './sessionPersistenceFlush';

/** One deferred migration per agent (it holds the agent's one `providerMigration`), and its tab. */
const pending = new Map<string, { tabId?: string; completion: Promise<TranslationReport> }>();

/** How often a send asks whether its source turn ended before it gives up on an answer. */
const BUSY_PROBE_ATTEMPTS = 3;

/**
 * Wait until the source turn a deferred migration waits on has ended.
 *
 * A migration of one tab waits on that tab alone: its state and its own process. Waiting on every
 * tab never ended on a busy agent (some tab is nearly always mid-turn), so the migration held
 * that tab's messages for good. A migration of the whole agent waits on every tab and its Auto Run.
 */
async function waitForSourceIdle(agentId: string, tabId?: string): Promise<void> {
	for (;;) {
		const session = useSessionStore.getState().sessions.find((s) => s.id === agentId);
		if (!session) throw new Error('Agent removed while provider migration was deferred');
		const tabs = [...session.aiTabs, ...(session.orphanedThinkingTabs ?? [])];
		if (tabId) {
			const tab = tabs.find((candidate) => candidate.id === tabId);
			if (tab?.state !== 'busy' && !(await probeSessionAiProcesses(agentId, tabId)).targetTabActive)
				return;
		} else {
			const localBusy =
				tabs.some((tab) => tab.state === 'busy') ||
				session.state === 'busy' ||
				session.state === 'connecting';
			const active = await window.maestro.process.getActiveProcesses({
				includeChildProcesses: false,
			});
			const managedBusy = active.some(
				(p) =>
					p.sessionId === `${agentId}-ai` ||
					p.sessionId.startsWith(`${agentId}-ai-`) ||
					p.sessionId.startsWith(`${agentId}-batch-`)
			);
			if (!localBusy && !managedBusy) return;
		}
		await new Promise<void>((resolve) => setTimeout(resolve, 500));
	}
}

/** Run a deferred migration to its end, recorded as the agent's one pending migration. */
function trackDeferred(
	request: TranslationRequest,
	acceptedLimitationCodes: string[]
): Promise<TranslationReport> {
	const completion = finishDeferred(request, acceptedLimitationCodes);
	pending.set(request.agentId, { tabId: request.tabId, completion });
	return completion;
}

/**
 * Inventory retains native ownership of closed tabs without persisting their private transcript twice.
 *
 * Main plans from the stored agent, so the inventory must be on disk before it is asked. It goes
 * through the tracked persistence (`flushSessionPersistenceNow`), never a raw `sessions.setMany`:
 * a send calls this while its dispatch has the tab marked busy and the message out of the queue.
 * A raw write put that runtime state on disk behind the persistence baseline, and the release
 * that followed a held send then read as "unchanged" in the three-way merge: the stored agent
 * kept the tab busy with an empty queue, and the held message was gone from disk.
 */
async function snapshotAgent(agentId: string): Promise<void> {
	const session = useSessionStore.getState().sessions.find((s) => s.id === agentId);
	if (!session) throw new Error('Agent not found');
	const inventory = translationSessionTabs(session).map((tab) => ({
		id: tab.id,
		agentSessionId: tab.agentSessionId,
		providerSessions: tab.providerSessions,
		pendingTranslation: tab.pendingTranslation,
	}));
	updateSessionWith(agentId, (s) => ({ ...s, providerTranslationTabInventory: inventory }));
	const sessions = useSessionStore.getState().sessions;
	if (hasSessionPersistenceFlush()) {
		await flushSessionPersistenceNow(sessions);
		return;
	}
	// No App persistence yet (startup, headless): write the persisted form, runtime state stripped.
	const current = sessions.find((s) => s.id === agentId);
	if (current) await window.maestro.sessions.setMany([prepareSessionForPersistence(current)], []);
}

/**
 * The provider one tab's conversation goes to next: its first waiting message's, or else the tab's
 * own. `maestro-cli tab translate` asks when no provider is named.
 */
export function tabTranslationDestination(session: Session, tabId: string): ToolType {
	const [tab] = translationSessionTabs(session, tabId);
	const waiting = session.executionQueue?.find((item) => item.tabId === tabId);
	return waiting?.turnSettings?.provider ?? (resolveTabProvider(tab, session) as ToolType);
}

/** The stored agent. In a browser the bootstrap copy, which leaves the transcripts out. */
async function readStoredAgent(agentId: string): Promise<any> {
	const stored = isWebDesktop()
		? await window.maestro.sessions.getBootstrap()
		: await window.maestro.sessions.getAll();
	return stored.find((s: any) => s.id === agentId);
}

/** Take up where main left the agent's migration: the reply can arrive before the lifecycle push. */
async function adoptStoredMigration(agentId: string): Promise<void> {
	const stored = await readStoredAgent(agentId);
	if (stored)
		updateSessionWith(agentId, (s) => ({ ...s, providerMigration: stored.providerMigration }));
}

const isCommitted = (report: TranslationReport): boolean =>
	report.success && report.result?.state === 'committed' && !!report.plan;

async function applyReport(agentId: string, report: TranslationReport): Promise<void> {
	if (!isCommitted(report)) return;
	const result = report.result!;
	// The host resolves the destination account, config and binding. Never infer them in the renderer.
	const stored = await readStoredAgent(agentId);
	updateSessionWith(agentId, (s) => {
		// The lifecycle push can reach this renderer before the IPC reply.
		const committed = commitTranslationSession(
			s,
			report.plan!.destination.provider,
			report.plan!.id,
			result.mappings,
			stored && providerOverridesFor(stored, report.plan!.destination.provider).projectKnowledge,
			report.plan!.source.provider,
			report.plan!.tabId,
			report.plan!.deferredTabs
		);
		const updated = recordTranslationCommit(committed, report);
		return {
			...updated,
			customEnvVars: stored?.customEnvVars,
			providerOverrides: stored?.providerOverrides ?? updated.providerOverrides,
			providerTranslationTabInventory: stored?.providerTranslationTabInventory,
			providerMigration: stored?.providerMigration,
			providerTranslationQueuedOrigins: stored?.providerTranslationQueuedOrigins,
		};
	});
}

async function finishDeferred(
	request: TranslationRequest,
	acceptedLimitationCodes: string[]
): Promise<TranslationReport> {
	try {
		await waitForSourceIdle(request.agentId, request.tabId);
		// Allow the final exit/session-id updates in the current event task to settle.
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		await snapshotAgent(request.agentId);
		const preflight = await window.maestro.agents.translateProvider({
			...request,
			action: 'plan',
			planId: undefined,
		});
		if (!preflight.plan) throw new Error(preflight.error ?? 'Deferred preflight unavailable');
		const accepted = new Set(acceptedLimitationCodes);
		if (
			preflight.plan.status === 'blocked' ||
			preflight.plan.limitations.some((l) => l.severity === 'block') ||
			limitationsNeedingAcceptance(preflight.plan.limitations).some(
				(l) => !accepted.has(canonicalJson(l))
			)
		)
			throw new Error(
				'The completed source has new migration limitations. Review its new preflight before applying.'
			);
		if (preflight.plan.status === 'deferred') {
			await new Promise<void>((resolve) => setTimeout(resolve, 500));
			return await finishDeferred(request, acceptedLimitationCodes);
		}
		const report = await window.maestro.agents.translateProvider({
			...request,
			action: 'apply',
			planId: preflight.plan.id,
		});
		if (report.result?.state === 'deferred')
			return await finishDeferred(request, acceptedLimitationCodes);
		await applyReport(request.agentId, report);
		if (!report.success)
			throw new Error(report.error ?? report.result?.error ?? 'Deferred migration failed');
		return report;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		updateSessionWith(request.agentId, (s) => ({
			...s,
			providerMigration: s.providerMigration
				? { ...s.providerMigration, state: 'failed', error: message }
				: undefined,
		}));
		await snapshotAgent(request.agentId);
		return { success: false, error: message };
	} finally {
		pending.delete(request.agentId);
	}
}

/** Edit Agent and update_session_config share this client and the same main/library operation. */
export async function requestProviderTranslation(
	request: TranslationRequest,
	options: { waitForDeferred?: boolean; throwUnreachable?: boolean } = {}
): Promise<TranslationReport> {
	const deferred = pending.get(request.agentId);
	if (request.action === 'apply' && deferred) {
		// Another tab's migration is not this request's to wait on: name it instead of a bare refusal.
		const otherTab =
			deferred.tabId && request.tabId && deferred.tabId !== request.tabId
				? deferred.tabId
				: undefined;
		if (options.waitForDeferred && !otherTab) return deferred.completion;
		return {
			success: false,
			error: otherTab
				? `Tab ${otherTab} is translating its context once its own turn finishes. Translate this tab after it settles.`
				: 'Provider migration is already deferred for this agent',
		};
	}
	try {
		if (['plan', 'apply', 'knowledge'].includes(request.action))
			await snapshotAgent(request.agentId);
		const report = await window.maestro.agents.translateProvider(request);
		await applyReport(request.agentId, report);
		if (
			report.result?.state === 'deferred' &&
			report.plan &&
			(request.acceptLimitations ||
				limitationsNeedingAcceptance(report.plan.limitations).length === 0)
		) {
			const acceptedLimitationCodes = limitationsNeedingAcceptance(report.plan.limitations).map(
				canonicalJson
			);
			updateSessionWith(request.agentId, (s) => ({
				...s,
				providerMigration: {
					operationId: report.plan!.id,
					tabId: request.tabId,
					destination: request.destination,
					state: 'deferred',
					verification: report.plan!.verification,
					acceptLimitations: request.acceptLimitations === true,
					selectedUserResources: request.selectedUserResources,
					projectResourcesIntoRepo: request.projectResourcesIntoRepo,
					acceptedLimitationCodes,
				},
			}));
			// The lifecycle push can have started it already.
			const completion =
				pending.get(request.agentId)?.completion ?? trackDeferred(request, acceptedLimitationCodes);
			if (options.waitForDeferred) return completion;
		}
		return report;
	} catch (error) {
		if (options.throwUnreachable && isBridgeTransportError(error)) throw error;
		return { success: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Switch an agent's provider WITHOUT converting memory or session history.
 *
 * Every tab keeps its transcript. Each tab's provider session is parked under
 * the old provider (switching back resumes it) and its next turn starts a fresh
 * conversation on the new one. Agent-level overrides are parked the same way.
 * Refused while a conversion is in flight for the agent, since that operation
 * owns the provider fields until it settles.
 *
 * Returns one line per piece of state that could not be parked.
 */
export function switchProviderWithoutConversion(agentId: string, destination: ToolType): string[] {
	const session = useSessionStore.getState().sessions.find((s) => s.id === agentId);
	if (!session) throw new Error('Agent not found');
	if (pending.has(agentId) || migrationHoldsTurns(session.providerMigration))
		throw new Error('A provider conversion is in progress for this agent. Wait for it to finish.');
	if (session.toolType === destination) return [];
	let notices: string[] = [];
	updateSessionWith(agentId, (s) => {
		const { agent, unparked } = switchAgentProvider(s, destination);
		notices = unparked.map((item) => item.message);
		// A settled conversion record describes a provider move this switch replaces.
		return { ...agent, providerMigration: undefined };
	});
	return notices;
}

/** What the shared translation rules need from this desktop. */
function translationSendHost(
	agentId: string,
	tabId: string,
	sending?: SendingMessage
): TranslationSendHost {
	const getSession = (): Session => {
		const session = useSessionStore.getState().sessions.find((s) => s.id === agentId);
		if (!session) throw new Error('Agent removed before sending');
		return session;
	};
	return {
		getSession,
		sending,
		finishesDeferred: true,
		translate: async (request) => {
			const report = await requestProviderTranslation(request, { throwUnreachable: true });
			const settles = ['apply', 'recover', 'rollback'].includes(request.action);
			if (settles && !isCommitted(report) && report.result?.state !== 'deferred')
				await adoptStoredMigration(agentId);
			return report;
		},
		isUnreachable: isBridgeTransportError,
		update: (change) => updateSessionWith(agentId, (s) => change(s) as Session),
		readTranscript: async (id) => {
			const whole = await withTabTranscript(getSession(), id);
			if (!whole) throw new Error(TRANSCRIPT_NOT_LOADED);
			return translationSessionTabs(whole, id)[0].logs ?? [];
		},
		// The source turn is this tab's: another tab's turn never touches its transcript.
		isBusy: async () => {
			for (let attempt = 0; attempt < BUSY_PROBE_ATTEMPTS; attempt++) {
				const probe = await probeSessionAiProcesses(agentId, tabId);
				if (!probe.probeFailed) return probe.targetTabActive;
			}
			throw new Error('Cannot verify the source turn has finished');
		},
		onProgress: (source) =>
			updateSessionWith(agentId, (s) => ({
				...s,
				aiTabs: s.aiTabs.map((tab) =>
					tab.id === tabId ? { ...tab, translatingFrom: source } : tab
				),
				orphanedThinkingTabs: s.orphanedThinkingTabs?.map((tab) =>
					tab.id === tabId ? { ...tab, translatingFrom: source } : tab
				),
			})),
		onNote: (note) => logger.info(`[translation] ${note}`, undefined, { agentId, tabId }),
	};
}

/**
 * Continue a tab on `provider` without converting its conversation, because the user asked:
 * `maestro-cli tab translate --continue`. A send makes the same move by itself, always with the
 * transcript, when a conversion cannot run (`prepareTabForSend()`).
 *
 * `transcript` puts the visible conversation, as plain text, ahead of the tab's next message.
 * `fresh` sends without it. Neither touches the source provider's parked session, so switching
 * back resumes it. Both still tell the provider about the project's instructions, memory and
 * skills, which need no converter.
 *
 * Returns one line per thing that could not be carried.
 */
export async function continueWithoutTranslation(
	agentId: string,
	tabId: string,
	provider: ToolType,
	fallback: TranslationFallback
): Promise<string[]> {
	const host = translationSendHost(agentId, tabId);
	/** Asked again before the write: a turn may have started while the project files were read. */
	const assertContinuable = (): void => {
		const session = useSessionStore.getState().sessions.find((s) => s.id === agentId);
		if (!session) throw new Error('Agent not found');
		const tab = [...session.aiTabs, ...(session.orphanedThinkingTabs ?? [])].find(
			(candidate) => candidate.id === tabId
		);
		if (!tab) throw new Error(`Open the tab first: ${tabId} is not an open tab of this agent.`);
		if (migrationHoldsTab(session, tabId))
			throw new Error('A provider conversion is in progress for this tab. Wait for it to finish.');
		if (tab.state === 'busy')
			throw new Error('The tab is mid-turn. Wait for its turn to finish, then choose.');
	};
	assertContinuable();
	return continueWithoutConversion(
		{
			...host,
			update: (change) => {
				assertContinuable();
				return host.update(change);
			},
		},
		tabId,
		provider,
		fallback,
		{ chosen: true }
	);
}

/** Tell the user what a plain provider switch cleared, one toast per line it returned. */
export function notifyProviderSwitchNotices(notices: string[]): void {
	for (const message of notices)
		notifyToast({ color: 'yellow', title: 'Setting not kept on the new provider', message });
}

/** Persisted deferrals survive reload; newly discovered warnings still require review. */
export function resumeDeferredProviderTranslations(sessions: Session[]): void {
	for (const session of sessions) {
		const state = session.providerMigration;
		if (state?.state !== 'deferred' || pending.has(session.id)) continue;
		const request: TranslationRequest = {
			agentId: session.id,
			tabId: state.tabId,
			destination: state.destination,
			action: 'apply',
			acceptLimitations: state.acceptLimitations === true,
			selectedUserResources: state.selectedUserResources,
			projectResourcesIntoRepo: state.projectResourcesIntoRepo,
		};
		// Legacy code/artifact keys cannot prove acceptance of the completed source's exact warning.
		void trackDeferred(request, state.acceptedLimitationCodes ?? []);
	}
}

export { migrationHoldsTurns };

/**
 * Finish or undo the conversions a stopped Maestro left halfway. Once, after the agents load: until
 * then such a conversion holds its agent's queue, so no send would come to settle it.
 */
export function settleInterruptedProviderTranslations(sessions: Session[]): void {
	for (const { id, providerMigration } of sessions) {
		if (!migrationHoldsTurns(providerMigration) || providerMigration?.state === 'deferred')
			continue;
		void settleUnfinishedMigration(translationSendHost(id, providerMigration?.tabId ?? '')).catch(
			(error) =>
				logger.error('[translation] An interrupted conversion was not settled', undefined, error)
		);
	}
}

/**
 * Every desktop send passes the shared gate before it builds its resume arguments. `sending` names
 * the message's own transcript entry, which is there already.
 */
export function prepareProviderTranslationForSend(
	agentId: string,
	tabId: string,
	provider: ToolType,
	sending?: SendingMessage
): Promise<string | undefined> {
	return prepareTabForSend(tabId, provider, translationSendHost(agentId, tabId, sending));
}
