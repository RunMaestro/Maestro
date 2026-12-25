import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { UpdateStatus } from '../types';
import {
	X,
	Download,
	ExternalLink,
	CheckCircle2,
	AlertCircle,
	RefreshCw,
	RotateCcw,
	History,
	ChevronDown,
	ChevronRight,
	FlaskConical,
	Clock,
	Play,
} from 'lucide-react';
import { GhostIconButton } from './ui/GhostIconButton';
import { Spinner } from './ui/Spinner';
import type { Theme } from '../types';
import { MODAL_PRIORITIES } from '../constants/modalPriorities';
import { Modal } from './ui/Modal';
import { useSettings } from '../hooks/settings/useSettings';
import { UpdateReleaseCard } from './UpdateReleaseCard';
import { UpdateRollbackPanel } from './UpdateRollbackPanel';
import { UpdateMarquee } from './UpdateMarquee/UpdateMarquee';
import { openUrl } from '../utils/openUrl';
import { selectIsAnySessionBusy, useSessionStore } from '../stores/sessionStore';
import { selectHasAnyActiveBatch, useBatchStore } from '../stores/batchStore';
import { useRestartPendingStore, type DownloadKind } from '../stores/restartPendingStore';
import { useIsLifecycleOwner } from '../contexts/WindowContext';
import { notifyToast } from '../stores/notificationStore';
import { selectResumableAutoRunIds } from '../services/autoRunRestartResume';
import { hasActiveShellCommands } from '../services/shellCommand';
import { useHasActiveShellCommands } from '../hooks/ui/useHasActiveShellCommands';
import { performDeferredRestart, type DeferredRestartResult } from '../services/autoUpdate';
import { ipcErrorMessage } from '../../shared/serializeError';
import { formatSize } from '../../shared/formatters';
import {
	normalizeReleaseTag,
	resolveUpdateDownloadKind,
	willUpdateRestartResumeAutoRuns,
	type RollbackTargetsResult,
} from '../../shared/updateRollback';

interface Release {
	tag_name: string;
	name: string;
	body: string;
	html_url: string;
	published_at: string;
}

interface UpdateCheckResult {
	currentVersion: string;
	latestVersion: string;
	updateAvailable: boolean;
	versionsBehind: number;
	releases: Release[];
	releasesUrl: string;
	assetsReady: boolean;
	error?: string;
}

interface UpdateCheckModalProps {
	theme: Theme;
	onClose: () => void;
}

export function UpdateCheckModal({ theme, onClose }: UpdateCheckModalProps) {
	const [loading, setLoading] = useState(true);
	const [result, setResult] = useState<UpdateCheckResult | null>(null);
	const [expandedReleases, setExpandedReleases] = useState<Set<string>>(new Set());

	// Get beta updates setting
	const { enableBetaUpdates, setEnableBetaUpdates } = useSettings();

	// Auto-updater state
	const [downloadStatus, setDownloadStatus] = useState<UpdateStatus>({ status: 'idle' });
	const [downloadError, setDownloadError] = useState<string | null>(null);
	const [showBusyWarning, setShowBusyWarning] = useState(false);
	// What this modal last asked main to download: a forward update, or a
	// rollback to `downloadTag`. The update and rollback sections must not show
	// each other's progress or Restart button.
	const [downloadKind, setDownloadKind] = useState<DownloadKind | null>(null);
	const [downloadTag, setDownloadTag] = useState<string | null>(null);
	// A finished download names its version, which settles the question even for
	// a download this modal did not start (`maestro-cli rollback`). Mid-download
	// status carries no version, so the modal's own request decides then.
	const downloadedVersion = downloadStatus.info?.version;
	const activeDownloadKind: DownloadKind = downloadedVersion
		? resolveUpdateDownloadKind(downloadedVersion, __APP_VERSION__)
		: (downloadKind ?? 'update');
	const activeDownloadTag =
		downloadTag ?? (downloadedVersion ? normalizeReleaseTag(downloadedVersion) : null);

	// Rollback section: collapsed until asked for, and its list is fetched the
	// first time it opens, so a plain update check never pays for it.
	const [rollbackOpen, setRollbackOpen] = useState(false);
	const [rollbackLoading, setRollbackLoading] = useState(false);
	const [rollbackResult, setRollbackResult] = useState<RollbackTargetsResult | null>(null);
	const [rollbackReload, setRollbackReload] = useState(0);
	// A rollback in flight or ready to install keeps its section open, even one
	// started outside this window (`maestro-cli rollback`).
	const showRollback =
		rollbackOpen ||
		(activeDownloadKind === 'rollback' &&
			(downloadStatus.status === 'downloading' || downloadStatus.status === 'downloaded'));

	// Idle / restart-pending state
	const anySessionBusy = useSessionStore(selectIsAnySessionBusy);
	const anyBatchRunning = useBatchStore(selectHasAnyActiveBatch);
	const isAppActive = anySessionBusy || anyBatchRunning;
	const isLifecycleOwner = useIsLifecycleOwner();
	const restartPending = useRestartPendingStore((s) => s.mode === 'update');
	const pendingDownloadKind = useRestartPendingStore((s) => s.downloadKind);
	const restartCommitted = useRestartPendingStore((s) => s.committed);
	const requestRestart = useRestartPendingStore((s) => s.requestRestart);
	const cancelRestart = useRestartPendingStore((s) => s.cancel);

	// Auto Runs survive the restart: each one's place is saved and the next
	// launch continues it (services/autoRunRestartResume.ts). Work that does
	// NOT survive is an interactive turn, or a run this client cannot save
	// (a mirror of another window's run, or one already stopping).
	const resumableAutoRunIds = useBatchStore(
		useShallow((s) => selectResumableAutoRunIds(s.batchRunStates))
	);
	const runningBatchIds = useBatchStore(
		useShallow((s) =>
			Object.entries(s.batchRunStates)
				.filter(([, state]) => state.isRunning)
				.map(([sessionId]) => sessionId)
		)
	);
	const otherAgentsBusy = useSessionStore((s) =>
		s.sessions.some((session) => session.state === 'busy' && !runningBatchIds.includes(session.id))
	);
	const shellCommandsActive = useHasActiveShellCommands();
	// An older build may predate Auto Run restart-resume, so a rollback restart
	// never promises it (and never saves runs it cannot honor).
	const resumableCount = activeDownloadKind === 'rollback' ? 0 : resumableAutoRunIds.length;
	const onlyResumableWork =
		resumableCount > 0 &&
		!otherAgentsBusy &&
		!shellCommandsActive &&
		runningBatchIds.length === resumableCount;
	// Set when Restart and Resume came back busy for work this dialog cannot
	// see (a terminal command, a Cue run, a queued message, a group chat). The
	// restart's own check is the authority, so the dialog stops offering the
	// resume path and offers the forced one instead.
	const [resumeRefused, setResumeRefused] = useState(false);
	const offerResume = onlyResumableWork && !resumeRefused;
	// The warning can open on a refusal this window has no indicator for (a
	// terminal command, a Cue run, a queued message, a group chat). Naming Auto
	// Runs or agents then would blame work that is not running.
	const unseenWorkBlocks =
		resumeRefused || (!anySessionBusy && !anyBatchRunning && !shellCommandsActive);
	const autoRunNoun = resumableCount === 1 ? 'Auto Run' : 'Auto Runs';
	const [savingAutoRuns, setSavingAutoRuns] = useState(false);
	// Check for updates on mount
	useEffect(() => {
		checkForUpdates();
	}, [enableBetaUpdates]);

	// Load the rollback list when that section shows (or the beta toggle changes
	// it). Keyed on `showRollback`, not `rollbackOpen`: a CLI-started rollback
	// opens the section without a click and still needs its list.
	useEffect(() => {
		if (!showRollback) return;
		let cancelled = false;
		setRollbackLoading(true);
		window.maestro.updates
			.listRollbackTargets(enableBetaUpdates)
			.then((targets) => {
				if (!cancelled) setRollbackResult(targets);
			})
			.catch((error) => {
				if (cancelled) return;
				setRollbackResult({
					currentVersion: __APP_VERSION__,
					releases: [],
					releasesUrl: 'https://github.com/RunMaestro/Maestro/releases',
					error: ipcErrorMessage(error, 'Failed to load earlier releases'),
				});
			})
			.finally(() => {
				if (!cancelled) setRollbackLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [showRollback, enableBetaUpdates, rollbackReload]);

	// Subscribe to update status changes and hydrate initial status on mount
	// so opening the main window's dialog after a download started or finished
	// elsewhere immediately shows the current package state.
	useEffect(() => {
		let cancelled = false;
		let receivedStatusEvent = false;
		const applyStatus = (status: UpdateStatus) => {
			if (cancelled) return;
			setDownloadStatus(status);
			if (status.status === 'error') {
				setSavingAutoRuns(false);
				if (status.error) {
					setDownloadError(status.error);
				}
			} else if (status.status === 'downloading') {
				// A new download replaces whatever failed before, including one another
				// window, the CLI or the auto-install started.
				setDownloadError(null);
			}
		};
		const unsubscribe = window.maestro.updates.onStatus((status) => {
			receivedStatusEvent = true;
			applyStatus(status);
		});
		void window.maestro.updates.getStatus?.().then((status) => {
			if (receivedStatusEvent || !status) return;
			applyStatus(status);
		});
		return () => {
			cancelled = true;
			unsubscribe();
		};
	}, []);

	const checkForUpdates = async () => {
		setLoading(true);
		setDownloadError(null);
		try {
			const updateResult = await window.maestro.updates.check(enableBetaUpdates);
			setResult(updateResult);
			// Auto-expand if only 1 version behind, otherwise keep all collapsed
			if (updateResult.updateAvailable && updateResult.releases.length === 1) {
				setExpandedReleases(new Set([updateResult.releases[0].tag_name]));
			} else {
				setExpandedReleases(new Set());
			}
		} catch (error) {
			setResult({
				currentVersion: __APP_VERSION__,
				latestVersion: __APP_VERSION__,
				updateAvailable: false,
				assetsReady: false,
				versionsBehind: 0,
				releases: [],
				releasesUrl: 'https://github.com/RunMaestro/Maestro/releases',
				error: error instanceof Error ? error.message : 'Failed to check for updates',
			});
		} finally {
			setLoading(false);
		}
	};

	const toggleRelease = (tagName: string) => {
		setExpandedReleases((prev) => {
			const next = new Set(prev);
			if (next.has(tagName)) {
				next.delete(tagName);
			} else {
				next.add(tagName);
			}
			return next;
		});
	};

	const handleDownloadUpdate = async () => {
		setDownloadError(null);
		setShowBusyWarning(false);
		setDownloadKind('update');
		setDownloadTag(result?.releases?.[0]?.tag_name ?? null);
		setDownloadStatus({
			status: 'downloading',
			progress: { percent: 0, bytesPerSecond: 0, total: 0, transferred: 0 },
		});

		// Hand the main process the exact release tag we're offering so it can fetch
		// from GitHub's CDN asset path instead of the flaky `releases.atom` feed.
		// `result.releases` is newest-first, so [0] is the version shown to the user.
		const targetTag = result?.releases?.[0]?.tag_name;
		const downloadResult = await window.maestro.updates.download(targetTag);
		if (!downloadResult.success && downloadResult.error) {
			setDownloadError(downloadResult.error);
			setDownloadStatus({ status: 'error', error: downloadResult.error });
		}
	};

	const handleRollback = async (tag: string) => {
		setDownloadError(null);
		setShowBusyWarning(false);
		cancelRestart();
		setDownloadKind('rollback');
		setDownloadTag(tag);
		setDownloadStatus({
			status: 'downloading',
			progress: { percent: 0, bytesPerSecond: 0, total: 0, transferred: 0 },
		});
		const rollbackResult = await window.maestro.updates.rollback(tag);
		if (!rollbackResult.success && rollbackResult.error) {
			setDownloadError(rollbackResult.error);
			setDownloadStatus({ status: 'error', error: rollbackResult.error });
		}
	};

	const handleRestartResult = (result: DeferredRestartResult) => {
		if (result.ok) {
			setShowBusyWarning(false);
			return;
		}
		setSavingAutoRuns(false);
		switch (result.stage) {
			case 'busy':
				if (result.work) {
					setShowBusyWarning(true);
					if (result.reason) setDownloadError(result.reason);
				} else if (result.reason) {
					setDownloadError(result.reason);
				} else {
					setShowBusyWarning(true);
				}
				break;
			case 'draft':
				notifyToast({
					type: 'error',
					title: 'Restart Canceled',
					message: result.message,
					dismissible: true,
				});
				break;
			case 'save':
				notifyToast({
					type: 'error',
					title: 'Restart Canceled',
					message: `Could not save Auto Run progress: ${ipcErrorMessage(result.error)}`,
					dismissible: true,
				});
				break;
			case 'checkpoint':
				notifyToast({
					type: 'error',
					title: 'Restart Canceled',
					message: `The saved Auto Run progress could not be cleared either: ${ipcErrorMessage(result.error)}`,
					dismissible: true,
				});
				break;
			case 'install':
			case 'relaunch':
				setDownloadError(result.message);
				break;
			case 'cancelled':
			case 'flush':
				break;
		}
	};

	const requireDownloadedVersion = (): string | null => {
		const version =
			downloadStatus.status === 'downloaded' ? downloadStatus.info?.version : undefined;
		if (!version) {
			setDownloadError('Downloaded update version is unknown. Refresh and try again.');
			return null;
		}
		return version;
	};

	const handleInstallUpdate = async () => {
		if (!isLifecycleOwner) return;
		setResumeRefused(false);
		if (isAppActive || hasActiveShellCommands()) {
			setShowBusyWarning(true);
			return;
		}
		const expectedVersion = requireDownloadedVersion();
		if (!expectedVersion) return;
		cancelRestart();
		const result = await performDeferredRestart(
			'update',
			{ action: 'restart', resumeSessionIds: [] },
			{
				allowAutoRunResume: activeDownloadKind !== 'rollback',
				expectedVersion,
			}
		);
		handleRestartResult(result);
	};

	// `force` is the user's explicit Restart Now Anyway: it skips the busy
	// checks (still saving drafts and resumable Auto Runs). Restart and Resume
	// is not forced, so work that starts or is found during the save holds it.
	const restartNow = async (force: boolean) => {
		if (!isLifecycleOwner) return;
		const expectedVersion = requireDownloadedVersion();
		if (!expectedVersion) return;
		cancelRestart();
		const allowAutoRunResume = activeDownloadKind !== 'rollback';
		const resumeSessionIds = allowAutoRunResume ? resumableAutoRunIds : [];
		if (resumeSessionIds.length > 0) {
			setSavingAutoRuns(true);
		}
		const result = await performDeferredRestart(
			'update',
			{
				action: 'restart',
				resumeSessionIds,
			},
			{
				allowAutoRunResume,
				expectedVersion,
				force,
				skipAutoRunWait: !force,
			}
		);
		if (!force && !result.ok && result.stage === 'busy' && result.work) {
			setResumeRefused(true);
		}
		handleRestartResult(result);
	};
	const handleRestartAndResume = () => restartNow(false);
	const handleRestartNowAnyway = () => restartNow(true);

	const handleRestartWhenIdle = () => {
		if (!isLifecycleOwner || restartCommitted) return;
		setShowBusyWarning(false);
		requestRestart('update', { downloadKind: activeDownloadKind ?? 'update' });
	};

	const handleCancelPendingRestart = () => {
		if (restartCommitted) return;
		cancelRestart();
	};

	const isDownloading = downloadStatus.status === 'downloading';
	const isDownloaded = downloadStatus.status === 'downloaded';
	const isUpdateDownloaded = isDownloaded && activeDownloadKind === 'update';
	const isRollbackDownloaded = isDownloaded && activeDownloadKind === 'rollback';

	const releasesUrl = result?.releasesUrl ?? 'https://github.com/RunMaestro/Maestro/releases';

	// Each section shows only its own download: a failed rollback is not a failed update.
	const ownsDownload = (kind: DownloadKind) => activeDownloadKind === kind;

	const renderDownloadError = (kind: DownloadKind) =>
		downloadError && ownsDownload(kind) ? (
			<div
				className="p-3 rounded border text-xs"
				style={{
					backgroundColor: `${theme.colors.error}15`,
					borderColor: theme.colors.error,
					color: theme.colors.error,
				}}
			>
				<div className="flex items-center gap-2 mb-1">
					<AlertCircle className="w-4 h-4" />
					<span className="font-bold">Download failed</span>
				</div>
				<p style={{ color: theme.colors.textDim }}>{downloadError}</p>
				<button
					onClick={() => openUrl(releasesUrl)}
					className="flex items-center gap-1 mt-2 hover:underline"
					style={{ color: theme.colors.accent }}
				>
					Download manually from GitHub
					<ExternalLink className="w-3 h-3" />
				</button>
			</div>
		) : null;

	const renderDownloadProgress = (kind: DownloadKind, label: string) =>
		isDownloading && downloadStatus.progress && ownsDownload(kind) ? (
			!isLifecycleOwner ? (
				<div
					className="p-3 rounded-lg border text-xs text-center"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
				>
					Switch to the main Maestro window to monitor and install this update.
				</div>
			) : (
				<div className="space-y-2">
					<div
						className="flex items-center justify-between text-xs"
						style={{ color: theme.colors.textDim }}
					>
						<span>{label}</span>
						<span>{Math.round(downloadStatus.progress.percent)}%</span>
					</div>
					<div
						className="h-2 rounded-full overflow-hidden"
						style={{ backgroundColor: theme.colors.bgActivity }}
					>
						<div
							className="h-full transition-all duration-300 rounded-full"
							style={{
								width: `${downloadStatus.progress.percent}%`,
								backgroundColor: theme.colors.accent,
							}}
						/>
					</div>
					<div
						className="flex items-center justify-between text-xs"
						style={{ color: theme.colors.textDim }}
					>
						<span>
							{formatSize(downloadStatus.progress.transferred)} /{' '}
							{formatSize(downloadStatus.progress.total)}
						</span>
						<span>{formatSize(downloadStatus.progress.bytesPerSecond)}/s</span>
					</div>
				</div>
			)
		) : null;

	// What follows a finished download, for an update and a rollback alike: a
	// pending-restart banner, the busy-app warning, or the Restart button.
	// Secondary windows do not own app lifecycle or the renderer restart lock,
	// so they direct the user to the main window instead of initiating a restart.
	const renderRestartControls = (installLabel: string) =>
		!isLifecycleOwner ? (
			<div
				className="p-3 rounded-lg border text-xs text-center"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
					color: theme.colors.textDim,
				}}
			>
				Switch to the main Maestro window to restart and install updates.
			</div>
		) : restartPending ? (
			<div
				className="p-3 rounded-lg border space-y-2"
				style={{
					backgroundColor: `${theme.colors.warning}15`,
					borderColor: theme.colors.warning,
				}}
			>
				<div className="flex items-start gap-2">
					<Clock className="w-4 h-4 mt-0.5 shrink-0" style={{ color: theme.colors.warning }} />
					<div className="flex-1">
						<div className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
							Restart pending
						</div>
						<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
							{!restartCommitted
								? willUpdateRestartResumeAutoRuns(
										pendingDownloadKind ?? activeDownloadKind,
										downloadStatus.status === 'downloaded'
											? downloadStatus.info?.version
											: undefined,
										__APP_VERSION__
									)
									? 'Maestro will restart automatically once agents and short Auto Runs finish (longer runs resume after restart).'
									: 'Maestro will restart automatically once all agents and Auto Runs finish.'
								: 'Restarting…'}
						</div>
					</div>
				</div>
				<div className="flex gap-2">
					<button
						onClick={handleCancelPendingRestart}
						disabled={restartCommitted}
						className="flex-1 p-2 rounded text-xs font-medium transition-colors hover:bg-white/10 disabled:opacity-50 disabled:cursor-not-allowed"
						style={{
							borderColor: theme.colors.border,
							borderWidth: 1,
							color: theme.colors.textMain,
						}}
					>
						Cancel
					</button>
					<button
						onClick={handleRestartNowAnyway}
						className="flex-1 p-2 rounded text-xs font-bold transition-colors hover:opacity-90"
						style={{
							backgroundColor: theme.colors.warning,
							color: theme.colors.bgMain,
						}}
					>
						Restart Now Anyway
					</button>
				</div>
			</div>
		) : showBusyWarning ? (
			<div
				className="p-3 rounded-lg border space-y-3"
				style={{
					backgroundColor: `${theme.colors.warning}15`,
					borderColor: theme.colors.warning,
				}}
			>
				<div className="flex items-start gap-2">
					<AlertCircle
						className="w-4 h-4 mt-0.5 shrink-0"
						style={{ color: theme.colors.warning }}
					/>
					<div className="flex-1">
						<div className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
							{offerResume ? `${autoRunNoun} will resume` : 'Maestro is busy'}
						</div>
						<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
							{offerResume ? (
								<>
									Maestro saves {resumableCount === 1 ? 'its' : 'each run’s'} place, restarts into
									the new version, and continues at the task it was on. That task starts over from
									the top.
								</>
							) : (
								<>
									{(() => {
										if (unseenWorkBlocks) {
											return 'Work that cannot resume after a restart is running, such as an agent turn, a terminal command, a Cue run, a queued message, or a group chat.';
										}
										if (anySessionBusy && anyBatchRunning && shellCommandsActive) {
											return 'Agents are working, Auto Runs are in progress, and shell commands are running.';
										}
										if (anySessionBusy && anyBatchRunning) {
											return 'Agents are working and Auto Runs are in progress.';
										}
										if (anySessionBusy && shellCommandsActive) {
											return 'Agents are working and shell commands are running.';
										}
										if (anyBatchRunning && shellCommandsActive) {
											return 'Auto Runs are in progress and shell commands are running.';
										}
										if (anySessionBusy) return 'One or more agents are currently working.';
										if (shellCommandsActive) return 'One or more shell commands are running.';
										return 'One or more Auto Runs are in progress.';
									})()}{' '}
									{resumableCount > 0
										? `Restarting now interrupts ${unseenWorkBlocks ? 'that work' : 'agent work in progress'}. ${autoRunNoun} resume${resumableCount === 1 ? 's' : ''} after the restart.`
										: unseenWorkBlocks
											? 'Restarting now will interrupt it.'
											: 'Restarting now will interrupt them.'}
								</>
							)}
						</div>
					</div>
				</div>
				{offerResume ? (
					<div className="flex flex-col gap-2">
						<button
							onClick={handleRestartAndResume}
							disabled={savingAutoRuns}
							className="w-full flex items-center justify-center gap-2 p-2 rounded text-sm font-bold transition-colors hover:opacity-90 disabled:opacity-50"
							style={{
								backgroundColor: theme.colors.accent,
								color: theme.colors.accentForeground,
							}}
						>
							{savingAutoRuns ? <Spinner size={16} /> : <RotateCcw className="w-4 h-4" />}
							Restart and Resume {autoRunNoun}
						</button>
						<div className="flex gap-2">
							<button
								onClick={() => setShowBusyWarning(false)}
								disabled={savingAutoRuns}
								className="flex-1 p-2 rounded text-xs font-medium transition-colors hover:bg-white/10 disabled:opacity-50"
								style={{
									borderColor: theme.colors.border,
									borderWidth: 1,
									color: theme.colors.textMain,
								}}
							>
								Cancel
							</button>
							{isLifecycleOwner && (
								<button
									onClick={handleRestartWhenIdle}
									disabled={savingAutoRuns || restartCommitted}
									className="flex-1 flex items-center justify-center gap-1.5 p-2 rounded text-xs font-medium transition-colors hover:bg-white/10 disabled:opacity-50"
									style={{
										borderColor: theme.colors.border,
										borderWidth: 1,
										color: theme.colors.textMain,
									}}
								>
									<Clock className="w-3.5 h-3.5" />
									Restart When Idle
								</button>
							)}
						</div>
					</div>
				) : (
					<div className="flex flex-col gap-2">
						{isLifecycleOwner && (
							<button
								onClick={handleRestartWhenIdle}
								disabled={restartCommitted}
								className="w-full flex items-center justify-center gap-2 p-2 rounded text-sm font-bold transition-colors hover:opacity-90 disabled:opacity-50"
								style={{
									backgroundColor: theme.colors.accent,
									color: theme.colors.accentForeground,
								}}
							>
								<Clock className="w-4 h-4" />
								Restart App When Idle
							</button>
						)}
						<div className="flex gap-2">
							<button
								onClick={() => setShowBusyWarning(false)}
								className="flex-1 p-2 rounded text-xs font-medium transition-colors hover:bg-white/10"
								style={{
									borderColor: theme.colors.border,
									borderWidth: 1,
									color: theme.colors.textMain,
								}}
							>
								Cancel
							</button>
							<button
								onClick={handleRestartNowAnyway}
								className="flex-1 p-2 rounded text-xs font-bold transition-colors hover:opacity-90"
								style={{
									backgroundColor: theme.colors.warning,
									color: theme.colors.bgMain,
								}}
							>
								Restart Now Anyway
							</button>
						</div>
					</div>
				)}
			</div>
		) : (
			<button
				onClick={handleInstallUpdate}
				className="w-full flex items-center justify-center gap-2 p-3 rounded-lg font-bold text-sm transition-colors hover:opacity-90"
				style={{ backgroundColor: theme.colors.success, color: theme.colors.bgMain }}
			>
				<RotateCcw className="w-4 h-4" />
				{installLabel}
			</button>
		);

	// Custom header with refresh button
	const customHeader = (
		<div
			className="p-4 border-b flex items-center justify-between shrink-0"
			style={{ borderColor: theme.colors.border }}
		>
			<div className="flex items-center gap-2">
				<Download className="w-5 h-5" style={{ color: theme.colors.accent }} />
				<h2 className="text-sm font-bold" style={{ color: theme.colors.textMain }}>
					Check for Updates or Rollback
				</h2>
			</div>
			<div className="flex items-center gap-2">
				<button
					onClick={() => {
						checkForUpdates();
						if (showRollback) setRollbackReload((n) => n + 1);
					}}
					disabled={loading || rollbackLoading || isDownloading}
					className="p-1 rounded hover:bg-white/10 transition-colors disabled:opacity-50"
					title="Refresh"
				>
					<RefreshCw
						className={`w-4 h-4 ${loading || rollbackLoading ? 'animate-spin' : ''}`}
						style={{ color: theme.colors.textDim }}
					/>
				</button>
				<GhostIconButton onClick={onClose} color={theme.colors.textDim} ariaLabel="Close">
					<X className="w-4 h-4" />
				</GhostIconButton>
			</div>
		</div>
	);

	return (
		<Modal
			theme={theme}
			title="Check for Updates or Rollback"
			modalId="updates"
			priority={MODAL_PRIORITIES.UPDATE_CHECK}
			onClose={onClose}
			customHeader={customHeader}
			width={1250}
			maxWidthCss="50vw"
			maxHeight="80vh"
		>
			<div className="space-y-4 -my-2">
				{loading ? (
					<div className="flex flex-col items-center justify-center py-8 gap-3">
						<Spinner size={32} color={theme.colors.accent} />
						<span className="text-sm" style={{ color: theme.colors.textDim }}>
							Checking for updates...
						</span>
					</div>
				) : result?.error ? (
					<div className="flex flex-col items-center justify-center py-8 gap-3">
						<AlertCircle className="w-8 h-8" style={{ color: theme.colors.error }} />
						<span className="text-sm text-center" style={{ color: theme.colors.textDim }}>
							{result.error}
						</span>
						<button
							onClick={() => openUrl(result.releasesUrl)}
							className="flex items-center gap-2 text-sm hover:underline"
							style={{ color: theme.colors.accent }}
						>
							Check releases manually
							<ExternalLink className="w-3 h-3" />
						</button>
						{isUpdateDownloaded && (
							<div className="w-full space-y-2 pt-2">
								{renderDownloadError('update')}
								{renderRestartControls('Restart to Update')}
							</div>
						)}
					</div>
				) : result?.updateAvailable ? (
					<>
						{/* The new release on the marquee, full width under the header */}
						<div className="-mx-6 -mt-4">
							<UpdateMarquee version={result.latestVersion} updateAvailable />
						</div>

						{/* Update Available Banner */}
						<div
							className="p-4 rounded-lg border"
							style={{
								backgroundColor: `${theme.colors.warning}15`,
								borderColor: theme.colors.warning,
							}}
						>
							<div className="flex items-start gap-3">
								<Download className="w-5 h-5 mt-0.5" style={{ color: theme.colors.warning }} />
								<div className="flex-1">
									<div className="text-sm font-bold mb-1" style={{ color: theme.colors.textMain }}>
										Update Available!
									</div>
									<div className="text-xs mb-2" style={{ color: theme.colors.textDim }}>
										You are{' '}
										<span className="font-bold" style={{ color: theme.colors.warning }}>
											{result.versionsBehind} version{result.versionsBehind !== 1 ? 's' : ''}
										</span>{' '}
										behind the latest release.
									</div>
									<div className="text-xs font-mono" style={{ color: theme.colors.textDim }}>
										Current: v{result.currentVersion} → Latest: v{result.latestVersion}
									</div>
									{resumableCount > 0 && (
										<div
											className="flex items-center gap-1.5 text-xs mt-2"
											style={{ color: theme.colors.success }}
											data-testid="update-autorun-resume-note"
										>
											<Play className="w-3.5 h-3.5 shrink-0" />
											<span>
												No need to wait: your{' '}
												{resumableCount === 1 ? 'Auto Run' : `${resumableCount} Auto Runs`} will
												pick up where {resumableCount === 1 ? 'it' : 'they'} left off after the
												update.
											</span>
										</div>
									)}
								</div>
							</div>
						</div>

						{/* Release Notes */}
						<div>
							<div className="text-sm font-bold mb-3" style={{ color: theme.colors.textMain }}>
								Release Notes
							</div>
							<div className="space-y-2">
								{result.releases.map((release) => (
									<UpdateReleaseCard
										key={release.tag_name}
										theme={theme}
										release={release}
										expanded={expandedReleases.has(release.tag_name)}
										onToggle={() => toggleRelease(release.tag_name)}
									/>
								))}
							</div>
						</div>

						{renderDownloadError('update')}
						{renderDownloadProgress('update', 'Downloading update...')}

						{/* Action Buttons */}
						<div className="space-y-2">
							{isUpdateDownloaded ? (
								renderRestartControls('Restart to Update')
							) : !result.assetsReady ? (
								/* Assets not yet available - show building message */
								<div
									className="w-full flex items-center justify-center gap-2 p-3 rounded-lg text-sm"
									style={{ backgroundColor: theme.colors.bgActivity, color: theme.colors.textDim }}
								>
									<Spinner size={16} />
									Binaries are still building...
								</div>
							) : (
								<button
									onClick={handleDownloadUpdate}
									disabled={isDownloading}
									className="w-full flex items-center justify-center gap-2 p-3 rounded-lg font-bold text-sm transition-colors hover:opacity-90 disabled:opacity-50"
									style={{
										backgroundColor: theme.colors.accent,
										color: theme.colors.accentForeground,
									}}
								>
									{isDownloading ? (
										<>
											<Spinner size={16} />
											Downloading...
										</>
									) : (
										<>
											<Download className="w-4 h-4" />
											Download and Install Update
										</>
									)}
								</button>
							)}

							{/* Fallback link */}
							<button
								onClick={() => openUrl(result.releasesUrl)}
								className="w-full flex items-center justify-center gap-2 p-2 rounded text-xs transition-colors hover:bg-white/5"
								style={{ color: theme.colors.textDim }}
							>
								{result.assetsReady
									? 'Or download manually from GitHub'
									: 'Check release page for updates'}
								<ExternalLink className="w-3 h-3" />
							</button>
						</div>
					</>
				) : (
					<div className="flex flex-col items-center justify-center pb-4 gap-3">
						{/* The running version on the marquee, bulbs lit and still */}
						<div className="-mx-6 -mt-4 self-stretch">
							<UpdateMarquee
								version={result?.currentVersion || __APP_VERSION__}
								updateAvailable={false}
							/>
						</div>
						<div className="text-center">
							<div
								className="flex items-center justify-center gap-1.5 text-sm font-bold mb-1"
								style={{ color: theme.colors.textMain }}
							>
								<CheckCircle2 className="w-4 h-4" style={{ color: theme.colors.success }} />
								You're up to date!
							</div>
							<div className="text-xs font-mono" style={{ color: theme.colors.textDim }}>
								Maestro v{result?.currentVersion || __APP_VERSION__}
							</div>
						</div>
						<button
							onClick={() =>
								openUrl(result?.releasesUrl || 'https://github.com/RunMaestro/Maestro/releases')
							}
							className="flex items-center gap-2 text-xs hover:underline mt-2"
							style={{ color: theme.colors.accent }}
						>
							View all releases
							<ExternalLink className="w-3 h-3" />
						</button>
					</div>
				)}

				{/* Rollback: earlier releases, folded away until asked for */}
				<div className="border-t pt-4" style={{ borderColor: theme.colors.border }}>
					<button
						onClick={() => setRollbackOpen((open) => !open)}
						aria-expanded={showRollback}
						disabled={activeDownloadKind === 'rollback' && (isDownloading || isDownloaded)}
						className="card-button w-full flex items-center gap-2 text-left text-sm font-bold disabled:cursor-default"
						style={{ color: theme.colors.textMain }}
					>
						{showRollback ? (
							<ChevronDown className="w-4 h-4" style={{ color: theme.colors.textDim }} />
						) : (
							<ChevronRight className="w-4 h-4" style={{ color: theme.colors.textDim }} />
						)}
						<History className="w-4 h-4" style={{ color: theme.colors.accent }} />
						Roll back to an earlier version
						{!showRollback && (
							<span className="text-xs font-normal" style={{ color: theme.colors.textDim }}>
								- if this version is giving you trouble
							</span>
						)}
					</button>
					{showRollback && (
						<div className="space-y-4 mt-3">
							<UpdateRollbackPanel
								theme={theme}
								loading={rollbackLoading}
								result={rollbackResult}
								activeTag={activeDownloadKind === 'rollback' ? activeDownloadTag : null}
								downloading={isDownloading}
								onRollback={handleRollback}
							/>
							{renderDownloadError('rollback')}
							{renderDownloadProgress(
								'rollback',
								`Downloading ${activeDownloadTag ?? 'release'}...`
							)}
							{isRollbackDownloaded && (
								<div className="space-y-2">
									{renderRestartControls(
										`Restart to Roll Back to ${activeDownloadTag ?? 'This Version'}`
									)}
									<div className="text-xs text-center" style={{ color: theme.colors.textDim }}>
										{activeDownloadTag} is downloaded and installs the next time Maestro restarts or
										quits.
									</div>
								</div>
							)}
						</div>
					)}
				</div>

				{/* Beta Opt-in Toggle */}
				<div className="mt-4 pt-4 border-t" style={{ borderColor: theme.colors.border }}>
					<label
						className="flex items-center gap-3 p-3 rounded-lg border cursor-pointer transition-colors hover:bg-white/5"
						style={{
							borderColor: enableBetaUpdates ? theme.colors.accent : theme.colors.border,
							backgroundColor: enableBetaUpdates ? `${theme.colors.accent}10` : theme.colors.bgMain,
						}}
					>
						<div
							className="relative flex items-center justify-center w-5 h-5 rounded border-2 transition-colors"
							style={{
								borderColor: enableBetaUpdates ? theme.colors.accent : theme.colors.border,
								backgroundColor: enableBetaUpdates ? theme.colors.accent : 'transparent',
							}}
						>
							{enableBetaUpdates && (
								<svg
									className="w-3 h-3"
									viewBox="0 0 12 12"
									fill="none"
									stroke={theme.colors.bgMain}
									strokeWidth="2"
									strokeLinecap="round"
									strokeLinejoin="round"
								>
									<path d="M2 6l3 3 5-6" />
								</svg>
							)}
							<input
								type="checkbox"
								checked={enableBetaUpdates}
								onChange={(e) => setEnableBetaUpdates(e.target.checked)}
								className="absolute inset-0 opacity-0 cursor-pointer"
							/>
						</div>
						<FlaskConical
							className="w-4 h-4"
							style={{ color: enableBetaUpdates ? theme.colors.accent : theme.colors.textDim }}
						/>
						<div className="flex-1">
							<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
								Include pre-release updates
							</div>
							<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
								Beta and release candidate versions
							</div>
						</div>
					</label>
				</div>
			</div>
		</Modal>
	);
}
