/**
 * Provider swap: changing an agent's provider without losing anything.
 *
 * An agent's provider (`toolType`) decides which binary runs, and a good deal
 * of the agent's state only means something to that one provider: each AI
 * tab's resume token, token usage, model, and effort, and the agent-level
 * overrides (binary path, extra arguments, environment, model, effort, context
 * window, the Claude token-source setting). A swap used to resolve that by
 * deleting every tab or by clearing the overrides, which destroyed the user's
 * transcripts and configuration to avoid carrying a few invalid fields.
 * Instead, the outgoing provider's values are PARKED under a per-provider map
 * and the incoming provider's parked values are restored, so switching away
 * and back lands on the same conversations and the same configuration.
 *
 * Live tab fields belong to resolveTabProvider(tab, agent); live agent
 * overrides belong to toolType. Neither parked map holds its live provider.
 *
 *   - `AITab.providerSessions` parks a tab's `agentSessionId`, native binding,
 *     `usageStats`, `customModel`, `customEffort`, and `cyberAccessProgram`.
 *   - `Session.providerOverrides` parks the agent-level overrides named in
 *     {@link PROVIDER_OVERRIDE_KEYS}.
 *
 * {@link switchAgentProvider} parks provider state. The headless runtime and a
 * plain desktop switch both use it; a desktop switch that opts into converting
 * memory and session history uses native translation instead. Both paths use
 * `translation/session.ts` for the same per-tab parking invariant.
 *
 * The types below name only the fields a switch reads or writes. The desktop's
 * `Session` and `AITab` satisfy them, and every other field is carried through
 * untouched.
 */

import { getAgentDisplayName, getAgentPickerMeta } from '../../agentMetadata';
import { isValidAgentId } from '../../agentIds';
import { isRunOnSourceTarget, type RunOnTarget } from '../../local-models/run-on';
import type { StoredTokenProxyMode } from '../../local-models/token-proxy';
import type { TierTargets } from '../../modelTiers';
import { canonicalJson } from '../../canonicalJson';
import type { ToolType, UsageStats } from '../../types';
import {
	mapAgentAiTabs,
	PROVIDER_ROUTE_RESET,
	providerRouteReset,
	switchTabProvider,
} from '../translation/session';
import type { AiTabContainers } from '../translation/session';
import {
	PROVIDER_OVERRIDE_KEYS,
	providerOverridesFor,
	swapProviderOverrides,
	type ProviderAgentOverrides,
} from './providerOverrides';
import type { QueuedTurnSettingsWire } from '../client/types';
import type { CodexCyberAccessProgram } from '../../codexCyberAccess';

export { switchTabProvider } from '../translation/session';
export {
	PROVIDER_OVERRIDE_KEYS,
	providerOverridesFor,
	swapProviderOverrides,
	type ProviderAgentOverrides,
} from './providerOverrides';

/**
 * Durable native-session provenance, shared by live/parked tabs and History.
 * A missing field on a legacy record means unknown, never the current settings.
 * Only an observed launch/history owner may supply a bound value; matching a
 * native ID alone proves no ownership. It records provenance, not a permission.
 * Replace the entire value: parked and closed-tab snapshots may share it.
 */
export type NativeSessionBinding =
	| {
			readonly version: 1;
			readonly state: 'unknown';
			readonly reason: 'legacy' | 'unobserved';
	  }
	| {
			readonly version: 1;
			readonly state: 'bound';
			readonly provider: ToolType;
			readonly nativeSessionId: string;
			/**
			 * nativeAccountRef's opaque reference of the canonical provider
			 * home on the executing host. No credentials or billing identity.
			 * An unresolved remote home (including unexpanded ~) is not bound.
			 */
			readonly accountRef: string;
			readonly host: {
				readonly kind: 'local' | 'ssh';
				/**
				 * Stable observed machine/endpoint reference, never just an SSH
				 * config ID/alias or the word "local". Excludes runtime/process
				 * epochs so reloads do not invent a different owner.
				 */
				readonly identity: string;
			};
			/** Canonical cwd on that host, never expanded using another host's home. */
			readonly cwd: string;
	  };

/** Keep only the canonical ownership fields; malformed supplied scope stays explicitly unknown. */
export function parseNativeSessionBinding(raw: unknown): NativeSessionBinding | undefined {
	if (raw === undefined) return undefined;
	const unknown: NativeSessionBinding = { version: 1, state: 'unknown', reason: 'unobserved' };
	if (!raw || typeof raw !== 'object') return unknown;
	const r = raw as Record<string, unknown>;
	if (r.version !== 1) return unknown;
	if (r.state === 'unknown')
		return { ...unknown, reason: r.reason === 'legacy' ? 'legacy' : 'unobserved' };
	const host = r.host && typeof r.host === 'object' ? (r.host as Record<string, unknown>) : {};
	const nativeSessionId = typeof r.nativeSessionId === 'string' ? r.nativeSessionId : undefined;
	const accountRef = typeof r.accountRef === 'string' ? r.accountRef : undefined;
	const cwd = typeof r.cwd === 'string' ? r.cwd : undefined;
	const identity = typeof host.identity === 'string' ? host.identity : undefined;
	if (
		r.state !== 'bound' ||
		typeof r.provider !== 'string' ||
		!isValidAgentId(r.provider) ||
		(host.kind !== 'local' && host.kind !== 'ssh') ||
		!nativeSessionId ||
		!accountRef ||
		!cwd ||
		!identity ||
		[nativeSessionId, accountRef, cwd, identity].some(
			(value) => !value.trim() || value.includes('\0')
		)
	)
		return unknown;
	return {
		version: 1,
		state: 'bound',
		provider: r.provider,
		nativeSessionId,
		accountRef,
		cwd,
		host: { kind: host.kind, identity },
	};
}

/** Compare observed ownership, including account/endpoint, rather than a native ID alone. */
export function matchesNativeSessionBinding(
	left: NativeSessionBinding | undefined,
	right: NativeSessionBinding | undefined
): boolean {
	for (const binding of [left, right]) {
		if (
			binding?.state !== 'bound' ||
			binding.version !== 1 ||
			!['local', 'ssh'].includes(binding.host?.kind) ||
			![
				binding.provider,
				binding.nativeSessionId,
				binding.accountRef,
				binding.host?.identity,
				binding.cwd,
			].every(
				(value) => typeof value === 'string' && value.trim().length > 0 && !value.includes('\0')
			)
		)
			return false;
	}
	return canonicalJson(left) === canonicalJson(right);
}

/**
 * Whether continuing a conversation must prove who owns its native session
 * (account, host, cwd), not only that its tab is still open. Grok always must;
 * any provider must once a binding has been observed for the conversation.
 *
 * An unscoped conversation follows its tab the way the composer does, even
 * after the agent's settings change: account rebalancing rewrites
 * `CLAUDE_CONFIG_DIR` between turns, and the next message still belongs there.
 */
export function requiresNativeOwnership(
	toolType: ToolType,
	binding: NativeSessionBinding | null | undefined
): boolean {
	return toolType === 'grok' || binding !== undefined;
}

/**
 * The ownership record an open tab can be held to, or undefined when it has none.
 *
 * Provider translation stamps the tab it moves with `unknown`: nobody observed
 * which account owns the new native session. Only Grok turns ever replace that
 * with a bound record, and `matchesNativeSessionBinding` never accepts an
 * unknown one, even against itself. So for any other provider the stamp would
 * refuse the tab for good. It proves nothing, and the tab is followed the way an
 * unscoped one is.
 *
 * For a LIVE tab only. An unknown record on a History entry still refuses.
 */
export function liveTabBinding(
	agent: Pick<ProviderSwitchAgent, 'toolType'>,
	tab: Pick<ProviderTabSession, 'nativeSessionBinding'> | undefined
): NativeSessionBinding | undefined {
	const binding = tab?.nativeSessionBinding;
	return agent.toolType !== 'grok' && binding?.state === 'unknown' ? undefined : binding;
}

/**
 * A tab's parked state for one provider it is not currently using.
 *
 * `agentSessionId` is a provider-specific resume token (`--resume <id>` for
 * Claude, `resume <id>` for Codex, `--session <id>` for OpenCode), so a single
 * slot goes invalid the moment the agent's provider changes. Parking the old
 * provider's values here - instead of discarding them - is what lets a user
 * switch away and back and land on the same conversation. Token counts and the
 * per-tab model are parked alongside it because they are equally
 * provider-specific: blending two providers' usage produces a meaningless
 * total, and a Claude model name means nothing to Codex.
 */
export interface ProviderTabSession {
	agentSessionId: string | null;
	/** Absent is unknown legacy ownership; null agentSessionId has no resumable binding. */
	nativeSessionBinding?: NativeSessionBinding;
	usageStats?: UsageStats;
	customModel?: string;
	customEffort?: string;
	runOn?: RunOnTarget;
	cyberAccessProgram?: CodexCyberAccessProgram;
	lastReportedModel?: string;
	/** Stable id of the last tab log entry already seen by this provider session when parked. */
	parkedAtLogId?: string;
	/** Timestamp of that last seen log entry (fallback if log trimming drops parkedAtLogId). */
	parkedAtTimestamp?: number;
}

/** The AI tab fields a provider switch reads and writes. */
export interface ProviderSwitchTab extends ProviderTabSession {
	/** Absent inherits the agent default; a named provider is an explicit pin. */
	tabProvider?: ToolType;
	state?: 'idle' | 'busy';
	awaitingSessionId?: boolean;
	/** Latest native source to translate before the next send. */
	pendingTranslation?: ToolType;
	/**
	 * The provider the user chose to continue this tab on without translating its context, because
	 * nothing converts it. A send on that provider asks no more; a provider switch clears it.
	 */
	translationDeclinedFor?: ToolType;
	providerSessions?: Partial<Record<ToolType, ProviderTabSession>>;
	/** The provider that owns the tab's most recent turn, captured at send. */
	turnProvider?: ToolType;
	/** Native identity used by the captured turn; replacement invalidates its cache. */
	turnSessionId?: string;
}

/** A queued message's settings snapshot, as a provider switch sees it. */
export interface ProviderSwitchQueuedItem {
	id: string;
	tabId: string;
	/** The settings the item was queued with (`QueuedItem.turnSettings`). */
	turnSettings?: QueuedTurnSettingsWire & { provider?: ToolType };
}

/** The agent fields a provider switch reads and writes. */
export interface ProviderSwitchAgent
	extends ProviderAgentOverrides, Omit<AiTabContainers, 'aiTabs'> {
	toolType: ToolType;
	runOn?: RunOnTarget;
	gatewayUrl?: string;
	tokenProxyMode?: StoredTokenProxyMode;
	tierTargets?: TierTargets;
	aiTabs?: ProviderSwitchTab[];
	/** Tabs the native translation inventory still owns; parked like the tabs themselves. */
	providerTranslationTabInventory?: Array<Omit<ProviderSwitchTab, 'id'> & { id: string }>;
	/**
	 * Parked agent-level overrides for every provider this agent is NOT
	 * currently using. Never holds an entry for `toolType`.
	 */
	providerOverrides?: Partial<Record<ToolType, ProviderAgentOverrides>>;
	executionQueue?: ProviderSwitchQueuedItem[];
}

/**
 * A queued message froze the model and effort it was queued with, but a queued
 * turn spawns on the agent's provider at the time it runs, and the old
 * provider's model is not one the new provider can run. The snapshot is
 * dropped, so the message runs on the incoming provider's configuration.
 */
export interface UnparkedQueuedSettings {
	kind: 'queued-turn-settings';
	/** The provider the cleared state belonged to. */
	provider: ToolType;
	/** The tab the queued message targets. */
	tabId: string;
	queuedItemId: string;
	/** The cleared values. Undefined means that half was the default. */
	model?: string;
	effort?: string;
	/** One line a surface can show as it is. */
	message: string;
}

/**
 * Agent-level routing that only fits the old provider (`providerRouteReset()`).
 * It is cleared rather than parked: a token proxy route names a port and a mode
 * that can both change while the agent is away, so restoring it could send the
 * agent through a proxy the user has since switched off.
 */
export interface UnparkedProviderRoute {
	kind: 'token-proxy' | 'gateway' | 'tier-targets' | 'model-source';
	/** The provider the cleared state belonged to. */
	provider: ToolType;
	/** One line a surface can show as it is. */
	message: string;
}

/** Provider-specific state a switch could not park, so it was cleared instead. */
export type UnparkedProviderState = UnparkedQueuedSettings | UnparkedProviderRoute;

export interface ProviderSwitchResult<A> {
	/** The agent on its new provider. Every field the switch did not touch is unchanged. */
	agent: A;
	/** Whatever could not be parked and was cleared, for a notice. Empty in the common case. */
	unparked: UnparkedProviderState[];
}

/** Next-send provider selection, independent of the Encore controls' visibility. */
export function resolveTabProvider(
	tab: Pick<ProviderSwitchTab, 'tabProvider'> | undefined,
	agent: Pick<ProviderSwitchAgent, 'toolType'>
): ToolType {
	return tab?.tabProvider ?? agent.toolType ?? 'claude-code';
}

/** Native transcript owner, including the latest source awaiting translation. */
export function resolveTabNativeProvider(
	tab: Pick<ProviderSwitchTab, 'tabProvider' | 'pendingTranslation'> | undefined,
	agent: Pick<ProviderSwitchAgent, 'toolType'>
): ToolType {
	return tab?.pendingTranslation ?? resolveTabProvider(tab, agent);
}

/**
 * Select one tab's provider without changing the agent or captured turn.
 * Callers gate availability before persisting this pure transform with updateAiTab.
 * Undefined clears the pin. An existing pending source wins over older parked
 * destinations until a send establishes a new owner; returning to it cancels
 * an unsent hop. Selection never imports native context or starts a process.
 */
export function switchTabProviderFor<T extends ProviderSwitchTab>(
	tab: T,
	agent: Pick<ProviderSwitchAgent, 'toolType'>,
	provider: ToolType | undefined
): T {
	const destination = provider ?? agent.toolType;
	if (!getAgentPickerMeta(destination))
		throw new Error(`Provider cannot run an AI tab: ${destination}`);
	const source = resolveTabProvider(tab, agent);
	if (source === destination) {
		return tab.tabProvider === provider ? tab : { ...tab, tabProvider: provider };
	}
	const pending =
		tab.pendingTranslation ??
		(tab.agentSessionId || tab.awaitingSessionId || tab.state === 'busy' ? source : undefined);
	return {
		...switchTabProvider(tab, source, destination),
		tabProvider: provider,
		pendingTranslation: pending === destination ? undefined : pending,
	};
}

/**
 * The provider that owns this tab's most recent turn.
 *
 * Settings are codified at send: an in-flight turn keeps running under the
 * provider it was sent with, even if the user changes the agent's provider
 * while it works. Async agent events (session ID, usage, exit) therefore have
 * to be attributed to the provider that STARTED the turn, not to whatever the
 * agent is configured with by the time they land - otherwise a mid-turn switch
 * writes the old provider's resume token into the new provider's live slot and
 * the next spawn tries to resume a session that provider has never heard of.
 *
 * Falls back to the tab's effective provider for tabs that predate
 * `turnProvider` or have never sent a message.
 */
export function resolveTurnProvider(
	tab: Pick<ProviderSwitchTab, 'turnProvider' | 'tabProvider'> | undefined,
	agent: Pick<ProviderSwitchAgent, 'toolType'>
): ToolType {
	return tab?.turnProvider ?? resolveTabProvider(tab, agent);
}

/** A captured failure outranks both the current selection and a later turn. */
export function resolveErrorProvider(
	tab: Pick<ProviderSwitchTab, 'turnProvider' | 'tabProvider'> | undefined,
	agent: Pick<ProviderSwitchAgent, 'toolType'>,
	error?: { agentId?: string }
): ToolType {
	return error?.agentId && isValidAgentId(error.agentId)
		? error.agentId
		: resolveTurnProvider(tab, agent);
}

/**
 * The slot that holds `provider`'s native conversation in a tab: the tab's live fields when it runs
 * that provider, else the parked provider session.
 */
export function providerSlotOf(
	tab: ProviderSwitchTab,
	agent: Pick<ProviderSwitchAgent, 'toolType'>,
	provider: ToolType
): Pick<ProviderTabSession, 'agentSessionId' | 'nativeSessionBinding'> | undefined {
	return provider === resolveTabProvider(tab, agent) ? tab : tab.providerSessions?.[provider];
}

/**
 * Apply an update to whichever slot belongs to `owningProvider` - the live
 * fields when it is the tab's effective provider, the parked entry otherwise.
 *
 * This is how a late event from a turn that outlived a provider switch is
 * recorded without corrupting the current provider's state. The parked entry is
 * created if the tab has never run under that provider.
 */
export function updateProviderSlot<T extends ProviderSwitchTab>(
	tab: T,
	agent: Pick<ProviderSwitchAgent, 'toolType'>,
	owningProvider: ToolType,
	update: Partial<ProviderTabSession>
): T {
	const live = owningProvider === resolveTabProvider(tab, agent);
	const existing = live ? tab : tab.providerSessions?.[owningProvider];
	const nativeId =
		update.agentSessionId !== undefined ? update.agentSessionId : existing?.agentSessionId;
	const binding = update.nativeSessionBinding;
	if (
		binding?.state === 'bound' &&
		(binding.provider !== owningProvider || binding.nativeSessionId !== nativeId || !nativeId)
	) {
		throw new Error('Native session binding does not match the provider slot.');
	}
	// An unscoped ID replacement cannot inherit the previous session's owner.
	// Leave legacy records absent rather than manufacturing observed provenance.
	const scopedUpdate = { ...update };
	// Partial updates omit undefined IDs; null is the explicit session reset.
	if (scopedUpdate.agentSessionId === undefined) delete scopedUpdate.agentSessionId;
	if (existing?.nativeSessionBinding && !binding && nativeId !== existing.agentSessionId) {
		scopedUpdate.nativeSessionBinding = nativeId
			? { version: 1, state: 'unknown', reason: 'unobserved' }
			: undefined;
	}
	if (live) {
		return {
			...tab,
			...scopedUpdate,
			...(update.agentSessionId && tab.turnProvider === owningProvider
				? { turnSessionId: update.agentSessionId }
				: {}),
		};
	}

	return {
		...tab,
		...(update.agentSessionId && tab.turnProvider === owningProvider
			? { turnSessionId: update.agentSessionId }
			: {}),
		...(update.agentSessionId ||
		(update.usageStats && !update.usageStats.contextWindowCorrectionOnly)
			? { pendingTranslation: owningProvider }
			: {}),
		providerSessions: {
			...(tab.providerSessions ?? {}),
			[owningProvider]: {
				agentSessionId: existing?.agentSessionId ?? null,
				...existing,
				...scopedUpdate,
			},
		},
	};
}

/** Launch-only view of one provider. Never persist this projection as the agent. */
export function projectTabProvider<
	A extends ProviderAgentOverrides & Pick<ProviderSwitchAgent, 'toolType' | 'providerOverrides'>,
	T extends ProviderSwitchTab & { id?: string },
>(
	agent: A,
	tab: T | undefined,
	provider: ToolType = resolveTabProvider(tab, agent)
): { agent: A; tab: T | undefined } {
	const overrides = providerOverridesFor(
		{ ...agent, aiTabs: undefined, executionQueue: undefined },
		provider
	);
	const cleared = Object.fromEntries(PROVIDER_OVERRIDE_KEYS.map((key) => [key, undefined]));
	const foreign = provider !== resolveTabProvider(undefined, agent);
	const waiting = (tab as { pendingProviderHandoff?: { toProvider?: string } } | undefined)
		?.pendingProviderHandoff;
	const projectedTab = tab
		? {
				...switchTabProvider(tab, resolveTabProvider(tab, agent), provider),
				tabProvider: provider,
				// Text that waits for this provider goes with its turn; a real switch drops it.
				...(waiting?.toProvider === provider && { pendingProviderHandoff: waiting }),
			}
		: undefined;
	const tabs = (agent as A & { aiTabs?: Array<ProviderSwitchTab & { id?: string }> }).aiTabs;
	return {
		agent: {
			...agent,
			...cleared,
			...overrides,
			toolType: provider,
			...(foreign && {
				// The default harness's last quota probe cannot identify a foreign tab account.
				claudeInteractive: undefined,
				...PROVIDER_ROUTE_RESET,
				runOn: undefined,
				codexTransport: undefined,
				agentCommands: undefined,
			}),
			...(Array.isArray(tabs) &&
				projectedTab && {
					aiTabs: tabs.map((candidate) =>
						candidate.id === projectedTab.id ? projectedTab : candidate
					),
				}),
			...(tab?.runOn !== undefined && provider === resolveTabProvider(tab, agent)
				? { runOn: tab.runOn }
				: provider !== resolveTabProvider(tab, agent) &&
					  tab?.providerSessions?.[provider]?.runOn !== undefined
					? { runOn: tab.providerSessions[provider]!.runOn }
					: {}),
		} as A,
		tab: projectedTab,
	};
}

function describeClearedQueuedSettings(
	model: string | undefined,
	effort: string | undefined,
	fromProvider: ToolType,
	toProvider: ToolType
): string {
	const settings = [
		model !== undefined ? `model "${model}"` : null,
		effort !== undefined ? `effort "${effort}"` : null,
	]
		.filter((part): part is string => part !== null)
		.join(' and ');
	return (
		`A queued message was set to run with ${settings} on ${getAgentDisplayName(fromProvider)}. ` +
		`It will run with the agent's ${getAgentDisplayName(toProvider)} settings instead.`
	);
}

/** The routing a switch to `toProvider` clears from `agent`, one entry per setting that was in use. */
function describeClearedRoutes(
	agent: ProviderSwitchAgent,
	toProvider: ToolType
): UnparkedProviderRoute[] {
	const provider = agent.toolType;
	const from = getAgentDisplayName(provider);
	const to = getAgentDisplayName(toProvider);
	const cleared: UnparkedProviderRoute[] = [];
	const report = (kind: UnparkedProviderRoute['kind'], message: string) =>
		cleared.push({ kind, provider, message });

	if (agent.gatewayUrl) {
		if (agent.tokenProxyMode) {
			report(
				'token-proxy',
				`The Maestro token proxy was set up for ${from}, so it is off for this agent. ` +
					`Choose a proxy mode again to use it with ${to}.`
			);
		} else {
			report(
				'gateway',
				`This agent's gateway was set for ${from} and was cleared. ` +
					`Set one again to use a gateway with ${to}.`
			);
		}
	}
	if (agent.tierTargets && Object.keys(agent.tierTargets).length > 0) {
		report(
			'tier-targets',
			`This agent's tier models were set for ${from} and were cleared. ` +
				`Its tiers follow the ${to} defaults.`
		);
	}
	if ('runOn' in providerRouteReset(toProvider) && isRunOnSourceTarget(agent.runOn)) {
		report(
			'model-source',
			`${to} cannot run on this agent's model source, so the source was cleared. ` +
				`The agent runs on ${to}'s own models.`
		);
	}
	return cleared;
}

/**
 * Switch an agent to `newProvider` without losing anything that can be kept.
 *
 *   - Every AI tab survives with its transcript, and its provider session,
 *     usage, model, and effort are parked under the old provider by
 *     {@link switchTabProvider}. Switching back restores them.
 *   - The agent-level overrides in {@link PROVIDER_OVERRIDE_KEYS} are parked
 *     under `providerOverrides[oldProvider]` instead of being cleared, and
 *     whatever the incoming provider had parked is restored. An override the
 *     incoming provider never had is absent, never inherited from the old one.
 *   - A turn in flight is left alone: the switch never touches process state,
 *     and the tab's `turnProvider` keeps that turn's late events attributed to
 *     the provider that started it (see {@link resolveTurnProvider}).
 *   - Routing that only fits the old provider (`providerRouteReset()`) is
 *     cleared: kept, it would send the new provider's requests to the old
 *     provider's API.
 *   - What could not be parked is cleared and returned in `unparked`, so a
 *     surface can tell the user (see {@link UnparkedProviderState}).
 *
 * Returns a new agent and never mutates the input. Cleared fields are set to
 * `undefined` rather than deleted, so merging the result over the old agent
 * clears them too. Switching to the provider the agent already uses returns
 * the same agent and an empty list.
 */
export function switchAgentProvider<A extends ProviderSwitchAgent>(
	agent: A,
	newProvider: ToolType
): ProviderSwitchResult<A> {
	const fromProvider = agent.toolType;
	if (fromProvider === newProvider) return { agent, unparked: [] };

	const unparked: UnparkedProviderState[] = describeClearedRoutes(agent, newProvider);
	const executionQueue = agent.executionQueue?.map((item) => {
		if (!item.turnSettings || item.turnSettings.provider) return item;
		const { model, effort } = item.turnSettings;
		// An item queued on the agent's default named no setting of its own, so
		// following the incoming provider's configuration loses nothing.
		if (model !== undefined || effort !== undefined) {
			unparked.push({
				kind: 'queued-turn-settings',
				provider: fromProvider,
				tabId: item.tabId,
				queuedItemId: item.id,
				model,
				effort,
				message: describeClearedQueuedSettings(model, effort, fromProvider, newProvider),
			});
		}
		return { ...item, turnSettings: undefined };
	});

	const switched = {
		...agent,
		toolType: newProvider,
		...providerRouteReset(newProvider),
		...swapProviderOverrides(agent, newProvider),
		// Closed, snoozed, and orphaned tabs too: reopening one must not resume
		// the old provider's session ID under the new provider.
		...mapAgentAiTabs(agent, (tab) =>
			tab.tabProvider === undefined ? switchTabProvider(tab, fromProvider, newProvider) : tab
		),
		...(agent.providerTranslationTabInventory && {
			providerTranslationTabInventory: agent.providerTranslationTabInventory.map((tab) =>
				tab.tabProvider === undefined ? switchTabProvider(tab, fromProvider, newProvider) : tab
			),
		}),
		...(executionQueue && { executionQueue }),
	};

	return { agent: switched as A, unparked };
}
