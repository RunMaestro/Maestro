/**
 * GitHub feedback service.
 *
 * Everything the Feedback modal can do, as plain functions: check `gh` auth,
 * search for duplicate issues, +1 / comment on an existing one, and file a new
 * structured issue (optionally with screenshots and a support package).
 *
 * Two transports call these: the `feedback:*` IPC handlers (the desktop modal)
 * and the WS bridge (`maestro-cli feedback ...`). Keeping the logic out of the
 * IPC registration is what lets the CLI file the identical issue the modal
 * would, instead of a second implementation that drifts.
 */

import { app } from 'electron';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { logger } from '../utils/logger';
import { getPrompt } from '../prompt-manager';
import {
	clearGhCache,
	isGhInstalled,
	setCachedGhStatus,
	getCachedGhStatus,
	getExpandedEnv,
	resolveGhPath,
} from '../utils/cliDetection';
import { execFileNoThrow } from '../utils/execFile';
import {
	parseGhActiveAccount,
	type GhAccount,
	isGitHubAuthError,
	isGitHubMissingScopeError,
	isGitHubOAuthRestrictionError,
} from '../utils/ghErrors';
import { getSettingsStore } from '../stores/getters';
import { isInitialized } from '../stores/instances';
import { generateDebugPackage, type DebugPackageDependencies } from '../debug-package';
import { checkFeedbackTraceBundle, forgetFeedbackTraceBundle } from '../profiling/feedback-trace';
import { captureFeedbackLiveDiagnosis } from './live-state';
import {
	formatLiveDiagnosisForIssue,
	formatLiveDiagnosisForPrompt,
} from '../../shared/feedbackLiveState';
import { captureException, captureMessage } from '../utils/sentry';
import { atomicWriteJson, createKeyedWriteQueue } from '../utils/atomic-json-store';
import { generateUUID } from '../../shared/uuid';
import { isMacOS, isWindows } from '../../shared/platformDetection';
import type { MaestroCliManager } from '../maestro-cli-manager';
import {
	feedbackReportFingerprint,
	isFeedbackCategory,
	MAX_FEEDBACK_FIELD_LENGTH,
	MAX_FEEDBACK_SUMMARY_LENGTH as MAX_SUMMARY_LENGTH,
	type FeedbackAttachmentPayload as FeedbackAttachmentInput,
	type FeedbackAuthResponse,
	type FeedbackCategory,
	type FeedbackConversationSubmitPayload,
	type FeedbackDraft,
	type FeedbackDraftAttachment,
	type FeedbackDraftMessage,
	type FeedbackDraftResponse,
	type FeedbackDraftSaveResult,
	type FeedbackIssueSearchResponse,
	type FeedbackSubmissionPayload as FeedbackSubmitPayload,
	type FeedbackSubmitResponse,
	type SubmittedIssue,
	type FeedbackGhLoginCommand,
	GH_LOGIN_ARGS,
} from '../../shared/feedback';
import { formatAgentLoginCommand } from '../../shared/agentMetadata';
import { secretScreenRefusal, type SecretFinding } from '../../shared/secretScan';
import { screenForSecrets, type SecretScreenPart } from '../local-models/secret-screen';
import { mediaSubtype, parseBase64DataUrl } from '../../shared/dataUrl';

const LOG_CONTEXT = '[Feedback]';
// The repo feedback issues are filed on, and how long the up-front write
// probe against it may take before it is treated as inconclusive.
const FEEDBACK_REPO = 'RunMaestro/Maestro';
const REPO_PROBE_TIMEOUT_MS = 15_000;
const ATTACHMENTS_REPO = 'maestro-feedback-attachments';
const MAX_DRAFTS = 30;
const MAX_DRAFT_ATTACHMENTS = 5;
const MAX_DRAFT_MESSAGES = 200;
const MAX_DRAFT_MESSAGE_LENGTH = 20000;
const DRAFTS_FILE_NAME = 'feedback-drafts.json';
const SUBMITTED_ISSUES_FILE_NAME = 'feedback-submitted-issues.json';
const MAX_SUBMITTED_ISSUES = 100;

// The identity of every report this process has filed. Re-submitting any of
// them (a double click, a late retry) is refused instead of opening a second
// issue. In memory only: it guards the moment of submission, not history, and a
// process restart clears it.
const filedReportFingerprints = new Set<string>();
// The identity of every report being filed right now. Claimed synchronously
// before the first await so two submits of the same report cannot both get past
// the guard while screenshots upload and gh creates the issue, while different
// reports filing at once keep their own claim. Released by the filing call's
// finally whether it succeeded, failed, or threw.
const inFlightReportFingerprints = new Set<string>();

/** Test seam: forget the filed and in-flight reports so a suite can file again. */
export function resetFeedbackSubmissionGuard(): void {
	filedReportFingerprints.clear();
	inFlightReportFingerprints.clear();
}

/**
 * A unique temp file for one submission step. Two submissions never share one,
 * even in the same millisecond, and the name is safe on Windows (no shell
 * metacharacters, backslashes, or reserved characters).
 */
function feedbackTempPath(kind: string, extension: string): string {
	return path.join(os.tmpdir(), `${kind}-${generateUUID()}${extension}`);
}

/** How to install gh here, by the package manager this platform ships or favors. */
function ghNotInstalledMessage(): string {
	const how = isMacOS()
		? 'Install it with "brew install gh" or from https://cli.github.com'
		: isWindows()
			? 'Install it with "winget install --id GitHub.cli" or from https://cli.github.com'
			: 'Install it from https://cli.github.com';
	return `GitHub CLI (gh) is not installed. ${how}, then Check Again.`;
}
const GH_NOT_AUTHENTICATED_MESSAGE =
	'GitHub CLI (gh) is not signed in to GitHub, so feedback cannot be filed.';

// The GitHub CLI's OAuth app. Its settings page is where a user grants (or
// requests) an organization's approval for gh.
const GH_OAUTH_APP_SETTINGS_URL =
	'https://github.com/settings/connections/applications/178c6fc778ccc68e1d6a';

/**
 * Turn a failed gh call into something the user can act on.
 *
 * gh reports auth trouble as raw API text ("HTTP 401: Bad credentials", "the
 * RunMaestro organization has enabled OAuth App access restrictions"), which
 * reads like a Maestro bug and names no fix. The up-front `gh auth status`
 * check cannot catch these: it is cached for a minute, and an org's OAuth
 * restriction refuses a token that `gh auth status` reports as valid. So every
 * failure is translated here, and anything unrecognised keeps gh's own words.
 */
export function describeGhFailure(stderr: string | undefined, fallback: string): string {
	return classifyGhFailure(stderr, fallback).message;
}

/**
 * {@link describeGhFailure}, plus whether signing gh in again can fix it, so
 * the Feedback chat can offer its embedded login instead of only naming one.
 */
export function classifyGhFailure(
	stderr: string | undefined,
	fallback: string
): { message: string; needsGhLogin: boolean } {
	const message = describeGhFailureText(stderr, fallback);
	const detail = stderr?.trim() ?? '';
	const needsGhLogin =
		isGitHubOAuthRestrictionError(detail) ||
		isGitHubAuthError(detail) ||
		isGitHubMissingScopeError(detail);
	return { message, needsGhLogin };
}

/** A gh call failed. Carries whether a fresh login can fix it. */
export class GhCommandError extends Error {
	readonly needsGhLogin: boolean;
	constructor(stderr: string | undefined, fallback: string) {
		const { message, needsGhLogin } = classifyGhFailure(stderr, fallback);
		super(message);
		this.name = 'GhCommandError';
		this.needsGhLogin = needsGhLogin;
	}
}

/** The failure half of a feedback result for a gh call that failed. */
function ghFailureResult(
	stderr: string | undefined,
	fallback: string
): { success: false; error: string; needsGhLogin: boolean } {
	const { message, needsGhLogin } = classifyGhFailure(stderr, fallback);
	return { success: false, error: message, needsGhLogin };
}

function describeGhFailureText(stderr: string | undefined, fallback: string): string {
	const detail = stderr?.trim() ?? '';
	if (isGitHubOAuthRestrictionError(detail)) {
		return `GitHub refused the request because an organization restricts third-party apps and has not approved the GitHub CLI for your account. Open ${GH_OAUTH_APP_SETTINGS_URL}, grant or request access for RunMaestro, then submit again. You can also run "gh auth login" again and approve RunMaestro on the authorization page.`;
	}
	if (isGitHubAuthError(detail)) {
		return 'Your GitHub CLI login has expired or was revoked. Run "gh auth login" in a terminal, then submit again.';
	}
	if (isGitHubMissingScopeError(detail)) {
		return 'Your GitHub CLI login is missing a permission feedback needs. Run "gh auth refresh -h github.com -s repo" in a terminal, then submit again.';
	}
	return detail || fallback;
}

function getPromptPath(): string {
	if (app.isPackaged) {
		return path.join(process.resourcesPath, 'prompts', 'feedback.md');
	}

	return path.join(app.getAppPath(), 'src', 'prompts', 'feedback.md');
}

interface FeedbackEnvironmentSummary {
	maestroVersion: string;
	operatingSystem: string;
	installSource: string;
	agentProvider: string;
	sshRemoteExecution: string;
}

const FEEDBACK_CATEGORY_PREFIX: Record<FeedbackCategory, string> = {
	bug_report: 'Bug',
	feature_request: 'Feature',
	improvement: 'Improvement',
	general_feedback: 'Feedback',
};

function sanitizeTextInput(value: string): string {
	return value
		.replace(/\r\n/g, '\n')
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
		.replace(/\n{4,}/g, '\n\n\n')
		.trim();
}

function readRequiredField(
	value: unknown,
	fieldLabel: string,
	maxLength: number
): { value?: string; error?: string } {
	if (typeof value !== 'string') {
		return { error: `${fieldLabel} is required.` };
	}

	const sanitized = sanitizeTextInput(value);
	if (!sanitized) {
		return { error: `${fieldLabel} is required.` };
	}
	if (sanitized.length > maxLength) {
		return { error: `${fieldLabel} exceeds the maximum length (${maxLength}).` };
	}

	return { value: sanitized };
}

function readOptionalField(
	value: unknown,
	fieldLabel: string,
	maxLength: number
): { value?: string; error?: string } {
	if (value == null || value === '') {
		return {};
	}
	if (typeof value !== 'string') {
		return { error: `${fieldLabel} must be plain text.` };
	}

	const sanitized = sanitizeTextInput(value);
	if (!sanitized) {
		return {};
	}
	if (sanitized.length > maxLength) {
		return { error: `${fieldLabel} exceeds the maximum length (${maxLength}).` };
	}

	return { value: sanitized };
}

/**
 * Resolve the path to the persisted feedback drafts file (a single
 * app-global JSON document under userData, mirroring playbooks' storage).
 */
function getDraftsFilePath(): string {
	return path.join(app.getPath('userData'), DRAFTS_FILE_NAME);
}

// Serialize every read-modify-write cycle against the single drafts file so
// concurrent autosave + manual saves (and deletes) cannot interleave and
// clobber each other. Backed by the shared keyed-write-queue utility, with
// atomicWriteJson giving partial-read-safe writes (mirrors group-chat-storage).
const draftsWriteQueue = createKeyedWriteQueue();
const enqueueDraftWrite = <T>(fn: () => Promise<T>): Promise<T> =>
	draftsWriteQueue.enqueue(DRAFTS_FILE_NAME, fn);

/**
 * Read all persisted feedback drafts. Returns an empty array when the file is
 * missing or malformed, matching readPlaybooks() in playbooks.ts.
 */
async function readDrafts(): Promise<FeedbackDraft[]> {
	try {
		const content = await fs.readFile(getDraftsFilePath(), 'utf-8');
		const data = JSON.parse(content);
		return Array.isArray(data.drafts) ? data.drafts : [];
	} catch {
		return [];
	}
}

/**
 * Persist the full drafts list. Ensures the parent directory exists for parity
 * with writePlaybooks(); userData itself already exists at runtime.
 */
async function writeDrafts(drafts: FeedbackDraft[]): Promise<void> {
	const filePath = getDraftsFilePath();
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await atomicWriteJson(filePath, { drafts });
}

/** Resolve the submitted-issue history file (mirrors getDraftsFilePath). */
function getSubmittedIssuesFilePath(): string {
	return path.join(app.getPath('userData'), SUBMITTED_ISSUES_FILE_NAME);
}

// Serialize read-modify-write cycles against the single history file so a
// record-on-submit, a delete, and a state refresh cannot interleave and clobber
// each other (mirrors the drafts write queue above).
const submittedIssuesWriteQueue = createKeyedWriteQueue();
const enqueueSubmittedIssuesWrite = <T>(fn: () => Promise<T>): Promise<T> =>
	submittedIssuesWriteQueue.enqueue(SUBMITTED_ISSUES_FILE_NAME, fn);

async function readSubmittedIssues(): Promise<SubmittedIssue[]> {
	try {
		const content = await fs.readFile(getSubmittedIssuesFilePath(), 'utf-8');
		const data = JSON.parse(content);
		return Array.isArray(data.issues) ? data.issues : [];
	} catch {
		return [];
	}
}

async function writeSubmittedIssues(issues: SubmittedIssue[]): Promise<void> {
	const filePath = getSubmittedIssuesFilePath();
	await fs.mkdir(path.dirname(filePath), { recursive: true });
	await atomicWriteJson(filePath, { issues });
}

/**
 * Record a freshly-created issue in the submitted-issue history. Best-effort: a
 * persistence failure must never fail the submit that produced it.
 */
async function recordSubmittedIssue(params: {
	issueUrl: string;
	title: string;
	category: FeedbackCategory;
}): Promise<void> {
	const match = params.issueUrl.match(/\/issues\/(\d+)/);
	if (!match) return;
	const number = Number(match[1]);
	if (!Number.isFinite(number)) return;
	try {
		await enqueueSubmittedIssuesWrite(async () => {
			const issues = await readSubmittedIssues();
			const now = Date.now();
			const idx = issues.findIndex((i) => i.number === number);
			const entry: SubmittedIssue = {
				number,
				url: params.issueUrl,
				title: params.title,
				category: params.category,
				submittedAt: idx >= 0 ? issues[idx].submittedAt : now,
				state: 'open',
				lastCheckedAt: now,
			};
			if (idx >= 0) issues[idx] = entry;
			else issues.push(entry);
			issues.sort((a, b) => b.submittedAt - a.submittedAt);
			await writeSubmittedIssues(issues.slice(0, MAX_SUBMITTED_ISSUES));
		});
	} catch (e) {
		void captureException(e);
		logger.warn(`Failed to record submitted issue: ${e}`, LOG_CONTEXT);
	}
}

/**
 * Fetch current open/closed state for the given issue numbers via a single
 * `gh api graphql` call. Returns null on any gh/network/auth failure so callers
 * can fall back to cached state.
 */
async function fetchIssueStates(numbers: number[]): Promise<Map<number, 'open' | 'closed'> | null> {
	const unique = Array.from(new Set(numbers.filter((n) => Number.isFinite(n))));
	if (unique.length === 0) return new Map();
	const fields = unique.map((n) => `i${n}: issue(number: ${n}) { number state }`).join(' ');
	const query = `query { repository(owner: "RunMaestro", name: "Maestro") { ${fields} } }`;
	const result = await execFileNoThrow(
		await resolveFeedbackGhCommand(),
		['api', 'graphql', '-f', `query=${query}`],
		undefined,
		getExpandedEnv()
	);
	if (result.exitCode !== 0) return null;
	try {
		const repo = JSON.parse(result.stdout)?.data?.repository;
		if (!repo || typeof repo !== 'object') return null;
		const states = new Map<number, 'open' | 'closed'>();
		for (const value of Object.values(repo)) {
			const issue = value as { number?: number; state?: string } | null;
			if (issue && typeof issue.number === 'number' && typeof issue.state === 'string') {
				states.set(issue.number, issue.state.toUpperCase() === 'CLOSED' ? 'closed' : 'open');
			}
		}
		return states;
	} catch {
		return null;
	}
}

/**
 * Validate + clamp a single draft attachment, dropping anything that is not a
 * base64 image data URL (reuses the submit handler's attachment filter style).
 */
function normalizeDraftAttachments(raw: unknown): FeedbackDraftAttachment[] {
	if (!Array.isArray(raw)) return [];
	return raw
		.filter(
			(a): a is FeedbackDraftAttachment =>
				Boolean(a) &&
				typeof a.id === 'string' &&
				typeof a.name === 'string' &&
				typeof a.dataUrl === 'string' &&
				a.dataUrl.startsWith('data:image/') &&
				typeof a.sizeBytes === 'number'
		)
		.slice(0, MAX_DRAFT_ATTACHMENTS)
		.map((a) => ({
			id: a.id,
			name: sanitizeTextInput(a.name).slice(0, MAX_SUMMARY_LENGTH) || a.name,
			dataUrl: a.dataUrl,
			sizeBytes: a.sizeBytes,
		}));
}

/**
 * Validate + clamp a single draft message. Returns null for non-object input.
 */
function normalizeDraftMessage(raw: unknown): FeedbackDraftMessage | null {
	if (!raw || typeof raw !== 'object') return null;
	const m = raw as Record<string, unknown>;
	const role: FeedbackDraftMessage['role'] =
		m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
	const content = typeof m.content === 'string' ? m.content.slice(0, MAX_DRAFT_MESSAGE_LENGTH) : '';
	const message: FeedbackDraftMessage = {
		role,
		content,
		timestamp: typeof m.timestamp === 'number' ? m.timestamp : Date.now(),
	};
	if (typeof m.confidence === 'number') {
		message.confidence = m.confidence;
	}
	if (isFeedbackCategory(m.category)) {
		message.category = m.category;
	}
	if (typeof m.summary === 'string') {
		message.summary = m.summary.slice(0, MAX_SUMMARY_LENGTH);
	}
	return message;
}

/**
 * Validate + clamp the persisted submit-ready response. Returns null when the
 * payload is absent or malformed so a resumed draft simply behaves as not-ready.
 */
function normalizeDraftResponse(raw: unknown): FeedbackDraftResponse | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const structuredRaw =
		r.structured && typeof r.structured === 'object'
			? (r.structured as Record<string, unknown>)
			: {};
	const clampField = (value: unknown): string =>
		typeof value === 'string' ? value.slice(0, MAX_DRAFT_MESSAGE_LENGTH) : '';
	return {
		confidence:
			typeof r.confidence === 'number' ? Math.max(0, Math.min(100, Math.round(r.confidence))) : 0,
		ready: r.ready === true,
		message: typeof r.message === 'string' ? r.message.slice(0, MAX_DRAFT_MESSAGE_LENGTH) : '',
		category: isFeedbackCategory(r.category) ? r.category : 'general_feedback',
		summary: typeof r.summary === 'string' ? r.summary.slice(0, MAX_SUMMARY_LENGTH) : '',
		structured: {
			expectedBehavior: clampField(structuredRaw.expectedBehavior),
			actualBehavior: clampField(structuredRaw.actualBehavior),
			reproductionSteps: clampField(structuredRaw.reproductionSteps),
			additionalContext: clampField(structuredRaw.additionalContext),
		},
	};
}

/**
 * Sanitize an incoming draft payload into a fully-formed FeedbackDraft,
 * minting an id when one is not supplied (the renderer normally supplies it).
 */
function normalizeDraft(raw: unknown): FeedbackDraft {
	const d = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const now = Date.now();
	const messages = Array.isArray(d.messages)
		? (d.messages
				.map(normalizeDraftMessage)
				.filter((m): m is FeedbackDraftMessage => m !== null)
				.slice(-MAX_DRAFT_MESSAGES) as FeedbackDraftMessage[])
		: [];
	const confidence =
		typeof d.confidence === 'number' ? Math.max(0, Math.min(100, Math.round(d.confidence))) : 0;
	return {
		id: typeof d.id === 'string' && d.id ? d.id : generateUUID(),
		suggestedName:
			typeof d.suggestedName === 'string'
				? sanitizeTextInput(d.suggestedName).slice(0, MAX_SUMMARY_LENGTH)
				: '',
		category: isFeedbackCategory(d.category) ? d.category : 'general_feedback',
		summary:
			typeof d.summary === 'string'
				? sanitizeTextInput(d.summary).slice(0, MAX_SUMMARY_LENGTH)
				: '',
		confidence,
		agentType: typeof d.agentType === 'string' && d.agentType ? d.agentType : 'claude-code',
		messages,
		attachments: normalizeDraftAttachments(d.attachments),
		inputDraft:
			typeof d.inputDraft === 'string'
				? sanitizeTextInput(d.inputDraft).slice(0, MAX_DRAFT_MESSAGE_LENGTH)
				: '',
		includeDebugPackage: d.includeDebugPackage === true,
		createdAt: typeof d.createdAt === 'number' ? d.createdAt : now,
		updatedAt: typeof d.updatedAt === 'number' ? d.updatedAt : now,
		lastResponse: normalizeDraftResponse(d.lastResponse),
	};
}

function getPlatformLabel(platform: NodeJS.Platform): string {
	switch (platform) {
		case 'darwin':
			return 'macOS';
		case 'win32':
			return 'Windows';
		case 'linux':
			return 'Linux';
		default:
			return platform;
	}
}

function inferInstallSource(): string {
	if (!app.isPackaged) {
		return 'Dev build';
	}

	const execPath = process.execPath.toLowerCase();
	if (execPath.includes('electron')) {
		return 'Packaged locally';
	}

	return 'Packaged build (release build or locally packaged)';
}

function buildEnvironmentSummary(payload: FeedbackSubmitPayload): FeedbackEnvironmentSummary {
	const platformLabel = getPlatformLabel(process.platform);
	const osVersion = typeof os.version === 'function' ? os.version() : '';
	const release = os.release();
	const operatingSystem = osVersion
		? `${platformLabel} (${osVersion}, ${release})`
		: `${platformLabel} (${release})`;

	return {
		maestroVersion: app.getVersion(),
		operatingSystem,
		installSource: inferInstallSource(),
		agentProvider: payload.agentProvider?.trim() || 'Not provided',
		sshRemoteExecution:
			typeof payload.sshRemoteEnabled === 'boolean'
				? payload.sshRemoteEnabled
					? 'Enabled'
					: 'Disabled'
				: 'Not provided',
	};
}

/**
 * Resolve the gh binary this handler should invoke.
 *
 * Honours the user's configured Settings > GitHub CLI (gh) Path, falling back to
 * auto-detection. Every gh call in this file must go through here: a bare 'gh'
 * literal silently ignores that setting, which is the whole reason it exists for
 * installs where gh is not on the expanded PATH.
 */
async function resolveFeedbackGhCommand(): Promise<string> {
	// Guard on the predicate rather than catching. The stores genuinely are not
	// initialised in every context (unit tests, early startup), and falling back
	// to auto-detection there is correct, but a blanket catch would also swallow
	// a real store failure and silently run some other binary.
	if (!isInitialized()) {
		return resolveGhPath();
	}

	const configured = getSettingsStore().get('ghPath');
	const customPath =
		typeof configured === 'string' && configured.trim() ? configured.trim() : undefined;
	return resolveGhPath(customPath);
}

async function getGitHubLogin(): Promise<string> {
	const result = await execFileNoThrow(
		await resolveFeedbackGhCommand(),
		['api', 'user', '--jq', '.login'],
		undefined,
		getExpandedEnv()
	);
	if (result.exitCode !== 0 || !result.stdout.trim()) {
		throw new GhCommandError(result.stderr, 'Failed to resolve GitHub login.');
	}
	return result.stdout.trim();
}

function parseAttachmentDataUrl(attachment: FeedbackAttachmentInput): {
	base64: string;
	filename: string;
} {
	const parsed = parseBase64DataUrl(attachment.dataUrl);
	const subtype = parsed ? mediaSubtype(parsed.mediaType) : null;
	if (!parsed || !subtype || !/^[a-zA-Z0-9.+-]+$/.test(subtype)) {
		throw new Error(`Unsupported image data for ${attachment.name}.`);
	}

	const extension = subtype.replace('jpeg', 'jpg');
	const hasExtension = /\.[a-zA-Z0-9]+$/.test(attachment.name);
	const filename = hasExtension ? attachment.name : `${attachment.name}.${extension}`;
	return { base64: parsed.base64, filename };
}

async function ensureAttachmentsRepo(owner: string): Promise<void> {
	const repoCheck = await execFileNoThrow(
		await resolveFeedbackGhCommand(),
		['api', `repos/${owner}/${ATTACHMENTS_REPO}`],
		undefined,
		getExpandedEnv()
	);
	if (repoCheck.exitCode === 0) {
		return;
	}

	const repoCreate = await execFileNoThrow(
		await resolveFeedbackGhCommand(),
		[
			'api',
			'user/repos',
			'--method',
			'POST',
			'-f',
			`name=${ATTACHMENTS_REPO}`,
			'-F',
			'private=false',
			'-F',
			'has_issues=false',
			'-f',
			'description=Public image host for Maestro feedback issue attachments',
		],
		undefined,
		getExpandedEnv()
	);
	if (repoCreate.exitCode !== 0 && !repoCreate.stderr.includes('name already exists')) {
		throw new GhCommandError(
			repoCreate.stderr,
			'Failed to create screenshot attachment repository.'
		);
	}
}

/** Result of uploading screenshots, with the failures kept instead of thrown. */
interface AttachmentUploadResult {
	markdown: string;
	warnings: string[];
}

/** A filing caller sets `degrade` to keep going when a screenshot fails. */
interface UploadAttachmentOptions {
	degrade?: boolean;
}

function screenshotWarning(count: number): string {
	return `${count} screenshot${count === 1 ? '' : 's'} could not be uploaded, so ${count === 1 ? 'it is' : 'they are'} not included in the report.`;
}

/**
 * Upload screenshots to the public attachments repo.
 *
 * A failure is recorded in `warnings` rather than thrown for a filing caller
 * (`degrade: true`): earlier screenshots that uploaded keep their links, so a
 * later failure does not orphan them or lose the whole report. Callers that
 * need every link (the one-shot prompt) leave `degrade` off and still throw.
 */
async function uploadAttachments(
	attachments: FeedbackAttachmentInput[],
	options?: UploadAttachmentOptions
): Promise<AttachmentUploadResult> {
	if (attachments.length === 0) {
		return { markdown: 'None', warnings: [] };
	}

	const warnings: string[] = [];
	let owner: string;
	try {
		owner = await getGitHubLogin();
		await ensureAttachmentsRepo(owner);
	} catch (error) {
		if (!options?.degrade) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		warnings.push(`${screenshotWarning(attachments.length)} (${reason})`);
		return {
			markdown: '_Screenshots were attached in Maestro but could not be uploaded._',
			warnings,
		};
	}

	const uploadedMarkdown: string[] = [];
	let failed = 0;
	for (const attachment of attachments) {
		try {
			const { base64, filename } = parseAttachmentDataUrl(attachment);
			const safeFilename = filename.replace(/[^a-zA-Z0-9._-]/g, '-');
			const uniqueId = generateUUID();
			const repoPath = `feedback/${uniqueId}-${safeFilename}`;
			const payloadPath = feedbackTempPath('maestro-feedback-upload', '.json');
			try {
				await fs.writeFile(
					payloadPath,
					JSON.stringify({
						message: `Add feedback screenshot ${uniqueId}`,
						content: base64,
					}),
					'utf8'
				);
				const uploadResult = await execFileNoThrow(
					await resolveFeedbackGhCommand(),
					[
						'api',
						`repos/${owner}/${ATTACHMENTS_REPO}/contents/${repoPath}`,
						'--method',
						'PUT',
						'--input',
						payloadPath,
					],
					undefined,
					getExpandedEnv()
				);
				if (uploadResult.exitCode !== 0) {
					throw new GhCommandError(
						uploadResult.stderr,
						`Failed to upload screenshot ${attachment.name}.`
					);
				}
				const uploadJson = JSON.parse(uploadResult.stdout);
				const rawUrl =
					uploadJson.content?.download_url ||
					`https://raw.githubusercontent.com/${owner}/${ATTACHMENTS_REPO}/main/${repoPath}`;
				uploadedMarkdown.push(`![${attachment.name}](${rawUrl})`);
			} finally {
				await fs.unlink(payloadPath).catch(() => {});
			}
		} catch (error) {
			if (!options?.degrade) throw error;
			failed += 1;
			const reason = error instanceof Error ? error.message : String(error);
			warnings.push(
				`Screenshot "${attachment.name}" could not be uploaded, so it is not included in the report. (${reason})`
			);
		}
	}

	if (failed > 0) {
		if (uploadedMarkdown.length === 0) {
			return {
				markdown: '_Screenshots were attached in Maestro but could not be uploaded._',
				warnings,
			};
		}
		return {
			markdown: `${uploadedMarkdown.join('\n\n')}\n\n_${failed} screenshot${failed === 1 ? '' : 's'} could not be uploaded._`,
			warnings,
		};
	}

	return { markdown: uploadedMarkdown.join('\n\n'), warnings };
}

/**
 * Upload a local .zip (debug package or performance trace) to the public
 * attachments repo and return a markdown link, or '' on failure. Shared by the
 * support-package and performance-trace paths so the upload logic lives once.
 */
async function uploadFeedbackZip(zipPath: string, linkText: string): Promise<string> {
	const zipData = await fs.readFile(zipPath);
	const zipBase64 = zipData.toString('base64');
	const owner = await getGitHubLogin();
	await ensureAttachmentsRepo(owner);
	const zipFilename = path.basename(zipPath);
	const uniqueId = generateUUID();
	const repoPath = `feedback/${uniqueId}-${zipFilename}`;
	const payloadPath = feedbackTempPath('maestro-feedback-zip', '.json');
	await fs.writeFile(
		payloadPath,
		JSON.stringify({
			message: `Add feedback attachment ${uniqueId}`,
			content: zipBase64,
		}),
		'utf8'
	);
	try {
		const uploadResult = await execFileNoThrow(
			await resolveFeedbackGhCommand(),
			[
				'api',
				`repos/${owner}/${ATTACHMENTS_REPO}/contents/${repoPath}`,
				'--method',
				'PUT',
				'--input',
				payloadPath,
			],
			undefined,
			getExpandedEnv()
		);
		if (uploadResult.exitCode !== 0) {
			return '';
		}
		const uploadJson = JSON.parse(uploadResult.stdout);
		const rawUrl =
			uploadJson.content?.download_url ||
			`https://raw.githubusercontent.com/${owner}/${ATTACHMENTS_REPO}/main/${repoPath}`;
		return `[${linkText}](${rawUrl})`;
	} finally {
		await fs.unlink(payloadPath).catch(() => {});
	}
}

async function composeFeedbackPrompt(
	feedbackText: string,
	attachments: FeedbackAttachmentInput[]
): Promise<{ prompt: string }> {
	const { markdown } = await uploadAttachments(attachments);
	const promptTemplate = await fs.readFile(getPromptPath(), 'utf-8');
	const prompt = promptTemplate
		.replace('{{FEEDBACK}}', feedbackText)
		.replace('{{ATTACHMENT_CONTEXT}}', markdown);
	return { prompt };
}

async function ensureFeedbackLabel(): Promise<void> {
	const labelCheck = await execFileNoThrow(
		await resolveFeedbackGhCommand(),
		['api', 'repos/RunMaestro/Maestro/labels/Maestro-feedback'],
		undefined,
		getExpandedEnv()
	);
	if (labelCheck.exitCode === 0) {
		return;
	}

	const labelCreate = await execFileNoThrow(
		await resolveFeedbackGhCommand(),
		[
			'label',
			'create',
			'Maestro-feedback',
			'-R',
			'RunMaestro/Maestro',
			'--color',
			'663579',
			'--description',
			'Feedback issues filed from the Maestro in-app feedback flow',
		],
		undefined,
		getExpandedEnv()
	);
	if (labelCreate.exitCode !== 0 && !labelCreate.stderr.includes('already exists')) {
		throw new GhCommandError(labelCreate.stderr, 'Failed to ensure Maestro-feedback label exists.');
	}
}

function buildIssueTitle(category: FeedbackCategory, summary: string): string {
	const compact = summary.replace(/\s+/g, ' ');
	const trimmed = compact.length > 72 ? `${compact.slice(0, 69)}...` : compact;
	return `${FEEDBACK_CATEGORY_PREFIX[category]}: ${trimmed}`;
}

/**
 * Describe the debug log for the feedback agent's environment block.
 *
 * File logging is off by default everywhere except Windows, so today's dated log
 * usually does not exist. Naming it unconditionally sends the agent to a missing
 * file and burns one of the few diagnostics it should be spending on the user's
 * actual problem, so report what is really on disk: today's log, else the most
 * recent one, else the fact that logging is disabled.
 */
async function describeDebugLog(): Promise<string> {
	const logFilePath = logger.getLogFilePath();
	const logsDir = path.dirname(logFilePath);

	try {
		await fs.access(logFilePath);
		return `- Debug log (today, live): ${logFilePath}`;
	} catch {
		// Today's log is absent - fall through and look for older ones.
	}

	try {
		const entries = await fs.readdir(logsDir);
		const logs = entries.filter((name) => name.endsWith('.log')).sort();
		const mostRecent = logs[logs.length - 1];
		if (mostRecent) {
			return `- Debug log: file logging is currently OFF, so there is no log for today. The most recent one is ${path.join(logsDir, mostRecent)} (stale - only useful if the problem is old).`;
		}
	} catch {
		// No logs directory at all.
	}

	return '- Debug log: file logging is OFF and no logs exist. Do not try to read one; rely on maestro-cli instead.';
}

function buildEnvironmentSection(environment: FeedbackEnvironmentSummary): string {
	return [
		'## Environment',
		`- Maestro version: ${environment.maestroVersion}`,
		`- Operating system: ${environment.operatingSystem}`,
		`- Install source: ${environment.installSource}`,
		`- Agent/provider involved: ${environment.agentProvider}`,
		`- SSH remote execution: ${environment.sshRemoteExecution}`,
	].join('\n');
}

function buildIssueBody(
	payload: FeedbackSubmitPayload,
	environment: FeedbackEnvironmentSummary,
	attachmentMarkdown: string
): string {
	const sections = [`## Summary\n${payload.summary}`, buildEnvironmentSection(environment)];

	if (payload.category === 'bug_report') {
		sections.push(`## Steps to Reproduce\n${payload.reproductionSteps || 'Not provided.'}`);
		sections.push(`## Expected Behavior\n${payload.expectedBehavior}`);
		sections.push(`## Actual Behavior\n${payload.details}`);
	} else {
		sections.push(`## Details\n${payload.details}`);
		sections.push(`## Desired Outcome\n${payload.expectedBehavior}`);
	}

	sections.push(`## Additional Context\n${payload.additionalContext || 'Not provided.'}`);
	sections.push(
		`## Screenshots / Recordings\n${attachmentMarkdown !== 'None' ? attachmentMarkdown : 'Not provided.'}`
	);
	return sections.join('\n\n');
}

/**
 * Whether `gh` is installed and authenticated. Feedback cannot be filed
 * without it, so every caller checks this first.
 */
export async function checkFeedbackGhAuth(
	options: { fresh?: boolean } = {}
): Promise<FeedbackAuthResponse> {
	// A fresh check is what "Check again" and the end of an embedded login ask
	// for: the cached verdict is the very answer the user just changed.
	if (options.fresh) {
		clearGhCache();
		clearFeedbackRepoVerdicts();
	}

	// A configured custom path is authoritative: it exists precisely for
	// binaries that PATH lookup cannot find. Resolve it before reading the
	// cache, because the cache is keyed by the command a verdict was reached
	// against, and the other gh callers probe the PATH-resolved binary.
	const ghCommand = await resolveFeedbackGhCommand();
	const notInstalled: FeedbackAuthResponse = {
		authenticated: false,
		reason: 'not-installed',
		message: ghNotInstalledMessage(),
	};
	const notAuthenticated = (account?: GhAccount): FeedbackAuthResponse => ({
		authenticated: false,
		reason: 'not-authenticated',
		message: GH_NOT_AUTHENTICATED_MESSAGE,
		needsGhLogin: true,
		login: ghLoginCommandFor(ghCommand),
		...(account ? { account } : {}),
	});

	// Prefer cache when available. The shared gh status cache answers
	// "installed?" and "signed in?"; whether THIS account may file on the
	// feedback repo is feedback's own question and lives in `repoVerdicts`.
	const cached = getCachedGhStatus(ghCommand);
	if (cached && !cached.installed) return notInstalled;
	if (cached && !cached.authenticated) return notAuthenticated();
	const remembered = readRepoVerdict(ghCommand);
	if (cached && remembered) return remembered;

	const env = getExpandedEnv();
	if (!cached) {
		// Check if gh is installed. Probe a custom path directly rather than
		// asking `which` about a name it will never see.
		const installed =
			ghCommand === 'gh'
				? await isGhInstalled()
				: (await execFileNoThrow(ghCommand, ['--version'], undefined, env)).exitCode === 0;
		if (!installed) {
			setCachedGhStatus(ghCommand, false, false);
			return notInstalled;
		}
	}

	// The exit code says signed in or not; the text names the account.
	const authResult = await execFileNoThrow(ghCommand, ['auth', 'status'], undefined, env);
	const authenticated = authResult.exitCode === 0;
	setCachedGhStatus(ghCommand, true, authenticated);
	const account = parseGhActiveAccount(`${authResult.stdout}\n${authResult.stderr}`);

	if (!authenticated) return notAuthenticated(account);

	const verdict = await probeFeedbackRepoAccess(ghCommand, env, account);
	rememberRepoVerdict(ghCommand, verdict);
	return verdict;
}

/**
 * Whether gh may file an issue on the feedback repo, cached per gh binary for
 * the same minute as gh's own status. Kept apart from the shared gh status
 * cache on purpose: Symphony and Create PR read that one, and a refusal from
 * RunMaestro's org says nothing about whether gh works for the user's repos.
 */
const REPO_VERDICT_TTL_MS = 60_000;
const repoVerdicts = new Map<string, { verdict: FeedbackAuthResponse; at: number }>();

function readRepoVerdict(ghCommand: string): FeedbackAuthResponse | undefined {
	const entry = repoVerdicts.get(ghCommand);
	if (!entry) return undefined;
	if (Date.now() - entry.at >= REPO_VERDICT_TTL_MS) {
		repoVerdicts.delete(ghCommand);
		return undefined;
	}
	return entry.verdict;
}

function rememberRepoVerdict(ghCommand: string, verdict: FeedbackAuthResponse): void {
	repoVerdicts.set(ghCommand, { verdict, at: Date.now() });
}

/** Forget every remembered repo verdict, so the next check probes again. */
export function clearFeedbackRepoVerdicts(): void {
	repoVerdicts.clear();
}

/**
 * Prove gh can file an issue on the feedback repo before the user writes one.
 *
 * `gh auth status` only proves the token is valid. What fails at submit is a
 * WRITE: an organization's OAuth App restriction refuses the GitHub CLI's token
 * on RunMaestro while allowing every public read, so a GET probe passes for
 * exactly the users it is meant to catch. Instead this POSTs an empty issue.
 * GitHub authorizes the request first and only then validates it, so an
 * account that may file gets 422 ("title" wasn't supplied) and nothing is
 * created, while a refused one gets the same 401/403 a real submit would.
 *
 * Only a proven refusal blocks. A network failure or a 5xx says nothing about
 * the account, so it passes and the submit path reports whatever happens.
 */
async function probeFeedbackRepoAccess(
	ghCommand: string,
	env: NodeJS.ProcessEnv,
	account: GhAccount | undefined
): Promise<FeedbackAuthResponse> {
	const withAccount = account ? { account } : {};
	const result = await execFileNoThrow(
		ghCommand,
		['api', `repos/${FEEDBACK_REPO}/issues`, '--method', 'POST', '--input', '-'],
		undefined,
		{ env, input: '{}', timeout: REPO_PROBE_TIMEOUT_MS }
	);
	const stderr = result.stderr ?? '';

	if (result.exitCode === 0) {
		// GitHub requires a title, so this should be impossible. If it ever
		// happens a blank issue now exists on a public repo: make it loud.
		void captureMessage('Feedback repo probe created an issue', 'warning', {
			stdout: result.stdout.slice(0, 500),
		});
		return { authenticated: true, ...withAccount };
	}
	if (/\bHTTP 422\b/.test(stderr)) return { authenticated: true, ...withAccount };

	const { message, needsGhLogin } = classifyGhFailure(
		stderr,
		`GitHub refused this account an issue on ${FEEDBACK_REPO}. ${stderr.trim()}`.trim()
	);
	if (needsGhLogin || /\bHTTP (?:403|404)\b/.test(stderr)) {
		return {
			authenticated: false,
			reason: 'no-repo-access',
			message,
			needsGhLogin,
			...(needsGhLogin ? { login: ghLoginCommandFor(ghCommand) } : {}),
			...withAccount,
		};
	}
	logger.warn(`Feedback repo probe was inconclusive: ${stderr.trim()}`, LOG_CONTEXT);
	return { authenticated: true, ...withAccount };
}

function ghLoginCommandFor(ghCommand: string): FeedbackGhLoginCommand {
	const args = [...GH_LOGIN_ARGS];
	return {
		command: ghCommand,
		args,
		display: formatAgentLoginCommand({ binary: ghCommand, args: args.join(' ') }),
	};
}

/**
 * The gh login the Feedback chat's "Log in to GitHub" runs, and that
 * `maestro-cli feedback login` runs, with the gh binary feedback itself uses
 * (a configured custom path wins).
 */
export async function getFeedbackGhLoginCommand(): Promise<FeedbackGhLoginCommand> {
	return ghLoginCommandFor(await resolveFeedbackGhCommand());
}

/**
 * Search existing GitHub issues for potential duplicates.
 * Extracts keywords from the query and runs multiple short searches to avoid
 * GitHub's strict AND matching on long phrases, then deduplicates results.
 */
export async function searchFeedbackIssues(payload: {
	query: string;
}): Promise<FeedbackIssueSearchResponse> {
	const query = typeof payload?.query === 'string' ? payload.query.trim() : '';
	if (!query) {
		return { issues: [] };
	}

	// Extract meaningful keywords (drop short words, punctuation, duplicates)
	const stopWords = new Set([
		'a',
		'an',
		'the',
		'and',
		'or',
		'but',
		'in',
		'on',
		'at',
		'to',
		'for',
		'of',
		'with',
		'by',
		'from',
		'is',
		'it',
		'as',
		'be',
		'was',
		'are',
		'that',
		'this',
		'not',
		'can',
		'has',
		'have',
		'do',
		'does',
		'will',
	]);
	const keywords = query
		.replace(/[^a-zA-Z0-9\s-]/g, ' ')
		.split(/\s+/)
		.map((w) => w.toLowerCase())
		.filter((w) => w.length >= 3 && !stopWords.has(w));
	const uniqueKeywords = [...new Set(keywords)];

	if (uniqueKeywords.length === 0) {
		return { issues: [] };
	}

	// Build 2-3 keyword search queries (overlapping windows for coverage)
	const chunkSize = 3;
	const searchQueries: string[] = [];
	for (let i = 0; i < uniqueKeywords.length && searchQueries.length < 3; i += 2) {
		const chunk = uniqueKeywords.slice(i, i + chunkSize).join(' ');
		if (chunk) searchQueries.push(chunk);
	}
	// Also add the full query (truncated) as a final attempt
	if (uniqueKeywords.length > chunkSize) {
		searchQueries.push(uniqueKeywords.slice(0, 5).join(' '));
	}

	// Run searches in parallel
	type RawIssue = {
		number: number;
		title: string;
		url: string;
		state: string;
		labels: Array<{ name: string }>;
		createdAt: string;
		author: { login: string };
	};

	const searchPromises = searchQueries.map(async (q) => {
		const result = await execFileNoThrow(
			await resolveFeedbackGhCommand(),
			[
				'search',
				'issues',
				q,
				'--repo',
				'RunMaestro/Maestro',
				'--limit',
				'5',
				'--json',
				'number,title,url,state,labels,createdAt,author',
			],
			undefined,
			getExpandedEnv()
		);
		if (result.exitCode !== 0 || !result.stdout.trim()) return [];
		try {
			return JSON.parse(result.stdout) as RawIssue[];
		} catch {
			return [];
		}
	});

	const allResults = (await Promise.all(searchPromises)).flat();

	// Deduplicate by issue number, preserve first occurrence order
	const seen = new Set<number>();
	const deduped = allResults.filter((issue) => {
		if (seen.has(issue.number)) return false;
		seen.add(issue.number);
		return true;
	});

	return {
		issues: deduped.slice(0, 10).map((issue) => ({
			number: issue.number,
			title: issue.title,
			url: issue.url,
			state: issue.state,
			labels: issue.labels?.map((l) => l.name) ?? [],
			createdAt: issue.createdAt,
			author: issue.author?.login ?? 'unknown',
			commentCount: 0,
		})),
	};
}

/** Subscribe to an existing issue: add a +1 reaction and an optional comment. */
export async function subscribeFeedbackIssue(payload: {
	issueNumber: number;
	comment?: string;
	allowSecrets?: boolean;
}): Promise<FeedbackSubmitResponse> {
	const { issueNumber, comment } = payload;
	if (!issueNumber || typeof issueNumber !== 'number') {
		return { success: false, error: 'Invalid issue number.' };
	}

	// Screened before the +1, so a refusal leaves nothing behind on the issue.
	if (comment && comment.trim() && payload.allowSecrets !== true) {
		const screen = await screenForSecrets([{ source: 'Comment', text: comment }]);
		if (screen.findings.length > 0) {
			return secretScreenRefusal(screen.findings, 'the comment', screen.note);
		}
	}

	// Add a +1 reaction to show interest
	await execFileNoThrow(
		await resolveFeedbackGhCommand(),
		[
			'api',
			`repos/RunMaestro/Maestro/issues/${issueNumber}/reactions`,
			'--method',
			'POST',
			'-f',
			'content=+1',
		],
		undefined,
		getExpandedEnv()
	);

	// Add a comment if provided
	if (comment && comment.trim()) {
		const commentResult = await execFileNoThrow(
			await resolveFeedbackGhCommand(),
			[
				'issue',
				'comment',
				String(issueNumber),
				'-R',
				'RunMaestro/Maestro',
				'--body',
				comment.trim(),
			],
			undefined,
			getExpandedEnv()
		);

		if (commentResult.exitCode !== 0) {
			return ghFailureResult(commentResult.stderr, 'Failed to add comment.');
		}
	}

	return { success: true };
}

/**
 * The issue's free-text fields as named parts for the secret screen, so a
 * finding says which field it is in. Both submit forms publish these same five.
 */
function feedbackTextParts(fields: {
	summary?: string;
	expected?: string;
	actual?: string;
	steps?: string;
	context?: string;
}): SecretScreenPart[] {
	return [
		{ source: 'Summary', text: fields.summary ?? '' },
		{ source: 'Expected', text: fields.expected ?? '' },
		{ source: 'Actual', text: fields.actual ?? '' },
		{ source: 'Steps', text: fields.steps ?? '' },
		{ source: 'Context', text: fields.context ?? '' },
	];
}

/** Legacy one-shot submit: create a structured GitHub issue directly. */
export async function submitFeedback(
	rawPayload: FeedbackSubmitPayload
): Promise<FeedbackSubmitResponse> {
	if (!rawPayload || typeof rawPayload !== 'object') {
		return { success: false, error: 'Feedback payload is missing.' };
	}

	const { sessionId, category, agentProvider, sshRemoteEnabled, attachments } = rawPayload;
	if (!sessionId || typeof sessionId !== 'string') {
		return { success: false, error: 'No target agent was selected.' };
	}
	if (!isFeedbackCategory(category)) {
		return { success: false, error: 'Feedback type is invalid.' };
	}

	const summaryResult = readRequiredField(rawPayload.summary, 'Summary', MAX_SUMMARY_LENGTH);
	if (summaryResult.error) {
		return { success: false, error: summaryResult.error };
	}

	const expectedBehaviorResult = readRequiredField(
		rawPayload.expectedBehavior,
		category === 'bug_report' ? 'Expected behavior' : 'Desired outcome',
		MAX_FEEDBACK_FIELD_LENGTH
	);
	if (expectedBehaviorResult.error) {
		return { success: false, error: expectedBehaviorResult.error };
	}

	const detailsResult = readRequiredField(
		rawPayload.details,
		category === 'bug_report' ? 'Actual behavior' : 'Details',
		MAX_FEEDBACK_FIELD_LENGTH
	);
	if (detailsResult.error) {
		return { success: false, error: detailsResult.error };
	}

	const reproductionStepsResult =
		category === 'bug_report'
			? readRequiredField(
					rawPayload.reproductionSteps,
					'Steps to reproduce',
					MAX_FEEDBACK_FIELD_LENGTH
				)
			: readOptionalField(
					rawPayload.reproductionSteps,
					'Steps to reproduce',
					MAX_FEEDBACK_FIELD_LENGTH
				);
	if (reproductionStepsResult.error) {
		return { success: false, error: reproductionStepsResult.error };
	}

	const additionalContextResult = readOptionalField(
		rawPayload.additionalContext,
		'Additional context',
		MAX_FEEDBACK_FIELD_LENGTH
	);
	if (additionalContextResult.error) {
		return { success: false, error: additionalContextResult.error };
	}

	const normalizedAttachments = Array.isArray(attachments)
		? attachments.filter(
				(attachment): attachment is FeedbackAttachmentInput =>
					Boolean(attachment) &&
					typeof attachment.name === 'string' &&
					typeof attachment.dataUrl === 'string' &&
					attachment.dataUrl.startsWith('data:image/')
			)
		: [];
	const normalizedPayload: FeedbackSubmitPayload = {
		sessionId,
		category,
		summary: summaryResult.value!,
		expectedBehavior: expectedBehaviorResult.value!,
		details: detailsResult.value!,
		reproductionSteps: reproductionStepsResult.value,
		additionalContext: additionalContextResult.value,
		agentProvider:
			typeof agentProvider === 'string' ? sanitizeTextInput(agentProvider).slice(0, 80) : undefined,
		sshRemoteEnabled: typeof sshRemoteEnabled === 'boolean' ? sshRemoteEnabled : undefined,
		attachments: normalizedAttachments,
	};
	if (rawPayload.allowSecrets !== true) {
		const screen = await screenForSecrets(
			feedbackTextParts({
				summary: normalizedPayload.summary,
				expected: normalizedPayload.expectedBehavior,
				actual: normalizedPayload.details,
				steps: normalizedPayload.reproductionSteps,
				context: normalizedPayload.additionalContext,
			})
		);
		if (screen.findings.length > 0) {
			return secretScreenRefusal(screen.findings, 'the feedback', screen.note);
		}
	}
	const { markdown, warnings } = await uploadAttachments(normalizedAttachments, {
		degrade: true,
	});
	await ensureFeedbackLabel();
	const environment = buildEnvironmentSummary(normalizedPayload);

	const bodyPath = feedbackTempPath('maestro-feedback-body', '.md');
	try {
		await fs.writeFile(bodyPath, buildIssueBody(normalizedPayload, environment, markdown), 'utf8');
		const issueCreate = await execFileNoThrow(
			await resolveFeedbackGhCommand(),
			[
				'issue',
				'create',
				'-R',
				'RunMaestro/Maestro',
				'--title',
				buildIssueTitle(normalizedPayload.category, normalizedPayload.summary),
				'--body-file',
				bodyPath,
				'--label',
				'Maestro-feedback',
			],
			undefined,
			getExpandedEnv()
		);
		if (issueCreate.exitCode !== 0) {
			return { ...ghFailureResult(issueCreate.stderr, 'Failed to create GitHub issue.'), warnings };
		}

		const issueUrl = issueCreate.stdout.trim();
		if (issueUrl) {
			await recordSubmittedIssue({
				issueUrl,
				title: buildIssueTitle(normalizedPayload.category, normalizedPayload.summary),
				category: normalizedPayload.category,
			});
		}

		return { success: true, ...(warnings.length > 0 ? { warnings } : {}) };
	} finally {
		await fs.unlink(bodyPath).catch(() => {});
	}
}

/**
 * Build the system prompt for the feedback interview agent. `cliManager`
 * lets the prompt say whether maestro-cli diagnostics are actually reachable.
 */
export async function buildFeedbackConversationPrompt(
	cliManager?: MaestroCliManager
): Promise<{ prompt: string; environment: string; cwd: string }> {
	const promptTemplate = getPrompt('feedback-conversation');

	const platformLabel = getPlatformLabel(process.platform);
	const osVersion = typeof os.version === 'function' ? os.version() : '';
	const release = os.release();
	const operatingSystem = osVersion
		? `${platformLabel} (${osVersion}, ${release})`
		: `${platformLabel} (${release})`;

	const environmentLines = [
		`- Maestro version: ${app.getVersion()}`,
		`- Operating system: ${operatingSystem}`,
		`- Install source: ${inferInstallSource()}`,
		`- Maestro user data: ${app.getPath('userData')}`,
		await describeDebugLog(),
	];

	// Tell the agent whether maestro-cli is actually reachable. Advertising
	// verbs it cannot run wastes a diagnostic budget on ENOENT.
	if (cliManager) {
		try {
			const status = await cliManager.checkStatus();
			environmentLines.push(
				status.installed && status.commandPath
					? `- maestro-cli: available at ${status.commandPath}`
					: '- maestro-cli: NOT installed - skip the maestro-cli diagnostics below and read the log file instead'
			);
		} catch (error) {
			// A status probe failure is not a feedback failure. Note it and move on.
			logger.warn('Failed to probe maestro-cli status for feedback prompt', LOG_CONTEXT, {
				error: String(error),
			});
		}
	}

	const environment = environmentLines.join('\n');
	const liveState = formatLiveDiagnosisForPrompt(await captureFeedbackLiveDiagnosis());
	let prompt = promptTemplate.replace('{{ENVIRONMENT}}', environment);
	// A customized prompt may predate the placeholder; the state still belongs in it.
	prompt = prompt.includes('{{LIVE_STATE}}')
		? prompt.replace('{{LIVE_STATE}}', liveState)
		: `${prompt}\n\n## Live App State\n\n${liveState}`;

	// Diagnostics run from the user's home directory rather than the app's
	// cwd (which is `/` for a Finder-launched .app, where nothing useful
	// resolves). Home also keeps the agent out of whatever project the user
	// happens to have open - the prompt scopes it to Maestro's own logs and
	// config, and starting it away from their source reinforces that.
	return { prompt, environment, cwd: os.homedir() };
}

/**
 * File a structured GitHub issue from the conversational form. When
 * `includeDebugPackage` is set and `debugPackageDeps` is available, a support
 * package is generated, uploaded, and linked from the issue.
 */
export async function submitFeedbackConversation(
	payload: FeedbackConversationSubmitPayload,
	debugPackageDeps?: DebugPackageDependencies
): Promise<FeedbackSubmitResponse> {
	if (!isFeedbackCategory(payload.category)) {
		return { success: false, error: 'Invalid feedback category.' };
	}

	const summaryField = readRequiredField(payload.summary, 'Summary', MAX_SUMMARY_LENGTH);
	if (summaryField.error) return { success: false, error: summaryField.error };

	const expectedField = readRequiredField(
		payload.expectedBehavior,
		'Expected Behavior',
		MAX_FEEDBACK_FIELD_LENGTH
	);
	if (expectedField.error) return { success: false, error: expectedField.error };

	const actualField = readRequiredField(
		payload.actualBehavior,
		'Actual Behavior',
		MAX_FEEDBACK_FIELD_LENGTH
	);
	if (actualField.error) return { success: false, error: actualField.error };

	const reproField = readOptionalField(
		payload.reproductionSteps,
		'Reproduction Steps',
		MAX_FEEDBACK_FIELD_LENGTH
	);
	if (reproField.error) return { success: false, error: reproField.error };

	const contextField = readOptionalField(
		payload.additionalContext,
		'Additional Context',
		MAX_FEEDBACK_FIELD_LENGTH
	);
	if (contextField.error) return { success: false, error: contextField.error };

	const environment = buildEnvironmentSummary({
		sessionId: 'conversation',
		category: payload.category,
		summary: summaryField.value!,
		expectedBehavior: expectedField.value!,
		details: actualField.value!,
		agentProvider: payload.agentProvider,
		sshRemoteEnabled: payload.sshRemoteEnabled,
	});

	// Secret screen, before anything is uploaded. The issue text and the
	// support package are screened together so a refusal lists every finding at
	// once, and a refusal uploads nothing: no screenshots, no package, no issue.
	const allowSecrets = payload.allowSecrets === true;
	const findings: SecretFinding[] = [];
	let secretScreenNote: string | undefined;
	if (!allowSecrets) {
		const screen = await screenForSecrets(
			feedbackTextParts({
				summary: summaryField.value,
				expected: expectedField.value,
				actual: actualField.value,
				steps: reproField.value,
				context: contextField.value,
			})
		);
		findings.push(...screen.findings);
		secretScreenNote = screen.note;
	}

	// Live state as of filing: an anonymized section on the issue, and the Auto
	// Run counters the support package cannot read on its own (they live only in
	// the renderer, so a package built here used to ship that section empty).
	const liveDiagnosis = await captureFeedbackLiveDiagnosis();

	// Generate the debug package if requested. It screens its own contents and
	// writes no zip when it finds something.
	let debugPackagePath: string | undefined;
	if (payload.includeDebugPackage && debugPackageDeps) {
		try {
			const packageResult = await generateDebugPackage(os.tmpdir(), debugPackageDeps, {
				allowSecrets,
			});
			if (packageResult.secretFindings?.length) {
				findings.push(...packageResult.secretFindings);
				secretScreenNote ??= packageResult.secretScreenNote;
			} else if (packageResult.success && packageResult.path) {
				debugPackagePath = packageResult.path;
			}
		} catch (e) {
			void captureException(e);
			logger.warn(`Failed to generate debug package: ${e}`, LOG_CONTEXT);
		}
	}
	const discardDebugPackage = async (): Promise<void> => {
		if (debugPackagePath) await fs.unlink(debugPackagePath).catch(() => {});
		debugPackagePath = undefined;
	};

	if (findings.length > 0) {
		await discardDebugPackage();
		return secretScreenRefusal(findings, 'the feedback', secretScreenNote);
	}

	// Upload attachments
	const normalizedAttachments = Array.isArray(payload.attachments)
		? payload.attachments.filter(
				(a): a is FeedbackAttachmentInput =>
					Boolean(a) &&
					typeof a.name === 'string' &&
					typeof a.dataUrl === 'string' &&
					a.dataUrl.startsWith('data:image/')
			)
		: [];

	// Identity of what the user is filing, from the raw payload so it matches the
	// fingerprint the renderer computed for the same report (the sanitized values
	// below are for the issue body, not for identity). A report that changed after
	// review is refused, and so is one this process already filed: both would
	// otherwise open an issue the user did not agree to, or a duplicate of one
	// they did.
	const rawField = (value: unknown) => (typeof value === 'string' ? value : '');
	const fingerprint = feedbackReportFingerprint({
		category: payload.category,
		summary: rawField(payload.summary),
		expectedBehavior: rawField(payload.expectedBehavior),
		actualBehavior: rawField(payload.actualBehavior),
		reproductionSteps: rawField(payload.reproductionSteps),
		additionalContext: rawField(payload.additionalContext),
		includeDebugPackage: Boolean(payload.includeDebugPackage),
		attachments: normalizedAttachments,
	});
	if (
		typeof payload.reviewedFingerprint === 'string' &&
		payload.reviewedFingerprint !== fingerprint
	) {
		await discardDebugPackage();
		return {
			success: false,
			error: 'The report changed after you reviewed it. Review it again before submitting.',
		};
	}
	if (inFlightReportFingerprints.has(fingerprint)) {
		await discardDebugPackage();
		return {
			success: false,
			error: 'This report is already being filed.',
		};
	}
	if (filedReportFingerprints.has(fingerprint)) {
		await discardDebugPackage();
		return {
			success: false,
			error: 'This report has already been filed. Start a new report to file another issue.',
		};
	}

	// Claim it before the first await so a second submit during the uploads and
	// issue creation is refused instead of filing a duplicate. The finally below
	// releases only this report's claim unless the issue was created, where it
	// stays filed.
	inFlightReportFingerprints.add(fingerprint);
	try {
		// The trace path comes from the caller (the renderer, or the web bridge
		// through `feedback_submit`), and the file it names is uploaded to a public
		// repo and then deleted. Only a bundle Maestro captured passes. A refusal
		// stops the whole submit before anything is uploaded, and nothing is
		// deleted. Below, the trace is read and deleted at the checked real path.
		let performanceTracePath: string | null = null;
		const requestedTracePath: unknown = payload.performanceTracePath;
		if (
			requestedTracePath !== undefined &&
			requestedTracePath !== null &&
			requestedTracePath !== ''
		) {
			const trace = await checkFeedbackTraceBundle(requestedTracePath);
			if (!trace.ok) {
				logger.warn(`Refused performanceTracePath: ${trace.reason}`, LOG_CONTEXT);
				return {
					success: false,
					error: `Refused performanceTracePath: ${trace.reason}. Remove the performance trace and capture a new one.`,
				};
			}
			performanceTracePath = trace.realPath;
		}

		// An upload failure is reported as a result, not thrown: a throw crosses IPC
		// as "Error invoking remote method ...", burying the gh guidance it carries.
		// A failed screenshot degrades to a warning so the rest of the report still
		// files, and screenshots that did upload keep their links.
		let attachmentMarkdown: string;
		const warnings: string[] = [];
		try {
			const result = await uploadAttachments(normalizedAttachments, { degrade: true });
			attachmentMarkdown = result.markdown;
			warnings.push(...result.warnings);
		} catch (error) {
			if (error instanceof GhCommandError && error.needsGhLogin) {
				return {
					success: false,
					error: error.message,
					needsGhLogin: true,
				};
			}
			warnings.push(
				'Screenshots could not be uploaded, so they are not included in the report.' +
					(error instanceof Error ? ` (${error.message})` : '')
			);
			attachmentMarkdown =
				normalizedAttachments.length > 0
					? '_Screenshots were attached in Maestro but could not be uploaded._'
					: 'None';
		}

		// Upload the debug package generated (and screened) above. A requested
		// package with no path was not built, since a package with findings
		// already refused the whole report.
		let debugPackageMarkdown = '';
		if (debugPackagePath) {
			try {
				debugPackageMarkdown = await uploadFeedbackZip(
					debugPackagePath,
					'maestro-debug-package.zip'
				);
			} catch (e) {
				void captureException(e);
				logger.warn(`Failed to upload debug package: ${e}`, LOG_CONTEXT);
			} finally {
				await discardDebugPackage();
			}
			if (!debugPackageMarkdown) {
				warnings.push(
					'The support package could not be uploaded, so it is not included in the report.'
				);
			}
		} else if (payload.includeDebugPackage && debugPackageDeps) {
			warnings.push('The support package could not be built, so it is not included in the report.');
		}

		// Upload performance trace if one was captured from the modal. The temp
		// zip is kept until the issue is created, so a failed create can be
		// retried with the same trace. If the user closes instead, the renderer
		// discards it (it only marks the trace consumed on success).
		let performanceTraceMarkdown = '';
		if (performanceTracePath) {
			try {
				performanceTraceMarkdown = await uploadFeedbackZip(
					performanceTracePath,
					'maestro-performance-trace.zip'
				);
				if (!performanceTraceMarkdown) {
					warnings.push(
						'The performance trace could not be uploaded, so it is not included in the report.'
					);
				}
			} catch (e) {
				void captureException(e);
				logger.warn(`Failed to upload performance trace: ${e}`, LOG_CONTEXT);
				warnings.push(
					'The performance trace could not be uploaded, so it is not included in the report.'
				);
			}
		}

		// Build issue body
		const liveDiagnosisMarkdown = formatLiveDiagnosisForIssue(liveDiagnosis);
		const title = buildIssueTitle(payload.category, summaryField.value!);
		const isBug = payload.category === 'bug_report';
		const sections = [
			`## Summary\n${summaryField.value!}`,
			buildEnvironmentSection(environment),
			isBug ? `## Steps to Reproduce\n${reproField.value || 'Not provided.'}` : null,
			`## ${isBug ? 'Expected Behavior' : 'Desired Outcome'}\n${expectedField.value!}`,
			`## ${isBug ? 'Actual Behavior' : 'Details'}\n${actualField.value!}`,
			contextField.value ? `## Additional Context\n${contextField.value}` : null,
			liveDiagnosisMarkdown ? `## Live Diagnosis\n${liveDiagnosisMarkdown}` : null,
			attachmentMarkdown ? `## Screenshots / Recordings\n${attachmentMarkdown}` : null,
			debugPackageMarkdown ? `## Support Package\n${debugPackageMarkdown}` : null,
			performanceTraceMarkdown ? `## Performance Trace\n${performanceTraceMarkdown}` : null,
		]
			.filter(Boolean)
			.join('\n\n');

		// Ensure label and create issue
		try {
			await ensureFeedbackLabel();
		} catch {
			// Continue without label
		}

		const bodyFile = feedbackTempPath('maestro-feedback', '.md');
		await fs.writeFile(bodyFile, sections, 'utf-8');

		try {
			const issueCreate = await execFileNoThrow(
				await resolveFeedbackGhCommand(),
				[
					'issue',
					'create',
					'-R',
					'RunMaestro/Maestro',
					'--title',
					title,
					'--body-file',
					bodyFile,
					'--label',
					'Maestro-feedback',
				],
				undefined,
				getExpandedEnv()
			);

			if (issueCreate.exitCode !== 0) {
				return {
					...ghFailureResult(issueCreate.stderr, 'Failed to create GitHub issue.'),
					warnings,
				};
			}

			// gh issue create prints the issue URL to stdout
			const issueUrl = issueCreate.stdout.trim();
			if (issueUrl) {
				await recordSubmittedIssue({ issueUrl, title, category: payload.category });
			}
			filedReportFingerprints.add(fingerprint);
			// The issue exists, so the trace has served its purpose. If creation
			// failed above, it is kept (and stays registered) for the retry.
			if (performanceTracePath) {
				let removed = false;
				try {
					await fs.unlink(performanceTracePath);
					removed = true;
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
						removed = true;
					}
				}
				if (removed) {
					forgetFeedbackTraceBundle(performanceTracePath);
				}
			}
			return {
				success: true,
				issueUrl: issueUrl || undefined,
				...(warnings.length > 0 ? { warnings } : {}),
			};
		} finally {
			await fs.unlink(bodyFile).catch(() => {});
		}
	} finally {
		// Any exit before the upload above (a gh login refusal) leaves the zip.
		await discardDebugPackage();
		inFlightReportFingerprints.delete(fingerprint);
	}
}

/** Compose the one-shot feedback prompt, uploading any screenshots first. */
export async function composeFeedbackPromptFromText(payload: {
	feedbackText: string;
	attachments?: FeedbackAttachmentInput[];
}): Promise<{ prompt: string }> {
	const { feedbackText, attachments } = payload;
	const trimmedFeedback = typeof feedbackText === 'string' ? feedbackText.trim() : '';
	if (!trimmedFeedback) {
		throw new Error('Feedback cannot be empty.');
	}
	if (trimmedFeedback.length > 5000) {
		throw new Error('Feedback exceeds the maximum length (5000).');
	}

	const normalizedAttachments = Array.isArray(attachments)
		? attachments.filter(
				(attachment): attachment is FeedbackAttachmentInput =>
					Boolean(attachment) &&
					typeof attachment.name === 'string' &&
					typeof attachment.dataUrl === 'string' &&
					attachment.dataUrl.startsWith('data:image/')
			)
		: [];

	const { prompt } = await composeFeedbackPrompt(trimmedFeedback, normalizedAttachments);

	return { prompt };
}

/** Persisted feedback drafts, most-recently-updated first. */
export async function listFeedbackDrafts(): Promise<{ drafts: FeedbackDraft[] }> {
	const drafts = await readDrafts();
	drafts.sort((a, b) => b.updatedAt - a.updatedAt);
	return { drafts };
}

/**
 * Upsert a draft by id (a new one is minted when missing), then persist the
 * trimmed, most-recent-first list. With `baseUpdatedAt`, a stored draft that
 * changed since the copy the editor started from is kept, and this save
 * becomes a new draft beside it: two windows can hold the same draft, and the
 * one saving second must not put its older text over the other's. With
 * `ifMissing`, a draft still stored is left as it is (see
 * `FeedbackDraftSaveOptions.ifMissing`). Rejects, writing nothing, when the
 * draft would not survive the trim.
 */
export async function saveFeedbackDraft(
	draft: unknown,
	options?: unknown
): Promise<FeedbackDraftSaveResult<FeedbackDraft>> {
	const incoming = normalizeDraft(draft);
	const baseUpdatedAt = readBaseUpdatedAt(options);
	const ifMissing = readIfMissing(options);
	return enqueueDraftWrite(async () => {
		const drafts = await readDrafts();
		const now = Date.now();
		let index = drafts.findIndex((d) => d.id === incoming.id);
		if (ifMissing && index >= 0) return { draft: drafts[index], kept: true };
		if (index >= 0 && baseUpdatedAt !== undefined && drafts[index].updatedAt !== baseUpdatedAt) {
			incoming.id = generateUUID();
			index = -1;
		}
		let saved: FeedbackDraft;
		if (index >= 0) {
			saved = {
				...drafts[index],
				...incoming,
				createdAt: drafts[index].createdAt,
				// Past the stored stamp even within one millisecond, so every save
				// leaves a stamp that `baseUpdatedAt` can tell apart.
				updatedAt: Math.max(now, drafts[index].updatedAt + 1),
			};
			drafts[index] = saved;
		} else {
			// Past every stored stamp, so the trim below cannot drop the draft this
			// call adds when the stored stamps run ahead of the clock (it was set
			// back after they were written).
			const newest = drafts.reduce(
				(max, d) =>
					typeof d.updatedAt === 'number' && Number.isFinite(d.updatedAt)
						? Math.max(max, d.updatedAt)
						: max,
				-Infinity
			);
			saved = { ...incoming, createdAt: now, updatedAt: Math.max(now, newest + 1) };
			drafts.push(saved);
		}
		drafts.sort((a, b) => b.updatedAt - a.updatedAt);
		const retained = drafts.slice(0, MAX_DRAFTS);
		// A draft reported as saved must be on disk. The stamps above keep it in
		// the newest MAX_DRAFTS; a stored stamp that is not a number can still
		// sort it out, and then the save fails rather than claim text it dropped.
		if (!retained.some((d) => d.id === saved.id)) {
			throw new Error('The Feedback draft could not be kept within the saved-draft limit.');
		}
		await writeDrafts(retained);
		return { draft: saved };
	});
}

/** The `baseUpdatedAt` save option, when the caller sent a usable one. */
function readBaseUpdatedAt(options: unknown): number | undefined {
	if (!options || typeof options !== 'object') return undefined;
	const value = (options as { baseUpdatedAt?: unknown }).baseUpdatedAt;
	return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Whether the caller asked for an `ifMissing` save. */
function readIfMissing(options: unknown): boolean {
	return (
		!!options &&
		typeof options === 'object' &&
		(options as { ifMissing?: unknown }).ifMissing === true
	);
}

/**
 * The ids of the stored drafts, read in turn with the writes so a save still
 * queued lands first. A restart's last check uses it to confirm that every
 * draft an open editor holds is still stored.
 */
export async function storedFeedbackDraftIds(): Promise<Set<string>> {
	return enqueueDraftWrite(async () => new Set((await readDrafts()).map((d) => d.id)));
}

/** Delete a draft by id, then persist the remaining list. */
export async function deleteFeedbackDraft(id: string): Promise<void> {
	await enqueueDraftWrite(async () => {
		const drafts = await readDrafts();
		await writeDrafts(drafts.filter((d) => d.id !== id));
	});
}

/** Submitted-issue history, most-recent-first. */
export async function listSubmittedIssues(): Promise<{ issues: SubmittedIssue[] }> {
	const issues = await readSubmittedIssues();
	issues.sort((a, b) => b.submittedAt - a.submittedAt);
	return { issues };
}

/** Delete one history record locally (does not touch GitHub). */
export async function deleteSubmittedIssue(issueNumber: number): Promise<void> {
	await enqueueSubmittedIssuesWrite(async () => {
		const issues = await readSubmittedIssues();
		await writeSubmittedIssues(issues.filter((i) => i.number !== issueNumber));
	});
}

/**
 * Refresh open/closed state for stored issues via one gh GraphQL call. Falls
 * back to the cached list unchanged on any gh/network/auth error.
 */
export async function refreshSubmittedIssueStates(): Promise<{ issues: SubmittedIssue[] }> {
	const stored = await readSubmittedIssues();
	stored.sort((a, b) => b.submittedAt - a.submittedAt);
	if (stored.length === 0) return { issues: stored };

	const states = await fetchIssueStates(stored.map((i) => i.number));
	if (!states) return { issues: stored };

	const now = Date.now();
	const next = stored.map((issue) => {
		const state = states.get(issue.number);
		return state ? { ...issue, state, lastCheckedAt: now } : issue;
	});
	// Re-read before persisting so a concurrent delete is not clobbered.
	await enqueueSubmittedIssuesWrite(async () => {
		const current = await readSubmittedIssues();
		const byNumber = new Map(next.map((i) => [i.number, i]));
		await writeSubmittedIssues(current.map((i) => byNumber.get(i.number) ?? i));
	});
	return { issues: next };
}
