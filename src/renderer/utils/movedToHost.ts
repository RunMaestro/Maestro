/**
 * What a move to a host means for the person who made it: the words the Move to Host window's
 * success page (`MoveToHostDone`) and the automatic-move toast share. Cue is named only while its
 * Encore Feature is on.
 */

import type { LiftResult } from '../../shared/maestro-lib/agents/lift-run';
import type { DesktopHostStatusAnswer } from '../../main/federation/host-status';

/** One thing hosting gives the agent. */
export interface HostedBenefit {
	id: 'survives-sleep' | 'automation' | 'shared';
	title: string;
	detail: string;
}

/** Whether the host outlives this machine's SSH session, as the remote itself reports it. */
export type HostStayUp =
	| { state: 'checking' }
	| { state: 'yes' }
	/** Lingering is off there: the host may stop at logout. `fix` is the command to run on it. */
	| { state: 'no'; fix?: string }
	/** The check itself failed, so nothing is promised. */
	| { state: 'unknown'; error: string };

/** Read the host check's answer. Only the remote's own lingering warning says `no`. */
export function hostStayUpFrom(answer: DesktopHostStatusAnswer): HostStayUp {
	if (!answer.ok) return { state: 'unknown', error: answer.error };
	if (answer.report.linger === false) return { state: 'no', fix: answer.report.lingerFix };
	return { state: 'yes' };
}

/** What hosting gives the agent, most useful first. */
export function hostedBenefits(remoteName: string, cueOn: boolean): HostedBenefit[] {
	return [
		{
			id: 'survives-sleep',
			title: 'Close your laptop. It keeps working.',
			detail: 'A running turn no longer stops when this machine sleeps or drops off the network.',
		},
		{
			id: 'automation',
			title: cueOn
				? 'The queue, Auto Run, and Cue run there too'
				: 'The queue and Auto Run run there too',
			detail: 'Line up work, leave, and read the results when you come back.',
		},
		{
			id: 'shared',
			title: 'Use it from more than one machine',
			detail: `Every Maestro connected to ${remoteName} sees the same tabs and transcripts.`,
		},
	];
}

function plural(count: number, one: string): string {
	return `${count} ${one}${count === 1 ? '' : 's'}`;
}

/** What went with the agent, in one sentence, or undefined when nothing did. */
export function movedWithAgentText(result: LiftResult): string | undefined {
	const parts: string[] = [];
	if (result.plan.tabs.length > 0) parts.push(plural(result.plan.tabs.length, 'tab'));
	if (result.queued) parts.push(plural(result.queued, 'queued message'));
	return parts.length > 0 ? `${parts.join(' and ')} moved with it.` : undefined;
}

/** The benefit in one line, for a toast. `staysUp` false: the host may stop, so promise nothing. */
export function movedToHostToastText(remoteName: string, staysUp = true): string {
	const where = `It runs on ${remoteName} now.`;
	return staysUp
		? `${where} Close your laptop and it keeps working. Use it from the Left Bar as before.`
		: `${where} Use it from the Left Bar as before.`;
}
