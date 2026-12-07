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
	'.propellerhead.json',
	'.neckbeard.json',
	'.hipster.json',
	'.edgelord.json',
	'.rainmaker-inbox.jsonl',
] as const;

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

export interface RainMakerSidecarSummary {
	activeOutcome: string | null;
	cutline: string[];
	milestones: string[];
	deliveredCount: number;
	cutCount: number;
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
	const sanitized = sanitizeUntrustedText(trimmed, { preserveNewlines: false, maxChars });
	return redactCrewText(sanitized, { preserveNewlines: false }).text;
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

function cleanCount(raw: unknown, fallback = 0): number {
	if (Array.isArray(raw)) return raw.length;
	const n = typeof raw === 'number' ? raw : Number(raw);
	return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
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
		rainmaker = {
			activeOutcome: cleanText(rawRm.activeOutcome ?? rawRm.northStar ?? rawRm.outcome, 240),
			cutline: cleanStringList(rawRm.cutline ?? rawRm.cutItems),
			milestones: cleanStringList(rawRm.milestones),
			deliveredCount: cleanCount(rawRm.deliveredCount ?? rawRm.delivered),
			cutCount: cleanCount(rawRm.cutCount ?? rawRm.cutline),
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
		propellerhead,
		neckbeard,
		hipster,
		edgelord,
		rainmakerInbox,
		warnings,
	};
}
