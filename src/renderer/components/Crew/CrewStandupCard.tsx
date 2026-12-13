/**
 * CrewStandupCard & CrewStandupModal - Phase 8C Shift Handoff / Crew Standup UI.
 *
 * - Defaults strictly to `$0` deterministic standup summary (`window.maestro.crew.getStandupDigest`).
 * - Mounts inside Director's Notes `RichOverview` as a shared `<SectionCard>` ONLY when
 *   `encoreFeatures.crew` is enabled (0px footprint when off).
 * - Also exports `CrewStandupModal` (`MODAL_PRIORITIES.CREW_STANDALONE_STANDUP = 723`)
 *   for standalone launch from Crew HQ or the `Crew: Shift Handoff Standup` Command Palette entry.
 * - Opt-in `Polish (AI)` button invokes zero-tool isolated AI polish (failing closed to `$0`).
 * - Zero hardcoded hex colors (`theme.colors.*` only), strictly declarative React JSX.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
	AlertTriangle,
	CheckCircle2,
	Compass,
	Copy,
	RefreshCw,
	ShieldAlert,
	Sparkles,
} from 'lucide-react';
import type { Theme } from '../../types';
import type { CrewStandupDigest, CrewWorkspaceScope } from '../../../shared/crew/types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { COLORBLIND_STATUS_COLORS } from '../../constants/colorblindPalettes';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';
import { useSettingsStore } from '../../stores/settingsStore';
import { useCrewStore } from '../../stores/crewStore';
import { useModalStore } from '../../stores/modalStore';
import { useCrewWorkspaceHash } from '../../utils/crewWorkspaceHash';
import { safeClipboardWrite } from '../../utils/clipboard';
import { notifyToast } from '../../stores/notificationStore';
import { Modal } from '../ui/Modal';
import { EscCloseButton } from '../ui/EscCloseButton';
import { SectionCard } from '../widgets';

export interface CrewStandupCardProps {
	theme: Theme;
	lookbackDays?: number;
	workspaceScope?: CrewWorkspaceScope;
	workspaceHash?: string;
	/** True while the active session's workspace hash is still resolving asynchronously. */
	workspaceHashPending?: boolean;
	/** Non-null when workspace hash resolution failed for an active path (I13). */
	workspaceHashError?: string | null;
	/** True when an active session workspace path exists (distinguishes unresolved failure from no-path default). */
	hasActiveWorkspacePath?: boolean;
	/** Retry callback when workspace hash resolution failed. */
	onRetryWorkspaceHash?: () => void;
	sanitized?: boolean;
	/** Optional pre-fetched digest (useful in tests or SSR-like previews). */
	initialDigest?: CrewStandupDigest | null;
	/** Optional section anchor ID (for Director's Notes Table of Contents). */
	sectionId?: string;
	/** When true, renders the card content without an outer SectionCard wrapper (for modal body). */
	bare?: boolean;
	/** Callback to jump to Crew HQ Live Stage for open pushbacks. */
	onOpenCrewHq?: (pushbackId?: string) => void;
}

export function CrewStandupCard({
	theme,
	lookbackDays = 7,
	workspaceScope,
	workspaceHash,
	workspaceHashPending = false,
	workspaceHashError = null,
	hasActiveWorkspacePath = false,
	onRetryWorkspaceHash,
	sanitized = false,
	initialDigest = null,
	sectionId,
	bare = false,
	onOpenCrewHq,
}: CrewStandupCardProps) {
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);
	// For 'current' workspace scope, wait until the active session's own workspace hash has
	// resolved instead of sending stale or omitted workspaceHash (which falls back to workspace #1).
	// If hash resolution fails for an active path, block requests/copy and show a retryable error (I13).
	// Keep 'all' scope completely independent of hash readiness.
	const waitingForWorkspaceHash = workspaceScope === 'current' && workspaceHashPending;
	const workspaceHashFailed =
		workspaceScope === 'current' &&
		!initialDigest &&
		(Boolean(workspaceHashError) ||
			(hasActiveWorkspacePath && !workspaceHashPending && !workspaceHash));
	const digestRequestKey = `${lookbackDays}::${workspaceScope ?? ''}::${workspaceHash ?? ''}::${sanitized ? '1' : '0'}`;
	const [digestState, setDigestState] = useState<{
		key: string;
		digest: CrewStandupDigest;
	} | null>(() => (initialDigest ? { key: digestRequestKey, digest: initialDigest } : null));
	const digest = initialDigest
		? initialDigest
		: waitingForWorkspaceHash || workspaceHashFailed
			? null
			: digestState?.key === digestRequestKey
				? digestState.digest
				: null;
	const [loading, setLoading] = useState(!initialDigest && !workspaceHashFailed);
	const [polishing, setPolishing] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const reqIdRef = useRef(0);
	const effectiveLoading = !workspaceHashFailed && (loading || waitingForWorkspaceHash);

	const fetchDigest = useCallback(
		async (aiPolish: boolean) => {
			if (workspaceHashFailed) {
				setLoading(false);
				setPolishing(false);
				return;
			}
			if (waitingForWorkspaceHash) {
				setLoading(true);
				setPolishing(false);
				return;
			}
			const bridge = window.maestro?.crew;
			if (!bridge?.getStandupDigest) {
				setLoading(false);
				setPolishing(false);
				return;
			}
			const reqId = ++reqIdRef.current;
			const reqKey = digestRequestKey;
			if (aiPolish) {
				setPolishing(true);
			} else {
				setLoading(true);
			}
			setError(null);
			try {
				const res = await bridge.getStandupDigest({
					days: lookbackDays,
					aiPolish,
					sanitized,
					...(workspaceScope ? { workspaceScope } : {}),
					...(workspaceHash ? { workspaceHash } : {}),
				});
				if (reqId === reqIdRef.current) {
					setDigestState({ key: reqKey, digest: res });
				}
			} catch (err) {
				if (reqId === reqIdRef.current) {
					const msg = err instanceof Error ? err.message : 'Failed to load Crew standup digest';
					setError(msg === 'CrewDisabled' ? null : msg);
				}
			} finally {
				if (reqId === reqIdRef.current) {
					setLoading(false);
					setPolishing(false);
				}
			}
		},
		[
			digestRequestKey,
			lookbackDays,
			sanitized,
			waitingForWorkspaceHash,
			workspaceHash,
			workspaceHashFailed,
			workspaceScope,
		]
	);

	useEffect(() => {
		if (initialDigest) {
			setDigestState({ key: digestRequestKey, digest: initialDigest });
			setLoading(false);
			return;
		}
		if (workspaceHashFailed) {
			reqIdRef.current += 1;
			setLoading(false);
			setPolishing(false);
			setError(null);
			return;
		}
		if (waitingForWorkspaceHash) {
			reqIdRef.current += 1;
			setLoading(true);
			setPolishing(false);
			setError(null);
			return;
		}
		void fetchDigest(false);
	}, [digestRequestKey, fetchDigest, initialDigest, waitingForWorkspaceHash, workspaceHashFailed]);

	const handleCopyMarkdown = useCallback(async () => {
		if (workspaceHashFailed || waitingForWorkspaceHash || !digest?.markdown) return;
		const ok = await safeClipboardWrite(digest.markdown);
		if (ok) {
			notifyToast({
				type: 'info',
				title: 'Crew Standup Copied',
				message: 'Copied Shift Handoff Markdown to clipboard.',
			});
		}
	}, [digest, waitingForWorkspaceHash, workspaceHashFailed]);

	const successColor = colorBlindMode ? COLORBLIND_STATUS_COLORS.success : theme.colors.success;
	const warningColor = colorBlindMode ? COLORBLIND_STATUS_COLORS.warning : theme.colors.warning;
	const errorColor = colorBlindMode ? COLORBLIND_STATUS_COLORS.error : theme.colors.error;
	const accentTintSurface = transparentize(theme.colors.accent, theme.colors.bgMain, 0.18);
	const baseSurfaces = [theme.colors.bgMain, theme.colors.bgSidebar, theme.colors.bgActivity];
	const successText = readableTextOn(successColor, baseSurfaces, AA_CONTRAST);
	const warningText = readableTextOn(warningColor, baseSurfaces, AA_CONTRAST);
	const errorText = readableTextOn(errorColor, baseSurfaces, AA_CONTRAST);
	const accentText = readableTextOn(
		theme.colors.accent,
		[...baseSurfaces, accentTintSurface],
		AA_CONTRAST
	);

	const headerAction = (
		<div className="flex items-center gap-1.5 flex-wrap">
			<span
				className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-2xs font-semibold border"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
					color: theme.colors.textDim,
				}}
				data-testid="crew-standup-mode-badge"
			>
				{digest?.narrativeSource === 'ai_zero_tool'
					? 'AI-Polished (Zero-Tool)'
					: 'Deterministic · $0'}
			</span>

			<button
				type="button"
				onClick={() => void fetchDigest(true)}
				disabled={effectiveLoading || polishing || workspaceHashFailed}
				title="Optional zero-tool isolated AI polish (requires provider noToolsArgs; falls back to $0 deterministic summary)"
				className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-medium"
				style={{
					backgroundColor: theme.colors.accentDim,
					borderColor: theme.colors.accent,
					color: accentText,
					opacity: effectiveLoading || polishing || workspaceHashFailed ? 0.6 : 1,
				}}
				data-testid="crew-standup-polish-ai-btn"
			>
				<Sparkles className="w-3 h-3" aria-hidden="true" />
				{polishing ? 'Polishing...' : 'Polish (AI)'}
			</button>

			<button
				type="button"
				onClick={() => void handleCopyMarkdown()}
				disabled={!digest?.markdown || waitingForWorkspaceHash || workspaceHashFailed}
				title="Copy Standup Markdown"
				className="inline-flex items-center gap-1 px-2 py-0.5 rounded border text-2xs font-medium"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
					color: theme.colors.textMain,
					opacity: digest?.markdown && !waitingForWorkspaceHash && !workspaceHashFailed ? 1 : 0.5,
				}}
				data-testid="crew-standup-copy-btn"
			>
				<Copy className="w-3 h-3" aria-hidden="true" />
				Copy MD
			</button>

			<button
				type="button"
				onClick={() => {
					if (workspaceHashFailed && onRetryWorkspaceHash) {
						onRetryWorkspaceHash();
						return;
					}
					void fetchDigest(false);
				}}
				disabled={effectiveLoading || polishing}
				title="Refresh $0 deterministic standup"
				aria-label="Refresh Crew standup"
				className="p-1 rounded border"
				style={{
					backgroundColor: theme.colors.bgActivity,
					borderColor: theme.colors.border,
					color: theme.colors.textDim,
				}}
			>
				<RefreshCw
					className={`w-3 h-3 ${effectiveLoading ? 'motion-safe:animate-spin' : ''}`}
					aria-hidden="true"
				/>
			</button>
		</div>
	);

	const body = (
		<div className="space-y-3" data-testid="crew-standup-card">
			{bare && <div className="flex items-center justify-between gap-2">{headerAction}</div>}

			{effectiveLoading && !digest && (
				<div className="text-xs py-3" style={{ color: theme.colors.textDim }}>
					Building $0 deterministic Crew Shift Handoff...
				</div>
			)}

			{workspaceHashFailed && (
				<div
					className="text-xs px-3 py-2 rounded border flex flex-wrap items-center justify-between gap-2"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: errorColor,
						color: errorText,
					}}
					role="alert"
					data-testid="crew-standup-hash-error"
				>
					<span className="inline-flex items-center gap-2">
						<AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
						<span>
							{workspaceHashError
								? `Could not resolve active workspace hash (${workspaceHashError}). Retry or switch to All Workspaces.`
								: 'Could not resolve active workspace hash. Retry or switch to All Workspaces.'}
						</span>
					</span>
					{onRetryWorkspaceHash && (
						<button
							type="button"
							onClick={onRetryWorkspaceHash}
							className="px-2 py-0.5 rounded border text-2xs font-medium shrink-0"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: errorColor,
								color: errorText,
							}}
							data-testid="crew-standup-hash-retry-btn"
						>
							Retry
						</button>
					)}
				</div>
			)}

			{!workspaceHashFailed && error && (
				<div
					className="text-xs px-3 py-2 rounded border flex items-center gap-2"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: errorColor,
						color: errorText,
					}}
					role="alert"
				>
					<AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
					<span>{error}</span>
				</div>
			)}

			{digest && (
				<>
					{digest.aiFallbackReason && (
						<div
							className="text-2xs px-2.5 py-1.5 rounded border"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: warningColor,
								color: warningText,
							}}
							role="status"
							data-testid="crew-standup-ai-fallback"
						>
							{digest.aiFallbackReason}
						</div>
					)}

					{digest.enclaveIsolationNotice && (
						<div
							className="text-2xs px-2.5 py-1 rounded border"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
								color: theme.colors.textDim,
							}}
						>
							{digest.enclaveIsolationNotice}
						</div>
					)}

					{/* Compact 4-KPI Strip */}
					<div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
						<div
							className="px-2.5 py-2 rounded border"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
						>
							<div className="text-2xs" style={{ color: theme.colors.textDim }}>
								Audited VV ({digest.sinceWindow})
							</div>
							<div className="text-sm font-bold tabular-nums mt-0.5" style={{ color: successText }}>
								{digest.stats.auditedVvDelta}
							</div>
						</div>
						<div
							className="px-2.5 py-2 rounded border"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
						>
							<div className="text-2xs" style={{ color: theme.colors.textDim }}>
								Verified Slices
							</div>
							<div
								className="text-sm font-bold tabular-nums mt-0.5"
								style={{ color: theme.colors.textMain }}
							>
								{digest.stats.verifiedSlices}
							</div>
						</div>
						<div
							className="px-2.5 py-2 rounded border"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
						>
							<div className="text-2xs" style={{ color: theme.colors.textDim }}>
								Open Pushbacks
							</div>
							<div
								className="text-sm font-bold tabular-nums mt-0.5"
								style={{
									color: digest.stats.openPushbacks > 0 ? warningText : theme.colors.textMain,
								}}
							>
								{digest.stats.openPushbacks}
							</div>
						</div>
						<div
							className="px-2.5 py-2 rounded border"
							style={{
								backgroundColor: theme.colors.bgSidebar,
								borderColor: theme.colors.border,
							}}
						>
							<div className="text-2xs" style={{ color: theme.colors.textDim }}>
								Watchdog Flags
							</div>
							<div
								className="text-sm font-bold tabular-nums mt-0.5"
								style={{
									color: digest.stats.activeAnomalies > 0 ? errorText : theme.colors.textMain,
								}}
							>
								{digest.stats.activeAnomalies}
							</div>
						</div>
					</div>

					{/* Structured Narrative Sections */}
					<div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
						{digest.narrative.sections.map((section) => (
							<div
								key={section.kind}
								className="p-2.5 rounded border space-y-1.5"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
								}}
							>
								<div
									className="text-xs font-semibold flex items-center gap-1.5"
									style={{ color: theme.colors.textMain }}
								>
									{section.kind === 'challenges' ? (
										<ShieldAlert
											className="w-3.5 h-3.5 shrink-0"
											style={{ color: warningColor }}
											aria-hidden="true"
										/>
									) : (
										<CheckCircle2
											className="w-3.5 h-3.5 shrink-0"
											style={{ color: theme.colors.accent }}
											aria-hidden="true"
										/>
									)}
									<span>{section.title}</span>
								</div>
								<ul className="space-y-1 text-xs select-text">
									{section.items.map((item, idx) => {
										const itemColor =
											item.severity === 'critical'
												? errorText
												: item.severity === 'warn'
													? warningText
													: theme.colors.textMain;
										return (
											<li
												key={`${section.kind}-${idx}`}
												className="flex items-start gap-1.5"
												style={{ color: itemColor }}
											>
												<span aria-hidden="true">-</span>
												<span className="min-w-0 flex-1">
													{item.agent && (
														<span
															className="inline-block mr-1.5 px-1.5 py-0.5 rounded text-2xs font-medium"
															style={{
																backgroundColor: theme.colors.bgActivity,
																color: accentText,
															}}
														>
															{item.agent}
														</span>
													)}
													{item.text}
												</span>
											</li>
										);
									})}
								</ul>
							</div>
						))}
					</div>

					{digest.stats.openPushbacks > 0 && onOpenCrewHq && (
						<div className="flex justify-end">
							<button
								type="button"
								onClick={() => onOpenCrewHq(digest.openPushbackItems[0]?.pushbackId)}
								className="px-2.5 py-1 rounded border text-xs font-medium"
								style={{
									backgroundColor: theme.colors.accentDim,
									borderColor: theme.colors.accent,
									color: accentText,
								}}
								data-testid="crew-standup-open-crew-hq-btn"
							>
								Open in Crew HQ
							</button>
						</div>
					)}
				</>
			)}
		</div>
	);

	if (bare) {
		return body;
	}

	return (
		<SectionCard
			theme={theme}
			id={sectionId}
			title="Crew Shift Handoff (Standup)"
			icon={Compass}
			action={headerAction}
		>
			{body}
		</SectionCard>
	);
}

export interface CrewStandupModalProps {
	theme: Theme;
	isOpen: boolean;
	onClose: () => void;
	lookbackDays?: number;
	workspaceScope?: CrewWorkspaceScope;
	workspaceHash?: string;
	workspaceHashPending?: boolean;
	workspaceHashError?: string | null;
	hasActiveWorkspacePath?: boolean;
	onRetryWorkspaceHash?: () => void;
	sanitized?: boolean;
	initialDigest?: CrewStandupDigest | null;
	onOpenCrewHq?: (pushbackId?: string) => void;
}

/**
 * Standalone Shift Handoff / Crew Standup drawer (`MODAL_PRIORITIES.CREW_STANDALONE_STANDUP = 723`)
 * used when launched from Crew HQ or the Command Palette without Director's Notes open.
 */
export function CrewStandupModal({
	theme,
	isOpen,
	onClose,
	lookbackDays = 7,
	workspaceScope,
	workspaceHash,
	workspaceHashPending = false,
	workspaceHashError = null,
	hasActiveWorkspacePath = false,
	onRetryWorkspaceHash,
	sanitized = false,
	initialDigest = null,
	onOpenCrewHq,
}: CrewStandupModalProps) {
	if (!isOpen) return null;

	return (
		<Modal
			theme={theme}
			title="Crew Shift Handoff (Standup)"
			priority={MODAL_PRIORITIES.CREW_STANDALONE_STANDUP}
			onClose={onClose}
			headerIcon={<Compass className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			headerActions={<EscCloseButton theme={theme} onClose={onClose} testId="crew-standup-esc" />}
			width={780}
			testId="crew-standup-modal"
			portal
		>
			<div className="p-4 overflow-y-auto max-h-[75vh]">
				<CrewStandupCard
					theme={theme}
					lookbackDays={lookbackDays}
					workspaceScope={workspaceScope}
					workspaceHash={workspaceHash}
					workspaceHashPending={workspaceHashPending}
					workspaceHashError={workspaceHashError}
					hasActiveWorkspacePath={hasActiveWorkspacePath}
					onRetryWorkspaceHash={onRetryWorkspaceHash}
					sanitized={sanitized}
					initialDigest={initialDigest}
					onOpenCrewHq={onOpenCrewHq}
					bare
				/>
			</div>
		</Modal>
	);
}

export interface CrewDirectorNotesStandupSectionProps {
	theme: Theme;
	lookbackDays: number;
	sectionId: string;
}

/**
 * Lazy-loaded Director's Notes wrapper that owns all Crew store and workspace-hash
 * subscriptions so `RichOverview` keeps zero Crew footprint when `encoreFeatures.crew` is off.
 */
export function CrewDirectorNotesStandupSection({
	theme,
	lookbackDays,
	sectionId,
}: CrewDirectorNotesStandupSectionProps) {
	const crewWorkspaceScope = useCrewStore((s) => s.workspaceScope);
	const crewSanitizedShareMode = useCrewStore((s) => s.sanitizedShareMode);
	const crewStoreWorkspaceHash = useCrewStore((s) => s.workspaceHash);
	const {
		hash: activeSessionWorkspaceHash,
		pending: activeSessionWorkspaceHashPending,
		error: activeSessionWorkspaceHashError,
		normalizedPath: activeSessionWorkspacePath,
		retry: retryActiveSessionWorkspaceHash,
	} = useCrewWorkspaceHash({ enabled: true, syncToStore: true });
	const crewWorkspaceHash = activeSessionWorkspacePath
		? activeSessionWorkspaceHash
		: crewStoreWorkspaceHash;

	const handleOpenCrewHq = useCallback((pushbackId?: string) => {
		const crewState = useCrewStore.getState();
		crewState.setActiveTab('stage');
		const targetPushbackId =
			pushbackId ?? crewState.pushbacks.find((pb) => pb.status === 'open')?.pushbackId ?? null;
		crewState.setFocusedPushbackId(targetPushbackId);
		if (targetPushbackId) {
			const matching = crewState.pushbacks.find((pb) => pb.pushbackId === targetPushbackId);
			if (matching?.taskId) {
				crewState.setSelectedTaskId(matching.taskId);
			}
		}
		void crewState.loadPushbacks();
		useModalStore.getState().closeModal('directorNotes');
		useModalStore.getState().openModal('crewHq');
	}, []);

	return (
		<CrewStandupCard
			theme={theme}
			lookbackDays={lookbackDays}
			workspaceScope={crewWorkspaceScope}
			workspaceHash={crewWorkspaceHash}
			workspaceHashPending={activeSessionWorkspaceHashPending}
			workspaceHashError={activeSessionWorkspacePath ? activeSessionWorkspaceHashError : null}
			hasActiveWorkspacePath={Boolean(activeSessionWorkspacePath)}
			onRetryWorkspaceHash={retryActiveSessionWorkspaceHash}
			sanitized={crewSanitizedShareMode}
			onOpenCrewHq={handleOpenCrewHq}
			sectionId={sectionId}
		/>
	);
}
