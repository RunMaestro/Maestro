/**
 * @vitest-environment jsdom
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { mockTheme } from '../../../helpers/mockTheme';
import { CrewDossierView } from '../../../../renderer/components/Crew/CrewDossierView';
import { CrewRosterView } from '../../../../renderer/components/Crew/CrewRosterView';
import { useCrewStore } from '../../../../renderer/stores/crewStore';
import type {
	CrewContributionHighlight,
	CrewContributionHorizon,
	CrewDossier,
} from '../../../../shared/crew/types';

function makeReceipt(overrides: Partial<NonNullable<CrewContributionHighlight['receipt']>> = {}) {
	return {
		receiptId: 'rcpt-1',
		sourceTier: 'A' as const,
		sourceKind: 'crew_ledger' as const,
		effortId: 'eff-1',
		effortTitle: 'Maestro Crew Plugin',
		projectName: 'maestro-crew-plugin',
		runId: 'run-42',
		statId: 12,
		flashmobSlug: 'maestro-crew-plugin',
		postNumber: 15,
		sliceId: 'slice-ux',
		milestoneId: 'm-1',
		releaseVersion: null,
		commitSha: 'abcdef1234567890',
		vvAwarded: 42,
		vvTier: 'tier_a_ledger' as const,
		tokensUsed: {
			input: 20_000,
			output: 8_000,
			cacheRead: 5_000,
			cacheWrite: 1_000,
			billable: 28_000,
		},
		costUsd: 0.42,
		retryCount: 0,
		gatePassed: true,
		acceptedBy: 'executive' as const,
		checkerHandle: 'hipster-verifier',
		vibesSealVerified: true,
		domainSignals: { frictionRemoved: 4 },
		timestampMs: 1_750_000_000_000 - 3600_000,
		evidenceSnippet: 'Eliminated 3 modal focus traps and locked 5-layer React SVG diagram.',
		...overrides,
	};
}

function makeHighlight(
	horizon: CrewContributionHorizon,
	overrides: Partial<CrewContributionHighlight> = {}
): CrewContributionHighlight {
	const now = 1_750_000_000_000;
	return {
		personaId: 'hipster',
		horizon,
		windowMode: 'rolling',
		windowStartMs: now - 7 * 86_400_000,
		windowEndMs: now,
		timezone: 'UTC',
		status: 'verified_highlight',
		candidateId: `cand-${horizon}-1`,
		title: `Shipped ${horizon} Live Glass UX`,
		effortTitle: 'Maestro Crew Plugin',
		summary: 'Designed dual-mode live UML and Dossier reusing native Maestro widgets.',
		whyItMattered: 'Removed 3 modal stacking regressions before implementation began.',
		cisScore: 86.4,
		weightProfile: 'standard_delivery',
		scoreBreakdown: {
			totalCis: 86.4,
			weightProfile: 'standard_delivery',
			sVv: 90,
			sEffort: 84,
			sLeverage: 82,
			sEfficiency: 85,
			candidateCountInWindow: 3,
			tieBreakerUsed: null,
		},
		receipt: makeReceipt(),
		runnersUp: [
			{
				rank: 2,
				candidateId: `cand-${horizon}-2`,
				title: 'Rebuilt FilterInput Escape Ladder',
				cisScore: 74.2,
				weightProfile: 'standard_delivery',
				vvAwarded: 24,
				receipt: makeReceipt({ receiptId: 'rcpt-2', vvAwarded: 24 }),
			},
			{
				rank: 3,
				candidateId: `cand-${horizon}-3`,
				title: 'Audited Colorblind Palette Contrast',
				cisScore: 69.5,
				weightProfile: 'gate_specialist',
				vvAwarded: 18,
				receipt: makeReceipt({ receiptId: 'rcpt-3', vvAwarded: 18 }),
			},
		],
		pinned: false,
		pinnedCandidateId: null,
		narrativeSource: 'deterministic',
		aiModelUsed: null,
		fingerprintHash: 'abc123',
		computedAtMs: now,
		unverifiedRunsCount: 0,
		unverifiedTokens: 0,
		nearestVerifiedHorizon: null,
		sampleNote: null,
		...overrides,
	};
}

function makeDossier(overrides: Partial<CrewDossier> = {}): CrewDossier {
	const now = 1_750_000_000_000;
	return {
		profile: {
			id: 'hipster',
			handle: 'Hipster',
			displayName: 'Hipster',
			version: '1.0.0',
			kind: 'core',
			squad: 'build',
			roleSummary: 'UX/DX craft, 5-second visual hierarchy, and Live Glass proofs.',
			wireEnvelope: '[HIPSTER-VERIFIED]',
			storeFile: '.hipster.json',
			skills: ['hipster'],
			gates: ['Obvious', 'Polished', 'Live-Verified'],
			pushbackDomain: 'ux_experience',
			alterEgos: [
				{ id: 'slick-sammy', name: 'Slick Sammy' },
				{ id: 'slick-samantha', name: 'Slick Samantha' },
			],
			activeAlterEgoId: 'slick-sammy',
			avatarDataUrl: null,
			accentColor: '4',
			installed: true,
			hired: true,
			engagementStatus: 'hired',
			rigorLevel: 'full',
			banterLevel: 'playful',
			nickname: null,
			source: 'crew_registry',
		},
		provenanceSources: ['crew_ledger', 'flashmob_telemetry'],
		auditedMetrics: {
			runsCount: 4,
			verifiedRunsCount: 3,
			runsByTier: { tierA: 3, tierB: 1, tierC: 0 },
			slicesOwned: 4,
			verificationsPerformed: 6,
			distinctEfforts: 2,
			milestonesTouched: 3,
			activeHours: 3.5,
			tokensInput: 120_000,
			tokensOutput: 60_000,
			tokensCacheRead: 40_000,
			tokensCacheWrite: 10_000,
			grossTokens: 230_000,
			billableTokens: 180_000,
			cacheHitPct: 25,
			cacheSavingsUsd: 0.12,
			totalCostUsd: 1.5,
			totalAuditedVv: 84,
			vvPerUsd: 56,
			vvPerMillionBillableTokens: 466.7,
			vvPerMillionGrossTokens: 365.2,
			deliveryPaceVvPerHr: 24,
			firstPassGateRatePct: 75,
			firstPassGatePassedCount: 3,
			firstPassGateEvaluatedCount: 4,
			wilson95Ci: [30, 95],
			sampleTier: 'early_signal',
			pricedTurnCoveragePct: 65,
			pricedTurnsCount: 13,
			totalTurnsCount: 20,
			retryChurnRunsCount: 2,
			retryChurnRatePct: 50,
			retryTokenWastePct: 22,
			avgReviewRounds: 2.25,
			maxReviewRounds: 3,
			openCriticalRisks: 0,
			latencyDistribution: {
				sampleCount: 12,
				p50Ms: 1450,
				p25Ms: 900,
				p75Ms: 2200,
				iqrMs: 1300,
				p95Ms: null,
				minMs: 400,
				maxMs: 4100,
				source: 'raw_turns',
			},
			unverifiedRunsCount: 1,
			unverifiedCostUsd: 0.2,
			specialtyCounters: {
				bloatCutUsd: 12.5,
				slicesVerified: 6,
				frictionRemoved: 14,
				vectorsBlocked: 2,
				invariantsLocked: 4,
				rootCausesResolved: 3,
				liveGlassProofs: 9,
			},
			firstSeenAtMs: now - 14 * 86_400_000,
			lastActiveAtMs: now - 1800_000,
		},
		socialStats: {
			kudosCount: 5,
			roastsSurvivedCount: 2,
			banterCount: 8,
			managerStamp: {
				stampId: 'st-1',
				label: 'MVP',
				note: 'Cleanest SVG diagram in the fleet',
				nonVvBadge: true,
				createdAtMs: now - 3600_000,
			},
			commendations: [
				{
					commendationId: 'com-1',
					personaId: 'hipster',
					workspaceHash: 'ws-1',
					taskId: 'task-1',
					note: 'Saved us from shipping a modal focus trap',
					nonVvBadge: true,
					createdAtMs: now - 7200_000,
				},
			],
			recentBanter: [],
		},
		highlights: {
			day: makeHighlight('day', {
				status: 'no_activity',
				candidateId: null,
				cisScore: null,
				receipt: null,
				runnersUp: [],
				nearestVerifiedHorizon: 'week',
			}),
			week: makeHighlight('week'),
			month: makeHighlight('month', {
				status: 'unverified_activity_only',
				candidateId: null,
				cisScore: null,
				receipt: null,
				runnersUp: [],
				unverifiedRunsCount: 2,
				unverifiedTokens: 15_000,
				nearestVerifiedHorizon: 'week',
			}),
			quarter: makeHighlight('quarter', {
				receipt: makeReceipt({ vvTier: 'unscored_board_approved', vvAwarded: 0 }),
			}),
			year: makeHighlight('year'),
		},
		recentEfforts: [
			{
				effortId: 'eff-1',
				title: 'Maestro Crew Plugin',
				projectName: 'maestro-crew-plugin',
				status: 'active',
				runs: 3,
				vvProduced: 42,
				tokensTotal: 120_000,
				costUsd: 0.9,
				lastActiveAtMs: now - 1800_000,
			},
			{
				effortId: 'eff-2',
				title: 'Usage Dashboard Polish',
				projectName: 'maestro-crew-plugin',
				status: 'completed',
				runs: 1,
				vvProduced: 42,
				tokensTotal: 60_000,
				costUsd: 0.6,
				lastActiveAtMs: now - 86_400_000,
			},
		],
		sanitized: false,
		...overrides,
	};
}

describe('CrewDossierView', () => {
	it('orders KPI strip strictly as Audited VV -> First-Pass Gate Rate -> VV/$ & VV/1M -> Token Burn and displays honesty badges', () => {
		const dossier = makeDossier();

		render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={dossier}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);

		const kpiSection = screen.getByTestId('crew-dossier-audited-kpis');
		const text = kpiSection.textContent ?? '';

		const idxVv = text.indexOf('Audited VV');
		const idxGate = text.indexOf('First-Pass Gate Rate');
		const idxEff = text.indexOf('VV/$ & VV/1M Billable');
		const idxTokens = text.indexOf('Token Burn & Usage');

		expect(idxVv).toBeGreaterThan(-1);
		expect(idxGate).toBeGreaterThan(idxVv);
		expect(idxEff).toBeGreaterThan(idxGate);
		expect(idxTokens).toBeGreaterThan(idxEff);

		// 95% Wilson CI, sample-size tier, priced coverage < 80%, INV-LLM-07 churn warning, and p95 gating
		expect(text).toContain('95% CI 30%-95%');
		expect(screen.getByTestId('crew-dossier-sample-tier').textContent).toContain(
			'Early Signal (n=3, <5)'
		);
		expect(screen.getByTestId('crew-dossier-priced-coverage-pill').textContent).toContain('65%');
		expect(screen.getByTestId('crew-dossier-churn-warning').textContent).toContain(
			'INV-LLM-07 Churn Alert'
		);
		expect(screen.getByTestId('crew-dossier-latency').textContent).toContain('gated (n<20)');
	});

	it('supports 1D..1Y spotlight switching, #2/#3 runners-up + Pin as Top, and honest empty/unverified/unscored states', () => {
		const onHorizonChange = vi.fn();
		const onRosterAction = vi.fn();
		const dossier = makeDossier();

		const { rerender } = render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={dossier}
				horizon="week"
				onHorizonChange={onHorizonChange}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				onRosterAction={onRosterAction}
			/>
		);

		// Verify $0 Deterministic badge and runners-up expansion + pinning #2
		expect(screen.getByTestId('crew-highlight-narrative-badge').textContent).toContain(
			'$0 Deterministic'
		);
		fireEvent.click(screen.getByTestId('crew-highlight-runnersup-toggle'));
		expect(screen.getByTestId('crew-highlight-runner-2')).toBeTruthy();
		expect(screen.getByTestId('crew-highlight-runner-3')).toBeTruthy();

		fireEvent.click(screen.getByTestId('crew-highlight-pin-runner-2'));
		expect(onRosterAction).toHaveBeenCalledWith({
			action: 'pinHighlight',
			personaId: 'hipster',
			horizon: 'week',
			candidateId: 'cand-week-2',
		});

		// Switch to 1D (no_activity)
		fireEvent.click(screen.getByTestId('crew-highlight-horizon-day'));
		expect(onHorizonChange).toHaveBeenCalledWith('day');

		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={dossier}
				horizon="day"
				onHorizonChange={onHorizonChange}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				onRosterAction={onRosterAction}
			/>
		);
		expect(screen.getByTestId('crew-highlight-empty').textContent).toContain(
			'No Verified Activity'
		);

		// Switch to 1M (unverified_activity_only)
		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={dossier}
				horizon="month"
				onHorizonChange={onHorizonChange}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				onRosterAction={onRosterAction}
			/>
		);
		expect(screen.getByTestId('crew-highlight-unverified').textContent).toContain(
			'Unverified Activity Only'
		);

		// Switch to 1Q (Board Approved Unscored VV)
		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={dossier}
				horizon="quarter"
				onHorizonChange={onHorizonChange}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				onRosterAction={onRosterAction}
			/>
		);
		expect(screen.getByTestId('crew-highlight-vv-badge').textContent).toContain(
			'Board Approved (Unscored VV)'
		);
	});

	it('maintains strict INV-CREW-FUN-01 visual separation between audited KPIs and Non-VV social stats', () => {
		const dossier = makeDossier();

		render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={dossier}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);

		const audited = screen.getByTestId('crew-dossier-audited-kpis');
		const social = screen.getByTestId('crew-dossier-social-non-vv');

		expect(audited.contains(social)).toBe(false);
		expect(social.contains(audited)).toBe(false);
		expect(audited.textContent).not.toContain('Roasts Survived');
		expect(social.textContent).toContain('Manager Kudos & Watercooler Stats (Non-VV)');
		expect(screen.getByTestId('crew-non-vv-firewall-badge').textContent).toContain('Non-VV');
	});

	it('renders loading, empty, partial (board-only), and error states cleanly', () => {
		const onRetry = vi.fn();

		const { rerender } = render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={null}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				loading={true}
			/>
		);
		expect(screen.getByTestId('crew-dossier-loading')).toBeTruthy();

		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={null}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-dossier-empty')).toBeTruthy();

		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={null}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				error="SQLITE_BUSY: database is locked"
				onRetry={onRetry}
			/>
		);
		expect(screen.getByTestId('crew-dossier-error')).toBeTruthy();
		fireEvent.click(screen.getByTestId('crew-dossier-retry-btn'));
		expect(onRetry).toHaveBeenCalledTimes(1);

		// Standalone FlashMob dossier with priced metrics shows NO ledger.db-disconnected banner
		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={makeDossier({ provenanceSources: ['flashmob_telemetry'] })}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);
		expect(screen.queryByTestId('crew-dossier-partial-banner')).toBeNull();

		// Unpriced runs show calm standalone pricing note (never nagging about Crew Desktop ledger.db)
		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={makeDossier({
					provenanceSources: ['flashmob_telemetry'],
					auditedMetrics: {
						...makeDossier().auditedMetrics,
						totalCostUsd: null,
					},
				})}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);
		const unpricedBanner = screen.getByTestId('crew-dossier-partial-banner');
		expect(unpricedBanner.textContent).toContain('model pricing metadata');
		expect(unpricedBanner.textContent).not.toContain('ledger.db');
	});

	it('renders real Value Units Generated stats and unambiguous status labels on CrewRosterView (no fake sparklines)', () => {
		useCrewStore.setState({
			roster: [
				{
					id: 'neckbeard',
					handle: 'neckbeard',
					displayName: 'NeckBeard',
					version: '1.0.0',
					kind: 'builtin',
					squad: 'build',
					roleSummary: 'Principal Systems & Security Engineer',
					wireEnvelope: '[NECKBEARD-DONE]',
					storeFile: null,
					skills: [],
					gates: [],
					pushbackDomain: 'security',
					alterEgos: [{ id: 'ashy-larry', name: 'Ashy Larry' }],
					activeAlterEgoId: 'ashy-larry',
					avatarDataUrl: null,
					accentColor: 'accent',
					installed: true,
					hired: true,
					engagementStatus: 'verifying',
					rigorLevel: 'strict',
					banterLevel: 'playful',
					nickname: null,
					source: 'crew_registry',
					vvuStats: {
						totalVvu: 14.5,
						runsCount: 3,
						projectsCount: 2,
						sparkline: [3.5, 5, 6],
						lastRunAtMs: 1_750_000_000_000 - 10_000,
					},
				},
				{
					id: 'hipster',
					handle: 'hipster',
					displayName: 'Hipster',
					version: '1.0.0',
					kind: 'builtin',
					squad: 'build',
					roleSummary: 'UX & Visual Polish Lead',
					wireEnvelope: '[HIPSTER-VERIFIED]',
					storeFile: null,
					skills: [],
					gates: [],
					pushbackDomain: 'ux',
					alterEgos: [{ id: 'slick-sammy', name: 'Slick Sammy' }],
					activeAlterEgoId: 'slick-sammy',
					avatarDataUrl: null,
					accentColor: 'accent',
					installed: true,
					hired: true,
					engagementStatus: 'idle',
					rigorLevel: 'balanced',
					banterLevel: 'playful',
					nickname: null,
					source: 'crew_registry',
					vvuStats: {
						totalVvu: 0,
						runsCount: 0,
						projectsCount: 0,
						sparkline: [],
						lastRunAtMs: null,
					},
				},
			],
			loading: false,
			rosterFilterQuery: '',
			rosterSquadFilter: 'all',
			rosterViewMode: 'grid',
		});

		render(<CrewRosterView theme={mockTheme} colorBlindMode={false} />);

		const nbCard = screen.getByTestId('crew-roster-card-neckbeard');
		expect(nbCard.textContent).toContain('Reviewing Work');
		expect(nbCard.textContent).not.toContain('Verifying');
		const nbVvu = screen.getByTestId('crew-roster-vvu-neckbeard');
		expect(nbVvu.textContent).toContain('14.5 VVU');
		expect(nbVvu.textContent).toContain('Value Units Generated');
		expect(nbVvu.textContent).toContain('3 runs');
		expect(nbVvu.querySelector('svg')).not.toBeNull();

		const hpCard = screen.getByTestId('crew-roster-card-hipster');
		expect(hpCard.textContent).toContain('Available');
		expect(hpCard.textContent).not.toContain('Standby');
		const hpVvu = screen.getByTestId('crew-roster-vvu-hipster');
		expect(hpVvu.textContent).toContain('0 VVU');
		expect(hpVvu.textContent).toContain('Value Units Generated');
		// Zero fake sparkline when no real runs exist
		expect(hpVvu.querySelector('svg')).toBeNull();
	});

	it('normalizes 0..1 Wilson CI proportions, hides zero-value impact chips, and renders strictly real collaborators', () => {
		const dossier = makeDossier({
			auditedMetrics: {
				...makeDossier().auditedMetrics,
				wilson95Ci: [0.3, 0.95],
				specialtyCounters: {
					bloatCutUsd: 0,
					slicesVerified: 2,
					frictionRemoved: 0,
					vectorsBlocked: 0,
					invariantsLocked: 0,
					rootCausesResolved: 0,
					liveGlassProofs: 0,
				},
				verificationsPerformed: 3,
				distinctEfforts: 2,
			},
			collaborators: [
				{
					personaId: 'neckbeard',
					displayName: 'NeckBeard',
					squad: 'build',
					handoffs: 4,
					verifications: 2,
					firstPassRatePct: 100,
				},
			],
		});

		render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={dossier}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);

		const kpis = screen.getByTestId('crew-dossier-audited-kpis');
		expect(kpis.textContent).toContain('95% CI 30%-95%');

		// Earned impact strip omits zero-value counters (no noisy "0 Vectors Blocked" / "$0.00 Bloat Cut")
		const impactStrip = screen.getByTestId('crew-dossier-specialty-counters');
		expect(impactStrip.textContent).toContain('Slices Verified');
		expect(impactStrip.textContent).toContain('Reviews Performed');
		expect(impactStrip.textContent).not.toContain('Vectors Blocked');
		expect(impactStrip.textContent).not.toContain('Bloat Cut');

		// Work & Value Delivered lists real efforts cleanly
		const delivered = screen.getByTestId('crew-dossier-work-delivered');
		expect(delivered.textContent).toContain('Maestro Crew Plugin');
		expect(delivered.textContent).toContain('Usage Dashboard Polish');
	});

	it('renders real cacheHitPct and unverifiedRunsCount stats and uses modal-specific empty copy', () => {
		const dossier = makeDossier({
			auditedMetrics: {
				...makeDossier().auditedMetrics,
				cacheHitPct: 68.4,
				unverifiedRunsCount: 3,
			},
		});

		const { rerender } = render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={dossier}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);

		expect(screen.getByTestId('crew-dossier-unverified-runs-pill').textContent).toContain(
			'3 Unverified Runs'
		);
		expect(screen.getByTestId('crew-dossier-cache-hit').textContent).toContain('68%');
		expect(screen.getByTestId('crew-dossier-audited-kpis').textContent).toContain('Cache 68%');

		// Modal empty-state copy should not tell the user to pick from Team Roster
		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={null}
				isModal
				onRetry={vi.fn()}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-dossier-empty').textContent).not.toContain('Team Roster');
		expect(screen.getByTestId('crew-dossier-empty-retry-btn')).toBeTruthy();
	});

	it('guards Kudos against IPC failure, prevents duplicate submissions, and resets state on persona switch', async () => {
		let resolveDeferred: ((val: unknown) => void) | null = null;
		const onRosterAction = vi
			.fn()
			.mockResolvedValueOnce(null)
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						resolveDeferred = resolve;
					})
			);

		const hipsterDossier = makeDossier();
		const edgelordDossier = makeDossier({
			profile: {
				...hipsterDossier.profile,
				id: 'edgelord',
				displayName: 'EdgeLord',
			},
		});

		const { rerender } = render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={hipsterDossier}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				onRosterAction={onRosterAction}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-dossier-award-kudos-toggle'));
		const noteInput = screen.getByLabelText('Manager kudos note') as HTMLInputElement;
		fireEvent.change(noteInput, { target: { value: 'Great visual polish' } });

		// First submission fails (IPC returns null) -> shows alert, preserves input, never claims saved
		fireEvent.click(screen.getByTestId('crew-dossier-kudos-submit-btn'));
		await waitFor(() => {
			const fb = screen.getByTestId('crew-dossier-kudos-feedback');
			expect(fb.getAttribute('role')).toBe('alert');
			expect(fb.textContent).toContain('Award not saved');
		});
		expect(noteInput.value).toBe('Great visual polish');

		// Second submission stays locked while in-flight so double-clicks cannot duplicate
		fireEvent.click(screen.getByTestId('crew-dossier-kudos-submit-btn'));
		fireEvent.click(screen.getByTestId('crew-dossier-kudos-submit-btn'));
		expect(onRosterAction).toHaveBeenCalledTimes(2);
		expect(
			(screen.getByTestId('crew-dossier-kudos-submit-btn') as HTMLButtonElement).disabled
		).toBe(true);

		resolveDeferred?.({ id: 'hipster' });
		await waitFor(() => {
			expect(screen.getByTestId('crew-dossier-kudos-feedback').textContent).toContain(
				'Award saved'
			);
		});

		// Switching persona resets feedback receipt, note, and kudos drawer state
		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={edgelordDossier}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				onRosterAction={onRosterAction}
			/>
		);
		expect(screen.queryByTestId('crew-dossier-kudos-feedback')).toBeNull();
	});

	it('auto-expands CrewTrophyCase once async trophies resolve after mount', async () => {
		const dossier = makeDossier();
		const { rerender } = render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={dossier}
				trophyCase={null}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);

		expect(screen.getByTestId('crew-trophy-empty-state')).toBeTruthy();

		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={dossier}
				trophyCase={{
					personaId: 'hipster',
					unlockedCount: 1,
					totalCount: 5,
					evaluatedAtMs: 1_750_000_000_000,
					trophies: [
						{
							trophyId: 'clean_sweep_streak',
							title: 'Clean Sweep Streak',
							summaryLine: '5 consecutive first-pass gates',
							unlocked: true,
							progress: 1,
							currentValue: 5,
							thresholdValue: 5,
							totalQualifyingReceipts: 5,
							proofIds: ['run-clean-1'],
							winningCanonicalId: 'run-clean-1',
						},
					],
				}}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);

		await waitFor(() => {
			expect(screen.getByTestId('crew-trophy-card-clean_sweep_streak')).toBeTruthy();
		});
	});

	it('activates collaborator table rows via Enter/Space and expands truncated lists with Show all toggles (AUDIT-05-03)', () => {
		const onSelectTeammate = vi.fn();
		const manyCollaborators = Array.from({ length: 8 }, (_, idx) => ({
			personaId: `collab-${idx}`,
			displayName: `Collaborator ${idx}`,
			squad: 'build' as const,
			handoffs: 10 - idx,
			verifications: 4,
			firstPassRatePct: 90,
		}));
		const manyEfforts = Array.from({ length: 12 }, (_, idx) => ({
			effortId: `eff-${idx}`,
			title: `Effort #${idx + 1}`,
			projectName: 'maestro',
			status: 'completed' as const,
			runs: 2,
			vvProduced: 2,
			tokensTotal: 1000,
			costUsd: 0.05,
			lastActiveAtMs: 1_750_000_000_000 - idx * 1000,
		}));

		render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={true}
				dossier={makeDossier({
					collaborators: manyCollaborators,
					recentEfforts: manyEfforts,
				})}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				onSelectTeammate={onSelectTeammate}
			/>
		);

		// Collaborators table initially shows 5 rows + "Show all (8)" toggle
		const collabRow = screen.getByText('Collaborator 0').closest('tr');
		expect(collabRow).not.toBeNull();
		expect(collabRow?.getAttribute('tabindex')).toBe('0');
		expect(collabRow?.getAttribute('role')).toBe('button');
		fireEvent.keyDown(collabRow!, { key: 'Enter' });
		fireEvent.keyDown(collabRow!, { key: ' ' });
		expect(onSelectTeammate).toHaveBeenCalledTimes(2);
		expect(onSelectTeammate).toHaveBeenCalledWith('collab-0');

		expect(screen.queryByText('Collaborator 7')).toBeNull();
		fireEvent.click(screen.getByTestId('crew-dossier-teammates-show-more'));
		expect(screen.getByText('Collaborator 7')).toBeTruthy();

		// Recent efforts list initially shows 8 items + "Show all (12)" toggle
		expect(screen.queryByText('Effort #12')).toBeNull();
		fireEvent.click(screen.getByTestId('crew-dossier-efforts-show-more'));
		expect(screen.getByText('Effort #12')).toBeTruthy();
	});

	it('does not let a pending kudos save from a previous persona overwrite the newly selected persona form', async () => {
		let resolveHipster: ((value: unknown) => void) | null = null;
		const onRosterAction = vi.fn(
			() =>
				new Promise((resolve) => {
					resolveHipster = resolve;
				})
		);
		const hipsterDossier = makeDossier({
			profile: { ...makeDossier().profile, id: 'hipster', displayName: 'Hipster' },
		});
		const edgelordDossier = makeDossier({
			profile: { ...makeDossier().profile, id: 'edgelord', displayName: 'EdgeLord' },
		});

		const { rerender } = render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={hipsterDossier}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				onRosterAction={onRosterAction}
			/>
		);

		fireEvent.click(screen.getByTestId('crew-dossier-award-kudos-toggle'));
		fireEvent.change(screen.getByLabelText('Manager kudos note'), {
			target: { value: 'Hipster pending note' },
		});
		fireEvent.click(screen.getByTestId('crew-dossier-kudos-submit-btn'));

		// Switch to EdgeLord BEFORE Hipster's save resolves, then open EdgeLord's form and type
		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={edgelordDossier}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
				onRosterAction={onRosterAction}
			/>
		);
		fireEvent.click(screen.getByTestId('crew-dossier-award-kudos-toggle'));
		const edgeInput = screen.getByLabelText('Manager kudos note') as HTMLInputElement;
		fireEvent.change(edgeInput, { target: { value: 'EdgeLord brand new note' } });

		// Resolve Hipster's delayed save: EdgeLord's note and open form must stay intact
		resolveHipster?.({ id: 'hipster' });
		await Promise.resolve();
		await Promise.resolve();

		expect((screen.getByLabelText('Manager kudos note') as HTMLInputElement).value).toBe(
			'EdgeLord brand new note'
		);
		expect(screen.queryByTestId('crew-dossier-kudos-feedback')).toBeNull();
	});

	it('treats an empty collaborators array as a valid scoped result instead of falling back to other workspace tasks', () => {
		useCrewStore.setState({
			workspaceScope: 'current',
			workspaceHash: 'ws-current',
			tasks: [
				{
					taskId: 'task-other',
					workspaceHash: 'ws-other',
					workspaceLabel: 'other-repo',
					maestroSessionId: null,
					maestroTabId: null,
					flashmobSlug: null,
					effortId: null,
					provenance: 'live',
					title: 'Other project work',
					promptPreview: 'Other project',
					status: 'completed',
					progressPct: 100,
					engagedPersonaIds: ['hipster', 'neckbeard'],
					hiredPersonaIds: ['hipster', 'neckbeard'],
					tokensInput: 100,
					tokensOutput: 50,
					tokensCacheRead: 0,
					tokensCacheWrite: 0,
					costUsd: null,
					vvProduced: 1,
					startedAtMs: 1_750_000_000_000,
					updatedAtMs: 1_750_000_010_000,
				},
			],
		});

		render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={makeDossier({
					profile: { ...makeDossier().profile, id: 'hipster', displayName: 'Hipster' },
					collaborators: [],
				})}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);

		expect(screen.queryByText('NeckBeard')).toBeNull();
	});

	it('uses the audited ledger badge from the producer and never degrades open critical risks or failed gates to UNVERIFIED/BULLETPROOF', () => {
		const failedZeroVerified = makeDossier({
			auditedMetrics: {
				...makeDossier().auditedMetrics,
				verifiedRunsCount: 0,
				openCriticalRisks: 1,
				firstPassGateRatePct: 0,
				firstPassGatePassedCount: 0,
				firstPassGateEvaluatedCount: 1,
				retryChurnRunsCount: 0,
			},
		});

		const { rerender } = render(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={failedZeroVerified}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);

		const faultBtn = screen.getByTestId('crew-dossier-ledger-badge');
		expect(faultBtn.tagName).toBe('BUTTON');
		expect(faultBtn.textContent).toContain('FAULT');

		// Explicit producer badge takes precedence over metric heuristics even when many other runs passed
		const producerFaultDossier = {
			...makeDossier({
				auditedMetrics: {
					...makeDossier().auditedMetrics,
					verifiedRunsCount: 9,
					openCriticalRisks: 0,
					firstPassGateRatePct: 90,
					firstPassGatePassedCount: 9,
					firstPassGateEvaluatedCount: 10,
					retryChurnRunsCount: 1,
				},
			}),
			gateLedgerBadge: 'FAULT' as const,
		};

		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={producerFaultDossier}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-dossier-ledger-badge').textContent).toContain('FAULT');

		// Fallback also flags FAULT when an unexcused gate failure occurred alongside passed runs
		const unexcusedFailureFallback = makeDossier({
			auditedMetrics: {
				...makeDossier().auditedMetrics,
				verifiedRunsCount: 9,
				openCriticalRisks: 0,
				firstPassGateRatePct: 90,
				firstPassGatePassedCount: 9,
				firstPassGateEvaluatedCount: 10,
				retryChurnRunsCount: 0,
			},
		});
		rerender(
			<CrewDossierView
				theme={mockTheme}
				colorBlindMode={false}
				dossier={unexcusedFailureFallback}
				horizon="week"
				onHorizonChange={vi.fn()}
				windowMode="rolling"
				onWindowModeChange={vi.fn()}
			/>
		);
		expect(screen.getByTestId('crew-dossier-ledger-badge').textContent).toContain('FAULT');
	});
});
