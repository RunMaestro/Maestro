/**
 * useAgentModelEffortOptions
 *
 * The one place that answers "what models and effort levels can this agent be
 * set to, and what does it fall back to when a tab overrides nothing?".
 *
 * Both the composer's model/effort pills and the keyboard-only Model & Effort
 * modal need the same three answers, and getting them wrong in one surface but
 * not the other would show two different truths for the same tab. The fetch
 * lives here so there is a single request shape, a single stale-guard, and a
 * single fallback story.
 *
 * Effort options use the selected discovery context when supplied: agents expose the list
 * under either `effort` (Claude Code) or `reasoningEffort` (Codex, Copilot-CLI,
 * Factory Droid, Grok), so both keys are probed and whichever the agent defines
 * wins. That keeps this correct as agents are added without touching callers.
 * OpenCode is the exception: its levels belong to the chosen model, so the list
 * is read again when the model changes.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentDiscoveryRequest, AgentDiscoveryResult } from '../../../shared/types';
import { readEffortFromConfig } from '../../utils/agentEffort';
import {
	describeHiddenCodexModels,
	filterModelsForCyberProgram,
	isCodexCyberAccessProgram,
	type CodexAccountAccess,
} from '../../../shared/codexCyberAccess';
import { acpSnapshotKey, type CapabilityAgent } from '../../../shared/acp/capabilities';
import { hasPerModelEffort } from '../../../shared/opencodeModelVariant';
import { useCodexModelAccess } from './useCodexModelAccess';
import { useCapabilitySnapshotStore } from '../../stores/capabilitySnapshotStore';
import { notifyCenterFlash } from '../../stores/centerFlashStore';
import {
	ACP_MODELS_REFRESH_MESSAGE,
	describeModelsRefresh,
	summarizeModelsRefresh,
} from '../../../shared/agentModelsRefresh';
import { useDebouncedValue } from '../utils/useThrottle';
import { antigravitySdkSelection } from '../../../shared/antigravityModels';

/** Stable identity, so an empty answer does not re-render its readers. */
const NO_EFFORTS: string[] = [];

export interface AgentModelEffortOptions {
	/** Model ids the agent offers. Empty when the agent has no model selection. */
	models: string[];
	/** Why some models are missing from `models` (Codex Cyber Access), or null when none are. */
	hiddenModelsNote: string | null;
	/**
	 * The Codex account's model access, for a surface that draws the Daybreak
	 * switch (`useCodexDaybreak`) and so lists every model instead of `models`.
	 * Null for another provider, an SSH agent, or while loading.
	 */
	codexAccess: CodexAccountAccess | null;
	/** Effort levels the agent offers. Empty when the agent has no effort knob. */
	efforts: string[];
	/** Agent-level default model, used when neither tab nor session overrides it. */
	defaultModel: string;
	/** Agent-level default effort, used when neither tab nor session overrides it. */
	defaultEffort: string;
	/**
	 * False until every lookup for this agent has settled. Empty lists mean
	 * "still loading" and "this agent has neither knob" alike, so any surface
	 * that renders an empty state has to wait for this before claiming there is
	 * nothing to show.
	 */
	loaded: boolean;
	/**
	 * Re-run model discovery past the cache (a model just pulled into Ollama,
	 * say) and report the result in a center flash. Every other open picker
	 * picks the new list up from the main-process broadcast.
	 */
	refreshModels: () => Promise<void>;
	/** True while a refresh started by THIS surface is in flight. */
	refreshingModels: boolean;
	modelStatus: AgentDiscoveryResult['status'];
	effortStatus: AgentDiscoveryResult['status'];
}

const NOTHING_OFFERED: readonly string[] = [];

/**
 * What one ACP agent offered in its last session. It comes from the capability snapshot, so
 * the lists change in the picker as soon as the agent reports others.
 */
function useAcpSessionOptions(agent: Partial<CapabilityAgent> | null | undefined) {
	const key = agent?.toolType === 'acp' ? acpSnapshotKey(agent as CapabilityAgent) : undefined;
	const observed = useCapabilitySnapshotStore((s) =>
		key ? s.capabilitySnapshots[key]?.acp?.observed : undefined
	);
	const loaded = useCapabilitySnapshotStore((s) => s.capabilitySnapshotsLoaded);
	const models = observed?.models ?? NOTHING_OFFERED;
	const efforts = observed?.efforts ?? NOTHING_OFFERED;
	return useMemo(
		() => ({ models: [...models], efforts: [...efforts], loaded }),
		[models, efforts, loaded]
	);
}

/**
 * Fetch the effort levels an agent offers at a given model.
 *
 * Grok is not read here: it never discovers from a provider ID alone, so
 * `useAgentModelEffortOptions` reads its levels with the selected context.
 *
 * @param model - The model override in force; empty means the provider-level
 *   configured model. Ignored unless the provider's levels differ per model.
 * @returns `efforts` is empty until the levels of THIS agent and model arrive:
 *   the previous model's list would offer levels the new one may not have.
 */
export function useAgentEffortOptions(
	agentId: string | undefined,
	model: string | undefined,
	options: {
		/**
		 * The agent runs on an SSH host. Per-model levels are read on this machine
		 * and a remote turn is sent without one, so none are offered there.
		 */
		remote?: boolean;
		/**
		 * Bumped by an explicit Refresh. Each new value re-reads the levels once
		 * past the main-process cache, so a partial or failed first read can be
		 * recovered.
		 */
		refreshNonce?: number;
	} = {}
): { efforts: string[]; loaded: boolean } {
	const { remote = false, refreshNonce = 0 } = options;
	const perModel = hasPerModelEffort(agentId);
	const unavailable = perModel && remote;
	const effortModel = perModel ? model || '' : '';
	const key = `${agentId ?? ''}\n${effortModel}`;
	const [result, setResult] = useState<{ key: string | null; efforts: string[] }>({
		key: null,
		efforts: [],
	});

	const handledNonceRef = useRef(refreshNonce);

	useEffect(() => {
		if (!agentId || unavailable) return;
		let stale = false;
		const forceRefresh = refreshNonce !== handledNonceRef.current;
		handledNonceRef.current = refreshNonce;
		const read = (optionKey: string) =>
			(effortModel
				? window.maestro.agents.getConfigOptions(agentId, optionKey, forceRefresh, effortModel)
				: window.maestro.agents.getConfigOptions(agentId, optionKey, forceRefresh)
			).catch(() => [] as string[]);
		void Promise.all([read('effort'), read('reasoningEffort')]).then(
			([effortOpts, reasoningOpts]) => {
				if (stale) return;
				setResult({ key, efforts: effortOpts.length > 0 ? effortOpts : reasoningOpts });
			}
		);
		return () => {
			stale = true;
		};
	}, [agentId, effortModel, key, refreshNonce, unavailable]);

	if (unavailable) return { efforts: NO_EFFORTS, loaded: true };
	const loaded = result.key === key;
	return { efforts: loaded ? result.efforts : NO_EFFORTS, loaded };
}

/**
 * Fetch available models, effort levels, and agent-level defaults for an agent.
 *
 * Uses a stale flag so switching agents can't let a slow response (e.g. the
 * `opencode models` subprocess) from the previous agent overwrite the current
 * agent's list.
 *
 * @param agentId - The agent's tool type, or undefined when no agent is active.
 * @param agent - The agent's own fields that narrow the model list. A Codex
 *   agent with a Daybreak program is offered only the models its account's
 *   `models_cache.json` says accept that program: any other model fails every
 *   turn ("Daybreak is unavailable for model ..."). An ACP agent needs it for any list
 *   at all, because its models belong to the program it runs.
 * @param inForce - The model and effort this surface edits, already resolved by
 *   the caller: a tab falls back to its agent, a queued message does not. An
 *   empty one means the provider-level configured value. Read only for a provider
 *   whose levels differ per model.
 */
export function useAgentModelEffortOptions(
	agentId?: string,
	/** Memoized selected context. Grok never discovers from a provider ID alone. */
	context?: AgentDiscoveryRequest['context'],
	/** The agent whose Codex Cyber Access setting, or whose ACP session, decides the list. */
	agent?: (Partial<CapabilityAgent> & { cyberAccessProgram?: string }) | null,
	inForce?: { model?: string; effort?: string }
): AgentModelEffortOptions {
	const isAcp = agentId === 'acp';
	const acp = useAcpSessionOptions(isAcp ? agent : null);
	const scopedContext = agentId === 'grok' ? context : undefined;
	const debouncedContext = useDebouncedValue(scopedContext, 300);
	// Legacy requests have no context, even while a prior Grok context is debouncing.
	const discoveryContext = agentId === 'grok' ? debouncedContext : undefined;
	const [models, setModels] = useState<string[]>([]);
	const [grokEfforts, setGrokEfforts] = useState<string[]>(NO_EFFORTS);
	const [defaultModel, setDefaultModel] = useState('');
	const [defaultEffort, setDefaultEffort] = useState('');
	const [loaded, setLoaded] = useState(false);
	const [effortRefreshNonce, setEffortRefreshNonce] = useState(0);
	const effortOptions = useAgentEffortOptions(
		agentId === 'grok' ? undefined : agentId,
		inForce?.model,
		{
			remote: !!agent?.sessionSshRemoteConfig?.enabled,
			refreshNonce: effortRefreshNonce,
		}
	);
	const [refreshingModels, setRefreshingModels] = useState(false);
	const [modelStatus, setModelStatus] = useState<AgentDiscoveryResult['status']>('unavailable');
	const [grokEffortStatus, setGrokEffortStatus] =
		useState<AgentDiscoveryResult['status']>('unavailable');
	const [resolvedFor, setResolvedFor] = useState<{
		agentId: string;
		context: typeof context;
	}>();

	// Read after the refresh's await: the surface may have moved to another
	// agent (or another Grok account), and that list must not be overwritten.
	const agentIdRef = useRef(agentId);
	agentIdRef.current = agentId;
	const scopedContextRef = useRef(scopedContext);
	scopedContextRef.current = scopedContext;
	const modelsRef = useRef(models);
	modelsRef.current = models;
	// Bumped whenever a forced discovery's list arrives or is asked for (Refresh
	// here, or a refresh anywhere else). The first, cached discovery can land
	// after one of those, and its older list must not replace the fresh one.
	const forcedModelsGenerationRef = useRef(0);

	useEffect(() => {
		let stale = false;
		setLoaded(false);
		setResolvedFor(undefined);
		setModels([]);
		setGrokEfforts(NO_EFFORTS);
		setDefaultModel('');
		setDefaultEffort('');
		setModelStatus('unavailable');
		setGrokEffortStatus('unavailable');
		if (!agentId || isAcp || (agentId === 'grok' && discoveryContext !== scopedContext)) return;
		const generation = forcedModelsGenerationRef.current;
		const superseded = () => stale || forcedModelsGenerationRef.current !== generation;

		const modelsDone = (
			agentId === 'grok'
				? discoveryContext
					? window.maestro.agents.getModels({ providerId: agentId, context: discoveryContext })
					: Promise.resolve<AgentDiscoveryResult>({ status: 'unavailable', options: [] })
				: window.maestro.agents.getModels(agentId).then((options) => ({
						status: options.length ? ('discovered' as const) : ('unavailable' as const),
						options,
					}))
		)
			.then((fetched) => {
				if (superseded()) return;
				setModels(fetched.options);
				setModelStatus(fetched.status);
			})
			.catch(() => {
				if (!superseded()) setModels([]);
			});

		// Every other provider's levels come from `useAgentEffortOptions`.
		const grokEffortsDone =
			agentId === 'grok' && discoveryContext
				? Promise.all(
						['effort', 'reasoningEffort'].map((key) =>
							window.maestro.agents
								.getConfigOptions({ providerId: agentId, context: discoveryContext }, key)
								.catch((): AgentDiscoveryResult => ({ status: 'unavailable', options: [] }))
						)
					).then(([effortOpts, reasoningOpts]) => {
						if (stale) return;
						const selected =
							effortOpts.status === 'discovered' && effortOpts.options.length > 0
								? effortOpts
								: reasoningOpts.status === 'discovered' || effortOpts.options.length === 0
									? reasoningOpts
									: effortOpts;
						setGrokEfforts(selected.options);
						setGrokEffortStatus(selected.status);
					})
				: Promise.resolve();

		const defaultsDone = window.maestro.agents
			.getConfig(agentId)
			.then((config) => {
				if (stale) return;
				setDefaultModel(config?.model || '');
				setDefaultEffort(readEffortFromConfig(config) ?? '');
			})
			.catch(() => {
				if (stale) return;
				setDefaultModel('');
				setDefaultEffort('');
			});

		Promise.all([modelsDone, grokEffortsDone, defaultsDone]).then(() => {
			if (stale) return;
			setResolvedFor({ agentId, context: discoveryContext });
			setLoaded(true);
		});

		return () => {
			stale = true;
		};
	}, [agentId, isAcp, discoveryContext, scopedContext]);

	// A forced discovery anywhere (Settings, another picker, the CLI) carries
	// the fresh list. Without this a picker that stays mounted - the composer
	// does not remount per tab - kept the list it fetched on first render.
	// Grok lists belong to a selected context, so an unscoped broadcast is never
	// a Grok list.
	useEffect(() => {
		if (!agentId || agentId === 'grok') return;
		return window.maestro.agents.onModelsRefreshed((payload) => {
			// This hook discovers on this machine, so a remote host's list is not ours.
			if (payload.agentId !== agentId || payload.sshRemoteId !== null) return;
			forcedModelsGenerationRef.current += 1;
			setModels(payload.models);
		});
	}, [agentId]);

	const refreshModels = useCallback(async () => {
		const target = agentId;
		if (!target) return;
		if (target === 'acp') {
			notifyCenterFlash({
				message: 'The agent reports its own models',
				detail: ACP_MODELS_REFRESH_MESSAGE,
				color: 'theme',
			});
			return;
		}
		const targetContext = scopedContext;
		// Grok never discovers from a provider ID alone.
		if (target === 'grok' && !targetContext) return;
		const previous = modelsRef.current;
		forcedModelsGenerationRef.current += 1;
		// Re-read the effort levels too: a partial first read leaves the effort
		// control empty, and the model list alone does not bring it back.
		setEffortRefreshNonce((n) => n + 1);
		setRefreshingModels(true);
		try {
			const next: AgentDiscoveryResult =
				target === 'grok' && targetContext
					? await window.maestro.agents.getModels({
							providerId: target,
							forceRefresh: true,
							context: targetContext,
						})
					: await window.maestro.agents.getModels(target, true).then((options) => ({
							status: options.length ? ('discovered' as const) : ('unavailable' as const),
							options,
						}));
			if (agentIdRef.current !== target || scopedContextRef.current !== targetContext) return;
			setModels(next.options);
			setModelStatus(next.status);
			notifyCenterFlash({
				message: 'Models refreshed',
				detail: describeModelsRefresh(summarizeModelsRefresh(previous, next.options)),
				color: 'green',
			});
		} catch (error) {
			if (agentIdRef.current !== target || scopedContextRef.current !== targetContext) return;
			notifyCenterFlash({
				message: 'Could not refresh models',
				detail: error instanceof Error ? error.message : String(error),
				color: 'red',
			});
		} finally {
			setRefreshingModels(false);
		}
	}, [agentId, scopedContext]);

	const program = isCodexCyberAccessProgram(agent?.cyberAccessProgram)
		? agent.cyberAccessProgram
		: null;
	// Unset still needs the read: config.toml's `daybreak = true` decides then.
	const codexAccess = useCodexModelAccess(
		agentId === 'codex' ? agentId : null,
		agent?.customEnvVars,
		!!agent?.sessionSshRemoteConfig?.enabled,
		// A new list means a fresh discovery, so Refresh re-reads this too.
		models
	);
	const { offeredModels, hiddenModelsNote } = useMemo(() => {
		const args = [
			models,
			codexAccess?.models,
			program,
			undefined,
			codexAccess?.daybreakDefault ?? false,
		] as const;
		return {
			offeredModels: filterModelsForCyberProgram(...args),
			hiddenModelsNote: describeHiddenCodexModels(...args)?.note ?? null,
		};
	}, [models, codexAccess, program]);

	// An effort left over from another model stays in the list. Turns leave it off
	// while the model does not list it, but it is still saved, so the user must be
	// able to see it and clear it.
	const currentEffort = inForce?.effort;
	const efforts = useMemo(() => {
		if (agentId === 'grok') return grokEfforts;
		const offered = effortOptions.efforts;
		if (!hasPerModelEffort(agentId) || !currentEffort || offered.includes(currentEffort)) {
			return offered;
		}
		return [...(offered.length > 0 ? offered : ['']), currentEffort];
	}, [agentId, grokEfforts, effortOptions.efforts, currentEffort]);
	const effortsLoaded = agentId === 'grok' || effortOptions.loaded;
	const effortStatus =
		agentId === 'grok'
			? grokEffortStatus
			: effortOptions.efforts.length > 0
				? 'discovered'
				: 'unavailable';

	if (isAcp) {
		return {
			models: acp.models,
			hiddenModelsNote: null,
			codexAccess: null,
			efforts: acp.efforts,
			// The provider has no settings of its own: without a choice the agent decides.
			defaultModel: '',
			defaultEffort: '',
			loaded: acp.loaded,
			refreshModels,
			refreshingModels: false,
			modelStatus: acp.models.length ? 'discovered' : 'unavailable',
			effortStatus: acp.efforts.length ? 'discovered' : 'unavailable',
		};
	}

	// Hide the previous account's lists on the render that changes context,
	// before the effect has a chance to clear them or a consumer validates a pick.
	const current = resolvedFor?.agentId === agentId && resolvedFor?.context === scopedContext;
	return {
		models: current ? offeredModels : [],
		hiddenModelsNote: current ? hiddenModelsNote : null,
		codexAccess,
		efforts: current ? efforts : NO_EFFORTS,
		defaultModel: current ? defaultModel : '',
		defaultEffort: current ? defaultEffort : '',
		loaded: current && loaded && effortsLoaded,
		refreshModels,
		refreshingModels,
		modelStatus: current ? modelStatus : 'unavailable',
		effortStatus: current ? effortStatus : 'unavailable',
	};
}

/**
 * Resolve the model and effort a tab is actually running with.
 *
 * Precedence is tab override > session override > agent default > empty. Every
 * surface that displays or edits these values has to apply the same ladder, so
 * it lives next to the fetch that supplies the last rung.
 */
export function resolveModelEffort(
	tab: { customModel?: string; customEffort?: string } | null | undefined,
	session: { customModel?: string; customEffort?: string } | null | undefined,
	defaults: { defaultModel: string; defaultEffort: string }
): { model: string; effort: string } {
	return {
		model: tab?.customModel || session?.customModel || defaults.defaultModel,
		effort: tab?.customEffort || session?.customEffort || defaults.defaultEffort,
	};
}

/**
 * A resolved model and effort as the pickers show them.
 *
 * Antigravity accepts an effort inside the model id (`gemini-4-neon-high`), and
 * agents saved before its catalogue was split still store that spelling. The
 * pickers list the base model and the effort separately, so an unsplit id
 * matches no row and hides the effort. An explicit effort still wins over the
 * suffix, as it does at launch. For display only: launch paths keep the stored
 * value.
 */
export function shownModelEffort(
	toolType: string | undefined,
	resolved: { model: string; effort: string }
): { model: string; effort: string } {
	if (toolType !== 'antigravity') return resolved;
	const { model = '', effort = '' } = antigravitySdkSelection(resolved.model, resolved.effort);
	return { model, effort };
}

/**
 * The rows of a model picker: '' (inherit the default) first, then what the agent offers. A
 * current model the list lacks (a retired or mistyped id) gets a row too. Without one the
 * highlight sat on '(default)' while Enter saved the missing model again.
 */
export function modelPickerRows(models: string[], currentModel: string): string[] {
	const offered = models.includes('') ? models : ['', ...models];
	return models.length > 0 && !offered.includes(currentModel)
		? ['', currentModel, ...offered.filter(Boolean)]
		: offered;
}
