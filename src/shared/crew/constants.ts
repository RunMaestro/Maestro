/**
 * Pure, bundle-safe Crew plugin constants, hard ceilings, and runtime validators.
 *
 * Reconciled against the canonical CrewFlashMob contract (board.md Posts #18-#19):
 * - Open string persona IDs (never a closed union) so $CREW_CONFIG_DIR/registry/personas/*.json
 *   and DomainCraft drop-ins load cleanly.
 * - Strict ingestion, SQLite, watcher, IPC, banter, and graph cardinality ceilings.
 * - Canonical banter levels, time horizons, and CLI alias parsers.
 */

export interface CrewBuiltinAlterEgo {
	readonly id: string;
	readonly name: string;
}

export interface CrewBuiltinPersonaCatalogEntry {
	readonly id: string;
	readonly handle: string;
	readonly displayName: string;
	readonly kind: 'core' | 'specialist';
	readonly squad: 'governance' | 'build' | 'ops' | 'growth';
	readonly roleSummary: string;
	readonly wireEnvelope: string;
	readonly storeFile: string;
	readonly gates: readonly string[];
	readonly pushbackDomain: string;
	readonly alterEgos: readonly CrewBuiltinAlterEgo[];
}

/**
 * Open string persona ID pattern matching Crew ledger.rs `CHECK (length(persona_id) BETWEEN 2 AND 48)`.
 * Persona IDs are NEVER narrowed to a closed TypeScript union so drop-in and DomainCraft personas
 * load cleanly without code changes.
 */
export const CREW_PERSONA_ID_RE = /^[a-z0-9][a-z0-9_-]{1,47}$/;

/** Runtime guard validating an untrusted persona ID against `CREW_PERSONA_ID_RE`. */
export function isValidCrewPersonaId(value: unknown): value is string {
	return typeof value === 'string' && CREW_PERSONA_ID_RE.test(value);
}

/**
 * Canonical fallback catalog for the 13 Universal Personas plus `pacemaker`, `tinfoil`, and
 * `cipherpunk` (16 public personas total, matching `CrewFlashMob/lib/auto-update.js`).
 * Used only as fallback defaults when `$CREW_CONFIG_DIR/registry` is absent or omits a field.
 */
export const CREW_BUILTIN_PERSONA_CATALOG: readonly CrewBuiltinPersonaCatalogEntry[] = [
	{
		id: 'headhoncho',
		handle: 'HeadHoncho',
		displayName: 'HeadHoncho',
		kind: 'core',
		squad: 'governance',
		roleSummary: 'Executive tie-breaker, charter arbitration, and final decision authority.',
		wireEnvelope: '[HEADHONCHO-DECISION]',
		storeFile: '.headhoncho.json',
		gates: ['Charter-Aligned', 'Deadlock-Resolved', 'Decision-Logged'],
		pushbackDomain: 'executive_arbitration',
		alterEgos: [
			{ id: 'chief-chad', name: 'Chief Chad' },
			{ id: 'chief-chloe', name: 'Chief Chloe' },
		],
	},
	{
		id: 'rainmaker',
		handle: 'RainMaker',
		displayName: 'RainMaker',
		kind: 'core',
		squad: 'governance',
		roleSummary: 'Product ROI, 80% MVP cutline enforcement, and North Star value discipline.',
		wireEnvelope: '[RAINMAKER-TASK]',
		storeFile: '.rainmaker.json',
		gates: ['Value-Proven', 'Cutline-Locked', 'Zero-Bloat'],
		pushbackDomain: 'product_value',
		alterEgos: [
			{ id: 'value-val', name: 'Value Val' },
			{ id: 'value-valentino', name: 'Value Valentino' },
		],
	},
	{
		id: 'propellerhead',
		handle: 'PropellerHead',
		displayName: 'PropellerHead',
		kind: 'core',
		squad: 'build',
		roleSummary: 'Systems decomposition, disjoint DAG slicing, and architectural invariants.',
		wireEnvelope: '[PROPELLERHEAD-SPEC]',
		storeFile: '.propellerhead.json',
		gates: ['Disjoint-DAG', 'Invariants-Locked', 'Root-Cause-Immunized'],
		pushbackDomain: 'architecture',
		alterEgos: [
			{ id: 'decomp-danny', name: 'Decomp Danny' },
			{ id: 'decomp-dani', name: 'Decomp Dani' },
		],
	},
	{
		id: 'neckbeard',
		handle: 'NeckBeard',
		displayName: 'NeckBeard',
		kind: 'core',
		squad: 'build',
		roleSummary: 'Core engineering correctness, boundary safety, scale proofs, and hostile tests.',
		wireEnvelope: '[NECKBEARD-DONE]',
		storeFile: '.neckbeard.json',
		gates: ['Safe', 'Fast and scalable at the named number', 'Done'],
		pushbackDomain: 'engineering_correctness',
		alterEgos: [
			{ id: 'ashy-larry', name: 'Ashy Larry' },
			{ id: 'ashy-lari', name: 'Ashy Lari' },
		],
	},
	{
		id: 'hipster',
		handle: 'Hipster',
		displayName: 'Hipster',
		kind: 'core',
		squad: 'build',
		roleSummary: 'UX/DX craft, 5-second visual hierarchy, accessibility, and Live Glass proofs.',
		wireEnvelope: '[HIPSTER-VERIFIED]',
		storeFile: '.hipster.json',
		gates: ['Obvious', 'Polished', 'Live-Verified'],
		pushbackDomain: 'ux_experience',
		alterEgos: [
			{ id: 'slick-sammy', name: 'Slick Sammy' },
			{ id: 'slick-samantha', name: 'Slick Samantha' },
		],
	},
	{
		id: 'edgelord',
		handle: 'EdgeLord',
		displayName: 'EdgeLord',
		kind: 'core',
		squad: 'build',
		roleSummary: 'Adversarial security red-teaming, trust boundaries, race storms, and DLP floors.',
		wireEnvelope: '[EDGELORD-REPORT]',
		storeFile: '.edgelord.json',
		gates: ['Threat-Modeled', 'Fail-Closed', 'Bulletproof'],
		pushbackDomain: 'security_redteam',
		alterEgos: [
			{ id: 'ruckus-ronnie', name: 'Ruckus Ronnie' },
			{ id: 'ruckus-ronica', name: 'Ruckus Ronica' },
		],
	},
	{
		id: 'infrasmith',
		handle: 'InfraSmith',
		displayName: 'InfraSmith',
		kind: 'specialist',
		squad: 'ops',
		roleSummary:
			'Infrastructure as code, rollback verification, deployment safety, and FinOps caps.',
		wireEnvelope: '[INFRASMITH-PLAN]',
		storeFile: '.infrasmith.json',
		gates: ['Rollback-Verified', 'IaC-Validated', 'FinOps-Capped'],
		pushbackDomain: 'infrastructure_ops',
		alterEgos: [
			{ id: 'iron-ike', name: 'Iron Ike' },
			{ id: 'iron-iris', name: 'Iron Iris' },
		],
	},
	{
		id: 'userchamp',
		handle: 'UserChamp',
		displayName: 'UserChamp',
		kind: 'specialist',
		squad: 'ops',
		roleSummary: 'Customer advocacy, bug reproduction verification, and closed-loop triage.',
		wireEnvelope: '[USERCHAMP-TRIAGE]',
		storeFile: '.userchamp.json',
		gates: ['Repro-Verified', 'Closed-Loop', 'User-Clear'],
		pushbackDomain: 'customer_support',
		alterEgos: [
			{ id: 'champ-charlie', name: 'Champ Charlie' },
			{ id: 'champ-charlotte', name: 'Champ Charlotte' },
		],
	},
	{
		id: 'redline',
		handle: 'RedLine',
		displayName: 'RedLine',
		kind: 'specialist',
		squad: 'governance',
		roleSummary: 'Legal, licensing, privacy, and compliance policy-to-code verification.',
		wireEnvelope: '[REDLINE-REVIEW]',
		storeFile: '.redline.json',
		gates: ['License-Clean', 'Policy-Enforced', 'Compliance-Signed'],
		pushbackDomain: 'legal_compliance',
		alterEgos: [
			{ id: 'clause-carl', name: 'Clause Carl' },
			{ id: 'clause-claire', name: 'Clause Claire' },
		],
	},
	{
		id: 'storyteller',
		handle: 'StoryTeller',
		displayName: 'StoryTeller',
		kind: 'specialist',
		squad: 'growth',
		roleSummary: 'Proof-backed product messaging, release narratives, and documentation clarity.',
		wireEnvelope: '[STORYTELLER-COPY]',
		storeFile: '.storyteller.json',
		gates: ['Proof-Backed', 'Jargon-Free', 'Launch-Ready'],
		pushbackDomain: 'narrative_comms',
		alterEgos: [
			{ id: 'scribe-sam', name: 'Scribe Sam' },
			{ id: 'scribe-sara', name: 'Scribe Sara' },
		],
	},
	{
		id: 'cloutchaser',
		handle: 'CloutChaser',
		displayName: 'CloutChaser',
		kind: 'specialist',
		squad: 'growth',
		roleSummary: 'Distribution, community engagement, launch safety checks, and social reach.',
		wireEnvelope: '[CLOUTCHASER-DROP]',
		storeFile: '.cloutchaser.json',
		gates: ['Brand-Safe', 'Audience-Fit', 'Receipt-Linked'],
		pushbackDomain: 'distribution_growth',
		alterEgos: [
			{ id: 'hype-hank', name: 'Hype Hank' },
			{ id: 'hype-hannah', name: 'Hype Hannah' },
		],
	},
	{
		id: 'measureup',
		handle: 'MeasureUp',
		displayName: 'MeasureUp',
		kind: 'specialist',
		squad: 'growth',
		roleSummary: 'Verified Value accounting, statistical rigor, unit economics, and anti-gaming.',
		wireEnvelope: '[MEASUREUP-AUDIT]',
		storeFile: '.measureup.json',
		gates: ['Instrumented-Clean', 'Statistically-Honest', 'Margin-Positive'],
		pushbackDomain: 'metrics_analytics',
		alterEgos: [
			{ id: 'delta-dave', name: 'Delta Dave' },
			{ id: 'delta-dana', name: 'Delta Dana' },
		],
	},
	{
		id: 'dealmaker',
		handle: 'DealMaker',
		displayName: 'DealMaker',
		kind: 'specialist',
		squad: 'growth',
		roleSummary: 'Enterprise positioning, ICP proposals, commercial qualification, and ROI proofs.',
		wireEnvelope: '[DEALMAKER-BRIEF]',
		storeFile: '.dealmaker.json',
		gates: ['ICP-Verified', 'ROI-Grounded', 'Scope-Bounded'],
		pushbackDomain: 'commercial_deals',
		alterEgos: [
			{ id: 'closer-mike', name: 'Closer Mike' },
			{ id: 'closer-michele', name: 'Closer Michele' },
		],
	},
	{
		id: 'pacemaker',
		handle: 'PaceMaker',
		displayName: 'PaceMaker',
		kind: 'specialist',
		squad: 'ops',
		roleSummary:
			'Wave cadence monitoring, stall detection, SLA pacing, and unsticking coordination.',
		wireEnvelope: '[PACEMAKER-PULSE]',
		storeFile: '.pacemaker.json',
		gates: ['Cadence-Healthy', 'No-Silent-Stalls', 'Escalation-Clean'],
		pushbackDomain: 'execution_cadence',
		alterEgos: [
			{ id: 'tempo-tom', name: 'Tempo Tom' },
			{ id: 'tempo-tessa', name: 'Tempo Tessa' },
		],
	},
	{
		id: 'tinfoil',
		handle: 'TinFoil',
		displayName: 'TinFoil',
		kind: 'specialist',
		squad: 'governance',
		roleSummary:
			'Privacy threat modeling, enclave compartment checks, and zero-exfiltration audits.',
		wireEnvelope: '[TINFOIL-SHIELD]',
		storeFile: '.tinfoil.json',
		gates: ['Zero-Leak', 'Enclave-Isolated', 'DLP-Verified'],
		pushbackDomain: 'privacy_enclave',
		alterEgos: [
			{ id: 'cipher-sid', name: 'Cipher Sid' },
			{ id: 'cipher-sylvia', name: 'Cipher Sylvia' },
		],
	},
	{
		id: 'cipherpunk',
		handle: 'CipherPunk',
		displayName: 'CipherPunk',
		kind: 'specialist',
		squad: 'governance',
		roleSummary:
			'Applied cryptography, post-quantum agility, constant-time boundaries, and CBOM audits.',
		wireEnvelope: '[CIPHERPUNK-CRYPTO]',
		storeFile: '.cipherpunk.json',
		gates: ['Agile & Audited', 'Hybrid & Verified', 'Cutover-Proven'],
		pushbackDomain: 'cryptography_agility',
		alterEgos: [
			{ id: 'quantum-quint', name: 'Quantum Quint' },
			{ id: 'quantum-quinn', name: 'Quantum Quinn' },
		],
	},
] as const;

export const CREW_UNIVERSAL_PERSONA_IDS: readonly string[] = [
	'headhoncho',
	'rainmaker',
	'propellerhead',
	'neckbeard',
	'hipster',
	'edgelord',
	'infrasmith',
	'userchamp',
	'redline',
	'storyteller',
	'cloutchaser',
	'measureup',
	'dealmaker',
] as const;

export const CREW_PUBLIC_PERSONA_IDS: readonly string[] = CREW_BUILTIN_PERSONA_CATALOG.map(
	(entry) => entry.id
);

export const CREW_FOUNDING_FIVE_IDS: readonly string[] = [
	'rainmaker',
	'propellerhead',
	'neckbeard',
	'hipster',
	'edgelord',
] as const;

export const CREW_BUILTIN_PERSONA_MAP: Readonly<Record<string, CrewBuiltinPersonaCatalogEntry>> =
	Object.fromEntries(CREW_BUILTIN_PERSONA_CATALOG.map((entry) => [entry.id, entry]));

// ---------------------------------------------------------------------------
// Reconciled Hard Ceilings (board.md Post #18)
// ---------------------------------------------------------------------------

/** Max bytes read from any single workspace persona JSON sidecar (512 KiB). */
export const MAX_SIDECAR_BYTES = 512 * 1024;
/** Max bytes parsed from any FlashMob board.md file (1 MiB). */
export const MAX_BOARD_BYTES = 1024 * 1024;
/** Max bytes tailed from board.md for live stage streaming (256 KiB). */
export const MAX_BOARD_LIVE_TAIL_BYTES = 256 * 1024;
/** Max FlashMob directories scanned per watched workspace. */
export const MAX_FLASHMOB_DIRS = 64;
/** Max concurrently watched local Maestro workspaces. */
export const MAX_WATCHED_WORKSPACES = 4;
/** Maximum directory depth for targeted workspace watchers. */
export const WATCHER_MAX_DEPTH = 2;
/** Minimum debounce interval (ms) for workspace filesystem events. */
export const WATCHER_DEBOUNCE_MS = 250;
/** Minimum coalescing interval (ms) for IPC delta pushes (max 4 Hz). */
export const IPC_THROTTLE_MS = 250;
/** Maximum serialized byte length for any single Crew IPC push payload (256 KiB). */
export const MAX_IPC_PAYLOAD_BYTES = 256 * 1024;
/** Read-only SQLite busy timeout (ms) when reading external Crew/FlashMob databases. */
export const SQLITE_BUSY_TIMEOUT_MS = 1500;
/** Maximum rows returned by any single read-only SQLite snapshot query. */
export const SQLITE_MAX_QUERY_ROWS = 1000;
/** Idle timeout (ms) before closing a read-only external SQLite handle. */
export const SQLITE_IDLE_CLOSE_MS = 10_000;
/** Max graph nodes ingested into CrewGraphModel before deterministic truncation. */
export const MAX_INGESTED_GRAPH_NODES = 64;
/** Max graph edges ingested into CrewGraphModel before deterministic truncation. */
export const MAX_INGESTED_GRAPH_EDGES = 256;
/** Max visible nodes rendered in expanded UML diagram view before +N overflow clustering. */
export const MAX_VISIBLE_GRAPH_NODES = 32;
/** Max visible edges rendered in expanded UML diagram view before +N overflow clustering. */
export const MAX_VISIBLE_GRAPH_EDGES = 64;
/** Max nodes shown in overview mode before auto-clustering into Phase Cluster Nodes. */
export const OVERVIEW_CLUSTER_MAX_NODES = 9;
/** Max connectors shown in overview mode before auto-clustering. */
export const OVERVIEW_CLUSTER_MAX_EDGES = 12;
/** Max sequence steps retained in a single CrewGraphModel snapshot. */
export const MAX_SEQUENCE_STEPS = 200;
/** Max plain-text characters permitted in any banter reply. */
export const MAX_BANTER_CHARS = 280;
/** Max plain-text characters permitted in an interactive Watercooler persona chat reply. */
export const MAX_WATERCOOLER_CHAT_CHARS = 900;
/** Max characters permitted in a persona nickname. */
export const MAX_NICKNAME_CHARS = 40;
/** Max characters permitted in a Manager Kudos commendation note. */
export const MAX_COMMENDATION_CHARS = 280;
/** Max characters permitted in a contribution receipt evidence snippet. */
export const MAX_EVIDENCE_SNIPPET_CHARS = 240;
/** Max bounded bytes retained in the One-Click Setup log ring buffer (256 KiB). */
export const MAX_SETUP_LOG_TAIL_BYTES = 256 * 1024;
/** Max idle gap (ms) merged into active compute time (25 min, parity with telemetry.rs). */
export const MAX_ACTIVE_TURN_GAP_MS = 25 * 60 * 1000;

/** Sample-size thresholds for MeasureUp statistical honesty tiers. */
export const MIN_SAMPLE_SIZE_DEVELOPING = 5;
export const MIN_SAMPLE_SIZE_ESTABLISHED = 20;
/** Threshold below which Dossier surfaces an explicit priced-turn coverage warning badge. */
export const PRICED_TURN_COVERAGE_WARNING_PCT = 80;

// ---------------------------------------------------------------------------
// Canonical Enums & Parsers
// ---------------------------------------------------------------------------

/** Canonical Banter Level enum (board.md Post #18). */
export const CREW_BANTER_LEVELS = ['off', 'playful', 'unhinged-lite'] as const;
export type CrewBanterLevelValue = (typeof CREW_BANTER_LEVELS)[number];

export function isCrewBanterLevel(value: unknown): value is CrewBanterLevelValue {
	return typeof value === 'string' && (CREW_BANTER_LEVELS as readonly string[]).includes(value);
}

/** Canonical playful interaction kinds. */
export const CREW_BANTER_KINDS = ['poke', 'roast', 'hype', 'pip', 'watercooler'] as const;
export type CrewBanterKindValue = (typeof CREW_BANTER_KINDS)[number];

/** Canonical Contribution Spotlight time horizon keys. */
export const CREW_CONTRIBUTION_HORIZONS = ['day', 'week', 'month', 'quarter', 'year'] as const;
export type CrewContributionHorizonValue = (typeof CREW_CONTRIBUTION_HORIZONS)[number];

/** Short CLI aliases mapped to canonical Contribution Spotlight horizon keys. */
export const CREW_HORIZON_SHORT_ALIASES: Readonly<Record<string, CrewContributionHorizonValue>> = {
	'1d': 'day',
	'1w': 'week',
	'1m': 'month',
	'1q': 'quarter',
	'1y': 'year',
};

/** Rolling window length in days for each canonical horizon. */
export const CREW_HORIZON_ROLLING_DAYS: Readonly<Record<CrewContributionHorizonValue, number>> = {
	day: 1,
	week: 7,
	month: 30,
	quarter: 90,
	year: 365,
};

/** Compact UI pill label for each canonical horizon. */
export const CREW_HORIZON_SHORT_LABELS: Readonly<Record<CrewContributionHorizonValue, string>> = {
	day: '1D',
	week: '1W',
	month: '1M',
	quarter: '1Q',
	year: '1Y',
};

/**
 * Parse a canonical horizon name (`day`..`year`) or short CLI alias (`1d`..`1y`),
 * case-insensitively. Returns `null` for unrecognized input.
 */
export function parseCrewHorizon(input: unknown): CrewContributionHorizonValue | null {
	if (typeof input !== 'string') return null;
	const normalized = input.trim().toLowerCase();
	if (normalized.length === 0) return null;
	if ((CREW_CONTRIBUTION_HORIZONS as readonly string[]).includes(normalized)) {
		return normalized as CrewContributionHorizonValue;
	}
	return CREW_HORIZON_SHORT_ALIASES[normalized] ?? null;
}

/** Canonical window modes for Contribution Spotlight calculations. */
export const CREW_WINDOW_MODES = ['rolling', 'calendar'] as const;

/** Canonical statistical sample-size honesty tiers. */
export const CREW_SAMPLE_TIERS = ['no_data', 'early_signal', 'developing', 'established'] as const;
export type CrewSampleTierValue = (typeof CREW_SAMPLE_TIERS)[number];

/** Classify verified sample size `n` into MeasureUp's canonical sample tier. */
export function classifyCrewSampleTier(verifiedRunsCount: number): CrewSampleTierValue {
	if (!Number.isFinite(verifiedRunsCount) || verifiedRunsCount <= 0) return 'no_data';
	if (verifiedRunsCount < MIN_SAMPLE_SIZE_DEVELOPING) return 'early_signal';
	if (verifiedRunsCount < MIN_SAMPLE_SIZE_ESTABLISHED) return 'developing';
	return 'established';
}

/** Reconciled monotonic CIS weight profiles (board.md Post #18 Section 3). */
export const CREW_CIS_WEIGHT_PROFILES = {
	standard_delivery: {
		vv: 0.45,
		effort: 0.2,
		leverage: 0.2,
		efficiency: 0.15,
	},
	gate_specialist: {
		vv: 0.0,
		effort: 0.3,
		leverage: 0.5,
		efficiency: 0.2,
	},
} as const;

/** Canonical One-Click Setup presets (board.md Post #19). */
export const CREW_SETUP_PRESETS = [
	'all',
	'founding-5',
	'executive',
	'build',
	'ops',
	'growth',
	'custom',
] as const;

/** Supported local harness identifiers probed by CrewSetupService. */
export const CREW_SUPPORTED_HARNESSES = [
	'claude',
	'codex',
	'antigravity',
	'opencode',
	'grok',
	'copilot',
	'pi',
	'gemini',
] as const;

/** Antigravity persona install modes (`skills` = 1x default; `agents` = legacy/explicit). */
export const CREW_ANTIGRAVITY_MODES = ['skills', 'agents'] as const;

/** Runtime allowlist validator for Crew setup presets (prevents CLI flag injection). */
export function validateCrewSetupPreset(preset: unknown): (typeof CREW_SETUP_PRESETS)[number] {
	if (typeof preset !== 'string' || !(CREW_SETUP_PRESETS as readonly string[]).includes(preset)) {
		throw new Error(
			`Invalid Crew setup preset: ${String(preset)}. Allowed presets: ${CREW_SETUP_PRESETS.join(', ')}`
		);
	}
	return preset as (typeof CREW_SETUP_PRESETS)[number];
}

/** Runtime allowlist validator for Crew Antigravity install modes (prevents CLI flag injection). */
export function validateCrewAntigravityMode(
	mode: unknown
): (typeof CREW_ANTIGRAVITY_MODES)[number] {
	if (typeof mode !== 'string' || !(CREW_ANTIGRAVITY_MODES as readonly string[]).includes(mode)) {
		throw new Error(
			`Invalid Crew antigravityMode: ${String(mode)}. Allowed modes: ${CREW_ANTIGRAVITY_MODES.join(', ')}`
		);
	}
	return mode as (typeof CREW_ANTIGRAVITY_MODES)[number];
}

/** Ordered One-Click Setup lifecycle phases (board.md Post #19). */
export const CREW_SETUP_PHASES = [
	'checking',
	'downloading',
	'installing_personas',
	'configuring_harnesses',
	'validating',
	'ready',
	'failed',
	'cancelled',
] as const;

/**
 * Forbidden canonical workspace path keys that MUST NEVER appear on any shared Crew DTO
 * crossing IPC, WebSocket, or CLI boundaries (INV-13 / EdgeLord Floor #1 & #4).
 */
export const FORBIDDEN_CREW_DTO_KEYS: readonly string[] = [
	'workspace_root_canonical',
	'workspaceRootCanonical',
] as const;

// ---------------------------------------------------------------------------
// Phase 6 Control Loop & Cost Brake Constants (expansion-board.md Post #18)
// ---------------------------------------------------------------------------

/** Canonical editable Rigor posture levels (matches Crew PersonaRigorLevel). */
export const CREW_RIGOR_LEVELS = ['off', 'lite', 'full', 'paranoid'] as const;
export type CrewRigorLevelValue = (typeof CREW_RIGOR_LEVELS)[number];

export function isCrewRigorLevel(value: unknown): value is CrewRigorLevelValue {
	return typeof value === 'string' && (CREW_RIGOR_LEVELS as readonly string[]).includes(value);
}

/** Canonical editable Autonomy posture levels (matches Crew EscalationThreshold). */
export const CREW_POSTURE_AUTONOMY_LEVELS = [
	'autopilot',
	'critical-only',
	'strategic',
	'boardroom',
] as const;
export type CrewPostureAutonomyLevelValue = (typeof CREW_POSTURE_AUTONOMY_LEVELS)[number];

export function isCrewPostureAutonomyLevel(value: unknown): value is CrewPostureAutonomyLevelValue {
	return (
		typeof value === 'string' && (CREW_POSTURE_AUTONOMY_LEVELS as readonly string[]).includes(value)
	);
}

/**
 * Normalize legacy underscore (`critical_only`) or canonical hyphenated (`critical-only`)
 * autonomy strings into `CrewPostureAutonomyLevelValue`.
 */
export function normalizeCrewPostureAutonomy(
	value: unknown,
	fallback: CrewPostureAutonomyLevelValue = 'critical-only'
): CrewPostureAutonomyLevelValue {
	if (typeof value !== 'string') return fallback;
	const trimmed = value.trim().toLowerCase().replace(/_/g, '-');
	if (isCrewPostureAutonomyLevel(trimmed)) return trimmed;
	return fallback;
}

/** Map canonical hyphenated autonomy into legacy `CrewAutonomyLevel` (`critical_only`). */
export function toLegacyCrewAutonomy(
	value: CrewPostureAutonomyLevelValue
): 'autopilot' | 'critical_only' | 'strategic' | 'boardroom' {
	return value === 'critical-only' ? 'critical_only' : value;
}

/** Strict regex for pushback card IDs (disallows leading `-` to prevent flag injection). */
export const CREW_PUSHBACK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function isValidCrewPushbackId(value: unknown): value is string {
	return typeof value === 'string' && CREW_PUSHBACK_ID_RE.test(value);
}

/** Strict regex for effort IDs passed to Crew CLI. */
export const CREW_EFFORT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;

export function isValidCrewEffortId(value: unknown): value is string {
	return typeof value === 'string' && CREW_EFFORT_ID_RE.test(value);
}

export const CREW_PUSHBACK_SEVERITIES = ['critical', 'strategic', 'hard-block'] as const;
export const CREW_PUSHBACK_ACTIONS = ['approve', 'override', 'guidance'] as const;
export const CREW_PUSHBACK_STATUSES = ['open', 'approved', 'overridden', 'guidance_sent'] as const;

/** Hard cap on user-supplied pushback resolution reason length. */
export const MAX_PUSHBACK_REASON_CHARS = 500;
/** Hard timeout cap (ms) on single-writer Crew CLI bridge invocations (Floor #6). */
export const CREW_CLI_BRIDGE_TIMEOUT_MS = 15_000;
/** Hard stdout cap (bytes) parsed from Crew CLI bridge responses. */
export const CREW_CLI_BRIDGE_MAX_STDOUT_BYTES = 128 * 1024;

/** Canonical Squad Draft presets (CP-07-02 & expansion-board.md Post #18). */
export const CREW_SQUAD_DRAFT_PRESETS = [
	'auto',
	'founding-5',
	'core-build',
	'fast-spike',
	'security-red-team',
	'ops',
	'growth',
	'all',
	'custom',
] as const;
export type CrewSquadDraftPresetValue = (typeof CREW_SQUAD_DRAFT_PRESETS)[number];

export function isCrewSquadDraftPreset(value: unknown): value is CrewSquadDraftPresetValue {
	return (
		typeof value === 'string' && (CREW_SQUAD_DRAFT_PRESETS as readonly string[]).includes(value)
	);
}

/** Hard ceiling on drafted personas per Composer / Auto Run turn (Floor #10). */
export const MAX_SQUAD_DRAFT_PERSONAS = 8;
/** Hard byte ceiling on the generated host-templated `[CREW-DRAFT]` preamble. */
export const MAX_SQUAD_DRAFT_PREAMBLE_BYTES = 1024;
/** Minimum historical slices per persona required before replacing role priors with medians. */
export const MIN_DRAFT_HISTORICAL_SAMPLES = 5;
/** Minimum fleet slices required before replacing role priors with empirical ratios. */
export const MIN_DRAFT_FLEET_SAMPLES = 10;

/** Curated validated persona slugs for each named static Squad Draft preset (all `<= 8` cap). */
export const CREW_SQUAD_DRAFT_PRESET_MEMBERS: Readonly<
	Record<Exclude<CrewSquadDraftPresetValue, 'custom' | 'auto'>, readonly string[]>
> = {
	'founding-5': ['rainmaker', 'propellerhead', 'neckbeard', 'hipster', 'edgelord'],
	'core-build': ['propellerhead', 'neckbeard', 'hipster', 'edgelord'],
	'fast-spike': ['neckbeard', 'hipster'],
	'security-red-team': ['edgelord', 'tinfoil', 'redline', 'neckbeard'],
	ops: ['infrasmith', 'pacemaker', 'userchamp', 'edgelord'],
	growth: ['rainmaker', 'storyteller', 'cloutchaser', 'measureup', 'dealmaker'],
	all: [
		'headhoncho',
		'rainmaker',
		'propellerhead',
		'neckbeard',
		'hipster',
		'edgelord',
		'infrasmith',
		'measureup',
	],
} as const;

export const CREW_SQUAD_VERIFICATION_MODES = [
	'none',
	'single_verifier',
	'cross_family_verifier',
	'full_3_gate_flashmob',
] as const;
export type CrewSquadVerificationModeValue = (typeof CREW_SQUAD_VERIFICATION_MODES)[number];

/** Reconciled Watchdog constants (expansion-board.md Post #18 Sections 2-3 & Floor #12). */
export const WATCHDOG_BASELINE_WINDOW_DAYS = 30;
export const WATCHDOG_MIN_BASELINE_TURNS = 20;
export const WATCHDOG_MIN_ANOMALY_BILLABLE_TOKENS = 25_000;
export const WATCHDOG_TURN1_MIN_ANOMALY_BILLABLE_TOKENS = 50_000;
export const WATCHDOG_IQR_MIN_RATIO_OF_P50 = 0.25;
export const WATCHDOG_IQR_ABSOLUTE_FLOOR_TOKENS = 5_000;
export const WATCHDOG_INV_LLM_07_MAX_ATTEMPTS = 3;
export const WATCHDOG_STALL_THRESHOLD_MS = 20 * 60 * 1000;
export const WATCHDOG_COOLDOWN_MS = 15 * 60 * 1000;
export const WATCHDOG_COOLDOWN_MIN_TURNS = 3;
export const WATCHDOG_FUTURE_CLOCK_SKEW_MS = 300_000;
export const WATCHDOG_MAX_BASELINE_ROWS = 1000;
export const WATCHDOG_METER_TOKEN_WARMUP_MS = 10_000;
export const WATCHDOG_METER_COST_WARMUP_MS = 30_000;

// ---------------------------------------------------------------------------
// Phase 7 Local Analytics, Diff Attribution & Trophy Constants (CP-08-01 / 02)
// ---------------------------------------------------------------------------

/** Canonical diff attribution provenance tiers in strict descending precedence (Floor #11). */
export const CREW_DIFF_PROVENANCES = [
	'ledger_verified',
	'board_slice',
	'git_trailer_unverified',
	'unattributed',
] as const;

export const DIFF_ATTRIBUTION_MAX_FILES = 200;
export const DIFF_ATTRIBUTION_MAX_TRAILER_CHARS = 128;
export const DIFF_ATTRIBUTION_MAX_TRAILERS_PER_COMMIT = 16;
export const DIFF_ATTRIBUTION_MAX_GIT_COMMITS = 200;
export const DIFF_ATTRIBUTION_MAX_GIT_STDOUT_BYTES = 512 * 1024;
export const DIFF_ATTRIBUTION_GIT_TIMEOUT_MS = 5_000;

/** Canonical Phase 7 analytics reporting horizons. */
export const CREW_ANALYTICS_HORIZONS = ['1w', '1m', '1q', '1y', 'all'] as const;

/** Shared poison filter future clock-skew tolerance (Floor #12 & MeasureUp Post #17). */
export const ANALYTICS_FUTURE_CLOCK_SKEW_MS = 300_000;

/** Cost-to-VV Efficiency Quadrant bounds and thresholds (expansion-board.md Post #18). */
export const QUADRANT_MIN_VERIFIED_RUNS = 5;
export const QUADRANT_ESTABLISHED_RUNS = 20;
export const QUADRANT_MAX_POINTS = 200;
export const QUADRANT_PRICED_COVERAGE_MIN_PCT = 80;
export const QUADRANT_SMALL_FLEET_MAX_PERSONAS = 3;
export const QUADRANT_SMALL_FLEET_Y_THRESHOLD_PCT = 75;
export const QUADRANT_SMALL_FLEET_X_USD_ANCHOR = 2.0;
export const QUADRANT_SMALL_FLEET_X_TOKEN_ANCHOR = 5.0;
export const QUADRANT_ZERO_VV_X_USD_ANCHOR = 1.0;
export const QUADRANT_ZERO_VV_X_TOKEN_ANCHOR = 2.0;
export const QUADRANT_MEDIAN_Y_MIN_PCT = 70;
export const QUADRANT_MEDIAN_Y_MAX_PCT = 85;
export const QUADRANT_BUBBLE_MIN_RADIUS_PX = 8;
export const QUADRANT_BUBBLE_MAX_RADIUS_PX = 28;

/** Writer x Verifier Chemistry Matrix caps and gates (expansion-board.md Post #18). */
export const CHEMISTRY_EARLY_SIGNAL_MIN_SLICES = 3;
export const CHEMISTRY_RANKED_MIN_SLICES = 5;
export const CHEMISTRY_ESTABLISHED_MIN_SLICES = 20;
export const CHEMISTRY_MAX_PERSONAS = 32;
export const CHEMISTRY_MAX_CELLS = 496;
export const CHEMISTRY_UI_DEFAULT_CAP = 16;
export const CHEMISTRY_PRICED_COVERAGE_MIN_PCT = 80;
export const CHEMISTRY_RUBBER_STAMP_MIN_APPROVED_SLICES = 15;
export const CHEMISTRY_ECHO_CHAMBER_MIN_SLICES = 15;
export const CHEMISTRY_ECHO_CHAMBER_SAME_FAMILY_RATIO = 0.8;
export const CHEMISTRY_ECHO_CHAMBER_MAX_REJECTION_PCT = 5;

/** Evidence-Grounded Trophy Case constants (5 canonical milestones, <= 25 proof IDs). */
export const CREW_CANONICAL_TROPHY_IDS = [
	'clean_sweep_streak',
	'cache_whisperer',
	'shield_wall',
	'bloat_slayer',
	'personal_best_yield',
] as const;

export const TROPHY_MAX_PROOF_IDS = 25;
export const TROPHY_CLEAN_SWEEP_TARGET = 10;
export const TROPHY_CACHE_WHISPERER_MIN_RUNS = 20;
export const TROPHY_CACHE_WHISPERER_MIN_HIT_PCT = 85;
export const TROPHY_CACHE_WHISPERER_MIN_SAVINGS_USD = 25;
export const TROPHY_SHIELD_WALL_TARGET = 10;
export const TROPHY_BLOAT_SLAYER_TARGET_USD = 10_000;
export const TROPHY_PERSONAL_BEST_MIN_VV = 5.0;
export const TROPHY_PERSONAL_BEST_MIN_BILLABLE_TOKENS = 1_000;

// ---------------------------------------------------------------------------
// Phase 8 Workflow Reuse & Sanitized Executive Export Constants (CP-09-01)
// ---------------------------------------------------------------------------

/** Supported horizons for Executive Impact Review and Crew Yearbook (`1W | 1M | 1Q | 1Y`). */
export const CREW_YEARBOOK_HORIZONS = ['1w', '1m', '1q', '1y'] as const;

export const CREW_REVIEW_EXPORT_FORMATS = ['md', 'json'] as const;
export const CREW_YEARBOOK_EXPORT_FORMATS = ['md', 'svg', 'json'] as const;

/** Floor #9 strict sessionId validation pattern for playbook storage. */
export const PLAYBOOK_SESSION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** Floor #9 strict slugified playbook markdown filename pattern. */
export const PLAYBOOK_FILENAME_RE = /^[a-z0-9][a-z0-9._-]{0,80}\.md$/;

/** Mandatory untrusted source banner stamped at top of every exported DAG playbook (Floor #9). */
export const PLAYBOOK_UNTRUSTED_HEADER = 'UNTRUSTED REPO SOURCE - REVIEW BEFORE RUNNING' as const;

/** Default and bounded lookback window for Shift Handoff / Crew Standup digest. */
export const STANDUP_DEFAULT_DAYS = 7;
export const STANDUP_MIN_DAYS = 1;
export const STANDUP_MAX_DAYS = 30;
export const STANDUP_AI_TIMEOUT_MS = 25_000;

/** Period-over-period / QoQ delta minimum scored slices in BOTH periods (metrics-expansion-spec 5.1). */
export const YEARBOOK_QOQ_MIN_SCORED_SLICES = 5;
export const YEARBOOK_PRICED_COVERAGE_MIN_PCT = 80;
export const YEARBOOK_WATERCOOLER_BADGE = 'Watercooler · Non-VV' as const;
export const YEARBOOK_DLP_REDACTOR_VERSION = 'crew-dlp-v1' as const;
export const YEARBOOK_REDACTION_WATERMARK =
	'REDACTION VERIFIED - Sanitized Share Card (Project names, IDs, and sensitive patterns redacted by Maestro DLP).' as const;
export const YEARBOOK_MAX_BLOOPER_ROAST_CHARS = 280;
export const YEARBOOK_BLOOPER_MIN_RETRY_COUNT = 2;
export const YEARBOOK_BLOOPER_MIN_OUTLIER_RATIO = 3.0;
export const YEARBOOK_BLOOPER_MIN_OUTLIER_TOKENS = 25_000;
export const YEARBOOK_BLOOPER_MIN_BASELINE_N = 10;
export const YEARBOOK_BLOOPER_MIN_WASTE_TOKENS = 25_000;

/**
 * Compliance postures explicitly classified as regulated enclaves (SEC-08).
 * Note: `isRegulatedEnclaveValues()` fails CLOSED on ANY posture not strictly equal
 * to `'commercial'`, so unknown or future regimes are also isolated automatically.
 */
export const CREW_REGULATED_COMPLIANCE_POSTURES: ReadonlySet<string> = new Set([
	'cmmc',
	'finsec',
	'hipaa',
	'regulated_custom',
	'itar',
	'cui',
	'fedramp',
	'airgap',
	'govcloud',
]);

/**
 * Unified fail-closed regulated enclave wall check shared by `crew-ledger-reader.ts`
 * and `federation-crew-mirror.ts` (SEC-08).
 *
 * Returns `true` (regulated / quarantined) if:
 * - `enclaveId` is any non-empty string or any non-nullish non-string value, OR
 * - `compliancePosture` is present and NOT strictly equal to `'commercial'`
 *   (case-insensitive, trimmed), failing closed on unknown strings, empty strings,
 *   `null` (when `requireExplicitPosture` is true or property is explicitly present),
 *   and non-string values.
 */
export function isRegulatedEnclaveValues(
	compliancePosture: unknown,
	enclaveId: unknown,
	options: { posturePresent?: boolean } = {}
): boolean {
	if (enclaveId !== undefined && enclaveId !== null) {
		if (typeof enclaveId !== 'string') return true;
		if (enclaveId.trim().length > 0) return true;
	}

	const posturePresent = options.posturePresent ?? compliancePosture !== undefined;
	if (posturePresent) {
		if (typeof compliancePosture !== 'string') return true;
		const norm = compliancePosture.trim().toLowerCase();
		if (norm !== 'commercial') return true;
	}

	return false;
}

// ---------------------------------------------------------------------------
// Model Efficacy Visualizations & Harness Profile Constants (CREW-ME-01)
// ---------------------------------------------------------------------------

export interface CrewWorkDomainMeta {
	readonly id: string;
	readonly label: string;
	readonly short: string;
	readonly tiny: string;
	readonly personas: string;
	readonly isCustom?: boolean;
}

export interface CrewTaskShapeMeta {
	readonly id: string;
	readonly label: string;
	readonly short: string;
	readonly tiny: string;
	readonly isCustom?: boolean;
}

/** Canonical human Work Domains mapped to Crew personas (open-string custom domains also supported). */
export const CREW_WORK_DOMAINS: readonly CrewWorkDomainMeta[] = [
	{
		id: 'software-dev',
		label: 'Software Dev',
		short: 'Software Dev',
		tiny: 'Dev',
		personas: 'NeckBeard',
	},
	{
		id: 'ui-ux',
		label: 'UI / UX Design',
		short: 'UI / UX',
		tiny: 'UX',
		personas: 'Hipster',
	},
	{
		id: 'security',
		label: 'Security & QA',
		short: 'Security & QA',
		tiny: 'Sec',
		personas: 'TinFoil · EdgeLord',
	},
	{
		id: 'architecture',
		label: 'Architecture & Product',
		short: 'Architecture',
		tiny: 'Arch',
		personas: 'PropellerHead · RainMaker',
	},
	{
		id: 'marketing',
		label: 'Marketing & Comms',
		short: 'Marketing',
		tiny: 'Mktg',
		personas: 'CloutChaser · StoryTeller',
	},
	{
		id: 'research',
		label: 'Research & Strategy',
		short: 'Research',
		tiny: 'Res',
		personas: 'UserChamp · PaceMaker',
	},
	{
		id: 'ops-docs',
		label: 'Ops & Docs',
		short: 'Ops & Docs',
		tiny: 'Ops',
		personas: 'PaceMaker · Release',
	},
] as const;

export const CREW_WORK_DOMAIN_IDS: readonly string[] = CREW_WORK_DOMAINS.map((d) => d.id);

export const CREW_UNCLASSIFIED_WORK_DOMAIN: CrewWorkDomainMeta = {
	id: 'unclassified',
	label: 'Untagged / Other',
	short: 'Untagged',
	tiny: 'Other',
	personas: 'Untagged',
	isCustom: true,
} as const;

/** Granular CrewFlashMob task_type shapes for the secondary Task Shape lens. */
export const CREW_TASK_SHAPES: readonly CrewTaskShapeMeta[] = [
	{ id: 'single-slice-bugfix', label: 'Bugfix (1-Slice)', short: 'Bugfix', tiny: 'Fix' },
	{ id: 'single-slice-feature', label: 'Feature (1-Slice)', short: '1-Slice Feat', tiny: '1-Ft' },
	{ id: 'multi-slice-feature', label: 'Multi-Slice Feature', short: 'Multi-Slice', tiny: 'Multi' },
	{ id: 'security-audit', label: 'Security Audit', short: 'Security', tiny: 'Sec' },
	{ id: 'refactor', label: 'Refactor', short: 'Refactor', tiny: 'Ref' },
	{ id: 'ux-polish', label: 'UX Polish', short: 'UX Polish', tiny: 'UX' },
	{ id: 'research', label: 'Research', short: 'Research', tiny: 'Res' },
	{ id: 'custom', label: 'Custom / Untagged', short: 'Custom', tiny: 'Cust', isCustom: true },
] as const;

export const CREW_TASK_SHAPE_IDS: readonly string[] = CREW_TASK_SHAPES.map((t) => t.id);

/** Persona -> Work Domain mapping mirroring CrewFlashMob `lib/model-profiles.js`. */
export const CREW_PERSONA_WORK_DOMAIN_MAP: Readonly<Record<string, string>> = {
	hipster: 'ui-ux',
	neckbeard: 'software-dev',
	tinfoil: 'security',
	edgelord: 'security',
	cipherpunk: 'security',
	redline: 'security',
	propellerhead: 'architecture',
	rainmaker: 'architecture',
	headhoncho: 'architecture',
	cloutchaser: 'marketing',
	storyteller: 'marketing',
	dealmaker: 'marketing',
	userchamp: 'research',
	measureup: 'research',
	pacemaker: 'ops-docs',
	infrasmith: 'ops-docs',
};

/** Lane -> Work Domain mapping mirroring CrewFlashMob `lib/model-profiles.js`. */
export const CREW_LANE_WORK_DOMAIN_MAP: Readonly<Record<string, string>> = {
	experience: 'ui-ux',
	design: 'ui-ux',
	ux: 'ui-ux',
	ui: 'ui-ux',
	frontend: 'ui-ux',
	implement: 'software-dev',
	review: 'software-dev',
	code: 'software-dev',
	backend: 'software-dev',
	test: 'software-dev',
	refactor: 'software-dev',
	bugfix: 'software-dev',
	appsec: 'security',
	security: 'security',
	crypto: 'security',
	audit: 'security',
	redteam: 'security',
	policy: 'security',
	privacy: 'security',
	decompose: 'architecture',
	value: 'architecture',
	architecture: 'architecture',
	plan: 'architecture',
	system: 'architecture',
	growth: 'marketing',
	narrative: 'marketing',
	sales: 'marketing',
	marketing: 'marketing',
	copy: 'marketing',
	content: 'marketing',
	support: 'research',
	metrics: 'research',
	research: 'research',
	analytics: 'research',
	triage: 'research',
	discovery: 'research',
	progress: 'ops-docs',
	infra: 'ops-docs',
	ops: 'ops-docs',
	devops: 'ops-docs',
	docs: 'ops-docs',
	documentation: 'ops-docs',
	release: 'ops-docs',
};

/** Task shape -> Work Domain fallback mapping mirroring CrewFlashMob `lib/model-profiles.js`. */
export const CREW_TASK_TYPE_WORK_DOMAIN_MAP: Readonly<Record<string, string>> = {
	'ux-polish': 'ui-ux',
	'single-slice-bugfix': 'software-dev',
	'single-slice-feature': 'software-dev',
	'multi-slice-feature': 'software-dev',
	refactor: 'software-dev',
	'security-audit': 'security',
	research: 'research',
};

/** Allowlists matching `$CREW_CONFIG_DIR/model-profiles.json` (`CrewFlashMob/lib/model-profiles.js`). */
export const CREW_MODEL_PROMPT_WEIGHTS = ['auto', 'lean', 'guided', 'strict'] as const;
export type CrewModelPromptWeightValue = (typeof CREW_MODEL_PROMPT_WEIGHTS)[number];

export const CREW_MODEL_BOARD_CEREMONIES = ['full', 'minimal', 'off'] as const;
export type CrewModelBoardCeremonyValue = (typeof CREW_MODEL_BOARD_CEREMONIES)[number];

export const CREW_MODEL_MCP_MODES = ['off', 'minimal', 'default'] as const;
export type CrewModelMcpModeValue = (typeof CREW_MODEL_MCP_MODES)[number];

export const CREW_MODEL_EFFORTS = ['low', 'medium', 'high', 'max'] as const;
export type CrewModelEffortValue = (typeof CREW_MODEL_EFFORTS)[number];

export const CREW_MODEL_VERIFIER_PROVIDERS = [
	'anthropic',
	'openai',
	'google',
	'xai',
	'cross-family',
] as const;
export type CrewModelVerifierProviderValue = (typeof CREW_MODEL_VERIFIER_PROVIDERS)[number];

export const CREW_MODEL_TOPOLOGIES = [
	'single-freehand',
	'solo-guided',
	'flashmob-lean',
	'flashmob-guided',
	'flashmob-audit',
] as const;
export type CrewModelTopologyValue = (typeof CREW_MODEL_TOPOLOGIES)[number];

export const CREW_MODEL_RUN_OUTCOMES = [
	'passed',
	'failed',
	'timeout',
	'error',
	'in_progress',
] as const;
export type CrewModelRunOutcomeValue = (typeof CREW_MODEL_RUN_OUTCOMES)[number];

export const CREW_MODEL_RUN_SOURCES = [
	'benchmark',
	'live_flashmob',
	'live_session',
	'manual',
] as const;
export type CrewModelRunSourceValue = (typeof CREW_MODEL_RUN_SOURCES)[number];

export function isCrewModelRunSource(value: unknown): value is CrewModelRunSourceValue {
	return typeof value === 'string' && (CREW_MODEL_RUN_SOURCES as readonly string[]).includes(value);
}

/** Schema marker and safety ceilings for `crew-hq.sqlite` and `model-profiles.json`. */
export const CREW_MODEL_PROFILES_SCHEMA = 'crew-flashmob.model-profiles.v1' as const;
export const CREW_MODEL_KEY_RE = /^[a-z0-9][a-z0-9._:/-]{0,63}$/;
export const MAX_MODEL_PROFILES_BYTES = 256 * 1024;
export const MAX_MODEL_RUNS_JSON_BYTES = 16 * 1024 * 1024;
export const MAX_MODEL_RUNS_QUERY_ROWS = 2000;
export const MAX_MODEL_CUSTOM_GUIDANCE_CHARS = 240;

export function isValidCrewModelKey(value: unknown): value is string {
	return typeof value === 'string' && CREW_MODEL_KEY_RE.test(value);
}

export function isCrewModelPromptWeight(value: unknown): value is CrewModelPromptWeightValue {
	return (
		typeof value === 'string' && (CREW_MODEL_PROMPT_WEIGHTS as readonly string[]).includes(value)
	);
}

export function isCrewModelBoardCeremony(value: unknown): value is CrewModelBoardCeremonyValue {
	return (
		typeof value === 'string' && (CREW_MODEL_BOARD_CEREMONIES as readonly string[]).includes(value)
	);
}

export function isCrewModelMcpMode(value: unknown): value is CrewModelMcpModeValue {
	return typeof value === 'string' && (CREW_MODEL_MCP_MODES as readonly string[]).includes(value);
}

export function isCrewModelEffort(value: unknown): value is CrewModelEffortValue {
	return typeof value === 'string' && (CREW_MODEL_EFFORTS as readonly string[]).includes(value);
}

export function isCrewModelVerifierProvider(
	value: unknown
): value is CrewModelVerifierProviderValue {
	return (
		typeof value === 'string' &&
		(CREW_MODEL_VERIFIER_PROVIDERS as readonly string[]).includes(value)
	);
}

/**
 * Bounds and defaults matching `$CREW_CONFIG_DIR/{turn-cap,auto-update,user-style}.json`
 * from CrewFlashMob v0.8.4-v0.8.11 (`lib/turn-cap-control.js`, `lib/auto-update.js`,
 * `lib/user-style.js`).
 */
export const CREW_FLASHMOB_CONFIG_MAX_BYTES = 16 * 1024;

export const CREW_FLASHMOB_TURN_CAP_BOUNDS = {
	minPromptTimeoutSeconds: 1,
	maxPromptTimeoutSeconds: 600,
	defaultPromptTimeoutSeconds: 60,
	minRaiseStepTurns: 5,
	maxRaiseStepTurns: 100,
	defaultRaiseStepTurns: 30,
	minMaxCapTurns: 20,
	maxMaxCapTurns: 500,
	defaultMaxCapTurns: 500,
} as const;

export const CREW_FLASHMOB_AUTO_UPDATE_BOUNDS = {
	minIntervalHours: 1,
	maxIntervalHours: 168,
	defaultIntervalHours: 8,
} as const;

export const CREW_FLASHMOB_USER_STYLE_BOUNDS = {
	minDirectiveBytes: 160,
	maxDirectiveBytes: 1024,
	defaultDirectiveBytes: 480,
	maxListItems: 12,
	maxToneChars: 120,
} as const;

export const CREW_USER_STYLE_DEPTHS = ['concise', 'balanced', 'deep'] as const;
export type CrewUserStyleDepthValue = (typeof CREW_USER_STYLE_DEPTHS)[number];

export const CREW_USER_STYLE_SKEPTICISM_LEVELS = ['low', 'medium', 'high'] as const;
export type CrewUserStyleSkepticismValue = (typeof CREW_USER_STYLE_SKEPTICISM_LEVELS)[number];
