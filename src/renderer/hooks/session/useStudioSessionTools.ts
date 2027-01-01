import {
	Brain,
	Command,
	Download,
	GitFork,
	Layers,
	List,
	Minimize2,
	Network,
	RefreshCw,
	RotateCcw,
	Terminal,
	type LucideIcon,
} from 'lucide-react';
import type { Session } from '../../types';
import { getHarnessWorkbenchCapabilities } from '../../../shared/ompWorkbench';
import { useAgentCapabilities } from '../agent/useAgentCapabilities';
import { usePhoneLayout } from '../ui/useViewportBreakpoint';
import { useModalStore } from '../../stores/modalStore';
import { openCommandPalette } from '../../services/commandPalette';
import { selectOmpRuntimeForTab, useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { useSettingsStore } from '../../stores/settingsStore';
import { refreshTabFromExternalSession } from '../../services/ompSessionImporter';
import { opensAgentSessions } from '../../../shared/acp/history';

export interface StudioSessionTool {
	id: string;
	label: string;
	icon: LucideIcon;
	hint?: string[];
	onSelect: () => void;
}

/**
 * The tools a thread or agent opens from its menu. They act on the active
 * session, so the menu makes this one active before it runs any of them.
 */
export function useStudioSessionTools(session: Session): {
	viewers: StudioSessionTool[];
	workbench: StudioSessionTool[];
} {
	const { hasCapability } = useAgentCapabilities(
		session,
		session.projectKnowledge?.memoryDirectory
	);
	const phone = usePhoneLayout();
	const shortcuts = useSettingsStore((s) => s.shortcuts);
	const workbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const activeTab = session.aiTabs.find((tab) => tab.id === session.activeTabId);
	const warm = useOmpWorkbenchStore(
		(s) =>
			workbenchEnabled &&
			Boolean(selectOmpRuntimeForTab(s.sessions, session.id, activeTab?.id)?.warm)
	);

	const viewers: StudioSessionTool[] = [];
	if (hasCapability('supportsProjectMemory')) {
		viewers.push({
			id: 'memory',
			label: 'Memory Viewer',
			icon: Brain,
			hint: shortcuts.openMemoryViewer?.keys,
			onSelect: () => useModalStore.getState().openModal('memoryViewer'),
		});
	}
	if (opensAgentSessions(session.toolType, hasCapability('supportsSessionStorage'))) {
		viewers.push({
			id: 'sessions',
			label: 'Agent Sessions',
			icon: List,
			hint: shortcuts.agentSessions?.keys,
			onSelect: () =>
				useModalStore.getState().openModal('agentSessions', { activeAgentSessionId: null }),
		});
	}
	if (phone) {
		viewers.push({
			id: 'quick-actions',
			label: 'Quick Actions',
			icon: Command,
			onSelect: () => openCommandPalette(),
		});
	}

	const workbench: StudioSessionTool[] = [];
	if (!workbenchEnabled) return { viewers, workbench };
	const store = useOmpWorkbenchStore.getState;
	const caps = getHarnessWorkbenchCapabilities(session.toolType);
	const processKey = activeTab ? `${session.id}-ai-${activeTab.id}` : `${session.id}-ai`;
	if (caps.stackConfig || caps.liveModes || caps.liveConfigOptions) {
		workbench.push({
			id: 'omp-roles',
			label: 'Roles, Modes & Agents',
			icon: Layers,
			hint: shortcuts.ompStackSwitcher?.keys,
			onSelect: () => store().setStackPopoverOpen(true),
		});
	}
	if (caps.sessionTree) {
		workbench.push({
			id: 'omp-tree',
			label: 'Session Tree',
			icon: Network,
			hint: shortcuts.ompSessionTree?.keys,
			onSelect: () => store().setTreeModalOpen(true),
		});
	}
	workbench.push(
		{
			id: 'omp-bgjobs',
			label: 'Background Jobs & Workers',
			icon: Terminal,
			hint: shortcuts.ompBackgroundJobs?.keys,
			onSelect: () => store().setBgJobsOpen(true, 'jobs'),
		},
		{
			id: 'omp-import-sessions',
			label: 'Import Recent Sessions',
			icon: Download,
			onSelect: () => store().setImportSessionsOpen(true),
		}
	);
	if (activeTab?.agentSessionId) {
		workbench.push({
			id: 'omp-refresh-session',
			label: 'Refresh Session from Disk',
			icon: RefreshCw,
			onSelect: () => void refreshTabFromExternalSession(session.id, activeTab.id),
		});
	}
	if (warm) {
		if (session.toolType === 'omp' || session.toolType === 'pi') {
			workbench.push({
				id: 'omp-compact',
				label: 'Compact Warm Context',
				icon: Minimize2,
				onSelect: () => void store().compactSession(processKey, activeTab?.id),
			});
		}
		if (caps.sessionFork && session.toolType === 'antigravity') {
			workbench.push({
				id: 'omp-fork',
				label: 'Fork Warm Session',
				icon: GitFork,
				onSelect: () => void store().forkTree(processKey, activeTab?.id),
			});
		}
		workbench.push({
			id: 'omp-reset-warm',
			label: 'Reset Warm Session',
			icon: RotateCcw,
			onSelect: () => void store().resetWarmSession(activeTab?.id, session.id),
		});
	}
	return { viewers, workbench };
}
