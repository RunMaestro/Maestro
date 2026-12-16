/**
 * Claude cyber-safeguard refusals and the account's Cyber Verification
 * Program (CVP) status, as the API reports them.
 *
 * There is no client-side CVP switch: Claude Code 2.1.347 has no env var,
 * flag, or setting for it, and its `cyber-verification-status-2026-10-26` beta
 * header only asks the API to REPORT the status. CVP is a grant on the
 * Anthropic account. What the API does give is the status on every refusal:
 * an assistant message with `stop_reason: "refusal"` and
 *
 *   stop_details: { type: "refusal", category: "cyber", explanation: "...",
 *                   cyber_verification: { type, tier?, reason? } }
 *
 * (shape taken from 245 recorded refusals in local Claude transcripts,
 * 2026-12-15, all `{ type: "inactive" }`). Claude Code documents that an
 * absent status, or `inactive` with no reason, means UNKNOWN, not "no access",
 * so the wording here never claims the account lacks a grant.
 *
 * Pure and dependency-free.
 */

export const CLAUDE_CVP_APPLY_URL =
	'https://support.claude.com/en/articles/14604842-cyber-verification-program';

export interface ClaudeCyberVerification {
	type: string;
	tier?: string;
	reason?: string;
}

export interface ClaudeCyberRefusal {
	/** The API message id, so one refusal is reported once. */
	messageId?: string;
	model?: string;
	/** The API's own explanation text, when present. */
	explanation?: string;
	verification?: ClaudeCyberVerification;
}

function str(value: unknown): string | undefined {
	return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * The cyber refusal carried by a raw Claude stream-json / transcript event,
 * or `null`. Only `category: "cyber"` refusals count; other refusals are not
 * about CVP.
 */
export function parseClaudeCyberRefusal(raw: unknown): ClaudeCyberRefusal | null {
	const event = raw as { type?: unknown; message?: unknown } | null;
	if (!event || event.type !== 'assistant') return null;
	const message = event.message as {
		id?: unknown;
		model?: unknown;
		stop_reason?: unknown;
		stop_details?: unknown;
	} | null;
	if (!message || message.stop_reason !== 'refusal') return null;
	const details = message.stop_details as {
		category?: unknown;
		explanation?: unknown;
		cyber_verification?: unknown;
	} | null;
	if (!details || details.category !== 'cyber') return null;
	const cv = details.cyber_verification as {
		type?: unknown;
		tier?: unknown;
		reason?: unknown;
	} | null;
	const cvType = str(cv?.type);
	return {
		messageId: str(message.id),
		model: str(message.model),
		explanation: str(details.explanation),
		...(cvType
			? {
					verification: {
						type: cvType,
						...(str(cv?.tier) ? { tier: str(cv?.tier) } : {}),
						...(str(cv?.reason) ? { reason: str(cv?.reason) } : {}),
					},
				}
			: {}),
	};
}

/** The account's CVP status in plain words, never a raw API value. */
export function describeClaudeCyberVerification(
	verification: ClaudeCyberVerification | undefined
): string {
	if (!verification || (verification.type === 'inactive' && !verification.reason)) {
		return 'The API did not report an active Cyber Verification Program grant for the account this agent runs as.';
	}
	if (verification.type === 'inactive') {
		return 'The API reports the Cyber Verification Program as not active for the account this agent runs as.';
	}
	return verification.tier
		? `The account this agent runs as has a Cyber Verification Program grant (${verification.tier}), and this request fell outside what it covers.`
		: 'The account this agent runs as has a Cyber Verification Program status, and this request fell outside what it covers.';
}

/** The notice shown in the chat when a turn ends in a cyber refusal. */
export function describeClaudeCyberRefusal(refusal: ClaudeCyberRefusal): string {
	const who = refusal.model ? `Claude (${refusal.model})` : 'Claude';
	const explanation =
		refusal.explanation ??
		`For authorized security work, the account can apply for the Cyber Verification Program: ${CLAUDE_CVP_APPLY_URL}`;
	return `${who} stopped this turn: its cyber safeguards refused the request. ${describeClaudeCyberVerification(refusal.verification)} ${explanation}`;
}
