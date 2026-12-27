/**
 * CueSafetyAttention - the Safety tab's "Needs a decision" list.
 *
 * One card per open item, each written as: what happened, why, what your
 * options are. Three kinds of item land here:
 * - a parked run (runtime escalation): Review & Allow in the escalation drawer,
 *   or keep it blocked right from the card;
 * - a text the prompt-injection screen blocked, or held because nothing could
 *   score it, with every automation it was held back from: allow it once, or
 *   dismiss it (`CueQuarantineCard`);
 * - the SusFactor fail-open posture (only while SusFactor is in force): switch
 *   it off, or accept the risk.
 */

import { memo, useState } from 'react';
import { AlertTriangle, ShieldCheck, Square } from 'lucide-react';
import type {
	CuePendingEscalationSummary,
	CuePolicyViolation,
} from '../../../../shared/cue/policy-contracts';
import { getCuePolicyRule } from '../../../../shared/cue/policy-registry';
import type { CueSusFactorBlock } from '../../../../main/cue/cue-db';
import type { CueSusFactorActionResult } from '../../../../main/cue/policy/cue-policy-runtime';
import type { CueSusFactorAllowRequest } from '../../../../main/preload/cuePolicy';
import { formatRelativeTime } from '../../../../shared/formatters';
import type { Theme } from '../../../types';
import {
	leadQuarantineBlock,
	quarantineText,
	readQuarantineDetails,
	type CueQuarantineGroup,
} from '../../../utils/cueQuarantine';
import { revealHiddenCharacters } from '../../../../shared/stringUtils';
import { Spinner } from '../../ui/Spinner';
import { CuePolicyRiskModal } from '../policy/CuePolicyRiskModal';
import { formatRemainingTtl, formatSusFactorScore } from '../policy/policyUiHelpers';
import { CuePolicyTierBadge, getPolicyTierMeta, useExpandableSet } from '../shared';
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
	webDesktop: boolean;
	/** Min-height / padding classes for a button, sized for the pointer in use. */
	buttonClass: string;
	/** Pending escalations, most severe first. */
	escalations: CuePendingEscalationSummary[];
	/** Quarantined texts with a delivery that is neither allowed nor dismissed. */
	quarantineGroups: CueQuarantineGroup[];
	/** True while the fail-open warning is open (active and not accepted). */
	showFailOpen: boolean;
	/** Key of the action in flight, shared with the rest of the tab. */
	busyKey: string | null;
	onReviewEscalation: (escalationId: string) => void;
	onKeepEscalationBlocked: (escalation: CuePendingEscalationSummary) => void;
	onAllowSusFactorBlock: (input: CueSusFactorAllowRequest) => Promise<CueSusFactorActionResult>;
	/** Dismiss these blocks as one action, reported busy under `busyKey`. */
	onDismissQuarantine: (busyKey: string, blocks: CueSusFactorBlock[]) => void;
	onSwitchToBalanced: () => void;
	onAcceptFailOpen: () => void;
	webDesktopOverride?: boolean;
}

function CueSafetyAttentionInner({
	theme,
	nowMs,
	webDesktop,
	buttonClass,
	escalations,
	quarantineGroups,
	showFailOpen,
	busyKey,
	onReviewEscalation,
	onKeepEscalationBlocked,
	onAllowSusFactorBlock,
	onDismissQuarantine,
	onSwitchToBalanced,
	onAcceptFailOpen,
	webDesktopOverride,
}: CueSafetyAttentionProps) {
	const { expanded: expandedQuarantines, toggle: toggleQuarantine } = useExpandableSet();
	const [reviewingBlock, setReviewingBlock] = useState<CueSusFactorBlock | null>(null);

	const total = escalations.length + quarantineGroups.length + (showFailOpen ? 1 : 0);
	const primaryButton = `${buttonClass} inline-flex items-center gap-1 rounded font-semibold transition-colors hover:opacity-90 disabled:opacity-45 cursor-pointer`;
	const secondaryButton = `${buttonClass} inline-flex items-center gap-1 rounded border font-medium transition-colors hover:opacity-90 disabled:opacity-45 cursor-pointer`;
	const secondaryStyle = {
		backgroundColor: theme.colors.bgMain,
		borderColor: theme.colors.border,
		color: theme.colors.textMain,
	};

	return (
		<section className="space-y-2.5" aria-label="Needs a decision">
			<h3
				className="text-xs font-bold uppercase tracking-wider"
				style={{ color: theme.colors.textDim }}
			>
				Needs a decision ({total})
			</h3>

			{total === 0 ? (
				<div
					className="rounded-lg border px-4 py-3.5 flex items-center gap-2.5 text-xs"
					style={{
						backgroundColor: `${theme.colors.success}10`,
						borderColor: `${theme.colors.success}40`,
						color: theme.colors.textMain,
					}}
					data-testid="cue-safety-all-clear"
				>
					<ShieldCheck className="w-4 h-4 shrink-0" style={{ color: theme.colors.success }} />
					<span>All clear. Nothing is paused, quarantined, or waiting on you.</span>
				</div>
			) : (
				<div className="space-y-2" data-testid="cue-safety-attention-list">
					{escalations.map((escalation) => {
						const tierColor = getPolicyTierMeta(escalation.tier, theme, {
							tier1Color: 'accent',
						}).color;
						const { violation } = escalation;
						const isBlocking = busyKey === `keep-blocked:${escalation.escalationId}`;
						return (
							<div
								key={escalation.escalationId}
								className="rounded-lg border px-3.5 py-3 space-y-2"
								style={{
									backgroundColor: theme.colors.bgActivity,
									borderColor: `${tierColor}60`,
								}}
								data-testid={`cue-safety-escalation-${escalation.escalationId}`}
							>
								<div className="flex flex-wrap items-center justify-between gap-2">
									<div className="flex flex-wrap items-center gap-2 min-w-0">
										<CuePolicyTierBadge tier={escalation.tier} theme={theme} tier1Color="accent" />
										<span
											className="text-sm font-semibold"
											style={{ color: theme.colors.textMain }}
										>
											&ldquo;{escalation.subscriptionName}&rdquo; is paused
										</span>
										{escalation.pipelineName && (
											<span className="text-xs" style={{ color: theme.colors.textDim }}>
												in {escalation.pipelineName}
											</span>
										)}
									</div>
									<span
										className="text-2xs tabular-nums shrink-0"
										style={{ color: theme.colors.textDim }}
										title="A paused run that gets no decision is stopped when this runs out"
									>
										Paused {formatRelativeTime(escalation.createdAt)} · stops on its own in{' '}
										{formatRemainingTtl(escalation.expiresAt, nowMs)}
									</span>
								</div>

								<div className="space-y-1">
									<CueSafetyCardLine theme={theme} label="Why">
										{violation.message}
									</CueSafetyCardLine>
									{violation.blastRadius.summary && (
										<CueSafetyCardLine theme={theme} label="If you allow it">
											{violation.blastRadius.summary}
										</CueSafetyCardLine>
									)}
									{violation.remediation.summary && (
										<CueSafetyCardLine theme={theme} label="Safer option">
											{violation.remediation.summary}
										</CueSafetyCardLine>
									)}
								</div>

								<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
									<div className="flex flex-wrap items-center gap-1.5 select-none">
										<button
											type="button"
											disabled={busyKey !== null}
											onClick={() => onReviewEscalation(escalation.escalationId)}
											className={primaryButton}
											style={{
												backgroundColor: theme.colors.accent,
												color: theme.colors.accentForeground,
											}}
											data-testid={`cue-safety-review-${escalation.escalationId}`}
										>
											Review &amp; Allow...
										</button>
										<button
											type="button"
											disabled={busyKey !== null}
											onClick={() => onKeepEscalationBlocked(escalation)}
											className={secondaryButton}
											style={secondaryStyle}
											title="Stop this paused run. Nothing is dispatched."
											data-testid={`cue-safety-keep-blocked-${escalation.escalationId}`}
										>
											{isBlocking ? (
												<Spinner size={12} decorative />
											) : (
												<Square className="w-3 h-3" aria-hidden="true" />
											)}
											{escalation.tier === 1 ? 'Stop' : 'Keep Blocked'}
										</button>
									</div>
									<span className="text-2xs" style={{ color: theme.colors.textDim }}>
										Rule: {cuePolicyTitle(escalation.policyId)}{' '}
										<span className="font-mono">({escalation.policyId})</span>
									</span>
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
							onDismiss={onDismissQuarantine}
						/>
					))}

					{showFailOpen && (
						<div
							role="alert"
							className="rounded-lg border px-3.5 py-3 space-y-2"
							style={{
								backgroundColor: theme.colors.bgActivity,
								borderColor: `${theme.colors.error}60`,
							}}
							data-testid="cue-safety-failopen-card"
						>
							<div className="flex flex-wrap items-center gap-2">
								<span
									className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-2xs font-bold shrink-0"
									style={{
										backgroundColor: `${theme.colors.error}18`,
										color: theme.colors.error,
									}}
								>
									<AlertTriangle className="w-3 h-3" aria-hidden="true" />
									FAIL-OPEN
								</span>
								<span className="text-sm font-semibold" style={{ color: theme.colors.textMain }}>
									External events run without a SusFactor verdict
								</span>
							</div>
							<CueSafetyCardLine theme={theme} label="Why">
								Your preset lets an external trigger (a pull request, an issue, a webhook) run when
								SusFactor cannot answer.
							</CueSafetyCardLine>
							<CueSafetyCardLine theme={theme} label="Safer option">
								Balanced pauses those events and asks you instead.
							</CueSafetyCardLine>
							{!webDesktop && (
								<div className="flex flex-wrap items-center gap-1.5 select-none">
									<button
										type="button"
										disabled={busyKey !== null}
										onClick={onSwitchToBalanced}
										className={primaryButton}
										style={{
											backgroundColor: theme.colors.accent,
											color: theme.colors.accentForeground,
										}}
										data-testid="cue-safety-failopen-switch"
									>
										Switch to Balanced
									</button>
									<button
										type="button"
										onClick={onAcceptFailOpen}
										className={secondaryButton}
										style={secondaryStyle}
										title="Keep fail-open and stop warning about it"
										data-testid="cue-safety-failopen-accept"
									>
										Accept Risk
									</button>
								</div>
							)}
						</div>
					)}
				</div>
			)}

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
							reason: requests[0]?.reason ?? 'Allowed once from Cue Safety Quarantine',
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
