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
import { MAX_BANTER_CHARS, MAX_WATERCOOLER_CHAT_CHARS } from '../../shared/crew/constants';
import {
	stripHtmlTagsLinear,
	stripMarkdownImagesAndDangerousLinksLinear,
} from '../../shared/crew/textSanitize';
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

const MAX_BANTER_INPUT_CHARS = 65_536;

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
		redactPaths: false,
		redactEmails: false,
	}).text;
	const escaped = scrubbed.replace(/<\/untrusted_event_data/gi, '<\\/untrusted_event_data');
	return `<untrusted_event_data>\n${escaped}\n</untrusted_event_data>`;
}

/**
 * Strip Markdown image URLs, raw HTML tags, bidi/control chars, and hard secrets,
 * preserving local paths/emails in desktop UI replies and clamping to `maxChars`.
 */
export function sanitizeBanterReply(raw: string, maxChars = MAX_BANTER_CHARS): string {
	const bounded = raw.length > MAX_BANTER_INPUT_CHARS ? raw.slice(0, MAX_BANTER_INPUT_CHARS) : raw;
	let text = sanitizeUntrustedText(bounded, { preserveNewlines: true });
	text = redactCrewText(text, {
		preserveNewlines: true,
		redactPaths: false,
		redactEmails: false,
	}).text;
	text = stripMarkdownImagesAndDangerousLinksLinear(text, { mode: 'display' }).text;
	text = stripHtmlTagsLinear(text).text;
	text = sanitizeUntrustedText(text, { preserveNewlines: false });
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
export interface ZeroToolSynthesisOutcome {
	status: 'ok' | 'setup_failed' | 'error' | 'empty';
	text?: string;
	modelId?: string;
}

async function runFailClosedZeroToolSynthesis(
	synthesizer: ZeroToolSynthesizer | null | undefined,
	prompt: string,
	timeoutMs = 15_000
): Promise<ZeroToolSynthesisOutcome> {
	if (!synthesizer) return { status: 'setup_failed' };
	let agent: ReturnType<ZeroToolSynthesizer['resolveAgent']>;
	try {
		agent = synthesizer.resolveAgent();
	} catch {
		return { status: 'setup_failed' };
	}
	// EdgeLord Floor #3 / PropellerHead P0: strictly refuse spawn unless agent defines noToolsArgs
	if (!agent || !Array.isArray(agent.noToolsArgs) || agent.noToolsArgs.length === 0) {
		return { status: 'setup_failed' };
	}

	let isolatedTmpDir: string | null = null;
	try {
		isolatedTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-crew-notools-'));
	} catch {
		return { status: 'setup_failed' };
	}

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
		if (!trimmed) return { status: 'empty', modelId: agent.id };
		return { status: 'ok', text: trimmed, modelId: agent.id };
	} catch {
		return { status: 'error', modelId: agent.id };
	} finally {
		if (isolatedTmpDir) {
			try {
				fs.rmSync(isolatedTmpDir, { recursive: true, force: true });
			} catch {
				// Best-effort cleanup of empty temp dir
			}
		}
	}
}

export async function invokeFailClosedZeroToolSynthesis(
	synthesizer: ZeroToolSynthesizer | null | undefined,
	prompt: string,
	timeoutMs = 15_000
): Promise<{ text: string; modelId: string } | null> {
	const outcome = await runFailClosedZeroToolSynthesis(synthesizer, prompt, timeoutMs);
	if (outcome.status === 'ok' && outcome.text && outcome.modelId) {
		return { text: outcome.text, modelId: outcome.modelId };
	}
	return null;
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

export function extractBanterWorkspaceHash(
	receiptRefs: readonly string[] | null | undefined
): string | null {
	if (!Array.isArray(receiptRefs)) return null;
	for (const ref of receiptRefs) {
		if (typeof ref !== 'string') continue;
		const trimmed = ref.trim();
		if (trimmed.startsWith('workspace:')) {
			const ws = trimmed.slice('workspace:'.length).trim();
			if (ws) return ws;
		}
		if (trimmed.startsWith('wave:')) {
			const rest = trimmed.slice('wave:'.length);
			const sep = rest.indexOf(':');
			const ws = (sep >= 0 ? rest.slice(0, sep) : rest).trim();
			if (ws) return ws;
		}
		if (trimmed.startsWith('flashmob:')) {
			const rest = trimmed.slice('flashmob:'.length);
			const parts = rest.split(':');
			if (parts.length >= 2 && parts[0].trim()) {
				return parts[0].trim();
			}
		}
	}
	return null;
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
	/** Optional user message for interactive Watercooler persona conversation. */
	userMessage?: string | null;
	/** Optional bounded excerpt from the persona's installed SKILL.md for authentic voice. */
	skillVoiceExcerpt?: string | null;
	/** Recent prior Watercooler turns with this persona for conversational continuity. */
	recentTurns?: ReadonlyArray<{
		promptLabel: string;
		reply: string;
		workspaceHash?: string | null;
		workspaceContext?: string | null;
		receiptRefs?: readonly string[];
	}>;
	/** Optional active workspace hash for strict conversation-history scoping. */
	workspaceHash?: string | null;
	/** Optional active workspace/project context for grounded conversation. */
	workspaceContext?: string | null;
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

		const trimmedUserMessage = input.userMessage?.trim() ?? '';
		const isInteractiveChat = input.kind === 'watercooler' && trimmedUserMessage.length > 0;
		const replyMaxChars = isInteractiveChat ? MAX_WATERCOOLER_CHAT_CHARS : MAX_BANTER_CHARS;
		const labelMaxChars = isInteractiveChat ? 220 : 120;

		// 4. Tier 1 ($0 deterministic) baseline
		const deterministic = renderDeterministicBanter(input.kind, {
			persona: input.persona,
			targetPersona: input.targetPersona,
			metrics: input.metrics,
			banterLevel: effectiveLevel,
			userMessage: trimmedUserMessage || null,
			seed: nowMs,
		});

		let reply = sanitizeBanterReply(deterministic.reply, replyMaxChars);
		let mode: 'deterministic' | 'ai_spiced' = 'deterministic';

		const requestedWsHash = input.workspaceHash?.trim() || null;
		const requestedWsContext = input.workspaceContext?.trim() || null;
		const scopedRecentTurns = (input.recentTurns ?? [])
			.filter((turn) => {
				const turnWsHash =
					turn.workspaceHash?.trim() || extractBanterWorkspaceHash(turn.receiptRefs);
				const turnWsContext = turn.workspaceContext?.trim() || null;
				if (requestedWsHash !== null) {
					return turnWsHash !== null && turnWsHash === requestedWsHash;
				}
				if (requestedWsContext !== null) {
					if (turnWsHash !== null) {
						return false;
					}
					if (turnWsContext !== null) {
						return turnWsContext === requestedWsContext;
					}
					return true;
				}
				// No workspace resolved: accept only explicitly unscoped turns so workspace history never leaks.
				return turnWsHash === null && turnWsContext === null;
			})
			.slice(-4)
			.map((turn) => ({ promptLabel: turn.promptLabel, reply: turn.reply }));

		// 5. Optional Tier 2 AI synthesis (fail-closed zero-tool, local inference or zero-tool CLI).
		//    Require explicit AI opt-in (`allowAiBanter && requestAi === true`) for ALL banter
		//    including interactive Watercooler messages, and reserve the non-interactive quota
		//    synchronously BEFORE starting async synthesis so overlapping requests cannot overshoot.
		if (input.allowAiBanter && input.requestAi === true) {
			const releaseQuota = isInteractiveChat
				? () => {}
				: this.reserveTier2AiQuota(input.persona.id, nowMs);
			if (releaseQuota) {
				const activeEgo =
					input.persona.alterEgos.find((e) => e.id === input.persona.activeAlterEgoId)?.name ??
					input.persona.alterEgos[0]?.name ??
					input.persona.displayName;
				const contextPayload = JSON.stringify({
					persona: input.persona.displayName,
					alterEgo: activeEgo,
					squad: input.persona.squad,
					roleSummary: input.persona.roleSummary,
					gates: input.persona.gates,
					pushbackDomain: input.persona.pushbackDomain,
					nickname: input.persona.nickname,
					targetTeammate: input.targetPersona
						? {
								name: input.targetPersona.displayName,
								roleSummary: input.targetPersona.roleSummary,
							}
						: null,
					kind: input.kind,
					tone: effectiveLevel,
					workspace: requestedWsContext,
					userMessage: trimmedUserMessage || null,
					recentTurns: scopedRecentTurns,
					skillVoiceExcerpt: input.skillVoiceExcerpt
						? input.skillVoiceExcerpt.slice(0, 1200)
						: null,
					metrics: {
						auditedVv: input.metrics?.totalAuditedVv ?? 0,
						vvPerUsd: input.metrics?.vvPerUsd ?? null,
						firstPassGateRatePct: input.metrics?.firstPassGateRatePct ?? null,
						retryChurnRatePct: input.metrics?.retryChurnRatePct ?? null,
						vectorsBlocked: input.metrics?.specialtyCounters.vectorsBlocked ?? 0,
					},
				});

				const instruction = isInteractiveChat
					? `You are ${input.persona.displayName} (alter-ego: ${activeEgo}), a member of the user's Maestro Crew. You are chatting casually at the Watercooler so the user can get to know your personality, how you think, what you care about, and build real working rapport. Reply naturally in character to the userMessage in the data block below (2 to 5 concise sentences, plain text only, under ${replyMaxChars - 40} chars, no markdown images, no HTML). Be specific, candid, witty according to the tone, and reference your real role/gates or recent conversation when relevant.`
					: `Write ONE short, work-safe, plain-text studio banter reply (under 240 characters, no markdown images, no HTML, no links) in character as ${input.persona.displayName} (${activeEgo}) using the context in the untrusted data block below.`;

				const prompt = [instruction, fenceUntrustedEventData(contextPayload)].join('\n\n');

				const aiOutcome = await runFailClosedZeroToolSynthesis(
					this.synthesizer,
					prompt,
					isInteractiveChat ? 25_000 : 15_000
				);
				if (aiOutcome.status === 'setup_failed' || aiOutcome.status === 'error') {
					releaseQuota();
				} else if (aiOutcome.status === 'ok' && aiOutcome.text) {
					const cleaned = sanitizeBanterReply(aiOutcome.text, replyMaxChars);
					if (cleaned.length > 0) {
						reply = cleaned;
						mode = 'ai_spiced';
					}
				}
			}
		}

		const baseReceiptRefs = (input.receiptRefs ?? []).filter(
			(r): r is string => typeof r === 'string' && r.trim().length > 0
		);
		const wsReceiptRef = requestedWsHash ? `workspace:${requestedWsHash}` : null;
		const receiptRefs =
			wsReceiptRef && !baseReceiptRefs.includes(wsReceiptRef)
				? [wsReceiptRef, ...baseReceiptRefs].slice(0, 8)
				: baseReceiptRefs.slice(0, 8);
		const banterId = `banter-${generateUUID()}`;
		const promptLabel = sanitizeBanterReply(deterministic.promptLabel, labelMaxChars);
		this.cacheDb.insertBanterEvent({
			banterId,
			personaId: input.persona.id,
			alterEgoId: input.persona.activeAlterEgoId,
			kind: input.kind,
			mode,
			promptLabel,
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
			promptLabel,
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

	private reserveTier2AiQuota(personaId: string, nowMs: number): (() => void) | null {
		const lastAt = this.lastAiAtByPersona.get(personaId);
		if (lastAt !== undefined && lastAt > 0 && nowMs - lastAt < this.aiPersonaCooldownMs) {
			return null;
		}
		const today = this.dayKeyFor(nowMs);
		if (this.aiDailyUsage.dayKey === today && this.aiDailyUsage.count >= this.aiDailyCap) {
			return null;
		}

		if (this.aiDailyUsage.dayKey !== today) {
			this.aiDailyUsage = { dayKey: today, count: 1 };
		} else {
			this.aiDailyUsage.count += 1;
		}
		this.lastAiAtByPersona.set(personaId, nowMs);

		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (this.lastAiAtByPersona.get(personaId) === nowMs) {
				if (lastAt === undefined) {
					this.lastAiAtByPersona.delete(personaId);
				} else {
					this.lastAiAtByPersona.set(personaId, lastAt);
				}
			}
			if (this.aiDailyUsage.dayKey === today && this.aiDailyUsage.count > 0) {
				this.aiDailyUsage.count -= 1;
			}
		};
	}
}
