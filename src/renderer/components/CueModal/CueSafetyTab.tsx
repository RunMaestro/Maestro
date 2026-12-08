/**
 * CueSafetyTab - Maestro Cue Safety Posture, Active Overrides, SusFactor
 * Quarantine, and Paginated Policy Audit Trail.
 *
 * Implements all five states (empty, loading, partial, populated, error):
 * - Loading: fixed-height skeleton cards (zero layout shift)
 * - Error: inline error banner + Retry (never fakes "0 overrides" on read failure)
 * - Partial: enterprise managed ceiling locks, SusFactor fail-open banner, or
 *   `isWebDesktop()` read-only notices promoting `[Copy CLI]`
 * - Populated: `<SegmentedControl>` preset picker, 4-card limit summary, active
 *   waivers with live `tabular-nums` TTLs + SHA-256 hash-pin badges + 1-click
 *   `[Revoke]` / `[Revert All to Safe Defaults]`, SusFactor quarantine queue
 *   (`[Inspect & Allow Once...]` -> `CuePolicyRiskModal` / `[Dismiss]`), and
 *   paginated Audit Trail (`<FilterInput>`, `<Pager>`, `usePagination`, `<SortableTh>`).
 */

import { Fragment, memo, useCallback, useMemo, useState } from 'react';
import {
	AlertOctagon,
	AlertTriangle,
	ChevronDown,
	ChevronRight,
	Copy,
	Hash,
	Loader2,
	Lock,
	RefreshCw,
	RotateCcw,
	Settings,
	Shield,
	ShieldAlert,
	ShieldCheck,
	SlidersHorizontal,
	Trash2,
} from 'lucide-react';
import type {
	CueBoundaryPreset,
	CueConcreteBoundaryPreset,
	CuePolicyAuditEvent,
	CuePolicyAuditEventKind,
	CuePolicyViolation,
	CueWaiverRecord,
} from '../../../shared/cue/policy-contracts';
import { getCueBoundaryPresetConfig } from '../../../shared/cue/policy-registry';
import type { CueSusFactorBlock } from '../../../main/cue/cue-db';
import type { CuePresetState } from '../../../main/cue/policy/cue-policy-service';
import type { CueSusFactorActionResult } from '../../../main/cue/policy/cue-policy-runtime';
import type {
	CueSusFactorAllowRequest,
	CueSusFactorDismissRequest,
} from '../../../main/preload/cuePolicy';
import { formatRelativeTime } from '../../../shared/formatters';
import type { Theme } from '../../types';
import { isWebDesktop } from '../../utils/runtimeContext';
import { isCoarsePointer } from '../../utils/touch';
import { SegmentedControl, type SegmentedOption } from '../ui/SegmentedControl';
import { FilterInput } from '../ui/FilterInput';
import { Pager } from '../ui/Pager';
import { SortableTh } from '../ui/SortableTh';
import { SkeletonBox } from '../ui/SkeletonBox';
import { ConfirmModal } from '../ConfirmModal';
import { usePagination } from '../../hooks/ui/usePagination';
import { useTableSort } from '../../hooks/ui/useTableSort';
import { CuePolicyRiskModal } from './policy/CuePolicyRiskModal';
import {
	copyCliRemediation,
	formatRemainingTtl,
	formatSusFactorScore,
	shortHash,
} from './policy/policyUiHelpers';

const AUDIT_PAGE_SIZE = 15;

type AuditFilterCategory = 'all' | 'waived' | 'blocked' | 'revoked' | 'expired';
type AuditSortColumn = 'timestamp' | 'kind' | 'policyId' | 'actorSurface';

const PRESET_ORDER: Record<CueConcreteBoundaryPreset, number> = {
	strict: 0,
	balanced: 1,
	'power-user': 2,
};

const AUDIT_KIND_FILTER_OPTIONS: ReadonlyArray<SegmentedOption<AuditFilterCategory>> = [
	{ value: 'all', label: 'All' },
	{ value: 'waived', label: 'Waived' },
	{ value: 'blocked', label: 'Blocked' },
	{ value: 'revoked', label: 'Revoked' },
	{ value: 'expired', label: 'Expired' },
];

function auditKindCategory(kind: CuePolicyAuditEventKind): AuditFilterCategory {
	switch (kind) {
		case 'waiver_granted':
		case 'waiver_consumed':
		case 'escalation_approved':
		case 'susfactor_allowed':
			return 'waived';
		case 'policy_blocked':
		case 'floor_violation':
		case 'escalation_opened':
		case 'escalation_aborted':
		case 'susfactor_dismissed':
			return 'blocked';
		case 'waiver_revoked':
		case 'waiver_invalidated_drift':
			return 'revoked';
		case 'escalation_expired':
			return 'expired';
		default:
			return 'all';
	}
}

function auditKindBadge(
	kind: CuePolicyAuditEventKind,
	theme: Theme
): { label: string; color: string } {
	switch (kind) {
		case 'waiver_granted':
			return { label: 'WAIVED', color: theme.colors.warning };
		case 'waiver_consumed':
			return { label: 'CONSUMED', color: theme.colors.accent };
		case 'waiver_revoked':
			return { label: 'REVOKED', color: theme.colors.textDim };
		case 'waiver_invalidated_drift':
			return { label: 'DRIFT REVOKED', color: theme.colors.warning };
		case 'policy_blocked':
			return { label: 'BLOCKED', color: theme.colors.error };
		case 'floor_violation':
			return { label: 'HARD FLOOR', color: theme.colors.error };
		case 'escalation_opened':
			return { label: 'ESCALATED', color: theme.colors.warning };
		case 'escalation_approved':
			return { label: 'APPROVED', color: theme.colors.success };
		case 'escalation_aborted':
			return { label: 'ABORTED', color: theme.colors.textDim };
		case 'escalation_expired':
			return { label: 'EXPIRED', color: theme.colors.textDim };
		case 'preset_changed':
			return { label: 'PRESET', color: theme.colors.accent };
		case 'susfactor_allowed':
			return { label: 'SF ALLOWED', color: theme.colors.warning };
		case 'susfactor_dismissed':
			return { label: 'SF DISMISSED', color: theme.colors.textDim };
	}
}

function tierBadgeStyle(tier: 1 | 2 | 3, theme: Theme) {
	if (tier === 3) {
		return {
			label: 'CRITICAL',
			color: theme.colors.error,
			Icon: AlertOctagon,
		};
	}
	if (tier === 2) {
		return {
			label: 'HIGH RISK',
			color: theme.colors.warning,
			Icon: ShieldAlert,
		};
	}
	return {
		label: 'GUARDRAIL',
		color: theme.colors.accent,
		Icon: SlidersHorizontal,
	};
}

function extractSusFactorSnippet(block: CueSusFactorBlock): string {
	try {
		const parsed = JSON.parse(block.eventJson) as Record<string, unknown>;
		const payload = (parsed?.payload as Record<string, unknown> | undefined) ?? parsed;
		const candidates = [
			payload?.body,
			payload?.comment,
			payload?.title,
			payload?.text,
			payload?.message,
		];
		for (const c of candidates) {
			if (typeof c === 'string' && c.trim().length > 0) {
				return c.trim();
			}
		}
		return JSON.stringify(payload, null, 2);
	} catch {
		return block.eventJson || block.itemRef;
	}
}

function buildSusFactorViolation(block: CueSusFactorBlock): CuePolicyViolation {
	const scorePct = formatSusFactorScore(block.score);
	return {
		policyId: 'cue.risk.susfactor-bypass',
		tier: 2,
		outcome: 'escalate',
		code: 'CUE_POLICY_BLOCKED',
		message: `SusFactor quarantined "${block.subscriptionName}" (${block.itemRef}) with prompt-injection score ${scorePct}.`,
		overridable: true,
		allowedScopes: ['once'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		currentValue: block.score,
		limitValue: block.threshold,
		enterpriseLocked: false,
		contentHash: block.contentHash,
		blastRadius: {
			summary: `Allowing this quarantined ${block.eventType} event will dispatch it once to "${block.subscriptionName}" (scoped strictly to subscription + content hash).`,
			affectedAgents: [block.sessionId],
			affectedSubscriptions: [block.subscriptionName],
			triggerSource: `${block.eventType} (${block.itemRef})`,
		},
		remediation: {
			summary:
				'Inspect the flagged excerpt before allowing once, or dismiss to keep this delivery quarantined.',
			cliCommand: `maestro-cli cue susfactor allow ${block.subscriptionId} ${block.contentHash} --dispatch`,
		},
	};
}

function formatAuditTime(ts: number): string {
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return '-';
	return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export interface CueSafetyTabProps {
	theme: Theme;
	presetState: CuePresetState | null;
	waivers: CueWaiverRecord[];
	susFactorBlocks: CueSusFactorBlock[];
	auditEvents: CuePolicyAuditEvent[];
	auditNextCursor: string | null;
	pendingEscalationCount: number;
	loading: boolean;
	error: string | null;
	nowMs: number;
	onRefresh: () => Promise<void>;
	onSetPreset: (preset: CueBoundaryPreset) => Promise<CuePresetState>;
	onRevokeWaiver: (waiverId: string, reason?: string) => Promise<CueWaiverRecord | null>;
	onRevokeAllWaivers: (options?: {
		projectRoot?: string;
		tier?: 1 | 2 | 3;
		reason?: string;
	}) => Promise<CueWaiverRecord[]>;
	onAllowSusFactorBlock: (input: CueSusFactorAllowRequest) => Promise<CueSusFactorActionResult>;
	onDismissSusFactorBlock: (input: CueSusFactorDismissRequest) => Promise<CueSusFactorActionResult>;
	onLoadMoreAudit: () => Promise<void>;
	onOpenEscalations?: () => void;
	/** Optional deep-link into Settings -> Plugins -> Maestro Cue -> Safety & Boundaries. */
	onOpenSafetySettings?: () => void;
	/** Lifted audit filter state + ref so CueModal's Escape ladder clears the search first. */
	auditSearchQuery?: string;
	setAuditSearchQuery?: (query: string) => void;
	auditSearchInputRef?: React.RefObject<HTMLInputElement>;
	/** Test/caller override for `isWebDesktop()`. */
	webDesktopOverride?: boolean;
}

function CueSafetyTabInner({
	theme,
	presetState,
	waivers,
	susFactorBlocks,
	auditEvents,
	auditNextCursor,
	pendingEscalationCount,
	loading,
	error,
	nowMs,
	onRefresh,
	onSetPreset,
	onRevokeWaiver,
	onRevokeAllWaivers,
	onAllowSusFactorBlock,
	onDismissSusFactorBlock,
	onLoadMoreAudit,
	onOpenEscalations,
	onOpenSafetySettings,
	auditSearchQuery: controlledAuditSearch,
	setAuditSearchQuery: setControlledAuditSearch,
	auditSearchInputRef,
	webDesktopOverride,
}: CueSafetyTabProps) {
	const [localAuditSearch, setLocalAuditSearch] = useState('');
	const auditSearch = controlledAuditSearch ?? localAuditSearch;
	const setAuditSearch = setControlledAuditSearch ?? setLocalAuditSearch;

	const [auditKindFilter, setAuditKindFilter] = useState<AuditFilterCategory>('all');
	const [expandedAuditIds, setExpandedAuditIds] = useState<Set<string>>(new Set());
	const [expandedBlockKeys, setExpandedBlockKeys] = useState<Set<string>>(new Set());
	const [reviewingBlock, setReviewingBlock] = useState<CueSusFactorBlock | null>(null);
	const [confirmRevertAll, setConfirmRevertAll] = useState(false);
	const [strictRevokePrompt, setStrictRevokePrompt] = useState(false);
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [mutationError, setMutationError] = useState<string | null>(null);

	const webDesktop = webDesktopOverride ?? isWebDesktop();
	const coarse = isCoarsePointer();

	const effectivePreset: CueBoundaryPreset = presetState?.preset ?? 'balanced';
	const presetConfig = presetState?.config ?? getCueBoundaryPresetConfig('balanced');
	const enterpriseMaxPreset = presetState?.enterpriseMaxPreset ?? 'power-user';
	const hasEnterpriseCeiling = presetState?.managedPolicyRevision != null;
	const susFactorFailOpen = presetConfig.susfactor_fail_mode_desktop === 'open';

	const activeWaivers = useMemo(
		() =>
			waivers.filter((w) => w.revokedAt === null && (w.expiresAt === null || w.expiresAt > nowMs)),
		[waivers, nowMs]
	);

	const activeSusFactorBlocks = useMemo(
		() => susFactorBlocks.filter((b) => !b.allowed && !b.dismissed),
		[susFactorBlocks]
	);

	const presetOptions = useMemo<ReadonlyArray<SegmentedOption<CueBoundaryPreset>>>(() => {
		const maxRank = PRESET_ORDER[enterpriseMaxPreset];
		const base: Array<{ value: CueBoundaryPreset; label: string }> = [
			{ value: 'strict', label: 'Strict' },
			{ value: 'balanced', label: 'Balanced' },
			{ value: 'power-user', label: 'Power User' },
			{ value: 'custom', label: 'Custom' },
		];
		return base.map((item) => {
			const isLocked =
				hasEnterpriseCeiling && item.value !== 'custom' && PRESET_ORDER[item.value] > maxRank;
			return {
				value: item.value,
				label: item.label,
				icon: isLocked ? <Lock className="w-3 h-3" /> : undefined,
				title: isLocked
					? `Capped by organization policy (max preset: ${enterpriseMaxPreset})`
					: undefined,
			};
		});
	}, [enterpriseMaxPreset, hasEnterpriseCeiling]);

	const handleSelectPreset = useCallback(
		async (nextPreset: CueBoundaryPreset) => {
			if (webDesktop) return;
			if (
				hasEnterpriseCeiling &&
				nextPreset !== 'custom' &&
				PRESET_ORDER[nextPreset] > PRESET_ORDER[enterpriseMaxPreset]
			) {
				setMutationError(
					`Organization policy caps Cue boundary presets at "${enterpriseMaxPreset}".`
				);
				return;
			}
			setBusyKey(`preset:${nextPreset}`);
			setMutationError(null);
			try {
				await onSetPreset(nextPreset);
				if (nextPreset === 'strict' && activeWaivers.length > 0) {
					setStrictRevokePrompt(true);
				} else {
					setStrictRevokePrompt(false);
				}
			} catch (err) {
				setMutationError(err instanceof Error ? err.message : 'Failed to change safety preset');
			} finally {
				setBusyKey(null);
			}
		},
		[webDesktop, hasEnterpriseCeiling, enterpriseMaxPreset, onSetPreset, activeWaivers.length]
	);

	const handleRevokeOne = useCallback(
		async (waiverId: string) => {
			setBusyKey(`revoke:${waiverId}`);
			setMutationError(null);
			try {
				await onRevokeWaiver(waiverId, 'Revoked from Cue Safety tab');
			} catch (err) {
				setMutationError(err instanceof Error ? err.message : 'Failed to revoke waiver');
			} finally {
				setBusyKey(null);
			}
		},
		[onRevokeWaiver]
	);

	const handleRevokeAll = useCallback(async () => {
		if (webDesktop) return;
		setBusyKey('revoke-all');
		setMutationError(null);
		try {
			await onRevokeAllWaivers({ reason: 'Reverted all overrides from Cue Safety tab' });
			setStrictRevokePrompt(false);
		} catch (err) {
			setMutationError(err instanceof Error ? err.message : 'Failed to revoke overrides');
		} finally {
			setBusyKey(null);
		}
	}, [webDesktop, onRevokeAllWaivers]);

	const handleDismissSusFactor = useCallback(
		async (block: CueSusFactorBlock) => {
			if (webDesktop) return;
			setBusyKey(`sf-dismiss:${block.subscriptionId}:${block.contentHash}`);
			setMutationError(null);
			try {
				await onDismissSusFactorBlock({
					subscriptionId: block.subscriptionId,
					contentHash: block.contentHash,
					reason: 'Dismissed from Cue Safety Quarantine',
				});
			} catch (err) {
				setMutationError(err instanceof Error ? err.message : 'Failed to dismiss SusFactor block');
			} finally {
				setBusyKey(null);
			}
		},
		[webDesktop, onDismissSusFactorBlock]
	);

	// Audit trail filtering, sorting, and pagination
	const auditSort = useTableSort<AuditSortColumn>('timestamp', {
		initialDirection: 'desc',
		defaultDirectionFor: (key) => (key === 'timestamp' ? 'desc' : 'asc'),
	});

	const filteredAuditEvents = useMemo(() => {
		const q = auditSearch.trim().toLowerCase();
		return auditEvents.filter((evt) => {
			if (auditKindFilter !== 'all' && auditKindCategory(evt.kind) !== auditKindFilter) {
				return false;
			}
			if (!q) return true;
			const haystack = [
				evt.receiptId,
				evt.policyId,
				evt.kind,
				evt.actorSurface,
				evt.subscriptionName ?? '',
				evt.waiverId ?? '',
				evt.chokePoint,
			]
				.join(' ')
				.toLowerCase();
			return haystack.includes(q);
		});
	}, [auditEvents, auditKindFilter, auditSearch]);

	const sortedAuditEvents = useMemo(() => {
		const copy = [...filteredAuditEvents];
		const mult = auditSort.isDescending ? -1 : 1;
		copy.sort((a, b) => {
			if (auditSort.sortKey === 'timestamp') {
				return (a.timestamp - b.timestamp) * mult;
			}
			const av = String(a[auditSort.sortKey] ?? '');
			const bv = String(b[auditSort.sortKey] ?? '');
			return av.localeCompare(bv) * mult;
		});
		return copy;
	}, [filteredAuditEvents, auditSort.sortKey, auditSort.isDescending]);

	const auditPager = usePagination(
		sortedAuditEvents,
		AUDIT_PAGE_SIZE,
		`${auditSearch}:${auditKindFilter}:${auditSort.sortKey}:${auditSort.direction}`
	);

	const toggleAuditRow = (eventId: string) => {
		setExpandedAuditIds((prev) => {
			const next = new Set(prev);
			if (next.has(eventId)) next.delete(eventId);
			else next.add(eventId);
			return next;
		});
	};

	const toggleBlockRow = (key: string) => {
		setExpandedBlockKeys((prev) => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	};

	const btnClass = coarse ? 'min-h-[44px] px-3 py-2 text-xs' : 'px-2.5 py-1 text-xs';

	// Loading state (fixed-height skeletons -> zero CLS)
	if (loading && !presetState && !error) {
		return (
			<div
				className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-5"
				data-testid="cue-safety-loading"
			>
				<div className="space-y-3">
					<SkeletonBox theme={theme} className="h-6 w-52" />
					<div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
						{Array.from({ length: 4 }).map((_, i) => (
							<SkeletonBox key={i} theme={theme} className="h-20 w-full rounded-lg" />
						))}
					</div>
				</div>
				<div className="space-y-2">
					<SkeletonBox theme={theme} className="h-5 w-44" />
					<SkeletonBox theme={theme} className="h-24 w-full rounded-lg" />
				</div>
			</div>
		);
	}

	// Error state (never silently shows "0 overrides" when ledger read fails!)
	if (error) {
		return (
			<div className="flex-1 min-h-0 overflow-y-auto px-5 py-4" data-testid="cue-safety-error">
				<div
					role="alert"
					className="rounded-lg border p-4 flex flex-wrap items-center justify-between gap-3"
					style={{
						backgroundColor: `${theme.colors.error}15`,
						borderColor: `${theme.colors.error}60`,
					}}
				>
					<div className="flex items-start gap-2.5 min-w-0">
						<AlertOctagon
							className="w-4 h-4 shrink-0 mt-0.5"
							style={{ color: theme.colors.error }}
						/>
						<div className="text-xs space-y-1">
							<div className="font-semibold" style={{ color: theme.colors.error }}>
								Could not read Cue safety policy ledger
							</div>
							<div style={{ color: theme.colors.textMain }}>{error}</div>
						</div>
					</div>
					<button
						type="button"
						onClick={() => void onRefresh()}
						className={`${btnClass} inline-flex items-center gap-1.5 rounded border font-medium cursor-pointer`}
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						data-testid="cue-safety-retry-btn"
					>
						<RefreshCw className="w-3.5 h-3.5" />
						Retry
					</button>
				</div>
			</div>
		);
	}

	return (
		<div
			className="flex-1 min-h-0 overflow-y-auto px-5 py-4 space-y-6 select-text"
			data-testid="cue-safety-tab"
		>
			{mutationError && (
				<div
					role="alert"
					className="rounded-md border px-3 py-2 text-xs flex items-center justify-between gap-2"
					style={{
						backgroundColor: `${theme.colors.error}15`,
						borderColor: `${theme.colors.error}60`,
						color: theme.colors.error,
					}}
				>
					<span>{mutationError}</span>
					<button
						type="button"
						onClick={() => setMutationError(null)}
						className="underline cursor-pointer"
					>
						Dismiss
					</button>
				</div>
			)}

			{webDesktop && (
				<div
					className="rounded-md border px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
					style={{
						backgroundColor: `${theme.colors.warning}15`,
						borderColor: `${theme.colors.warning}60`,
						color: theme.colors.warning,
					}}
					data-testid="cue-safety-web-desktop-banner"
				>
					<div className="flex items-center gap-2">
						<Lock className="w-3.5 h-3.5 shrink-0" />
						<span>
							Remote browser session: Grant on Desktop or via local maestro-cli for preset changes,
							SusFactor approvals, and bulk revocations.
						</span>
					</div>
					<button
						type="button"
						onClick={() => void copyCliRemediation('maestro-cli cue policy list --json')}
						className="inline-flex items-center gap-1 px-2 py-1 rounded border font-medium cursor-pointer"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
					>
						<Copy className="w-3 h-3" />
						Copy CLI
					</button>
				</div>
			)}

			{/* Section 1: Safety Posture & Presets */}
			<section className="space-y-3" aria-label="Safety Posture">
				<div className="flex flex-wrap items-center justify-between gap-3">
					<div>
						<h3
							className="text-xs font-bold uppercase tracking-wider"
							style={{ color: theme.colors.textDim }}
						>
							Safety Posture
						</h3>
						<p className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
							Choose how tightly Cue limits concurrency, chains, spend, and external triggers. Hard
							safety floors (path containment, shell escaping) are always enforced.
						</p>
					</div>

					<div className="flex flex-wrap items-center gap-2">
						{onOpenSafetySettings && (
							<button
								type="button"
								onClick={onOpenSafetySettings}
								className={`${btnClass} inline-flex items-center gap-1.5 rounded border font-medium cursor-pointer transition-colors hover:opacity-90`}
								style={{
									backgroundColor:
										effectivePreset === 'custom' ? `${theme.colors.accent}15` : theme.colors.bgMain,
									borderColor:
										effectivePreset === 'custom' ? `${theme.colors.accent}60` : theme.colors.border,
									color: effectivePreset === 'custom' ? theme.colors.accent : theme.colors.textMain,
								}}
								title="Open Safety & Boundaries settings to customize runtime limits"
								data-testid="cue-safety-configure-limits-btn"
							>
								<Settings className="w-3.5 h-3.5" />
								Configure Limits
							</button>
						)}
						{onOpenEscalations && (
							<button
								type="button"
								onClick={onOpenEscalations}
								className={`${btnClass} inline-flex items-center gap-1.5 rounded border font-medium cursor-pointer`}
								style={
									pendingEscalationCount > 0
										? {
												backgroundColor: `${theme.colors.error}15`,
												borderColor: `${theme.colors.error}60`,
												color: theme.colors.error,
											}
										: {
												backgroundColor: theme.colors.bgMain,
												borderColor: theme.colors.border,
												color: theme.colors.textMain,
											}
								}
								data-testid="open-escalation-drawer-btn"
							>
								<AlertOctagon className="w-3.5 h-3.5" />
								{pendingEscalationCount > 0
									? `Inspect Escalations (${pendingEscalationCount})`
									: 'Inspect Escalations'}
							</button>
						)}

						{activeWaivers.length > 0 && (
							<>
								{webDesktop ? (
									<button
										type="button"
										onClick={() => void copyCliRemediation('maestro-cli cue policy revoke --all')}
										className={`${btnClass} inline-flex items-center gap-1.5 rounded border font-medium cursor-pointer`}
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
										title="Grant on Desktop or via local maestro-cli"
										data-testid="copy-revoke-all-cli-btn"
									>
										<Copy className="w-3.5 h-3.5" />
										Copy CLI (Revert All)
									</button>
								) : null}
								<button
									type="button"
									disabled={webDesktop || busyKey !== null}
									onClick={() => setConfirmRevertAll(true)}
									className={`${btnClass} inline-flex items-center gap-1.5 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-45 cursor-pointer`}
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: `${theme.colors.warning}60`,
										color: theme.colors.warning,
									}}
									title={
										webDesktop
											? 'Grant on Desktop or via local maestro-cli'
											: 'Revoke all active waivers and return to safe defaults'
									}
									data-testid="revert-all-waivers-btn"
								>
									{busyKey === 'revoke-all' ? (
										<Loader2 className="w-3.5 h-3.5 animate-spin" />
									) : (
										<RotateCcw className="w-3.5 h-3.5" />
									)}
									Revert All to Safe Defaults
								</button>
							</>
						)}
					</div>
				</div>

				{/* Preset picker row */}
				<div
					className="rounded-lg border px-3.5 py-2.5 space-y-2"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: theme.colors.border,
					}}
				>
					<div className="flex flex-wrap items-center justify-between gap-3">
						<div className="flex flex-wrap items-center gap-2.5">
							<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
								Boundary Preset
							</span>
							<div className={webDesktop ? 'opacity-60 pointer-events-none' : undefined}>
								<SegmentedControl<CueBoundaryPreset>
									value={effectivePreset}
									onChange={(next) => void handleSelectPreset(next)}
									options={presetOptions}
									theme={theme}
									ariaLabel="Cue safety boundary preset"
									testId="cue-safety-preset-control"
								/>
							</div>
						</div>
						{webDesktop && (
							<button
								type="button"
								onClick={() =>
									void copyCliRemediation(`maestro-cli cue policy preset set ${effectivePreset}`)
								}
								className="inline-flex items-center gap-1 px-2 py-1 rounded border text-xs cursor-pointer"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: theme.colors.border,
									color: theme.colors.textMain,
								}}
							>
								<Copy className="w-3 h-3" />
								Copy CLI
							</button>
						)}
					</div>
					<p className="text-xs" style={{ color: theme.colors.textDim }}>
						{effectivePreset === 'custom'
							? `Custom limits configured in Settings or cue.yaml override the ${presetConfig.label} defaults below.`
							: presetConfig.summary}
					</p>
				</div>

				{/* Enterprise managed ceiling notice */}
				{hasEnterpriseCeiling && (
					<div
						className="rounded-md border px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
						style={{
							backgroundColor: `${theme.colors.accent}12`,
							borderColor: `${theme.colors.accent}45`,
							color: theme.colors.textMain,
						}}
						data-testid="cue-safety-enterprise-ceiling"
					>
						<div className="flex items-center gap-2">
							<Lock className="w-3.5 h-3.5 shrink-0" style={{ color: theme.colors.accent }} />
							<span>
								Managed organization ceiling active (rev {presetState?.managedPolicyRevision}): max
								preset capped at <span className="font-semibold">{enterpriseMaxPreset}</span>
								{presetState?.clamped
									? ` (requested "${presetState.requestedPreset}" was clamped)`
									: ''}
								.
							</span>
						</div>
					</div>
				)}

				{/* Switching down to Strict prompt */}
				{strictRevokePrompt && activeWaivers.length > 0 && !webDesktop && (
					<div
						className="rounded-md border px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
						style={{
							backgroundColor: `${theme.colors.warning}15`,
							borderColor: `${theme.colors.warning}60`,
						}}
						data-testid="strict-also-revoke-banner"
					>
						<span style={{ color: theme.colors.textMain }}>
							Switched to Strict preset, but {activeWaivers.length} active{' '}
							{activeWaivers.length === 1 ? 'override remains' : 'overrides remain'}.
						</span>
						<button
							type="button"
							onClick={() => void handleRevokeAll()}
							className="px-2.5 py-1 rounded border text-xs font-medium cursor-pointer"
							style={{
								backgroundColor: theme.colors.bgMain,
								borderColor: `${theme.colors.warning}60`,
								color: theme.colors.warning,
							}}
						>
							Also Revoke {activeWaivers.length} Active{' '}
							{activeWaivers.length === 1 ? 'Override' : 'Overrides'}
						</button>
					</div>
				)}

				{/* Loud SusFactor fail-open warning */}
				{susFactorFailOpen && (
					<div
						role="alert"
						className="rounded-md border px-3 py-2 text-xs flex flex-wrap items-center justify-between gap-2"
						style={{
							backgroundColor: `${theme.colors.error}15`,
							borderColor: `${theme.colors.error}60`,
						}}
						data-testid="cue-safety-failopen-card"
					>
						<div className="flex items-center gap-2">
							<AlertTriangle className="w-4 h-4 shrink-0" style={{ color: theme.colors.error }} />
							<span style={{ color: theme.colors.textMain }}>
								<strong style={{ color: theme.colors.error }}>SusFactor fail-open active:</strong>{' '}
								External triggers will run unscreened if the detector is offline.
							</span>
						</div>
						{!webDesktop && (
							<button
								type="button"
								disabled={busyKey !== null}
								onClick={() => void handleSelectPreset('balanced')}
								className="px-2.5 py-1 rounded border text-xs font-medium cursor-pointer"
								style={{
									backgroundColor: theme.colors.bgMain,
									borderColor: `${theme.colors.error}60`,
									color: theme.colors.error,
								}}
							>
								Switch to Balanced (Escalate)
							</button>
						)}
					</div>
				)}

				{/* 4-card Limit Summary */}
				<div className="grid grid-cols-2 lg:grid-cols-4 gap-3" data-testid="cue-safety-limit-cards">
					<div
						className="rounded-lg border p-3"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
						}}
					>
						<div
							className="text-2xs uppercase tracking-wider"
							style={{ color: theme.colors.textDim }}
						>
							Concurrency
						</div>
						<div
							className="text-sm font-semibold mt-1 tabular-nums"
							style={{ color: theme.colors.textMain }}
						>
							{presetConfig.max_concurrent} per agent · {presetConfig.max_global_concurrent} global
						</div>
						<div className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
							Pauses after {presetConfig.circuit_breaker_failures} consecutive failures
						</div>
					</div>

					<div
						className="rounded-lg border p-3"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
						}}
					>
						<div
							className="text-2xs uppercase tracking-wider"
							style={{ color: theme.colors.textDim }}
						>
							Chain Limit
						</div>
						<div
							className="text-sm font-semibold mt-1 tabular-nums"
							style={{ color: theme.colors.textMain }}
						>
							{presetConfig.max_chain_runs} runs · {presetConfig.max_chain_depth} hops
						</div>
						<div className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
							Max work per trigger event
						</div>
					</div>

					<div
						className="rounded-lg border p-3"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
						}}
					>
						<div
							className="text-2xs uppercase tracking-wider"
							style={{ color: theme.colors.textDim }}
						>
							Rate &amp; Spend
						</div>
						<div
							className="text-sm font-semibold mt-1 tabular-nums"
							style={{ color: theme.colors.textMain }}
						>
							{presetConfig.max_runs_per_hour}/hr · ${presetConfig.max_cost_usd_per_day}/day
						</div>
						<div className="text-2xs mt-0.5 tabular-nums" style={{ color: theme.colors.textDim }}>
							{presetConfig.max_global_runs_per_hour}/hr across all agents
						</div>
					</div>

					<div
						className="rounded-lg border p-3"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
						}}
					>
						<div
							className="text-2xs uppercase tracking-wider"
							style={{ color: theme.colors.textDim }}
						>
							External Triggers
						</div>
						<div
							className="text-sm font-semibold mt-1"
							style={{
								color: susFactorFailOpen ? theme.colors.error : theme.colors.textMain,
							}}
						>
							SusFactor:{' '}
							{presetConfig.susfactor_fail_mode_desktop === 'escalate'
								? 'Ask me'
								: presetConfig.susfactor_fail_mode_desktop === 'closed'
									? 'Block'
									: 'Allow (open)'}
						</div>
						<div className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
							Default access: {presetConfig.external_trigger_permission_mode}
						</div>
					</div>
				</div>
			</section>

			{/* Section 2: Active Waivers & Overrides */}
			<section className="space-y-2.5" aria-label="Active Waivers and Overrides">
				<div className="flex items-center justify-between gap-2">
					<h3
						className="text-xs font-bold uppercase tracking-wider"
						style={{ color: theme.colors.textDim }}
					>
						Active Waivers &amp; Overrides ({activeWaivers.length})
					</h3>
				</div>

				{activeWaivers.length === 0 ? (
					<div
						className="rounded-lg border px-4 py-3.5 flex flex-wrap items-center justify-between gap-3"
						style={{
							backgroundColor: `${theme.colors.success}10`,
							borderColor: `${theme.colors.success}40`,
						}}
						data-testid="cue-safety-waivers-empty"
					>
						<div className="flex items-center gap-2.5 text-xs">
							<ShieldCheck className="w-4 h-4 shrink-0" style={{ color: theme.colors.success }} />
							<span style={{ color: theme.colors.textMain }}>
								All boundaries at safe defaults ({presetConfig.label}). No active overrides.
							</span>
						</div>
						<span className="text-2xs" style={{ color: theme.colors.textDim }}>
							Shell arg mode: {presetConfig.shell_arg_mode}
						</span>
					</div>
				) : (
					<div className="space-y-2" data-testid="cue-safety-waivers-list">
						{activeWaivers.map((waiver) => {
							const meta = tierBadgeStyle(waiver.tier, theme);
							const TierIcon = meta.Icon;
							const pinHash = shortHash(
								waiver.subscriptionHash ??
									waiver.configHash ??
									waiver.bundleHash ??
									waiver.contentHash
							);
							const targetText =
								waiver.subscriptionName ??
								waiver.pipelineName ??
								waiver.projectRoot ??
								waiver.scope;
							const revokeCli = `maestro-cli cue policy revoke ${waiver.waiverId}`;
							const isRevoking = busyKey === `revoke:${waiver.waiverId}`;

							return (
								<div
									key={waiver.waiverId}
									className="rounded-lg border px-3.5 py-2.5 space-y-1.5 text-xs"
									style={{
										backgroundColor: theme.colors.bgActivity,
										borderColor: theme.colors.border,
									}}
									data-testid={`cue-waiver-row-${waiver.waiverId}`}
								>
									<div className="flex flex-wrap items-center justify-between gap-2">
										<div className="flex flex-wrap items-center gap-1.5 min-w-0">
											<span
												className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold"
												style={{
													backgroundColor: `${meta.color}18`,
													color: meta.color,
												}}
											>
												<TierIcon className="w-3 h-3" aria-hidden="true" />
												{meta.label}
											</span>
											<span
												className="font-mono font-medium"
												style={{ color: theme.colors.textMain }}
											>
												{waiver.policyId}
											</span>
											<span style={{ color: theme.colors.textDim }}>·</span>
											<span className="truncate" style={{ color: theme.colors.textMain }}>
												{targetText}
											</span>
										</div>

										<div className="flex items-center gap-1.5 shrink-0">
											<button
												type="button"
												onClick={() => void copyCliRemediation(revokeCli)}
												className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium cursor-pointer"
												style={{
													backgroundColor: theme.colors.bgMain,
													borderColor: theme.colors.border,
													color: theme.colors.textDim,
												}}
												title={revokeCli}
											>
												<Copy className="w-3 h-3" />
												Copy CLI
											</button>
											<button
												type="button"
												disabled={busyKey !== null}
												onClick={() => void handleRevokeOne(waiver.waiverId)}
												className={`${btnClass} inline-flex items-center gap-1 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-50 cursor-pointer`}
												style={{
													backgroundColor: `${theme.colors.error}15`,
													borderColor: `${theme.colors.error}50`,
													color: theme.colors.error,
												}}
												data-testid={`revoke-waiver-${waiver.waiverId}`}
											>
												{isRevoking ? (
													<Loader2 className="w-3 h-3 animate-spin" />
												) : (
													<Trash2 className="w-3 h-3" />
												)}
												Revoke
											</button>
										</div>
									</div>

									<div
										className="flex flex-wrap items-center gap-x-3 gap-y-1 text-2xs"
										style={{ color: theme.colors.textDim }}
									>
										<span>
											Scope:{' '}
											<strong style={{ color: theme.colors.textMain }}>{waiver.scope}</strong>
										</span>
										<span className="tabular-nums" data-testid={`waiver-ttl-${waiver.waiverId}`}>
											Remaining:{' '}
											<strong style={{ color: theme.colors.textMain }}>
												{formatRemainingTtl(waiver.expiresAt, nowMs)}
											</strong>
										</span>
										{pinHash && (
											<span
												className="inline-flex items-center gap-0.5 font-mono px-1.5 py-0.5 rounded"
												style={{
													backgroundColor: theme.colors.bgMain,
													color: theme.colors.textMain,
												}}
												data-testid={`waiver-hash-${waiver.waiverId}`}
											>
												<Hash className="w-2.5 h-2.5" aria-hidden="true" />
												SHA-256 {pinHash}
											</span>
										)}
										<span className="font-mono">Receipt: {waiver.receiptId}</span>
									</div>

									{waiver.reason && (
										<div className="text-xs italic" style={{ color: theme.colors.textDim }}>
											Reason: &ldquo;{waiver.reason}&rdquo;
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}
			</section>

			{/* Section 3: SusFactor Quarantine */}
			<section className="space-y-2.5" aria-label="SusFactor Quarantine">
				{activeSusFactorBlocks.length === 0 ? (
					<div
						className="rounded-lg border px-4 py-2.5 text-xs flex flex-wrap items-center justify-between gap-2"
						style={{
							backgroundColor: theme.colors.bgActivity,
							borderColor: theme.colors.border,
							color: theme.colors.textDim,
						}}
						data-testid="cue-safety-susfactor-empty"
					>
						<div className="flex items-center gap-2">
							<Shield className="w-3.5 h-3.5 shrink-0" />
							<span>SusFactor Quarantine: no flagged external deliveries awaiting review.</span>
						</div>
						<span
							className="text-2xs px-2 py-0.5 rounded border"
							style={{
								backgroundColor: susFactorFailOpen
									? `${theme.colors.error}15`
									: `${theme.colors.success}15`,
								borderColor: susFactorFailOpen
									? `${theme.colors.error}50`
									: `${theme.colors.success}50`,
								color: susFactorFailOpen ? theme.colors.error : theme.colors.success,
							}}
						>
							Offline mode:{' '}
							{presetConfig.susfactor_fail_mode_desktop === 'escalate'
								? 'Ask me'
								: presetConfig.susfactor_fail_mode_desktop === 'closed'
									? 'Block'
									: 'Allow'}
						</span>
					</div>
				) : (
					<>
						<div className="flex items-center justify-between gap-2">
							<h3
								className="text-xs font-bold uppercase tracking-wider"
								style={{ color: theme.colors.textDim }}
							>
								SusFactor Quarantine ({activeSusFactorBlocks.length} blocked)
							</h3>
							<span
								className="text-2xs px-2 py-0.5 rounded border"
								style={{
									backgroundColor: susFactorFailOpen
										? `${theme.colors.error}15`
										: `${theme.colors.success}15`,
									borderColor: susFactorFailOpen
										? `${theme.colors.error}50`
										: `${theme.colors.success}50`,
									color: susFactorFailOpen ? theme.colors.error : theme.colors.success,
								}}
							>
								Offline mode:{' '}
								{presetConfig.susfactor_fail_mode_desktop === 'escalate'
									? 'Ask me'
									: presetConfig.susfactor_fail_mode_desktop === 'closed'
										? 'Block'
										: 'Allow'}
							</span>
						</div>
						<div className="space-y-2" data-testid="cue-safety-susfactor-list">
							{activeSusFactorBlocks.map((block) => {
								const key = `${block.subscriptionId}:${block.contentHash}`;
								const isExpanded = expandedBlockKeys.has(key);
								const snippet = extractSusFactorSnippet(block);
								const cliCmd = `maestro-cli cue susfactor allow ${block.subscriptionId} ${block.contentHash} --dispatch`;
								const isDismissing = busyKey === `sf-dismiss:${key}`;

								return (
									<div
										key={key}
										className="rounded-lg border px-3.5 py-2.5 space-y-2 text-xs"
										style={{
											backgroundColor: theme.colors.bgActivity,
											borderColor: `${theme.colors.warning}50`,
										}}
										data-testid={`susfactor-block-${block.contentHash}`}
									>
										<div className="flex flex-wrap items-center justify-between gap-2">
											<div className="flex flex-wrap items-center gap-2 min-w-0">
												<ShieldAlert
													className="w-3.5 h-3.5 shrink-0"
													style={{ color: theme.colors.warning }}
												/>
												<span className="font-semibold" style={{ color: theme.colors.textMain }}>
													{block.itemRef}
												</span>
												<span style={{ color: theme.colors.textDim }}>·</span>
												<span style={{ color: theme.colors.textMain }}>
													sub &ldquo;{block.subscriptionName}&rdquo;
												</span>
												<span
													className="font-mono text-2xs px-1.5 py-0.5 rounded tabular-nums"
													style={{
														backgroundColor: `${theme.colors.error}18`,
														color: theme.colors.error,
													}}
												>
													Score {formatSusFactorScore(block.score)}
												</span>
												<span className="text-2xs" style={{ color: theme.colors.textDim }}>
													{formatRelativeTime(block.blockedAt)}
												</span>
											</div>

											<div className="flex flex-wrap items-center gap-1.5 shrink-0">
												{webDesktop && (
													<button
														type="button"
														onClick={() => void copyCliRemediation(cliCmd)}
														className="inline-flex items-center gap-1 px-2 py-1 rounded border text-2xs font-medium cursor-pointer"
														style={{
															backgroundColor: theme.colors.bgMain,
															borderColor: theme.colors.border,
															color: theme.colors.textMain,
														}}
													>
														<Copy className="w-3 h-3" />
														Copy CLI
													</button>
												)}
												<button
													type="button"
													disabled={webDesktop || busyKey !== null}
													onClick={() => setReviewingBlock(block)}
													className={`${btnClass} rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-45 cursor-pointer`}
													style={{
														backgroundColor: theme.colors.bgMain,
														borderColor: `${theme.colors.warning}60`,
														color: theme.colors.warning,
													}}
													title={
														webDesktop
															? 'Grant on Desktop or via local maestro-cli'
															: 'Inspect full blast radius and allow once'
													}
													data-testid={`susfactor-allow-${block.contentHash}`}
												>
													Allow Once...
												</button>
												<button
													type="button"
													disabled={webDesktop || busyKey !== null}
													onClick={() => void handleDismissSusFactor(block)}
													className={`${btnClass} rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-45 cursor-pointer`}
													style={{
														backgroundColor: theme.colors.bgMain,
														borderColor: theme.colors.border,
														color: theme.colors.textDim,
													}}
													title={
														webDesktop
															? 'Grant on Desktop or via local maestro-cli'
															: 'Keep blocked and dismiss from queue'
													}
													data-testid={`susfactor-dismiss-${block.contentHash}`}
												>
													{isDismissing ? <Loader2 className="w-3 h-3 animate-spin" /> : 'Dismiss'}
												</button>
											</div>
										</div>

										<div>
											<button
												type="button"
												aria-expanded={isExpanded}
												onClick={() => toggleBlockRow(key)}
												className="inline-flex items-center gap-1 text-2xs font-medium cursor-pointer"
												style={{ color: theme.colors.textDim }}
											>
												{isExpanded ? (
													<ChevronDown className="w-3 h-3" />
												) : (
													<ChevronRight className="w-3 h-3" />
												)}
												{isExpanded ? 'Hide flagged snippet' : 'Inspect flagged snippet'}
											</button>
											{isExpanded ? (
												<pre
													className="mt-1.5 rounded p-2 font-mono text-2xs whitespace-pre-wrap break-all max-h-40 overflow-y-auto"
													style={{
														backgroundColor: theme.colors.bgMain,
														color: theme.colors.textMain,
													}}
												>
													{snippet}
												</pre>
											) : (
												<div
													className="mt-1 truncate font-mono text-2xs"
													style={{ color: theme.colors.textDim }}
												>
													&ldquo;{snippet.slice(0, 140)}&rdquo;
												</div>
											)}
										</div>
									</div>
								);
							})}
						</div>
					</>
				)}
			</section>

			{/* Section 4: Paginated Policy Audit Trail */}
			<section className="space-y-2.5" aria-label="Policy Audit Trail">
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h3
						className="text-xs font-bold uppercase tracking-wider"
						style={{ color: theme.colors.textDim }}
					>
						Policy Audit Trail ({filteredAuditEvents.length})
					</h3>
					<div className="flex flex-wrap items-center gap-2">
						<FilterInput
							ref={auditSearchInputRef}
							theme={theme}
							value={auditSearch}
							onChange={setAuditSearch}
							placeholder="Search receipts..."
							resultLabel={
								auditSearch ? `${filteredAuditEvents.length} of ${auditEvents.length}` : undefined
							}
							width={210}
						/>
						<SegmentedControl<AuditFilterCategory>
							value={auditKindFilter}
							onChange={setAuditKindFilter}
							options={AUDIT_KIND_FILTER_OPTIONS}
							theme={theme}
							ariaLabel="Filter audit trail by outcome"
							testId="cue-safety-audit-kind-filter"
						/>
						{auditPager.isPaginated && (
							<Pager
								theme={theme}
								page={auditPager.page}
								totalPages={auditPager.totalPages}
								onPrev={auditPager.prevPage}
								onNext={auditPager.nextPage}
								canGoPrev={auditPager.canGoPrev}
								canGoNext={auditPager.canGoNext}
								ariaLabel="Audit trail pages"
								testId="cue-safety-audit-pager"
							/>
						)}
					</div>
				</div>

				<div
					className="rounded-lg border overflow-hidden"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: theme.colors.border,
					}}
				>
					{sortedAuditEvents.length === 0 ? (
						<div
							className="px-4 py-4 text-xs"
							style={{ color: theme.colors.textDim }}
							data-testid="cue-safety-audit-empty"
						>
							{auditEvents.length === 0
								? 'No policy audit receipts recorded yet.'
								: 'No audit receipts match the current filter.'}
						</div>
					) : (
						<table className="w-full text-xs" data-testid="cue-safety-audit-table">
							<thead>
								<tr
									className="border-b text-left"
									style={{
										borderColor: theme.colors.border,
										backgroundColor: theme.colors.bgMain,
									}}
								>
									<th className="w-6 py-2 pl-2" />
									<SortableTh<AuditSortColumn>
										columnKey="timestamp"
										label="Time"
										sortKey={auditSort.sortKey}
										direction={auditSort.direction}
										onSort={auditSort.toggleSort}
										theme={theme}
										className="py-2 pr-3"
									/>
									<SortableTh<AuditSortColumn>
										columnKey="kind"
										label="Outcome"
										sortKey={auditSort.sortKey}
										direction={auditSort.direction}
										onSort={auditSort.toggleSort}
										theme={theme}
										className="py-2 pr-3"
									/>
									<SortableTh<AuditSortColumn>
										columnKey="policyId"
										label="Policy"
										sortKey={auditSort.sortKey}
										direction={auditSort.direction}
										onSort={auditSort.toggleSort}
										theme={theme}
										className="py-2 pr-3"
									/>
									<SortableTh<AuditSortColumn>
										columnKey="actorSurface"
										label="Source"
										sortKey={auditSort.sortKey}
										direction={auditSort.direction}
										onSort={auditSort.toggleSort}
										theme={theme}
										className="py-2 pr-3"
									/>
									<th className="py-2 pr-3 font-medium" style={{ color: theme.colors.textDim }}>
										Receipt
									</th>
								</tr>
							</thead>
							<tbody>
								{auditPager.pageItems.map((evt) => {
									const badge = auditKindBadge(evt.kind, theme);
									const expanded = expandedAuditIds.has(evt.eventId);
									return (
										<Fragment key={evt.eventId}>
											<tr
												onClick={() => toggleAuditRow(evt.eventId)}
												className="border-t cursor-pointer hover:bg-white/5 transition-colors"
												style={{ borderColor: theme.colors.border }}
											>
												<td className="py-2 pl-2 pr-1">
													{expanded ? (
														<ChevronDown
															className="w-3 h-3"
															style={{ color: theme.colors.textDim }}
														/>
													) : (
														<ChevronRight
															className="w-3 h-3"
															style={{ color: theme.colors.textDim }}
														/>
													)}
												</td>
												<td
													className="py-2 pr-3 font-mono whitespace-nowrap tabular-nums"
													style={{ color: theme.colors.textDim }}
												>
													{formatAuditTime(evt.timestamp)}
												</td>
												<td className="py-2 pr-3 whitespace-nowrap">
													<span
														className="px-1.5 py-0.5 rounded text-2xs font-bold"
														style={{
															backgroundColor: `${badge.color}18`,
															color: badge.color,
														}}
													>
														{badge.label}
													</span>
												</td>
												<td
													className="py-2 pr-3 font-mono"
													style={{ color: theme.colors.textMain }}
												>
													{evt.policyId}
													{evt.subscriptionName ? (
														<span
															className="ml-1.5 font-sans"
															style={{ color: theme.colors.textDim }}
														>
															({evt.subscriptionName})
														</span>
													) : null}
												</td>
												<td
													className="py-2 pr-3 whitespace-nowrap"
													style={{ color: theme.colors.textDim }}
												>
													{evt.actorSurface}
												</td>
												<td
													className="py-2 pr-3 font-mono whitespace-nowrap"
													style={{ color: theme.colors.textDim }}
												>
													{evt.receiptId}
												</td>
											</tr>
											{expanded && (
												<tr style={{ backgroundColor: theme.colors.bgMain }}>
													<td colSpan={6} className="px-4 py-2.5 text-2xs font-mono space-y-1">
														<div style={{ color: theme.colors.textDim }}>
															Choke point:{' '}
															<span style={{ color: theme.colors.textMain }}>{evt.chokePoint}</span>{' '}
															· Anchor:{' '}
															<span style={{ color: theme.colors.textMain }}>{evt.anchorKind}</span>
															{evt.waiverId ? (
																<>
																	{' '}
																	· Waiver:{' '}
																	<span style={{ color: theme.colors.textMain }}>
																		{evt.waiverId}
																	</span>
																</>
															) : null}
														</div>
														{Object.keys(evt.details).length > 0 && (
															<pre
																className="rounded p-2 overflow-x-auto"
																style={{
																	backgroundColor: theme.colors.bgActivity,
																	color: theme.colors.textMain,
																}}
															>
																{JSON.stringify(evt.details, null, 2)}
															</pre>
														)}
													</td>
												</tr>
											)}
										</Fragment>
									);
								})}
							</tbody>
						</table>
					)}

					{auditNextCursor && (
						<div
							className="border-t px-3 py-2 text-center"
							style={{ borderColor: theme.colors.border }}
						>
							<button
								type="button"
								onClick={() => void onLoadMoreAudit()}
								className="text-xs font-medium hover:underline cursor-pointer"
								style={{ color: theme.colors.accent }}
								data-testid="cue-safety-load-more-audit"
							>
								Load older audit receipts
							</button>
						</div>
					)}
				</div>
			</section>

			{/* SusFactor Allow-Once Risk Modal */}
			{reviewingBlock && (
				<CuePolicyRiskModal
					theme={theme}
					violations={[buildSusFactorViolation(reviewingBlock)]}
					targetLabel={`${reviewingBlock.subscriptionName} · ${reviewingBlock.itemRef}`}
					susFactor={{
						score: reviewingBlock.score,
						threshold: reviewingBlock.threshold,
						detectorSource: reviewingBlock.eventType,
						snippet: extractSusFactorSnippet(reviewingBlock),
					}}
					webDesktopOverride={webDesktopOverride}
					onConfirm={async (requests) => {
						await onAllowSusFactorBlock({
							subscriptionId: reviewingBlock.subscriptionId,
							contentHash: reviewingBlock.contentHash,
							reason: requests[0]?.reason ?? 'Allowed once from Cue Safety Quarantine',
							dispatch: true,
						});
						setReviewingBlock(null);
					}}
					onClose={() => setReviewingBlock(null)}
				/>
			)}

			{/* Confirm Revert All Modal */}
			{confirmRevertAll && (
				<ConfirmModal
					theme={theme}
					title="Revert All Safety Overrides"
					message={`Revoke all ${activeWaivers.length} active Cue safety ${activeWaivers.length === 1 ? 'override' : 'overrides'} and return to safe defaults?`}
					confirmLabel="Revert All"
					destructive
					onConfirm={() => {
						setConfirmRevertAll(false);
						void handleRevokeAll();
					}}
					onClose={() => setConfirmRevertAll(false)}
				/>
			)}
		</div>
	);
}

export const CueSafetyTab = memo(CueSafetyTabInner);
