/**
 * Shared contract for in-app feedback (GitHub issues filed via `gh`).
 *
 * Three callers speak it: the desktop Feedback modal (over IPC), the preload
 * bridge, and `maestro-cli feedback` (over the WS bridge). The limits live here
 * so the CLI refuses exactly what the modal refuses, instead of letting the
 * main process reject a payload the caller already spent an upload on.
 */

import type { SecretScreenFields } from './secretScan';

export type FeedbackCategory =
	| 'bug_report'
	| 'feature_request'
	| 'improvement'
	| 'general_feedback';

export const FEEDBACK_CATEGORIES: readonly FeedbackCategory[] = [
	'bug_report',
	'feature_request',
	'improvement',
	'general_feedback',
];

/** Short spellings the CLI accepts for `--category`. */
export const FEEDBACK_CATEGORY_ALIASES: Readonly<Record<string, FeedbackCategory>> = {
	bug: 'bug_report',
	feature: 'feature_request',
	improvement: 'improvement',
	general: 'general_feedback',
};

export function isFeedbackCategory(value: unknown): value is FeedbackCategory {
	return typeof value === 'string' && (FEEDBACK_CATEGORIES as readonly string[]).includes(value);
}

/** Resolve a full category id or a short alias; `null` when neither matches. */
export function resolveFeedbackCategory(value: string): FeedbackCategory | null {
	const needle = value.trim().toLowerCase();
	if (isFeedbackCategory(needle)) return needle;
	return FEEDBACK_CATEGORY_ALIASES[needle] ?? null;
}

/** Screenshot limits enforced by the modal's drop zone and the CLI's `--attach`. */
export const MAX_FEEDBACK_ATTACHMENTS = 5;
export const MAX_FEEDBACK_ATTACHMENT_BYTES = 10 * 1024 * 1024;

/** Field limits enforced by the main process before anything is filed. */
export const MAX_FEEDBACK_SUMMARY_LENGTH = 120;
export const MAX_FEEDBACK_FIELD_LENGTH = 5000;

/**
 * Arguments for signing the GitHub CLI in. The device-code web flow needs no
 * typed password or token, so it works the same from the embedded terminal,
 * a plain terminal, or an agent's non-interactive shell; the host and protocol
 * flags skip the two questions gh would otherwise ask first.
 */
export const GH_LOGIN_ARGS: readonly string[] = [
	'auth',
	'login',
	'--hostname',
	'github.com',
	'--git-protocol',
	'https',
	'--web',
];

/** The gh login to run, with the gh binary Feedback actually uses. */
export interface FeedbackGhLoginCommand {
	command: string;
	args: string[];
	/** The same thing as one posix command line, for messages. */
	display: string;
}

export interface FeedbackAuthResponse {
	authenticated: boolean;
	message?: string;
	/**
	 * Why feedback cannot be filed. Absent when `authenticated`.
	 * `no-repo-access`: gh is signed in, but GitHub refused this account an issue
	 * on the feedback repo (an org's OAuth restriction, a missing scope, a token
	 * the API rejects), so the check fails up front instead of at submit.
	 */
	reason?: 'not-installed' | 'not-authenticated' | 'no-repo-access';
	/**
	 * Whether signing gh in again can fix it. Always true for
	 * `not-authenticated`; for `no-repo-access` only when the refusal is one a
	 * fresh login addresses.
	 */
	needsGhLogin?: boolean;
	/** How to sign gh in. Present whenever `needsGhLogin` is. */
	login?: FeedbackGhLoginCommand;
	/** The GitHub account gh acts as, when gh names one. Shown as a pill. */
	account?: { host: string; login: string };
}

/**
 * A submit refused by the secret screen carries `secretFindings` (masked; see
 * `src/shared/secretScan.ts`). Nothing was uploaded or filed in that case.
 */
export interface FeedbackSubmitResponse extends SecretScreenFields {
	success: boolean;
	error?: string;
	issueUrl?: string;
	/**
	 * Parts of the report that were dropped so the rest could be filed: a
	 * screenshot that could not be uploaded, or a support package or performance
	 * trace that could not be built. The issue exists; these say what is missing
	 * from it.
	 */
	warnings?: string[];
	/**
	 * gh refused the request in a way signing in again can fix (expired or
	 * revoked token, org OAuth restriction, missing scope).
	 */
	needsGhLogin?: boolean;
}

export interface FeedbackAttachmentPayload {
	name: string;
	/** `data:image/<type>;base64,...` */
	dataUrl: string;
}

/** Legacy one-shot form (`feedback:submit`). */
export interface FeedbackSubmissionPayload {
	sessionId: string;
	category: FeedbackCategory;
	summary: string;
	expectedBehavior: string;
	details: string;
	reproductionSteps?: string;
	additionalContext?: string;
	agentProvider?: string;
	sshRemoteEnabled?: boolean;
	attachments?: FeedbackAttachmentPayload[];
	/** File even when the secret screen finds a possible credential. */
	allowSecrets?: boolean;
}

/** What the conversational modal and `maestro-cli feedback submit` file. */
export interface FeedbackConversationSubmitPayload {
	category: FeedbackCategory;
	summary: string;
	expectedBehavior: string;
	actualBehavior: string;
	reproductionSteps?: string;
	additionalContext?: string;
	agentProvider?: string;
	sshRemoteEnabled?: boolean;
	attachments?: FeedbackAttachmentPayload[];
	/** Generate a support package and link it from the issue. */
	includeDebugPackage?: boolean;
	/**
	 * Absolute path to a temp performance-trace .zip captured via
	 * debug:stopProfilingToFile. When present, it is uploaded and linked in the
	 * issue body, then deleted. Any path that fails `checkFeedbackTraceBundle()`
	 * (src/main/profiling/feedback-trace.ts) refuses the whole submit.
	 */
	performanceTracePath?: string;
	/**
	 * File even when the secret screen finds a possible credential in the text
	 * or the support package. Set by the modal's "Publish anyway" and the CLI's
	 * `--allow-secrets`; only a literal `true` counts.
	 */
	allowSecrets?: boolean;
	/**
	 * Identity of this report as the user last reviewed it, from
	 * `feedbackReportFingerprint()`. The service refuses to file when the
	 * payload no longer matches, so a report cannot change between review and
	 * submit. Omit it when there is no separate review step (the CLI).
	 */
	reviewedFingerprint?: string;
}

/** The part of an attachment that identifies it in a report fingerprint. */
export interface FeedbackAttachmentIdentity {
	name: string;
}

/** What identifies one structured report, as the renderer and main agree on it. */
export interface FeedbackReportFingerprintInput {
	category: FeedbackCategory;
	summary: string;
	expectedBehavior: string;
	actualBehavior: string;
	reproductionSteps?: string;
	additionalContext?: string;
	includeDebugPackage?: boolean;
	attachments?: ReadonlyArray<FeedbackAttachmentIdentity>;
}

/**
 * Canonical identity of a structured report.
 *
 * Used to refuse a report that changed after the user reviewed it, and to
 * refuse filing the same report twice. Normalizes line endings and surrounding
 * whitespace per field so the renderer and the main process agree on the same
 * report, and scopes the identity to what the user wrote: text, attachment
 * names, and the support-package choice. Temp paths (the performance trace) are
 * deliberately excluded because they change on every capture.
 */
export function feedbackReportFingerprint(input: FeedbackReportFingerprintInput): string {
	const field = (value: string | undefined) =>
		(value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
	return [
		input.category,
		field(input.summary),
		field(input.expectedBehavior),
		field(input.actualBehavior),
		field(input.reproductionSteps),
		field(input.additionalContext),
		input.includeDebugPackage ? 'debug-package' : '',
		(input.attachments ?? []).map((attachment) => field(attachment.name)).join('\u0000'),
	].join('\u0001');
}

/** One possible duplicate returned by the issue search. */
export interface FeedbackIssueMatch {
	number: number;
	title: string;
	url: string;
	state: string;
	labels: string[];
	createdAt: string;
	author: string;
	commentCount: number;
}

export interface FeedbackIssueSearchResponse {
	issues: FeedbackIssueMatch[];
}

export interface FeedbackDraftAttachment {
	id: string;
	name: string;
	dataUrl: string;
	sizeBytes: number;
}

export interface FeedbackDraftMessage {
	role: 'user' | 'assistant' | 'system';
	content: string;
	timestamp: number;
	confidence?: number;
	category?: FeedbackCategory;
	summary?: string;
}

export interface FeedbackDraftStructured {
	expectedBehavior: string;
	actualBehavior: string;
	reproductionSteps: string;
	additionalContext: string;
}

/**
 * The parsed assistant response captured when a draft reaches the submit-ready
 * state. Persisting it lets a resumed draft stay submittable without forcing
 * the user to send another message to regenerate the structured fields.
 */
export interface FeedbackDraftResponse {
	confidence: number;
	ready: boolean;
	message: string;
	category: FeedbackCategory;
	summary: string;
	structured: FeedbackDraftStructured;
}

/** A persisted, resumable Send Feedback conversation. */
export interface FeedbackDraft {
	id: string;
	suggestedName: string;
	category: FeedbackCategory;
	summary: string;
	confidence: number;
	agentType: string;
	messages: FeedbackDraftMessage[];
	attachments: FeedbackDraftAttachment[];
	inputDraft: string;
	includeDebugPackage: boolean;
	createdAt: number;
	updatedAt: number;
	lastResponse?: FeedbackDraftResponse | null;
}

/** One issue the user filed, kept locally so the modal can list its state. */
export interface SubmittedIssue {
	number: number;
	url: string;
	title: string;
	category: FeedbackCategory;
	submittedAt: number;
	state: 'open' | 'closed';
	lastCheckedAt: number;
}

/**
 * Main asks an app window about its Feedback draft while a restart started in
 * another window (always the primary) prepares. `save` saves the window's open
 * draft now; `check` reports the draft's revision, so main can tell whether it
 * changed after that save, the stored draft the editor holds, so main can
 * confirm it is still stored, and whether a reply or image is still on its
 * way into the draft. It also pauses the window's Feedback editor so it cannot
 * change before the restart commits; `release` lifts that pause when the
 * restart does not happen. See `src/main/feedback/restart-drafts.ts`.
 */
export const FEEDBACK_RESTART_DRAFT_REQUEST_CHANNEL = 'feedback:restartDraftRequest';

export type FeedbackRestartDraftRequest = 'save' | 'check' | 'release';

/**
 * How long a `check` pauses a window's Feedback editor when no `release`
 * comes. The restarting window commits only while every pause it asked for is
 * still in place, so it gives up a few seconds before this runs out.
 */
export const FEEDBACK_RESTART_DRAFT_PAUSE_MS = 30_000;

/** How many Feedback drafts are stored. A save past it drops the oldest one. */
export const MAX_FEEDBACK_DRAFTS = 30;

/** Options for saving a Feedback draft. */
export interface FeedbackDraftSaveOptions {
	/**
	 * The `updatedAt` of the stored copy the editor started from. When the
	 * stored draft has changed since (another window saved over it), the save
	 * is kept beside it as a new draft instead of replacing the newer text.
	 */
	baseUpdatedAt?: number;
	/**
	 * Write only when no stored draft has this id. For an editor that holds
	 * nothing it has not saved: its stored copy (or newer text another window
	 * saved over it) is kept as it is, and the editor's copy goes back only if
	 * the stored one was dropped by the draft limit.
	 */
	ifMissing?: boolean;
}

/** What saving a Feedback draft returns. */
export interface FeedbackDraftSaveResult<Draft> {
	/** The stored draft. */
	draft: Draft;
	/**
	 * True when an `ifMissing` save found the draft still stored and wrote
	 * nothing; `draft` is then the stored copy, which may hold another
	 * window's text.
	 */
	kept?: boolean;
}

/**
 * A window's answer to {@link FEEDBACK_RESTART_DRAFT_REQUEST_CHANNEL}.
 * `revision` is the draft revision read before the save (for `save`) or now
 * (for `check` and `release`); `hasDraft` says whether the editor holds
 * anything. A `check` answer also carries `draftId`, the id of the stored
 * draft the editor holds (null when it holds none), and `busy`, whether a
 * reply or image is still on its way into the draft. `ok: false` is a save
 * that failed.
 */
export type FeedbackRestartDraftReply =
	| { ok: true; revision: number; hasDraft: boolean; draftId?: string | null; busy?: boolean }
	| { ok: false; error: string };

/**
 * Why the other windows' drafts hold a restart: one reported a failed save, or
 * one did not answer in time.
 */
export type FeedbackRestartDraftHoldReason = 'save-failed' | 'no-answer';

/** What a restart learns from asking every other app window to save its draft. */
export type FeedbackRestartDraftSaveResult =
	| { ok: true; revisions: Record<string, number> }
	| { ok: false; reason: FeedbackRestartDraftHoldReason };

/**
 * What a restart learns from asking those windows again right before it
 * commits. Anything but `unchanged` holds the restart: `busy`, a reply or
 * image is still on its way into a draft; `changed`, a draft changed since
 * its save; `missing`, a draft an editor holds is no longer stored (the draft
 * limit dropped it); `no-answer`, a window did not answer.
 */
export type FeedbackRestartDraftCheckResult =
	| 'unchanged'
	| 'busy'
	| 'changed'
	| 'missing'
	| 'no-answer';
