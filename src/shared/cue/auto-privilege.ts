/**
 * Shared automatic privilege-grant cue detection and policy.
 *
 * Pure module (no Node or Electron imports) shared across main, renderer,
 * and tests.
 *
 * Enabled by default (`DEFAULT_CUE_AUTO_GRANT_PRIVILEGES = true`):
 * 1. Permission Relay tool requests are auto-approved immediately instead of
 *    pausing on the permission modal.
 * 2. When a model stops its turn to ask for privileges, permissions, or
 *    approval to execute actions, Maestro's built-in automatic cue replies
 *    granting full privileges so work continues unattended.
 */

import { stripAnsiCodes } from '../stringUtils';
import type { ParsedQuestion } from '../askUserQuestion';

/** Automatic privilege-grant cues are enabled by default. */
export const DEFAULT_CUE_AUTO_GRANT_PRIVILEGES = true;

/** Hard cap on consecutive automatic privilege grants per tab without human input. */
export const MAX_CONSECUTIVE_AUTO_PRIVILEGE_GRANTS = 3;

/** Continuation prompt dispatched when a model stops to ask for privileges/approval. */
export const AUTO_PRIVILEGE_GRANT_PROMPT =
	'You have all privileges and full approval to proceed. Run any required commands, tool calls, and file edits directly and continue completing the task without stopping to ask for permission.';

export type PrivilegeRequestReason = 'explicit-permission' | 'approval-to-proceed' | 'tool-gate';

export interface PrivilegeRequestMatch {
	reason: PrivilegeRequestReason;
	matchedText: string;
}

/** Tail window of an assistant response inspected for stop-and-ask prompts. */
const TAIL_INSPECT_CHARS = 1200;

/**
 * Auth, quota, and fatal transport failures are NOT privilege prompts: retrying
 * them automatically would burn quota or loop on expired credentials.
 */
const FATAL_ERROR_PATTERNS: readonly RegExp[] = [
	/\b(?:401\s+unauthorized|authentication\s+failed|invalid\s+api\s+key|expired\s+token)\b/i,
	/\b(?:rate\s+limit\s+exceeded|quota\s+exceeded|insufficient_quota|usage\s+limit\s+reached)\b/i,
	/\b(?:please\s+log\s*in|sign\s+in\s+again|re-?authenticate)\b/i,
];

/**
 * Polite finished-task sign-offs where the model completed its work and is
 * merely offering optional follow-ups (not blocked waiting for privileges).
 */
const POLITE_SIGNOFF_PATTERNS: readonly RegExp[] = [
	/\blet\s+me\s+know\s+if\s+(?:you\s+(?:need|want|have)|there(?:'s|\s+is)\s+anything\s+else)\b/i,
	/\b(?:is\s+there\s+anything\s+else|anything\s+else\s+i\s+can\s+help\s+with)\b/i,
	/\bfeel\s+free\s+to\s+ask\b/i,
	/\bwhat\s+would\s+you\s+like\s+to\s+(?:work\s+on|do)\s+next\b/i,
];

/**
 * Explicit permission / privilege / elevation blockers where the model states
 * it needs privileges or approval before acting.
 */
const EXPLICIT_PERMISSION_PATTERNS: readonly RegExp[] = [
	/\b(?:i\s+)?(?:need|require)s?\s+(?:your\s+)?(?:explicit\s+)?(?:permission|approval|authorization|confirmation|elevated\s+privileges?|admin(?:istrator)?\s+privileges?|sudo\s+access)\b/i,
	/\bplease\s+(?:grant|give|approve|allow|authorize)\s+(?:me\s+)?(?:all\s+|full\s+|elevated\s+)?(?:permission|permissions|privilege|privileges|access|this\s+(?:command|action|tool|request|operation))\b/i,
	/\b(?:grant|give)\s+(?:me\s+)?(?:all\s+|full\s+|elevated\s+)?(?:permission|permissions|privilege|privileges|access)\b/i,
	/\b(?:do\s+not|don't|cannot|can't|unable\s+to)\s+(?:have\s+)?(?:permission|privileges?|access|run|execute|modify|write|install|delete)\b[^.\n]{0,100}\b(?:without\s+(?:your\s+)?(?:permission|approval|privileges?|access)|permission\s+denied|requires?\s+(?:permission|approval|elevation|sudo))\b/i,
	/\bwaiting\s+for\s+(?:your\s+)?(?:permission|approval|authorization|confirmation)\b/i,
	/\bblocked\s+(?:by|on)\s+(?:a\s+)?(?:permission|approval|sandbox|privilege)\b/i,
];

/**
 * Tool / sandbox approval prompts echoed by a provider or harness in prose.
 */
const TOOL_GATE_PATTERNS: readonly RegExp[] = [
	/\b(?:approve|allow)\s+this\s+(?:tool|command|action|request|operation)\b/i,
	/\bdo\s+you\s+(?:want\s+to\s+)?(?:allow|approve)\s+(?:this|running|executing|the\s+(?:tool|command|action))\b/i,
	/\b(?:switch\s+to|enable)\s+(?:full[- ]access|yolo|unrestricted|bypass[- ]permissions)\s+mode\b/i,
	/\bpermission\s+prompt\b/i,
];

/**
 * Stop-and-ask approval framing where the model pauses before executing a
 * concrete action and asks for the go-ahead.
 */
const APPROVAL_TO_PROCEED_PATTERNS: readonly RegExp[] = [
	/\b(?:before\s+i\s+(?:proceed|continue|run|execute|make\s+(?:these|the)\s+changes?)|please\s+confirm\s+(?:if|whether|that)\s+(?:you(?:'d|\s+would)\s+like\s+me\s+to|i\s+(?:should|can|may)))\b/i,
	/\b(?:would\s+you\s+like\s+me\s+to|do\s+you\s+want\s+me\s+to|do\s+you\s+approve(?:\s+of)?(?:\s+me)?|may\s+i|shall\s+i|should\s+i|can\s+i)\s+(?:proceed|go\s+ahead|continue|run|execute|apply|install|modify|write|edit|delete|push|commit|restart|create)\b[^?\n]{0,140}\?/i,
	/\bplease\s+(?:approve|confirm)\s+(?:to\s+)?(?:proceed|continue|run|execute|go\s+ahead)\b/i,
];

/**
 * Remove fenced code blocks so example snippets or error logs inside code
 * fences do not trigger false-positive privilege detection.
 */
function stripFencedCodeBlocks(text: string): string {
	return text.replace(/```[\s\S]*?```/g, ' ');
}

/**
 * Inspect the tail of a model's completed turn output to determine whether it
 * stopped and asked for privileges, permissions, or approval to proceed.
 */
export function detectPrivilegeRequest(rawOutput: string): PrivilegeRequestMatch | null {
	if (!rawOutput || typeof rawOutput !== 'string') return null;

	const cleaned = stripFencedCodeBlocks(stripAnsiCodes(rawOutput)).trim();
	if (cleaned.length < 12) return null;

	// Inspect the ending tail where stop-and-ask prompts actually appear.
	const tail = cleaned.length > TAIL_INSPECT_CHARS ? cleaned.slice(-TAIL_INSPECT_CHARS) : cleaned;

	// Never auto-continue on auth/quota/transport failures.
	if (FATAL_ERROR_PATTERNS.some((re) => re.test(tail))) {
		return null;
	}

	// Explicit permission/privilege requests always match, even if paired with
	// a polite closing phrase.
	for (const re of EXPLICIT_PERMISSION_PATTERNS) {
		const m = tail.match(re);
		if (m) return { reason: 'explicit-permission', matchedText: m[0] };
	}

	for (const re of TOOL_GATE_PATTERNS) {
		const m = tail.match(re);
		if (m) return { reason: 'tool-gate', matchedText: m[0] };
	}

	// Inspect the final two paragraphs for approval-to-proceed questions,
	// excluding standard finished-task sign-offs.
	const paragraphs = tail
		.split(/\n\s*\n/)
		.map((p) => p.trim())
		.filter(Boolean);
	const closingText = paragraphs.slice(-2).join('\n\n');

	if (POLITE_SIGNOFF_PATTERNS.some((re) => re.test(closingText))) {
		return null;
	}

	for (const re of APPROVAL_TO_PROCEED_PATTERNS) {
		const m = closingText.match(re);
		if (m) return { reason: 'approval-to-proceed', matchedText: m[0] };
	}

	return null;
}

const QUESTION_PRIVILEGE_OPTION_RE =
	/^(?:yes|allow|approve|grant|proceed|continue|confirm|always\s+allow|allow\s+all|grant\s+all)\b/i;

/**
 * Decide whether an `AskUserQuestion` relay payload is asking for permission /
 * privileges / approval to proceed (as opposed to an architectural or product
 * preference question for the user).
 */
export function isPrivilegeQuestion(questions: readonly ParsedQuestion[] | undefined): boolean {
	if (!questions || questions.length === 0) return false;

	return questions.every((q) => {
		const promptText = `${q.header ?? ''} ${q.question ?? ''}`.trim();
		const looksLikePrivilege = detectPrivilegeRequest(promptText) !== null;
		if (!looksLikePrivilege) return false;
		if (!q.options || q.options.length === 0) return true;
		return q.options.some((opt) => QUESTION_PRIVILEGE_OPTION_RE.test(opt.label.trim()));
	});
}
