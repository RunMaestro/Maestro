/**
 * CrewPostureControls - Editable Rigor & Autonomy Posture Controls
 * for Crew HQ Header (`compact`) and Settings -> Plugins -> Maestro Crew (`panel`).
 *
 * Reconciled against `expansion-board.md` Post #18 (Floor #6) & `ux-expansion-design.md`:
 * - Persists workspace/persona overrides strictly in Maestro's `crew-cache.sqlite` v2
 *   via `window.maestro.crew.setPosture` (never mutates external Crew `ledger.db` or `.crew.json`).
 * - Requires explicit inline confirmation when escalating Autonomy above `critical-only`
 *   (`autopilot`) or disabling Rigor (`off`).
 * - Zero hardcoded hex colors and zero raw HTML injection.
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, ChevronDown, RefreshCw, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewPostureAutonomyLevel,
	CrewPostureConfig,
	CrewRigorLevel,
} from '../../../shared/crew/types';
import type { CrewPostureSetRequest } from '../../../shared/crew/ipc';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useClickOutside } from '../../hooks/ui/useClickOutside';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useCrewStore } from '../../stores/crewStore';
import { useResolvedCrewWorkspaceHash } from '../../utils/crewWorkspaceHash';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Spinner } from '../ui/Spinner';
import { getCrewSemanticColor, getCrewSemanticTextColor } from './crewTheme';

export interface CrewPostureControlsProps {
	theme: Theme;
	colorBlindMode: boolean;
	posture: CrewPostureConfig | null;
	loading?: boolean;
	saving?: boolean;
	error?: string | null;
	variant: 'compact' | 'panel';
	personaId?: string;
	onUpdatePosture: (req: CrewPostureSetRequest) => Promise<CrewPostureConfig | null>;
	onRetry?: () => Promise<CrewPostureConfig | null> | void;
	/** Floor #7: lock posture edits while inspecting a read-only hosted peer mirror. */
	readOnly?: boolean;
	readOnlyReason?: string;
}

const AUTONOMY_LABELS: Record<CrewPostureAutonomyLevel, string> = {
	boardroom: 'Boardroom',
	strategic: 'Strategic',
	'critical-only': 'Critical Only',
	autopilot: 'Autopilot',
};

const AUTONOMY_DESCRIPTIONS: Record<CrewPostureAutonomyLevel, string> = {
	boardroom: 'Crew consults you on every major milestone and tradeoff.',
	strategic: 'Crew pauses on architecture, scope, and security calls.',
	'critical-only': 'Crew interrupts only for critical security, data-loss, or scope risks.',
	autopilot: 'Highest agent autonomy: auto-accepts non-critical pushbacks (SafeGate stays locked).',
};

const RIGOR_OPTIONS: Array<{ value: CrewRigorLevel; label: string }> = [
	{ value: 'off', label: 'Off' },
	{ value: 'lite', label: 'Lite' },
	{ value: 'full', label: 'Full' },
	{ value: 'paranoid', label: 'Paranoid' },
];

const AUTONOMY_OPTIONS: Array<{
	value: CrewPostureAutonomyLevel;
	label: string;
	shortLabel: string;
}> = [
	{ value: 'boardroom', label: 'Boardroom', shortLabel: 'Board' },
	{ value: 'strategic', label: 'Strategic', shortLabel: 'Strat' },
	{ value: 'critical-only', label: 'Critical Only', shortLabel: 'Crit' },
	{ value: 'autopilot', label: 'Autopilot', shortLabel: 'Auto' },
];

const COMPACT_POPOVER_WIDTH_PX = 340;
const COMPACT_POPOVER_EDGE_PAD_PX = 16;

function findHorizontalBounds(element: HTMLElement): {
	left: number;
	right: number;
	observedElements: HTMLElement[];
} {
	const viewportWidth =
		typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 0;
	let left = 0;
	let right = viewportWidth;
	const observedElements: HTMLElement[] = [];

	let ancestor = element.parentElement;
	while (ancestor && ancestor !== document.body && ancestor !== document.documentElement) {
		const computed = window.getComputedStyle(ancestor);
		const overflowX = computed.overflowX || computed.overflow;
		if (
			overflowX === 'hidden' ||
			overflowX === 'clip' ||
			overflowX === 'auto' ||
			overflowX === 'scroll'
		) {
			const rect = ancestor.getBoundingClientRect();
			if (rect.width > 0) {
				if (right === 0) {
					left = rect.left;
					right = rect.right;
				} else {
					left = Math.max(left, rect.left);
					right = Math.min(right, rect.right);
				}
				observedElements.push(ancestor);
			}
		}
		ancestor = ancestor.parentElement;
	}

	return { left, right, observedElements };
}

export function CrewPostureControls({
	theme,
	colorBlindMode,
	posture,
	loading: loadingProp,
	saving = false,
	error = null,
	variant,
	personaId,
	onUpdatePosture,
	onRetry,
	readOnly = false,
	readOnlyReason,
}: CrewPostureControlsProps) {
	const [menuOpen, setMenuOpen] = useState(false);
	const [pendingAutonomyConfirm, setPendingAutonomyConfirm] = useState<{
		autonomy: CrewPostureAutonomyLevel;
		workspaceId: string | undefined;
		workspacePath: string;
	} | null>(null);
	const [pendingRigorOffConfirm, setPendingRigorOffConfirm] = useState<{
		workspaceId: string | undefined;
		workspacePath: string;
		personaId: string | undefined;
	} | null>(null);
	const [savedFlash, setSavedFlash] = useState(false);
	const [popoverPosition, setPopoverPosition] = useState<{
		left: number;
		maxWidth: number;
	} | null>(null);
	const containerRef = useRef<HTMLDivElement | null>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const storeWorkspaceHash = useCrewStore((s) => s.workspaceHash);
	const storePostureLoading = useCrewStore((s) => s.postureLoading);
	const storeLoadPosture = useCrewStore((s) => s.loadPosture);
	const {
		hash: resolvedWorkspaceHash,
		pending: workspaceHashPending,
		normalizedPath: activeWorkspacePath,
	} = useResolvedCrewWorkspaceHash({ enabled: !readOnly });
	const loading = loadingProp ?? storePostureLoading;
	const expectedWorkspaceHash = activeWorkspacePath ? resolvedWorkspaceHash : storeWorkspaceHash;
	const storeSyncedWithResolved =
		!activeWorkspacePath ||
		!storeWorkspaceHash ||
		(Boolean(resolvedWorkspaceHash) && storeWorkspaceHash === resolvedWorkspaceHash);
	// Only display and permit edits when the active workspace hash is resolved and the loaded posture agrees.
	const postureMatchesTarget =
		!workspaceHashPending &&
		posture !== null &&
		storeSyncedWithResolved &&
		(!expectedWorkspaceHash || posture.workspaceId === expectedWorkspaceHash);
	const currentTargetWorkspaceId = expectedWorkspaceHash ?? posture?.workspaceId;
	const currentTargetWorkspaceRef = useRef<string | undefined>(currentTargetWorkspaceId);
	currentTargetWorkspaceRef.current = currentTargetWorkspaceId;
	const activeWorkspacePathRef = useRef<string>(activeWorkspacePath);
	activeWorkspacePathRef.current = activeWorkspacePath;
	const postureReadyForTarget = !workspaceHashPending && postureMatchesTarget && !loading;
	const postureReadyRef = useRef<boolean>(postureReadyForTarget);
	postureReadyRef.current = postureReadyForTarget;

	const handleRetry = useCallback(() => {
		if (onRetry) {
			void onRetry();
		} else {
			void storeLoadPosture(expectedWorkspaceHash ?? storeWorkspaceHash);
		}
	}, [onRetry, storeLoadPosture, expectedWorkspaceHash, storeWorkspaceHash]);

	useEffect(() => {
		return () => {
			if (savedTimerRef.current) {
				clearTimeout(savedTimerRef.current);
				savedTimerRef.current = null;
			}
		};
	}, []);

	// Close compact editor and discard pending confirmations immediately on read-only transitions.
	useEffect(() => {
		if (!readOnly) return;
		setMenuOpen(false);
		setPendingAutonomyConfirm(null);
		setPendingRigorOffConfirm(null);
	}, [readOnly]);

	// Cancel pending confirmations if the target workspace path/hash or persona changes or posture is no longer ready.
	useEffect(() => {
		if (
			pendingAutonomyConfirm &&
			(!postureReadyForTarget ||
				pendingAutonomyConfirm.workspaceId !== currentTargetWorkspaceId ||
				pendingAutonomyConfirm.workspacePath !== activeWorkspacePath)
		) {
			setPendingAutonomyConfirm(null);
		}
		if (
			pendingRigorOffConfirm &&
			(!postureReadyForTarget ||
				pendingRigorOffConfirm.workspaceId !== currentTargetWorkspaceId ||
				pendingRigorOffConfirm.workspacePath !== activeWorkspacePath ||
				pendingRigorOffConfirm.personaId !== personaId)
		) {
			setPendingRigorOffConfirm(null);
		}
	}, [
		activeWorkspacePath,
		currentTargetWorkspaceId,
		personaId,
		postureReadyForTarget,
		pendingAutonomyConfirm,
		pendingRigorOffConfirm,
	]);

	const compactPopoverOpen = menuOpen && variant === 'compact' && !readOnly;
	const closeMenu = useCallback(() => setMenuOpen(false), []);
	useClickOutside(containerRef, closeMenu, compactPopoverOpen);
	useModalLayer(
		MODAL_PRIORITIES.CREW_POSTURE_POPOVER,
		'Workspace Posture',
		() => {
			closeMenu();
			triggerRef.current?.focus();
		},
		{
			enabled: compactPopoverOpen,
			focusTrap: 'none',
			blocksLowerLayers: false,
			capturesFocus: false,
			blocksAppShortcuts: false,
		}
	);

	useLayoutEffect(() => {
		if (!menuOpen || readOnly || variant !== 'compact') {
			setPopoverPosition(null);
			return;
		}
		const container = containerRef.current;
		if (!container) return;

		let observedElements: HTMLElement[] = [];
		const updatePosition = () => {
			const containerRect = container.getBoundingClientRect();
			const bounds = findHorizontalBounds(container);
			observedElements = bounds.observedElements;
			const boundsWidth = bounds.right - bounds.left;
			if (containerRect.width <= 0 || boundsWidth <= 0) return;

			const pad =
				boundsWidth >= COMPACT_POPOVER_WIDTH_PX + COMPACT_POPOVER_EDGE_PAD_PX * 2
					? COMPACT_POPOVER_EDGE_PAD_PX
					: Math.min(COMPACT_POPOVER_EDGE_PAD_PX, Math.max(8, Math.floor(boundsWidth * 0.04)));
			const maxWidth = Math.max(0, boundsWidth - pad * 2);
			const popoverWidth = Math.min(COMPACT_POPOVER_WIDTH_PX, maxWidth);
			const minLeft = bounds.left + pad;
			const maxLeft = Math.max(minLeft, bounds.right - pad - popoverWidth);
			const preferredLeft = containerRect.right - popoverWidth;
			const clampedLeft = Math.min(Math.max(preferredLeft, minLeft), maxLeft);
			const nextLeft = Math.round(clampedLeft - containerRect.left);
			const nextMaxWidth = Math.floor(maxWidth);

			setPopoverPosition((prev) =>
				prev && prev.left === nextLeft && prev.maxWidth === nextMaxWidth
					? prev
					: { left: nextLeft, maxWidth: nextMaxWidth }
			);
		};

		updatePosition();
		window.addEventListener('resize', updatePosition);
		let resizeObserver: ResizeObserver | null = null;
		if (typeof ResizeObserver !== 'undefined') {
			resizeObserver = new ResizeObserver(updatePosition);
			resizeObserver.observe(container);
			if (container.parentElement) resizeObserver.observe(container.parentElement);
			for (const el of observedElements) {
				resizeObserver.observe(el);
			}
		}

		return () => {
			window.removeEventListener('resize', updatePosition);
			resizeObserver?.disconnect();
		};
	}, [menuOpen, readOnly, variant]);

	const effectiveRigor: CrewRigorLevel =
		postureReadyForTarget && posture
			? personaId
				? (posture.personaRigorOverrides[personaId] ?? posture.rigor)
				: posture.rigor
			: 'full';
	const effectiveAutonomy: CrewPostureAutonomyLevel =
		postureReadyForTarget && posture ? posture.autonomy : 'critical-only';

	const commitChange = useCallback(
		async (req: CrewPostureSetRequest) => {
			if (readOnly || saving || !postureReadyRef.current) return;
			const targetWorkspaceId = req.workspaceId ?? currentTargetWorkspaceRef.current;
			const targetWorkspacePath = activeWorkspacePathRef.current;
			const res = await onUpdatePosture({
				...req,
				...(targetWorkspaceId !== undefined ? { workspaceId: targetWorkspaceId } : {}),
			});
			if (
				res &&
				currentTargetWorkspaceRef.current === targetWorkspaceId &&
				activeWorkspacePathRef.current === targetWorkspacePath
			) {
				setSavedFlash(true);
				if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
				savedTimerRef.current = setTimeout(() => {
					setSavedFlash(false);
					savedTimerRef.current = null;
				}, 2000);
			}
		},
		[onUpdatePosture, readOnly, saving]
	);

	const handleAutonomySelect = useCallback(
		(next: CrewPostureAutonomyLevel) => {
			if (readOnly || saving || !postureReadyForTarget || next === effectiveAutonomy) return;
			// Escalating agent autonomy above critical-only (`autopilot`) requires inline confirmation
			if (next === 'autopilot') {
				setPendingAutonomyConfirm({
					autonomy: next,
					workspaceId: currentTargetWorkspaceRef.current,
					workspacePath: activeWorkspacePathRef.current,
				});
				return;
			}
			setPendingAutonomyConfirm(null);
			void commitChange({ autonomy: next });
		},
		[commitChange, effectiveAutonomy, postureReadyForTarget, readOnly, saving]
	);

	const handleRigorSelect = useCallback(
		(next: CrewRigorLevel) => {
			if (readOnly || saving || !postureReadyForTarget || next === effectiveRigor) return;
			if (next === 'off') {
				setPendingRigorOffConfirm({
					workspaceId: currentTargetWorkspaceRef.current,
					workspacePath: activeWorkspacePathRef.current,
					personaId,
				});
				return;
			}
			setPendingRigorOffConfirm(null);
			void commitChange({ rigor: next, ...(personaId ? { personaId } : {}) });
		},
		[commitChange, effectiveRigor, personaId, postureReadyForTarget, readOnly, saving]
	);

	const warningColor = getCrewSemanticColor('warning', theme, colorBlindMode);
	const successColor = getCrewSemanticColor('success', theme, colorBlindMode);
	const successText = getCrewSemanticTextColor('success', theme, colorBlindMode);
	const errorText = getCrewSemanticTextColor('error', theme, colorBlindMode);

	const confirmationBlocks = (
		<>
			{!readOnly && pendingAutonomyConfirm?.autonomy === 'autopilot' && (
				<div
					className="rounded border p-2 flex flex-wrap items-center justify-between gap-2 text-2xs"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: warningColor,
					}}
					data-testid="crew-posture-autonomy-confirm"
				>
					<span
						className="inline-flex items-center gap-1.5"
						style={{ color: theme.colors.textMain }}
					>
						<ShieldAlert
							className="w-3.5 h-3.5 shrink-0"
							style={{ color: warningColor }}
							aria-hidden="true"
						/>
						<span>
							Escalating autonomy above Critical Only enables Autopilot (auto-accepts non-critical
							pushbacks; SafeGate hard-blocks stay locked). Confirm?
						</span>
					</span>
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							onClick={() => setPendingAutonomyConfirm(null)}
							className="px-2 py-0.5 rounded border"
							style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
						>
							Cancel
						</button>
						<button
							type="button"
							disabled={readOnly || saving || !postureReadyForTarget}
							onClick={() => {
								const target = pendingAutonomyConfirm;
								setPendingAutonomyConfirm(null);
								if (
									!target ||
									!postureReadyRef.current ||
									target.workspaceId !== currentTargetWorkspaceRef.current ||
									target.workspacePath !== activeWorkspacePathRef.current
								) {
									return;
								}
								void commitChange({
									autonomy: 'autopilot',
									confirmedEscalation: true,
									...(target.workspaceId !== undefined ? { workspaceId: target.workspaceId } : {}),
								});
							}}
							className="px-2 py-0.5 rounded font-medium disabled:opacity-50"
							style={{ backgroundColor: warningColor, color: theme.colors.bgMain }}
							data-testid="crew-posture-autonomy-confirm-btn"
						>
							Enable Autopilot
						</button>
					</div>
				</div>
			)}

			{!readOnly && pendingRigorOffConfirm && (
				<div
					className="rounded border p-2 flex flex-wrap items-center justify-between gap-2 text-2xs"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: warningColor,
					}}
					data-testid="crew-posture-rigor-off-confirm"
				>
					<span style={{ color: theme.colors.textMain }}>
						Setting Rigor to Off skips optional verification checks for this workspace. Confirm?
					</span>
					<div className="flex items-center gap-1.5">
						<button
							type="button"
							onClick={() => setPendingRigorOffConfirm(null)}
							className="px-2 py-0.5 rounded border"
							style={{ borderColor: theme.colors.border, color: theme.colors.textDim }}
						>
							Cancel
						</button>
						<button
							type="button"
							disabled={readOnly || saving || !postureReadyForTarget}
							onClick={() => {
								const target = pendingRigorOffConfirm;
								setPendingRigorOffConfirm(null);
								if (
									!target ||
									!postureReadyRef.current ||
									target.workspaceId !== currentTargetWorkspaceRef.current ||
									target.workspacePath !== activeWorkspacePathRef.current ||
									target.personaId !== personaId
								) {
									return;
								}
								void commitChange({
									rigor: 'off',
									...(target.personaId ? { personaId: target.personaId } : {}),
									...(target.workspaceId !== undefined ? { workspaceId: target.workspaceId } : {}),
								});
							}}
							className="px-2 py-0.5 rounded font-medium disabled:opacity-50"
							style={{ backgroundColor: warningColor, color: theme.colors.bgMain }}
							data-testid="crew-posture-rigor-off-confirm-btn"
						>
							Confirm Off
						</button>
					</div>
				</div>
			)}
		</>
	);

	// Compact header trigger + dropdown for CrewModal header
	if (variant === 'compact') {
		const triggerDisabled = readOnly || (!postureReadyForTarget && !error);
		return (
			<div ref={containerRef} className="relative" data-testid="crew-posture-compact">
				<button
					ref={triggerRef}
					type="button"
					disabled={triggerDisabled}
					onClick={() => {
						if (!triggerDisabled) setMenuOpen((prev) => !prev);
					}}
					aria-expanded={menuOpen}
					className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium disabled:opacity-50 disabled:cursor-not-allowed"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: menuOpen ? theme.colors.accent : theme.colors.border,
						color: theme.colors.textMain,
					}}
					title={
						readOnly
							? (readOnlyReason ?? 'Read-only hosted mirror. Manage posture directly on that host.')
							: !postureReadyForTarget
								? error
									? 'Failed to load workspace posture. Click to retry.'
									: 'Loading workspace posture...'
								: 'Edit workspace Rigor & Autonomy posture overrides'
					}
					data-testid="crew-posture-compact-trigger"
				>
					<SlidersHorizontal
						className="w-3 h-3"
						style={{ color: theme.colors.accent }}
						aria-hidden="true"
					/>
					<span>
						{postureReadyForTarget
							? `${AUTONOMY_LABELS[effectiveAutonomy]} · ${effectiveRigor}`
							: error
								? 'Posture · Retry'
								: 'Posture · Loading...'}
					</span>
					{saving || (!postureReadyForTarget && !error) ? (
						<Spinner size={10} />
					) : savedFlash ? (
						<Check className="w-3 h-3" style={{ color: successColor }} aria-hidden="true" />
					) : (
						<ChevronDown className="w-3 h-3 opacity-70" aria-hidden="true" />
					)}
				</button>

				{menuOpen && !readOnly && (
					<div
						className="absolute left-0 top-full mt-1.5 w-[340px] max-w-[calc(100vw-2rem)] rounded-lg border shadow-xl p-3 space-y-2.5 z-50 text-xs"
						style={{
							...(popoverPosition
								? { left: popoverPosition.left, maxWidth: popoverPosition.maxWidth }
								: {}),
							backgroundColor: theme.colors.bgSidebar,
							borderColor: theme.colors.border,
						}}
						data-testid="crew-posture-compact-popover"
					>
						<div className="flex items-center justify-between">
							<span className="font-semibold" style={{ color: theme.colors.textMain }}>
								Workspace Posture
							</span>
							<span className="text-2xs" style={{ color: theme.colors.textDim }}>
								Saved in Maestro cache
							</span>
						</div>

						{postureReadyForTarget ? (
							<>
								<div className="space-y-1">
									<div className="text-2xs font-medium" style={{ color: theme.colors.textDim }}>
										Autonomy Bar
									</div>
									<SegmentedControl<CrewPostureAutonomyLevel>
										value={effectiveAutonomy}
										onChange={handleAutonomySelect}
										theme={theme}
										ariaLabel="Crew Autonomy level"
										testId="crew-posture-autonomy-control"
										options={AUTONOMY_OPTIONS}
									/>
									<div className="text-2xs" style={{ color: theme.colors.textDim }}>
										{AUTONOMY_DESCRIPTIONS[effectiveAutonomy]}
									</div>
								</div>

								<div className="space-y-1">
									<div className="text-2xs font-medium" style={{ color: theme.colors.textDim }}>
										Verification Rigor
									</div>
									<SegmentedControl<CrewRigorLevel>
										value={effectiveRigor}
										onChange={handleRigorSelect}
										theme={theme}
										ariaLabel="Crew Rigor level"
										testId="crew-posture-rigor-control"
										options={RIGOR_OPTIONS}
									/>
								</div>

								{confirmationBlocks}
							</>
						) : (
							<div
								className="rounded border p-2.5 text-2xs flex items-center justify-between gap-2"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textDim,
								}}
								data-testid="crew-posture-loading-state"
							>
								<span className="inline-flex items-center gap-1.5">
									{!error && <Spinner size={12} />}
									<span>
										{error
											? 'Posture could not be loaded for this workspace.'
											: 'Loading workspace posture...'}
									</span>
								</span>
							</div>
						)}

						{error && (
							<div className="flex items-center justify-between gap-2 text-2xs">
								<span style={{ color: errorText }}>{error}</span>
								<button
									type="button"
									onClick={handleRetry}
									disabled={loading}
									className="inline-flex items-center gap-1 px-2 py-0.5 rounded border shrink-0 disabled:opacity-50"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
										color: theme.colors.textMain,
									}}
									data-testid="crew-posture-retry-btn"
								>
									<RefreshCw className="w-3 h-3" aria-hidden="true" />
									Retry
								</button>
							</div>
						)}
					</div>
				)}
			</div>
		);
	}

	// Full settings card panel for CrewSettingsSection
	return (
		<div
			className="rounded border p-3 space-y-3"
			style={{
				backgroundColor: theme.colors.bgActivity,
				borderColor: theme.colors.border,
			}}
			data-testid="crew-posture-panel"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div>
					<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
						Rigor &amp; Autonomy Posture
					</div>
					<div className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
						Workspace-scoped overrides persisted locally in Maestro&apos;s Crew cache.
					</div>
				</div>
				<div className="flex items-center gap-1.5 text-2xs" style={{ color: theme.colors.textDim }}>
					{(saving || (!postureReadyForTarget && !error)) && <Spinner size={12} />}
					{savedFlash && (
						<span className="inline-flex items-center gap-1" style={{ color: successText }}>
							<Check className="w-3 h-3" aria-hidden="true" />
							Saved
						</span>
					)}
				</div>
			</div>

			{postureReadyForTarget ? (
				<>
					<div className="flex flex-wrap items-center justify-between gap-2">
						<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
							Autonomy Bar
						</span>
						<SegmentedControl<CrewPostureAutonomyLevel>
							value={effectiveAutonomy}
							onChange={handleAutonomySelect}
							theme={theme}
							ariaLabel="Crew Autonomy level"
							testId="crew-settings-autonomy-control"
							options={AUTONOMY_OPTIONS}
						/>
					</div>
					<div className="text-2xs" style={{ color: theme.colors.textDim }}>
						{AUTONOMY_DESCRIPTIONS[effectiveAutonomy]}
					</div>

					<div className="flex flex-wrap items-center justify-between gap-2 pt-1">
						<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
							Verification Rigor
						</span>
						<SegmentedControl<CrewRigorLevel>
							value={effectiveRigor}
							onChange={handleRigorSelect}
							theme={theme}
							ariaLabel="Crew Rigor level"
							testId="crew-settings-rigor-control"
							options={RIGOR_OPTIONS}
						/>
					</div>

					{confirmationBlocks}
				</>
			) : (
				<div
					className="rounded border px-3 py-2 text-xs flex items-center gap-2"
					style={{
						backgroundColor: theme.colors.bgMain,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="crew-posture-loading-state"
				>
					{!error && <Spinner size={12} />}
					<span>
						{error
							? 'Posture could not be loaded for this workspace. Retry to edit.'
							: 'Loading workspace posture...'}
					</span>
				</div>
			)}

			{error && (
				<div className="flex items-center justify-between gap-2 text-2xs">
					<span style={{ color: errorText }}>{error}</span>
					{!readOnly && (
						<button
							type="button"
							onClick={handleRetry}
							disabled={loading}
							className="inline-flex items-center gap-1 px-2 py-0.5 rounded border shrink-0 disabled:opacity-50"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-posture-retry-btn"
						>
							<RefreshCw className="w-3 h-3" aria-hidden="true" />
							Retry
						</button>
					)}
				</div>
			)}
		</div>
	);
}
