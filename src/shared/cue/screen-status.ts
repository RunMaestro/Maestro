/**
 * Which check screens outside text (a GitHub item, a webhook body) before Cue
 * hands it to a run, and whether that check can answer now.
 *
 * Every surface that names the screen (the Safety tab, its header pill, the
 * runtime banner, `maestro-cli cue quarantine status`) reads this one record,
 * so none of them warns about a check that is switched off. The reader is
 * main-process only (`src/main/cue/cue-screen-status.ts`). Pure.
 */

import type { CueInjectionScreenMode } from './injection-screen';
import type { CueSusFactorFailMode } from './policy-contracts';

export interface CueInjectionScreenStatus {
	/**
	 * - `ready`       - an outside event is scored before it runs.
	 * - `off`         - no source is assigned and no classifier is installed, so
	 *                   an outside event runs unscreened.
	 * - `unavailable` - a source is assigned and cannot answer, so an outside
	 *                   event is held for the user.
	 */
	state: 'ready' | 'off' | 'unavailable';
	/** One sentence: what scores the text, or what is missing. */
	detail: string;
	/** What to do about it. Present for `off` and `unavailable`. */
	suggestedAction?: string;
}

export interface CueSusFactorStatus {
	/** Agents whose cue.yaml sets `susfactor_enabled: true`. */
	enabledAgents: number;
	/** The organization policy requires it, whatever cue.yaml says. */
	required: boolean;
	/** What happens when SusFactor gives no verdict. */
	failMode: CueSusFactorFailMode;
}

export interface CueScreenStatus {
	injection: CueInjectionScreenStatus;
	susFactor: CueSusFactorStatus;
}

/** Whether any outside event goes through SusFactor at all. */
export function isSusFactorInForce(status: CueScreenStatus | null | undefined): boolean {
	return !!status && (status.susFactor.required || status.susFactor.enabledAgents > 0);
}

/**
 * Whether to warn that SusFactor lets an event through with no verdict. Never
 * true while SusFactor is off, and never before the status has loaded.
 */
export function isSusFactorFailOpen(status: CueScreenStatus | null | undefined): boolean {
	return isSusFactorInForce(status) && status?.susFactor.failMode === 'open';
}

/**
 * What happens to one subscription's events until its screen can run: the
 * policy of `resolveCueInjectionDecision`, in one sentence. `outside` says
 * whether they come from GitHub or a webhook.
 */
export function describeCueScreenGap(
	mode: CueInjectionScreenMode,
	state: CueInjectionScreenStatus['state'],
	outside: boolean
): string {
	if (mode === 'auto' && state === 'off') return 'Until then, nothing is screened.';
	if (outside) return 'Until then, events are held for you in Cue > Safety.';
	return mode === 'on'
		? 'Until then, a command is held for you and a prompt starts unscreened with a warning.'
		: 'Until then, a command that uses this text is held for you.';
}

export interface CueScreenSummary {
	/** A few words: what happens to an outside event now. */
	value: string;
	/** One or two sentences: which checks are in force. */
	note: string;
	/** `warning` when an outside event runs with no local screen. */
	tone: 'ok' | 'warning';
}

/** The screen in force, in the words the Safety tab and the CLI both use. */
export function summarizeCueScreen(status: CueScreenStatus | null | undefined): CueScreenSummary {
	if (!status) return { value: 'Checking', note: 'Reading the screen in force.', tone: 'ok' };
	const { injection } = status;
	const parts = [injection.detail];
	if (injection.suggestedAction) parts.push(injection.suggestedAction);
	if (isSusFactorInForce(status)) {
		parts.push(
			`SusFactor also runs${status.susFactor.required ? ' (required by your organization)' : ''}; with no verdict: ${status.susFactor.failMode}.`
		);
	}
	return {
		value: { ready: 'Screened', off: 'Not screened', unavailable: 'Held for you' }[injection.state],
		note: parts.join(' '),
		tone: injection.state === 'off' ? 'warning' : 'ok',
	};
}
