import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
	CREW_ANTIGRAVITY_MODES,
	CREW_BANTER_LEVELS,
	CREW_BUILTIN_PERSONA_CATALOG,
	CREW_BUILTIN_PERSONA_MAP,
	CREW_CIS_WEIGHT_PROFILES,
	CREW_CONTRIBUTION_HORIZONS,
	CREW_FOUNDING_FIVE_IDS,
	CREW_IPC_CHANNELS,
	CREW_IPC_EVENTS,
	CREW_MODEL_BOARD_CEREMONIES,
	CREW_MODEL_EFFORTS,
	CREW_MODEL_EFFICACY_IPC_CHANNELS,
	CREW_MODEL_EFFICACY_WS_ACTIONS,
	CREW_MODEL_MCP_MODES,
	CREW_MODEL_PROMPT_WEIGHTS,
	CREW_MODEL_VERIFIER_PROVIDERS,
	CREW_PERSONA_ID_RE,
	CREW_PERSONA_WORK_DOMAIN_MAP,
	CREW_PUBLIC_PERSONA_IDS,
	CREW_SETUP_PHASES,
	CREW_SETUP_PRESETS,
	CREW_TASK_SHAPES,
	CREW_UNIVERSAL_PERSONA_IDS,
	CREW_WORK_DOMAINS,
	CREW_WS_ACTIONS,
	CREW_AGENT_BLOCKED_WS_ACTIONS,
	CREW_WS_COMMAND_TYPE,
	CREW_WS_RESULT_TYPE,
	IPC_THROTTLE_MS,
	MAX_BANTER_CHARS,
	MAX_BOARD_BYTES,
	MAX_BOARD_LIVE_TAIL_BYTES,
	MAX_FLASHMOB_DIRS,
	MAX_INGESTED_GRAPH_EDGES,
	MAX_INGESTED_GRAPH_NODES,
	MAX_IPC_PAYLOAD_BYTES,
	MAX_SIDECAR_BYTES,
	MAX_VISIBLE_GRAPH_EDGES,
	MAX_VISIBLE_GRAPH_NODES,
	MAX_WATCHED_WORKSPACES,
	OVERVIEW_CLUSTER_MAX_EDGES,
	OVERVIEW_CLUSTER_MAX_NODES,
	SQLITE_BUSY_TIMEOUT_MS,
	SQLITE_MAX_QUERY_ROWS,
	WATCHER_DEBOUNCE_MS,
	classifyCrewSampleTier,
	hasForbiddenCrewDtoKeys,
	isCrewBanterLevel,
	isCrewDossierFirewallIntact,
	isCrewModelBoardCeremony,
	isCrewModelEffort,
	isCrewModelMcpMode,
	isCrewModelPromptWeight,
	isCrewModelVerifierProvider,
	isCrewWsCommandAction,
	isValidCrewModelKey,
	isValidCrewPersonaId,
	parseCrewHorizon,
	stripSocialStatsForExecutiveExport,
	type CrewContributionHighlight,
	type CrewContributionReceipt,
	type CrewDossier,
	type CrewDossierAuditedMetrics,
	type CrewDossierSocialStats,
	type CrewExecutiveDossierExport,
	type CrewMissingComponent,
	type CrewPersonaProfile,
	type CrewSetupInstallOptions,
	type CrewSetupProgressEvent,
	type CrewSetupReadiness,
	type CrewSetupValidationReceipt,
	type CrewTaskSession,
} from '../../../shared/crew';

function buildSampleDossier(): CrewDossier {
	const highlight: CrewContributionHighlight = {
		personaId: 'edgelord',
		horizon: 'week',
		windowMode: 'rolling',
		windowStartMs: 1_700_000_000_000,
		windowEndMs: 1_700_604_800_000,
		timezone: 'America/New_York',
		status: 'verified_highlight',
		candidateId: 'ledger:stat:412',
		title: 'Blocked symlink escape on read-only WAL open',
		effortTitle: 'Maestro Crew Plugin',
		summary: 'Blocked 3 hostile vectors across 4 slices with zero retries.',
		whyItMattered: 'Prevented SQLite sidecar symlink traversal before Phase 1 shipped.',
		cisScore: 84.5,
		weightProfile: 'gate_specialist',
		scoreBreakdown: {
			totalCis: 84.5,
			weightProfile: 'gate_specialist',
			sVv: 0,
			sEffort: 0.9,
			sLeverage: 0.86,
			sEfficiency: 0.725,
			candidateCountInWindow: 3,
			tieBreakerUsed: null,
		},
		receipt: {
			receiptId: 'ledger:stat:412',
			sourceTier: 'A',
			sourceKind: 'crew_ledger',
			effortId: 'effort-1',
			effortTitle: 'Maestro Crew Plugin',
			projectName: 'Maestro',
			runId: 'run-42',
			statId: 412,
			flashmobSlug: 'maestro-crew-plugin',
			postNumber: 11,
			sliceId: 'P0-A',
			milestoneId: 'm0',
			releaseVersion: null,
			commitSha: 'abc1234',
			vvAwarded: 0,
			vvTier: 'tier_a_ledger',
			tokensUsed: {
				input: 120_000,
				output: 24_000,
				cacheRead: 80_000,
				cacheWrite: 0,
				billable: 144_000,
			},
			costUsd: 0.62,
			retryCount: 0,
			gatePassed: true,
			acceptedBy: 'rainmaker',
			checkerHandle: 'edgelord',
			vibesSealVerified: true,
			domainSignals: { vectorsBlocked: 3, slicesVerified: 4 },
			timestampMs: 1_700_500_000_000,
			evidenceSnippet: 'Issued 5 mandatory hard floors for WAL and O_NOFOLLOW safety.',
		},
		runnersUp: [],
		pinned: false,
		pinnedCandidateId: null,
		narrativeSource: 'deterministic',
		aiModelUsed: null,
		fingerprintHash: 'sha256:deadbeef',
		computedAtMs: 1_700_604_800_000,
		unverifiedRunsCount: 0,
		unverifiedTokens: 0,
		nearestVerifiedHorizon: null,
		sampleNote: null,
	};

	const highlights = {
		day: { ...highlight, horizon: 'day' as const },
		week: highlight,
		month: { ...highlight, horizon: 'month' as const },
		quarter: { ...highlight, horizon: 'quarter' as const },
		year: { ...highlight, horizon: 'year' as const },
	};

	return {
		profile: {
			id: 'edgelord',
			handle: 'EdgeLord',
			displayName: 'EdgeLord',
			version: '1.0.0',
			kind: 'core',
			squad: 'build',
			roleSummary: 'Security red-teamer.',
			wireEnvelope: '[EDGELORD-REPORT]',
			storeFile: '.edgelord.json',
			skills: ['edgelord-redteam'],
			gates: ['Threat-Modeled', 'Fail-Closed', 'Bulletproof'],
			pushbackDomain: 'security_redteam',
			alterEgos: [{ id: 'ruckus-ronnie', name: 'Ruckus Ronnie' }],
			activeAlterEgoId: 'ruckus-ronnie',
			avatarDataUrl: null,
			accentColor: 'accent',
			installed: true,
			hired: true,
			engagementStatus: 'verifying',
			rigorLevel: 'full',
			banterLevel: 'playful',
			nickname: null,
			source: 'builtin_fallback',
		},
		provenanceSources: ['crew_ledger', 'flashmob_telemetry'],
		auditedMetrics: {
			runsCount: 24,
			verifiedRunsCount: 22,
			runsByTier: { tierA: 18, tierB: 4, tierC: 2 },
			slicesOwned: 12,
			verificationsPerformed: 19,
			distinctEfforts: 4,
			milestonesTouched: 7,
			activeHours: 3.5,
			tokensInput: 900_000,
			tokensOutput: 250_000,
			tokensCacheRead: 600_000,
			tokensCacheWrite: 50_000,
			grossTokens: 1_800_000,
			billableTokens: 1_200_000,
			cacheHitPct: 38.7,
			cacheSavingsUsd: 1.4,
			totalCostUsd: 4.8,
			totalAuditedVv: 36,
			vvPerUsd: 7.5,
			vvPerMillionBillableTokens: 30,
			vvPerMillionGrossTokens: 20,
			deliveryPaceVvPerHr: 10.28,
			firstPassGateRatePct: 90.9,
			firstPassGatePassedCount: 20,
			firstPassGateEvaluatedCount: 22,
			wilson95Ci: [0.722, 0.975],
			sampleTier: 'established',
			pricedTurnCoveragePct: 95,
			pricedTurnsCount: 23,
			totalTurnsCount: 24,
			retryChurnRunsCount: 1,
			retryChurnRatePct: 4.5,
			retryTokenWastePct: 3.2,
			avgReviewRounds: 1.09,
			maxReviewRounds: 2,
			openCriticalRisks: 0,
			latencyDistribution: {
				sampleCount: 24,
				p50Ms: 4200,
				p25Ms: 2800,
				p75Ms: 6100,
				iqrMs: 3300,
				p95Ms: 11200,
				minMs: 1200,
				maxMs: 14500,
				source: 'raw_turns',
			},
			unverifiedRunsCount: 2,
			unverifiedCostUsd: 0.15,
			specialtyCounters: {
				bloatCutUsd: 0,
				slicesVerified: 19,
				frictionRemoved: 0,
				vectorsBlocked: 11,
				invariantsLocked: 5,
				rootCausesResolved: 2,
				liveGlassProofs: 0,
			},
			firstSeenAtMs: 1_699_000_000_000,
			lastActiveAtMs: 1_700_600_000_000,
		},
		socialStats: {
			kudosCount: 2,
			roastsSurvivedCount: 4,
			banterCount: 7,
			managerStamp: {
				stampId: 'stamp-1',
				label: 'Most Likely to Break Your Demo',
				note: 'Caught a real WAL lock hazard before it merged.',
				nonVvBadge: true,
				createdAtMs: 1_700_600_000_000,
			},
			commendations: [
				{
					commendationId: 'comm-1',
					personaId: 'edgelord',
					workspaceHash: 'ws-1',
					taskId: 'task-1',
					note: 'Clean red-team review.',
					nonVvBadge: true,
					createdAtMs: 1_700_590_000_000,
				},
			],
			recentBanter: [
				{
					banterId: 'banter-1',
					personaId: 'edgelord',
					alterEgoId: 'ruckus-ronnie',
					kind: 'roast',
					mode: 'deterministic',
					promptLabel: 'Roast active diff',
					reply: 'Nice happy-path mock. Now pass a 0-byte file.',
					receiptRefs: ['ledger:stat:412'],
					nonVvBadge: true,
					createdAtMs: 1_700_595_000_000,
				},
			],
		},
		highlights,
		recentEfforts: [
			{
				effortId: 'effort-1',
				title: 'Maestro Crew Plugin',
				projectName: 'Maestro',
				status: 'on_track',
				runs: 6,
				vvProduced: 12,
				tokensTotal: 250_000,
				costUsd: 1.1,
				lastActiveAtMs: 1_700_600_000_000,
			},
		],
		sanitized: false,
	};
}

describe('Crew persona ID validation and open catalog', () => {
	it('validates persona IDs with the open regex matching ledger.rs (2..48 chars)', () => {
		expect(CREW_PERSONA_ID_RE.source).toBe('^[a-z0-9][a-z0-9_-]{1,47}$');
		for (const id of CREW_PUBLIC_PERSONA_IDS) {
			expect(isValidCrewPersonaId(id), id).toBe(true);
		}
		// Dynamic drop-in and DomainCraft IDs load cleanly without union changes.
		expect(isValidCrewPersonaId('a1')).toBe(true);
		expect(isValidCrewPersonaId('domaincraft-finops_v2')).toBe(true);
		expect(isValidCrewPersonaId('a' + 'b'.repeat(47))).toBe(true); // 48 chars

		// Invalid IDs are rejected fail-closed.
		expect(isValidCrewPersonaId('')).toBe(false);
		expect(isValidCrewPersonaId('a')).toBe(false); // 1 char
		expect(isValidCrewPersonaId('a' + 'b'.repeat(48))).toBe(false); // 49 chars
		expect(isValidCrewPersonaId('EdgeLord')).toBe(false); // uppercase
		expect(isValidCrewPersonaId('-leading-dash')).toBe(false);
		expect(isValidCrewPersonaId('_leading_under')).toBe(false);
		expect(isValidCrewPersonaId('../escape')).toBe(false);
		expect(isValidCrewPersonaId('has space')).toBe(false);
		expect(isValidCrewPersonaId(null)).toBe(false);
		expect(isValidCrewPersonaId(123)).toBe(false);

		// Open string typing (never a closed union).
		expectTypeOf<CrewPersonaProfile['id']>().toEqualTypeOf<string>();
	});

	it('includes all 13 Universal Personas plus pacemaker, tinfoil, and cipherpunk in the fallback catalog', () => {
		expect(CREW_UNIVERSAL_PERSONA_IDS).toHaveLength(13);
		expect(CREW_PUBLIC_PERSONA_IDS).toHaveLength(16);
		expect(CREW_BUILTIN_PERSONA_CATALOG).toHaveLength(16);
		expect(new Set(CREW_PUBLIC_PERSONA_IDS).size).toBe(16);
		for (const id of [...CREW_UNIVERSAL_PERSONA_IDS, 'pacemaker', 'tinfoil', 'cipherpunk']) {
			expect(CREW_BUILTIN_PERSONA_MAP[id], `missing catalog entry for ${id}`).toBeDefined();
			expect(CREW_BUILTIN_PERSONA_MAP[id].gates.length).toBeGreaterThanOrEqual(3);
			expect(CREW_BUILTIN_PERSONA_MAP[id].alterEgos.length).toBeGreaterThanOrEqual(2);
		}
		expect(CREW_FOUNDING_FIVE_IDS).toEqual([
			'rainmaker',
			'propellerhead',
			'neckbeard',
			'hipster',
			'edgelord',
		]);
	});
});

describe('Reconciled Post #18 ceilings, enums, and horizon parser', () => {
	it('pins all reconciled hard ceilings from board.md Post #18', () => {
		expect(MAX_SIDECAR_BYTES).toBe(512 * 1024);
		expect(MAX_BOARD_BYTES).toBe(1024 * 1024);
		expect(MAX_BOARD_LIVE_TAIL_BYTES).toBe(256 * 1024);
		expect(MAX_FLASHMOB_DIRS).toBe(64);
		expect(MAX_WATCHED_WORKSPACES).toBe(4);
		expect(WATCHER_DEBOUNCE_MS).toBe(250);
		expect(IPC_THROTTLE_MS).toBe(250);
		expect(MAX_IPC_PAYLOAD_BYTES).toBe(256 * 1024);
		expect(SQLITE_BUSY_TIMEOUT_MS).toBe(1500);
		expect(SQLITE_MAX_QUERY_ROWS).toBe(1000);
		expect(MAX_INGESTED_GRAPH_NODES).toBe(64);
		expect(MAX_INGESTED_GRAPH_EDGES).toBe(256);
		expect(MAX_VISIBLE_GRAPH_NODES).toBe(32);
		expect(MAX_VISIBLE_GRAPH_EDGES).toBe(64);
		expect(OVERVIEW_CLUSTER_MAX_NODES).toBe(9);
		expect(OVERVIEW_CLUSTER_MAX_EDGES).toBe(12);
		expect(MAX_BANTER_CHARS).toBe(280);
	});

	it('defines the canonical Banter Level enum and validates values', () => {
		expect(CREW_BANTER_LEVELS).toEqual(['off', 'playful', 'unhinged-lite']);
		expect(isCrewBanterLevel('off')).toBe(true);
		expect(isCrewBanterLevel('playful')).toBe(true);
		expect(isCrewBanterLevel('unhinged-lite')).toBe(true);
		// Rejected legacy pre-reconciliation values.
		expect(isCrewBanterLevel('light')).toBe(false);
		expect(isCrewBanterLevel('spicy')).toBe(false);
		expect(isCrewBanterLevel(undefined)).toBe(false);
	});

	it('parses canonical horizons and short CLI aliases case-insensitively', () => {
		expect(CREW_CONTRIBUTION_HORIZONS).toEqual(['day', 'week', 'month', 'quarter', 'year']);
		expect(parseCrewHorizon('day')).toBe('day');
		expect(parseCrewHorizon('week')).toBe('week');
		expect(parseCrewHorizon('month')).toBe('month');
		expect(parseCrewHorizon('quarter')).toBe('quarter');
		expect(parseCrewHorizon('year')).toBe('year');
		expect(parseCrewHorizon('1d')).toBe('day');
		expect(parseCrewHorizon('1w')).toBe('week');
		expect(parseCrewHorizon('1m')).toBe('month');
		expect(parseCrewHorizon('1q')).toBe('quarter');
		expect(parseCrewHorizon('1y')).toBe('year');
		expect(parseCrewHorizon('  1W  ')).toBe('week');
		expect(parseCrewHorizon('QUARTER')).toBe('quarter');

		expect(parseCrewHorizon('')).toBeNull();
		expect(parseCrewHorizon('7d')).toBeNull();
		expect(parseCrewHorizon('all')).toBeNull();
		expect(parseCrewHorizon(null)).toBeNull();
		expect(parseCrewHorizon(30)).toBeNull();
	});

	it('classifies sample tiers and pins reconciled monotonic CIS weight profiles', () => {
		expect(classifyCrewSampleTier(0)).toBe('no_data');
		expect(classifyCrewSampleTier(-1)).toBe('no_data');
		expect(classifyCrewSampleTier(Number.NaN)).toBe('no_data');
		expect(classifyCrewSampleTier(1)).toBe('early_signal');
		expect(classifyCrewSampleTier(4)).toBe('early_signal');
		expect(classifyCrewSampleTier(5)).toBe('developing');
		expect(classifyCrewSampleTier(19)).toBe('developing');
		expect(classifyCrewSampleTier(20)).toBe('established');

		const std = CREW_CIS_WEIGHT_PROFILES.standard_delivery;
		const gate = CREW_CIS_WEIGHT_PROFILES.gate_specialist;
		expect(std.vv + std.effort + std.leverage + std.efficiency).toBeCloseTo(1.0, 6);
		expect(gate.vv).toBe(0);
		expect(gate.vv + gate.effort + gate.leverage + gate.efficiency).toBeCloseTo(1.0, 6);
	});
});

describe('INV-CREW-FUN-01 firewall and INV-13 DTO privacy guarantees', () => {
	it('separates auditedMetrics from socialStats at compile time and runtime', () => {
		expectTypeOf<CrewDossierAuditedMetrics['totalCostUsd']>().toEqualTypeOf<number | null>();
		expectTypeOf<CrewDossierAuditedMetrics['vvPerUsd']>().toEqualTypeOf<number | null>();
		expectTypeOf<CrewDossierAuditedMetrics['firstPassGateRatePct']>().toEqualTypeOf<
			number | null
		>();
		expectTypeOf<CrewDossierAuditedMetrics['wilson95Ci']>().toEqualTypeOf<
			[number, number] | null
		>();
		expectTypeOf<CrewDossierSocialStats>().not.toHaveProperty('totalAuditedVv');
		expectTypeOf<CrewDossierAuditedMetrics>().not.toHaveProperty('kudosCount');
		expectTypeOf<CrewExecutiveDossierExport>().not.toHaveProperty('socialStats');

		const dossier = buildSampleDossier();
		expect(isCrewDossierFirewallIntact(dossier)).toBe(true);

		const executive = stripSocialStatsForExecutiveExport(dossier);
		expect('socialStats' in executive).toBe(false);
		expect(executive.auditedMetrics.totalAuditedVv).toBe(36);

		// Tampering by injecting a social key into auditedMetrics trips the firewall.
		const tainted = {
			...dossier,
			auditedMetrics: {
				...dossier.auditedMetrics,
				kudosCount: 99,
			} as unknown as CrewDossierAuditedMetrics,
		};
		expect(isCrewDossierFirewallIntact(tainted)).toBe(false);

		// Tampering by injecting an audited key into socialStats trips the firewall.
		const reverseTainted = {
			...dossier,
			socialStats: {
				...dossier.socialStats,
				totalAuditedVv: 999,
			} as unknown as CrewDossierSocialStats,
		};
		expect(isCrewDossierFirewallIntact(reverseTainted)).toBe(false);
	});

	it('explicitly omits workspace_root_canonical from all shared DTO types and detects leaks at runtime', () => {
		expectTypeOf<CrewTaskSession>().not.toHaveProperty('workspace_root_canonical');
		expectTypeOf<CrewTaskSession>().not.toHaveProperty('workspaceRootCanonical');
		expectTypeOf<CrewDossier>().not.toHaveProperty('workspace_root_canonical');
		expectTypeOf<CrewContributionReceipt>().not.toHaveProperty('workspace_root_canonical');
		expectTypeOf<CrewSetupReadiness>().not.toHaveProperty('workspace_root_canonical');

		const clean = buildSampleDossier();
		expect(hasForbiddenCrewDtoKeys(clean)).toBe(false);
		expect(
			hasForbiddenCrewDtoKeys({ nested: [{ workspace_root_canonical: '/Users/secret' }] })
		).toBe(true);
		expect(hasForbiddenCrewDtoKeys({ workspaceRootCanonical: '/Users/secret' })).toBe(true);

		// Handles circular references without stack overflow.
		const cyclic: Record<string, unknown> = { ok: true };
		cyclic.self = cyclic;
		expect(hasForbiddenCrewDtoKeys(cyclic)).toBe(false);
	});
});

describe('IPC channels, WS bridge envelopes, and Post #19 Setup contracts', () => {
	it('registers all required crew:* IPC channels and push events without collisions', () => {
		const requestChannels = Object.values(CREW_IPC_CHANNELS);
		const eventChannels = Object.values(CREW_IPC_EVENTS);
		const allChannels = [...requestChannels, ...eventChannels];
		expect(new Set(allChannels).size).toBe(allChannels.length);
		for (const channel of allChannels) {
			expect(channel.startsWith('crew:')).toBe(true);
		}
		expect(requestChannels).toContain('crew:setup-status');
		expect(requestChannels).toContain('crew:setup-preview');
		expect(requestChannels).toContain('crew:setup-install');
		expect(requestChannels).toContain('crew:setup-update');
		expect(requestChannels).toContain('crew:setup-validate');
		expect(requestChannels).toContain('crew:setup-cancel');
		expect(eventChannels).toEqual(['crew:state-changed', 'crew:setup-progress']);
	});

	it('exposes WS command/result envelope constants and action validator', () => {
		expect(CREW_WS_COMMAND_TYPE).toBe('crew_command');
		expect(CREW_WS_RESULT_TYPE).toBe('crew_result');
		expect(new Set(CREW_WS_ACTIONS).size).toBe(CREW_WS_ACTIONS.length);
		expect(isCrewWsCommandAction('status')).toBe(true);
		expect(isCrewWsCommandAction('setupInstall')).toBe(true);
		expect(isCrewWsCommandAction('setupValidate')).toBe(true);
		expect(isCrewWsCommandAction('unknownAction')).toBe(false);
		expect(isCrewWsCommandAction(null)).toBe(false);
	});

	it('defines Model Efficacy work domains, task shapes, allowlists, and desktop-only profile mutations', () => {
		expect(CREW_WORK_DOMAINS.map((d) => d.id)).toEqual([
			'software-dev',
			'ui-ux',
			'security',
			'architecture',
			'marketing',
			'research',
			'ops-docs',
		]);
		expect(CREW_TASK_SHAPES.map((t) => t.id)).toEqual([
			'single-slice-bugfix',
			'single-slice-feature',
			'multi-slice-feature',
			'security-audit',
			'refactor',
			'ux-polish',
			'research',
			'custom',
		]);
		expect(CREW_PERSONA_WORK_DOMAIN_MAP.neckbeard).toBe('software-dev');
		expect(CREW_PERSONA_WORK_DOMAIN_MAP.hipster).toBe('ui-ux');
		expect(CREW_PERSONA_WORK_DOMAIN_MAP.edgelord).toBe('security');
		expect(CREW_PERSONA_WORK_DOMAIN_MAP.cipherpunk).toBe('security');
		expect(CREW_PERSONA_WORK_DOMAIN_MAP.propellerhead).toBe('architecture');
		expect(CREW_PERSONA_WORK_DOMAIN_MAP.cloutchaser).toBe('marketing');
		expect(CREW_PERSONA_WORK_DOMAIN_MAP.userchamp).toBe('research');
		expect(CREW_PERSONA_WORK_DOMAIN_MAP.pacemaker).toBe('ops-docs');

		expect(CREW_MODEL_PROMPT_WEIGHTS).toEqual(['auto', 'lean', 'guided', 'strict']);
		expect(CREW_MODEL_BOARD_CEREMONIES).toEqual(['full', 'minimal', 'off']);
		expect(CREW_MODEL_MCP_MODES).toEqual(['off', 'minimal', 'default']);
		expect(CREW_MODEL_EFFORTS).toEqual(['low', 'medium', 'high', 'max']);
		expect(CREW_MODEL_VERIFIER_PROVIDERS).toEqual([
			'anthropic',
			'openai',
			'google',
			'xai',
			'cross-family',
		]);

		expect(isValidCrewModelKey('claude-sonnet-4-6')).toBe(true);
		expect(isValidCrewModelKey('openai/gpt-5.4:high')).toBe(true);
		expect(isValidCrewModelKey('default')).toBe(true);
		expect(isValidCrewModelKey('../evil')).toBe(false);
		expect(isValidCrewModelKey('-flag')).toBe(false);
		expect(isCrewModelPromptWeight('lean')).toBe(true);
		expect(isCrewModelPromptWeight('strict')).toBe(true);
		expect(isCrewModelPromptWeight('invalid')).toBe(false);
		expect(isCrewModelBoardCeremony('minimal')).toBe(true);
		expect(isCrewModelMcpMode('off')).toBe(true);
		expect(isCrewModelEffort('high')).toBe(true);
		expect(isCrewModelVerifierProvider('cross-family')).toBe(true);

		expect(CREW_MODEL_EFFICACY_IPC_CHANNELS).toEqual({
			modelEfficacy: 'crew:model-efficacy',
			modelProfileUpdate: 'crew:model-profile-update',
			modelProfileReset: 'crew:model-profile-reset',
		});
		expect(CREW_IPC_CHANNELS.modelEfficacy).toBe('crew:model-efficacy');
		expect(CREW_IPC_CHANNELS.modelProfileUpdate).toBe('crew:model-profile-update');
		expect(CREW_IPC_CHANNELS.modelProfileReset).toBe('crew:model-profile-reset');
		expect(CREW_IPC_CHANNELS.flashmobConfigGet).toBe('crew:flashmob-config-get');
		expect(CREW_IPC_CHANNELS.flashmobConfigSet).toBe('crew:flashmob-config-set');

		expect(CREW_MODEL_EFFICACY_WS_ACTIONS).toEqual([
			'modelEfficacy',
			'modelProfileUpdate',
			'modelProfileReset',
		]);
		expect(isCrewWsCommandAction('modelEfficacy')).toBe(true);
		expect(isCrewWsCommandAction('modelProfileUpdate')).toBe(true);
		expect(isCrewWsCommandAction('modelProfileReset')).toBe(true);
		expect(isCrewWsCommandAction('flashmobConfigGet')).toBe(true);
		expect(isCrewWsCommandAction('flashmobConfigSet')).toBe(true);
		expect(CREW_AGENT_BLOCKED_WS_ACTIONS).toContain('modelProfileUpdate');
		expect(CREW_AGENT_BLOCKED_WS_ACTIONS).toContain('modelProfileReset');
		expect(CREW_AGENT_BLOCKED_WS_ACTIONS).toContain('flashmobConfigSet');
	});

	it('pins Post #19 One-Click Setup presets, Antigravity modes, and phase shapes', () => {
		expect(CREW_SETUP_PRESETS).toEqual([
			'all',
			'founding-5',
			'executive',
			'build',
			'ops',
			'growth',
			'custom',
		]);
		expect(CREW_ANTIGRAVITY_MODES).toEqual(['skills', 'agents']);
		expect(CREW_SETUP_PHASES).toEqual([
			'checking',
			'downloading',
			'installing_personas',
			'configuring_harnesses',
			'validating',
			'ready',
			'failed',
			'cancelled',
		]);

		const missing: CrewMissingComponent = {
			id: 'missing-cli',
			kind: 'cli',
			label: 'CrewFlashMob CLI',
			detail: 'crew-flashmob binary not found in ~/.local/bin',
			required: true,
		};
		const opts: CrewSetupInstallOptions = {
			preset: 'all',
			antigravityMode: 'skills',
			dryRun: true,
		};
		const progress: CrewSetupProgressEvent = {
			phase: 'downloading',
			percent: 25,
			stepLabel: 'Downloading CrewFlashMob',
			logTail: ['Cloning CrewFlashMob...'],
			timestampMs: 1_700_600_000_000,
		};
		const receipt: CrewSetupValidationReceipt = {
			passed: true,
			validatedAtMs: 1_700_600_100_000,
			checks: [{ id: 'doctor', label: 'crew-flashmob doctor', passed: true, detail: 'ok' }],
			readiness: {
				ready: true,
				checkedAtMs: 1_700_600_100_000,
				hasGit: true,
				hasNode18Plus: true,
				nodeVersion: '22.0.0',
				cliInstalled: true,
				cliVersion: '1.0.0',
				repoInstalled: true,
				installedPersonaIds: [...CREW_PUBLIC_PERSONA_IDS],
				expectedPersonaCount: 15,
				harnesses: [{ harnessId: 'claude', detected: true, synced: true }],
				antigravityDriftDetected: false,
				ledgerDbPresent: false,
				missingComponents: [],
			},
			chaosDrill: null,
			summary: 'Verified Ready',
		};
		expect(missing.required).toBe(true);
		expect(opts.antigravityMode).toBe('skills');
		expect(progress.phase).toBe('downloading');
		expect(receipt.passed).toBe(true);
	});
});

describe('Bundle safety and dash hygiene of src/shared/crew/', () => {
	it('contains zero Electron, Node, React, main, or renderer imports and zero em/en dashes', () => {
		const crewDir = resolve('src/shared/crew');
		const files = readdirSync(crewDir).filter((name) => name.endsWith('.ts'));
		expect(files.sort()).toEqual([
			'constants.ts',
			'crewPlaybookPrompt.ts',
			'handleResolver.ts',
			'index.ts',
			'ipc.ts',
			'promptGuardrails.ts',
			'textSanitize.ts',
			'types.ts',
		]);

		const forbiddenImportRe =
			/\bfrom\s+['"](?:electron|react|react-dom|better-sqlite3|node:|fs|path|os|child_process|crypto|url|stream|net|http|https|\.\.\/main|\.\.\/renderer)/;

		for (const file of files) {
			const source = readFileSync(join(crewDir, file), 'utf8');
			expect(source, `${file} must remain 100% pure and bundle-safe`).not.toMatch(
				forbiddenImportRe
			);
			expect(source, `${file} must not contain em-dashes or en-dashes`).not.toMatch(
				/[\u2013\u2014]/
			);
		}
	});
});
