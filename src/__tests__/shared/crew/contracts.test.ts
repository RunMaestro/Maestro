import { describe, expect, it } from 'vitest';
import {
	classifyCrewSampleTier,
	CREW_BUILTIN_PERSONA_CATALOG,
	CREW_BUILTIN_PERSONA_MAP,
	CREW_CIS_WEIGHT_PROFILES,
	CREW_PUBLIC_PERSONA_IDS,
	isCrewBanterLevel,
	isCrewModelBoardCeremony,
	isCrewModelEffort,
	isCrewModelMcpMode,
	isCrewModelPromptWeight,
	isCrewModelVerifierProvider,
	isValidCrewModelKey,
	isValidCrewPersonaId,
	parseCrewHorizon,
} from '../../../shared/crew/constants';
import {
	CREW_AGENT_BLOCKED_WS_ACTIONS,
	CREW_IPC_CHANNELS,
	CREW_IPC_EVENTS,
	CREW_WS_ACTIONS,
	isCrewWsCommandAction,
} from '../../../shared/crew/ipc';
import {
	hasForbiddenCrewDtoKeys,
	isCrewDossierFirewallIntact,
	stripSocialStatsForExecutiveExport,
	type CrewDossier,
	type CrewDossierAuditedMetrics,
	type CrewDossierSocialStats,
} from '../../../shared/crew/types';

describe('Crew shared validators, parsers, and contract invariants', () => {
	it('validates open persona IDs (2..48 chars) and covers every public catalog persona', () => {
		expect(CREW_BUILTIN_PERSONA_CATALOG).toHaveLength(CREW_PUBLIC_PERSONA_IDS.length);
		for (const id of CREW_PUBLIC_PERSONA_IDS) {
			expect(isValidCrewPersonaId(id), id).toBe(true);
			expect(CREW_BUILTIN_PERSONA_MAP[id]?.gates.length).toBeGreaterThanOrEqual(3);
		}
		expect(isValidCrewPersonaId('a1')).toBe(true);
		expect(isValidCrewPersonaId('domaincraft-finops_v2')).toBe(true);
		expect(isValidCrewPersonaId(`a${'b'.repeat(47)}`)).toBe(true);

		for (const bad of [
			'',
			'a',
			`a${'b'.repeat(48)}`,
			'EdgeLord',
			'-dash',
			'_under',
			'../x',
			'a b',
			null,
			123,
		]) {
			expect(isValidCrewPersonaId(bad), String(bad)).toBe(false);
		}
	});

	it('parses horizons case-insensitively and rejects invalid or prototype-property keys', () => {
		expect(parseCrewHorizon('day')).toBe('day');
		expect(parseCrewHorizon('  1W  ')).toBe('week');
		expect(parseCrewHorizon('1m')).toBe('month');
		expect(parseCrewHorizon('QUARTER')).toBe('quarter');
		expect(parseCrewHorizon('1y')).toBe('year');

		for (const bad of ['', '7d', 'all', 'constructor', '__proto__', 'toString', null, 30]) {
			expect(parseCrewHorizon(bad), String(bad)).toBeNull();
		}
	});

	it('validates banter levels, sample tiers, CIS weights, model keys, and IPC/WS registries', () => {
		expect(isCrewBanterLevel('off')).toBe(true);
		expect(isCrewBanterLevel('playful')).toBe(true);
		expect(isCrewBanterLevel('unhinged-lite')).toBe(true);
		expect(isCrewBanterLevel('spicy')).toBe(false);

		expect(classifyCrewSampleTier(0)).toBe('no_data');
		expect(classifyCrewSampleTier(Number.NaN)).toBe('no_data');
		expect(classifyCrewSampleTier(4)).toBe('early_signal');
		expect(classifyCrewSampleTier(5)).toBe('developing');
		expect(classifyCrewSampleTier(20)).toBe('established');

		const std = CREW_CIS_WEIGHT_PROFILES.standard_delivery;
		const gate = CREW_CIS_WEIGHT_PROFILES.gate_specialist;
		expect(std.vv + std.effort + std.leverage + std.efficiency).toBeCloseTo(1.0, 6);
		expect(gate.vv).toBe(0);
		expect(gate.vv + gate.effort + gate.leverage + gate.efficiency).toBeCloseTo(1.0, 6);

		expect(isValidCrewModelKey('claude-sonnet-4-6')).toBe(true);
		expect(isValidCrewModelKey('openai/gpt-5.4:high')).toBe(true);
		expect(isValidCrewModelKey('../evil')).toBe(false);
		expect(isValidCrewModelKey('-flag')).toBe(false);
		expect(isCrewModelPromptWeight('lean')).toBe(true);
		expect(isCrewModelPromptWeight('invalid')).toBe(false);
		expect(isCrewModelBoardCeremony('minimal')).toBe(true);
		expect(isCrewModelMcpMode('off')).toBe(true);
		expect(isCrewModelEffort('high')).toBe(true);
		expect(isCrewModelVerifierProvider('cross-family')).toBe(true);

		const allChannels = [...Object.values(CREW_IPC_CHANNELS), ...Object.values(CREW_IPC_EVENTS)];
		expect(new Set(allChannels).size).toBe(allChannels.length);
		expect(allChannels.every((c) => c.startsWith('crew:'))).toBe(true);

		expect(new Set(CREW_WS_ACTIONS).size).toBe(CREW_WS_ACTIONS.length);
		expect(isCrewWsCommandAction('status')).toBe(true);
		expect(isCrewWsCommandAction('unknownAction')).toBe(false);
		expect(CREW_AGENT_BLOCKED_WS_ACTIONS).toContain('modelProfileUpdate');
		expect(CREW_AGENT_BLOCKED_WS_ACTIONS).toContain('flashmobConfigSet');
	});

	it('enforces INV-CREW-FUN-01 dossier firewall and INV-13 forbidden DTO key detection', () => {
		const dossier = {
			auditedMetrics: { totalAuditedVv: 36, totalCostUsd: 4.8 },
			socialStats: { kudosCount: 2, banterCount: 7, commendations: [], recentBanter: [] },
		} as unknown as CrewDossier;

		expect(isCrewDossierFirewallIntact(dossier)).toBe(true);
		const executive = stripSocialStatsForExecutiveExport(dossier);
		expect('socialStats' in executive).toBe(false);
		expect(executive.auditedMetrics.totalAuditedVv).toBe(36);

		expect(
			isCrewDossierFirewallIntact({
				...dossier,
				auditedMetrics: {
					...dossier.auditedMetrics,
					kudosCount: 99,
				} as unknown as CrewDossierAuditedMetrics,
			})
		).toBe(false);
		expect(
			isCrewDossierFirewallIntact({
				...dossier,
				socialStats: {
					...dossier.socialStats,
					totalAuditedVv: 999,
				} as unknown as CrewDossierSocialStats,
			})
		).toBe(false);

		expect(hasForbiddenCrewDtoKeys(dossier)).toBe(false);
		expect(
			hasForbiddenCrewDtoKeys({ nested: [{ workspace_root_canonical: '/Users/secret' }] })
		).toBe(true);
		expect(hasForbiddenCrewDtoKeys({ workspaceRootCanonical: '/Users/secret' })).toBe(true);

		const cyclic: Record<string, unknown> = { ok: true };
		cyclic.self = cyclic;
		expect(hasForbiddenCrewDtoKeys(cyclic)).toBe(false);
	});
});
