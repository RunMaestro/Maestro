/** Why a question is high risk and what it would do, in plain words. PURE. */

import { highRiskEvidence } from '../../../shared/pianola/pianola-risk';

/** First match wins, so the worse reading of a phrase comes before the milder one. */
const CONSEQUENCES: readonly [RegExp, string][] = [
	[
		/push\b[^\n]*(?:--force|\s-f\b)|force[-\s]?push/i,
		'A force push replaces what is on the remote. Commits that exist only there are lost.',
	],
	[/\bpush\b/i, 'A push publishes the commits to everyone who uses that remote.'],
	[
		/\brm\s+-rf|\bdelet|\bdrop\b|\bwip|truncat|purg|destroy|reset\s+--hard|prune|uninstall|mkfs|format/i,
		'What it removes may not come back.',
	],
	[/\bmerge\b|rebas|revert/i, 'It changes a history that others may already use.'],
	[/deploy|publish|releas|production|\bprod\b|\bship\b/i, 'It goes live for other people.'],
	[/payment|charg|invoic|billing|refund/i, 'It can move money.'],
	[/\b(?:e-?mail|send|slack|dm)\b/i, 'It reaches other people and cannot be taken back.'],
	[
		/secret|passw|passphrase|credential|token|api[-\s]?key|private\s+key|auth|permission|rbac|\.env|chmod|chown/i,
		'It touches secrets or who has access.',
	],
	[/shutdown|reboot|poweroff|halt|kill|systemctl/i, 'It stops something that is running.'],
];

export function explainHighRisk(text: string): string {
	const mention = highRiskEvidence(text);
	if (!mention)
		return 'High risk, because of something earlier in this turn. These always come to you.';
	const line = text.split('\n').find((entry) => entry.includes(mention)) ?? mention;
	// "push" in "git push" only turns into a force push further along the line.
	const consequence = CONSEQUENCES.find(([pattern]) =>
		pattern.test(/push/i.test(mention) ? line : mention)
	)?.[1];
	return `High risk: it mentions "${mention}". ${consequence ? `${consequence} ` : ''}These always come to you.`;
}
