/**
 * Quick Chat router - the desktop's side of finding the conversation a Quick Chat message belongs in.
 *
 * The decision is the library's (`maestro-lib/quick-chat/`). This reads what it decides from (the
 * agent's tabs, its History, and the closed tabs of a hosted agent's machine), runs the routing
 * model, and reopens a closed conversation as a background tab when one wins.
 *
 * Nothing here sends the message. The engine does that once it has a tab, so
 * an unavailable verified continuation can refuse without replacing its history.
 */

import { canonicalJson } from '../../shared/canonicalJson';
import type { ClosedTabSummary } from '../../shared/closedTabCommands';
import {
	providerSlotOf,
	resolveTabProvider,
	updateProviderSlot,
	type NativeSessionBinding,
} from '../../shared/maestro-lib/agents/providerSwap';
import {
	conversationsFromClosedTabs,
	conversationsFromHistory,
	reopenableTabs,
	QUICK_CHAT_HISTORY_QUERY,
	type ClosedConversation,
} from '../../shared/maestro-lib/quick-chat/conversations';
import {
	createQuickChatRouter,
	QUICK_CHAT_MODEL_TIMEOUT_MS,
	type QuickChatRouteContext,
	type QuickChatRouteTarget,
} from '../../shared/maestro-lib/quick-chat/route';
import {
	resolveHistorySession,
	translationSessionTabs,
} from '../../shared/maestro-lib/translation/session';
import { PROMPT_IDS } from '../../shared/promptDefinitions';
import type { HistoryEntry, ToolType } from '../../shared/types';
import { resolveSessionProjectPath } from '../components/AgentSessionsBrowser/utils/sessionProjectPath';
import { selectSessionById, useSessionStore, updateSessionWith } from '../stores/sessionStore';
import { useSettingsStore } from '../stores/settingsStore';
import type { AITab, Session } from '../types';
import { logger } from '../utils/logger';
import { captureException } from '../utils/sentry';
import { buildSharedHistoryContext } from '../utils/sessionHelpers';
import { createTab } from '../utils/tabHelpers';
import { reopenHostedClosedEntry } from './closedTabCommands';
import {
	focusHostTab,
	hostTabKey,
	hostedTargetOf,
	reopenHostedClosedTab,
	resumesOnHost,
	type HostedTarget,
} from './hostedTurns';
import { withTabTranscript } from './parkedTranscripts';
import { readMirrorClosedTabs } from './peerMirror';
import {
	loadResumableSession,
	matchesNativeSessionBinding,
	requiresNativeOwnership,
	resumeSelectionKey,
	SessionResumeRefusedError,
} from './resumableSession';

/** How long one agent's closed conversations are reused across back-to-back sends. */
const CLOSED_CACHE_TTL_MS = 30_000;

const closedCache = new Map<
	string,
	{ agentId: string; at: number; conversations: ClosedConversation[] }
>();

/** Drop the cached History reads. Tests only. */
export function resetQuickChatRouterForTests(): void {
	closedCache.clear();
}

/** The agent's past conversations, read again when anything that decides them has changed. */
async function readClosedConversations(session: Session): Promise<ClosedConversation[]> {
	// A hosted agent's conversations run on its host, which keeps their closed tabs: they are
	// offered from there and reopen there, so the host continues them. The cache key names the
	// host too, so a move or the hosted setting changing never serves the other source's list.
	const host = hostedTargetOf(session);
	// Keyed by everything that decides which native conversations the History
	// describes and who owns them: the provider each tab runs, its native ids,
	// and the account/host/cwd selection a resume is checked against.
	const cacheKey = canonicalJson([
		session.id,
		session.toolType,
		session.projectRoot ?? null,
		session.cwd ?? null,
		session.sessionSshRemoteConfig ?? null,
		session.providerTranslationHistoryMappings ?? null,
		resumeSelectionKey(session),
		host ? [host.peerId, host.agentId] : 'local',
		translationSessionTabs(session).map((tab) => [
			tab.id,
			resolveTabProvider(tab, session),
			tab.agentSessionId ?? null,
			tab.pendingTranslation ?? null,
			Object.entries(tab.providerSessions ?? {}).map(([provider, slot]) => [
				provider,
				slot?.agentSessionId ?? null,
			]),
		]),
	]);
	const cached = closedCache.get(cacheKey);
	if (cached && Date.now() - cached.at < CLOSED_CACHE_TTL_MS) return cached.conversations;

	const conversations = host
		? await readHostedClosedConversations(host, session.toolType)
		: await readLocalClosedConversations(session);
	for (const [key, entry] of closedCache) if (entry.agentId === session.id) closedCache.delete(key);
	closedCache.set(cacheKey, { agentId: session.id, at: Date.now(), conversations });
	return conversations;
}

async function readLocalClosedConversations(session: Session): Promise<ClosedConversation[]> {
	const { entries }: { entries: HistoryEntry[] } = await window.maestro.history.getAllPaginated({
		sessionId: session.id,
		projectPath: session.projectRoot || session.cwd || undefined,
		sharedContext: buildSharedHistoryContext(session),
		...QUICK_CHAT_HISTORY_QUERY,
	});
	return conversationsFromHistory(session, entries);
}

/** A hosted agent's, from its host. A host that cannot list its closed tabs offers none. */
async function readHostedClosedConversations(
	host: HostedTarget,
	provider: ToolType
): Promise<ClosedConversation[]> {
	const address = host.address ?? host.peerId;
	const closed = reopenableTabs((await readMirrorClosedTabs(address, host.agentId)) ?? []);
	if (closed.length === 0) return [];
	let entries: HistoryEntry[] = [];
	try {
		const page = await window.maestro.federation?.historyPage(
			address,
			host.agentId,
			QUICK_CHAT_HISTORY_QUERY
		);
		entries = page?.entries ?? [];
	} catch (error) {
		// The closed tabs are still routable by their names without the host's History.
		logger.warn('[QuickChat] Could not read the host History', undefined, error);
	}
	return conversationsFromClosedTabs(provider, closed, entries);
}

const router = createQuickChatRouter<Session>({
	async transcript(session, tabId) {
		const whole = await withTabTranscript(session, tabId);
		return whole?.aiTabs.find((tab) => tab.id === tabId)?.logs;
	},
	closedConversations: readClosedConversations,
	async promptTemplate() {
		const template = await window.maestro.prompts.get(PROMPT_IDS.QUICK_CHAT_ROUTE);
		return (template.success && template.content) || null;
	},
	ask: (session, prompt) =>
		window.maestro.context.groomContext(
			session.projectRoot || session.cwd,
			session.toolType,
			prompt,
			{
				sshRemoteConfig: session.sessionSshRemoteConfig,
				customPath: session.customPath,
				customArgs: session.customArgs,
				customEnvVars: session.customEnvVars,
				// One token of output, read by code: the bottom of both ladders, no
				// tools, nothing written, and a deadline a waiting user can live with.
				cheapTurn: true,
				readOnly: true,
				disableTools: true,
				timeoutMs: QUICK_CHAT_MODEL_TIMEOUT_MS,
				ownerAgentId: session.id,
				quickChatRoute: true,
			}
		),
	reportUnreadable: (error) =>
		captureException(error, { extra: { operation: 'quick-chat-route-history' } }),
	log: logger,
});

/**
 * Decide where a Quick Chat message goes: an open tab, a closed conversation to
 * reopen, or a new tab.
 */
export function routeQuickChatMessage(
	session: Session,
	message: string,
	context: QuickChatRouteContext
): Promise<QuickChatRouteTarget> {
	return router.route(session, message, context);
}

/**
 * Reopen a hosted agent's closed conversation on its host, in the background: the tab its host
 * closed it as (`hostTabId`, else the host's closed tab of that provider session). Null when the
 * host has no closed tab for it (the caller opens a new host tab, as a local miss opens a new
 * tab) or refused (a red toast says so). The entry for it leaves this machine's closed stack too.
 */
async function reopenHostedConversation(
	session: Session,
	host: HostedTarget,
	conversation: Pick<ClosedConversation, 'agentSessionId' | 'hostTabId'>,
	isCurrent: () => boolean,
	onCreated?: (tabId: string) => void,
	expectedNativeSessionBinding?: NativeSessionBinding
): Promise<string | null> {
	const hostTabId =
		(expectedNativeSessionBinding ? undefined : conversation.hostTabId) ??
		(await findHostedClosedTab(
			host,
			conversation.agentSessionId,
			expectedNativeSessionBinding,
			false
		));
	if (!hostTabId || !isCurrent()) return null;
	const reopened = await reopenHostedConversationTab(
		session,
		hostTabId,
		expectedNativeSessionBinding
	);
	if (reopened && !reopened.wasDuplicate) onCreated?.(reopened.tabId);
	return reopened?.tabId ?? null;
}

async function findHostedClosedTab(
	host: HostedTarget,
	agentSessionId: string,
	expectedNativeSessionBinding: NativeSessionBinding | undefined,
	requireUnboundMatch: boolean
): Promise<string | undefined | null> {
	const tabs = await readMirrorClosedTabs(host.tabPeer || host.peerId, host.agentId);
	if (tabs === null) return null;
	return tabs.find(
		(entry) =>
			entry.type === 'ai' &&
			entry.agentSessionId === agentSessionId &&
			(expectedNativeSessionBinding
				? matchesNativeSessionBinding(entry.nativeSessionBinding, expectedNativeSessionBinding)
				: !requireUnboundMatch || entry.nativeSessionBinding === undefined)
	)?.tabId;
}

async function reopenHostedConversationTab(
	session: Session,
	hostTabId: string,
	expectedNativeSessionBinding?: NativeSessionBinding,
	onRefused?: (message: string) => void
) {
	const matches = (entry: Pick<ClosedTabSummary, 'nativeSessionBinding'>) =>
		!expectedNativeSessionBinding ||
		matchesNativeSessionBinding(entry.nativeSessionBinding, expectedNativeSessionBinding);
	const local = session.unifiedClosedTabHistory?.find(
		(entry) => entry.type === 'ai' && entry.tab.id === hostTabId && matches(entry.tab)
	);
	const target = {
		tabId: hostTabId,
		...(expectedNativeSessionBinding ? { expectedNativeSessionBinding } : {}),
	};
	return local
		? await reopenHostedClosedEntry(session, local, {
				background: true,
				expectedNativeSessionBinding,
				onRefused,
			})
		: await reopenHostedClosedTab(session, target, { background: true }, onRefused);
}

interface HostedHistoryTab {
	agentSessionId?: string | null;
	nativeSessionBinding?: NativeSessionBinding;
}

interface HostedHistoryReopen {
	tabId?: string;
	error?: string;
}

const pendingHistoryReopens = new Map<string, Promise<HostedHistoryReopen>>();

/** Focus an open or retained History conversation on its owning host. */
export async function openHostedHistoryConversation(
	session: Session,
	conversation: Pick<ClosedConversation, 'agentSessionId' | 'nativeSessionBinding'>,
	isCurrent: () => boolean
): Promise<boolean | { error: string }> {
	const host = hostedTargetOf(session);
	if (!host?.agent || !isCurrent()) return false;
	const owner = hostTabKey(host, '');
	const currentOwner = () => {
		if (!isCurrent()) return undefined;
		const currentSession = selectSessionById(session.id)(useSessionStore.getState());
		const currentHost = hostedTargetOf(currentSession);
		return currentHost && hostTabKey(currentHost, '') === owner ? currentSession : undefined;
	};
	const { agentSessionId, nativeSessionBinding } = conversation;
	const scoped = requiresNativeOwnership(session.toolType, nativeSessionBinding);
	if (
		scoped &&
		(nativeSessionBinding?.state !== 'bound' ||
			nativeSessionBinding.provider !== session.toolType ||
			nativeSessionBinding.provider !== host.agent.toolType ||
			nativeSessionBinding.nativeSessionId !== agentSessionId)
	)
		return { error: 'The History entry has unknown or mismatched native session ownership.' };
	const matches = (tab: HostedHistoryTab) =>
		tab.agentSessionId === agentSessionId &&
		(scoped
			? matchesNativeSessionBinding(tab.nativeSessionBinding, nativeSessionBinding)
			: tab.nativeSessionBinding === undefined);
	let tabId = host.agent.aiTabs?.find(matches)?.id;
	if (!tabId) {
		const key = canonicalJson({ rowId: session.id, owner, agentSessionId, nativeSessionBinding });
		let pending = pendingHistoryReopens.get(key);
		if (!pending) {
			const closedTabId = await findHostedClosedTab(
				host,
				agentSessionId,
				nativeSessionBinding,
				true
			);
			const currentSession = currentOwner();
			if (!currentSession) return false;
			pending = pendingHistoryReopens.get(key);
			if (!pending) {
				if (closedTabId === null)
					return { error: 'Could not read the host’s retained tabs. Try again.' };
				if (!closedTabId)
					return { error: 'The host has no matching retained tab for this History entry.' };
				let error: string | undefined;
				pending = reopenHostedConversationTab(
					currentSession,
					closedTabId,
					nativeSessionBinding,
					(message) => {
						error = message;
					}
				)
					.then((reopened) => ({ tabId: reopened?.tabId, error }))
					.finally(() => pendingHistoryReopens.delete(key));
				pendingHistoryReopens.set(key, pending);
			}
		}
		const reopened = await pending;
		if (!currentOwner()) return false;
		if (!reopened.tabId) return reopened.error ? { error: reopened.error } : false;
		tabId = reopened.tabId;
	}
	if (!currentOwner()) return false;
	focusHostTab(session.id, tabId);
	return true;
}

/**
 * Bring a closed conversation back as a background tab, ready for a prompt. The
 * view does not move: the user is in Quick Chat, not in the main window.
 *
 * Scoped continuations throw on refusal; only legacy unscoped misses allow the
 * caller's new-tab fallback. Cancellation returns null without creating a tab.
 * `onCreated` distinguishes a committed new tab from a concurrently reopened one
 * so recall cannot claim or hide another chat's tab.
 */
export async function reopenClosedConversation(
	sessionId: string,
	conversation: Pick<
		ClosedConversation,
		'agentSessionId' | 'name' | 'ownerAgentId' | 'nativeSessionBinding' | 'hostTabId'
	> & { provider?: ToolType },
	isCurrent: () => boolean = () => true,
	onCreated?: (tabId: string) => void
): Promise<string | null> {
	const find = () => useSessionStore.getState().sessions.find((s) => s.id === sessionId);
	const session = find();
	if (!session) return null;
	// A hosted agent's conversation reopens on its host, which continues it there.
	const host = hostedTargetOf(session);
	if (host) return reopenHostedConversation(session, host, conversation, isCurrent, onCreated);
	const binding =
		conversation.nativeSessionBinding && structuredClone(conversation.nativeSessionBinding);
	const scoped =
		requiresNativeOwnership(session.toolType, binding) || conversation.provider === 'grok';
	// An explicit, unscoped native owner (a History record that names its
	// provider) does not move when the agent's default provider changes, so the
	// default is left out of the selection check. Grok on either side keeps it.
	const ownerIsExplicit = (owner: Session) =>
		conversation.provider !== undefined && !scoped && owner.toolType !== 'grok';
	const selectionKeyOf = (owner: Session) =>
		resumeSelectionKey(
			ownerIsExplicit(owner) ? { ...owner, toolType: conversation.provider! } : owner
		);
	const selectionKey = selectionKeyOf(session);
	if (
		(conversation.ownerAgentId && conversation.ownerAgentId !== sessionId) ||
		(scoped && conversation.ownerAgentId !== sessionId)
	) {
		throw new SessionResumeRefusedError(
			'The selected history does not have this agent as its recorded owner.'
		);
	}
	let native: ReturnType<typeof resolveHistorySession>;
	try {
		native = resolveHistorySession(session, conversation.agentSessionId, conversation.provider);
	} catch (error) {
		if (scoped)
			throw new SessionResumeRefusedError('The selected native conversation cannot be translated.');
		logger.warn('[QuickChat] History native translation is unavailable', undefined, error);
		return null;
	}
	const agentSessionId = native.agentSessionId;
	const { projectPathForSessions, sshRemoteId } = resolveSessionProjectPath(session);
	if (!projectPathForSessions) {
		if (scoped)
			throw new SessionResumeRefusedError(
				'The selected conversation has no available project path.'
			);
		return null;
	}
	const matchesTab = (tab: AITab, owner: Session = session) => {
		const slot = providerSlotOf(tab, owner, native.provider);
		return (
			slot?.agentSessionId === agentSessionId &&
			(!scoped || matchesNativeSessionBinding(slot.nativeSessionBinding, binding))
		);
	};
	const selectedTab = session.aiTabs.find((tab) => matchesTab(tab));

	let resumable;
	try {
		resumable = await loadResumableSession({
			ownerAgentId: conversation.ownerAgentId,
			nativeSessionBinding: binding,
			toolType: native.provider,
			projectRoot: projectPathForSessions,
			sshRemoteId,
			agentSessionId,
			sessionName: conversation.name ?? undefined,
		});
	} catch (error) {
		if (error instanceof SessionResumeRefusedError) throw error;
		logger.warn('[QuickChat] Could not read a closed conversation', undefined, error);
		if (scoped)
			throw new SessionResumeRefusedError(
				'The selected native conversation could not be read. Retained history was kept.'
			);
		return null;
	}
	if (!resumable) {
		if (scoped)
			throw new SessionResumeRefusedError(
				'The selected native conversation has no displayable messages.'
			);
		return null;
	}
	if (scoped && !matchesNativeSessionBinding(binding, resumable.nativeSessionBinding)) {
		throw new SessionResumeRefusedError(
			'The selected conversation ownership could not be verified.'
		);
	}

	const { defaultSaveToHistory, defaultShowThinking } = useSettingsStore.getState();
	let tabId: string | null = null;
	let createdTabId: string | null = null;
	updateSessionWith(sessionId, (s) => {
		if (!isCurrent()) return s;
		if (
			selectionKeyOf(s) !== selectionKey ||
			(selectedTab && !s.aiTabs.some((tab) => tab.id === selectedTab.id && matchesTab(tab, s)))
		) {
			throw new SessionResumeRefusedError(
				'The agent or conversation changed while reopening history.'
			);
		}
		// Re-checked on fresh state: the read above was awaited, and there must
		// never be two tabs for one conversation.
		const existing = s.aiTabs.find((tab) => matchesTab(tab, s));
		if (existing) {
			tabId = existing.id;
			return s;
		}
		// Reopened, used, and closed mid-reply while we were reading: it is still
		// answering in the background, and a second tab would send a second turn
		// into the same conversation at once. The caller starts a new tab instead.
		if (s.orphanedThinkingTabs?.some((tab) => matchesTab(tab, s))) {
			return s;
		}
		const created = createTab(s, {
			agentSessionId,
			sourceProvider: native.provider,
			providerSessions: native.providerSessions,
			logs: resumable.messages,
			origin: resumable.origin,
			name: resumable.name,
			starred: resumable.starred,
			usageStats: resumable.usageStats,
			pinnedMessages: resumable.pinnedMessages,
			saveToHistory: defaultSaveToHistory,
			showThinking: defaultShowThinking,
			activate: false,
		});
		if (!created) return s;
		tabId = created.tab.id;
		createdTabId = tabId;
		return {
			...created.session,
			aiTabs: created.session.aiTabs.map((tab) =>
				tab.id !== created.tab.id
					? tab
					: {
							...(resumable.nativeSessionBinding
								? updateProviderSlot(tab, s, native.provider, {
										nativeSessionBinding: resumable.nativeSessionBinding,
									})
								: tab),
							...resumesOnHost(s),
						}
			),
		};
	});
	if (!tabId && isCurrent() && (scoped || !find() || selectionKeyOf(find()!) !== selectionKey)) {
		throw new SessionResumeRefusedError(
			'The selected conversation could not be reopened. Retained history was kept.'
		);
	}
	if (createdTabId) onCreated?.(createdTabId);
	return tabId;
}
