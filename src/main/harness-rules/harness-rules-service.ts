/**
 * Harness rules service: keeps the signed Claude TUI dialog rules pack from
 * runmaestro.ai current, so a Claude Code release that adds or rewords a
 * startup dialog is fixed without a Maestro release.
 *
 * It fetches the pack shortly after launch and then every 4 hours (with
 * jitter, If-None-Match), verifies it (Ed25519 against the keys compiled into
 * the app, serial anti-rollback, expiry, per-rule ranges and regex limits; see
 * src/shared/harness-rules/verify.ts), and writes the verified bytes to
 * `<userData>/harness-rules/claude-code.json` with its `.sig`. Every maestro-p
 * spawn is handed that file (src/shared/harness-rules/handoff.ts).
 *
 * A failed TUI turn or canary forces a check at once (at most one per 2
 * minutes). Off means zero footprint: no network call while the setting is off
 * or no Claude Code agent runs in TUI mode, and turning the setting off
 * deletes the stored pack.
 *
 * docs/agent-guides/HARNESS-RULES.md is the wire contract.
 */

import { promises as fs } from 'fs';
import path from 'path';

import { atomicWriteFile } from '../utils/atomic-json-store';
import { createJsonStoreFile, type JsonStoreFile } from '../utils/json-store-file';
import { fetchWithBodyTimeout } from '../utils/fetchWithTimeout';
import { logger } from '../utils/logger';
import {
	HARNESS_RULES_MAX_PACK_BYTES,
	HARNESS_RULES_SIG_URL,
	HARNESS_RULES_URL,
} from '../../shared/harness-rules/contract';
import {
	harnessRulesPackPath,
	harnessRulesSigPath,
	readStoredHarnessRulesPack,
} from '../../shared/harness-rules/handoff';
import { resolveHarnessRules } from '../../shared/harness-rules/resolve';
import { verifyHarnessRulesPack } from '../../shared/harness-rules/verify';
import {
	harnessRulesEffectiveState,
	type HarnessRulesAgentFields,
	type HarnessRulesCheckOutcome,
	type HarnessRulesCheckSource,
	type HarnessRulesEffectiveState,
	type HarnessRulesFetchResult,
	type HarnessRulesStatus,
} from '../../shared/harness-rules/status';

const LOG_CONTEXT = '[HarnessRules]';

/** First check after launch, clear of the startup rush. */
export const HARNESS_RULES_FIRST_CHECK_DELAY_MS = 20 * 1000;
/** Scheduled check cadence. */
export const HARNESS_RULES_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** Up to this much is added to each scheduled wait, so installs do not fetch in lockstep. */
export const HARNESS_RULES_CHECK_JITTER_MS = 30 * 60 * 1000;
/** A failed turn or canary forces at most one check per this window. */
export const HARNESS_RULES_FORCED_CHECK_MIN_INTERVAL_MS = 2 * 60 * 1000;
/** An uncured failure is reported (onUncuredFailure) at most once per this window. */
export const HARNESS_RULES_UNCURED_REPORT_MIN_INTERVAL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20 * 1000;
const STATE_FILE = 'state.json';

interface HarnessRulesState {
	/** The highest serial ever applied. A lower one is refused (anti-rollback). */
	highestSerial: number;
	/** ETag of the stored pack, for If-None-Match. */
	etag: string | null;
	lastFetch: HarnessRulesFetchResult | null;
}

export interface HarnessRulesServiceDeps {
	/** `<userData>/harness-rules`. */
	dir: string;
	isSettingEnabled: () => boolean;
	/** The live agents, for the effective state (see harnessRulesEffectiveState). */
	getAgents: () => readonly HarnessRulesAgentFields[];
	maestroVersion: string;
	/** The installed Claude Code version, or null when it cannot be read. */
	readClaudeVersion: () => Promise<string | null>;
	/**
	 * A Claude TUI turn or the canary failed and the forced check brought no
	 * newer pack: no rule anyone has published cures it. The publisher's machine
	 * fires its publisher cycle from here (HARNESS_RULES_FAILURE_CUE_SETTING).
	 * Throttled to one call per HARNESS_RULES_UNCURED_REPORT_MIN_INTERVAL_MS.
	 */
	onUncuredFailure?: () => void;
	fetch?: typeof fetchWithBodyTimeout;
	now?: () => number;
	random?: () => number;
}

interface FetchedText {
	status: number;
	text: string | null;
	etag: string | null;
}

async function readBoundedText(response: Response): Promise<string> {
	const length = Number(response.headers.get('content-length') ?? '0');
	if (length > HARNESS_RULES_MAX_PACK_BYTES) throw new Error('response too large');
	const text = await response.text();
	if (Buffer.byteLength(text, 'utf8') > HARNESS_RULES_MAX_PACK_BYTES) {
		throw new Error('response too large');
	}
	return text;
}

export class HarnessRulesService {
	private readonly deps: HarnessRulesServiceDeps;
	private readonly state: JsonStoreFile<HarnessRulesState>;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private nextCheckAt: number | null = null;
	private inFlight: Promise<HarnessRulesCheckOutcome> | null = null;
	private lastForcedAt = 0;
	private lastUncuredReportAt: number | null = null;
	private wasActive = false;

	constructor(deps: HarnessRulesServiceDeps) {
		this.deps = deps;
		this.state = createJsonStoreFile<HarnessRulesState>({
			filePath: () => path.join(deps.dir, STATE_FILE),
			empty: () => ({ highestSerial: 0, etag: null, lastFetch: null }),
			parse: (value) => {
				const v = (value ?? {}) as Partial<HarnessRulesState>;
				return {
					highestSerial: typeof v.highestSerial === 'number' ? v.highestSerial : 0,
					etag: typeof v.etag === 'string' ? v.etag : null,
					lastFetch: v.lastFetch ?? null,
				};
			},
			logContext: LOG_CONTEXT,
		});
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}

	effectiveState(): HarnessRulesEffectiveState {
		return harnessRulesEffectiveState(this.deps.isSettingEnabled(), this.deps.getAgents());
	}

	/** Arm the first check. Idempotent. With the setting off, clears any stored pack instead. */
	start(): void {
		if (!this.deps.isSettingEnabled()) {
			void this.clearStoredPack();
			return;
		}
		this.wasActive = this.effectiveState().active;
		if (!this.timer) this.schedule(HARNESS_RULES_FIRST_CHECK_DELAY_MS);
	}

	stop(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.nextCheckAt = null;
	}

	/** The setting changed. Off: stop and delete the stored pack. On: check soon. */
	applySetting(): void {
		if (!this.deps.isSettingEnabled()) {
			this.stop();
			void this.clearStoredPack();
			return;
		}
		this.stop();
		this.start();
	}

	/**
	 * The agents changed. A check that was off for want of a TUI agent runs as
	 * soon as one appears, instead of waiting out the scheduled interval.
	 */
	noteAgentsChanged(): void {
		const active = this.effectiveState().active;
		if (active && !this.wasActive) {
			this.stop();
			this.schedule(HARNESS_RULES_FIRST_CHECK_DELAY_MS);
		}
		this.wasActive = active;
	}

	private schedule(delayMs: number): void {
		this.nextCheckAt = this.now() + delayMs;
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.check('schedule').finally(() => {
				if (!this.timer && this.deps.isSettingEnabled()) {
					const jitter = Math.floor(
						(this.deps.random ?? Math.random)() * HARNESS_RULES_CHECK_JITTER_MS
					);
					this.schedule(HARNESS_RULES_CHECK_INTERVAL_MS + jitter);
				}
			});
		}, delayMs);
	}

	/**
	 * Check for a newer pack now. Concurrent calls share one check. A check
	 * forced by a failure or the canary within 2 minutes of the last one answers
	 * `throttled` without a network call.
	 */
	check(source: HarnessRulesCheckSource): Promise<HarnessRulesCheckOutcome> {
		const effective = this.effectiveState();
		if (!effective.active) {
			return Promise.resolve({
				ran: false,
				reason:
					effective.reason === 'disabled'
						? 'Harness rule updates are off.'
						: 'No Claude Code agent runs in TUI mode.',
				effective,
			});
		}
		if (this.inFlight) return this.inFlight;
		const forced = source !== 'schedule';
		if (source === 'failure' || source === 'canary') {
			if (this.now() - this.lastForcedAt < HARNESS_RULES_FORCED_CHECK_MIN_INTERVAL_MS) {
				return this.currentSerial().then((serial) => ({
					ran: true,
					result: { at: this.now(), forced, outcome: 'throttled', serial },
				}));
			}
			this.lastForcedAt = this.now();
		}
		this.inFlight = this.fetchAndApply(forced).finally(() => {
			this.inFlight = null;
		});
		return this.inFlight;
	}

	/**
	 * A Claude TUI turn failed in a way a new dialog could explain
	 * (`ready_timeout`, claude quitting before the turn finished, a blocking
	 * dialog nobody answered). Forces a check, and says whether the pack now in
	 * force is newer than the one the failed turn ran with (`ranWithSerial`,
	 * from maestro-p's result envelope; null for the built-ins alone). Only then
	 * does the caller retry the turn, once.
	 */
	async recoverFromTuiFailure(
		ranWithSerial: number | null
	): Promise<{ newer: boolean; serial: number | null }> {
		await this.check('failure');
		const serial = await this.currentSerial();
		const newer = serial !== null && (ranWithSerial === null || serial > ranWithSerial);
		if (!newer) this.reportUncuredFailure();
		return { newer, serial };
	}

	/** The TUI canary failed. Forces a check; no pack it brings is newer: uncured. */
	async recoverFromCanaryFailure(): Promise<void> {
		const before = await this.currentSerial();
		await this.check('canary');
		if ((await this.currentSerial()) === before) this.reportUncuredFailure();
	}

	private reportUncuredFailure(): void {
		const report = this.deps.onUncuredFailure;
		if (!report) return;
		const now = this.now();
		if (
			this.lastUncuredReportAt !== null &&
			now - this.lastUncuredReportAt < HARNESS_RULES_UNCURED_REPORT_MIN_INTERVAL_MS
		) {
			return;
		}
		this.lastUncuredReportAt = now;
		report();
	}

	/** The serial of the stored pack if it verifies now, else null (built-ins alone). */
	private async currentSerial(): Promise<number | null> {
		const stored = readStoredHarnessRulesPack(this.deps.dir);
		if (!stored) return null;
		const verdict = verifyHarnessRulesPack(stored.raw, stored.sig, { now: this.now() });
		return verdict.ok ? verdict.pack.serial : null;
	}

	private async fetchText(url: string, etag: string | null): Promise<FetchedText> {
		const fetcher = this.deps.fetch ?? fetchWithBodyTimeout;
		return fetcher(
			url,
			async (response) => ({
				status: response.status,
				etag: response.headers.get('etag'),
				text: response.status === 200 ? await readBoundedText(response) : null,
			}),
			etag ? { headers: { 'If-None-Match': etag } } : {},
			FETCH_TIMEOUT_MS
		);
	}

	private async fetchAndApply(forced: boolean): Promise<HarnessRulesCheckOutcome> {
		const state = await this.state.read((s) => s);
		const storedExists = readStoredHarnessRulesPack(this.deps.dir) !== null;
		let result: HarnessRulesFetchResult;
		try {
			const pack = await this.fetchText(HARNESS_RULES_URL, storedExists ? state.etag : null);
			if (pack.status === 304) {
				result = {
					at: this.now(),
					forced,
					outcome: 'unchanged',
					serial: await this.currentSerial(),
				};
			} else if (pack.status !== 200 || pack.text === null) {
				result = {
					at: this.now(),
					forced,
					outcome: 'error',
					serial: await this.currentSerial(),
					detail: `rules.json answered HTTP ${pack.status}`,
				};
			} else {
				const sig = await this.fetchText(HARNESS_RULES_SIG_URL, null);
				if (sig.status !== 200 || sig.text === null) {
					throw new Error(`rules.json.sig answered HTTP ${sig.status}`);
				}
				result = await this.applyFetched(pack.text, sig.text.trim(), pack.etag, state, forced);
			}
		} catch (error) {
			result = {
				at: this.now(),
				forced,
				outcome: 'error',
				serial: await this.currentSerial(),
				detail: error instanceof Error ? error.message : String(error),
			};
		}
		await this.state.update((s) => ({ store: { ...s, lastFetch: result }, result: undefined }));
		const log =
			result.outcome === 'rejected' || result.outcome === 'error' ? logger.warn : logger.info;
		log.call(logger, `Harness rules check: ${result.outcome}`, LOG_CONTEXT, {
			serial: result.serial,
			forced,
			detail: result.detail,
		});
		return { ran: true, result };
	}

	private async applyFetched(
		raw: string,
		sig: string,
		etag: string | null,
		state: HarnessRulesState,
		forced: boolean
	): Promise<HarnessRulesFetchResult> {
		const verdict = verifyHarnessRulesPack(raw, sig, {
			now: this.now(),
			minSerial: state.highestSerial,
		});
		if (!verdict.ok) {
			// The last good pack stays in force (or the built-ins).
			return {
				at: this.now(),
				forced,
				outcome: 'rejected',
				serial: await this.currentSerial(),
				detail: verdict.reason,
			};
		}
		const stored = readStoredHarnessRulesPack(this.deps.dir);
		if (stored && stored.raw === raw && stored.sig === sig) {
			await this.state.update((s) => ({ store: { ...s, etag }, result: undefined }));
			return { at: this.now(), forced, outcome: 'unchanged', serial: verdict.pack.serial };
		}
		await fs.mkdir(this.deps.dir, { recursive: true });
		// Signature first: a pack beside a stale signature fails verification and
		// falls back to the built-ins, never the other way round.
		await atomicWriteFile(harnessRulesSigPath(this.deps.dir), `${sig}\n`);
		await atomicWriteFile(harnessRulesPackPath(this.deps.dir), raw);
		await this.state.update((s) => ({
			store: { ...s, etag, highestSerial: Math.max(s.highestSerial, verdict.pack.serial) },
			result: undefined,
		}));
		const skipped = verdict.pack.skipped.map((skip) => `${skip.id}: ${skip.reason}`).join('; ');
		return {
			at: this.now(),
			forced,
			outcome: 'updated',
			serial: verdict.pack.serial,
			...(skipped ? { detail: `skipped ${skipped}` } : {}),
		};
	}

	private async clearStoredPack(): Promise<void> {
		try {
			await fs.rm(this.deps.dir, { recursive: true, force: true });
		} catch (error) {
			logger.warn('Could not remove the harness rules folder', LOG_CONTEXT, {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}

	/** Everything `maestro-cli harness-rules status` and the Settings panel show. */
	async getStatus(): Promise<HarnessRulesStatus> {
		const setting = this.deps.isSettingEnabled();
		const effective = this.effectiveState();
		const lastFetch = setting ? await this.state.read((s) => s.lastFetch) : null;
		const stored = setting ? readStoredHarnessRulesPack(this.deps.dir) : null;
		const claudeVersion = setting ? await this.deps.readClaudeVersion() : null;
		const resolved = resolveHarnessRules({
			source: stored,
			claudeVersion: () => claudeVersion,
			maestroVersion: this.deps.maestroVersion,
			now: this.now(),
		});
		const verdict = stored
			? verifyHarnessRulesPack(stored.raw, stored.sig, { now: this.now() })
			: null;
		return {
			setting,
			effective,
			pack: verdict?.ok
				? {
						serial: verdict.pack.serial,
						issuedAt: verdict.pack.issuedAt,
						expiresAt: verdict.pack.expiresAt,
						keyId: verdict.pack.keyId,
					}
				: null,
			...(verdict && !verdict.ok ? { packProblem: verdict.reason } : {}),
			claudeVersion,
			ruleIds: resolved.rules.map((rule) => rule.id),
			downloadedRuleIds: resolved.applied,
			lastFetch,
			nextCheckAt: effective.active ? this.nextCheckAt : null,
		};
	}
}

let instance: HarnessRulesService | null = null;

/** Register the app's service, for the IPC and CLI handlers. */
export function setHarnessRulesService(service: HarnessRulesService | null): void {
	instance = service;
}

export function getHarnessRulesService(): HarnessRulesService | null {
	return instance;
}
