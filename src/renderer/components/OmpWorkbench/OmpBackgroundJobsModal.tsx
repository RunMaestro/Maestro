import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Bot, CheckCircle2, CircleSlash, Square, Terminal, XCircle } from 'lucide-react';
import type { Theme } from '../../types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { Modal } from '../ui/Modal';
import { useOmpWorkbenchStore } from '../../stores/ompWorkbenchStore';
import { selectStudioEnabled, useSettingsStore } from '../../stores/settingsStore';
import { formatShortcutKeys } from '../../utils/shortcutFormatter';
import { formatElapsedTimeColon } from '../../../shared/formatters';
import { usePhoneLayout } from '../../hooks/ui/useViewportBreakpoint';
import { useEventListener } from '../../hooks/utils/useEventListener';
import { isTextInputTarget } from '../../utils/messageScrollNavigation';
import type { OmpBackgroundJob, OmpSubagentPreview } from '../../../shared/ompWorkbench';

interface OmpBackgroundJobsModalProps {
	theme: Theme;
	isOpen: boolean;
	activeSessionId?: string;
	onClose: () => void;
}

type JobsTab = 'jobs' | 'subagents';

/**
 * Interactive Background Jobs & Subagents drawer (`Alt+J` / `/bgjobs`) modeled
 * on OMP's `jobs-viewer.ts` overlay: Up/Down select, `x` cancels a running job,
 * live output tail stays selectable (`select-text`), Esc closes.
 */
export function OmpBackgroundJobsModal({
	theme,
	isOpen,
	activeSessionId,
	onClose,
}: OmpBackgroundJobsModalProps) {
	const studio = useSettingsStore(selectStudioEnabled);
	const isPhone = usePhoneLayout() && studio;
	const sessions = useOmpWorkbenchStore((s) => s.sessions);
	const bgJobsInitialTab = useOmpWorkbenchStore((s) => s.bgJobsInitialTab);
	const hydrate = useOmpWorkbenchStore((s) => s.hydrate);
	const cancelJob = useOmpWorkbenchStore((s) => s.cancelJob);
	const cancelSubagent = useOmpWorkbenchStore((s) => s.cancelSubagent);
	const stopActiveTurn = useOmpWorkbenchStore((s) => s.stopActiveTurn);
	const bgJobsShortcut = useSettingsStore((s) => s.shortcuts.ompBackgroundJobs);
	const [activeTab, setActiveTab] = useState<JobsTab>(bgJobsInitialTab);
	const [onlyCurrentSession, setOnlyCurrentSession] = useState(false);
	const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
	const [now, setNow] = useState(() => Date.now());
	const jobRowRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

	useEffect(() => {
		if (!isOpen) return;
		setActiveTab(bgJobsInitialTab);
		void hydrate();
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, [isOpen, bgJobsInitialTab, hydrate]);

	const allJobs = useMemo<OmpBackgroundJob[]>(() => {
		const list: OmpBackgroundJob[] = [];
		for (const state of Object.values(sessions)) {
			if (onlyCurrentSession && activeSessionId && !state.sessionId.startsWith(activeSessionId)) {
				continue;
			}
			list.push(...state.jobs);
		}
		return list.sort((a, b) => {
			if (a.status === 'running' && b.status !== 'running') return -1;
			if (a.status !== 'running' && b.status === 'running') return 1;
			return b.startedAt - a.startedAt;
		});
	}, [sessions, onlyCurrentSession, activeSessionId]);

	const allSubagents = useMemo<OmpSubagentPreview[]>(() => {
		const list: OmpSubagentPreview[] = [];
		for (const state of Object.values(sessions)) {
			if (onlyCurrentSession && activeSessionId && !state.sessionId.startsWith(activeSessionId)) {
				continue;
			}
			list.push(...state.subagents);
		}
		return list.sort((a, b) => {
			if (a.status === 'running' && b.status !== 'running') return -1;
			if (a.status !== 'running' && b.status === 'running') return 1;
			return b.startedAt - a.startedAt;
		});
	}, [sessions, onlyCurrentSession, activeSessionId]);

	const selectedJob = useMemo(() => {
		if (allJobs.length === 0) return null;
		return allJobs.find((j) => j.id === selectedJobId) ?? allJobs[0];
	}, [allJobs, selectedJobId]);

	const canCancelJobIndividually = (job: OmpBackgroundJob): boolean => {
		const sessionState = sessions[job.sessionId];
		const provider = sessionState?.provider ?? 'omp';
		if (provider !== 'omp' && provider !== 'pi') return false;
		if (job.type !== 'bash') return false;
		const runningInSession = (sessionState?.jobs ?? []).filter((j) => j.status === 'running');
		return runningInSession.length <= 1;
	};

	const canCancelSubagentIndividually = (sub: OmpSubagentPreview): boolean => {
		const provider = sessions[sub.sessionId]?.provider ?? 'omp';
		return provider === 'omp';
	};

	const triggerJobCancelOrStop = (job: OmpBackgroundJob) => {
		if (canCancelJobIndividually(job)) {
			void cancelJob(job.sessionId, job.id);
		} else {
			void stopActiveTurn(job.sessionId, job.tabId);
		}
	};
	const runningJobsCount = allJobs.filter((j) => j.status === 'running').length;
	const runningSubsCount = allSubagents.filter((s) => s.status === 'running').length;

	useEventListener(
		'keydown',
		(event) => {
			const e = event as KeyboardEvent;
			if (isTextInputTarget(e.target)) return;
			if (e.key === 'ArrowDown' && allJobs.length > 0) {
				e.preventDefault();
				const idx = selectedJob ? allJobs.findIndex((j) => j.id === selectedJob.id) : -1;
				const next = allJobs[Math.min(allJobs.length - 1, idx + 1)];
				if (next) setSelectedJobId(next.id);
			} else if (e.key === 'ArrowUp' && allJobs.length > 0) {
				e.preventDefault();
				const idx = selectedJob ? allJobs.findIndex((j) => j.id === selectedJob.id) : 0;
				const prev = allJobs[Math.max(0, idx - 1)];
				if (prev) setSelectedJobId(prev.id);
			} else if ((e.key === 'x' || e.key === 'X') && selectedJob?.status === 'running') {
				e.preventDefault();
				if (canCancelJobIndividually(selectedJob)) {
					void cancelJob(selectedJob.sessionId, selectedJob.id);
				} else {
					void stopActiveTurn(selectedJob.sessionId, selectedJob.tabId);
				}
			}
		},
		{ enabled: isOpen && activeTab === 'jobs' }
	);

	useEffect(() => {
		if (!isOpen || !selectedJob) return;
		jobRowRefs.current.get(selectedJob.id)?.scrollIntoView({ block: 'nearest' });
	}, [isOpen, selectedJob]);

	if (!isOpen) return null;

	const shortcutLabel = bgJobsShortcut?.keys?.length ? formatShortcutKeys(bgJobsShortcut.keys) : '';

	const statusIcon = (status: OmpBackgroundJob['status']) => {
		if (status === 'running') {
			return (
				<Activity className="w-3.5 h-3.5 animate-pulse" style={{ color: theme.colors.warning }} />
			);
		}
		if (status === 'completed') {
			return <CheckCircle2 className="w-3.5 h-3.5" style={{ color: theme.colors.success }} />;
		}
		if (status === 'cancelled') {
			return <CircleSlash className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />;
		}
		return <XCircle className="w-3.5 h-3.5" style={{ color: theme.colors.error }} />;
	};

	const modalFooter = (
		<div
			className="w-full flex items-center justify-between text-xs-plus select-none"
			style={{ color: theme.colors.textDim }}
		>
			<span>Up/Down select · x cancel running job · Esc close</span>
			{shortcutLabel && <span>Shortcut: {shortcutLabel}</span>}
		</div>
	);

	return (
		<Modal
			theme={theme}
			title={isPhone ? 'Background jobs' : 'Background Jobs & Workers'}
			subtitle={
				isPhone
					? `${runningJobsCount + runningSubsCount} of ${allJobs.length + allSubagents.length} running`
					: `${runningJobsCount} running job${runningJobsCount === 1 ? '' : 's'} · ${runningSubsCount} active worker${runningSubsCount === 1 ? '' : 's'}`
			}
			priority={MODAL_PRIORITIES.OMP_BACKGROUND_JOBS}
			onClose={onClose}
			headerIcon={<Terminal className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			width={920}
			defaultSize={{ width: 920, height: 640 }}
			minSize={{ width: 640, height: 420 }}
			maxHeight="88vh"
			closeOnBackdropClick={true}
			contentClassName="p-4 flex flex-col flex-1 min-h-0 overflow-hidden"
			footer={isPhone ? undefined : modalFooter}
			resizeKey="omp-background-jobs"
		>
			<div className="select-none flex flex-col gap-3 flex-1 min-h-0">
				{/* Top bar: tabs + scope toggle */}
				<div data-jobs-controls className="flex items-center justify-between gap-2">
					<div className="flex items-center gap-1.5" role="tablist" aria-label="Background work">
						<button
							type="button"
							role="tab"
							aria-selected={activeTab === 'jobs'}
							onClick={() => setActiveTab('jobs')}
							className="px-2.5 py-1 rounded text-xs font-medium transition-colors"
							style={{
								backgroundColor: activeTab === 'jobs' ? `${theme.colors.accent}22` : 'transparent',
								color: activeTab === 'jobs' ? theme.colors.accent : theme.colors.textDim,
								border: `1px solid ${activeTab === 'jobs' ? theme.colors.accent : theme.colors.border}`,
							}}
						>
							Jobs ({allJobs.length})
						</button>
						<button
							type="button"
							role="tab"
							aria-selected={activeTab === 'subagents'}
							onClick={() => setActiveTab('subagents')}
							className="px-2.5 py-1 rounded text-xs font-medium transition-colors flex items-center gap-1.5"
							style={{
								backgroundColor:
									activeTab === 'subagents' ? `${theme.colors.accent}22` : 'transparent',
								color: activeTab === 'subagents' ? theme.colors.accent : theme.colors.textDim,
								border: `1px solid ${activeTab === 'subagents' ? theme.colors.accent : theme.colors.border}`,
							}}
						>
							<Bot className="w-3.5 h-3.5" />
							{isPhone ? 'Workers' : 'Subagents'} ({allSubagents.length})
						</button>
					</div>

					{activeSessionId && (
						<label
							className="flex items-center gap-1.5 text-xs cursor-pointer"
							style={{ color: theme.colors.textDim }}
						>
							<input
								type="checkbox"
								checked={onlyCurrentSession}
								onChange={(e) => setOnlyCurrentSession(e.target.checked)}
								style={{
									accentColor: theme.colors.accent,
									colorScheme: theme.mode === 'light' ? 'light' : 'dark',
								}}
							/>
							Current agent only
						</label>
					)}
				</div>

				{activeTab === 'jobs' ? (
					allJobs.length === 0 ? (
						<div
							className="flex-1 flex flex-col items-center justify-center rounded-lg border p-8 text-center"
							style={{
								borderColor: theme.colors.border,
								backgroundColor: theme.colors.bgMain,
								color: theme.colors.textDim,
							}}
						>
							<Terminal className="w-6 h-6 mb-2 opacity-60" />
							<p className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								No background jobs
							</p>
							<p className="text-xs mt-1 max-w-md">
								Commands running in the background appear here with their output.
								{!isPhone && shortcutLabel
									? ` Press ${shortcutLabel} anytime to inspect or cancel them.`
									: ''}
							</p>
						</div>
					) : (
						<div className="flex flex-col sm:grid sm:grid-cols-12 gap-3 flex-1 min-h-0">
							{/* Job list */}
							{(!isPhone || allJobs.length > 1) && (
								<div
									className="max-h-[38%] sm:max-h-none sm:col-span-5 rounded-lg border overflow-y-auto divide-y min-h-0 shrink-0"
									style={{
										borderColor: theme.colors.border,
										backgroundColor: theme.colors.bgMain,
									}}
								>
									{allJobs.map((job) => {
										const isSelected = selectedJob?.id === job.id;
										const elapsedSec = Math.floor(
											Math.max(0, (job.endedAt ?? now) - job.startedAt) / 1000
										);
										return (
											<button
												key={`${job.sessionId}:${job.id}`}
												ref={(el) => {
													if (el) jobRowRefs.current.set(job.id, el);
													else jobRowRefs.current.delete(job.id);
												}}
												type="button"
												onClick={() => setSelectedJobId(job.id)}
												className="w-full text-left px-3 py-2.5 flex items-start gap-2 hover:bg-[var(--bg-hover-wash)] transition-colors cursor-pointer"
												style={{
													backgroundColor: isSelected ? `${theme.colors.accent}18` : 'transparent',
													borderColor: theme.colors.border,
												}}
											>
												<span className="mt-0.5 shrink-0">{statusIcon(job.status)}</span>
												<div className="min-w-0 flex-1">
													<div
														className="text-xs font-medium truncate"
														style={{ color: theme.colors.textMain }}
													>
														{job.label}
													</div>
													<div
														className="text-xs-plus flex items-center gap-2 mt-0.5"
														style={{ color: theme.colors.textDim }}
													>
														<span>{job.type}</span>
														<span>{formatElapsedTimeColon(elapsedSec)}</span>
														<span>{job.status}</span>
													</div>
												</div>
											</button>
										);
									})}
								</div>
							)}

							{/* Live output detail */}
							<div
								className="flex-1 sm:col-span-7 rounded-lg border flex flex-col overflow-hidden min-h-0"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgMain,
								}}
							>
								{selectedJob && (
									<>
										<div
											className="px-3 py-2.5 border-b flex items-center justify-between gap-2 shrink-0"
											data-job-detail-heading
											style={{ borderColor: theme.colors.border }}
										>
											<div className="min-w-0 flex-1">
												<div className="flex items-center gap-2 min-w-0">
													{statusIcon(selectedJob.status)}
													<div
														className="text-xs font-semibold truncate select-text"
														style={{ color: theme.colors.textMain }}
													>
														{isPhone && allJobs.length > 1 ? 'Output' : selectedJob.label}
													</div>
													<span
														className="text-2xs px-1.5 py-0.5 rounded font-mono shrink-0"
														style={{
															backgroundColor: `${theme.colors.border}55`,
															color: theme.colors.textDim,
														}}
													>
														{isPhone
															? `${selectedJob.status} · ${formatElapsedTimeColon(Math.floor(Math.max(0, (selectedJob.endedAt ?? now) - selectedJob.startedAt) / 1000))}`
															: selectedJob.type}
													</span>
												</div>
												{selectedJob.cwd && (
													<div
														className="text-xs-plus truncate select-text mt-0.5"
														style={{ color: theme.colors.textDim }}
													>
														{selectedJob.cwd}
													</div>
												)}
											</div>
											{selectedJob.status === 'running' &&
												(!isPhone || canCancelJobIndividually(selectedJob)) && (
													<button
														type="button"
														onClick={() => triggerJobCancelOrStop(selectedJob)}
														title={
															canCancelJobIndividually(selectedJob)
																? 'Cancel this bash command'
																: 'This harness only supports stopping the entire active turn'
														}
														className="px-2.5 py-1 rounded text-xs font-medium flex items-center gap-1 shrink-0"
														style={{
															backgroundColor: `${theme.colors.error}22`,
															color: theme.colors.error,
															border: `1px solid ${theme.colors.error}55`,
														}}
													>
														<Square className="w-3 h-3" />
														{canCancelJobIndividually(selectedJob)
															? 'Cancel job'
															: 'Stop entire turn'}
														{!isPhone && ' (x)'}
													</button>
												)}
										</div>
										{selectedJob.command && (
											<div
												className="px-3 py-2 border-b shrink-0"
												style={{
													borderColor: theme.colors.border,
													backgroundColor: `${theme.colors.bgSidebar}99`,
												}}
											>
												<div
													className="text-2xs uppercase font-semibold mb-1"
													style={{ color: theme.colors.textDim }}
												>
													Command
												</div>
												<pre
													className="text-xs-plus font-mono max-h-28 overflow-auto whitespace-pre-wrap break-words select-text"
													style={{ color: theme.colors.textMain }}
												>
													{selectedJob.command}
												</pre>
											</div>
										)}
										<pre
											className="flex-1 min-h-0 p-3 text-xs font-mono overflow-auto whitespace-pre-wrap break-words select-text"
											style={{ color: theme.colors.textMain }}
										>
											{selectedJob.outputTail || 'Waiting for output...'}
										</pre>
									</>
								)}
							</div>
						</div>
					)
				) : allSubagents.length === 0 ? (
					<div
						className="flex-1 flex flex-col items-center justify-center p-8 text-center"
						style={{ color: theme.colors.textDim }}
					>
						<Bot className="w-6 h-6 mb-2 opacity-60" />
						<p className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							No workers running
						</p>
						<p className="text-xs mt-1 max-w-md">
							When an agent delegates work, you can follow each worker’s progress here.
						</p>
					</div>
				) : (
					<div
						className="rounded-lg border divide-y overflow-y-auto flex-1 min-h-0"
						style={{
							borderColor: theme.colors.border,
							backgroundColor: theme.colors.bgMain,
						}}
					>
						{allSubagents.map((sub) => (
							<div
								key={`${sub.sessionId}:${sub.id}`}
								className="px-3 py-2.5 flex items-start justify-between gap-3"
								data-job-worker
								style={{ borderColor: theme.colors.border }}
							>
								<div className="min-w-0 flex-1">
									<div className="flex items-center gap-2">
										{statusIcon(sub.status)}
										<span
											className="text-xs font-medium truncate select-text"
											style={{ color: theme.colors.textMain }}
										>
											{sub.label}
										</span>
										{sub.model && (
											<span
												className="truncate min-w-0 max-w-full text-2xs px-1.5 py-0.5 rounded font-mono"
												title={sub.model}
												style={{
													backgroundColor: `${theme.colors.accent}18`,
													color: theme.colors.accent,
												}}
											>
												{sub.model}
											</span>
										)}
									</div>
									{sub.latestActivity && (
										<p
											className="text-xs-plus mt-1 truncate select-text"
											style={{ color: theme.colors.textDim }}
										>
											{sub.latestActivity}
										</p>
									)}
								</div>
								<div className="flex items-center gap-2 shrink-0">
									{sub.status === 'running' && (
										<button
											type="button"
											onClick={() => {
												if (canCancelSubagentIndividually(sub)) {
													void cancelSubagent(sub.sessionId, sub.id);
												} else {
													void stopActiveTurn(sub.sessionId, sub.tabId);
												}
											}}
											title={
												canCancelSubagentIndividually(sub)
													? 'Cancel this delegated subagent'
													: 'This harness only supports stopping the entire active turn'
											}
											className="px-2 py-0.5 rounded text-2xs font-medium flex items-center gap-1"
											style={{
												backgroundColor: `${theme.colors.error}20`,
												color: theme.colors.error,
												border: `1px solid ${theme.colors.error}55`,
											}}
										>
											<Square className="w-2.5 h-2.5" />
											{canCancelSubagentIndividually(sub) ? 'Cancel' : 'Stop entire turn'}
										</button>
									)}
									<span className="text-xs-plus" style={{ color: theme.colors.textDim }}>
										{formatElapsedTimeColon(
											Math.floor(Math.max(0, (sub.endedAt ?? now) - sub.startedAt) / 1000)
										)}
									</span>
								</div>
							</div>
						))}
					</div>
				)}
				{isPhone &&
					activeTab === 'jobs' &&
					selectedJob?.status === 'running' &&
					!canCancelJobIndividually(selectedJob) && (
						<div data-job-turn-footer className="flex items-center justify-between gap-3 shrink-0">
							<span className="text-xs" style={{ color: theme.colors.textDim }}>
								This job can’t be stopped separately.
							</span>
							<button
								type="button"
								onClick={() => triggerJobCancelOrStop(selectedJob)}
								className="shrink-0 rounded-lg px-3 text-xs font-medium"
								style={{ color: theme.colors.error, backgroundColor: `${theme.colors.error}14` }}
							>
								Stop entire turn
							</button>
						</div>
					)}
			</div>
		</Modal>
	);
}
