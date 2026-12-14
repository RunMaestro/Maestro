/**
 * CueSafetyAuditTrail - the Safety tab's "History" section: the paginated,
 * filterable policy audit trail.
 *
 * Folded away by default (it is a record, not something to act on). It opens
 * itself whenever a search is active, which is how an Activity Log receipt link
 * lands on its row.
 */

import { Fragment, memo, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type {
	CuePolicyAuditEvent,
	CuePolicyAuditEventKind,
} from '../../../../shared/cue/policy-contracts';
import type { Theme } from '../../../types';
import { SegmentedControl, type SegmentedOption } from '../../ui/SegmentedControl';
import { FilterInput } from '../../ui/FilterInput';
import { Pager } from '../../ui/Pager';
import { SortableTh } from '../../ui/SortableTh';
import { usePagination } from '../../../hooks/ui/usePagination';
import { usePersistedToggle } from '../../../hooks/ui/usePersistedToggle';
import { useTableSort } from '../../../hooks/ui/useTableSort';
import { useExpandableSet } from '../shared';

const AUDIT_PAGE_SIZE = 15;

type AuditFilterCategory = 'all' | 'waived' | 'blocked' | 'revoked' | 'expired';
type AuditSortColumn = 'timestamp' | 'kind' | 'policyId' | 'actorSurface';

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

function formatAuditTime(ts: number): string {
	const d = new Date(ts);
	if (Number.isNaN(d.getTime())) return '-';
	return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export interface CueSafetyAuditTrailProps {
	theme: Theme;
	auditEvents: CuePolicyAuditEvent[];
	auditNextCursor: string | null;
	onLoadMoreAudit: () => Promise<void>;
	/** Lifted filter state + ref so CueModal's Escape ladder clears the search first. */
	auditSearchQuery?: string;
	setAuditSearchQuery?: (query: string) => void;
	auditSearchInputRef?: React.RefObject<HTMLInputElement>;
}

function CueSafetyAuditTrailInner({
	theme,
	auditEvents,
	auditNextCursor,
	onLoadMoreAudit,
	auditSearchQuery: controlledAuditSearch,
	setAuditSearchQuery: setControlledAuditSearch,
	auditSearchInputRef,
}: CueSafetyAuditTrailProps) {
	const [localAuditSearch, setLocalAuditSearch] = useState('');
	const auditSearch = controlledAuditSearch ?? localAuditSearch;
	const setAuditSearch = setControlledAuditSearch ?? setLocalAuditSearch;

	const [auditKindFilter, setAuditKindFilter] = useState<AuditFilterCategory>('all');
	const { expanded: expandedAuditIds, toggle: toggleAuditRow } = useExpandableSet();
	const historyOpen = usePersistedToggle('cue.safety.historyOpen', false);
	// An active search means someone came here for a receipt: show it.
	const open = historyOpen.value || auditSearch.trim().length > 0;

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

	return (
		<section className="space-y-2.5" aria-label="Policy Audit Trail">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h3>
					<button
						type="button"
						onClick={historyOpen.toggle}
						aria-expanded={open}
						className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider cursor-pointer select-none"
						style={{ color: theme.colors.textDim }}
						title="Every safety decision Cue recorded: blocks, approvals, overrides, and preset changes"
						data-testid="cue-safety-history-toggle"
					>
						{open ? (
							<ChevronDown className="w-3.5 h-3.5" />
						) : (
							<ChevronRight className="w-3.5 h-3.5" />
						)}
						History ({filteredAuditEvents.length})
					</button>
				</h3>
				{open && (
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
				)}
			</div>

			{open && (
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
			)}
		</section>
	);
}

export const CueSafetyAuditTrail = memo(CueSafetyAuditTrailInner);
