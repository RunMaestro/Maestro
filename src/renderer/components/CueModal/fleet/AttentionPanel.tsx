/**
 * "Needs attention": one row per kind of problem with a count, in the order
 * they matter. A row expands to its items; an item opens its pipeline on the
 * Pipeline Graph tab, or, for an agent that is not the owner of its cue.yaml,
 * that agent in Pipeline List. Kinds with nothing in them are not shown, and
 * an empty list is a clear all-good state.
 */

import { useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight } from 'lucide-react';
import type { Theme } from '../../../types';
import type {
	CueAttentionGroup,
	CueAttentionItem,
	CueAttentionSeverity,
} from '../../../../shared/cue/fleet-attention';
import { formatCount } from '../../../../shared/formatters';
import { formatRelativeTime } from '../cueModalUtils';

export interface AttentionPanelProps {
	theme: Theme;
	groups: CueAttentionGroup[];
	onOpenPipeline: (pipelineName: string) => void;
	onOpenAgent: (sessionId: string) => void;
	/** Run history could not be read: the late and silent checks were skipped. */
	historyUnavailable?: boolean;
}

function severityColor(severity: CueAttentionSeverity, theme: Theme): string {
	if (severity === 'error') return theme.colors.error;
	if (severity === 'warning') return theme.colors.warning;
	return theme.colors.textDim;
}

function itemTiming(item: CueAttentionItem): string | null {
	const parts: string[] = [];
	if (item.dueAtMs !== undefined)
		parts.push(`due ${formatRelativeTime(new Date(item.dueAtMs).toISOString())}`);
	if (item.lastRunMs !== undefined) {
		parts.push(`last run ${formatRelativeTime(new Date(item.lastRunMs).toISOString())}`);
	}
	return parts.length > 0 ? parts.join(', ') : null;
}

export function AttentionPanel({
	theme,
	groups,
	onOpenPipeline,
	onOpenAgent,
	historyUnavailable = false,
}: AttentionPanelProps) {
	const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
	const toggle = (kind: string) =>
		setExpanded((prev) => {
			const next = new Set(prev);
			if (!next.delete(kind)) next.add(kind);
			return next;
		});

	return (
		<section
			className="rounded-lg px-4 py-3 min-w-0"
			style={{ backgroundColor: theme.colors.bgActivity, flex: '2 1 300px' }}
			data-testid="cue-fleet-attention"
		>
			<h3
				className="text-xs font-bold uppercase tracking-wider mb-2"
				style={{ color: theme.colors.textDim }}
			>
				Needs attention
			</h3>
			{historyUnavailable && (
				<div
					className="text-xs mb-2"
					style={{ color: theme.colors.textDim }}
					data-testid="cue-fleet-attention-history-unavailable"
				>
					Run history is unavailable, so late and silent triggers are not checked.
				</div>
			)}
			{groups.length === 0 ? (
				<div
					className="flex items-center gap-2 py-4 text-sm"
					style={{ color: theme.colors.success }}
					data-testid="cue-fleet-all-good"
				>
					<CheckCircle2 className="w-4 h-4 flex-shrink-0" />
					<span>
						{historyUnavailable
							? 'Nothing failing, unowned or switched off.'
							: 'All good. Nothing failing, late, unowned or switched off.'}
					</span>
				</div>
			) : (
				<ul className="max-h-[340px] overflow-y-auto pr-1">
					{groups.map((group) => {
						const open = expanded.has(group.kind);
						const color = severityColor(group.severity, theme);
						return (
							<li key={group.kind} data-testid={`cue-attention-${group.kind}`}>
								<button
									type="button"
									onClick={() => toggle(group.kind)}
									className="w-full flex items-center gap-3 py-1.5 text-left hover:opacity-80"
									aria-expanded={open}
								>
									<span
										className="w-8 text-right text-base font-bold tabular-nums flex-shrink-0"
										style={{ color }}
									>
										{formatCount(group.items.length)}
									</span>
									<span className="flex-1 text-sm" style={{ color: theme.colors.textMain }}>
										{group.label}
									</span>
									{open ? (
										<ChevronDown className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
									) : (
										<ChevronRight className="w-3.5 h-3.5" style={{ color: theme.colors.textDim }} />
									)}
								</button>
								{open && (
									<ul className="ml-11 mb-2 space-y-0.5 select-text">
										{group.items.map((item) => {
											const timing = itemTiming(item);
											const canOpenAgent = group.kind === 'not-owner';
											const target = canOpenAgent ? item.sessionId : item.pipelineName;
											return (
												<li key={item.key}>
													<button
														type="button"
														disabled={!target}
														onClick={() =>
															canOpenAgent
																? onOpenAgent(item.sessionId)
																: item.pipelineName && onOpenPipeline(item.pipelineName)
														}
														className="w-full text-left text-xs px-2 py-1 rounded hover:bg-white/5 disabled:cursor-default"
														title={
															canOpenAgent
																? 'Show this agent in Pipeline List'
																: item.pipelineName
																	? 'Open on the Pipeline Graph tab'
																	: undefined
														}
													>
														<div className="truncate" style={{ color: theme.colors.textMain }}>
															{item.subscriptionName
																? `${item.pipelineName ? `${item.pipelineName} / ` : ''}${item.subscriptionName}`
																: item.sessionName}
															{item.subscriptionName && (
																<span style={{ color: theme.colors.textDim }}>
																	{' '}
																	on {item.sessionName}
																</span>
															)}
														</div>
														<div
															className="truncate"
															style={{ color: theme.colors.textDim }}
															title={item.detail}
														>
															{item.detail}
															{timing ? ` · ${timing}` : ''}
														</div>
													</button>
												</li>
											);
										})}
									</ul>
								)}
							</li>
						);
					})}
				</ul>
			)}
		</section>
	);
}
