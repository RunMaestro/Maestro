/**
 * useTabModelSourceBinding - a quick model picker's hold on ONE TAB's model
 * source, so the picker lists every Local Models source model (Ollama, LM
 * Studio, the Maestro server) under the provider's own, as Edit Agent > Models
 * does, and a pick sets the tab's own target (`pickTabModelSource`), leaving the
 * agent and its other tabs alone.
 *
 * The composer's model pill, its phone sheet and the model and effort console
 * (`ModelEffortModal`) all bind through here, so the three cannot disagree
 * about which tabs may run on a source.
 *
 * Undefined where no source can run: a provider with no verified recipe, an
 * agent on an SSH remote (`setTabSettings` refuses a source there), a hosted
 * agent (its turns run on its host, and a model source is this machine's:
 * `CONDUCTOR_ONLY_SETTINGS`), a tab pinned to a provider other than the agent's,
 * and a caller with no stored agent or tab to write to.
 *
 * `agent` is the tab's projection of the agent (`projectTabProvider`), so a tab
 * carrying its own model source is what is shown. `owner` is the stored agent
 * and the tab a pick is written to. An `onChange` on it takes the pick instead of
 * the tab: Edit Queued Message writes its own draft, by the same rule on which
 * tabs may run on a source.
 */

import { useMemo } from 'react';
import type { Session } from '../../types';
import type { ModelSourceMenuBinding } from '../../components/shared/ModelSourceDetails';
import { agentRunOnSupport, type RunOnTarget } from '../../../shared/local-models/run-on';
import { pickTabModelSource } from '../../services/tabModelSource';
import { isSessionRemote } from '../../utils/sessionHelpers';
import { readLiftedTo } from '../../../shared/maestro-lib/agents/lift-pointer';

const PROVIDER_TARGET: RunOnTarget = { type: 'provider' };

export function useTabModelSourceBinding(
	agent: Session | undefined,
	owner?: {
		session: Session | undefined;
		tabId?: string;
		/** Keep this stable: the binding is rebuilt when it changes. */
		onChange?: (target: RunOnTarget) => void;
	}
): ModelSourceMenuBinding | undefined {
	const ownerSession = owner?.session;
	const ownerTabId = owner?.tabId;
	const ownerOnChange = owner?.onChange;
	const sourceAgentId =
		agent &&
		ownerSession &&
		ownerTabId &&
		agent.toolType === ownerSession.toolType &&
		!isSessionRemote(ownerSession) &&
		!readLiftedTo(ownerSession.liftedTo) &&
		agentRunOnSupport(agent.toolType).supported
			? ownerSession.id
			: undefined;
	const toolType = agent?.toolType;
	const runOn = agent?.runOn;
	return useMemo<ModelSourceMenuBinding | undefined>(
		() =>
			sourceAgentId && ownerTabId && toolType
				? {
						toolType,
						value: runOn ?? PROVIDER_TARGET,
						onChange:
							ownerOnChange ?? ((target) => pickTabModelSource(sourceAgentId, ownerTabId, target)),
					}
				: undefined,
		[sourceAgentId, ownerTabId, ownerOnChange, toolType, runOn]
	);
}
