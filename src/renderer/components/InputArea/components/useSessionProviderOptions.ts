import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgentConfig, AITab, Session, ToolType } from '../../../types';
import { usePickableProviderIds } from '../../../hooks/agent/usePickableProviderIds';
import { useAgentStore } from '../../../stores/agentStore';
import { useStudioThreadsStore } from '../../../stores/studioThreadsStore';
import {
	detectAgentsForSshRemote,
	inlineProviderSwitchBlocker,
	providerExecutionLocationKey,
	switchSessionProviderInline,
} from '../../../services/studioProviderSwitch';
import { resolveDefaultConversationProvider } from '../../../utils/studioThreads';
import { logger } from '../../../utils/logger';

export interface SessionProviderOptions {
	activeTab: AITab | undefined;
	visibleTabCount: number;
	agentsDetected: boolean;
	switchBlocker: string | null;
	isDisabled: boolean;
	hasPriorTurns: boolean;
	providerChoices: ToolType[];
	parkedProviderIds: Set<ToolType>;
	effectiveDefaultCli: ToolType | null;
	setDefaultCli: (provider: ToolType) => void;
	selectProvider: (destination: ToolType) => void;
}

/**
 * Shared provider inventory + inline switch state for Studio's CLI picker
 * (used by both the desktop composer popover and the mobile options sheet).
 */
export function useSessionProviderOptions(
	session: Session | undefined,
	enabled: boolean
): SessionProviderOptions {
	const [remoteInventory, setRemoteInventory] = useState<{
		key: string;
		agents: AgentConfig[];
	} | null>(null);

	const availableAgents = useAgentStore((s) => s.availableAgents);
	const agentsDetected = useAgentStore((s) => s.agentsDetected);
	const refreshAgents = useAgentStore((s) => s.refreshAgents);
	const savedDefaultCli = useStudioThreadsStore((s) => s.defaultCli);
	const setDefaultCli = useStudioThreadsStore((s) => s.setDefaultCli);

	const executionLocationKey = providerExecutionLocationKey(session);

	useEffect(() => {
		if (!enabled || executionLocationKey === 'none') {
			setRemoteInventory(null);
			return;
		}
		if (!executionLocationKey.startsWith('ssh:')) {
			setRemoteInventory(null);
			if (!agentsDetected) {
				void refreshAgents().catch((error) => {
					logger.warn('[useSessionProviderOptions] Failed to refresh detected CLIs', undefined, {
						error,
					});
				});
			}
			return;
		}
		const targetRemoteId = executionLocationKey.slice('ssh:'.length);
		let cancelled = false;
		void detectAgentsForSshRemote(targetRemoteId)
			.then((detected) => {
				if (cancelled) return;
				setRemoteInventory({ key: executionLocationKey, agents: detected });
			})
			.catch((error) => {
				logger.warn('[useSessionProviderOptions] Failed to refresh detected CLIs', undefined, {
					error,
				});
			});
		return () => {
			cancelled = true;
		};
	}, [enabled, executionLocationKey, agentsDetected, refreshAgents]);

	const activeTab = useMemo(() => {
		if (!session) return undefined;
		return session.aiTabs.find((t) => t.id === session.activeTabId) ?? session.aiTabs[0];
	}, [session]);

	const visibleTabCount = useMemo(
		() => (session ? session.aiTabs.filter((t) => !t.hidden).length : 0),
		[session]
	);

	const switchBlocker = useMemo(() => inlineProviderSwitchBlocker(session), [session]);
	const isDisabled = switchBlocker !== null;

	const hasPriorTurns = !!session?.aiTabs.some((tab) =>
		tab.logs.some(
			(entry) =>
				(entry.source === 'user' || entry.source === 'stdout' || entry.source === 'ai') &&
				entry.text.trim().length > 0
		)
	);

	// Never expose local or another SSH host's inventory while this host's scan
	// is still pending; retain only the session's current provider until ready.
	const effectiveAgents = executionLocationKey.startsWith('ssh:')
		? remoteInventory?.key === executionLocationKey
			? remoteInventory.agents
			: []
		: availableAgents;

	const pickableIds = usePickableProviderIds();
	const providerChoices = useMemo(() => {
		const pickableSet = new Set<string>(pickableIds);
		const installed = effectiveAgents
			.filter(
				(a) =>
					a.available &&
					a.id !== 'terminal' &&
					!a.id.startsWith('__') &&
					(pickableSet.has(a.id) || a.id === session?.toolType)
			)
			.map((a) => a.id as ToolType);
		const deduped = new Set<ToolType>(installed);
		if (session && session.toolType !== 'terminal') {
			deduped.add(session.toolType);
		}
		return [...deduped];
	}, [effectiveAgents, pickableIds, session]);

	const parkedProviderIds = useMemo(() => {
		const parked = new Set<ToolType>();
		if (!activeTab?.providerSessions) return parked;
		for (const [key, slot] of Object.entries(activeTab.providerSessions)) {
			if (slot?.agentSessionId) {
				parked.add(key as ToolType);
			}
		}
		return parked;
	}, [activeTab]);

	const effectiveDefaultCli = useMemo(
		() => resolveDefaultConversationProvider(savedDefaultCli, effectiveAgents, agentsDetected),
		[savedDefaultCli, effectiveAgents, agentsDetected]
	);

	const selectProvider = useCallback(
		(destination: ToolType) => {
			if (!session || destination === session.toolType) return;
			switchSessionProviderInline(session.id, destination);
		},
		[session]
	);

	return {
		activeTab,
		visibleTabCount,
		agentsDetected,
		switchBlocker,
		isDisabled,
		hasPriorTurns,
		providerChoices,
		parkedProviderIds,
		effectiveDefaultCli,
		setDefaultCli,
		selectProvider,
	};
}
