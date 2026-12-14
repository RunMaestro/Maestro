/**
 * CrewYearbookModal - Phase 8C Executive Impact Review & Crew Yearbook Modal.
 *
 * - Priority: `MODAL_PRIORITIES.CREW_YEARBOOK = 552`, `<EscCloseButton>`, `theme.colors.*`,
 *   `COLORBLIND_STATUS_COLORS`, ZERO hardcoded hexes, strictly declarative React JSX.
 * - Controls: `1W | 1M | 1Q | 1Y` horizon selector, `Executive Review | Yearbook Card` toggle,
 *   workspace scope toggle, default-ON `--sanitized` switch on Yearbook (`REDACTION VERIFIED`),
 *   and `Include Blooper (Watercooler · Non-VV)` toggle (hidden when banter is off).
 * - Strict `INV-CREW-FUN-01` separation: Blooper Award is separated by a `1px` border divider
 *   and stamped with a mandatory `Watercooler · Non-VV` badge; Executive Review omits bloopers.
 * - Export controls: Copy Markdown, Export `.md`, Export `.svg` (Yearbook), Export `.json`.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
	Award,
	Compass,
	Copy,
	Download,
	EyeOff,
	FileCode2,
	FileJson,
	FileText,
	ShieldCheck,
} from 'lucide-react';
import type { Theme } from '../../types';
import { YEARBOOK_WATERCOOLER_BADGE } from '../../../shared/crew/constants';
import type {
	CrewExecutiveReview,
	CrewWorkspaceScope,
	CrewYearbookCard,
	CrewYearbookHorizon,
} from '../../../shared/crew/types';
import { MODAL_PRIORITIES } from '../../constants/modalPriorities';
import { COLORBLIND_STATUS_COLORS } from '../../constants/colorblindPalettes';
import { AA_CONTRAST, readableTextOn, transparentize } from '../../../shared/colorContrast';
import { useSettingsStore } from '../../stores/settingsStore';
import { safeClipboardWrite } from '../../utils/clipboard';
import { notifyToast } from '../../stores/notificationStore';
import { Modal } from '../ui/Modal';
import { EscCloseButton } from '../ui/EscCloseButton';
import { SegmentedControl } from '../ui/SegmentedControl';
import { StatCardGrid, type StatCardDatum } from '../widgets';

export type CrewYearbookMode = 'review' | 'yearbook';

export interface CrewYearbookModalProps {
	theme: Theme;
	isOpen: boolean;
	onClose: () => void;
	initialMode?: CrewYearbookMode;
	initialHorizon?: CrewYearbookHorizon;
	workspaceScope?: CrewWorkspaceScope;
	workspaceHash?: string;
	banterEnabled?: boolean;
	/** Optional pre-loaded payloads for tests or offline previews. */
	initialReview?: CrewExecutiveReview | null;
	initialYearbook?: CrewYearbookCard | null;
}

const HORIZON_OPTIONS: Array<{ value: CrewYearbookHorizon; label: string }> = [
	{ value: '1w', label: '1W' },
	{ value: '1m', label: '1M' },
	{ value: '1q', label: '1Q' },
	{ value: '1y', label: '1Y' },
];

const MODE_OPTIONS: Array<{ value: CrewYearbookMode; label: string }> = [
	{ value: 'yearbook', label: 'Yearbook Card' },
	{ value: 'review', label: 'Executive Review' },
];

function downloadTextFile(filename: string, content: string, mimeType: string): void {
	if (typeof document === 'undefined' || typeof URL === 'undefined') return;
	const blob = new Blob([content], { type: mimeType });
	const url = URL.createObjectURL(blob);
	const a = document.createElement('a');
	a.href = url;
	a.download = filename;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	URL.revokeObjectURL(url);
}

export function CrewYearbookModal({
	theme,
	isOpen,
	onClose,
	initialMode = 'yearbook',
	initialHorizon = '1q',
	workspaceScope: initialScope = 'current',
	workspaceHash,
	banterEnabled = true,
	initialReview = null,
	initialYearbook = null,
}: CrewYearbookModalProps) {
	const colorBlindMode = useSettingsStore((s) => s.colorBlindMode);

	const [mode, setMode] = useState<CrewYearbookMode>(initialMode);
	const [horizon, setHorizon] = useState<CrewYearbookHorizon>(initialHorizon);
	const [scope, setScope] = useState<CrewWorkspaceScope>(initialScope);
	// Privacy default: `--sanitized` starts ON by default for Yearbook!
	const [sanitized, setSanitized] = useState<boolean>(true);
	const [includeBlooper, setIncludeBlooper] = useState<boolean>(banterEnabled);
	const [prevIsOpen, setPrevIsOpen] = useState<boolean>(isOpen);

	const waitingForCurrentWorkspace = scope === 'current' && !workspaceHash;
	const reportRequestKey = `${mode}::${horizon}::${scope}::${scope === 'all' ? 'all' : (workspaceHash ?? '')}::${sanitized ? '1' : '0'}::${mode === 'yearbook' ? (banterEnabled && includeBlooper ? '1' : '0') : '0'}`;

	const [reviewState, setReviewState] = useState<{
		key: string;
		data: CrewExecutiveReview;
	} | null>(() => (initialReview ? { key: reportRequestKey, data: initialReview } : null));
	const [yearbookState, setYearbookState] = useState<{
		key: string;
		data: CrewYearbookCard;
	} | null>(() => (initialYearbook ? { key: reportRequestKey, data: initialYearbook } : null));
	const review = initialReview
		? initialReview
		: reviewState?.key === reportRequestKey
			? reviewState.data
			: null;
	const yearbook = initialYearbook
		? initialYearbook
		: yearbookState?.key === reportRequestKey
			? yearbookState.data
			: null;
	const activeReport = mode === 'review' ? review : yearbook;
	const isRedactionVerified = Boolean(sanitized && activeReport && activeReport.sanitized === true);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const reqIdRef = useRef(0);

	// Reset Sanitized Export back to true and clear stale output/errors on every new open session
	// before render effects or export actions run (parent keeps CrewYearbookModal mounted).
	if (isOpen !== prevIsOpen) {
		setPrevIsOpen(isOpen);
		if (isOpen) {
			setSanitized(true);
			setError(null);
			setLoading(false);
			if (!initialReview) setReviewState(null);
			if (!initialYearbook) setYearbookState(null);
		}
	}

	useEffect(() => {
		if (!isOpen) {
			reqIdRef.current += 1;
			setSanitized(true);
			setError(null);
			setLoading(false);
			if (!initialReview) setReviewState(null);
			if (!initialYearbook) setYearbookState(null);
		}
	}, [isOpen, initialReview, initialYearbook]);

	const loadData = useCallback(async () => {
		const bridge = window.maestro?.crew;
		if (!bridge) return;
		if (waitingForCurrentWorkspace) {
			reqIdRef.current += 1;
			setLoading(false);
			setError(null);
			return;
		}
		const reqId = ++reqIdRef.current;
		const reqKey = reportRequestKey;
		setLoading(true);
		setError(null);
		try {
			if (mode === 'review' && bridge.exportExecutiveReview) {
				const res = await bridge.exportExecutiveReview({
					horizon,
					format: 'md',
					sanitized,
					workspaceScope: scope,
					allWorkspaces: scope === 'all',
					...(scope === 'current' && workspaceHash ? { workspaceHash } : {}),
				});
				if (reqId === reqIdRef.current) setReviewState({ key: reqKey, data: res });
			} else if (mode === 'yearbook' && bridge.exportYearbook) {
				const res = await bridge.exportYearbook({
					horizon,
					format: 'md',
					sanitized,
					includeBlooper: banterEnabled && includeBlooper,
					workspaceScope: scope,
					allWorkspaces: scope === 'all',
					...(scope === 'current' && workspaceHash ? { workspaceHash } : {}),
				});
				if (reqId === reqIdRef.current) setYearbookState({ key: reqKey, data: res });
			}
		} catch (err) {
			if (reqId === reqIdRef.current) {
				setError(err instanceof Error ? err.message : 'Failed to load Crew report');
			}
		} finally {
			if (reqId === reqIdRef.current) setLoading(false);
		}
	}, [
		banterEnabled,
		horizon,
		includeBlooper,
		mode,
		reportRequestKey,
		sanitized,
		scope,
		waitingForCurrentWorkspace,
		workspaceHash,
	]);

	useEffect(() => {
		if (!isOpen) return;
		if (mode === 'review' && initialReview) {
			setReviewState({ key: reportRequestKey, data: initialReview });
			return;
		}
		if (mode === 'yearbook' && initialYearbook) {
			setYearbookState({ key: reportRequestKey, data: initialYearbook });
			return;
		}
		void loadData();
	}, [initialReview, initialYearbook, isOpen, loadData, mode, reportRequestKey]);

	const handleExport = useCallback(
		async (format: 'md' | 'svg' | 'json') => {
			if (waitingForCurrentWorkspace && !initialReview && !initialYearbook) {
				notifyToast({
					type: 'warning',
					title: 'Workspace Resolving',
					message:
						'Waiting for Current Workspace to resolve. Switch to All Workspaces to export across projects.',
				});
				return;
			}
			const bridge = window.maestro?.crew;
			try {
				if (mode === 'review') {
					const fmt: 'md' | 'json' = format === 'json' ? 'json' : 'md';
					const data = bridge?.exportExecutiveReview
						? await bridge.exportExecutiveReview({
								horizon,
								format: fmt,
								sanitized,
								workspaceScope: scope,
								allWorkspaces: scope === 'all',
								...(scope === 'current' && workspaceHash ? { workspaceHash } : {}),
							})
						: review;
					if (!data) return;
					// Fail closed before writing any format when Sanitized Export is checked (I14).
					if (sanitized && data.sanitized !== true) {
						const msg =
							'Sanitized export is unavailable for this unsanitized preloaded/offline report. Uncheck Sanitized Export to download the unsanitized version.';
						setError(msg);
						notifyToast({
							type: 'warning',
							title: 'Sanitized Export Unavailable',
							message: msg,
						});
						return;
					}
					const content = fmt === 'json' ? JSON.stringify(data, null, 2) : data.renderedContent;
					downloadTextFile(
						`crew-executive-review-${horizon}.${fmt}`,
						content,
						fmt === 'json' ? 'application/json' : 'text/markdown'
					);
				} else {
					const data = bridge?.exportYearbook
						? await bridge.exportYearbook({
								horizon,
								format,
								sanitized,
								includeBlooper: banterEnabled && includeBlooper,
								workspaceScope: scope,
								allWorkspaces: scope === 'all',
								...(scope === 'current' && workspaceHash ? { workspaceHash } : {}),
							})
						: yearbook && (format === 'json' || yearbook.format === format)
							? yearbook
							: null;
					if (!data) return;
					// Fail closed before writing any format when Sanitized Export is checked (I14).
					if (sanitized && data.sanitized !== true) {
						const msg =
							'Sanitized export is unavailable for this unsanitized preloaded/offline yearbook. Uncheck Sanitized Export to download the unsanitized version.';
						setError(msg);
						notifyToast({
							type: 'warning',
							title: 'Sanitized Export Unavailable',
							message: msg,
						});
						return;
					}
					const content = format === 'json' ? JSON.stringify(data, null, 2) : data.renderedContent;
					const mime =
						format === 'svg'
							? 'image/svg+xml'
							: format === 'json'
								? 'application/json'
								: 'text/markdown';
					downloadTextFile(`crew-yearbook-${horizon}.${format}`, content, mime);
				}
				notifyToast({
					type: 'info',
					title: 'Export Complete',
					message: `Downloaded ${mode === 'review' ? 'Executive Review' : 'Crew Yearbook'} (.${format}).`,
				});
			} catch (err) {
				notifyToast({
					type: 'error',
					title: 'Export Failed',
					message: err instanceof Error ? err.message : 'Unable to export Crew report.',
				});
			}
		},
		[
			banterEnabled,
			horizon,
			includeBlooper,
			initialReview,
			initialYearbook,
			mode,
			review,
			sanitized,
			scope,
			waitingForCurrentWorkspace,
			workspaceHash,
			yearbook,
		]
	);

	const handleCopyMarkdown = useCallback(async () => {
		if (!activeReport?.renderedContent) return;
		if (sanitized && !activeReport.sanitized) return;
		const ok = await safeClipboardWrite(activeReport.renderedContent);
		if (ok) {
			notifyToast({
				type: 'info',
				title: 'Copied Markdown',
				message: `Copied ${mode === 'review' ? 'Executive Review' : 'Crew Yearbook'} Markdown.`,
			});
		} else {
			notifyToast({
				type: 'error',
				title: 'Clipboard Unavailable',
				message: 'Could not copy Markdown to clipboard. Try Export .md instead.',
			});
		}
	}, [activeReport, mode, sanitized]);

	const successColor = colorBlindMode ? COLORBLIND_STATUS_COLORS.success : theme.colors.success;
	const warningColor = colorBlindMode ? COLORBLIND_STATUS_COLORS.warning : theme.colors.warning;
	const baseSurfaces = [theme.colors.bgMain, theme.colors.bgSidebar, theme.colors.bgActivity];
	const accentTintSurface = transparentize(theme.colors.accent, theme.colors.bgMain, 0.18);
	const successText = readableTextOn(successColor, baseSurfaces, AA_CONTRAST);
	const warningText = readableTextOn(warningColor, baseSurfaces, AA_CONTRAST);
	const accentText = readableTextOn(
		theme.colors.accent,
		[...baseSurfaces, accentTintSurface],
		AA_CONTRAST
	);

	const reviewStatCards: StatCardDatum[] = useMemo(() => {
		if (!review) return [];
		return [
			{
				label: 'Audited VV',
				value: review.headline.totalAuditedVv,
				displayValue: String(review.headline.totalAuditedVv),
				caption: `${review.headline.verifiedEfforts} verified efforts`,
				color: accentText,
			},
			{
				label: '1st-Pass Gate Rate',
				value: review.headline.firstPassGateRatePct ?? 0,
				displayValue:
					review.headline.firstPassGateRatePct !== null
						? `${review.headline.firstPassGateRatePct}%`
						: 'N/A',
				caption: `${review.headline.scoredSlices} scored slices`,
			},
			{
				label: 'Yield (VV / 1M Tok)',
				value: review.headline.yieldVvPer1mBillableTokens ?? 0,
				displayValue:
					review.headline.yieldVvPer1mBillableTokens !== null
						? String(review.headline.yieldVvPer1mBillableTokens)
						: 'N/A',
				caption:
					review.headline.vvPerDollar !== null
						? `${review.headline.vvPerDollar} VV/$`
						: 'Unpriced period',
			},
			{
				label: 'Total Cost',
				value: review.headline.totalCostUsd ?? 0,
				displayValue:
					review.headline.totalCostUsd !== null
						? `$${review.headline.totalCostUsd.toFixed(2)}`
						: 'Unpriced',
				caption: `${Math.round(review.headline.totalBillableTokens / 1000)}k billable tok`,
			},
		];
	}, [review, accentText]);

	if (!isOpen) return null;

	return (
		<Modal
			theme={theme}
			title="Crew Impact Review & Yearbook"
			priority={MODAL_PRIORITIES.CREW_YEARBOOK}
			onClose={onClose}
			headerIcon={<Award className="w-4 h-4" style={{ color: theme.colors.accent }} />}
			headerActions={
				<div className="flex items-center gap-2">
					<SegmentedControl
						theme={theme}
						options={HORIZON_OPTIONS}
						value={horizon}
						onChange={setHorizon}
						ariaLabel="Reporting horizon"
					/>
					<button
						type="button"
						onClick={() => setScope((s) => (s === 'current' ? 'all' : 'current'))}
						className="px-2 py-1 rounded border text-2xs font-medium"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid="crew-yearbook-scope-toggle"
					>
						{scope === 'all' ? 'All Workspaces' : 'Current Workspace'}
					</button>
					<EscCloseButton theme={theme} onClose={onClose} testId="crew-yearbook-esc" />
				</div>
			}
			resizeKey="crew-yearbook"
			defaultSize={{ width: 920, height: 720 }}
			minSize={{ width: 620, height: 480 }}
			testId="crew-yearbook-modal"
			portal
		>
			<div className="flex flex-col h-full min-h-0">
				{/* Mode switcher */}
				<div
					className="flex items-center justify-between gap-2 px-4 py-2.5 border-b"
					style={{ borderColor: theme.colors.border }}
				>
					<SegmentedControl
						theme={theme}
						options={MODE_OPTIONS}
						value={mode}
						onChange={setMode}
						ariaLabel="Report mode"
					/>
					{isRedactionVerified && (
						<span
							className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-2xs font-semibold border"
							style={{
								backgroundColor: theme.colors.accentDim,
								borderColor: theme.colors.accent,
								color: accentText,
							}}
							data-testid="crew-yearbook-redaction-badge"
						>
							<ShieldCheck className="w-3 h-3" aria-hidden="true" />
							REDACTION VERIFIED
						</span>
					)}
				</div>

				{/* Scrollable Body */}
				<div className="flex-1 min-h-0 overflow-y-auto p-4 space-y-4">
					{waitingForCurrentWorkspace && !activeReport && (
						<div
							className="text-xs py-6 text-center"
							style={{ color: theme.colors.textDim }}
							data-testid="crew-yearbook-waiting-workspace"
						>
							Resolving current workspace... Switch to All Workspaces to view cross-project impact.
						</div>
					)}

					{loading && (
						<div className="text-xs py-6 text-center" style={{ color: theme.colors.textDim }}>
							Computing audited Crew {mode === 'review' ? 'Executive Review' : 'Yearbook'}...
						</div>
					)}

					{error && (
						<div
							className="text-xs px-3 py-2 rounded border"
							style={{
								borderColor: warningColor,
								color: warningText,
								backgroundColor: theme.colors.bgActivity,
							}}
							role="alert"
						>
							{error}
						</div>
					)}

					{/* Executive Impact Review Mode (Strictly Audited - Zero Bloopers) */}
					{!loading && mode === 'review' && review && (
						<div className="space-y-4" data-testid="crew-executive-review-panel">
							<div className="flex items-center justify-between text-xs">
								<span className="font-semibold" style={{ color: theme.colors.textMain }}>
									Executive Impact Review ({review.windowLabel})
								</span>
								{review.scope.enclaveIsolationNotice && (
									<span style={{ color: theme.colors.textDim }}>
										{review.scope.enclaveIsolationNotice}
									</span>
								)}
							</div>

							<StatCardGrid theme={theme} cards={reviewStatCards} />

							{/* Period-over-Period / QoQ Deltas */}
							<div
								className="p-3 rounded border space-y-2"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
								}}
							>
								<div className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
									Period-over-Period Deltas (Requires n &gt;= 5 in both periods)
								</div>
								<div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
									{review.periodDeltas.map((delta) => (
										<div
											key={delta.metricKey}
											className="px-2.5 py-1.5 rounded border text-xs flex items-center justify-between gap-2"
											style={{
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
											}}
										>
											<span style={{ color: theme.colors.textDim }}>{delta.label}</span>
											<span
												className="font-medium tabular-nums text-right"
												style={{
													color:
														delta.deltaStatus === 'available' ? successColor : theme.colors.textDim,
												}}
											>
												{delta.displayText}
											</span>
										</div>
									))}
								</div>
							</div>

							{/* Top Verified Contributions */}
							<div
								className="p-3 rounded border space-y-2"
								style={{
									backgroundColor: theme.colors.bgSidebar,
									borderColor: theme.colors.border,
								}}
							>
								<div className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
									Top Verified Contributions (Evidence-Grounded)
								</div>
								{review.topContributions.length === 0 ? (
									<div className="text-xs" style={{ color: theme.colors.textDim }}>
										No verified contribution receipts recorded in this window.
									</div>
								) : (
									<ul className="space-y-1.5 text-xs">
										{review.topContributions.map((c, idx) => (
											<li
												key={`${c.personaId}-${idx}`}
												className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border"
												style={{
													backgroundColor: theme.colors.bgMain,
													borderColor: theme.colors.border,
												}}
											>
												<span className="truncate" style={{ color: theme.colors.textMain }}>
													<strong>
														{idx + 1}. {c.displayName}
													</strong>{' '}
													- {c.title} ({c.projectName})
												</span>
												<span
													className="shrink-0 font-semibold tabular-nums"
													style={{ color: successText }}
												>
													+{c.vvDelivered} VV
												</span>
											</li>
										))}
									</ul>
								)}
							</div>
						</div>
					)}

					{/* Yearbook & Hall of Fame Card Mode (Declarative React JSX <svg>, Zero Hardcoded Hexes) */}
					{!loading && mode === 'yearbook' && yearbook && (
						<div className="space-y-4" data-testid="crew-yearbook-card-panel">
							<div
								className="rounded-lg border overflow-hidden"
								style={{
									borderColor: theme.colors.border,
									backgroundColor: theme.colors.bgSidebar,
								}}
							>
								<svg
									viewBox="0 0 1200 675"
									className="w-full h-auto block"
									role="img"
									aria-label={`Maestro Crew Yearbook ${yearbook.windowLabel}`}
									data-testid="crew-yearbook-svg"
								>
									<rect x="0" y="0" width="1200" height="675" fill={theme.colors.bgMain} />
									<text x="48" y="62" fontSize="26" fontWeight="800" fill={theme.colors.textMain}>
										{`MAESTRO CREW YEARBOOK - ${yearbook.windowLabel}`}
									</text>
									{yearbook.sanitized && (
										<g transform="translate(932, 34)">
											<rect
												x="0"
												y="0"
												width="220"
												height="30"
												rx="15"
												fill={theme.colors.accentDim}
												stroke={theme.colors.accent}
												strokeWidth="1"
											/>
											<text
												x="110"
												y="20"
												textAnchor="middle"
												fontSize="12"
												fontWeight="700"
												fill={theme.colors.accent}
											>
												REDACTION VERIFIED
											</text>
										</g>
									)}
									<text x="48" y="102" fontSize="15" fill={theme.colors.textDim}>
										{`${yearbook.headline.verifiedEfforts} Verified Efforts | ${yearbook.headline.auditedVv} Audited VV | First-Pass ${yearbook.headline.firstPassGateRatePct !== null ? `${yearbook.headline.firstPassGateRatePct}%` : 'N/A'}`}
									</text>
									<line
										x1="48"
										y1="128"
										x2="1152"
										y2="128"
										stroke={theme.colors.border}
										strokeWidth="1"
									/>

									{/* 4 Audited Hall of Fame Cards */}
									{yearbook.hallOfFame.slice(0, 4).map((award, idx) => {
										const col = idx % 2;
										const row = Math.floor(idx / 2);
										const x = 48 + col * 560;
										const y = 156 + row * 142;
										return (
											<g key={award.awardId} transform={`translate(${x}, ${y})`}>
												<rect
													x="0"
													y="0"
													width="544"
													height="124"
													rx="12"
													fill={theme.colors.bgSidebar}
													stroke={theme.colors.border}
													strokeWidth="1.5"
												/>
												<text
													x="20"
													y="30"
													fontSize="13"
													fontWeight="700"
													fill={theme.colors.accent}
												>
													{award.awardTitle.toUpperCase()}
												</text>
												<text
													x="20"
													y="66"
													fontSize="22"
													fontWeight="700"
													fill={theme.colors.textMain}
												>
													{award.status === 'awarded' && award.displayName
														? award.displayName
														: 'No Qualifying Candidate'}
												</text>
												<text x="20" y="98" fontSize="13" fill={theme.colors.textDim}>
													{award.metricSummary.slice(0, 74)}
												</text>
											</g>
										);
									})}

									{/* Strictly Separated Watercooler Non-VV Blooper Row (INV-CREW-FUN-01) */}
									{yearbook.watercoolerAwards.included &&
										yearbook.watercoolerAwards.blooperAward && (
											<g>
												<line
													x1="48"
													y1="464"
													x2="1152"
													y2="464"
													stroke={theme.colors.border}
													strokeWidth="1"
												/>
												<g transform="translate(48, 482)">
													<rect
														x="0"
														y="0"
														width="1104"
														height="98"
														rx="12"
														fill={theme.colors.bgActivity}
														stroke={theme.colors.border}
														strokeWidth="1.5"
													/>
													<rect
														x="20"
														y="16"
														width="180"
														height="24"
														rx="12"
														fill={theme.colors.bgSidebar}
														stroke={warningColor}
														strokeWidth="1"
													/>
													<text
														x="110"
														y="32"
														textAnchor="middle"
														fontSize="11"
														fontWeight="700"
														fill={warningColor}
													>
														{YEARBOOK_WATERCOOLER_BADGE}
													</text>
													<text
														x="214"
														y="33"
														fontSize="14"
														fontWeight="700"
														fill={theme.colors.textMain}
													>
														Blooper Award
													</text>
													<text x="20" y="70" fontSize="14" fill={theme.colors.textDim}>
														{yearbook.watercoolerAwards.blooperAward.status === 'awarded' &&
														yearbook.watercoolerAwards.blooperAward.roastLine
															? yearbook.watercoolerAwards.blooperAward.roastLine.slice(0, 118)
															: 'Clean period - zero factual retry or token-outlier bloopers recorded.'}
													</text>
												</g>
											</g>
										)}

									<text x="48" y="640" fontSize="12" fill={theme.colors.textDim}>
										{yearbook.watermark ??
											'Maestro Crew Yearbook - Audited Hall of Fame strictly isolated from Watercooler Non-VV awards.'}
									</text>
								</svg>
							</div>

							{/* Accessible Blooper Callout outside SVG so screen readers and DOM checks see explicit badge */}
							{yearbook.watercoolerAwards.included && yearbook.watercoolerAwards.blooperAward && (
								<div
									className="p-3 rounded border space-y-1"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
									}}
									data-testid="crew-yearbook-blooper-section"
								>
									<div className="flex items-center gap-2">
										<span
											className="px-2 py-0.5 rounded text-2xs font-bold border"
											style={{
												backgroundColor: theme.colors.bgSidebar,
												borderColor: warningColor,
												color: warningText,
											}}
											data-testid="crew-blooper-non-vv-badge"
										>
											{YEARBOOK_WATERCOOLER_BADGE}
										</span>
										<span
											className="text-xs font-semibold"
											style={{ color: theme.colors.textMain }}
										>
											Blooper Award
										</span>
									</div>
									<div className="text-xs" style={{ color: theme.colors.textDim }}>
										{yearbook.watercoolerAwards.blooperAward.status === 'awarded' &&
										yearbook.watercoolerAwards.blooperAward.roastLine
											? yearbook.watercoolerAwards.blooperAward.roastLine
											: 'Clean period - zero factual retry or token-outlier bloopers recorded.'}
									</div>
								</div>
							)}
						</div>
					)}
				</div>

				{/* Footer: Privacy toggles & Export Actions */}
				{sanitized && activeReport && activeReport.sanitized !== true && (
					<div
						className="px-4 py-1.5 border-t text-2xs"
						style={{
							borderColor: theme.colors.border,
							backgroundColor: theme.colors.bgActivity,
							color: warningText,
						}}
						role="status"
						data-testid="crew-yearbook-sanitized-unavailable"
					>
						Sanitized export is unavailable for this unsanitized preloaded/offline payload. Uncheck
						Sanitized Export to download or copy the unsanitized version.
					</div>
				)}
				<div
					className="px-4 py-3 border-t flex flex-wrap items-center justify-between gap-3"
					style={{
						borderColor: theme.colors.border,
						backgroundColor: theme.colors.bgSidebar,
					}}
				>
					<div className="flex flex-wrap items-center gap-4 text-xs">
						<label className="inline-flex items-center gap-2 cursor-pointer">
							<input
								type="checkbox"
								checked={sanitized}
								onChange={(e) => setSanitized(e.target.checked)}
								data-testid="crew-yearbook-sanitized-checkbox"
							/>
							<EyeOff className="w-3.5 h-3.5" style={{ color: theme.colors.accent }} />
							<span style={{ color: theme.colors.textMain }}>Sanitized Export (--sanitized)</span>
						</label>

						{banterEnabled && mode === 'yearbook' && (
							<label className="inline-flex items-center gap-2 cursor-pointer">
								<input
									type="checkbox"
									checked={includeBlooper}
									onChange={(e) => setIncludeBlooper(e.target.checked)}
									data-testid="crew-yearbook-blooper-checkbox"
								/>
								<Compass className="w-3.5 h-3.5" style={{ color: warningColor }} />
								<span style={{ color: theme.colors.textMain }}>
									Include Blooper ({YEARBOOK_WATERCOOLER_BADGE})
								</span>
							</label>
						)}
					</div>

					<div className="flex items-center gap-2 flex-wrap">
						<button
							type="button"
							disabled={
								loading ||
								!activeReport?.renderedContent ||
								(sanitized && !activeReport.sanitized) ||
								(waitingForCurrentWorkspace && !initialReview && !initialYearbook)
							}
							onClick={() => void handleCopyMarkdown()}
							className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-medium disabled:opacity-45 disabled:cursor-not-allowed"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-yearbook-copy-md"
						>
							<Copy className="w-3.5 h-3.5" aria-hidden="true" />
							Copy Markdown
						</button>
						<button
							type="button"
							disabled={waitingForCurrentWorkspace && !initialReview && !initialYearbook}
							onClick={() => void handleExport('md')}
							className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-medium disabled:opacity-45 disabled:cursor-not-allowed"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-yearbook-export-md"
						>
							<FileText className="w-3.5 h-3.5" aria-hidden="true" />
							Export .md
						</button>
						{mode === 'yearbook' && (
							<button
								type="button"
								disabled={waitingForCurrentWorkspace && !initialReview && !initialYearbook}
								onClick={() => void handleExport('svg')}
								className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-medium disabled:opacity-45 disabled:cursor-not-allowed"
								style={{
									backgroundColor: theme.colors.accentDim,
									borderColor: theme.colors.accent,
									color: accentText,
								}}
								data-testid="crew-yearbook-export-svg"
							>
								<FileCode2 className="w-3.5 h-3.5" aria-hidden="true" />
								Export .svg
							</button>
						)}
						<button
							type="button"
							disabled={waitingForCurrentWorkspace && !initialReview && !initialYearbook}
							onClick={() => void handleExport('json')}
							className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border text-xs font-medium disabled:opacity-45 disabled:cursor-not-allowed"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
							}}
							data-testid="crew-yearbook-export-json"
						>
							<FileJson className="w-3.5 h-3.5" aria-hidden="true" />
							<Download className="w-3 h-3" aria-hidden="true" />
							Export .json
						</button>
					</div>
				</div>
			</div>
		</Modal>
	);
}
