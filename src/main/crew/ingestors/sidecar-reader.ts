/**
 * Source B3 Ingestor: Bounded FD-Pinned Workspace Persona Sidecar Reader.
 *
 * Reads root persona sidecars (`.crew.json`, `.rainmaker.json`, `.propellerhead.json`,
 * `.neckbeard.json`, `.hipster.json`, `.edgelord.json`, `.rainmaker-inbox.jsonl`,
 * plus optional dynamic `.<persona>.json` files) with:
 * - Strictly `512 KB` (`MAX_SIDECAR_BYTES`) FD-pinned reads via `path-safety.ts` (`O_NOFOLLOW`)
 * - Prototype-pollution stripping
 * - Strict allowlist schema extraction (all unknown fields dropped)
 * - Bidi/control-char sanitization and shared Crew DLP scrubbing
 */

import * as path from 'path';
import { MAX_SIDECAR_BYTES } from '../../../shared/crew/constants';
import { redactCrewText } from '../dlp-redactor';
import {
	parseSafeJson,
	readBoundedFileSync,
	readBoundedJsonSync,
	sanitizeUntrustedText,
} from '../path-safety';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const ROOT_PERSONA_SIDECAR_FILES = [
	'.crew.json',
	'.rainmaker.json',
	'.measureup.json',
	'.propellerhead.json',
	'.neckbeard.json',
	'.hipster.json',
	'.edgelord.json',
	'.rainmaker-inbox.jsonl',
] as const;

const RAINMAKER_MAX_REVIEW_ROUNDS = 3;
const RAINMAKER_STUCK_TIMEOUT_MINUTES = 20;
const RAINMAKER_MAX_BACKLOG_ITEMS = 64;

export const MAX_INBOX_TAIL_LINES = 50;
export const MAX_INBOX_LINE_BYTES = 4096;

// ---------------------------------------------------------------------------
// Allowlisted Sidecar DTOs
// ---------------------------------------------------------------------------

export interface CrewRootConfigSidecar {
	autonomyLevel: string | null;
	rigorLevel: string | null;
	activeSquad: string[];
}

export interface RainMakerVerifiedBacklogItem {
	id: string;
	title: string;
	valueScore: number;
	assignedTo: string[];
	acceptanceProof: string;
	reviewRounds: number;
	deliveredAtMs: number | null;
}

export interface RainMakerSidecarSummary {
	activeOutcome: string | null;
	cutline: string[];
	milestones: string[];
	deliveredCount: number;
	cutCount: number;
	/** Verified delivered backlog items passing RainMaker's public computeVerifiedValue() + INV-LLM-07 gates. */
	verifiedItems?: RainMakerVerifiedBacklogItem[];
}

export interface MeasureUpSidecarSummary {
	verifiedValueTotal: number;
	vvPerDollar: number | null;
	vvPerMillionTokens: number | null;
	grossMarginPct: number | null;
	marginPositive: boolean | null;
	updatedAtMs: number | null;
}

export interface PropellerHeadSidecarSummary {
	invariants: string[];
	activeDag: string[];
	slicesCount: number;
	rootCausesCount: number;
}

export interface NeckBeardSidecarSummary {
	boundaries: string[];
	architectureFlows: string[];
	bridgesCount: number;
	guardBlocksCount: number;
}

export interface HipsterSidecarSummary {
	uxVerdicts: string[];
	liveProofsCount: number;
	frictionRemovedCount: number;
}

export interface EdgeLordSidecarSummary {
	blockedVectors: string[];
	openRisks: string[];
	shieldBlocksCount: number;
}

export interface RainMakerInboxEntry {
	id: string | null;
	from: string | null;
	summary: string;
	timestampMs: number | null;
}

export interface WorkspaceSidecarsSnapshot {
	crewConfig: CrewRootConfigSidecar | null;
	rainmaker: RainMakerSidecarSummary | null;
	measureup?: MeasureUpSidecarSummary | null;
	propellerhead: PropellerHeadSidecarSummary | null;
	neckbeard: NeckBeardSidecarSummary | null;
	hipster: HipsterSidecarSummary | null;
	edgelord: EdgeLordSidecarSummary | null;
	rainmakerInbox: RainMakerInboxEntry[];
	warnings: string[];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function cleanText(raw: unknown, maxChars = 240): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	// Run DLP on complete lines before flattening or truncating so markings past
	// `maxChars` (for example a trailing `CUI//` token) still redact the full line.
	const redacted = redactCrewText(trimmed, { preserveNewlines: true }).text;
	const flattened = sanitizeUntrustedText(redacted, {
		preserveNewlines: false,
		maxChars,
	}).trim();
	return flattened || null;
}

function cleanStringList(raw: unknown, maxItems = 32, maxChars = 160): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	for (const item of raw) {
		if (out.length >= maxItems) break;
		if (typeof item === 'string') {
			const cleaned = cleanText(item, maxChars);
			if (cleaned) out.push(cleaned);
		} else if (item && typeof item === 'object') {
			const rec = item as Record<string, unknown>;
			const label = cleanText(rec.title ?? rec.name ?? rec.id ?? rec.summary, maxChars);
			if (label) out.push(label);
		}
	}
	return out;
}

const MAX_MEASUREUP_ABS_VALUE = 1e15;

function parseFinitePrimitiveNumber(raw: unknown): number | null {
	if (typeof raw === 'number') {
		return Number.isFinite(raw) ? raw : null;
	}
	if (typeof raw === 'string') {
		const trimmed = raw.trim();
		if (!trimmed) return null;
		const n = Number(trimmed);
		return Number.isFinite(n) ? n : null;
	}
	return null;
}

function roundBoundedFinite(
	value: number | null,
	scale: number,
	allowNegative = false
): number | null {
	if (value === null || !Number.isFinite(value)) return null;
	if (!allowNegative && value < 0) return null;
	if (Math.abs(value) > MAX_MEASUREUP_ABS_VALUE) return null;
	const scaled = value * scale;
	if (!Number.isFinite(scaled)) return null;
	const rounded = Math.round(scaled) / scale;
	return Number.isFinite(rounded) ? rounded : null;
}

function cleanCount(raw: unknown, fallback = 0): number {
	if (Array.isArray(raw)) return raw.length;
	const n = parseFinitePrimitiveNumber(raw);
	return n !== null && n >= 0 ? Math.floor(n) : fallback;
}

function parseTimestampMs(raw: unknown): number | null {
	if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.floor(raw);
	if (typeof raw === 'string' && raw.trim().length > 0) {
		const parsed = Date.parse(raw.trim());
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	}
	return null;
}

/**
 * Extract delivered, verified, non-churn-capped backlog items from `.rainmaker.json`
 * mirroring public `RainMaker/hooks/ledger.js` `computeVerifiedValue()` + `INV-LLM-07`.
 */
function parseRainMakerVerifiedItems(
	rawRm: Record<string, unknown>
): RainMakerVerifiedBacklogItem[] {
	const list = Array.isArray(rawRm.approvedBacklog)
		? rawRm.approvedBacklog
		: Array.isArray(rawRm.deliveredItems)
			? rawRm.deliveredItems
			: Array.isArray(rawRm.backlog)
				? rawRm.backlog
				: [];
	const out: RainMakerVerifiedBacklogItem[] = [];
	const seenIds = new Set<string>();

	for (let i = 0; i < list.length && out.length < RAINMAKER_MAX_BACKLOG_ITEMS; i += 1) {
		const entry = list[i];
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
		const item = entry as Record<string, unknown>;

		if (typeof item.status !== 'string' || item.status.trim().toLowerCase() !== 'delivered') {
			continue;
		}
		if (item.verified === false) continue;

		const proof = cleanText(item.acceptanceProof ?? item.proof, 200);
		if (!proof) continue;

		// INV-LLM-07: Churn-capped slices (> 3 rounds or > 20 min stuck) earn 0 VV
		if (item.churnCapped === true) continue;
		const rounds = parseFinitePrimitiveNumber(item.reviewRounds) ?? 0;
		if (rounds > RAINMAKER_MAX_REVIEW_ROUNDS) continue;
		const stuckMins = parseFinitePrimitiveNumber(item.stuckMinutes) ?? 0;
		if (stuckMins > RAINMAKER_STUCK_TIMEOUT_MINUTES) continue;
		const stuckSecs = parseFinitePrimitiveNumber(item.stuckSeconds) ?? 0;
		if (stuckSecs > RAINMAKER_STUCK_TIMEOUT_MINUTES * 60) continue;

		const rawScore = parseFinitePrimitiveNumber(item.valueScore ?? item.verifiedValue ?? item.vv);
		if (rawScore === null || rawScore <= 0) continue;
		const valueScore = Math.min(9999, Math.round(rawScore * 100) / 100);

		const id = cleanText(item.id, 48) ?? `VAL-${String(i + 1).padStart(2, '0')}`;
		if (seenIds.has(id)) continue;

		const title = cleanText(item.title ?? item.summary, 180) ?? id;
		const rawAssigned = Array.isArray(item.assignedTo)
			? item.assignedTo
			: typeof item.assignedTo === 'string'
				? [item.assignedTo]
				: [];
		const assignedTo = Array.from(
			new Set(
				rawAssigned
					.filter((a): a is string => typeof a === 'string')
					.map((a) =>
						a
							.trim()
							.toLowerCase()
							.replace(/[^a-z0-9_-]/g, '')
					)
					.filter((a) => a.length > 0)
			)
		);
		if (assignedTo.length === 0) continue;
		seenIds.add(id);

		out.push({
			id,
			title,
			valueScore,
			assignedTo,
			acceptanceProof: proof,
			reviewRounds: rounds >= 0 ? Math.floor(rounds) : 0,
			deliveredAtMs: parseTimestampMs(item.deliveredAtIso ?? item.deliveredAtMs ?? item.updatedAt),
		});
	}

	return out;
}

function readRootSidecarJson(
	workspaceRoot: string,
	filename: string,
	warnings: string[]
): Record<string, unknown> | null {
	const fullPath = path.join(workspaceRoot, filename);
	const res = readBoundedJsonSync<Record<string, unknown>>(fullPath, {
		allowedRoot: workspaceRoot,
		maxBytes: MAX_SIDECAR_BYTES,
	});
	if (!res.ok) {
		if (res.reason !== 'missing') {
			warnings.push(`${filename}: ${res.reason} (${res.detail})`);
		}
		return null;
	}
	if (!res.value || typeof res.value !== 'object' || Array.isArray(res.value)) {
		warnings.push(`${filename}: expected top-level JSON object`);
		return null;
	}
	return res.value;
}

// ---------------------------------------------------------------------------
// Main Reader
// ---------------------------------------------------------------------------

/**
 * Read and allowlist-parse root Crew persona sidecars in `workspaceRoot`.
 * Every file is FD-pinned, symlink-rejected, bounded to `512 KB`, and DLP-scrubbed.
 */
export function readWorkspaceSidecars(workspaceRoot: string): WorkspaceSidecarsSnapshot {
	const warnings: string[] = [];

	// 1. `.crew.json`
	let crewConfig: CrewRootConfigSidecar | null = null;
	const rawCrew = readRootSidecarJson(workspaceRoot, '.crew.json', warnings);
	if (rawCrew) {
		crewConfig = {
			autonomyLevel: cleanText(rawCrew.autonomyLevel ?? rawCrew.autonomy, 32),
			rigorLevel: cleanText(rawCrew.rigorLevel ?? rawCrew.rigor, 32),
			activeSquad: cleanStringList(
				rawCrew.activeSquad ?? rawCrew.squad ?? rawCrew.personas,
				32,
				64
			),
		};
	}

	// 2. `.rainmaker.json`
	let rainmaker: RainMakerSidecarSummary | null = null;
	const rawRm = readRootSidecarJson(workspaceRoot, '.rainmaker.json', warnings);
	if (rawRm) {
		const verifiedItems = parseRainMakerVerifiedItems(rawRm);
		rainmaker = {
			activeOutcome: cleanText(rawRm.activeOutcome ?? rawRm.northStar ?? rawRm.outcome, 240),
			cutline: cleanStringList(rawRm.cutline ?? rawRm.cutItems),
			milestones: cleanStringList(rawRm.milestones),
			deliveredCount: cleanCount(rawRm.deliveredCount ?? rawRm.delivered, verifiedItems.length),
			cutCount: cleanCount(rawRm.cutCount ?? rawRm.cutline),
			verifiedItems,
		};
	}

	// 2b. `.measureup.json` (optional standalone MeasureUp unit-economics sidecar)
	let measureup: MeasureUpSidecarSummary | null = null;
	const rawMu = readRootSidecarJson(workspaceRoot, '.measureup.json', warnings);
	if (rawMu) {
		const ue =
			rawMu.unitEconomics &&
			typeof rawMu.unitEconomics === 'object' &&
			!Array.isArray(rawMu.unitEconomics)
				? (rawMu.unitEconomics as Record<string, unknown>)
				: rawMu;
		const vvTotalRaw = parseFinitePrimitiveNumber(
			ue.verifiedValueTotal ?? rawMu.verifiedValueTotal
		);
		const vvPerDollarRaw = parseFinitePrimitiveNumber(ue.vvPerDollar);
		const vvPerMillionRaw = parseFinitePrimitiveNumber(ue.vvPerMillionTokens);
		const marginRaw = parseFinitePrimitiveNumber(ue.grossMarginPct);
		measureup = {
			verifiedValueTotal: roundBoundedFinite(vvTotalRaw, 100, false) ?? 0,
			vvPerDollar: roundBoundedFinite(vvPerDollarRaw, 10000, false),
			vvPerMillionTokens: roundBoundedFinite(vvPerMillionRaw, 10000, false),
			grossMarginPct: roundBoundedFinite(marginRaw, 100, true),
			marginPositive: typeof ue.marginPositive === 'boolean' ? ue.marginPositive : null,
			updatedAtMs: parseTimestampMs(rawMu.updatedAt ?? rawMu.updatedAtIso ?? ue.updatedAt),
		};
	}

	// 3. `.propellerhead.json`
	let propellerhead: PropellerHeadSidecarSummary | null = null;
	const rawPh = readRootSidecarJson(workspaceRoot, '.propellerhead.json', warnings);
	if (rawPh) {
		const invariants = cleanStringList(rawPh.invariants);
		const activeDag = cleanStringList(rawPh.activeDag ?? rawPh.slices);
		propellerhead = {
			invariants,
			activeDag,
			slicesCount: cleanCount(rawPh.slicesCount ?? rawPh.slices, activeDag.length),
			rootCausesCount: cleanCount(rawPh.rootCausesCount ?? rawPh.rootCauses),
		};
	}

	// 4. `.neckbeard.json`
	let neckbeard: NeckBeardSidecarSummary | null = null;
	const rawNb = readRootSidecarJson(workspaceRoot, '.neckbeard.json', warnings);
	if (rawNb) {
		const archObj =
			rawNb.architecture && typeof rawNb.architecture === 'object'
				? (rawNb.architecture as Record<string, unknown>)
				: null;
		neckbeard = {
			boundaries: cleanStringList(rawNb.boundaries),
			architectureFlows: cleanStringList(archObj?.flows ?? rawNb.flows),
			bridgesCount: cleanCount(rawNb.bridgesCount ?? rawNb.bridges),
			guardBlocksCount: cleanCount(rawNb.guardBlocksCount ?? rawNb.guardBlocks),
		};
	}

	// 5. `.hipster.json`
	let hipster: HipsterSidecarSummary | null = null;
	const rawHp = readRootSidecarJson(workspaceRoot, '.hipster.json', warnings);
	if (rawHp) {
		const uxVerdicts = cleanStringList(rawHp.uxVerdicts ?? rawHp.verdicts);
		hipster = {
			uxVerdicts,
			liveProofsCount: cleanCount(rawHp.liveProofsCount ?? rawHp.liveProofs),
			frictionRemovedCount: cleanCount(rawHp.frictionRemovedCount ?? rawHp.frictionRemoved),
		};
	}

	// 6. `.edgelord.json`
	let edgelord: EdgeLordSidecarSummary | null = null;
	const rawEl = readRootSidecarJson(workspaceRoot, '.edgelord.json', warnings);
	if (rawEl) {
		const blockedVectors = cleanStringList(rawEl.blockedVectors ?? rawEl.vectorsBlocked);
		const openRisks = cleanStringList(rawEl.openRisks ?? rawEl.risks);
		edgelord = {
			blockedVectors,
			openRisks,
			shieldBlocksCount: cleanCount(
				rawEl.shieldBlocksCount ?? rawEl.blockedVectors,
				blockedVectors.length
			),
		};
	}

	// 7. `.rainmaker-inbox.jsonl` (tail <= 50 lines, each <= 4096 B, file cap 512 KB tail)
	const rainmakerInbox: RainMakerInboxEntry[] = [];
	const inboxPath = path.join(workspaceRoot, '.rainmaker-inbox.jsonl');
	const inboxRead = readBoundedFileSync(inboxPath, {
		allowedRoot: workspaceRoot,
		maxBytes: MAX_SIDECAR_BYTES,
		mode: 'tail',
	});
	if (inboxRead.ok) {
		const lines = inboxRead.content
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l.length > 0);
		const tailLines = lines.slice(-MAX_INBOX_TAIL_LINES);
		for (const line of tailLines) {
			if (Buffer.byteLength(line, 'utf8') > MAX_INBOX_LINE_BYTES) {
				warnings.push('.rainmaker-inbox.jsonl: skipped oversized JSONL line (> 4096 B)');
				continue;
			}
			try {
				const parsed = parseSafeJson<Record<string, unknown>>(line);
				if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
				const summary = cleanText(parsed.summary ?? parsed.message ?? parsed.title, 240);
				if (!summary) continue;
				const tsRaw = parsed.timestampMs ?? parsed.timestamp ?? parsed.createdAt;
				const tsNum = typeof tsRaw === 'number' && Number.isFinite(tsRaw) ? tsRaw : null;
				rainmakerInbox.push({
					id: cleanText(parsed.id, 80),
					from: cleanText(parsed.from ?? parsed.personaId, 64),
					summary,
					timestampMs: tsNum,
				});
			} catch {
				warnings.push('.rainmaker-inbox.jsonl: skipped malformed JSONL line');
			}
		}
	} else if (inboxRead.reason !== 'missing') {
		warnings.push(`.rainmaker-inbox.jsonl: ${inboxRead.reason} (${inboxRead.detail})`);
	}

	return {
		crewConfig,
		rainmaker,
		measureup,
		propellerhead,
		neckbeard,
		hipster,
		edgelord,
		rainmakerInbox,
		warnings,
	};
}
