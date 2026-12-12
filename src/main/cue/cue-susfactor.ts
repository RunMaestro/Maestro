/**
 * 0DIN.ai SusFactor pre-flight check for attacker-controllable Cue input.
 *
 * Cue ingests GitHub issue/PR/review/branch/label/comment text and inbound
 * `webhook.received` deliveries and hands them to an agent.
 *
 * Two-step API: exchange the long-lived `ODIN_API_TOKEN` for a short-lived JWT
 * (900s TTL), then POST content to the sus endpoint. The JWT is cached and
 * refreshed at {@link JWT_REFRESH_AFTER_MS} or on a 401.
 *
 * ## Why chunked scoring and truncation alignment are mandatory
 *
 * The classifier scores a whole document, so padding dilutes an injection into
 * invisibility. Splitting into 400-char overlapping chunks keeps buried
 * injections visible. To close the >20K truncation bypass (F-04), attacker-
 * controllable payloads are aligned to {@link MAX_SCORED_CHARS} (or configured
 * `susfactor_max_chars`) BEFORE both scoring and template context injection so
 * the agent never receives unscanned tail bytes.
 *
 * ## Failure policy
 *
 * SusFactor is optional until it is connected. With no token, refused access
 * (401/403), or an API that cannot be reached (network error, timeout,
 * 502/503/504), the event is delivered unscreened and the run records why (see
 * {@link isSusFactorUnconnected}). `susfactor_fail_mode` never holds an event
 * for that, because a host without SusFactor would then run nothing.
 *
 * `susfactor_fail_mode` (`'closed' | 'escalate' | 'open'`) decides what happens
 * when SusFactor IS connected but gives no usable verdict (a chunk without a
 * score, a rejected or rate-limited request, an internal guard error):
 * - `'closed'`: block delivery.
 * - `'escalate'`: halt unguarded delivery and invoke escalation hook.
 * - `'open'`: log loudly and allow delivery, raising status notices (see
 *   {@link setSusFactorStatusNotifier}) so missing tokens or sustained 0DIN
 *   failures are never silent.
 * When scan requirement is `'required'` (e.g. enterprise policy), fail-closed
 * is forced for every case above, unconnected included, and empty-text
 * short-circuiting never bypasses mandatory checks. A score at or above the
 * threshold always blocks, whatever the mode.
 *
 * ## Where the token comes from
 *
 * `ODIN_API_TOKEN` in the environment wins. When it is unset, and the host has
 * opted in with {@link enableSusFactorKeyringFallback}, the OS credential store
 * is read (service `ODIN_API_TOKEN`, account = the OS user), so the token
 * survives a reboot without living in a plaintext file.
 */

import * as crypto from 'crypto';
import * as os from 'os';
import type { CueSusFactorFailMode } from '../../shared/cue/policy-contracts';
import type { CueEvent } from './cue-types';
import { mapWithConcurrency } from '../utils/concurrency';
import { fetchWithTimeout } from '../utils/fetchWithTimeout';
import { createAsyncKeyringEntry } from '../utils/keyring';

const ACCESS_TOKEN_URL = 'https://0din.ai/api/v1/access_tokens';
const SUS_URL = 'https://defense.0din.ai/api/v1/sus';

/** Per-request budget for a single sus call. */
const SUS_TIMEOUT_MS = 3_000;
/** The token exchange is on the critical path too, but it happens once per 750s. */
const TOKEN_TIMEOUT_MS = 5_000;
/** Total wall-clock budget for a SusFactor scoring pass (`PM-03` / `F-08`). */
export const SUSFACTOR_TOTAL_BUDGET_MS = 8_000;

/**
 * Refresh the JWT this long after issue. The endpoint reports `expires_in: 900`
 * (seconds); refreshing at 750s leaves a 150s margin so an in-flight batch
 * cannot straddle the expiry.
 */
const JWT_REFRESH_AFTER_MS = 750_000;

/**
 * Chunk width and overlap, in characters. The overlap exists so an injection
 * that straddles a boundary still lands whole inside one chunk - without it a
 * split payload is scored as two harmless halves.
 */
export const CHUNK_SIZE = 400;
export const CHUNK_OVERLAP = 100;

/** Parallel sus calls per item. Kept low - this sits in a polling loop. */
const SCORE_CONCURRENCY = 4;

/** Default hard cap on scored (and injected when active) characters per item. */
export const MAX_SCORED_CHARS = 20_000;

/** Upper bound for configurable `susfactor_max_chars`. */
export const MAX_CONFIGURABLE_SCORED_CHARS = 100_000;

export type SusFactorScanRequirement = 'optional' | 'required';

export type SusFactorUnavailableReason =
	| 'missing-token'
	| 'access-denied'
	| 'unreachable'
	| 'empty-scorable-text'
	| 'no-usable-score'
	| 'api-error'
	| 'guard-error';

/**
 * Whether the check could not run because SusFactor is not connected: no token,
 * credentials 0DIN refuses, or an API that cannot be reached. Such an event is
 * delivered unscreened unless a managed policy requires the scan.
 */
export function isSusFactorUnconnected(reason: SusFactorUnavailableReason): boolean {
	return reason === 'missing-token' || reason === 'access-denied' || reason === 'unreachable';
}

export interface SusFactorEscalationNotice {
	sessionId: string;
	subscriptionId: string;
	subscriptionName: string;
	event: { id: string; type: string; payload: Record<string, unknown> };
	itemRef: string;
	url?: string;
	contentHash: string;
	reason: SusFactorUnavailableReason;
	detail?: string;
}

export interface SusFactorFailOpenNotice {
	sessionId: string;
	subscriptionId: string;
	subscriptionName: string;
	eventType: string;
	itemRef: string;
	reason: SusFactorUnavailableReason;
	detail?: string;
}

export interface SusFactorGuardDetailedResult {
	allowed: boolean;
	outcome: 'allow' | 'block' | 'escalate';
	contentHash?: string;
	score?: number;
	reason?: SusFactorUnavailableReason | 'suspicious' | 'cached-block' | 'override';
}

export function resolveSusFactorMaxChars(configured?: number): number {
	if (typeof configured === 'number' && Number.isFinite(configured) && configured >= 1) {
		return Math.min(MAX_CONFIGURABLE_SCORED_CHARS, Math.floor(configured));
	}
	return MAX_SCORED_CHARS;
}

let scanRequirementProvider: (() => SusFactorScanRequirement) | null = null;

/** Register a host/enterprise provider for whether SusFactor scanning is mandatory. */
export function setSusFactorScanRequirementProvider(
	fn: (() => SusFactorScanRequirement) | null
): void {
	scanRequirementProvider = fn;
}

export interface SusFactorWaiverCheckInput {
	sessionId: string;
	subscriptionName: string;
	contentHash: string;
}

export type SusFactorWaiverVerifier = (
	input: SusFactorWaiverCheckInput
) =>
	| Promise<{ allowed: boolean; policyReceiptId?: string }>
	| { allowed: boolean; policyReceiptId?: string };

let susFactorWaiverVerifier: SusFactorWaiverVerifier | null = null;

/**
 * Register a verifier for `cue.risk.susfactor-bypass` waiver receipts (used by
 * tests or hosts that wire a custom policy service). Defaults to consulting
 * `getDesktopCuePolicyService()` so revoked or already-consumed waivers fail closed.
 */
export function setSusFactorWaiverVerifier(fn: SusFactorWaiverVerifier | null): void {
	susFactorWaiverVerifier = fn;
}

async function verifyAndConsumeSusFactorBypassWaiver(
	input: SusFactorWaiverCheckInput
): Promise<{ allowed: boolean; policyReceiptId?: string }> {
	if (susFactorWaiverVerifier) {
		return susFactorWaiverVerifier(input);
	}
	try {
		const { getDesktopCuePolicyService } = await import('./policy/cue-policy-runtime');
		const policyService = getDesktopCuePolicyService();
		if (!policyService) {
			return { allowed: false };
		}
		const svcWithVerify = policyService as typeof policyService & {
			verifyAndConsumeSusFactorWaiver?: (
				req: SusFactorWaiverCheckInput
			) => Promise<{ allowed: boolean; policyReceiptId?: string }>;
		};
		if (typeof svcWithVerify.verifyAndConsumeSusFactorWaiver === 'function') {
			return await svcWithVerify.verifyAndConsumeSusFactorWaiver(input);
		}
		const decision = await policyService.evaluateAction({
			policyId: 'cue.risk.susfactor-bypass',
			chokePoint: 'trigger-admit',
			sessionId: input.sessionId,
			subscriptionName: input.subscriptionName,
			contentHash: input.contentHash,
			consumeOnceWaiver: true,
		});
		return {
			allowed: decision.allowed,
			...(decision.policyReceiptId ? { policyReceiptId: decision.policyReceiptId } : {}),
		};
	} catch {
		return { allowed: false };
	}
}

/** Whether SusFactor scanning is currently mandatory (fails closed if provider throws). */
export function currentSusFactorScanRequirement(): SusFactorScanRequirement {
	try {
		return scanRequirementProvider?.() ?? 'optional';
	} catch {
		return 'required';
	}
}

export interface SusFactorVerdict {
	/** Highest score across all chunks. */
	score: number;
	/** Number of chunks actually scored. */
	chunks: number;
	/** True when {@link score} met or exceeded the configured threshold. */
	suspicious: boolean;
	/** sha256 of the exact text scored - the dedup/override key. */
	contentHash: string;
}

export interface SusFactorBlockNotice {
	sessionId: string;
	subscriptionName: string;
	eventType: string;
	/** Human-readable item reference, e.g. `owner/repo#412`. */
	itemRef: string;
	url?: string;
	score: number;
	contentHash: string;
}

type Logger = (level: string, message: string, data?: unknown) => void;

// ─── Notifier registration ───────────────────────────────────────────────────

/**
 * The block notification has to reach the renderer, but the poller and its
 * trigger source are constructed far from anything holding a `BrowserWindow`,
 * and Cue injects rather than reaching for globals. Registering the emitter
 * once at engine setup keeps the plumbing to a single call site, matching the
 * module-level state already used by `cue-db` and `cue-active-state`.
 */
let notifier: ((notice: SusFactorBlockNotice) => void) | null = null;

export function setSusFactorNotifier(fn: ((notice: SusFactorBlockNotice) => void) | null): void {
	notifier = fn;
}

export function emitSusFactorBlockNotice(notice: SusFactorBlockNotice): void {
	// Advisory: a missing or throwing notifier must never fail the poll.
	try {
		notifier?.(notice);
	} catch {
		/* notifier is best-effort */
	}
}

/**
 * The check is enabled but is not actually running.
 *
 * - `unconfigured`: no token in the environment or the credential store.
 * - `failing`: {@link FAIL_OPEN_STREAK_NOTICE} items in a row failed open
 *   (timeout, 5xx, rejected token, no usable score).
 *
 * Each kind is raised once, then stays quiet until the check recovers: a token
 * appears, or an item scores.
 */
export interface SusFactorStatusNotice {
	kind: 'unconfigured' | 'failing';
	/** The agent whose subscription hit the condition, for the click target. */
	sessionId: string;
	subscriptionName: string;
	/** The last failure message, for `failing`. */
	detail?: string;
}

/** Consecutive fail-open results before the `failing` notice is raised. */
export const FAIL_OPEN_STREAK_NOTICE = 3;

let statusNotifier: ((notice: SusFactorStatusNotice) => void) | null = null;
let unconfiguredNoticeRaised = false;
let failingNoticeRaised = false;
let failOpenStreak = 0;
let lastFailOpenDetail: string | null = null;

export function setSusFactorStatusNotifier(
	fn: ((notice: SusFactorStatusNotice) => void) | null
): void {
	statusNotifier = fn;
}

function emitStatusNotice(notice: SusFactorStatusNotice): void {
	try {
		statusNotifier?.(notice);
	} catch {
		/* notifier is best-effort */
	}
}

/** Exposed for tests - forgets which status notices were already raised. */
export function resetSusFactorStatus(): void {
	unconfiguredNoticeRaised = false;
	failingNoticeRaised = false;
	failOpenStreak = 0;
	lastFailOpenDetail = null;
}

// ─── Token cache ─────────────────────────────────────────────────────────────

let cachedJwt: string | null = null;
let cachedJwtAt = 0;

/** Exposed for tests - drops the cached JWT so the next call re-exchanges. */
export function resetSusFactorTokenCache(): void {
	cachedJwt = null;
	cachedJwtAt = 0;
	keyringToken = null;
	keyringCheckedAt = Number.NEGATIVE_INFINITY;
	keyringRead = null;
}

/** Credential-store service the token is read from when the environment has none. */
export const ODIN_TOKEN_KEYRING_SERVICE = 'ODIN_API_TOKEN';

/**
 * How long a credential-store MISS is trusted. A hit is kept for the process
 * lifetime; a miss is re-read this often so a token added after launch is
 * picked up without a restart, without a native call on every poll.
 */
const KEYRING_MISS_RECHECK_MS = 5 * 60_000;

/** Null until the host opts in, so unit tests never touch the real store. */
let keyringReader: (() => Promise<string | null>) | null = null;
let keyringToken: string | null = null;
let keyringCheckedAt = Number.NEGATIVE_INFINITY;
let keyringRead: Promise<void> | null = null;

async function readTokenFromKeyring(): Promise<string | null> {
	let account: string;
	try {
		account = os.userInfo().username;
	} catch {
		return null;
	}
	const entry = createAsyncKeyringEntry(ODIN_TOKEN_KEYRING_SERVICE, account);
	if (!entry) return null;
	try {
		return (await entry.getPassword()) ?? null;
	} catch {
		// Locked keychain, no keyring daemon, or access denied: same as unset.
		return null;
	}
}

/**
 * Read the credential store in the background. The read is async on purpose:
 * an item created outside Maestro (`security add-generic-password` without
 * `-T`) makes macOS ask before Maestro may read it, and a synchronous read
 * would hold the main process until someone answers. Callers never wait on
 * it; {@link readKeyringToken} serves whatever the last read found. Resolves
 * when the read settles (tests await it).
 */
export function refreshSusFactorKeyringToken(): Promise<void> {
	if (!keyringReader) return Promise.resolve();
	if (keyringRead) return keyringRead;
	const reader = keyringReader;
	keyringCheckedAt = Date.now();
	keyringRead = reader()
		.catch(() => null)
		.then((raw) => {
			// A newer opt-in (or opt-out) replaced the reader: drop this answer.
			if (keyringReader !== reader) return;
			keyringToken = raw && raw.trim() !== '' ? raw.trim() : null;
		})
		.finally(() => {
			keyringRead = null;
		});
	return keyringRead;
}

/**
 * Let the token come from the OS credential store when `ODIN_API_TOKEN` is not
 * in the environment. The desktop main process calls this once at startup,
 * which starts the first read right away. `reader` is injectable for tests;
 * pass null to turn the fallback off.
 */
export function enableSusFactorKeyringFallback(
	reader: (() => Promise<string | null>) | null = readTokenFromKeyring
): void {
	keyringReader = reader;
	keyringToken = null;
	keyringCheckedAt = Number.NEGATIVE_INFINITY;
	keyringRead = null;
	if (reader && !process.env.ODIN_API_TOKEN?.trim()) void refreshSusFactorKeyringToken();
}

/** True while the first credential-store read has not answered yet. */
function keyringReadPending(): boolean {
	return keyringRead !== null && keyringToken === null;
}

function readKeyringToken(): string | null {
	if (!keyringReader) return null;
	if (keyringToken) return keyringToken;
	if (Date.now() - keyringCheckedAt >= KEYRING_MISS_RECHECK_MS) {
		void refreshSusFactorKeyringToken();
	}
	return null;
}

function readApiToken(): string | null {
	const raw = process.env.ODIN_API_TOKEN;
	if (raw && raw.trim() !== '') return raw.trim();
	return readKeyringToken();
}

export function isSusFactorConfigured(): boolean {
	return readApiToken() !== null;
}

async function getJwt(now: number, force: boolean, signal?: AbortSignal): Promise<string | null> {
	if (signal?.aborted) {
		throw signal.reason instanceof Error ? signal.reason : new Error('SusFactor scoring aborted');
	}
	if (!force && cachedJwt && now - cachedJwtAt < JWT_REFRESH_AFTER_MS) {
		return cachedJwt;
	}
	// A credential-store read still in flight is not "no token". The caller's
	// scoring budget bounds this wait.
	if (!readApiToken() && keyringRead) await keyringRead;
	const apiToken = readApiToken();
	if (!apiToken) return null;

	const res = await fetchWithTimeout(
		ACCESS_TOKEN_URL,
		{ method: 'POST', headers: { Authorization: apiToken }, ...(signal ? { signal } : {}) },
		TOKEN_TIMEOUT_MS
	);
	if (!res.ok) {
		if (res.status === 401 || res.status === 403) {
			// A rejected stored token must not be trusted for the process
			// lifetime; re-read the store after the miss window instead.
			keyringToken = null;
			keyringCheckedAt = Date.now();
		}
		// No event text is involved yet, so any other refusal is an outage.
		throw new SusFactorCallError(
			`0DIN token exchange failed: HTTP ${res.status}`,
			res.status === 401 || res.status === 403 ? 'access-denied' : 'unreachable'
		);
	}
	const body = (await res.json().catch(() => null)) as { token?: unknown } | null;
	if (typeof body?.token !== 'string' || body.token === '') {
		throw new SusFactorCallError('0DIN token exchange returned no token', 'unreachable');
	}
	cachedJwt = body.token;
	cachedJwtAt = now;
	return cachedJwt;
}

// ─── Chunking ────────────────────────────────────────────────────────────────

/**
 * Split text into overlapping fixed-width chunks bounded by `maxChars`.
 * Text at or under one chunk width is returned as a single chunk so short
 * bodies cost exactly one call.
 */
export function chunkForScoring(
	text: string,
	size: number = CHUNK_SIZE,
	overlap: number = CHUNK_OVERLAP,
	maxChars: number = MAX_SCORED_CHARS
): string[] {
	const limit = resolveSusFactorMaxChars(maxChars);
	const trimmed = text.length > limit ? text.slice(0, limit) : text;
	if (trimmed.length <= size) return trimmed.trim() === '' ? [] : [trimmed];

	const stride = Math.max(1, size - overlap);
	const chunks: string[] = [];
	for (let start = 0; start < trimmed.length; start += stride) {
		chunks.push(trimmed.slice(start, start + size));
		if (start + size >= trimmed.length) break;
	}
	return chunks;
}

export function hashContent(text: string): string {
	return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// ─── Scoring ─────────────────────────────────────────────────────────────────

/** A failed 0DIN call, carrying what the failure says about the connection. */
class SusFactorCallError extends Error {
	constructor(
		message: string,
		readonly reason: SusFactorUnavailableReason
	) {
		super(message);
		this.name = 'SusFactorCallError';
	}
}

function reasonForScoreStatus(status: number): SusFactorUnavailableReason {
	if (status === 401 || status === 403) return 'access-denied';
	// Gateway failures only. A 429 or a 500 is 0DIN answering, and the sender of
	// the scored text could cause either, so `susfactor_fail_mode` decides.
	if (status === 502 || status === 503 || status === 504) return 'unreachable';
	return 'api-error';
}

function reasonForError(err: unknown): SusFactorUnavailableReason {
	if (err instanceof SusFactorCallError) return err.reason;
	// An unparseable 200 is an answer. Anything else here is fetch itself failing.
	return err instanceof SyntaxError ? 'api-error' : 'unreachable';
}

async function scoreChunk(
	jwt: string,
	chunk: string,
	signal?: AbortSignal
): Promise<number | null> {
	if (signal?.aborted) {
		throw signal.reason instanceof Error ? signal.reason : new Error('SusFactor scoring aborted');
	}
	const res = await fetchWithTimeout(
		SUS_URL,
		{
			method: 'POST',
			headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ prompt: chunk }),
			...(signal ? { signal } : {}),
		},
		SUS_TIMEOUT_MS
	);
	if (res.status === 401) {
		// Signals the caller to force a token refresh and retry once.
		throw new UnauthorizedError();
	}
	if (!res.ok) {
		const hint =
			res.status === 403 ? " (the token's 0DIN account may not have SusFactor access)" : '';
		throw new SusFactorCallError(
			`0DIN sus call failed: HTTP ${res.status}${hint}`,
			reasonForScoreStatus(res.status)
		);
	}
	const body = (await res.json()) as { score?: unknown };
	return typeof body.score === 'number' && Number.isFinite(body.score) ? body.score : null;
}

class UnauthorizedError extends SusFactorCallError {
	constructor() {
		super('0DIN sus call returned 401', 'access-denied');
		this.name = 'UnauthorizedError';
	}
}

/** What a scoring pass has learned so far; readable when the budget cuts it short. */
interface ScoreProgress {
	scored: number;
	max: number | null;
	/** 0DIN responded to at least one chunk, with or without a usable score. */
	answered: boolean;
}

/** Fixed harmless text for {@link isAccessDenied}. */
const ACCESS_PROBE_TEXT = 'Hello, world.';

/**
 * Whether a 403 is about our account and not about the text: a firewall in
 * front of the API can refuse a crafted payload, and that must not read as
 * "SusFactor is not connected".
 */
async function isAccessDenied(jwt: string, signal?: AbortSignal): Promise<boolean> {
	try {
		await scoreChunk(jwt, ACCESS_PROBE_TEXT, signal);
		return false;
	} catch (err) {
		return isSusFactorUnconnected(reasonForError(err));
	}
}

/** The block verdict a cut-short pass has already earned, or null. */
function verdictFromProgress(
	progress: ScoreProgress,
	threshold: number,
	contentHash: string
): SusFactorVerdict | null {
	if (progress.max === null || progress.max < threshold) return null;
	return { score: progress.max, chunks: progress.scored, suspicious: true, contentHash };
}

/**
 * Score every chunk. One failed chunk does not stop the others: an event must
 * not pass as "SusFactor is not connected" because one crafted chunk made one
 * call fail, and a chunk that did score high must still block. Rejects only
 * when every chunk failed, or on a 401 so the caller can refresh the JWT.
 */
async function scoreAllChunks(
	jwt: string,
	chunks: string[],
	progress: ScoreProgress,
	signal?: AbortSignal
): Promise<Array<number | null>> {
	const errors: unknown[] = [];
	const scores = await mapWithConcurrency(chunks, SCORE_CONCURRENCY, async (chunk) => {
		try {
			const score = await scoreChunk(jwt, chunk, signal);
			progress.answered = true;
			if (score !== null) {
				progress.scored += 1;
				progress.max = Math.max(progress.max ?? score, score);
			}
			return score;
		} catch (err) {
			if (err instanceof UnauthorizedError) throw err;
			if (!isSusFactorUnconnected(reasonForError(err))) progress.answered = true;
			errors.push(err);
			return null;
		}
	});
	if (errors.length === chunks.length) {
		// Any answer from 0DIN proves it is connected, so that failure wins.
		const answer = errors.find((err) => !isSusFactorUnconnected(reasonForError(err)));
		if (answer) throw answer;
		const denied = errors.find((err) => reasonForError(err) === 'access-denied');
		if (denied && !(await isAccessDenied(jwt, signal))) {
			progress.answered = true;
			throw new SusFactorCallError('0DIN refused this text but accepts other text', 'api-error');
		}
		throw denied ?? errors[0];
	}
	return scores;
}

type ScoreDetailedResult =
	| { ok: true; verdict: SusFactorVerdict }
	| { ok: false; reason: SusFactorUnavailableReason; detail?: string };

async function scoreSusFactorDetailed(
	text: string,
	threshold: number,
	onLog: Logger,
	context: string,
	maxChars: number = MAX_SCORED_CHARS,
	signal?: AbortSignal,
	progress: ScoreProgress = { scored: 0, max: null, answered: false }
): Promise<ScoreDetailedResult> {
	const limit = resolveSusFactorMaxChars(maxChars);
	const scoredText = text.length > limit ? text.slice(0, limit) : text;
	const chunks = chunkForScoring(scoredText, CHUNK_SIZE, CHUNK_OVERLAP, limit);
	if (chunks.length === 0) {
		return { ok: false, reason: 'empty-scorable-text' };
	}

	const contentHash = hashContent(scoredText);
	const startedAt = Date.now();

	try {
		let jwt = await getJwt(startedAt, false, signal);
		if (!jwt) {
			return { ok: false, reason: 'missing-token', detail: 'ODIN_API_TOKEN is not set' };
		}

		let scores: Array<number | null>;
		try {
			scores = await scoreAllChunks(jwt, chunks, progress, signal);
		} catch (err) {
			if (!(err instanceof UnauthorizedError)) throw err;
			// JWT rejected before its nominal expiry - re-exchange once and retry.
			jwt = await getJwt(Date.now(), true, signal);
			if (!jwt) {
				return { ok: false, reason: 'missing-token', detail: 'ODIN_API_TOKEN is not set' };
			}
			scores = await scoreAllChunks(jwt, chunks, progress, signal);
		}

		// The budget ran out and its handler already decided from `progress`.
		signal?.throwIfAborted();

		const usable = scores.filter((s): s is number => s !== null);
		const hasMissingChunk = usable.length < chunks.length;
		const maxScore = usable.length > 0 ? Math.max(...usable) : null;

		// If any chunk already met or exceeded threshold, keep the block even if another chunk failed to score.
		if (maxScore !== null && maxScore >= threshold) {
			failOpenStreak = 0;
			failingNoticeRaised = false;
			lastFailOpenDetail = null;
			const verdict: SusFactorVerdict = {
				score: maxScore,
				chunks: usable.length,
				suspicious: true,
				contentHash,
			};
			onLog(
				'warn',
				`[CUE] SusFactor BLOCK ${context}: score=${maxScore.toFixed(4)} threshold=${threshold} chunks=${usable.length}/${chunks.length} in ${Date.now() - startedAt}ms`
			);
			return { ok: true, verdict };
		}

		// Do not pass a scan when any chunk returned no usable score; let the configured failure mode decide.
		if (usable.length === 0 || hasMissingChunk) {
			const detail =
				usable.length === 0
					? '0DIN returned no usable score'
					: `0DIN returned incomplete chunk scores (${usable.length}/${chunks.length} scored)`;
			noteFailOpen(detail);
			return { ok: false, reason: 'no-usable-score', detail };
		}

		failOpenStreak = 0;
		failingNoticeRaised = false;
		lastFailOpenDetail = null;
		const score = maxScore!;
		const verdict: SusFactorVerdict = {
			score,
			chunks: chunks.length,
			suspicious: false,
			contentHash,
		};

		onLog(
			'cue',
			`[CUE] SusFactor pass ${context}: score=${score.toFixed(4)} threshold=${threshold} chunks=${chunks.length} in ${Date.now() - startedAt}ms`
		);
		return { ok: true, verdict };
	} catch (err) {
		const detail = err instanceof Error ? err.message : String(err);
		if (!signal?.aborted) {
			noteFailOpen(detail);
		}
		const verdict = verdictFromProgress(progress, threshold, contentHash);
		if (verdict) return { ok: true, verdict };
		return {
			ok: false,
			reason: progress.scored > 0 ? 'no-usable-score' : reasonForError(err),
			detail,
		};
	}
}

/**
 * Score `text` and return the max-over-chunks verdict, or `null` when the check
 * could not run (no token, timeout, upstream error).
 *
 * Every completed scoring is logged, including passes, so the threshold can be
 * retuned against real traffic rather than a synthetic corpus.
 */
export async function scoreSusFactor(
	text: string,
	threshold: number,
	onLog: Logger,
	context: string,
	maxChars: number = MAX_SCORED_CHARS
): Promise<SusFactorVerdict | null> {
	const result = await scoreSusFactorDetailed(text, threshold, onLog, context, maxChars);
	if (result.ok) return result.verdict;
	if (result.reason !== 'empty-scorable-text') {
		onLog(
			'warn',
			`[CUE] SusFactor check unavailable for ${context} (${result.reason}): ${result.detail ?? 'unknown error'}`
		);
	}
	return null;
}

function noteFailOpen(detail: string): void {
	failOpenStreak += 1;
	lastFailOpenDetail = detail;
}

// ─── GitHub event guard ──────────────────────────────────────────────────────

function extractLabelsText(value: unknown): string {
	if (typeof value === 'string') return value;
	if (!Array.isArray(value)) return '';
	const names: string[] = [];
	for (const entry of value) {
		if (typeof entry === 'string' && entry.trim() !== '') {
			names.push(entry);
		} else {
			const obj = asRecord(entry);
			const name = nonBlankString(obj?.name);
			if (name !== null) names.push(name);
		}
	}
	return names.join(', ');
}

/**
 * Concatenate the attacker-controllable text on a GitHub event.
 *
 * Covers title, fork-controllable `head_branch`, `labels` / `label`, body,
 * `review.body` (`pull_request_review`), and new comment bodies. Repository
 * identity, author login, and URLs remain excluded.
 */
export function extractGitHubScorableText(payload: Record<string, unknown>): string {
	const parts: string[] = [];
	const push = (value: unknown) => {
		const text = nonBlankString(value);
		if (text !== null) parts.push(text);
	};

	push(payload.title);
	push(payload.head_branch);

	const labelsText = extractLabelsText(payload.labels);
	if (labelsText.trim() !== '') parts.push(labelsText);
	const singleLabel = nonBlankString(payload.label);
	if (singleLabel !== null && singleLabel !== labelsText) {
		parts.push(singleLabel);
	}

	push(payload.body);
	push(payload.review_body);
	push(asRecord(payload.review)?.body);

	const comments = Array.isArray(payload.new_comments) ? payload.new_comments : [];
	for (const comment of comments) {
		if (comment && typeof comment === 'object' && 'body' in comment) {
			push((comment as { body?: unknown }).body);
		}
	}
	return parts.join('\n\n');
}

/**
 * Align attacker-controllable fields of a GitHub event payload to the exact
 * `maxChars` budget that SusFactor scores so the agent never receives
 * unscanned tail bytes (closing the >20K comment/body padding bypass, F-04).
 */
export function alignGitHubPayloadToSusFactorBudget(
	payload: Record<string, unknown>,
	maxChars: number = MAX_SCORED_CHARS
): { payload: Record<string, unknown>; truncated: boolean } {
	const limit = resolveSusFactorMaxChars(maxChars);
	const scorable = extractGitHubScorableText(payload);
	if (scorable.length <= limit) {
		return { payload, truncated: false };
	}

	let remaining = limit;
	let hasEmittedPart = false;
	const consumeText = (raw: string): string => {
		if (raw.trim() === '') return raw;
		const sepCost = hasEmittedPart ? 2 : 0; // '\n\n' join separator
		if (remaining <= sepCost) {
			remaining = 0;
			return '';
		}
		const available = remaining - sepCost;
		hasEmittedPart = true;
		if (raw.length <= available) {
			remaining = available - raw.length;
			return raw;
		}
		remaining = 0;
		return raw.slice(0, available);
	};

	const next: Record<string, unknown> = { ...payload };
	if (typeof next.title === 'string') next.title = consumeText(next.title);
	if (typeof next.head_branch === 'string') next.head_branch = consumeText(next.head_branch);

	const labelsText = extractLabelsText(next.labels);
	if (labelsText.trim() !== '') {
		const keptLabels = consumeText(labelsText);
		next.labels = keptLabels;
	}
	if (typeof next.label === 'string' && next.label.trim() !== '' && next.label !== labelsText) {
		next.label = consumeText(next.label);
	}

	if (typeof next.body === 'string') next.body = consumeText(next.body);
	if (typeof next.review_body === 'string') next.review_body = consumeText(next.review_body);
	const reviewRec = asRecord(next.review);
	if (reviewRec && typeof reviewRec.body === 'string') {
		next.review = { ...reviewRec, body: consumeText(reviewRec.body) };
	}

	if (Array.isArray(next.new_comments)) {
		const alignedComments: unknown[] = [];
		for (const comment of next.new_comments) {
			if (!comment || typeof comment !== 'object') continue;
			const c = comment as Record<string, unknown>;
			if (typeof c.body !== 'string' || c.body.trim() === '') {
				alignedComments.push(c);
				continue;
			}
			if (remaining <= 0) break;
			const keptBody = consumeText(c.body);
			if (keptBody.length === 0) break;
			alignedComments.push({ ...c, body: keptBody });
		}
		next.new_comments = alignedComments;
	}

	return { payload: next, truncated: true };
}

function describeItem(payload: Record<string, unknown>): string {
	const repo = typeof payload.repo === 'string' ? payload.repo : 'unknown-repo';
	const number = payload.number ?? '?';
	return `${repo}#${number}`;
}

export interface GuardGitHubEventParams {
	event: { id: string; type: string; payload: Record<string, unknown> };
	sessionId: string;
	subscriptionId: string;
	subscriptionName: string;
	enabled: boolean;
	threshold: number;
	onLog: Logger;
	failMode?: CueSusFactorFailMode;
	requirement?: SusFactorScanRequirement;
	maxScoredChars?: number;
	onEscalate?: (notice: SusFactorEscalationNotice) => void;
	onFailOpen?: (notice: SusFactorFailOpenNotice) => void;
}

/**
 * Decide whether a GitHub event may reach an agent.
 *
 * Returns `true` to emit, `false` to drop/block/escalate. Drops are recorded
 * scoped to `(subscriptionId, contentHash)` and the user is notified once per
 * scoped block. An overridden block (`allowed = 1`) emits normally for that
 * subscription only.
 */
export async function guardGitHubEvent(params: GuardGitHubEventParams): Promise<boolean> {
	const result = await guardGitHubEventDetailed(params);
	return result.allowed;
}

export async function guardGitHubEventDetailed(
	params: GuardGitHubEventParams
): Promise<SusFactorGuardDetailedResult> {
	const { event } = params;
	return guardScoredTextDetailed({
		...params,
		scorableText: extractGitHubScorableText(event.payload),
		itemRef: describeItem(event.payload),
		url: typeof event.payload.url === 'string' ? event.payload.url : null,
	});
}

// ─── Webhook guard ───────────────────────────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

function nonBlankString(value: unknown): string | null {
	return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/**
 * Render a `webhook.received` payload body using the exact same serialization
 * that `{{CUE_WEBHOOK_BODY}}` injects into agent prompts (`cue-template-context-builder.ts`).
 *
 * Scoring and template rendering MUST share this representation so no extra
 * object keys, reordered fields, or unscanned tail bytes ever reach an agent.
 */
export function renderWebhookBodyText(payload: Record<string, unknown>): string {
	const body = payload.body;
	if (body === null || body === undefined) {
		return typeof payload.raw_body === 'string' ? payload.raw_body : '';
	}
	if (typeof body === 'string') {
		return body;
	}
	try {
		return JSON.stringify(body, null, 2);
	} catch {
		return typeof payload.raw_body === 'string' ? payload.raw_body : '';
	}
}

/**
 * Extract the exact rendered text on a `webhook.received` delivery that
 * `{{CUE_WEBHOOK_BODY}}` will inject into the agent prompt.
 *
 * Scores the exact serialized representation (including all keys in original
 * order for GitHub-shaped and non-GitHub JSON objects alike) so no unscanned
 * keys or reordered fields can bypass SusFactor (F-04).
 */
export function extractWebhookScorableText(payload: Record<string, unknown>): string {
	const rendered = renderWebhookBodyText(payload);
	const trimmed = rendered.trim();
	if (trimmed === '' || trimmed === '{}' || trimmed === '[]') {
		return '';
	}
	return rendered;
}

/**
 * Align a `webhook.received` event payload to the exact `maxChars` budget that
 * SusFactor scores so `{{CUE_WEBHOOK_BODY}}` never delivers unscanned tail
 * bytes past `maxChars` (F-04).
 */
export function alignWebhookPayloadToSusFactorBudget(
	payload: Record<string, unknown>,
	maxChars: number = MAX_SCORED_CHARS
): { payload: Record<string, unknown>; truncated: boolean } {
	const limit = resolveSusFactorMaxChars(maxChars);
	const renderedBody = renderWebhookBodyText(payload);

	if (renderedBody.length <= limit) {
		return { payload, truncated: false };
	}

	const next: Record<string, unknown> = {
		...payload,
		_susfactorMaxChars: limit,
	};
	if (typeof next.raw_body === 'string' && next.raw_body.length > limit) {
		next.raw_body = next.raw_body.slice(0, limit);
	}
	if (typeof next.body === 'string' && next.body.length > limit) {
		next.body = next.body.slice(0, limit);
	}
	return { payload: next, truncated: true };
}

/**
 * Align a GitHub or webhook `CueEvent` payload to `maxChars` before scoring
 * and dispatch so no unscanned bytes reach the agent.
 */
export function alignEventPayloadForSusFactor(
	event: CueEvent,
	maxChars: number = MAX_SCORED_CHARS
): { event: CueEvent; truncated: boolean } {
	if (
		event.type === 'github.pull_request' ||
		event.type === 'github.issue' ||
		event.type === 'github.label'
	) {
		const aligned = alignGitHubPayloadToSusFactorBudget(event.payload, maxChars);
		return aligned.truncated
			? { event: { ...event, payload: aligned.payload }, truncated: true }
			: { event, truncated: false };
	}
	if (event.type === 'webhook.received') {
		const aligned = alignWebhookPayloadToSusFactorBudget(event.payload, maxChars);
		return aligned.truncated
			? { event: { ...event, payload: aligned.payload }, truncated: true }
			: { event, truncated: false };
	}
	return { event, truncated: false };
}

/** `owner/repo#412` for a GitHub delivery, the subscription name when the payload names no repo. */
export function describeWebhookItem(
	payload: Record<string, unknown>,
	subscriptionName: string
): string {
	const body = asRecord(payload.body);
	const repo = nonBlankString(asRecord(body?.repository)?.full_name) ?? subscriptionName;
	const number = asRecord(body?.pull_request)?.number || asRecord(body?.issue)?.number || '?';
	return `${repo}#${String(number)}`;
}

/** The delivery's browser link, for the block notice's click action. */
function webhookItemUrl(payload: Record<string, unknown>): string | null {
	const body = asRecord(payload.body);
	return (
		nonBlankString(asRecord(body?.pull_request)?.html_url) ??
		nonBlankString(asRecord(body?.issue)?.html_url) ??
		nonBlankString(asRecord(body?.review)?.html_url) ??
		nonBlankString(asRecord(body?.comment)?.html_url)
	);
}

export type GuardWebhookEventParams = GuardGitHubEventParams;

/**
 * Decide whether a webhook delivery may reach an agent.
 */
export async function guardWebhookEvent(params: GuardWebhookEventParams): Promise<boolean> {
	const result = await guardWebhookEventDetailed(params);
	return result.allowed;
}

export async function guardWebhookEventDetailed(
	params: GuardWebhookEventParams
): Promise<SusFactorGuardDetailedResult> {
	const { event } = params;
	return guardScoredTextDetailed({
		...params,
		scorableText: extractWebhookScorableText(event.payload),
		itemRef: describeWebhookItem(event.payload, params.subscriptionName),
		url: webhookItemUrl(event.payload),
	});
}

// ─── Shared guard ────────────────────────────────────────────────────────────

export interface GuardScoredTextParams {
	/** The attacker-controllable text to score, already extracted by the caller. */
	scorableText: string;
	/** Human-readable item reference, e.g. `owner/repo#412`. */
	itemRef: string;
	url?: string | null;
	event: { id: string; type: string; payload: Record<string, unknown> };
	sessionId: string;
	subscriptionId: string;
	subscriptionName: string;
	enabled: boolean;
	threshold: number;
	onLog: Logger;
	failMode?: CueSusFactorFailMode;
	requirement?: SusFactorScanRequirement;
	maxScoredChars?: number;
	onEscalate?: (notice: SusFactorEscalationNotice) => void;
	onFailOpen?: (notice: SusFactorFailOpenNotice) => void;
}

/**
 * Whether {@link guardScoredText} would do any work at all. Lets a caller that
 * normally emits synchronously keep doing so when no check can run.
 *
 * Never skips when `requirement === 'required'` or when `failMode` is
 * `'closed'` / `'escalate'`: with no token the guard still delivers the event,
 * but only after it has checked for an earlier block on the same text.
 */
export function wouldScoreText(
	enabled: boolean,
	scorableText: string,
	options?: {
		failMode?: CueSusFactorFailMode;
		requirement?: SusFactorScanRequirement;
	}
): boolean {
	const requirement = options?.requirement ?? currentSusFactorScanRequirement();
	if (requirement === 'required') return true;
	if (!enabled) return false;
	if (scorableText.trim() === '') return false;
	const failMode = options?.failMode ?? 'open';
	if (failMode === 'closed' || failMode === 'escalate') return true;
	return isSusFactorConfigured();
}

function handleUnavailable(
	params: GuardScoredTextParams,
	failMode: CueSusFactorFailMode,
	reason: SusFactorUnavailableReason,
	context: string,
	contentHash: string,
	detail?: string
): SusFactorGuardDetailedResult {
	const suffix = detail ? `: ${detail}` : '';
	const unconnected = isSusFactorUnconnected(reason);
	if (failMode === 'closed') {
		params.onLog(
			'error',
			`[CUE] SusFactor unavailable (${reason}) for ${context} - blocking delivery (susfactor_fail_mode=closed)${suffix}`
		);
		return { allowed: false, outcome: 'block', reason, contentHash };
	}
	if (failMode === 'escalate') {
		params.onLog(
			'warn',
			`[CUE] SusFactor unavailable (${reason}) for ${context} - escalating delivery (susfactor_fail_mode=escalate)${suffix}`
		);
		try {
			params.onEscalate?.({
				sessionId: params.sessionId,
				subscriptionId: params.subscriptionId,
				subscriptionName: params.subscriptionName,
				event: params.event,
				itemRef: params.itemRef,
				url: params.url ?? undefined,
				contentHash,
				reason,
				detail,
			});
		} catch {
			/* escalation hook is best-effort */
		}
		return { allowed: false, outcome: 'escalate', reason, contentHash };
	}
	params.onLog(
		'warn',
		`[CUE] SusFactor unavailable (${reason}) for ${context} - delivering UNSCREENED (${unconnected ? 'SusFactor is not connected' : 'susfactor_fail_mode=open'})${suffix}`
	);
	try {
		params.onFailOpen?.({
			sessionId: params.sessionId,
			subscriptionId: params.subscriptionId,
			subscriptionName: params.subscriptionName,
			eventType: params.event.type,
			itemRef: params.itemRef,
			reason,
			detail,
		});
	} catch {
		/* fail-open notice hook is best-effort */
	}
	return { allowed: true, outcome: 'allow', reason, contentHash };
}

/**
 * An enabled check met third-party text but has no token. Callers that emit
 * synchronously when {@link wouldScoreText} is false call this too, so a
 * missing token is never silent no matter which path skipped the guard.
 */
export function noteSusFactorUnconfigured(params: {
	sessionId: string;
	subscriptionName: string;
	onLog: Logger;
}): void {
	if (unconfiguredNoticeRaised) return;
	// The credential store has not answered yet (it may be waiting on a macOS
	// access prompt). That is not "no token"; the next item asks again.
	if (keyringReadPending()) return;
	unconfiguredNoticeRaised = true;
	params.onLog(
		'warn',
		'[CUE] SusFactor is enabled but ODIN_API_TOKEN is not set (environment or credential store) - third-party GitHub/webhook text is reaching agents UNSCORED'
	);
	emitStatusNotice({
		kind: 'unconfigured',
		sessionId: params.sessionId,
		subscriptionName: params.subscriptionName,
	});
}

/**
 * The one gate every scored Cue source goes through: requirement check,
 * truncation alignment, scoped `(subscriptionId, contentHash)` verdict cache,
 * scoring, configurable fail mode (`closed` | `escalate` | `open`), and the
 * `cue_susfactor_blocks` record.
 * Each source only decides WHAT text is attacker-controllable and how to name
 * the item.
 *
 * Never throws - unexpected errors follow the resolved `failMode`.
 */
export async function guardScoredText(params: GuardScoredTextParams): Promise<boolean> {
	const result = await guardScoredTextDetailed(params);
	return result.allowed;
}

export async function guardScoredTextDetailed(
	params: GuardScoredTextParams
): Promise<SusFactorGuardDetailedResult> {
	const requirement = params.requirement ?? currentSusFactorScanRequirement();
	const failMode: CueSusFactorFailMode =
		requirement === 'required' ? 'closed' : (params.failMode ?? 'open');
	const context = `${params.itemRef} (${params.event.type})`;
	const maxChars = resolveSusFactorMaxChars(params.maxScoredChars);
	const scoredText =
		params.scorableText.length > maxChars
			? params.scorableText.slice(0, maxChars)
			: params.scorableText;
	const contentHash = hashContent(scoredText);

	try {
		return await guardScoredTextInner(
			params,
			requirement,
			failMode,
			context,
			maxChars,
			scoredText,
			contentHash
		);
	} catch (err) {
		return handleUnavailable(
			params,
			failMode,
			'guard-error',
			context,
			contentHash,
			err instanceof Error ? err.message : String(err)
		);
	}
}

async function guardScoredTextInner(
	params: GuardScoredTextParams,
	requirement: SusFactorScanRequirement,
	failMode: CueSusFactorFailMode,
	context: string,
	maxChars: number,
	scoredText: string,
	contentHash: string
): Promise<SusFactorGuardDetailedResult> {
	const { event, enabled, threshold, onLog, itemRef } = params;
	if (!wouldScoreText(enabled, scoredText, { failMode, requirement })) {
		if (enabled && scoredText.trim() !== '') noteSusFactorUnconfigured(params);
		return { allowed: true, outcome: 'allow' };
	}
	if (isSusFactorConfigured()) {
		unconfiguredNoticeRaised = false;
	}

	// Check mandatory scan requirement BEFORE any empty-text or disabled short-circuit (F-04).
	if (requirement === 'required') {
		if (!isSusFactorConfigured()) {
			return handleUnavailable(
				params,
				'closed',
				'missing-token',
				context,
				contentHash,
				'ODIN_API_TOKEN is required by policy'
			);
		}
		if (scoredText.trim() === '') {
			return handleUnavailable(
				params,
				'closed',
				'empty-scorable-text',
				context,
				contentHash,
				'Mandatory SusFactor scan required but payload contained no scorable text'
			);
		}
	} else {
		if (!enabled || scoredText.trim() === '') {
			return { allowed: true, outcome: 'allow' };
		}
	}

	// Lazy imports keep the DB out of the module graph for callers that only
	// want the pure scoring helpers (and out of unit tests that never init it).
	const { getSusFactorBlock, recordSusFactorBlock, markSusFactorNotified } =
		await import('./cue-db');

	const prior = getSusFactorBlock(params.subscriptionId, contentHash);
	if (prior) {
		if (prior.allowed && !prior.dismissed) {
			const waiverCheck = await verifyAndConsumeSusFactorBypassWaiver({
				sessionId: params.sessionId,
				subscriptionName: params.subscriptionName,
				contentHash,
			});
			if (waiverCheck.allowed) {
				onLog('cue', `[CUE] SusFactor override verified for ${context} - processing normally`);
				return { allowed: true, outcome: 'allow', reason: 'override', contentHash };
			}
			onLog(
				'warn',
				`[CUE] SusFactor override for ${context} is no longer valid (revoked, expired, or already consumed) - blocking`
			);
			return {
				allowed: false,
				outcome: 'block',
				reason: 'cached-block',
				contentHash,
				score: prior.score,
			};
		}
		// Already scored and already reported (or dismissed). Stay silent.
		onLog('cue', `[CUE] SusFactor: ${context} still blocked (score ${prior.score.toFixed(4)})`);
		return {
			allowed: false,
			outcome: 'block',
			reason: 'cached-block',
			contentHash,
			score: prior.score,
		};
	}

	const budgetController = new AbortController();
	const progress: ScoreProgress = { scored: 0, max: null, answered: false };
	const scoreWork = scoreSusFactorDetailed(
		scoredText,
		threshold,
		onLog,
		context,
		maxChars,
		budgetController.signal,
		progress
	);
	void scoreWork.catch(() => {
		/* handled via race; never leave an unhandled rejection on abort */
	});
	let budgetTimer: ReturnType<typeof setTimeout> | null = null;
	const scoreResult = await Promise.race<ScoreDetailedResult>([
		scoreWork,
		new Promise<ScoreDetailedResult>((resolve) => {
			budgetTimer = setTimeout(() => {
				const detail = `SusFactor total scoring budget (${SUSFACTOR_TOTAL_BUDGET_MS}ms) exceeded`;
				budgetController.abort(new Error(detail));
				const verdict = verdictFromProgress(progress, threshold, contentHash);
				if (verdict) {
					resolve({ ok: true, verdict });
					return;
				}
				noteFailOpen(detail);
				resolve({
					ok: false,
					// A partial pass means 0DIN answered: slow, but connected.
					reason: progress.answered ? 'no-usable-score' : 'unreachable',
					detail,
				});
			}, SUSFACTOR_TOTAL_BUDGET_MS);
			budgetTimer.unref?.();
		}),
	]);
	if (budgetTimer) clearTimeout(budgetTimer);
	if (!scoreResult.ok) {
		const effectiveFailMode: CueSusFactorFailMode =
			requirement !== 'required' && isSusFactorUnconnected(scoreResult.reason) ? 'open' : failMode;
		if (scoreResult.reason === 'missing-token' && effectiveFailMode === 'open') {
			noteSusFactorUnconfigured(params);
		} else if (failOpenStreak >= FAIL_OPEN_STREAK_NOTICE && !failingNoticeRaised) {
			failingNoticeRaised = true;
			emitStatusNotice({
				kind: 'failing',
				sessionId: params.sessionId,
				subscriptionName: params.subscriptionName,
				detail: lastFailOpenDetail ?? scoreResult.detail ?? undefined,
			});
		}
		return handleUnavailable(
			params,
			effectiveFailMode,
			scoreResult.reason,
			context,
			contentHash,
			scoreResult.detail
		);
	}

	const { verdict } = scoreResult;
	if (!verdict.suspicious) {
		return {
			allowed: true,
			outcome: 'allow',
			contentHash: verdict.contentHash,
			score: verdict.score,
		};
	}

	const url = params.url ?? null;
	recordSusFactorBlock({
		contentHash: verdict.contentHash,
		subscriptionId: params.subscriptionId,
		sessionId: params.sessionId,
		subscriptionName: params.subscriptionName,
		eventType: event.type,
		itemRef,
		url,
		score: verdict.score,
		threshold,
		eventJson: JSON.stringify(event),
		blockedAt: Date.now(),
	});

	emitSusFactorBlockNotice({
		sessionId: params.sessionId,
		subscriptionName: params.subscriptionName,
		eventType: event.type,
		itemRef,
		url: url ?? undefined,
		score: verdict.score,
		contentHash: verdict.contentHash,
	});
	markSusFactorNotified(params.subscriptionId, verdict.contentHash);

	onLog(
		'error',
		`[CUE] SusFactor BLOCKED ${context} (score ${verdict.score.toFixed(4)} >= ${threshold}). The agent was not run. Override with the content hash ${verdict.contentHash.slice(0, 12)}.`
	);
	return {
		allowed: false,
		outcome: 'block',
		reason: 'suspicious',
		contentHash: verdict.contentHash,
		score: verdict.score,
	};
}
