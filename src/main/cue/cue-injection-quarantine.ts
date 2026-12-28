/**
 * Where the events the prompt-injection screen stopped wait for the user.
 *
 * The dispatch service (`cue-dispatch-service.ts`) decides that an event does
 * not run; this module keeps the event and answers, for the same text later,
 * what the user decided about it. The rows live beside SusFactor's in
 * `cue_susfactor_blocks`, so Dashboard > Waiting for you and
 * `maestro-cli cue quarantine` list, allow and dismiss both the same way, with
 * the same waiver receipts and audit entries.
 *
 * Every row is bound to {@link hashInjectionTargets}, the hash of the exact
 * text the screen read. A decision covers that text and nothing else: edit one
 * character of the issue and it is a new event that is screened again.
 */

import * as crypto from 'crypto';
import {
	formatCueInjectionScore,
	type CueInjectionRecord,
	type CueInjectionTarget,
} from '../../shared/cue/injection-screen';
import { describeCueEventItem } from '../../shared/cue/outside-text';
import type { CueEvent } from './cue-types';
import {
	dismissSusFactorBlock,
	getSusFactorBlock,
	isCueDbReady,
	recordSusFactorBlock,
} from './cue-db';
import { verifyAndConsumeSusFactorBypassWaiver } from './cue-susfactor';

/** The text of one event, on one subscription. */
export interface CueInjectionQuarantineRef {
	sessionId: string;
	subscriptionName: string;
	contentHash: string;
}

export interface CueInjectionQuarantine {
	/**
	 * What the user already decided about this text: `allowed` uses up the one
	 * run they granted, `stopped` means it must not run and they already know.
	 * Null means the text has to be screened, which includes text that was only
	 * held: the screen may be able to run now.
	 */
	decide(
		ref: CueInjectionQuarantineRef
	): Promise<{ verdict: 'allowed' } | { verdict: 'stopped'; record: CueInjectionRecord } | null>;
	/** Keep an event that did not run. */
	add(ref: CueInjectionQuarantineRef, event: CueEvent, record: CueInjectionRecord): void;
	/** The text was screened clean, so an earlier hold on it is settled. */
	settle(ref: CueInjectionQuarantineRef): void;
}

/** The hash a decision is bound to: each piece the screen reads, in order. */
export function hashInjectionTargets(targets: readonly CueInjectionTarget[]): string {
	return crypto
		.createHash('sha256')
		.update(JSON.stringify(targets.map(({ variable, text }) => [variable, text])))
		.digest('hex');
}

function subscriptionIdOf(ref: CueInjectionQuarantineRef): string {
	return `${ref.sessionId}:${ref.subscriptionName}`;
}

/** The quarantine kept in `cue.db`. */
export function createCueInjectionQuarantine(): CueInjectionQuarantine {
	return {
		async decide(ref) {
			const prior = getSusFactorBlock(subscriptionIdOf(ref), ref.contentHash);
			if (!prior) return null;
			if (prior.allowed) {
				const waiver = await verifyAndConsumeSusFactorBypassWaiver(ref);
				return waiver.allowed ? { verdict: 'allowed' } : null;
			}
			if (!prior.dismissed && prior.outcome === 'held') return null;
			// The first decision's own words: they hold the score and any second opinion.
			const why =
				prior.reason ??
				(prior.score === null
					? ''
					: `It scored ${formatCueInjectionScore(prior.score)} (threshold ${formatCueInjectionScore(prior.threshold)}).`);
			return {
				verdict: 'stopped',
				record: {
					outcome: prior.outcome,
					reason: prior.dismissed
						? `You dismissed an event with this exact text, so it did not run. ${why}`.trim()
						: `An event with this exact text already waits for your decision on the Cue Dashboard. ${why}`.trim(),
					...(prior.score === null ? {} : { score: prior.score }),
					threshold: prior.threshold,
				},
			};
		},
		add(ref, event, record) {
			const { itemRef, url } = describeCueEventItem(event, ref.subscriptionName);
			recordSusFactorBlock(
				{
					detector: 'injection-screen',
					outcome: record.outcome === 'held' ? 'held' : 'blocked',
					reason: record.reason,
					contentHash: ref.contentHash,
					subscriptionId: subscriptionIdOf(ref),
					sessionId: ref.sessionId,
					subscriptionName: ref.subscriptionName,
					eventType: event.type,
					itemRef,
					url,
					score: record.score ?? null,
					threshold: record.threshold ?? 0,
					eventJson: JSON.stringify(event),
					blockedAt: Date.now(),
				},
				{ reopen: true }
			);
		},
		settle(ref) {
			if (!isCueDbReady()) return;
			const prior = getSusFactorBlock(subscriptionIdOf(ref), ref.contentHash);
			if (!prior || prior.outcome !== 'held' || prior.allowed || prior.dismissed) return;
			dismissSusFactorBlock(subscriptionIdOf(ref), ref.contentHash, {
				dismissedBy: 'injection-screen',
			});
		},
	};
}
