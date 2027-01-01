/**
 * authOutageStore - one re-authentication prompt per PROVIDER, not per agent.
 *
 * Credentials are shared: thirty agents backed by `claude-code` all read one
 * credential store, so an expired token fails all thirty within seconds of each
 * other (plus every Cue pipeline they own). Reporting each failure on its own
 * would bury the user in thirty identical dialogs describing one problem with
 * one fix.
 *
 * This store collapses them. The first blocked agent on a provider opens the
 * prompt; every later one joins the same outage, which is what lets the modal
 * say "31 agents are blocked" instead of appearing 31 times. That roster is not
 * cosmetic - it is the work list for the resume below.
 *
 * On a successful login the outage RESOLVES, and resolving replays the turn each
 * blocked agent died on. Their queued messages were never burned (the execution
 * queue is held while a session is in the error state), so replaying the failed
 * turn lets the ordinary exit-to-dequeue chain drain everything that piled up
 * behind it. The user re-authenticates once and the board picks up where it
 * stopped, with nothing to hunt down by hand.
 */

import { create } from 'zustand';

import { providerAuthKey, type ProviderAuthKey } from '../../shared/providerAuthIdentity';
import { pairedStationRemoteIdOf } from '../../shared/executionTarget';
import { logger } from '../utils/logger';
import { useSessionStore, selectSessionById } from './sessionStore';
import { useAgentStore } from './agentStore';
import { replayAfterAuth, retryStartupOutagesNow } from './retryStore';
import type { AITab, Session, ToolType } from '../types';
import type { ReauthHost } from './modalStore';
import { projectTabProvider, resolveTurnProvider } from '../utils/providerTabSessions';
import { isValidAgentId } from '../../shared/agentIds';
import { getProviderProfileConfig, resolveAgentAccountKey } from '../../shared/providerProfiles';
import { getHomeDir } from '../utils/homeDir';

// ============================================================================
// Types
// ============================================================================

/** One agent stopped by the outage, and the turns it lost. */
export interface BlockedAgent {
	sessionId: string;
	/**
	 * Tabs whose turn died on this outage, captured AT FAILURE TIME.
	 *
	 * Deliberately not re-derived from `tab.agentError` when the user resumes:
	 * several recovery paths clear the error the moment the user acts on it, so
	 * by resume time the evidence of what failed is gone and nothing would be
	 * replayed. Empty for a Cue pipeline failure, which owns no AI tab.
	 */
	tabIds: string[];
	/**
	 * Set for an agent that lives only on a Federation host: what the login needs to run there.
	 * There is no record here to clear or replay, so resume leaves it to the host.
	 */
	hostAgent?: ReauthHost;
	/**
	 * Epoch ms of this agent's latest rejection. Absent while only a login the
	 * user started holds it. An outage outlives its first failure, so its
	 * `startedAt` cannot tell an agent's old rejection from a newer one that
	 * joined; an account switch has to know which one it repaired.
	 */
	lastFailureAt?: number;
}

export interface AuthOutage {
	/** Identity of the credential store every agent below authenticates against. */
	providerKey: ProviderAuthKey;
	/** Agent id (e.g. `claude-code`) whose credentials expired. */
	toolType: string;
	/** Login configuration captured from the failed tab, independent of later switches. */
	host?: ReauthHost;
	/** Remote (SSH, or a paired station) whose credentials expired, when the agents run there. */
	sshRemoteId?: string;
	/** The provider's own error text from the first failure. */
	message: string;
	/** Epoch ms of the first failure in this outage. */
	startedAt: number;
	/**
	 * Every agent known to be blocked, in the order they failed. The first entry
	 * is the one that raised the prompt.
	 */
	blocked: BlockedAgent[];
	/** True once any blocked agent was a Cue pipeline run, not a chat turn. */
	fromPipeline: boolean;
	/**
	 * Who raised this prompt.
	 *
	 * `'failure'` is the credentials-expired path: agents are stopped, their
	 * queues are held, and the dialog is a recovery flow. `'user'` is a login the
	 * user asked for from the command palette with nothing broken - same shell,
	 * same resume machinery, but the copy must not claim agents are blocked.
	 *
	 * Upgrades to `'failure'` and never back: a real failure joining a
	 * user-started login does block agents, and its roster has to be described
	 * honestly.
	 */
	initiatedBy: 'failure' | 'user';
}

interface AuthOutageState {
	/** Active outages, keyed by {@link ProviderAuthKey}. */
	outages: Record<ProviderAuthKey, AuthOutage>;
	setOutage: (key: ProviderAuthKey, outage: AuthOutage | null) => void;
}

export const useAuthOutageStore = create<AuthOutageState>((set) => ({
	outages: {},
	setOutage: (key, outage) =>
		set((state) => {
			const next = { ...state.outages };
			if (outage) next[key] = outage;
			else delete next[key];
			return { outages: next };
		}),
}));

/** Stagger between resumed agents. See {@link resolveAuthOutage}. */
const RESUME_STAGGER_MS = 250;

// ============================================================================
// Selectors
// ============================================================================

export const selectAuthOutage =
	(key: ProviderAuthKey | null | undefined) => (s: AuthOutageState) =>
		key ? (s.outages[key] ?? null) : null;

/** The fields that say which machine holds an agent's credentials. */
type CredentialHostFields = Pick<Session, 'sshRemoteId' | 'sessionSshRemoteConfig' | 'liftedTo'>;

/**
 * The remote whose credential store an agent uses, or undefined for this computer. An agent on a
 * paired station carries no SSH config, so its station is asked first: read as local, its failure
 * would join the outage of this computer's own agents.
 */
function credentialRemoteId(session: CredentialHostFields): string | undefined {
	const remoteId =
		pairedStationRemoteIdOf(session) ??
		(session.sessionSshRemoteConfig?.enabled
			? session.sessionSshRemoteConfig.remoteId
			: session.sshRemoteId);
	return remoteId ?? undefined;
}

/**
 * Resolve the credential store an agent authenticates against.
 *
 * Reads the SSH remote off the session rather than the error payload: the
 * session is the authority on where the agent actually runs, and an agent that
 * failed locally must not be grouped with one that failed on a remote host.
 */
export function providerKeyForSession(
	session: Pick<Session, 'toolType' | 'customEnvVars'> & CredentialHostFields
): ProviderAuthKey {
	const config = getProviderProfileConfig(session.toolType);
	const explicitAccount = config && session.customEnvVars?.[config.envVar]?.trim();
	const accountKey = explicitAccount
		? resolveAgentAccountKey(session.toolType, session.customEnvVars ?? {}, getHomeDir())
		: undefined;
	return providerAuthKey(session.toolType, credentialRemoteId(session), accountKey);
}

/** A tab by id, wherever it lives: a failure can land after its tab closed. */
function findAuthTab(session: Session, tabId: string | undefined): AITab | undefined {
	if (!tabId) return undefined;
	return (
		session.aiTabs.find((candidate) => candidate.id === tabId) ??
		session.closedTabHistory?.find((entry) => entry.tab.id === tabId)?.tab ??
		session.orphanedThinkingTabs?.find((candidate) => candidate.id === tabId)
	);
}

/**
 * The agent as a login for one tab sees it: the provider that tab is set to run
 * on, with that provider's own binary and account variables. Without a tab it is
 * the agent on its default provider.
 *
 * Follows the tab's SELECTED provider, not `turnProvider`: the stamp of the last
 * turn outlives a switch, so it would name a provider the tab has left.
 */
export function authHostForTab(session: Session, tabId?: string): Session {
	return projectTabProvider(session, findAuthTab(session, tabId)).agent;
}

/**
 * Whether two agents sign in with the same account: the same credential host and the same account
 * directory. An agent that names no directory uses the default one, which this cannot match to an
 * agent that names that directory in full; such a pair reads as two accounts.
 */
export function sharesProviderAccount(a: Session, b: Session): boolean {
	return (
		providerKeyForSession(a) === providerKeyForSession(b) &&
		resolveAgentAccountKey(a.toolType, a.customEnvVars, undefined) ===
			resolveAgentAccountKey(b.toolType, b.customEnvVars, undefined)
	);
}

// ============================================================================
// Public API
// ============================================================================

export interface ReportAuthFailureParams {
	sessionId: string;
	/** The provider's own error text. Only the first failure's text is kept. */
	message: string;
	/**
	 * The tab whose turn died, when one did. Recorded now because it is what
	 * gets replayed later, and the error state it could be derived from is
	 * cleared as soon as the user acts on the prompt.
	 */
	tabId?: string;
	/** Captured launch owner, including failures whose tab has already closed. */
	provider?: ToolType;
	/** True when a Cue pipeline run hit this rather than an interactive turn. */
	fromPipeline?: boolean;
	/** The failed agent, when it lives only on a Federation host (see `BlockedAgent.hostAgent`). */
	hostAgent?: ReauthHost;
	/**
	 * True when the user acts on a failure that was shown before, rather than a turn failing now.
	 * The agent keeps the time of its latest rejection, which an account switch compares.
	 */
	shownBefore?: boolean;
}

/** Merge a newly blocked tab into an agent roster, without duplicating either. */
function withBlockedTab(
	blocked: BlockedAgent[],
	sessionId: string,
	tabId?: string,
	hostAgent?: ReauthHost
): BlockedAgent[] {
	const existing = blocked.find((b) => b.sessionId === sessionId);
	if (!existing) {
		return [
			...blocked,
			{ sessionId, tabIds: tabId ? [tabId] : [], ...(hostAgent ? { hostAgent } : {}) },
		];
	}
	if (!tabId || existing.tabIds.includes(tabId)) return blocked;
	// A second tab of the same agent failed on the same outage: both are
	// replayed, since each lost its own turn.
	return blocked.map((b) =>
		b.sessionId === sessionId ? { ...b, tabIds: [...b.tabIds, tabId] } : b
	);
}

/** Add a rejection to the roster: the tab it cost, and when the agent was last rejected. */
function withFailure(
	blocked: BlockedAgent[],
	sessionId: string,
	tabId: string | undefined,
	failedAt: number,
	{ hostAgent, shownBefore }: Pick<ReportAuthFailureParams, 'hostAgent' | 'shownBefore'>
): BlockedAgent[] {
	return withBlockedTab(blocked, sessionId, tabId, hostAgent).map((b) =>
		b.sessionId === sessionId
			? { ...b, lastFailureAt: (shownBefore && b.lastFailureAt) || failedAt }
			: b
	);
}

/**
 * Record that an agent is blocked on expired credentials.
 *
 * @returns true when this call OPENED a new outage (the caller should show the
 *   prompt), false when it joined an outage that is already on screen. Returns
 *   false for an unknown session - there is nothing to resume and no provider
 *   to name.
 */
export function reportAuthFailure({
	sessionId,
	message,
	tabId,
	provider,
	fromPipeline,
	hostAgent,
	shownBefore,
}: ReportAuthFailureParams): { opened: boolean; providerKey: ProviderAuthKey | null } {
	const local = hostAgent ? undefined : selectSessionById(sessionId)(useSessionStore.getState());
	const session = hostAgent ?? local;
	if (!session) {
		logger.warn('[auth-outage] Ignoring auth failure for unknown agent', undefined, { sessionId });
		return { opened: false, providerKey: null };
	}

	// A hosted agent's tabs are on its host, so its own provider is the one that failed.
	const tab = local && findAuthTab(local, tabId);
	const errorProvider =
		tab?.agentError?.agentId ??
		(local?.agentErrorTabId === tabId ? local?.agentError?.agentId : undefined);
	const failedProvider =
		provider ??
		(fromPipeline || !local
			? session.toolType
			: errorProvider && isValidAgentId(errorProvider)
				? errorProvider
				: resolveTurnProvider(tab, local));
	const host = projectTabProvider(session, tab, failedProvider).agent;
	const key = providerKeyForSession(host);
	const existing = useAuthOutageStore.getState().outages[key];
	const now = Date.now();
	// The old error can be shown again after the agent moved to another account, whose outage
	// does not hold it yet: the rejection is still the one the account it left gave.
	const failedAt = (shownBefore && latestAuthRejection(sessionId, session.toolType)) || now;

	if (existing) {
		// Already prompting for this provider. Joining is not a no-op: this agent
		// has to be on the roster or its queued work is never resumed.
		const blocked = withFailure(existing.blocked, sessionId, tabId, failedAt, {
			hostAgent,
			shownBefore,
		});
		useAuthOutageStore.getState().setOutage(key, {
			...existing,
			blocked,
			// A failure landing on a login the user started by hand turns it into
			// a recovery flow, and the message is the first real evidence of what
			// went wrong (a manual start has none).
			message: existing.message || message,
			fromPipeline: existing.fromPipeline || !!fromPipeline,
			initiatedBy: 'failure',
		});
		logger.info('[auth-outage] Agent joined an existing provider outage', undefined, {
			providerKey: key,
			sessionId,
			blockedAgents: blocked.length,
		});
		return { opened: false, providerKey: key };
	}

	useAuthOutageStore.getState().setOutage(key, {
		providerKey: key,
		toolType: failedProvider,
		host,
		sshRemoteId: credentialRemoteId(host),
		message,
		startedAt: now,
		blocked: withFailure([], sessionId, tabId, failedAt, { hostAgent }),
		fromPipeline: !!fromPipeline,
		initiatedBy: 'failure',
	});
	logger.info('[auth-outage] Provider credentials expired', undefined, {
		providerKey: key,
		sessionId,
		fromPipeline: !!fromPipeline,
	});
	return { opened: true, providerKey: key };
}

/**
 * Forget a blocked tab's lost turn because the tab was just sent a new one.
 *
 * The prompt can stay open while another client (a browser, the CLI, a second
 * desktop) sends the failed message again. Resume would then replay whatever the
 * tab sent last, a turn that may already have succeeded. The agent stays on the
 * roster so resume still clears its error, and a new turn that fails on the same
 * credentials puts the tab back.
 */
export function noteBlockedTabDispatched(sessionId: string, tabId: string): void {
	const { outages, setOutage } = useAuthOutageStore.getState();
	for (const [key, outage] of Object.entries(outages) as [ProviderAuthKey, AuthOutage][]) {
		const agent = outage.blocked.find((b) => b.sessionId === sessionId);
		if (!agent?.tabIds.includes(tabId)) continue;
		setOutage(key, {
			...outage,
			blocked: outage.blocked.map((b) =>
				b === agent ? { ...b, tabIds: b.tabIds.filter((id) => id !== tabId) } : b
			),
		});
		logger.info('[auth-outage] Blocked tab was sent a new turn; nothing to replay', undefined, {
			providerKey: key,
			sessionId,
			tabId,
		});
	}
}

/**
 * Start a re-authentication the user asked for, with nothing broken yet.
 *
 * Deliberately the same outage record the failure path builds, so the login
 * shell, the SSH resolution, the environment disclosure, and the resume are one
 * implementation rather than two that drift. The differences are all data: the
 * roster carries no lost tabs (there are none to replay) and there is no
 * provider error text to quote.
 *
 * Joining an outage that already exists is the point when credentials expire
 * WHILE the user is reaching for this - they get the recovery prompt with its
 * real roster, not a second dialog describing the same login.
 *
 * @param tabId - sign in to the provider and account THIS tab runs on. Omit it
 *   for the agent's default provider.
 * @returns the provider key to open the dialog on, or null for an id that no
 *   longer exists.
 */
export function startManualReauth(
	sessionId: string,
	tabId?: string
): { providerKey: ProviderAuthKey | null } {
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) {
		logger.warn('[auth-outage] Ignoring manual re-auth for unknown agent', undefined, {
			sessionId,
		});
		return { providerKey: null };
	}

	const host = authHostForTab(session, tabId);
	const key = providerKeyForSession(host);
	const existing = useAuthOutageStore.getState().outages[key];
	if (existing) {
		// Put this agent on the roster if it is not already there: the user is
		// signing in from it, and resume has to cover it.
		const blocked = withBlockedTab(existing.blocked, sessionId);
		if (blocked !== existing.blocked) {
			useAuthOutageStore.getState().setOutage(key, { ...existing, blocked });
		}
		return { providerKey: key };
	}

	useAuthOutageStore.getState().setOutage(key, {
		providerKey: key,
		toolType: host.toolType,
		host,
		sshRemoteId: credentialRemoteId(host),
		message: '',
		startedAt: Date.now(),
		blocked: [{ sessionId, tabIds: [] }],
		fromPipeline: false,
		initiatedBy: 'user',
	});
	logger.info('[auth-outage] User started a provider login', undefined, {
		providerKey: key,
		sessionId,
	});
	return { providerKey: key };
}

/**
 * Start a user-requested login for one provider ACCOUNT rather than one agent.
 *
 * The Usage Dashboard lists accounts with no agent on them, so there is no
 * agent to start {@link startManualReauth} from. The outage is the same
 * user-initiated record with an empty roster; the caller names where the login
 * runs through `ReauthModalData.host`. An existing outage for the provider is
 * joined untouched, so a real failure keeps its roster and its resume.
 *
 * Local accounts only: the quota panels skip SSH-remote agents, so this never
 * keys on a remote.
 */
export function startAccountReauth(
	toolType: string,
	host?: ReauthHost
): { providerKey: ProviderAuthKey } {
	const key = host ? providerKeyForSession(host) : providerAuthKey(toolType);
	if (!useAuthOutageStore.getState().outages[key]) {
		useAuthOutageStore.getState().setOutage(key, {
			providerKey: key,
			toolType,
			host,
			message: '',
			startedAt: Date.now(),
			blocked: [],
			fromPipeline: false,
			initiatedBy: 'user',
		});
		logger.info('[auth-outage] User started an account login', undefined, { providerKey: key });
	}
	return { providerKey: key };
}

/**
 * Close an outage and put every agent it blocked back to work.
 *
 * Each blocked agent has its error cleared (which releases its held execution
 * queue) and the turn it died on replayed. The replayed turn's exit drives the
 * normal dequeue chain, so anything queued behind it runs in order without the
 * user touching it.
 *
 * Resumes are staggered so re-authenticating a provider with thirty agents
 * behind it does not spawn thirty processes in the same tick.
 *
 * @param resume - pass false to dismiss the prompt without restarting anything
 *   (the user closed the dialog rather than completing the login). The agents
 *   keep their error state and their queues, so nothing is lost either way.
 */
export function resolveAuthOutage(key: ProviderAuthKey, resume: boolean = true): void {
	const outage = useAuthOutageStore.getState().outages[key];
	if (!outage) return;

	useAuthOutageStore.getState().setOutage(key, null);

	if (!resume) {
		logger.info('[auth-outage] Prompt dismissed without resuming', undefined, {
			providerKey: key,
			blockedAgents: outage.blocked.length,
		});
		return;
	}

	logger.info('[auth-outage] Resuming agents blocked by the outage', undefined, {
		providerKey: key,
		blockedAgents: outage.blocked.length,
	});

	const resumable = outage.blocked.filter((agent) => !agent.hostAgent);
	resumable.forEach((agent, index) => {
		const start = () => resumeBlockedAgent(agent, outage);
		if (index === 0) start();
		else setTimeout(start, index * RESUME_STAGGER_MS);
	});

	// Agents on this login whose turns failed as a startup timeout are on no roster: they wait on
	// a retry backoff, and the login they were waiting for just happened.
	const blockedIds = new Set(outage.blocked.map((agent) => agent.sessionId));
	retryStartupOutagesNow(
		new Set(
			useSessionStore
				.getState()
				.sessions.filter(
					(session) => !blockedIds.has(session.id) && providerKeyForSession(session) === key
				)
				.map((session) => session.id)
		)
	);
}

/**
 * When the login was rejected that blocks an agent on `toolType` now, or null when nothing
 * blocks it. Reads every account's outage: the key names the account, so an agent that moved
 * is still held by the outage of the account it left. A login the user started has no
 * rejection, so its own start stands in.
 */
export function latestAuthRejection(sessionId: string, toolType: ToolType): number | null {
	const times = Object.values(useAuthOutageStore.getState().outages).flatMap((outage) => {
		const agent =
			outage.toolType === toolType && outage.blocked.find((b) => b.sessionId === sessionId);
		return agent ? [agent.lastFailureAt ?? outage.startedAt] : [];
	});
	return times.length > 0 ? Math.max(...times) : null;
}

/**
 * Put one agent back to work because it now runs on another account.
 *
 * Called after an account switch lands (`switchAgentAccount()`). The switch
 * repairs this agent only: everyone else on the roster still presents the
 * credentials that were rejected, so the outage stays open for them and closes
 * only when the last agent leaves. A no-op for an agent no outage is holding.
 *
 * The switch changed the account of the agent's own provider, so an outage that
 * holds it for a tab on another provider stays. Outages of two accounts can hold
 * the agent at once; it resumes once, so no tab is sent its message twice.
 */
export function releaseSwitchedAgent(sessionId: string): void {
	const { outages, setOutage } = useAuthOutageStore.getState();
	const provider = selectSessionById(sessionId)(useSessionStore.getState())?.toolType;
	const tabIds = new Set<string>();
	let released = null as Pick<AuthOutage, 'initiatedBy' | 'toolType'> | null;
	for (const [key, outage] of Object.entries(outages) as [ProviderAuthKey, AuthOutage][]) {
		const agent = outage.blocked.find((b) => b.sessionId === sessionId);
		if (!agent || (provider && outage.toolType !== provider)) continue;
		const blocked = outage.blocked.filter((b) => b !== agent);
		setOutage(key, blocked.length > 0 ? { ...outage, blocked } : null);
		logger.info('[auth-outage] Agent switched accounts and left the outage', undefined, {
			providerKey: key,
			sessionId,
			blockedAgents: blocked.length,
		});
		agent.tabIds.forEach((tabId) => tabIds.add(tabId));
		released = {
			toolType: outage.toolType,
			initiatedBy: released?.initiatedBy === 'failure' ? 'failure' : outage.initiatedBy,
		};
	}
	if (released) resumeBlockedAgent({ sessionId, tabIds: [...tabIds] }, released);
}

/** Clear one blocked agent's error and replay the turns it lost. */
function resumeBlockedAgent(
	{ sessionId, tabIds }: BlockedAgent,
	{ initiatedBy, toolType }: Pick<AuthOutage, 'initiatedBy' | 'toolType'>
): void {
	// The agent may have been deleted, or the user may have already dealt
	// with it by hand while the prompt was open.
	const session = selectSessionById(sessionId)(useSessionStore.getState());
	if (!session) return;
	// A tab that failed on another provider since then belongs to that provider's outage.
	const replayTabIds = tabIds.filter((tabId) => {
		const error = session.aiTabs.find((tab) => tab.id === tabId)?.agentError;
		return !error || error.agentId === toolType;
	});

	// Releases the held execution queue and drops the error banner. Whatever
	// the user had queued behind the failed turn drains on its own once the
	// replayed turn exits.
	//
	// Skipped for a healthy agent on a login the USER started: nothing is
	// held there to release, and clearing forces the session to 'idle',
	// which would report a turn still running in another tab as finished.
	// A failure outage always clears - that is the whole point of it, and
	// an agent whose error was cleared by hand still needs its queue freed.
	const healthyManualLogin =
		initiatedBy === 'user' && !session.agentError && !session.aiTabs.some((tab) => tab.agentError);
	if (!healthyManualLogin) {
		if (tabIds.length > 0) {
			for (const tabId of replayTabIds) {
				useAgentStore.getState().clearAgentError(sessionId, tabId);
			}
		} else if (!session.agentError || session.agentError.agentId === toolType) {
			useAgentStore.getState().clearAgentError(sessionId);
		}
	}

	// Only the tabs that actually died are replayed. Every tab has a dispatch
	// snapshot, so replaying indiscriminately would resend turns that already
	// succeeded.
	replayAfterAuth(sessionId, replayTabIds);
}
