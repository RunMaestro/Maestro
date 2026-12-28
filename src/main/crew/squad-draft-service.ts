/**
 * Phase 6 Electron-Free Pre-Flight Squad Draft & Relative Token Weight Estimator
 * (`src/main/crew/squad-draft-service.ts`).
 *
 * Reconciled against `expansion-board.md` Post #18 (Floor #10) and
 * `metrics-expansion-spec.md` Section 6:
 * - Validates squad presets (`auto`, `founding-5`, `core-build`, `fast-spike`, `security-red-team`,
 *   `ops`, `growth`, `all`, `custom`) and custom persona slug arrays (`1 <= personas.length <= 8`,
 *   or empty for dynamic `auto` prompt routing).
 * - Strictly enforces `CREW_PERSONA_ID_RE` on every persona/alter-ego slug and rejects
 *   any raw community pack descriptions, banter text, control/bidi chars, or prompt injection.
 * - Computes `Estimated Relative Weight` (`1.0x`..`3x+`) using `src/shared/percentiles.ts`
 *   on `n >= 5` historical per-persona median billable tokens (with fleet `n >= 10`) or
 *   transparent static role priors. NEVER emits fabricated point USD quotes.
 * - Generates a visible, inspectable host-templated `[CREW-DRAFT]` prompt preamble
 *   capped at `<= 1024` bytes.
 */

import {
	CREW_BUILTIN_PERSONA_MAP,
	CREW_SQUAD_DRAFT_PRESET_MEMBERS,
	CREW_SQUAD_VERIFICATION_MODES,
	isCrewPostureAutonomyLevel,
	isCrewRigorLevel,
	isCrewSquadDraftPreset,
	isValidCrewPersonaId,
	MAX_SQUAD_DRAFT_PERSONAS,
	MAX_SQUAD_DRAFT_PREAMBLE_BYTES,
	MIN_DRAFT_FLEET_SAMPLES,
	MIN_DRAFT_HISTORICAL_SAMPLES,
	MIN_SAMPLE_SIZE_ESTABLISHED,
	normalizeCrewPostureAutonomy,
	WATCHDOG_FUTURE_CLOCK_SKEW_MS,
} from '../../shared/crew/constants';
import type {
	CrewPostureAutonomyLevel,
	CrewRelativeWeightEstimate,
	CrewRigorLevel,
	CrewSquadDraft,
	CrewSquadDraftPersonaRole,
	CrewSquadDraftPersonaWeight,
	CrewSquadDraftPreset,
	CrewSquadVerificationMode,
} from '../../shared/crew/types';
import { renderCrewDirectiveLine } from '../../shared/crew/promptGuardrails';
import { percentileOfSorted, percentilesFromSorted } from '../../shared/percentiles';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface HistoricalSliceWeightSample {
	personaId: string;
	billableTokens: number;
	costUsd: number | null;
	timestampMs: number;
	retryChurn?: boolean;
	reviewRounds?: number;
}

export interface SquadDraftInput {
	presetId?: CrewSquadDraftPreset | string;
	personas?: readonly string[];
	alterEgoSelections?: Record<string, string>;
	rigorOverrides?: Record<string, CrewRigorLevel>;
	autonomy?: CrewPostureAutonomyLevel | string;
	verificationMode?: CrewSquadVerificationMode;
	expectedWaves?: number;
	targetMode?: 'composer' | 'autorun';
	workspaceHash?: string;
	/** Optional trailing 90d historical slice samples for empirical median weight calibration. */
	historicalSlices?: readonly HistoricalSliceWeightSample[];
	/** Optional Power User Mode custom directive template (validated via promptGuardrails). */
	customDirectiveTemplate?: string | null;
	nowMs?: number;
}

export interface ParsedCrewDraftPreamble {
	presetId: CrewSquadDraftPreset;
	personas: string[];
	targetMode: 'composer' | 'autorun';
	autonomy: CrewPostureAutonomyLevel;
	verificationMode: CrewSquadVerificationMode;
	expectedWaves: number;
}

// ---------------------------------------------------------------------------
// Static Role Priors & Multipliers (MeasureUp Section 6.2)
// ---------------------------------------------------------------------------

const ROLE_PRIOR_WEIGHT: Readonly<Record<CrewSquadDraftPersonaRole, number>> = {
	writer: 1.0,
	verifier: 0.65,
	auditor: 0.65,
	coordinator: 0.45,
	specialist: 0.85,
};

const RIGOR_WEIGHT_MULTIPLIER: Readonly<Record<CrewRigorLevel, number>> = {
	off: 0.5,
	lite: 0.85,
	full: 1.0,
	paranoid: 1.25,
};

const PERSONA_DEFAULT_ROLES: Readonly<Record<string, CrewSquadDraftPersonaRole>> = {
	headhoncho: 'coordinator',
	rainmaker: 'coordinator',
	propellerhead: 'coordinator',
	neckbeard: 'writer',
	hipster: 'writer',
	edgelord: 'auditor',
	infrasmith: 'specialist',
	userchamp: 'specialist',
	redline: 'auditor',
	storyteller: 'specialist',
	cloutchaser: 'specialist',
	measureup: 'auditor',
	dealmaker: 'specialist',
	pacemaker: 'verifier',
	tinfoil: 'auditor',
};

export const MAX_CREW_DRAFT_HEADER_ATTR_CHARS = 512;

const CREW_DRAFT_HEADER_RE = new RegExp(
	`^\\[CREW-DRAFT\\s+([^\\]]{1,${MAX_CREW_DRAFT_HEADER_ATTR_CHARS}})\\]`
);

const DEFAULT_WEIGHT_DISCLAIMER =
	'Estimated Relative Weight compares expected billable token load against a 1.0x solo unverified turn. Actual token usage and cost depend on prompt size, context cache hits, and model pricing.';

const AUTO_WEIGHT_DISCLAIMER =
	'Auto mode lets Crew analyze your prompt and select only the minimal squad on demand. Estimated Relative Weight is an adaptive prior; actual token usage varies with task complexity.';

/** Baseline adaptive role-prior factor sum for dynamic `auto` mode (~minimal 2-persona squad). */
const AUTO_ADAPTIVE_FACTOR_SUM = 1.75;

function clamp(value: number, min: number, max: number): number {
	return Math.max(min, Math.min(max, value));
}

function round1(value: number): number {
	return Math.round(value * 10) / 10;
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

export function inferPersonaDraftRole(personaId: string): CrewSquadDraftPersonaRole {
	if (PERSONA_DEFAULT_ROLES[personaId]) {
		return PERSONA_DEFAULT_ROLES[personaId];
	}
	const builtin = CREW_BUILTIN_PERSONA_MAP[personaId];
	if (!builtin) return 'specialist';
	if (builtin.squad === 'governance') return 'coordinator';
	if (builtin.squad === 'build') return 'writer';
	return 'specialist';
}

// ---------------------------------------------------------------------------
// Validation (Floor #10: Zero Prompt Injection / <= 8 Slug Cap)
// ---------------------------------------------------------------------------

/**
 * Resolve and strictly validate the target persona slug list for a squad draft.
 * Rejects empty lists, lists exceeding `MAX_SQUAD_DRAFT_PERSONAS` (8), unknown presets,
 * and any slug failing `CREW_PERSONA_ID_RE` (blocking prompt injection & pack text smuggling).
 */
export function resolveValidatedDraftPersonas(input: {
	presetId?: string;
	personas?: readonly string[];
}): { presetId: CrewSquadDraftPreset; personas: string[] } {
	let presetId: CrewSquadDraftPreset;
	if (input.presetId === undefined || input.presetId === '') {
		presetId = input.personas && input.personas.length > 0 ? 'custom' : 'founding-5';
	} else if (isCrewSquadDraftPreset(input.presetId)) {
		presetId = input.presetId;
	} else {
		throw new Error(`Invalid squad draft preset: ${String(input.presetId)}`);
	}

	let rawList: readonly string[];
	if (input.personas !== undefined) {
		if (!Array.isArray(input.personas)) {
			throw new Error('Squad draft personas must be an array of canonical persona slugs.');
		}
		rawList = input.personas;
	} else if (presetId === 'auto') {
		rawList = [];
	} else if (presetId === 'custom') {
		throw new Error('Custom squad draft requires at least 1 validated persona slug.');
	} else {
		rawList = CREW_SQUAD_DRAFT_PRESET_MEMBERS[presetId];
	}

	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const entry of rawList) {
		if (typeof entry !== 'string' || !isValidCrewPersonaId(entry)) {
			throw new Error(
				`Invalid persona slug in squad draft: slugs must match /^[a-z0-9][a-z0-9_-]{1,47}$/.`
			);
		}
		if (!seen.has(entry)) {
			seen.add(entry);
			deduped.push(entry);
		}
	}

	if (deduped.length < 1 && presetId !== 'auto') {
		throw new Error('Squad draft must include at least 1 persona.');
	}
	if (deduped.length > MAX_SQUAD_DRAFT_PERSONAS) {
		throw new Error(
			`Squad draft exceeds maximum of ${MAX_SQUAD_DRAFT_PERSONAS} personas (received ${deduped.length}).`
		);
	}

	return { presetId, personas: deduped };
}

function validateAlterEgoSelections(
	raw: Record<string, string> | undefined,
	selectedPersonas: readonly string[]
): Record<string, string> | undefined {
	if (!raw) return undefined;
	const allowed = new Set(selectedPersonas);
	const out: Record<string, string> = {};
	for (const [personaId, alterEgoId] of Object.entries(raw)) {
		if (!isValidCrewPersonaId(personaId) || !allowed.has(personaId)) {
			throw new Error(`Invalid persona key in alterEgoSelections: ${personaId}`);
		}
		if (!isValidCrewPersonaId(alterEgoId)) {
			throw new Error(
				`Invalid alter-ego slug for ${personaId}: must match /^[a-z0-9][a-z0-9_-]{1,47}$/.`
			);
		}
		out[personaId] = alterEgoId;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function validateRigorOverrides(
	raw: Record<string, CrewRigorLevel> | undefined,
	selectedPersonas: readonly string[]
): Record<string, CrewRigorLevel> | undefined {
	if (!raw) return undefined;
	const allowed = new Set(selectedPersonas);
	const out: Record<string, CrewRigorLevel> = {};
	for (const [personaId, rigor] of Object.entries(raw)) {
		if (!isValidCrewPersonaId(personaId)) {
			throw new Error(`Invalid persona key in rigorOverrides: ${personaId}`);
		}
		if (!isCrewRigorLevel(rigor)) {
			throw new Error(`Invalid rigor level for ${personaId}: ${String(rigor)}`);
		}
		// Saved workspace posture maps may include rigor overrides for personas not selected
		// in this draft; filter them cleanly instead of rejecting the draft.
		if (!allowed.has(personaId)) {
			continue;
		}
		out[personaId] = rigor;
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

// ---------------------------------------------------------------------------
// Relative Weight Estimator (MeasureUp Section 6)
// ---------------------------------------------------------------------------

export function estimateSquadRelativeWeight(params: {
	personas: readonly string[];
	rigorOverrides?: Record<string, CrewRigorLevel>;
	verificationMode: CrewSquadVerificationMode;
	expectedWaves: number;
	historicalSlices?: readonly HistoricalSliceWeightSample[];
	nowMs: number;
}): CrewRelativeWeightEstimate {
	const cleanSlices: HistoricalSliceWeightSample[] = [];
	for (const s of params.historicalSlices ?? []) {
		if (!s || !isValidCrewPersonaId(s.personaId)) continue;
		if (
			typeof s.billableTokens !== 'number' ||
			!Number.isFinite(s.billableTokens) ||
			s.billableTokens <= 0
		) {
			continue;
		}
		if (
			typeof s.timestampMs !== 'number' ||
			!Number.isFinite(s.timestampMs) ||
			s.timestampMs <= 0 ||
			s.timestampMs > params.nowMs + WATCHDOG_FUTURE_CLOCK_SKEW_MS
		) {
			continue;
		}
		if (
			s.costUsd !== null &&
			(typeof s.costUsd !== 'number' || !Number.isFinite(s.costUsd) || s.costUsd < 0)
		) {
			continue;
		}
		cleanSlices.push(s);
	}

	const fleetSortedTokens = cleanSlices.map((s) => s.billableTokens).sort((a, b) => a - b);
	const fleetDist = percentilesFromSorted(fleetSortedTokens);
	const hasFleetBaseline = fleetDist.count >= MIN_DRAFT_FLEET_SAMPLES && fleetDist.p50 > 0;

	const slicesByPersona = new Map<string, HistoricalSliceWeightSample[]>();
	for (const s of cleanSlices) {
		const list = slicesByPersona.get(s.personaId) ?? [];
		list.push(s);
		slicesByPersona.set(s.personaId, list);
	}

	const personaWeights: CrewSquadDraftPersonaWeight[] = [];
	let historicalCount = 0;
	let priorCount = 0;

	for (const personaId of params.personas) {
		const role = inferPersonaDraftRole(personaId);
		const pSlices = slicesByPersona.get(personaId) ?? [];
		const rigor = params.rigorOverrides?.[personaId] ?? 'full';
		const rigorMult = RIGOR_WEIGHT_MULTIPLIER[rigor];

		if (hasFleetBaseline && pSlices.length >= MIN_DRAFT_HISTORICAL_SAMPLES) {
			const sorted = pSlices.map((s) => s.billableTokens).sort((a, b) => a - b);
			const personaMedian = percentilesFromSorted(sorted).p50;
			const rawRatio = personaMedian / fleetDist.p50;
			const baseFactor = clamp(rawRatio, 0.5, 2.5);
			personaWeights.push({
				personaId,
				role,
				factor: round2(baseFactor * rigorMult),
				basis: 'historical_median',
				sampleN: pSlices.length,
			});
			historicalCount += 1;
		} else {
			const baseFactor = ROLE_PRIOR_WEIGHT[role];
			personaWeights.push({
				personaId,
				role,
				factor: round2(baseFactor * rigorMult),
				basis: 'role_prior',
				sampleN: pSlices.length,
			});
			priorCount += 1;
		}
	}

	// Verification & coordination multiplier (MeasureUp Section 6.2)
	const evaluatedCount = cleanSlices.length;
	const retryChurnRate =
		evaluatedCount > 0
			? cleanSlices.filter((s) => s.retryChurn === true).length / evaluatedCount
			: 0;
	const avgReviewRounds =
		evaluatedCount > 0
			? cleanSlices.reduce((sum, s) => sum + Math.max(1, s.reviewRounds ?? 1), 0) / evaluatedCount
			: 1;

	let verificationMultiplier = 1.0;
	if (params.verificationMode === 'single_verifier') {
		verificationMultiplier =
			evaluatedCount >= MIN_SAMPLE_SIZE_ESTABLISHED
				? clamp(1.05 + 0.5 * retryChurnRate, 1.1, 1.35)
				: 1.15;
	} else if (params.verificationMode === 'cross_family_verifier') {
		verificationMultiplier =
			evaluatedCount >= MIN_SAMPLE_SIZE_ESTABLISHED
				? clamp(1.15 + 0.5 * retryChurnRate, 1.2, 1.45)
				: 1.25;
	} else if (params.verificationMode === 'full_3_gate_flashmob') {
		verificationMultiplier =
			evaluatedCount >= MIN_SAMPLE_SIZE_ESTABLISHED
				? clamp(1.2 + clamp(avgReviewRounds - 1.0, 0, 0.55), 1.25, 1.75)
				: 1.35;
	}
	verificationMultiplier = round2(verificationMultiplier);

	const expectedWaves = clamp(Math.round(params.expectedWaves), 1, 5);
	const waveMultiplier = round2(1.0 + 0.35 * (expectedWaves - 1));

	const isAutoDynamic = params.personas.length === 0;
	const sumFactors = isAutoDynamic
		? AUTO_ADAPTIVE_FACTOR_SUM
		: personaWeights.reduce((sum, item) => sum + item.factor, 0);
	const relativeWeight = Math.max(
		1.0,
		round1(sumFactors * verificationMultiplier * waveMultiplier)
	);

	let weightTier: CrewRelativeWeightEstimate['weightTier'];
	if (relativeWeight <= 1.5) weightTier = 'light';
	else if (relativeWeight <= 2.9) weightTier = 'moderate';
	else if (relativeWeight <= 4.9) weightTier = 'heavy';
	else weightTier = 'swarm';

	let confidence: CrewRelativeWeightEstimate['confidence'];
	if (historicalCount === personaWeights.length && personaWeights.length > 0) {
		confidence = 'historical';
	} else if (historicalCount > 0 && priorCount > 0) {
		confidence = 'mixed';
	} else {
		confidence = 'heuristic_prior';
	}

	// Strictly informational historical cost band ONLY when fleet priced >= 80% AND every persona has n >= 5 priced slices
	const pricedSlices = cleanSlices.filter((s) => typeof s.costUsd === 'number' && s.costUsd > 0);
	const fleetPricedCoveragePct =
		cleanSlices.length > 0 ? (pricedSlices.length / cleanSlices.length) * 100 : 0;
	const allPersonasHavePricedHistory =
		personaWeights.length > 0 &&
		params.personas.every((pid) => {
			const pricedForPersona = (slicesByPersona.get(pid) ?? []).filter(
				(s) => typeof s.costUsd === 'number' && s.costUsd > 0
			);
			return pricedForPersona.length >= MIN_DRAFT_HISTORICAL_SAMPLES;
		});

	let historicalCostBandNote: string | null = null;
	if (fleetPricedCoveragePct >= 80 && allPersonasHavePricedHistory) {
		let p25Sum = 0;
		let p75Sum = 0;
		for (const pid of params.personas) {
			const costs = (slicesByPersona.get(pid) ?? [])
				.filter((s) => typeof s.costUsd === 'number' && s.costUsd > 0)
				.map((s) => s.costUsd as number)
				.sort((a, b) => a - b);
			p25Sum += percentileOfSorted(costs, 25);
			p75Sum += percentileOfSorted(costs, 75);
		}
		historicalCostBandNote = `Historical slice range (p25-p75, informational only): $${p25Sum.toFixed(2)}-$${p75Sum.toFixed(2)} per wave; actual cost varies with prompt and cache hits.`;
	}

	return {
		label: 'Estimated Relative Weight',
		relativeWeight,
		weightTier,
		confidence,
		verificationMode: params.verificationMode,
		verificationMultiplier,
		expectedWaves,
		waveMultiplier,
		historicalMedianTokensPerSlice: hasFleetBaseline ? Math.round(fleetDist.p50) : null,
		personas: personaWeights,
		historicalCostBandNote,
		disclaimer: isAutoDynamic ? AUTO_WEIGHT_DISCLAIMER : DEFAULT_WEIGHT_DISCLAIMER,
	};
}

// ---------------------------------------------------------------------------
// Host-Templated `[CREW-DRAFT]` Preamble Builder & Parser (Floor #10)
// ---------------------------------------------------------------------------

/**
 * Build a visible, inspectable, purely host-templated `[CREW-DRAFT]` prompt preamble.
 * Contains ONLY validated canonical slugs and allowlisted enum tokens (<= 1024 bytes).
 * ZERO raw community pack descriptions, banter strings, or hidden system overrides.
 */
export function buildCrewDraftPreamble(params: {
	presetId: CrewSquadDraftPreset;
	personas: readonly string[];
	alterEgoSelections?: Record<string, string>;
	rigorOverrides?: Record<string, CrewRigorLevel>;
	autonomy: CrewPostureAutonomyLevel;
	verificationMode: CrewSquadVerificationMode;
	expectedWaves: number;
	targetMode: 'composer' | 'autorun';
	relativeWeight: number;
	customDirectiveTemplate?: string | null;
}): string {
	const isAuto = params.presetId === 'auto' && params.personas.length === 0;
	const personaCsv = isAuto ? 'auto' : params.personas.join(',');
	const headerTokens = [
		`preset=${params.presetId}`,
		`personas=${personaCsv}`,
		`mode=${params.targetMode}`,
		`autonomy=${params.autonomy}`,
		`verify=${params.verificationMode}`,
		`waves=${params.expectedWaves}`,
		`weight=${params.relativeWeight.toFixed(1)}x`,
	];

	if (params.rigorOverrides && Object.keys(params.rigorOverrides).length > 0) {
		const rigorCsv = Object.entries(params.rigorOverrides)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([pid, level]) => `${pid}:${level}`)
			.join(',');
		headerTokens.push(`rigor=${rigorCsv}`);
	}

	if (params.alterEgoSelections && Object.keys(params.alterEgoSelections).length > 0) {
		const egoCsv = Object.entries(params.alterEgoSelections)
			.sort(([a], [b]) => a.localeCompare(b))
			.map(([pid, ego]) => `${pid}:${ego}`)
			.join(',');
		headerTokens.push(`alter_egos=${egoCsv}`);
	}

	const headerAttrs = headerTokens.join(' ');
	if (headerAttrs.length > MAX_CREW_DRAFT_HEADER_ATTR_CHARS) {
		throw new Error(
			`Generated [CREW-DRAFT] header attributes exceed ${MAX_CREW_DRAFT_HEADER_ATTR_CHARS} characters.`
		);
	}

	const headerLine = `[CREW-DRAFT ${headerAttrs}]`;
	const directiveLine = renderCrewDirectiveLine(params.customDirectiveTemplate, {
		personas: params.personas,
		autonomy: params.autonomy,
		verify: params.verificationMode,
		preset: params.presetId,
		waves: params.expectedWaves,
		mode: params.targetMode,
	});
	const combined = `${headerLine}\n${directiveLine}`;

	if (Buffer.byteLength(combined, 'utf8') > MAX_SQUAD_DRAFT_PREAMBLE_BYTES) {
		// Fall back to header-only if optional overrides pushed byte length near 1024B cap
		if (Buffer.byteLength(headerLine, 'utf8') <= MAX_SQUAD_DRAFT_PREAMBLE_BYTES) {
			return headerLine;
		}
		throw new Error(
			`Generated [CREW-DRAFT] preamble exceeds ${MAX_SQUAD_DRAFT_PREAMBLE_BYTES} bytes.`
		);
	}

	return combined;
}

/** Parse a host-templated `[CREW-DRAFT ...]` header line back into validated metadata. */
export function parseCrewDraftPreamble(text: string): ParsedCrewDraftPreamble | null {
	const firstLine = (text || '').split(/\r?\n/, 1)[0]?.trim() ?? '';
	const match = CREW_DRAFT_HEADER_RE.exec(firstLine);
	if (!match) return null;

	const kv = new Map<string, string>();
	for (const part of match[1].trim().split(/\s+/)) {
		const eqIdx = part.indexOf('=');
		if (eqIdx <= 0) continue;
		kv.set(part.slice(0, eqIdx), part.slice(eqIdx + 1));
	}

	const rawPreset = kv.get('preset');
	const rawPersonas = kv.get('personas');
	if (!rawPreset || !isCrewSquadDraftPreset(rawPreset) || !rawPersonas) return null;

	let personas: string[];
	if (rawPreset === 'auto' && rawPersonas === 'auto') {
		personas = [];
	} else {
		personas = rawPersonas.split(',').filter(Boolean);
		if (
			personas.length < 1 ||
			personas.length > MAX_SQUAD_DRAFT_PERSONAS ||
			!personas.every((p) => isValidCrewPersonaId(p))
		) {
			return null;
		}
	}

	const rawMode = kv.get('mode');
	const targetMode = rawMode === 'autorun' ? 'autorun' : 'composer';
	const autonomy = normalizeCrewPostureAutonomy(kv.get('autonomy'), 'critical-only');
	const rawVerify = kv.get('verify');
	const verificationMode: CrewSquadVerificationMode =
		rawVerify && (CREW_SQUAD_VERIFICATION_MODES as readonly string[]).includes(rawVerify)
			? (rawVerify as CrewSquadVerificationMode)
			: 'single_verifier';
	const rawWaves = Number(kv.get('waves') ?? '1');
	const expectedWaves = Number.isFinite(rawWaves) ? clamp(Math.round(rawWaves), 1, 5) : 1;

	return {
		presetId: rawPreset,
		personas,
		targetMode,
		autonomy,
		verificationMode,
		expectedWaves,
	};
}

// ---------------------------------------------------------------------------
// SquadDraftService
// ---------------------------------------------------------------------------

export class SquadDraftService {
	private readonly now: () => number;

	constructor(options: { now?: () => number } = {}) {
		this.now = options.now ?? (() => Date.now());
	}

	/**
	 * Build a validated `CrewSquadDraft` with `Estimated Relative Weight` and visible
	 * host-templated `[CREW-DRAFT]` prompt preamble.
	 */
	createDraft(input: SquadDraftInput = {}): CrewSquadDraft {
		const nowMs = input.nowMs ?? this.now();
		const { presetId, personas } = resolveValidatedDraftPersonas({
			presetId: input.presetId,
			personas: input.personas,
		});

		const alterEgoSelections = validateAlterEgoSelections(input.alterEgoSelections, personas);
		const rigorOverrides = validateRigorOverrides(input.rigorOverrides, personas);

		let autonomy: CrewPostureAutonomyLevel = 'critical-only';
		if (input.autonomy !== undefined) {
			const normalized = normalizeCrewPostureAutonomy(input.autonomy, 'critical-only');
			if (
				!isCrewPostureAutonomyLevel(input.autonomy) &&
				String(input.autonomy).replace(/_/g, '-') !== normalized
			) {
				throw new Error(`Invalid autonomy level in squad draft: ${String(input.autonomy)}`);
			}
			autonomy = normalized;
		}

		const verificationMode: CrewSquadVerificationMode =
			input.verificationMode &&
			(CREW_SQUAD_VERIFICATION_MODES as readonly string[]).includes(input.verificationMode)
				? input.verificationMode
				: presetId === 'auto'
					? 'single_verifier'
					: personas.length >= 4
						? 'full_3_gate_flashmob'
						: personas.length >= 2
							? 'single_verifier'
							: 'none';

		const expectedWaves = clamp(Math.round(input.expectedWaves ?? 1), 1, 5);
		const targetMode = input.targetMode === 'autorun' ? 'autorun' : 'composer';

		const weightEstimate = estimateSquadRelativeWeight({
			personas,
			rigorOverrides,
			verificationMode,
			expectedWaves,
			historicalSlices: input.historicalSlices,
			nowMs,
		});

		const preamble = buildCrewDraftPreamble({
			presetId,
			personas,
			alterEgoSelections,
			rigorOverrides,
			autonomy,
			verificationMode,
			expectedWaves,
			targetMode,
			relativeWeight: weightEstimate.relativeWeight,
			customDirectiveTemplate: input.customDirectiveTemplate,
		});

		return {
			presetId,
			personas,
			...(alterEgoSelections ? { alterEgoSelections } : {}),
			...(rigorOverrides ? { rigorOverrides } : {}),
			autonomy,
			verificationMode,
			expectedWaves,
			targetMode,
			weightEstimate,
			preamble,
			...(input.workspaceHash ? { workspaceHash: input.workspaceHash } : {}),
			generatedAtMs: nowMs,
		};
	}
}
