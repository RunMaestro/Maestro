/**
 * CueSafetyAttention - what Cue holds for the user, at the top of the Dashboard.
 *
 * One card per question, each written as: what happened, why, what your options
 * are. Nothing is drawn when Cue holds nothing. Three kinds of item land here:
 * - a job that wants full access: one approval covers all of its runs;
 * - a delivery the injection check could not score, on a source that does not
 *   send it again: Review & Allow in the escalation drawer;
 * - a text the prompt-injection screen blocked, or held because nothing could
 *   score it, with every automation it was held back from: allow it once, or
 *   dismiss it (`CueQuarantineCard`).
 *
 * An item nobody answers leaves the list after `CUE_HELD_ITEM_TTL_MS` and stays
 * blocked.
 */

import { memo, useMemo, useState } from 'react';
import { Square } from 'lucide-react';
import type {
	CuePendingEscalationSummary,
	CuePolicyViolation,
} from '../../../../shared/cue/policy-contracts';
import { getCuePolicyRule } from '../../../../shared/cue/policy-registry';
import type { CueSusFactorBlock } from '../../../../main/cue/cue-db';
import type {
	CueEscalationResolveResult,
	CueSusFactorActionResult,
} from '../../../../main/cue/policy/cue-policy-runtime';
import type {
	CuePolicyAbortEscalationInput,
	CuePolicyApproveEscalationInput,
	CueSusFactorAllowRequest,
	CueSusFactorDismissRequest,
} from '../../../../main/preload/cuePolicy';
import { formatRelativeTime } from '../../../../shared/formatters';
import type { Theme } from '../../../types';
import { useCueSafetyAction } from '../../../hooks/cue/useCueSafetyAction';
import {
	groupOpenQuarantines,
	leadQuarantineBlock,
	quarantineText,
	readQuarantineDetails,
} from '../../../utils/cueQuarantine';
import {
	groupPendingCueEscalations,
	type CueEscalationGroup,
} from '../../../utils/cueSafetyAttention';
import { isWebDesktop } from '../../../utils/runtimeContext';
import { isCoarsePointer } from '../../../utils/touch';
import { revealHiddenCharacters } from '../../../../shared/stringUtils';
import { Spinner } from '../../ui/Spinner';
import { CuePolicyRiskModal } from '../policy/CuePolicyRiskModal';
import { formatSusFactorScore } from '../policy/policyUiHelpers';
import { CopyCliButton, CueStatusBanner, useExpandableSet } from '../shared';
import { CueQuarantineCard } from './CueQuarantineCard';
import { CueSafetyCardLine } from './CueSafetyCardLine';

/** The rule's plain title, falling back to its id for a rule this build does not know. */
export function cuePolicyTitle(policyId: string): string {
	return getCuePolicyRule(policyId)?.title ?? policyId;
}

/** Why the event is here, in one or two sentences. */
function describeQuarantine(block: CueSusFactorBlock): string {
	if (block.detector === 'susfactor') {
		return `It looks like a prompt injection: SusFactor scored it ${formatSusFactorScore(block.score)}.`;
	}
	return (
		block.reason ??
		(block.outcome === 'held'
			? 'The prompt-injection screen could not run, so nothing checked this text.'
			: `It looks like a prompt injection: the local screen scored it ${formatSusFactorScore(block.score)}.`)
	);
}

function quarantineAllowCommand(block: CueSusFactorBlock): string {
	return `maestro-cli cue quarantine allow ${block.subscriptionId} ${block.contentHash} --dispatch`;
}

function buildQuarantineViolation(block: CueSusFactorBlock): CuePolicyViolation {
	return {
		policyId: 'cue.risk.susfactor-bypass',
		tier: 2,
		outcome: 'escalate',
		code: 'CUE_POLICY_BLOCKED',
		message: describeQuarantine(block),
		overridable: true,
		allowedScopes: ['once'],
		maxDurationMs: null,
		requireConfirmPhrase: false,
		requireReason: false,
		...(block.score !== null ? { currentValue: block.score } : {}),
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
			summary: 'Read the text before you allow it once, or dismiss it to keep it from running.',
			cliCommand: quarantineAllowCommand(block),
		},
	};
}

export interface CueSafetyAttentionProps {
	theme: Theme;
	nowMs: number;
	escalations: CuePendingEscalationSummary[];
	susFactorBlocks: CueSusFactorBlock[];
	/** Open the escalation drawer on one parked run (its Review & Allow flow). */
	onReviewEscalation: (escalationId: string) => void;
	onApproveEscalation: (
		input: CuePolicyApproveEscalationInput
	) => Promise<CueEscalationResolveResult>;
	onAbortEscalation: (input: CuePolicyAbortEscalationInput) => Promise<CueEscalationResolveResult>;
	onAllowSusFactorBlock: (input: CueSusFactorAllowRequest) => Promise<CueSusFactorActionResult>;
	onDismissSusFactorBlock: (input: CueSusFactorDismissRequest) => Promise<CueSusFactorActionResult>;
	/** Test/caller override for `isWebDesktop()`. */
	webDesktopOverride?: boolean;
}

function CueSafetyAttentionInner({
	theme,
	nowMs,
	escalations,
	susFactorBlocks,
	onReviewEscalation,
	onApproveEscalation,
	onAbortEscalation,
	onAllowSusFactorBlock,
	onDismissSusFactorBlock,
	webDesktopOverride,
}: CueSafetyAttentionProps) {
	const { expanded: expandedQuarantines, toggle: toggleQuarantine } = useExpandableSet();
	const [reviewingBlock, setReviewingBlock] = useState<CueSusFactorBlock | null>(null);
	const { busyKey, actionError, setActionError, runAction } = useCueSafetyAction();

	const webDesktop = webDesktopOverride ?? isWebDesktop();
	const escalationGroups = useMemo(() => groupPendingCueEscalations(escalations), [escalations]);
	const quarantineGroups = useMemo(
		() => groupOpenQuarantines(susFactorBlocks, nowMs),
		[susFactorBlocks, nowMs]
	);

	const total = escalationGroups.length + quarantineGroups.length;
	if (total === 0 && !actionError && !reviewingBlock) return null;

	const buttonClass = isCoarsePointer()
		? 'min-h-[44px] px-3 py-2 text-xs whitespace-nowrap'
		: 'px-2.5 py-1 text-xs whitespace-nowrap';
	const primaryButton = `${buttonClass} inline-flex items-center gap-1 rounded font-semibold transition-colors hover:opacity-90 disabled:opacity-45 cursor-pointer`;
	const secondaryButton = `${buttonClass} inline-flex items-center gap-1 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-45 cursor-pointer`;
	const secondaryStyle = {
		backgroundColor: theme.colors.bgMain,
		borderColor: theme.colors.border,
		color: theme.colors.textMain,
	};

	const handleAllowJob = ({ key, escalations: [newest] }: CueEscalationGroup) =>
		void runAction(`allow:${key}`, 'Could not allow this job', () =>
			onApproveEscalation({
				escalationId: newest.escalationId,
				correlationToken: newest.correlationToken,
				scope: 'subscription',
				reason: 'Allowed full access from the Cue Dashboard',
			})
		);

	const handleKeepBlocked = (group: CueEscalationGroup) =>
		void runAction(`keep-blocked:${group.key}`, 'Could not stop the held run', async () => {
			for (const escalation of group.escalations) {
				await onAbortEscalation({
					escalationId: escalation.escalationId,
					correlationToken: escalation.correlationToken,
					reason: 'Kept blocked from the Cue Dashboard',
				});
			}
		});

	const handleDismissQuarantine = (key: string, blocks: CueSusFactorBlock[]) => {
		if (webDesktop) return;
		const failureMessage = 'Could not dismiss the held text';
		void runAction(key, failureMessage, async () => {
			for (const block of blocks) {
				const result = await onDismissSusFactorBlock({
					subscriptionId: block.subscriptionId,
					contentHash: block.contentHash,
					reason: 'Dismissed from the Cue Dashboard',
				});
				if (!result.ok) throw new Error(result.error ?? failureMessage);
			}
		});
	};

	return (
		<section className="space-y-2.5 select-text" aria-label="Waiting for you">
			{total > 0 && (
				<h3
					className="text-xs font-bold uppercase tracking-wider"
					style={{ color: theme.colors.textDim }}
				>
					Waiting for you ({total})
				</h3>
			)}

			{actionError && (
				<CueStatusBanner
					theme={theme}
					tone="error"
					role="alert"
					testId="cue-safety-action-error"
					action={
						<button
							type="button"
							onClick={() => setActionError(null)}
							className="underline cursor-pointer"
						>
							Dismiss
						</button>
					}
				>
					{actionError}
				</CueStatusBanner>
			)}

			<div className="space-y-2" data-testid="cue-safety-attention-list">
				{escalationGroups.map((group) => {
					const [escalation] = group.escalations;
					const { violation } = escalation;
					const runs = group.escalations.length;
					const isAllowing = busyKey === `allow:${group.key}`;
					const isBlocking = busyKey === `keep-blocked:${group.key}`;
					const cliCommand = violation.remediation.cliCommand;
					// The web client may not grant an elevated approval.
					const cannotAllow = webDesktop && escalation.tier >= 2;
					return (
						<div
							key={group.key}
							className="rounded-lg border px-3.5 py-3 space-y-2"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: theme.colors.border,
							}}
							data-testid={`cue-safety-escalation-${escalation.escalationId}`}
						>
							<div className="flex flex-wrap items-center justify-between gap-2">
								<span className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
									{group.coversJob ? (
										<>&ldquo;{escalation.subscriptionName}&rdquo; needs full access</>
									) : (
										<>&ldquo;{escalation.subscriptionName}&rdquo; holds a delivery</>
									)}
								</span>
								<span className="text-2xs shrink-0" style={{ color: theme.colors.textDim }}>
									{runs > 1 ? `${runs} runs wait, newest ` : 'Held '}
									{formatRelativeTime(escalation.createdAt)}
								</span>
							</div>

							<div className="space-y-1">
								<CueSafetyCardLine theme={theme} label="Why">
									{violation.message}
								</CueSafetyCardLine>
								{group.coversJob ? (
									<CueSafetyCardLine theme={theme} label="If you allow it">
										This job runs without permission prompts from now on. Cue asks again only when
										its trigger or access changes.
									</CueSafetyCardLine>
								) : (
									violation.blastRadius.summary && (
										<CueSafetyCardLine theme={theme} label="If you allow it">
											{violation.blastRadius.summary}
										</CueSafetyCardLine>
									)
								)}
							</div>

							<div className="flex flex-wrap items-center gap-1.5 pt-0.5 select-none">
								{cannotAllow ? (
									cliCommand && <CopyCliButton command={cliCommand} theme={theme} />
								) : (
									<button
										type="button"
										disabled={busyKey !== null || violation.enterpriseLocked}
										onClick={() =>
											group.coversJob
												? handleAllowJob(group)
												: onReviewEscalation(escalation.escalationId)
										}
										className={primaryButton}
										style={{
											backgroundColor: theme.colors.accent,
											color: theme.colors.accentForeground,
										}}
										data-testid={`cue-safety-review-${escalation.escalationId}`}
									>
										{isAllowing && <Spinner size={12} decorative />}
										{group.coversJob ? 'Allow This Job' : 'Review & Allow...'}
									</button>
								)}
								<button
									type="button"
									disabled={busyKey !== null}
									onClick={() => handleKeepBlocked(group)}
									className={secondaryButton}
									style={secondaryStyle}
									title="Drop what is held. Nothing runs."
									data-testid={`cue-safety-keep-blocked-${escalation.escalationId}`}
								>
									{isBlocking ? (
										<Spinner size={12} decorative />
									) : (
										<Square className="w-3 h-3" aria-hidden="true" />
									)}
									Keep Blocked
								</button>
							</div>
						</div>
					);
				})}

				{quarantineGroups.map((group) => (
					<CueQuarantineCard
						key={group.key}
						theme={theme}
						group={group}
						why={describeQuarantine(leadQuarantineBlock(group))}
						expanded={expandedQuarantines.has(group.key)}
						onToggleExpanded={() => toggleQuarantine(group.key)}
						webDesktop={webDesktop}
						buttonClass={buttonClass}
						busyKey={busyKey}
						allowCommand={quarantineAllowCommand}
						onAllow={setReviewingBlock}
						onDismiss={handleDismissQuarantine}
					/>
				))}
			</div>

			{reviewingBlock && (
				<CuePolicyRiskModal
					theme={theme}
					violations={[buildQuarantineViolation(reviewingBlock)]}
					targetLabel={`${reviewingBlock.subscriptionName} · ${reviewingBlock.itemRef}`}
					susFactor={{
						screenLabel:
							reviewingBlock.detector === 'susfactor' ? 'SusFactor score' : 'Local screen score',
						score: reviewingBlock.score,
						threshold: reviewingBlock.threshold,
						detectorSource: reviewingBlock.eventType,
						snippet: revealHiddenCharacters(quarantineText(readQuarantineDetails(reviewingBlock)))
							.text,
					}}
					webDesktopOverride={webDesktopOverride}
					onConfirm={async (requests) => {
						const result = await onAllowSusFactorBlock({
							subscriptionId: reviewingBlock.subscriptionId,
							contentHash: reviewingBlock.contentHash,
							reason: requests[0]?.reason ?? 'Allowed once from the Cue Dashboard',
							dispatch: true,
						});
						// The modal shows a thrown message; closing on a refusal would hide it.
						if (!result.ok) throw new Error(result.error ?? 'The event could not be allowed.');
						setReviewingBlock(null);
					}}
					onClose={() => setReviewingBlock(null)}
				/>
			)}
		</section>
	);
}

export const CueSafetyAttention = memo(CueSafetyAttentionInner);
