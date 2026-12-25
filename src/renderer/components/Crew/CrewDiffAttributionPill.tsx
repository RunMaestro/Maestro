/**
 * CrewDiffAttributionPill - Sibling persona attribution badge & portaled popover
 * for `GitDiffViewer.tsx` (Phase 7D / Floor #11).
 *
 * Hard Invariants:
 * - Rendered as a sibling beside `<GitFilePathHeader>` (NEVER nested inside a `<button>`).
 * - Zero layout shift (`0px` CLS) when unattributed or toggle is off.
 * - Explicitly distinguishes `Ledger Verified` vs `Board Slice` vs `Git Trailer (Unverified)`.
 * - Portaled popover (`document.body`) registered on `MODAL_PRIORITIES.CREW_DIFF_ATTRIBUTION_POPOVER`
 *   (201 > `GIT_DIFF`: 200) so Escape closes the popover before the diff viewer.
 * - Zero hardcoded hex colors, zero raw HTML injection, zero em/en dashes.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
	AlertTriangle,
	ExternalLink,
	Layers,
	MessageSquare,
	ShieldCheck,
	User,
	X,
} from 'lucide-react';
import type { Theme } from '../../types';
import type {
	CrewDiffAttributionMap,
	CrewDiffProvenance,
	CrewFileAttribution,
} from '../../../shared/crew/types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { useModalLayer } from '../../hooks/ui/useModalLayer';
import { useCrewStore } from '../../stores/crewStore';
import { useModalStore } from '../../stores/modalStore';
import { getCrewSemanticTextColor, sanitizeBoardDisplayText } from './crewTheme';

export interface CrewDiffAttributionLoaderProps {
	cwd: string;
	files: readonly string[];
	requestKey: string;
	onAttributionStateChange: (state: { key: string; map: CrewDiffAttributionMap } | null) => void;
}

/**
 * Headless lazy loader mounted ONLY when Encore Crew is enabled, diff is local (not SSH),
 * and the user opts into Crew Attribution without a preloaded `crewAttributionMap`.
 */
export function CrewDiffAttributionLoader({
	cwd,
	files,
	requestKey,
	onAttributionStateChange,
}: CrewDiffAttributionLoaderProps) {
	const reqSeqRef = useRef(0);

	useEffect(() => {
		const reqSeq = ++reqSeqRef.current;
		onAttributionStateChange(null);
		const bridge = typeof window !== 'undefined' ? window.maestro?.crew : null;
		if (!bridge?.getDiffAttribution) return;
		let cancelled = false;
		void bridge
			.getDiffAttribution({ cwd, files: [...files] })
			.then((map) => {
				if (!cancelled && reqSeqRef.current === reqSeq) {
					onAttributionStateChange({ key: requestKey, map });
				}
			})
			.catch(() => {
				if (!cancelled && reqSeqRef.current === reqSeq) {
					onAttributionStateChange(null);
				}
			});
		return () => {
			cancelled = true;
			reqSeqRef.current += 1;
		};
	}, [cwd, files, requestKey, onAttributionStateChange]);

	return null;
}

export interface CrewDiffAttributionPillProps {
	theme: Theme;
	colorBlindMode: boolean;
	attribution: CrewFileAttribution | null | undefined;
	onOpenDossier?: (personaId: string) => void;
	onJumpToBoardPost?: (flashmobSlug: string, postNumber: number | null) => void;
	/** When true, fall back to opening Crew HQ directly when no override handler is provided. */
	enableDefaultNavigation?: boolean;
}

export function getProvenanceMeta(
	provenance: CrewDiffProvenance,
	theme: Theme,
	colorBlindMode: boolean
): { label: string; color: string; description: string } {
	switch (provenance) {
		case 'ledger_verified':
			return {
				label: 'Ledger Verified',
				color: getCrewSemanticTextColor('success', theme, colorBlindMode),
				description:
					'Confirmed across verified run history (commit SHA / path) and FlashMob board.',
			};
		case 'board_slice':
			return {
				label: 'Board Slice',
				color: getCrewSemanticTextColor('accent', theme, colorBlindMode),
				description: 'Matched disjoint plan.json owns[] / board.md slice ownership.',
			};
		case 'git_trailer_unverified':
			return {
				label: 'Git Trailer (Unverified)',
				color: getCrewSemanticTextColor('warning', theme, colorBlindMode),
				description:
					'Parsed from commit Crew: trailer without corroborating ledger or board slice.',
			};
		case 'unattributed':
		default:
			return {
				label: 'Unattributed',
				color: theme.colors.textDim,
				description: 'No verified Crew attribution evidence for this file.',
			};
	}
}

export function CrewDiffAttributionPill({
	theme,
	colorBlindMode,
	attribution,
	onOpenDossier,
	onJumpToBoardPost,
	enableDefaultNavigation = false,
}: CrewDiffAttributionPillProps) {
	const [open, setOpen] = useState(false);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const popoverRef = useRef<HTMLDivElement>(null);
	const [popoverPos, setPopoverPos] = useState<{ top: number; left: number }>({
		top: 64,
		left: 64,
	});

	const closePopover = useCallback(() => setOpen(false), []);

	const resolvedOpenDossier =
		onOpenDossier ??
		(enableDefaultNavigation
			? (personaId: string) => {
					useCrewStore.getState().setSelectedPersonaId(personaId);
					useCrewStore.getState().setActiveTab('roster');
					useModalStore.getState().openModal('crewHq');
				}
			: undefined);

	const resolvedJumpToBoardPost =
		onJumpToBoardPost ??
		(enableDefaultNavigation
			? (_flashmobSlug: string, _postNumber: number | null) => {
					useCrewStore.getState().setActiveTab('stage');
					useModalStore.getState().openModal('crewHq');
				}
			: undefined);

	useModalLayer(
		MODAL_PRIORITIES.CREW_DIFF_ATTRIBUTION_POPOVER,
		'Crew Diff Attribution Popover',
		closePopover,
		{ enabled: open, containerRef: popoverRef }
	);

	useEffect(() => {
		if (!open || !triggerRef.current) return;
		const rect = triggerRef.current.getBoundingClientRect();
		const width = 320;
		const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1024;
		const left = Math.max(12, Math.min(rect.right - width, viewportW - width - 12));
		const top = Math.min(
			rect.bottom + 6,
			(typeof window !== 'undefined' ? window.innerHeight : 768) - 220
		);
		setPopoverPos({ top: Math.max(12, top), left });
	}, [open]);

	if (!attribution || attribution.provenance === 'unattributed') {
		return null;
	}

	const meta = getProvenanceMeta(attribution.provenance, theme, colorBlindMode);
	const author = attribution.authorPersonaId
		? sanitizeBoardDisplayText(attribution.authorPersonaId)
		: null;
	const verifier = attribution.verifierPersonaId
		? sanitizeBoardDisplayText(attribution.verifierPersonaId)
		: null;
	const surfaceBg = theme.colors.surfaceElevated ?? theme.colors.bgSidebar;

	const ProvenanceIcon =
		attribution.provenance === 'ledger_verified'
			? ShieldCheck
			: attribution.provenance === 'board_slice'
				? Layers
				: AlertTriangle;

	return (
		<div
			className="shrink-0 flex items-center gap-1.5 pr-2"
			data-testid="crew-diff-attribution-pills"
		>
			<button
				ref={triggerRef}
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded border text-2xs font-medium transition-opacity hover:opacity-90 cursor-pointer"
				style={{
					backgroundColor: theme.colors.bgMain,
					borderColor: meta.color,
					color: theme.colors.textMain,
				}}
				aria-expanded={open}
				aria-haspopup="dialog"
				aria-label={`Crew attribution: ${meta.label}${author ? `, authored by ${author}` : ''}${verifier ? `, verified by ${verifier}` : ''}`}
				data-testid="crew-diff-attribution-pill"
				data-provenance={attribution.provenance}
			>
				<ProvenanceIcon
					className="w-3 h-3 shrink-0"
					style={{ color: meta.color }}
					aria-hidden="true"
				/>
				<span style={{ color: meta.color }} data-testid="crew-diff-provenance-badge">
					{meta.label}
				</span>
				{author && (
					<span className="hidden sm:inline" style={{ color: theme.colors.textMain }}>
						· {author}
					</span>
				)}
				{verifier && (
					<span className="hidden md:inline" style={{ color: theme.colors.textDim }}>
						(chk: {verifier})
					</span>
				)}
			</button>

			{open &&
				typeof document !== 'undefined' &&
				createPortal(
					<div
						className="fixed inset-0 z-[10050]"
						onClick={closePopover}
						data-testid="crew-diff-attribution-backdrop"
					>
						<div
							ref={popoverRef}
							role="dialog"
							aria-label="Crew file attribution details"
							className="fixed w-[320px] rounded-lg border shadow-xl p-3 space-y-2.5 text-xs"
							style={{
								top: popoverPos.top,
								left: popoverPos.left,
								backgroundColor: surfaceBg,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							onClick={(e) => e.stopPropagation()}
							data-testid="crew-diff-attribution-popover"
						>
							<div className="flex items-start justify-between gap-2">
								<div className="space-y-0.5 min-w-0">
									<div
										className="flex items-center gap-1.5 font-semibold"
										style={{ color: meta.color }}
									>
										<ProvenanceIcon className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
										<span>{meta.label}</span>
									</div>
									<p className="text-2xs leading-snug" style={{ color: theme.colors.textDim }}>
										{meta.description}
									</p>
								</div>
								<button
									type="button"
									onClick={closePopover}
									className="p-1 rounded hover:opacity-80"
									style={{ color: theme.colors.textDim }}
									aria-label="Close attribution details"
								>
									<X className="w-3.5 h-3.5" aria-hidden="true" />
								</button>
							</div>

							<div
								className="rounded border p-2 space-y-1 text-2xs"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
								}}
							>
								<div className="flex justify-between gap-2">
									<span style={{ color: theme.colors.textDim }}>File</span>
									<span className="font-mono truncate" style={{ color: theme.colors.textMain }}>
										{sanitizeBoardDisplayText(attribution.relPath)}
									</span>
								</div>
								{author && (
									<div className="flex justify-between gap-2">
										<span style={{ color: theme.colors.textDim }}>Author</span>
										<span className="font-medium" style={{ color: theme.colors.textMain }}>
											{author}
										</span>
									</div>
								)}
								{verifier && (
									<div className="flex justify-between gap-2">
										<span style={{ color: theme.colors.textDim }}>Verifier</span>
										<span className="font-medium" style={{ color: theme.colors.textMain }}>
											{verifier}
											{attribution.verifierVerdict ? ` (${attribution.verifierVerdict})` : ''}
										</span>
									</div>
								)}
								{attribution.receiptRef && (
									<div className="flex justify-between gap-2">
										<span style={{ color: theme.colors.textDim }}>Receipt</span>
										<span className="font-mono truncate" style={{ color: theme.colors.textMain }}>
											{sanitizeBoardDisplayText(attribution.receiptRef)}
										</span>
									</div>
								)}
							</div>

							<div className="flex flex-wrap items-center gap-2 pt-0.5">
								{author && resolvedOpenDossier && (
									<button
										type="button"
										onClick={() => {
											closePopover();
											resolvedOpenDossier(author);
										}}
										className="inline-flex items-center gap-1 px-2.5 py-1 rounded text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: theme.colors.accent,
											color: theme.colors.accentForeground,
										}}
										data-testid="crew-diff-open-dossier-btn"
									>
										<User className="w-3 h-3" aria-hidden="true" />
										Open {author} Dossier
									</button>
								)}
								{attribution.flashmobSlug && resolvedJumpToBoardPost && (
									<button
										type="button"
										onClick={() => {
											closePopover();
											resolvedJumpToBoardPost(
												attribution.flashmobSlug!,
												attribution.boardPostNumber ?? null
											);
										}}
										className="inline-flex items-center gap-1 px-2.5 py-1 rounded border text-2xs font-medium cursor-pointer"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										data-testid="crew-diff-jump-board-btn"
									>
										<MessageSquare className="w-3 h-3" aria-hidden="true" />
										Board Post
										{attribution.boardPostNumber ? ` #${attribution.boardPostNumber}` : ''}
										<ExternalLink className="w-2.5 h-2.5" aria-hidden="true" />
									</button>
								)}
							</div>
						</div>
					</div>,
					document.body
				)}
		</div>
	);
}
