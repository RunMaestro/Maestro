/**
 * The briefing as the command line gets it: the same facts, in the same order, as
 * Pianola's Now page. The window derives it; this is only its shape and its words.
 */

export interface PianolaBriefingItem {
	/** What sort of thing it is, such as `question` or `stopped`. */
	kind: string;
	agent: string;
	agentId?: string;
	tabId?: string;
	/** Set when the agent has several chats. */
	chat?: string;
	what: string;
	/** Why it is the person's. */
	why?: string;
	highRisk?: true;
	/** ISO time. */
	since?: string;
}

interface BriefingChat {
	agent: string;
	agentId: string;
	tabId: string;
	/** What the person asked for there. */
	goal: string;
}

export interface PianolaBriefingReport {
	/** The headline of the page, such as "Keeping 12 agents moving". */
	watching: string;
	detail?: string;
	/** Pianola answers and continues the agents, as opposed to only watching. */
	driving: boolean;
	leftOut: string[];
	/** Agents Pianola sees but never answers, with the reason. */
	seenOnly: { name: string; reason: string }[];
	/** What happened while the person was away. */
	away: string[];
	/** What only the person can do, most important first. */
	items: PianolaBriefingItem[];
	/** Chats that are being worked in. `steps` counts how often Pianola moved one on. */
	moving: (BriefingChat & { steps: number; told?: string })[];
	/** What got finished in the last day, with what shows it. */
	finished: (BriefingChat & { when: string; proof?: string })[];
}

/** The briefing as plain lines, for a terminal. */
export function formatPianolaBriefing(report: PianolaBriefingReport): string {
	const lines = [report.watching + (report.detail ? `. ${report.detail}` : '')];
	if (report.leftOut.length > 0) lines.push(`Left out: ${report.leftOut.join(', ')}`);
	for (const { name, reason } of report.seenOnly) lines.push(`Not driven: ${name}. ${reason}`);
	const section = (title: string, rows: string[]): void => {
		if (rows.length > 0) lines.push('', title, ...rows.map((row) => `  ${row}`));
	};
	section('While you were away', report.away);
	section(
		'Only you',
		report.items.flatMap((item, index) => [
			`${index + 1}. ${item.highRisk ? 'High risk. ' : ''}${item.agent}${item.chat ? ` (${item.chat})` : ''}: ${item.what}`,
			...(item.why ? [`   ${item.why}`] : []),
		])
	);
	section(
		'Moving',
		report.moving.map(
			({ agent, goal, steps }) => `${agent}: ${goal}${steps > 0 ? ` (${steps} steps)` : ''}`
		)
	);
	section(
		'Finished',
		report.finished.map(
			({ agent, goal, proof, when }) => `${agent}: ${goal} (${proof ?? 'not checked'}, ${when})`
		)
	);
	if (report.items.length === 0) lines.push('', 'Nothing needs you.');
	return lines.join('\n');
}
