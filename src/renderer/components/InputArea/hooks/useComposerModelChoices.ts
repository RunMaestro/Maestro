/**
 * useComposerModelChoices - what the composer's model pill and its phone sheet
 * offer for the active tab's provider.
 *
 * The toolbar knows nothing about agents, so the AI composer resolves the
 * agent-dependent parts of the model choice here and hands the toolbar plain
 * values:
 * - `modelOptions`: the provider's models, with Auto after the leading default
 *   entry when Auto can act on this agent (`useAutoModelChoice`).
 * - `autoModelTitle`: Auto's tooltip (which axes it acts on, who decides).
 * - `runOn`: where the model runs when a model source replaces the named
 *   model, or undefined while Auto is picked (Auto chooses the target).
 * - `modelSources`: the hold the menu takes on the agent's model source, so it
 *   lists every Local Models source model (Ollama, LM Studio, the Maestro
 *   server) under the provider's own, the way Edit Agent > Models does, and a
 *   pick sets the AGENT's model source (`setAgentModelSource`). Undefined where
 *   Edit Agent would not offer a source either: a provider with no verified
 *   recipe, an agent on an SSH remote (a loopback source cannot reach it), and a
 *   tab pinned to a provider other than the agent's (the target belongs to the
 *   agent's provider).
 *
 * `agent` is the tab's projection of the agent (`projectTabProvider`), so a tab
 * pinned to another provider, or carrying its own model source, is what is shown.
 * `owner` is the stored agent and the tab the composer writes to.
 */

import { useMemo } from 'react';
import type { Session } from '../../../types';
import type { ModelSourceMenuBinding } from '../../shared/ModelSourceDetails';
import { agentRunOnSupport, type RunOnTarget } from '../../../../shared/local-models/run-on';
import { pickAgentModelSource } from '../../../services/agentModelSource';
import { isSessionRemote } from '../../../utils/sessionHelpers';
import { useSettingsStore } from '../../../stores/settingsStore';
import { useAutoModelChoice } from '../../../hooks/agent/useAutoModelChoice';
import { withAutoModelOption } from '../../../../shared/autoTurn';
import { isAutoModel } from '../../../../shared/autoModel';
import { turnRunOnLabel } from '../../../utils/providerTabSessions';

export interface ComposerModelChoices {
	modelOptions: string[];
	autoModelTitle?: string;
	runOn?: string;
	modelSources?: ModelSourceMenuBinding;
}

const PROVIDER_TARGET: RunOnTarget = { type: 'provider' };

export function useComposerModelChoices(
	agent: Session,
	availableModels: string[],
	currentModel: string | undefined,
	owner?: { session: Session; tabId?: string }
): ComposerModelChoices {
	const autoModel = useAutoModelChoice(agent);
	const endpoints = useSettingsStore((s) => s.localModelEndpoints);
	const modelOptions = useMemo(
		() => withAutoModelOption(availableModels, autoModel),
		[availableModels, autoModel]
	);
	const runOn = useMemo(
		() => (isAutoModel(currentModel) ? undefined : turnRunOnLabel(agent, endpoints)),
		[currentModel, agent, endpoints]
	);
	const ownerSession = owner?.session;
	const ownerTabId = owner?.tabId;
	const sourceAgentId =
		ownerSession &&
		agent.toolType === ownerSession.toolType &&
		!isSessionRemote(ownerSession) &&
		agentRunOnSupport(agent.toolType).supported
			? ownerSession.id
			: undefined;
	const modelSources = useMemo<ModelSourceMenuBinding | undefined>(
		() =>
			sourceAgentId
				? {
						toolType: agent.toolType,
						value: agent.runOn ?? PROVIDER_TARGET,
						onChange: (target) => pickAgentModelSource(sourceAgentId, ownerTabId, target),
					}
				: undefined,
		[sourceAgentId, ownerTabId, agent.toolType, agent.runOn]
	);
	return { modelOptions, autoModelTitle: autoModel?.title, runOn, modelSources };
}
