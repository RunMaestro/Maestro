/**
 * Phase 2C: 2-Tier `INV-CREW-FUN-01` Playful Banter Engine for Maestro Crew.
 *
 * 100% Electron-free (`src/main/crew/`) enforcing EdgeLord Floor #3 & `INV-CREW-FUN-01`:
 * - Tier 1 (Default, `$0` tokens): Deterministic persona-voiced templates grounded in
 *   live state and real audited telemetry.
 * - Tier 2 (Opt-in AI spice): Strictly gated on `banterLevel !== 'off'`, explicit
 *   `allowAiBanter: true`, per-persona cooldowns, and daily cap; invokes fail-closed
 *   zero-tool synthesis (`projectRoot: isolatedTmpDir`, `disableTools: true`,
 *   `requireDisabledTools: true`) and REFUSES to spawn (falling back silently to Tier 1)
 *   unless `agent.noToolsArgs?.length > 0`.
 * - Enforces `<untrusted_event_data>` XML fencing + closing-tag escape, strips Markdown
 *   image URLs & raw HTML, runs `dlp-redactor.ts`, clamps to `<= 280` chars, and
 *   auto-suppresses during active errors or `[CREW-PUSHBACK]` decisions.
 * - Never modifies VV metrics, git state, or active agent prompts.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MAX_BANTER_CHARS } from '../../shared/crew/constants';
import type {
	CrewBanterEvent,
	CrewBanterKind,
	CrewBanterLevel,
	CrewDossierAuditedMetrics,
	CrewPersonaProfile,
} from '../../shared/crew/types';
import { generateUUID } from '../../shared/uuid';
import { renderDeterministicBanter } from './banter-templates';
import type { CrewCacheDB } from './crew-cache-db';
import { redactCrewText } from './dlp-redactor';
import { sanitizeUntrustedText } from './path-safety';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_POKE_COOLDOWN_MS = 5_000;
export const DEFAULT_AI_PERSONA_COOLDOWN_MS = 60_000;
export const DEFAULT_AI_DAILY_CAP = 20;
export const DEFAULT_PASSIVE_WATERCOOLER_COOLDOWN_MS = 10 * 60_000;

const MD_IMAGE_RE = /!\[[^\]]*\]\([^)]*\)/g;
const RAW_HTML_TAG_RE = /<\/?[A-Za-z][A-Za-z0-9-]*(?:\s+[^<>]{0,512})?\/?>/g;

// ---------------------------------------------------------------------------
// Fail-Closed Zero-Tool Synthesis Seam (Shared with Spotlight Engine)
// ---------------------------------------------------------------------------

export interface ZeroToolAgentDescriptor {
	id: string;
	/** Non-empty verified CLI flags that disable every tool (e.g. `['--tools', '']`). */
	noToolsArgs?: readonly string[];
}

export interface ZeroToolGroomRequest {
	projectRoot: string;
	agentType: string;
	prompt: string;
	disableTools: true;
	requireDisabledTools: true;
	timeoutMs: number;
}

export interface ZeroToolSynthesizer {
	resolveAgent: () => ZeroToolAgentDescriptor | null;
	groom: (request: ZeroToolGroomRequest) => Promise<string>;
}

/**
 * Fence untrusted data inside `<untrusted_event_data>` tags with closing-tag escaping
 * to defeat XML breakout prompt injection (EdgeLord Floor #3).
 */
export function fenceUntrustedEventData(raw: string): string {
	const scrubbed = redactCrewText(sanitizeUntrustedText(raw, { preserveNewlines: true }), {
		preserveNewlines: true,
	}).text;
	const escaped = scrubbed.replace(/<\/untrusted_event_data/gi, '<\\/untrusted_event_data');
	return `<untrusted_event_data>\n${escaped}\n</untrusted_event_data>`;
}

/**
 * Strip Markdown image URLs, raw HTML tags, bidi/control chars, DLP secrets/paths,
 * and clamp strictly to `<= MAX_BANTER_CHARS` (280 chars).
 */
export function sanitizeBanterReply(raw: string, maxChars = MAX_BANTER_CHARS): string {
	let text = sanitizeUntrustedText(raw, { preserveNewlines: false });
	text = text.replace(MD_IMAGE_RE, '');
	text = text.replace(RAW_HTML_TAG_RE, '');
	text = redactCrewText(text, { preserveNewlines: false }).text;
	text = text.replace(/\s+/g, ' ').trim();
	if (text.length > maxChars) {
		text = `${text.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
	}
	return text;
}

/**
 * Run a fail-closed zero-tool AI synthesis call in an isolated ephemeral `os.tmpdir()` directory.
 * Returns `null` (signaling caller to fall back cleanly to `$0` deterministic copy) whenever:
 * - No synthesizer or agent is available,
 * - `agent.noToolsArgs?.length` is absent or `0` (FAIL-CLOSED!),
 * - The synthesis call throws or returns empty text.
 */
export async function invokeFailClosedZeroToolSynthesis(
	synthesizer: ZeroToolSynthesizer | null | undefined,
	prompt: string,
	timeoutMs = 15_000
): Promise<{ text: string; modelId: string } | null> {
	if (!synthesizer) return null;
	const agent = synthesizer.resolveAgent();
	// EdgeLord Floor #3 / PropellerHead P0: strictly refuse spawn unless agent defines noToolsArgs
	if (!agent || !Array.isArray(agent.noToolsArgs) || agent.noToolsArgs.length === 0) {
		return null;
	}

	const isolatedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-crew-notools-'));
	try {
		const raw = await synthesizer.groom({
			projectRoot: isolatedTmpDir,
			agentType: agent.id,
			prompt,
			disableTools: true,
			requireDisabledTools: true,
			timeoutMs,
		});
		const trimmed = typeof raw === 'string' ? raw.trim() : '';
		if (!trimmed) return null;
		return { text: trimmed, modelId: agent.id };
	} catch {
		return null;
	} finally {
		try {
			fs.rmSync(isolatedTmpDir, { recursive: true, force: true });
		} catch {
			// Best-effort cleanup of empty temp dir
		}
	}
}

// ---------------------------------------------------------------------------
// Banter Engine Types & Implementation
// ---------------------------------------------------------------------------

export interface CrewBanterEngineOptions {
	cacheDb: CrewCacheDB;
	synthesizer?: ZeroToolSynthesizer | null;
	pokeCooldownMs?: number;
	aiPersonaCooldownMs?: number;
	aiDailyCap?: number;
	passiveWatercoolerCooldownMs?: number;
}

export interface GenerateBanterInput {
	kind: CrewBanterKind;
	persona: CrewPersonaProfile;
	targetPersona?: CrewPersonaProfile | null;
	metrics?: CrewDossierAuditedMetrics | null;
	globalBanterLevel: CrewBanterLevel;
	allowAiBanter: boolean;
	requestAi?: boolean;
	/** Set true for passive stream pills so 10-min rate limit & error auto-suppression apply. */
	passive?: boolean;
	hasActiveError?: boolean;
	hasPendingPushback?: boolean;
	receiptRefs?: string[];
	nowMs?: number;
}

export type GenerateBanterResult =
	| { ok: true; event: CrewBanterEvent }
	| {
			ok: false;
			reason: 'banter_off' | 'suppressed_error_or_pushback' | 'cooldown_active';
			detail: string;
	  };

export class CrewBanterEngine {
	private readonly cacheDb: CrewCacheDB;
	private readonly synthesizer: ZeroToolSynthesizer | null;
	private readonly pokeCooldownMs: number;
	private readonly aiPersonaCooldownMs: number;
	private readonly aiDailyCap: number;
	private readonly passiveWatercoolerCooldownMs: number;

	private readonly lastPokeAtByPersona = new Map<string, number>();
	private readonly lastAiAtByPersona = new Map<string, number>();
	private lastPassiveWatercoolerAt = 0;
	private aiDailyUsage: { dayKey: string; count: number } = { dayKey: '', count: 0 };

	constructor(options: CrewBanterEngineOptions) {
		this.cacheDb = options.cacheDb;
		this.synthesizer = options.synthesizer ?? null;
		this.pokeCooldownMs = options.pokeCooldownMs ?? DEFAULT_POKE_COOLDOWN_MS;
		this.aiPersonaCooldownMs = options.aiPersonaCooldownMs ?? DEFAULT_AI_PERSONA_COOLDOWN_MS;
		this.aiDailyCap = options.aiDailyCap ?? DEFAULT_AI_DAILY_CAP;
		this.passiveWatercoolerCooldownMs =
			options.passiveWatercoolerCooldownMs ?? DEFAULT_PASSIVE_WATERCOOLER_COOLDOWN_MS;
	}

	async generate(input: GenerateBanterInput): Promise<GenerateBanterResult> {
		const nowMs = input.nowMs ?? Date.now();
		const effectiveLevel: CrewBanterLevel =
			input.globalBanterLevel === 'off' || input.persona.banterLevel === 'off'
				? 'off'
				: input.persona.banterLevel;

		// 1. Refuse cleanly when banter is off
		if (effectiveLevel === 'off') {
			return {
				ok: false,
				reason: 'banter_off',
				detail: 'Banter is disabled (banterLevel is off).',
			};
		}

		// 2. Auto-suppress during active errors or pending [CREW-PUSHBACK] decisions
		if (input.hasActiveError || input.hasPendingPushback) {
			return {
				ok: false,
				reason: 'suppressed_error_or_pushback',
				detail: 'Banter is auto-suppressed while an error or [CREW-PUSHBACK] is active.',
			};
		}

		// 3. Enforce per-persona poke cooldown & passive watercooler throttle
		if (input.kind === 'poke') {
			const lastPoke = this.lastPokeAtByPersona.get(input.persona.id) ?? 0;
			if (lastPoke > 0 && nowMs - lastPoke < this.pokeCooldownMs) {
				return {
					ok: false,
					reason: 'cooldown_active',
					detail: `Poke cooldown active for ${input.persona.id}.`,
				};
			}
			this.lastPokeAtByPersona.set(input.persona.id, nowMs);
		}

		if (input.kind === 'watercooler' && input.passive) {
			if (
				this.lastPassiveWatercoolerAt > 0 &&
				nowMs - this.lastPassiveWatercoolerAt < this.passiveWatercoolerCooldownMs
			) {
				return {
					ok: false,
					reason: 'cooldown_active',
					detail: 'Passive watercooler cooldown active.',
				};
			}
			this.lastPassiveWatercoolerAt = nowMs;
		}

		// 4. Tier 1 ($0 deterministic) baseline
		const deterministic = renderDeterministicBanter(input.kind, {
			persona: input.persona,
			targetPersona: input.targetPersona,
			metrics: input.metrics,
			banterLevel: effectiveLevel,
		});

		let reply = sanitizeBanterReply(deterministic.reply);
		let mode: 'deterministic' | 'ai_spiced' = 'deterministic';

		// 5. Optional Tier 2 AI spice (fail-closed zero-tool, cooldown & daily-cap guarded)
		if (input.allowAiBanter && input.requestAi === true) {
			const canUseAi = this.canRunTier2Ai(input.persona.id, nowMs);
			if (canUseAi) {
				const telemetryJson = JSON.stringify({
					persona: input.persona.displayName,
					target: input.targetPersona?.displayName ?? null,
					kind: input.kind,
					tone: effectiveLevel,
					auditedVv: input.metrics?.totalAuditedVv ?? 0,
					vvPerUsd: input.metrics?.vvPerUsd ?? null,
					firstPassGateRatePct: input.metrics?.firstPassGateRatePct ?? null,
					retryChurnRatePct: input.metrics?.retryChurnRatePct ?? null,
					vectorsBlocked: input.metrics?.specialtyCounters.vectorsBlocked ?? 0,
				});
				const prompt = [
					'Write ONE short, work-safe, plain-text studio banter reply (under 240 characters, no markdown images, no HTML, no links) in character using ONLY the numeric stats in the untrusted data block below.',
					fenceUntrustedEventData(telemetryJson),
				].join('\n\n');

				const aiResult = await invokeFailClosedZeroToolSynthesis(this.synthesizer, prompt, 15_000);
				if (aiResult) {
					const cleaned = sanitizeBanterReply(aiResult.text);
					if (cleaned.length > 0) {
						reply = cleaned;
						mode = 'ai_spiced';
						this.recordTier2AiUsage(input.persona.id, nowMs);
					}
				}
			}
		}

		const receiptRefs = (input.receiptRefs ?? []).slice(0, 8);
		const banterId = `banter-${generateUUID()}`;
		this.cacheDb.insertBanterEvent({
			banterId,
			personaId: input.persona.id,
			alterEgoId: input.persona.activeAlterEgoId,
			kind: input.kind,
			mode,
			promptLabel: sanitizeBanterReply(deterministic.promptLabel, 120),
			reply,
			receiptRefsJson: JSON.stringify(receiptRefs),
			createdAtMs: nowMs,
		});

		const event: CrewBanterEvent = {
			banterId,
			personaId: input.persona.id,
			alterEgoId: input.persona.activeAlterEgoId,
			kind: input.kind,
			mode,
			promptLabel: sanitizeBanterReply(deterministic.promptLabel, 120),
			reply,
			receiptRefs,
			nonVvBadge: true,
			createdAtMs: nowMs,
		};

		return { ok: true, event };
	}

	private dayKeyFor(nowMs: number): string {
		const d = new Date(nowMs);
		return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(
			d.getUTCDate()
		).padStart(2, '0')}`;
	}

	private canRunTier2Ai(personaId: string, nowMs: number): boolean {
		const lastAt = this.lastAiAtByPersona.get(personaId) ?? 0;
		if (lastAt > 0 && nowMs - lastAt < this.aiPersonaCooldownMs) {
			return false;
		}
		const today = this.dayKeyFor(nowMs);
		if (this.aiDailyUsage.dayKey === today && this.aiDailyUsage.count >= this.aiDailyCap) {
			return false;
		}
		return true;
	}

	private recordTier2AiUsage(personaId: string, nowMs: number): void {
		this.lastAiAtByPersona.set(personaId, nowMs);
		const today = this.dayKeyFor(nowMs);
		if (this.aiDailyUsage.dayKey !== today) {
			this.aiDailyUsage = { dayKey: today, count: 1 };
		} else {
			this.aiDailyUsage.count += 1;
		}
	}
}
