/**
 * CueSafetyFindings - what the safety rules found in the saved pipelines: the
 * Safety tab's first section. Each row says what is wrong, where, and how to fix
 * it. `Review` opens the consent dialog for a risk; the pipeline name opens the
 * Pipeline Graph on the node at fault.
 */

import { memo, useMemo, useState } from 'react';
import { GitFork } from 'lucide-react';
import type { CueGraphSession } from '../../../../shared/cue/contracts';
import type { CuePipeline } from '../../../../shared/cue-pipeline-types';
import type { CuePolicyViolation } from '../../../../shared/cue/policy-contracts';
import type { Theme } from '../../../types';
import {
	useCueConfigFindings,
	type CueConfigFinding,
	type CueFindingAgent,
} from '../../../hooks/cue/useCueConfigFindings';
import { isCoarsePointer } from '../../../utils/touch';
import { pipelinesForSession } from '../../CuePipelineEditor/utils/pipelineMembership';
import { matchPolicyViolationNodes } from '../../CuePipelineEditor/utils/policyNodeMatch';
import { SkeletonBox } from '../../ui/SkeletonBox';
import { CueErrorBanner } from '../CueErrorBanner';
import { CuePolicyReviewModal } from '../policy/CuePolicyReviewModal';
import { cuePolicyTitle } from '../policy/policyUiHelpers';
import { CuePolicyTierBadge } from '../shared';

export interface CueSafetyFindingsProps {
	theme: Theme;
	graphSessions: CueGraphSession[];
	/** The graph read is still in flight, so an empty list is not "no findings". */
	graphLoading?: boolean;
	graphError?: string | null;
	onRetryGraph: () => void;
	agents: readonly CueFindingAgent[];
	pipelines: CuePipeline[];
	/** Changes when an override or the preset does. */
	policyRevision?: unknown;
	onViewInGraph: (pipelineId: string, violation: CuePolicyViolation) => void;
	/** An override was granted from a row. The new `policyRevision` re-runs the check. */
	onGranted: () => void;
}

function CueSafetyFindingsInner({
	theme,
	graphSessions,
	graphLoading = false,
	graphError = null,
	onRetryGraph,
	agents,
	pipelines,
	policyRevision,
	onViewInGraph,
	onGranted,
}: CueSafetyFindingsProps) {
	const { findings, loading, error, refresh } = useCueConfigFindings({
		graphSessions,
		agents,
		ready: !graphLoading,
		policyRevision,
	});
	const [reviewing, setReviewing] = useState<CueConfigFinding | null>(null);

	// Matched inside the agent's own pipelines: two projects can name a
	// subscription the same.
	const rows = useMemo(
		() =>
			findings.map((finding) => ({
				finding,
				pipeline: matchPolicyViolationNodes(
					finding.violation,
					pipelinesForSession(finding.sessionId, pipelines, graphSessions)
				)[0]?.pipeline,
			})),
		[findings, pipelines, graphSessions]
	);

	const failure = graphError ?? error;
	const buttonSize = isCoarsePointer() ? 'min-h-[44px] px-3 py-2' : 'px-2.5 py-1';

	return (
		<section className="space-y-3" aria-label="Findings" data-testid="cue-safety-findings">
			<div>
				<h3
					className="text-xs font-bold uppercase tracking-wider"
					style={{ color: theme.colors.textDim }}
				>
					Findings{findings.length > 0 && ` (${findings.length})`}
				</h3>
				<p className="text-xs mt-0.5" style={{ color: theme.colors.textDim }}>
					What the safety rules say about your saved pipelines. Guardrails are advice.
				</p>
			</div>

			{failure ? (
				<CueErrorBanner
					theme={theme}
					message={`Could not check your pipelines: ${failure}`}
					onRetry={graphError ? onRetryGraph : refresh}
				/>
			) : loading ? (
				<SkeletonBox theme={theme} className="h-16 w-full rounded-lg" />
			) : rows.length === 0 ? (
				<div
					className="rounded-lg border px-4 py-3 text-xs"
					style={{
						backgroundColor: theme.colors.bgActivity,
						borderColor: theme.colors.border,
						color: theme.colors.textDim,
					}}
					data-testid="cue-safety-findings-empty"
				>
					None. Every saved pipeline is inside the rules.
				</div>
			) : (
				<ul
					className="rounded-lg border overflow-hidden"
					style={{ backgroundColor: theme.colors.bgActivity, borderColor: theme.colors.border }}
				>
					{rows.map(({ finding, pipeline }, index) => {
						const { violation } = finding;
						return (
							<li
								key={finding.key}
								className={`flex items-start gap-3 px-4 py-3 text-xs ${index > 0 ? 'border-t' : ''}`}
								style={{ borderColor: theme.colors.border }}
								data-testid="cue-safety-finding"
							>
								<div className="min-w-0 flex-1 space-y-1">
									<div className="flex flex-wrap items-center gap-2">
										<CuePolicyTierBadge tier={violation.tier} theme={theme} showIcon={false} />
										<span className="font-semibold" style={{ color: theme.colors.textMain }}>
											{cuePolicyTitle(violation.policyId)}
										</span>
									</div>
									<p className="break-words" style={{ color: theme.colors.textMain }}>
										{violation.message}
									</p>
									{violation.remediation.summary && (
										<p className="break-words" style={{ color: theme.colors.textDim }}>
											{violation.remediation.summary}
										</p>
									)}
									<div
										className="flex min-w-0 items-center gap-1.5 whitespace-nowrap"
										style={{ color: theme.colors.textDim }}
									>
										<span className="truncate">{finding.sessionName}</span>
										{pipeline && (
											<>
												<span aria-hidden="true">/</span>
												<button
													type="button"
													onClick={() => onViewInGraph(pipeline.id, violation)}
													className="inline-flex min-w-0 items-center gap-1 hover:underline cursor-pointer select-none"
													style={{ color: theme.colors.accent }}
													title={`Show in Pipeline Graph: ${pipeline.name}`}
												>
													<GitFork className="w-3 h-3 shrink-0" aria-hidden="true" />
													<span className="truncate">{pipeline.name}</span>
												</button>
											</>
										)}
									</div>
								</div>
								{violation.tier >= 2 && (
									<button
										type="button"
										onClick={() => setReviewing(finding)}
										className={`${buttonSize} shrink-0 rounded border font-medium whitespace-nowrap cursor-pointer select-none hover:opacity-90`}
										style={{
											backgroundColor: theme.colors.bgMain,
											borderColor: theme.colors.border,
											color: theme.colors.textMain,
										}}
									>
										Review
									</button>
								)}
							</li>
						);
					})}
				</ul>
			)}

			{reviewing && (
				<CuePolicyReviewModal
					theme={theme}
					violations={[reviewing.violation]}
					targetLabel={reviewing.sessionName}
					context={{
						projectRoot: reviewing.projectRoot,
						sessionId: reviewing.sessionId,
						pipelineName: rows.find((row) => row.finding.key === reviewing.key)?.pipeline?.name,
					}}
					onGranted={() => {
						setReviewing(null);
						onGranted();
					}}
					onClose={() => setReviewing(null)}
				/>
			)}
		</section>
	);
}

export const CueSafetyFindings = memo(CueSafetyFindingsInner);
