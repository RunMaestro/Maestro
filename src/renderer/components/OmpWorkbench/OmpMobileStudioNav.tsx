import { memo } from 'react';
import {
	Command,
	Download,
	GitFork,
	Layers,
	Minimize2,
	Network,
	RefreshCw,
	RotateCcw,
	Sparkles,
	Terminal,
} from 'lucide-react';
import type { AITab, Session, Theme } from '../../types';
import { getHarnessWorkbenchCapabilities } from '../../../shared/ompWorkbench';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { useModalStore } from '../../stores/modalStore';
import {
	externalSyncTabKey,
	selectOmpRuntimeForTab,
	useOmpWorkbenchStore,
} from '../../stores/ompWorkbenchStore';
import { refreshTabFromExternalSession } from '../../services/ompSessionImporter';
import { PhoneBottomSheet } from '../ui/PhoneBottomSheet';

interface OmpMobileStudioNavProps {
	theme: Theme;
	session: Session;
	activeTab: AITab | null;
	isMobileLandscape?: boolean;
	onInterrupt?: () => void;
}

/**
 * Studio Mobile Workbench Action Sheet (`PhoneBottomSheet`) for web-desktop
 * phones (`< 640px`). Owns workspace and turn-scoped Workbench utilities
 * cleanly without duplicating agent-level actions from the header "..." sheet.
 */
export const OmpMobileStudioNav = memo(function OmpMobileStudioNav({
	theme,
	session,
	activeTab,
	isMobileLandscape = false,
}: OmpMobileStudioNavProps) {
	const studio = useSettingsStore(selectStudioEnabled);
	const ompWorkbenchEnabled = useSettingsStore((s) => Boolean(s.encoreFeatures.ompWorkbench));
	const isPhone = usePhoneLayout();

	const toolsOpen = useOmpWorkbenchStore((s) => s.mobileToolsSheetOpen);
	const setToolsOpen = useOmpWorkbenchStore((s) => s.setMobileToolsSheetOpen);

	const runtime = useOmpWorkbenchStore((s) =>
		selectOmpRuntimeForTab(s.sessions, session.id, activeTab?.id)
	);
	const tabSyncKey = activeTab?.id ? externalSyncTabKey(session.id, activeTab.id) : null;
	const outOfSync = useOmpWorkbenchStore((s) =>
		tabSyncKey ? Boolean(s.externalSyncByTab[tabSyncKey]?.outOfSync) : false
	);
	const runningCount = useOmpWorkbenchStore((s) => {
		let count = 0;
		for (const item of Object.values(s.sessions)) {
			for (const job of item.jobs) {
				if (job.status === 'running') count += 1;
			}
			for (const sub of item.subagents) {
				if (sub.status === 'running') count += 1;
			}
		}
		return count;
	});

	if (!studio || !ompWorkbenchEnabled || !isPhone || isMobileLandscape || !toolsOpen) {
		return null;
	}

	const caps = getHarnessWorkbenchCapabilities(session.toolType);
	const processKey = activeTab ? `${session.id}-ai-${activeTab.id}` : `${session.id}-ai`;
	const activeMode =
		runtime?.liveState?.currentModeId && runtime.liveState.currentModeId !== 'default'
			? runtime.liveState.currentModeId.replace(/-/g, ' ')
			: null;

	const runTool = (fn: () => void) => {
		setToolsOpen(false);
		fn();
	};

	const subtitle = [session.name, runtime?.warm ? 'Warm' : null, activeMode ? activeMode : null]
		.filter(Boolean)
		.join(' · ');

	const hasTurnControls =
		caps.stackConfig ||
		caps.liveModes ||
		caps.liveConfigOptions ||
		caps.sessionTree ||
		runtime?.warm;

	return (
		<PhoneBottomSheet
			open={toolsOpen}
			onClose={() => setToolsOpen(false)}
			theme={theme}
			ariaLabel="Studio Tools"
			title="Studio Tools"
			subtitle={subtitle}
			scrimArmMs={0}
			maxHeight="76dvh"
			testId="studio-mobile-tools-sheet"
		>
			<div className="px-3 py-2.5 flex flex-col gap-3">
				{outOfSync && activeTab?.agentSessionId && (
					<button
						type="button"
						onClick={() =>
							runTool(() => {
								void refreshTabFromExternalSession(session.id, activeTab.id);
							})
						}
						className="w-full min-h-[52px] px-3.5 py-2.5 rounded-xl flex items-center gap-3 text-left border transition-opacity active:opacity-80"
						style={{
							borderColor: `${theme.colors.warning}55`,
							backgroundColor: `${theme.colors.warning}14`,
							color: theme.colors.warning,
						}}
					>
						<RefreshCw className="w-4 h-4 shrink-0" />
						<div className="flex-1 min-w-0">
							<div className="text-sm font-semibold leading-snug">Updated externally</div>
							<div className="text-xs opacity-85 leading-snug">
								Reload latest transcript from disk
							</div>
						</div>
					</button>
				)}

				<div className="flex flex-col gap-0.5">
					<div
						className="px-2 pb-1 text-2xs font-semibold uppercase tracking-wider opacity-70"
						style={{ color: theme.colors.textDim }}
					>
						Workspace
					</div>

					<button
						type="button"
						onClick={() =>
							runTool(() => useOmpWorkbenchStore.getState().setImportSessionsOpen(true))
						}
						className="w-full min-h-[50px] px-3 py-2 rounded-xl flex items-center gap-3 text-left active:bg-[var(--studio-active,var(--bg-hover-wash))] transition-colors"
						style={{ color: theme.colors.textMain }}
					>
						<Download className="w-4 h-4 shrink-0" style={{ color: theme.colors.accent }} />
						<div className="flex-1 min-w-0">
							<div className="text-sm font-medium leading-snug">Import Sessions</div>
							<div className="text-xs opacity-65 truncate">
								Bring recent CLI sessions into Maestro
							</div>
						</div>
					</button>

					<button
						type="button"
						onClick={() =>
							runTool(() => useOmpWorkbenchStore.getState().setScratchpadLauncherOpen(true))
						}
						className="w-full min-h-[50px] px-3 py-2 rounded-xl flex items-center gap-3 text-left active:bg-[var(--studio-active,var(--bg-hover-wash))] transition-colors"
						style={{ color: theme.colors.textMain }}
					>
						<Sparkles className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
						<div className="flex-1 min-w-0">
							<div className="text-sm font-medium leading-snug">New Scratchpad</div>
							<div className="text-xs opacity-65 truncate">Start an isolated scratchpad thread</div>
						</div>
					</button>

					<button
						type="button"
						onClick={() =>
							runTool(() => useOmpWorkbenchStore.getState().setBgJobsOpen(true, 'jobs'))
						}
						className="w-full min-h-[50px] px-3 py-2 rounded-xl flex items-center gap-3 text-left active:bg-[var(--studio-active,var(--bg-hover-wash))] transition-colors"
						style={{ color: theme.colors.textMain }}
					>
						<Terminal className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
						<div className="flex-1 min-w-0">
							<div className="text-sm font-medium leading-snug">Background Jobs</div>
							<div className="text-xs opacity-65 truncate">
								{runningCount > 0
									? `${runningCount} active background task${runningCount === 1 ? '' : 's'}`
									: 'Inspect background jobs and workers'}
							</div>
						</div>
						{runningCount > 0 && (
							<span
								className="px-2 py-0.5 rounded-full text-xs font-semibold tabular-nums shrink-0"
								style={{
									backgroundColor: `${theme.colors.warning}22`,
									color: theme.colors.warning,
								}}
							>
								{runningCount}
							</span>
						)}
					</button>

					<button
						type="button"
						onClick={() =>
							runTool(() =>
								useModalStore.getState().openModal('quickAction', { initialMode: 'main' })
							)
						}
						className="w-full min-h-[50px] px-3 py-2 rounded-xl flex items-center gap-3 text-left active:bg-[var(--studio-active,var(--bg-hover-wash))] transition-colors"
						style={{ color: theme.colors.textMain }}
					>
						<Command className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
						<div className="flex-1 min-w-0">
							<div className="text-sm font-medium leading-snug">Quick Actions</div>
							<div className="text-xs opacity-65 truncate">
								Search commands, tabs, and shortcuts
							</div>
						</div>
					</button>
				</div>

				{hasTurnControls && (
					<div
						className="flex flex-col gap-0.5 pt-2.5 border-t"
						style={{ borderColor: theme.colors.border }}
					>
						<div
							className="px-2 pb-1 text-2xs font-semibold uppercase tracking-wider opacity-70"
							style={{ color: theme.colors.textDim }}
						>
							Session Controls
						</div>

						{(caps.stackConfig || caps.liveModes || caps.liveConfigOptions) && (
							<button
								type="button"
								onClick={() =>
									runTool(() => useOmpWorkbenchStore.getState().setStackPopoverOpen(true))
								}
								className="w-full min-h-[50px] px-3 py-2 rounded-xl flex items-center gap-3 text-left active:bg-[var(--studio-active,var(--bg-hover-wash))] transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Layers className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
								<div className="flex-1 min-w-0">
									<div className="text-sm font-medium leading-snug">Roles, Modes & Agents</div>
									<div className="text-xs opacity-65 truncate">
										Switch model roles and agent modes
									</div>
								</div>
								{activeMode && (
									<span
										className="px-2 py-0.5 rounded-full text-xs capitalize shrink-0"
										style={{
											backgroundColor: `${theme.colors.accent}20`,
											color: theme.colors.accent,
										}}
									>
										{activeMode}
									</span>
								)}
							</button>
						)}

						{caps.sessionTree && (
							<button
								type="button"
								onClick={() =>
									runTool(() => useOmpWorkbenchStore.getState().setTreeModalOpen(true))
								}
								className="w-full min-h-[50px] px-3 py-2 rounded-xl flex items-center gap-3 text-left active:bg-[var(--studio-active,var(--bg-hover-wash))] transition-colors"
								style={{ color: theme.colors.textMain }}
							>
								<Network className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
								<div className="flex-1 min-w-0">
									<div className="text-sm font-medium leading-snug">Session Tree</div>
									<div className="text-xs opacity-65 truncate">Inspect branches and fork turns</div>
								</div>
							</button>
						)}

						{runtime?.warm && (
							<>
								{(session.toolType === 'omp' || session.toolType === 'pi') && (
									<button
										type="button"
										onClick={() =>
											runTool(() => {
												void useOmpWorkbenchStore
													.getState()
													.compactSession(processKey, activeTab?.id);
											})
										}
										className="w-full min-h-[48px] px-3 py-2 rounded-xl flex items-center gap-3 text-left active:bg-[var(--studio-active,var(--bg-hover-wash))] transition-colors"
										style={{ color: theme.colors.textMain }}
									>
										<Minimize2
											className="w-4 h-4 shrink-0"
											style={{ color: theme.colors.textDim }}
										/>
										<span className="flex-1 text-sm font-medium">Compact Warm Context</span>
									</button>
								)}
								{caps.sessionFork && session.toolType === 'antigravity' && (
									<button
										type="button"
										onClick={() =>
											runTool(() => {
												void useOmpWorkbenchStore.getState().forkTree(processKey, activeTab?.id);
											})
										}
										className="w-full min-h-[48px] px-3 py-2 rounded-xl flex items-center gap-3 text-left active:bg-[var(--studio-active,var(--bg-hover-wash))] transition-colors"
										style={{ color: theme.colors.textMain }}
									>
										<GitFork className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
										<span className="flex-1 text-sm font-medium">Fork Warm Session</span>
									</button>
								)}
								<button
									type="button"
									onClick={() =>
										runTool(() => {
											void useOmpWorkbenchStore
												.getState()
												.resetWarmSession(activeTab?.id, session.id);
										})
									}
									className="w-full min-h-[48px] px-3 py-2 rounded-xl flex items-center gap-3 text-left active:bg-[var(--studio-active,var(--bg-hover-wash))] transition-colors"
									style={{ color: theme.colors.textMain }}
								>
									<RotateCcw className="w-4 h-4 shrink-0" style={{ color: theme.colors.textDim }} />
									<span className="flex-1 text-sm font-medium">Reset Warm Session</span>
								</button>
							</>
						)}
					</div>
				)}
			</div>
		</PhoneBottomSheet>
	);
});
