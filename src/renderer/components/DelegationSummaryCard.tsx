/**
 * DelegationSummaryCard - the card that closes a chat's hand-offs to other agents.
 *
 * The pills and result cards above it record each step. This one answers "what
 * happened?" in one read: the overall result, what still needs the user, and one
 * line per agent with a jump to its conversation.
 *
 * Driven entirely by `LogEntry.delegationSummary`, written once by
 * `services/delegationSummary.ts`. The agents, their status, and the totals are
 * facts from the transcript; the sentences are a model's.
 */

import type React from 'react';
import { ListChecks, Minus } from 'lucide-react';
import {
	DELEGATION_SUMMARY_LABEL,
	describeDelegationSummary,
	type DelegationSummaryRecord,
} from '../../shared/delegationSummary';
import { getAgentIconForToolType } from '../constants/agentIcons';
import type { Theme } from '../types';
import { jumpToAgentConversation } from '../utils/jumpToAgentConversation';
import { dispatchStatusStyle } from './DispatchCallbackCard';
import { MiniBadge } from './ui/MiniBadge';

export interface DelegationSummaryCardProps {
	record: DelegationSummaryRecord;
	theme: Theme;
}

export function DelegationSummaryCard({
	record,
	theme,
}: DelegationSummaryCardProps): React.ReactElement {
	const { accent, border, textDim, textMain, warning } = theme.colors;
	const divider = `color-mix(in srgb, ${accent} 20%, ${border})`;

	return (
		<div
			className="max-w-full rounded-2xl border text-sm select-none"
			style={{
				backgroundColor: `color-mix(in srgb, ${accent} 8%, transparent)`,
				borderColor: `color-mix(in srgb, ${accent} 35%, ${border})`,
				color: textMain,
			}}
			data-testid="delegation-summary-card"
		>
			<div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 pt-2.5 text-xs">
				<ListChecks className="w-4 h-4 shrink-0" style={{ color: accent }} aria-hidden />
				<span className="font-semibold" style={{ color: accent }}>
					{DELEGATION_SUMMARY_LABEL}
				</span>
				<span style={{ color: textDim }}>{describeDelegationSummary(record)}</span>
			</div>

			{record.summary && <p className="px-3 pt-2 select-text">{record.summary}</p>}
			{record.problem && (
				<p className="px-3 pt-2 text-xs select-text" style={{ color: warning }}>
					No summary was written: {record.problem}
				</p>
			)}

			{record.open && record.open.length > 0 && (
				<div className="px-3 pt-2">
					<div className="text-xs font-semibold" style={{ color: warning }}>
						Needs you
					</div>
					<ul className="list-disc pl-5 select-text">
						{record.open.map((item, index) => (
							<li key={index}>{item}</li>
						))}
					</ul>
				</div>
			)}

			<ul className="mt-2.5 px-3 py-2 border-t space-y-1.5" style={{ borderColor: divider }}>
				{record.agents.map((agent) => {
					const status = agent.status ? dispatchStatusStyle(agent.status, theme) : null;
					const StatusIcon = status?.Icon ?? Minus;
					return (
						<li key={agent.sessionId} className="flex items-start gap-2">
							<StatusIcon
								className="w-3.5 h-3.5 mt-1 shrink-0"
								style={{ color: status?.accent ?? textDim }}
								aria-label={agent.status ?? 'no report'}
							/>
							<div className="min-w-0">
								<button
									type="button"
									onClick={() =>
										jumpToAgentConversation({
											sessionId: agent.sessionId,
											tabId: agent.tabId,
											agentName: agent.name,
										})
									}
									className="inline-flex max-w-full min-w-0 items-center gap-1 text-left font-semibold hover:underline outline-none focus-visible:ring-2 rounded"
									style={{ color: accent, ['--tw-ring-color' as string]: accent }}
									title={`Open "${agent.name}"`}
								>
									<span className="shrink-0 leading-none" aria-hidden>
										{getAgentIconForToolType(agent.toolType)}
									</span>
									<span className="truncate">{agent.name}</span>
								</button>
								{status?.badge && (
									<span className="ml-1.5">
										<MiniBadge label={status.badge} theme={theme} color={status.accent} />
									</span>
								)}
								{agent.outcome && <div className="select-text">{agent.outcome}</div>}
							</div>
						</li>
					);
				})}
			</ul>
		</div>
	);
}

export default DelegationSummaryCard;
