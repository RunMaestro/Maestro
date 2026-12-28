/**
 * the Grok qualification harness's spend admission, driven with a
 * fake budget provider (`liveConfig`), a fixed clock and no provider process.
 *
 * Every test removes or bypasses one precondition or accounting guard and
 * asserts the case is refused or the charge stays visible. A paid case may
 * only ever reach an executor after a worst-case reservation (or a covering
 * provider cap) is held on the one shared run ledger; request and token
 * bounds alone never pass the dollar gate, an unknown cost stays unknown and
 * an uncertain charge is never refunded, read as zero, or retried.
 *
 * The suite also drives the paid executor against the same shared
 * ledger: an earlier uncertain effect or an already-run leg is never re-sent,
 * and a run budget or turn limit exhausted by an earlier case refuses the
 * reservation, each with the child_process entry points spied and a pinned
 * stand-in that would leave a marker if it were ever started.
 *
 * The suite also covers the discovery, identity and SSH legs on the same ledger: a discovery leg
 * never reserves or charges, and an E07 leg with no selected effort or an SSH
 * leg whose remote does not resolve refuses before any reservation.
 *
 * an E08 resource leg whose isolation does not declare its
 * resources synthetic-owned refuses before any write, spawn or reservation.
 *
 * an E04 compaction leg draws its compaction and its
 * one retry each as its own kind on the shared reservation, every call a turn
 * drew is on the ledger, a second refusal sends nothing more, and a reservation
 * that cannot cover the compaction refuses it unsent rather than uncounted.
 *
 * the E09 utility legs on the same ledger: the
 * wizard retry is drawn once as a retry before its spawn, a resend answered
 * malformed again draws no second retry, and a utility turn that times out
 * keeps its charge uncertain and refuses every later utility turn.
 *
 * the E09 Auto Run workflow legs on the same
 * ledger: each leg holds a workflow reservation of its own whose turns are
 * the leg allowance, every workflow turn draws its whole per-turn allowance
 * (the retry included) before its child starts, and a run turn limit the
 * earlier legs exhausted refuses the next leg unsent and uncounted.
 *
 * the E06 accounting legs on the same ledger:
 * each holds an accounting reservation of its own, every turn is counted
 * before its child, the retried send draws one retry beyond its allowance,
 * a fixture fault counts a turn but never starts the pinned binary, the lost
 * transport hold stays uncertain and unrefundable, an unknown charge settles
 * nothing, the consumers reserve nothing, and a run turn limit
 * the earlier legs exhausted refuses the next leg unsent and uncounted.
 *
 * the E10 negative policy legs on the same
 * ledger: each turn-bearing leg holds one policy reservation of its own,
 * counted before its child and settled once; approval, refusal and
 * authority legs hold none; a second run on the same ledger reserves and
 * starts nothing; flags off reserve nothing; and a run turn limit the
 * earlier legs exhausted refuses the next leg unsent and uncounted.
 *
 * the E11 cross-provider legs on the same
 * ledger: each leg holds one `translation:<direction>:<leg>` reservation
 * billed to its destination on its own endpoint and model, a resuming leg
 * is counted before its child and a turnless fault leg releases its turn;
 * an open reservation refuses its leg and the chain after it; a second run
 * on the same ledger reserves and starts nothing; flags off reserve
 * nothing; and a run turn limit the earlier legs exhausted refuses the
 * next leg unsent and uncounted.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import {
	CROSS_PROVIDER_LEGS_OWNER,
	CROSS_PROVIDER_PREFLIGHT_OWNER,
	HARNESS_CEILINGS,
	RUNS_ROOT,
	admitCase,
	createBudgetLedger,
	createCaseLifetime,
	crossProviderLegSchedule,
	executeDiscoveryCase,
	expandCases,
	markUncertainEffect,
	paidCallsPerTurn,
	planCaseReservation,
	preflightCase,
	preflightCrossProvider,
	recordBillableCall,
	recordUserTurn,
	releaseReservation,
	reserveSpend,
	reserveTranslationLeg,
	settleReservation,
	translationLegName,
	type BudgetLedger,
	type QualificationCase,
	type QualificationConfig,
	type ReservationRequest,
} from '../../../scripts/grok-qualification/harness';
import {
	CROSS_PROVIDER_DIRECTIONS,
	POLICY_LEGS,
} from '../../../scripts/grok-qualification/paid-fixtures';
import {
	CALL_KINDS,
	QUAL_ENDPOINT as ENDPOINT,
	QUAL_NOW as NOW,
	QUAL_PEER_MODEL as PEER_MODEL,
	QUAL_PRICED_MODEL as PRICED,
	QUAL_WORKSPACE as WORKSPACE,
	assertNoSpawns,
	buildAccountingStandInScript,
	buildCrossProviderStandInScripts,
	buildPolicyStandInScript,
	buildStandInGrokScript,
	buildUtilityStandInScript,
	buildWorkflowStandInScript,
	cleanupStandInWorkspace,
	createCrossProviderConfig,
	createHarnessCapabilities,
	createQualificationConfig as liveConfig,
	createRunScopedConfig,
	createStandInPaths,
	createSyntheticFamily,
	createTestLedger,
	findSyntheticCase,
	qualAt as at,
	reasonIds as ids,
	resetDirs,
	runPaidCaseForTest,
	setupStandInWorkspace,
	sumCallKind as sum,
	withSpawnSpy,
	writeExecutableStandIn,
} from './grok-qualification-test-helpers';

/** Pass-through spies on every child_process entry point, so a test can prove none ran. */
const spawnSpies = vi.hoisted(() => [] as Array<ReturnType<typeof vi.fn>>);
vi.mock('node:child_process', async (importOriginal) => {
	const { createChildProcessSpyFactory } = await import('./grok-qualification-test-helpers');
	return createChildProcessSpyFactory(spawnSpies, vi.fn)(importOriginal as never);
});
vi.mock('child_process', async (importOriginal) => {
	const { createChildProcessSpyFactory } = await import('./grok-qualification-test-helpers');
	return createChildProcessSpyFactory(spawnSpies, vi.fn)(importOriginal as never);
});
/** A Grok compaction command for the session-leg block (production has none); null is production. */
const compactTamper = vi.hoisted(() => ({ command: null as string | null }));
vi.mock('../../../src/shared/contextCompaction', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../../../src/shared/contextCompaction')>();
	const { createContextCompactionMock } = await import('./grok-qualification-test-helpers');
	return createContextCompactionMock(actual, () => compactTamper.command);
});

/**
 * A model the canonical price table does not know, by key, alias or family
 * (every `grok-*` id now prices off the Grok line): its cost is unknown, never
 * the default tier.
 */
const UNPRICED = 'mistral-large-3';

const FAMILIES = ['E03', 'E05', 'E11'].map((id) =>
	createSyntheticFamily(id, 'grok-harness-admission-tests')
);
const ALL = expandCases(FAMILIES);
const caseOf = (id: string): QualificationCase => {
	const c = ALL.find((x) => x.caseId === id);
	if (!c) throw new Error(`no case ${id}`);
	return c;
};
const E03 = caseOf('E03:acp-stdio:local');
const E05 = caseOf('E05:native-headless:local');
const E11 = caseOf('E11:acp-stdio:local');

/** Every harness capability on, so only the guard under test can refuse. */
const ALL_CAPS = createHarnessCapabilities();

function ledgerFor(config: QualificationConfig, ...authorized: QualificationCase[]): BudgetLedger {
	return createTestLedger(createBudgetLedger, config, authorized);
}
const syntheticCase = (familyId: string, caseId: string, ownerTask: string) =>
	findSyntheticCase(expandCases, familyId, caseId, ownerTask);

function request(
	c: QualificationCase,
	config: QualificationConfig,
	patch: Partial<ReservationRequest> = {}
): ReservationRequest {
	return {
		caseId: c.caseId,
		provider: 'grok',
		account: 'A',
		endpoint: ENDPOINT,
		models: [...config.allowedModels],
		target: c.target,
		plan: planCaseReservation(c, config),
		...patch,
	};
}

function refusal(result: ReturnType<typeof reserveSpend>): string[] {
	if (result.ok) throw new Error('reservation was admitted');
	return ids(result.reasons);
}

function held(result: ReturnType<typeof reserveSpend>) {
	if (!result.ok) throw new Error(`reservation refused: ${ids(result.reasons).join(',')}`);
	return result.reservation;
}

describe('qualification spend admission', () => {
	describe('the control: a fully authorized priced case', () => {
		it('plans a known worst case from every billable call kind and holds it', () => {
			const config = liveConfig();
			expect(admitCase(E03, config, [], ALL_CAPS, NOW)).toEqual([]);
			const plan = planCaseReservation(E03, config);
			expect(plan.reasons).toEqual([]);
			// 2 rounds + 1 child + 1 retry per turn, 2 turns (the design ceiling).
			expect(plan.callsPerTurn).toBe(4);
			expect(plan.calls).toBe(8);
			expect(plan.costKnown).toBe(true);
			expect(plan.worstCaseUsd).toBeGreaterThan(0);
			expect(plan.holdUsd).toBe(plan.worstCaseUsd);
			const ledger = ledgerFor(config, E03);
			const r = held(reserveSpend(ledger, config, request(E03, config), NOW));
			expect(r.holdUsd).toBe(plan.worstCaseUsd);
			expect(r.callAllowance).toBe(8);
			expect(ledger.reservedUsd).toBe(plan.worstCaseUsd);
		});
	});

	describe('no paid case without its preconditions', () => {
		it('a zero dollar budget refuses admission and the reservation', () => {
			const base = liveConfig().limits;
			const broke = liveConfig({
				limits: { ...base, budgetUsd: 0, perCase: { ...base.perCase, budgetUsd: 0 } },
			});
			const reasons = ids(admitCase(E03, broke, [], ALL_CAPS, NOW));
			expect(reasons).toEqual(
				expect.arrayContaining([
					'live-limits-unset',
					'worst-case-exceeds-case-budget',
					'worst-case-exceeds-run-budget',
				])
			);
			// Even forced onto the authorized list, the ledger holds nothing.
			const ledger = ledgerFor(broke, E03);
			expect(refusal(reserveSpend(ledger, broke, request(E03, broke), NOW))).toEqual(
				expect.arrayContaining([
					'plan-not-admissible',
					'run-budget-exhausted',
					'case-budget-exhausted',
				])
			);
			expect(ledger.reservations).toEqual([]);
		});

		it('all-zero limits plan a zero hold, which is refused rather than read as free', () => {
			const zero = liveConfig({
				limits: {
					budgetUsd: 0,
					maxCalls: 0,
					maxTurns: 0,
					maxWallClockSeconds: 0,
					perCase: { budgetUsd: 0, maxCalls: 0, maxTurns: 0, maxWallClockSeconds: 0 },
					cleanupSeconds: 5,
				},
			});
			expect(ids(admitCase(E03, zero, [], ALL_CAPS, NOW))).toContain('live-limits-unset');
			expect(planCaseReservation(E03, zero).holdUsd).toBe(0);
			const refused = refusal(reserveSpend(ledgerFor(zero, E03), zero, request(E03, zero), NOW));
			expect(refused).toEqual(
				expect.arrayContaining(['reservation-hold-not-positive', 'run-deadline-passed'])
			);
		});

		it('missing or expired authorization and a missing credential refuse', () => {
			const noAuth = liveConfig({ authorizationReference: null });
			expect(ids(admitCase(E03, noAuth, [], ALL_CAPS, NOW))).toContain('live-authorization-absent');
			expect(
				refusal(reserveSpend(ledgerFor(noAuth, E03), noAuth, request(E03, noAuth), NOW))
			).toContain('live-authorization-absent');

			const expired = liveConfig({ expiresAt: at(-1).toISOString() });
			expect(ids(admitCase(E03, expired, [], ALL_CAPS, NOW))).toContain(
				'live-authorization-expired'
			);
			expect(
				refusal(reserveSpend(ledgerFor(expired, E03), expired, request(E03, expired), NOW))
			).toContain('live-authorization-expired');

			const noCredential = liveConfig({ credentialReferences: [] });
			expect(ids(admitCase(E03, noCredential, [], ALL_CAPS, NOW))).toContain(
				'credential-reference-absent'
			);
			expect(
				refusal(
					reserveSpend(ledgerFor(noCredential, E03), noCredential, request(E03, noCredential), NOW)
				)
			).toContain('credential-reference-absent');
		});

		it('a case the run did not admit cannot reserve', () => {
			const config = liveConfig();
			const ledger = ledgerFor(config);
			expect(refusal(reserveSpend(ledger, config, request(E03, config), NOW))).toContain(
				'case-not-admitted'
			);
			expect(ledger.reservations).toEqual([]);
		});

		it('a plan for another case, an unapproved endpoint, model or SSH host is refused, never widened', () => {
			const config = liveConfig();
			const ledger = ledgerFor(config, E03);
			const wrongPlan = { ...request(E03, config), plan: planCaseReservation(E05, config) };
			expect(refusal(reserveSpend(ledger, config, wrongPlan, NOW))).toContain('plan-case-mismatch');
			expect(
				refusal(
					reserveSpend(
						ledger,
						config,
						request(E03, config, { endpoint: 'https://evil.example' }),
						NOW
					)
				)
			).toContain('endpoint-not-approved');
			expect(
				refusal(reserveSpend(ledger, config, request(E03, config, { models: [UNPRICED] }), NOW))
			).toContain('model-not-authorized');
			const ssh = caseOf('E03:acp-stdio:ssh');
			ledger.authorizedCaseIds.push(ssh.caseId);
			expect(
				refusal(
					reserveSpend(ledger, config, request(ssh, config, { sshTarget: 'other-host' }), NOW)
				)
			).toContain('ssh-target-unapproved');
			expect(ledger.reservations).toEqual([]);
		});
	});

	describe('the dollar gate', () => {
		it('request and token bounds alone, with no spend guarantee, never pass', () => {
			const config = liveConfig({ spendGuarantee: null });
			const plan = planCaseReservation(E03, config);
			// The bounds price out, but nothing guarantees them.
			expect(plan.calls).toBe(8);
			expect(plan.worstCaseUsd).toBeGreaterThan(0);
			expect(plan.guarantee).toBeNull();
			expect(plan.holdUsd).toBe(0);
			expect(ids(admitCase(E03, config, [], ALL_CAPS, NOW))).toContain('spend-guarantee-absent');
			expect(
				refusal(reserveSpend(ledgerFor(config, E03), config, request(E03, config), NOW))
			).toEqual(
				expect.arrayContaining(['spend-guarantee-absent', 'reservation-hold-not-positive'])
			);
		});

		it('a reservation guarantee with no bounds, or bounds with no output bound, leaves the cost unknown and refuses', () => {
			const undeclared = liveConfig({ spendBounds: null });
			const plan = planCaseReservation(E03, undeclared);
			expect(ids(plan.reasons)).toEqual(
				expect.arrayContaining(['spend-bounds-undeclared', 'worst-case-unknown'])
			);
			expect(plan.worstCaseUsd).toBeNull();
			expect(plan.costKnown).toBe(false);

			const base = liveConfig().spendBounds!;
			const noOutput = liveConfig({
				spendBounds: { ...base, perCall: { ...base.perCall, outputTokens: 0 } },
			});
			expect(ids(planCaseReservation(E03, noOutput).reasons)).toEqual(
				expect.arrayContaining(['spend-bounds-invalid', 'worst-case-unknown'])
			);
		});

		it('an unknown price is refused under a reservation and is never the default tier', () => {
			const config = liveConfig({ allowedModels: [UNPRICED] });
			const plan = planCaseReservation(E03, config);
			expect(plan.models[0]).toMatchObject({
				model: UNPRICED,
				source: 'unknown',
				perCallUsd: null,
			});
			expect(plan.worstCaseUsd).toBeNull();
			const reasons = ids(admitCase(E03, config, [], ALL_CAPS, NOW));
			expect(reasons).toEqual(expect.arrayContaining(['price-unknown', 'worst-case-unknown']));
		});

		it('an unpriced child or side model is refused under a reservation', () => {
			const base = liveConfig().spendBounds!;
			const config = liveConfig({
				spendBounds: {
					...base,
					perTurnCalls: { ...base.perTurnCalls, sideModels: 1 },
					sideModels: [UNPRICED],
				},
			});
			const plan = planCaseReservation(E03, config);
			expect(ids(plan.reasons)).toEqual(
				expect.arrayContaining(['price-unknown', 'worst-case-unknown'])
			);
			expect(plan.callsPerTurn).toBe(5);
		});

		it('an external provider cap admits an unknown price but the cost stays unknown, even settled', () => {
			const config = liveConfig({
				allowedModels: [UNPRICED],
				spendGuarantee: { kind: 'provider-cap', reference: 'cap:synthetic', capUsd: 5 },
			});
			const plan = planCaseReservation(E03, config);
			expect(plan.reasons).toEqual([]);
			expect(plan.costKnown).toBe(false);
			expect(plan.worstCaseUsd).toBeNull();
			// The ledger holds the whole case budget: the cap is never read as the cost.
			expect(plan.holdUsd).toBe(2);
			const ledger = ledgerFor(config, E03);
			const r = held(reserveSpend(ledger, config, request(E03, config), NOW));
			expect(r.costKnown).toBe(false);
			recordUserTurn(ledger, r.id, NOW);
			recordBillableCall(ledger, r.id, { kind: 'model-round', model: UNPRICED }, NOW);
			// No actual cost is available: nothing is refunded and nothing reads zero.
			const settled = settleReservation(
				ledger,
				r.id,
				{ kind: 'settled', actualUsd: null, reason: 'actual cost unavailable' },
				at(1)
			);
			expect(settled.state).toBe('uncertain');
			expect(settled.uncertainUsd).toBe(2);
			expect(settled.settledUsd).toBe(0);
			expect(ledger.uncertainUsd).toBe(2);
			expect(ledger.reservedUsd).toBe(0);
		});

		it('a provider cap larger than the run budget, or not covering every provider, refuses', () => {
			const tooLarge = liveConfig({
				spendGuarantee: { kind: 'provider-cap', reference: 'cap:synthetic', capUsd: 50 },
			});
			expect(ids(planCaseReservation(E03, tooLarge).reasons)).toContain(
				'provider-cap-exceeds-run-budget'
			);
			const grokOnly = liveConfig({
				providers: ['grok', 'claude-code', 'codex'],
				spendGuarantee: { kind: 'provider-cap', reference: 'cap:synthetic', capUsd: 5 },
			});
			const reasons = planCaseReservation(E11, grokOnly).reasons;
			expect(
				reasons.filter((r) => r.id === 'provider-cap-does-not-cover').map((r) => r.detail)
			).toEqual(['claude-code', 'codex']);
		});
	});

	describe('the shared ledger', () => {
		it('concurrent cases see each other: the second waits for the first to settle', () => {
			const config = liveConfig();
			const ledger = ledgerFor(config, E03, E05);
			const first = held(reserveSpend(ledger, config, request(E03, config), NOW));
			expect(HARNESS_CEILINGS.concurrentCases).toBe(1);
			expect(refusal(reserveSpend(ledger, config, request(E05, config), NOW))).toContain(
				'concurrency-limit'
			);
			releaseReservation(ledger, first.id, NOW);
			held(reserveSpend(ledger, config, request(E05, config), NOW));
		});

		it('uncertain charges stay on the run budget and refuse later reservations', () => {
			const config = liveConfig({
				limits: { ...liveConfig().limits, budgetUsd: 0.05 },
			});
			const ledger = ledgerFor(config, E03, E05);
			const first = held(reserveSpend(ledger, config, request(E03, config), NOW));
			settleReservation(ledger, first.id, { kind: 'uncertain', reason: 'disconnect' }, at(1));
			expect(ledger.uncertainUsd).toBe(first.holdUsd);
			expect(refusal(reserveSpend(ledger, config, request(E05, config), at(2)))).toContain(
				'run-budget-exhausted'
			);
		});

		it('there is no reset: a second ledger for the same run throws', () => {
			const config = liveConfig();
			const runId = `gt1-11-09-${randomUUID()}`;
			createBudgetLedger(config, runId, NOW);
			expect(() => createBudgetLedger(config, runId, NOW)).toThrow(/already exists/);
		});

		it('cross-provider legs share the case budget and calls; turns are per leg', () => {
			const config = liveConfig({
				providers: ['grok', 'claude-code', 'codex'],
				credentialReferences: [
					{ provider: 'grok', account: 'A', kind: 'secret-name', name: 'GROK_A' },
					{ provider: 'claude-code', account: 'A', kind: 'secret-name', name: 'CLAUDE_A' },
					{ provider: 'codex', account: 'A', kind: 'secret-name', name: 'CODEX_A' },
				],
				limits: {
					...liveConfig().limits,
					perCase: { budgetUsd: 2, maxCalls: 20, maxTurns: 2, maxWallClockSeconds: 120 },
				},
			});
			const ledger = ledgerFor(config, E11);
			const grok = held(reserveSpend(ledger, config, request(E11, config, { leg: 'grok' }), NOW));
			const claude = held(
				reserveSpend(
					ledger,
					config,
					request(E11, config, { leg: 'claude', provider: 'claude-code' }),
					NOW
				)
			);
			// 8 + 8 calls held; a third leg of 8 overruns the shared per-case 20.
			expect(
				refusal(
					reserveSpend(
						ledger,
						config,
						request(E11, config, { leg: 'codex', provider: 'codex' }),
						NOW
					)
				)
			).toContain('case-calls-exhausted');
			// The same leg again overruns its own turn ceiling.
			expect(
				refusal(reserveSpend(ledger, config, request(E11, config, { leg: 'grok' }), NOW))
			).toContain('case-turns-exhausted');
			expect(ledger.byProvider.grok.reservedUsd).toBe(grok.holdUsd);
			expect(ledger.byProvider['claude-code'].reservedUsd).toBe(claude.holdUsd);
			// Later legs inherit the case deadline from the first hold.
			expect(claude.deadlineAt).toBe(grok.deadlineAt);
		});
	});

	describe('per-call accounting', () => {
		it('children, retries and rounds draw one allowance, before dispatch', () => {
			const config = liveConfig();
			const ledger = ledgerFor(config, E03);
			const r = held(reserveSpend(ledger, config, request(E03, config), NOW));
			recordBillableCall(ledger, r.id, { kind: 'child', model: PRICED }, NOW);
			for (let i = 0; i < 7; i++)
				recordBillableCall(ledger, r.id, { kind: 'model-round', model: PRICED }, NOW);
			expect(r.callsByKind).toMatchObject({ child: 1, 'model-round': 7 });
			expect(() =>
				recordBillableCall(ledger, r.id, { kind: 'model-round', model: PRICED }, NOW)
			).toThrow(/allowance exhausted/);
			expect(() =>
				recordBillableCall(ledger, r.id, { kind: 'side-model', model: UNPRICED }, NOW)
			).toThrow(/not bound/);
			expect(ledger.calls).toBe(8);
		});

		it('an uncertain effect is never retried automatically', () => {
			const config = liveConfig();
			const ledger = ledgerFor(config, E03);
			const r = held(reserveSpend(ledger, config, request(E03, config), NOW));
			recordBillableCall(ledger, r.id, { kind: 'model-round', model: PRICED }, NOW);
			markUncertainEffect(ledger, r.id);
			expect(() => recordBillableCall(ledger, r.id, { kind: 'retry', model: PRICED }, NOW)).toThrow(
				/never retried/
			);
			expect(r.callsByKind.retry).toBe(0);
			// Work that dispatched is settled, never quietly released.
			expect(() => releaseReservation(ledger, r.id, NOW)).toThrow(/must be settled/);
		});

		it('a known actual after an uncertain effect still stays uncertain; partials and overruns are kept', () => {
			const config = liveConfig();
			const ledger = ledgerFor(config, E03, E05);
			const a = held(reserveSpend(ledger, config, request(E03, config), NOW));
			recordBillableCall(ledger, a.id, { kind: 'model-round', model: PRICED }, NOW);
			markUncertainEffect(ledger, a.id);
			const s = settleReservation(
				ledger,
				a.id,
				{ kind: 'settled', actualUsd: 0.001, reason: 'reported after timeout' },
				at(1)
			);
			expect(s.state).toBe('uncertain');
			expect(s.uncertainUsd).toBeCloseTo(a.holdUsd - 0.001, 6);

			const b = held(reserveSpend(ledger, config, request(E05, config), at(2)));
			recordBillableCall(ledger, b.id, { kind: 'model-round', model: PRICED }, at(2));
			const over = settleReservation(
				ledger,
				b.id,
				{ kind: 'settled', actualUsd: b.holdUsd + 1, reason: 'bound was wrong' },
				at(3)
			);
			expect(over.state).toBe('settled');
			expect(over.overrunUsd).toBeCloseTo(1, 6);
			expect(() =>
				settleReservation(ledger, b.id, { kind: 'settled', actualUsd: 0, reason: 'again' }, at(4))
			).toThrow(/is settled/);
		});
	});

	describe('timeouts', () => {
		it('the reservation deadline is the earliest of authorization, case and run deadlines', () => {
			const config = liveConfig();
			const ledger = ledgerFor(config, E03);
			const r = held(reserveSpend(ledger, config, request(E03, config), NOW));
			expect(r.deadlineAt).toBe(at(120).toISOString());
			expect(() =>
				recordBillableCall(ledger, r.id, { kind: 'model-round', model: PRICED }, at(120))
			).toThrow(/deadline/);
			expect(() => recordUserTurn(ledger, r.id, at(121))).toThrow(/deadline/);

			const shortAuth = liveConfig({ expiresAt: at(30).toISOString() });
			const l2 = ledgerFor(shortAuth, E03);
			expect(held(reserveSpend(l2, shortAuth, request(E03, shortAuth), NOW)).deadlineAt).toBe(
				at(30).toISOString()
			);
		});

		it('no reservation once the run deadline has passed', () => {
			const config = liveConfig();
			const ledger = ledgerFor(config, E03);
			expect(refusal(reserveSpend(ledger, config, request(E03, config), at(600)))).toContain(
				'run-deadline-passed'
			);
		});
	});

	describe.skipIf(process.platform === 'win32')('the paid executor on the shared ledger', () => {
		const { REL, ROOT, BIN, OPERATOR_HOME } = createStandInPaths('gt1-11-11p2-spend');
		/** A pinned stand-in that writes a marker if it is ever started; every case below must refuse first. */
		const MARKER = path.join(ROOT, 'started');
		let sha = '';
		const paidConfig = (patch: Partial<QualificationConfig> = {}): QualificationConfig =>
			createRunScopedConfig({
				rel: REL,
				sha,
				patch: {
					credentialReferences: [
						{ provider: 'grok', account: 'A', kind: 'file', path: `${REL}/auth/a.json` },
						{ provider: 'grok', account: 'B', kind: 'file', path: `${REL}/auth/b.json` },
					],
					...patch,
				},
			});
		const execute = async (
			c: QualificationCase,
			config: QualificationConfig,
			ledger: BudgetLedger,
			capabilities = ALL_CAPS
		) =>
			(
				await runPaidCaseForTest(c, config, {
					operatorHome: OPERATOR_HOME,
					ledger,
					validate: false,
					capabilities,
				})
			).legs;
		/** A closed earlier reservation of `c` on the ledger, in the state the case needs. */
		const prior = (
			ledger: BudgetLedger,
			config: QualificationConfig,
			c: QualificationCase,
			close: 'uncertain' | 'settled' | 'turns-settled'
		) => {
			const r = held(reserveSpend(ledger, config, request(c, config), NOW));
			if (close === 'uncertain') {
				recordUserTurn(ledger, r.id, NOW);
				markUncertainEffect(ledger, r.id);
				settleReservation(ledger, r.id, { kind: 'uncertain', reason: 'synthetic-timeout' }, NOW);
			} else {
				if (close === 'turns-settled') {
					recordUserTurn(ledger, r.id, NOW);
					recordUserTurn(ledger, r.id, NOW);
				}
				settleReservation(
					ledger,
					r.id,
					{
						kind: 'settled',
						actualUsd: close === 'settled' ? r.holdUsd : 0,
						reason: 'synthetic',
					},
					NOW
				);
			}
			return r;
		};
		const snapshot = (l: BudgetLedger) =>
			JSON.stringify([
				l.reservations,
				l.turns,
				l.calls,
				l.reservedUsd,
				l.settledUsd,
				l.uncertainUsd,
			]);
		const expectNothingStarted = () => assertNoSpawns(spawnSpies, { markerPath: MARKER });

		beforeAll(() => {
			setupStandInWorkspace(ROOT, [
				'home',
				'grok-a',
				'grok-b',
				'auth',
				'bin',
				path.join('cache', 'tmp'),
			]);
			fs.writeFileSync(path.join(ROOT, 'auth', 'a.json'), '{}');
			fs.writeFileSync(path.join(ROOT, 'auth', 'b.json'), '{}');
			sha = writeExecutableStandIn(BIN, `#!/bin/sh\ntouch '${MARKER}'\nexit 0\n`);
		});
		afterAll(() => {
			cleanupStandInWorkspace(ROOT, [BIN]);
		});
		beforeEach(() => {
			spawnSpies.forEach((s) => s.mockClear());
			fs.rmSync(MARKER, { force: true });
		});

		it('the control: the fixture is admitted, preflights clean and draws every per-turn call kind', () => {
			const config = paidConfig();
			expect(admitCase(E03, config, [], ALL_CAPS, NOW)).toEqual([]);
			expect(admitCase(E05, config, [], ALL_CAPS, NOW)).toEqual([]);
			expect(
				preflightCase(E05, config, { workspace: WORKSPACE, operatorHome: OPERATOR_HOME }).reasons
			).toEqual([]);
			const r = held(reserveSpend(ledgerFor(config, E05), config, request(E05, config), NOW));
			expect(paidCallsPerTurn(config, r)).toEqual({
				'model-round': 2,
				child: 1,
				retry: 1,
				'side-model': 0,
				compaction: 0,
			});
			// No per-turn bounds (a covering cap): an even share of the allowance as model rounds.
			const capped = { ...config, spendBounds: undefined } as QualificationConfig;
			expect(paidCallsPerTurn(capped, { callAllowance: 9, turnAllowance: 2 })).toMatchObject({
				'model-round': 4,
				child: 0,
				retry: 0,
			});
			expect(paidCallsPerTurn(capped, { callAllowance: 0, turnAllowance: 0 })['model-round']).toBe(
				1
			);
		});

		it('a leg whose earlier effect is uncertain is never retried, and a leg that ran never runs twice', async () => {
			const config = paidConfig();
			for (const [close, want] of [
				['uncertain', 'uncertain-prior-effect'],
				['settled', 'leg-already-run'],
			] as const) {
				const ledger = ledgerFor(config, E05);
				prior(ledger, config, E05, close);
				const before = snapshot(ledger);
				const [leg] = await execute(E05, config, ledger);
				expect(ids(leg.reasons), close).toEqual([want]);
				expect(leg, close).toMatchObject({ status: 'not-run', spawned: 0, reservationId: null });
				expect(snapshot(ledger), close).toBe(before);
			}
			expectNothingStarted();
		});

		it('an exhausted shared run budget or turn limit refuses the reservation before any spawn', async () => {
			const base = paidConfig();
			const hold = planCaseReservation(E05, base).holdUsd;
			const cases: Array<
				[string, Partial<QualificationConfig>, 'settled' | 'turns-settled', string]
			> = [
				[
					'dollars',
					{
						limits: {
							...base.limits,
							budgetUsd: hold * 1.5,
							perCase: { ...base.limits.perCase, budgetUsd: hold * 1.5 },
						},
					},
					'settled',
					'run-budget-exhausted',
				],
				[
					'turns',
					{ limits: { ...base.limits, maxTurns: 3 } },
					'turns-settled',
					'run-turns-exhausted',
				],
			];
			for (const [label, patch, close, want] of cases) {
				const config = paidConfig(patch);
				// The case alone is admissible: only the earlier case on the same ledger exhausts the run.
				expect(admitCase(E05, config, [], ALL_CAPS, NOW), label).toEqual([]);
				const ledger = ledgerFor(config, E03, E05);
				prior(ledger, config, E03, close);
				const before = snapshot(ledger);
				const [leg] = await execute(E05, config, ledger);
				expect(ids(leg.reasons), label).toEqual([want]);
				expect(leg, label).toMatchObject({ status: 'not-run', spawned: 0, reservationId: null });
				expect(snapshot(ledger), label).toBe(before);
			}
			expectNothingStarted();
		});

		it('discovery holds nothing; an unselected E07 effort or an unresolved SSH remote refuses before any reservation', async () => {
			const more = expandCases(
				['E02', 'E07'].map((id) => createSyntheticFamily(id, 'grok-harness-discovery-tests'))
			);
			const pick = (id: string) => more.find((c) => c.caseId === id)!;
			const caps = createHarnessCapabilities({ discoveryExecutor: true, sshExecutor: true });
			const ops = {
				authorizationReference: 'discovery:synthetic',
				operations: ['native-model-catalog'],
			};

			// An E07 leg with no effort selected could only pass on the model default: refused unsent.
			const e07 = pick('E07:native-headless:local');
			const config = paidConfig({ discovery: ops, selection: { effort: null } });
			const ledger = ledgerFor(config, e07);
			const before = snapshot(ledger);
			const [leg] = await execute(e07, config, ledger, caps);
			expect(ids(leg.reasons)).toEqual(['effort-unselected']);
			expect(leg).toMatchObject({ status: 'not-run', spawned: 0, reservationId: null });
			expect(snapshot(ledger)).toBe(before);

			// An SSH leg whose approved target has no declaration does not resolve: nothing is held.
			const ssh = caseOf('E03:acp-stdio:ssh');
			const sshConfig = paidConfig({ sshRemotes: {} });
			sshConfig.isolation = {
				...sshConfig.isolation!,
				remoteRoots: { 'qual-host': { root: '/srv/grok-qual', binarySha256: sha } },
			};
			const sshLedger = ledgerFor(sshConfig, ssh);
			const sshBefore = snapshot(sshLedger);
			const [remote] = await execute(ssh, sshConfig, sshLedger, caps);
			expect(ids(remote.reasons)).toContain('ssh-remote-unresolved');
			expect(remote).toMatchObject({ spawned: 0, paidRequests: 0, reservationId: null });
			expect(snapshot(sshLedger)).toBe(sshBefore);
			expectNothingStarted();

			// A discovery leg runs its one listing and never touches the spend ledger.
			const e02 = pick('E02:native-headless:local');
			const discovery = paidConfig({ discovery: ops });
			const discoveryLedger = ledgerFor(discovery, e02);
			const discoveryBefore = snapshot(discoveryLedger);
			const [listed] = await executeDiscoveryCase(e02, discovery, {
				workspace: WORKSPACE,
				operatorHome: OPERATOR_HOME,
				ledger: discoveryLedger,
				lifetime: createCaseLifetime(1),
				problems: [],
				capabilities: caps,
				now: () => NOW,
			});
			expect(listed.spawned, JSON.stringify(listed.reasons)).toBe(1);
			expect(listed.paidRequests).toBe(0);
			expect(snapshot(discoveryLedger)).toBe(discoveryBefore);
		});

		it('an E08 resource leg whose isolation does not own its resources refuses before any reservation', async () => {
			const e08 = syntheticCase('E08', 'E08:native-headless:local', 'grok-harness-resource-tests');
			const config = paidConfig();
			const ledger = ledgerFor(config, e08);
			const before = snapshot(ledger);
			const [leg] = await execute(
				e08,
				config,
				ledger,
				createHarnessCapabilities({ consumerLegs: true })
			);
			expect(ids(leg.reasons)).toEqual(['resources-not-synthetic-owned']);
			expect(leg).toMatchObject({
				status: 'not-run',
				spawned: 0,
				paidRequests: 0,
				reservationId: null,
				resources: null,
			});
			expect(snapshot(ledger)).toBe(before);
			expect(fs.existsSync(path.join(ROOT, 'synthetic-resources'))).toBe(false);
			expectNothingStarted();
		});
	});

	describe.skipIf(process.platform === 'win32')(
		'session-leg compaction on the shared ledger',
		() => {
			const { REL, ROOT, BIN, OPERATOR_HOME } = createStandInPaths('gt1-11-11c3-spend');
			const LOG = path.join(ROOT, 'log', 'prompts');
			const E04 = syntheticCase('E04', 'E04:native-headless:local', 'grok-harness-session-tests');
			let sha = '';
			/**
			 * A native stand-in (never a real Grok): every compaction-leg attempt is
			 * refused for the context limit, `/compact` and every other prompt are
			 * answered with the last reply token the prompt carries.
			 */
			const SOURCE = buildStandInGrokScript({
				builtins: ['fs'],
				body: [
					"const prompt = at('-p') || '';",
					`fs.appendFileSync(${JSON.stringify(LOG)}, prompt.slice(0, 120).replace(/\\n/g, ' ') + '\\n');`,
					"if (prompt.includes('E04-COMPACT-T1')) { out({ type: 'error', message: 'context window exceeded' }); process.exit(1); }",
					"const tokens = prompt.match(/QUALIFY-[A-Z0-9-]+-OK/g) || [''];",
					"out({ type: 'text', data: tokens[tokens.length - 1] });",
					'out({',
					"  type: 'end', stopReason: 'end_turn', sessionId: at('--resume') || 'gt1-11-11c3-spend-session', total_cost_usd: 0.001,",
					'  usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, reasoning_tokens: 0 },',
					"  modelUsage: { [at('-m')]: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.001 } },",
					'});',
				],
			});
			const sessionConfig = (
				maxCalls: number,
				allowance: { retries?: number; compaction?: number } = {}
			): QualificationConfig =>
				createRunScopedConfig({
					rel: REL,
					sha,
					// No per-turn retry allowance unless a case asks for one (A11-F19).
					perTurnCalls: allowance,
					limits: {
						maxCalls: 80,
						maxTurns: 12,
						cleanupSeconds: 1,
						perCase: { maxCalls, maxTurns: 10 },
					},
				});
			const run = async (
				maxCalls: number,
				onLedger?: (l: BudgetLedger) => void,
				allowance: { retries?: number; compaction?: number } = {}
			) => {
				fs.rmSync(LOG, { force: true });
				const config = sessionConfig(maxCalls, allowance);
				const ledger = ledgerFor(config, E04);
				onLedger?.(ledger);
				const {
					legs: [leg],
				} = await runPaidCaseForTest(E04, config, {
					operatorHome: OPERATOR_HOME,
					ledger,
					validate: false,
					capabilities: createHarnessCapabilities({ sessionLegs: true }),
				});
				const compaction = leg.sessionLegs.find((l) => l.leg === 'compaction-retry');
				const sent = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').trim().split('\n') : [];
				return { leg, ledger, compaction, sent };
			};

			beforeAll(() => {
				setupStandInWorkspace(ROOT);
				sha = writeExecutableStandIn(BIN, SOURCE);
			});
			afterAll(() => {
				cleanupStandInWorkspace(ROOT, [BIN], [OPERATOR_HOME]);
				compactTamper.command = null;
			});
			beforeEach(() => {
				spawnSpies.forEach((s) => s.mockClear());
				compactTamper.command = '/compact';
			});

			it('the compaction and its one retry each draw their own kind once, every call is on the shared ledger, and a second refusal sends nothing more', async () => {
				const { leg, ledger, compaction, sent } = await run(60);
				if (!compaction) throw new Error(JSON.stringify(leg.reasons));
				expect(compaction.status, JSON.stringify(compaction)).toBe('passed');
				expect(compaction.assertion.detail).toBe(
					'compacted once, retried once, second refusal stopped'
				);
				const r = ledger.reservations[0];
				expect(r.callsByKind.compaction).toBe(1);
				expect(r.callsByKind.retry).toBe(1);
				const rows = [...leg.turns, ...leg.sessionLegs.flatMap((l) => l.turns)].map(
					(t) => t.callsRecorded as unknown as Record<string, number>
				);
				// Every call each turn drew is on the reservation and the run ledger, none outside them.
				for (const kind of CALL_KINDS)
					expect(sum(rows, kind), kind).toBe((r.callsByKind as Record<string, number>)[kind]);
				expect(ledger.calls).toBe(r.callsUsed);
				expect(ledger.turns).toBe(rows.length);
				// The first attempt and the one retry reached the stand-in; never a second retry.
				expect(sent.filter((p) => p.includes('E04-COMPACT-T1'))).toHaveLength(2);
				expect(sent.filter((p) => p === '/compact')).toHaveLength(1);
			}, 30_000);

			it('a compaction and its retry are drawn before they are spawned, and an allowance that cannot cover the leg refuses before any spawn', async () => {
				const atSpawn: Array<{ prompt: string; compaction: number; retry: number; turns: number }> =
					[];
				let current: BudgetLedger | null = null;
				await withSpawnSpy(
					spawnSpies[0],
					(a) => {
						const argv = (a[1] ?? []) as string[];
						const prompt = argv[argv.indexOf('-p') + 1] ?? '';
						const r = current?.reservations[0];
						if (r && (prompt === '/compact' || prompt.includes('E04-COMPACT-T1')))
							atSpawn.push({
								prompt: prompt === '/compact' ? 'compact' : 'attempt',
								compaction: r.callsByKind.compaction,
								retry: r.callsByKind.retry,
								turns: r.turnsUsed,
							});
					},
					() => run(60, (l) => (current = l))
				);
				// Each send was already on the reservation when its child started.
				expect(atSpawn.map((x) => [x.prompt, x.compaction, x.retry])).toEqual([
					['attempt', 0, 0],
					['compact', 1, 0],
					['attempt', 1, 1],
				]);
				expect(atSpawn[1].turns).toBe(atSpawn[0].turns + 1);
				expect(atSpawn[2].turns).toBe(atSpawn[1].turns + 1);
				// One call short of every planned turn: refused before any spawn, nothing held or drawn.
				spawnSpies.forEach((s) => s.mockClear());
				const { leg, ledger, sent } = await run(29);
				expect(ids(leg.reasons)).toEqual(['call-allowance-exceeds-case-limit']);
				expect(leg).toMatchObject({ status: 'not-run', spawned: 0, reservationId: null });
				expect(leg.sessionLegs).toEqual([]);
				expect([ledger.reservations, ledger.calls, ledger.turns]).toEqual([[], 0, 0]);
				for (const s of spawnSpies) expect(s).not.toHaveBeenCalled();
				expect(sent).toEqual([]);
			}, 30_000);

			it.each([
				['retries', { retries: 1 }],
				['compaction', { compaction: 1 }],
			] as const)(
				'a per-turn %s allowance of 1: the leg passes and every turn draws it, with one extra call of each counted kind',
				async (_name, allowance) => {
					const { leg, ledger, compaction, sent } = await run(60, undefined, allowance);
					if (!compaction) throw new Error(JSON.stringify(leg.reasons));
					expect(compaction.status, JSON.stringify(compaction)).toBe('passed');
					expect(compaction.assertion.detail).toBe(
						'compacted once, retried once, second refusal stopped'
					);
					const r = ledger.reservations[0];
					const rows = [...leg.turns, ...leg.sessionLegs.flatMap((l) => l.turns)].map(
						(t) => t.callsRecorded as unknown as Record<string, number>
					);
					// Every turn drew the allowance; the compaction and the retry each added exactly one of their kind.
					const declared: { retries?: number; compaction?: number } = allowance;
					const perTurn = { retry: declared.retries ?? 0, compaction: declared.compaction ?? 0 };
					expect(r.callsByKind.retry).toBe(rows.length * perTurn.retry + 1);
					expect(r.callsByKind.compaction).toBe(rows.length * perTurn.compaction + 1);
					expect(
						compaction.turns.map((t) => [t.callsRecorded.retry, t.callsRecorded.compaction])
					).toEqual([
						[perTurn.retry, perTurn.compaction],
						[perTurn.retry, perTurn.compaction + 1],
						[perTurn.retry + 1, perTurn.compaction],
					]);
					for (const kind of CALL_KINDS)
						expect(sum(rows, kind), kind).toBe((r.callsByKind as Record<string, number>)[kind]);
					expect(ledger.calls).toBe(r.callsUsed);
					expect(sent.filter((p) => p.includes('E04-COMPACT-T1'))).toHaveLength(2);
					expect(sent.filter((p) => p === '/compact')).toHaveLength(1);
				},
				30_000
			);

			it.each([
				// The retry's extra call lands on the ledger as a compaction: the retry is uncounted.
				['retry', { retries: 1 }, 'attempt', 'retry-uncounted', 1],
				// The compaction's extra call lands on the ledger as a retry: uncounted, and nothing is resent.
				['compaction', { compaction: 1 }, 'compact', 'compaction-uncounted', 0],
			] as const)(
				'a %s send drawn under the wrong kind on the ledger fails its count whatever the allowance',
				async (kind, allowance, at, failure, retrySends) => {
					let current: BudgetLedger | null = null;
					let attempts = 0;
					let moved = false;
					const result = await withSpawnSpy(
						spawnSpies[0],
						(a) => {
							const argv = (a[1] ?? []) as string[];
							const prompt = argv[argv.indexOf('-p') + 1] ?? '';
							if (prompt.includes('E04-COMPACT-T1')) attempts++;
							const send = prompt === '/compact' ? 'compact' : attempts === 2 ? 'attempt' : null;
							const r = current?.reservations[0];
							// The send is already drawn when its child starts: re-file one of its own calls under the other kind.
							if (r && !moved && send === at) {
								moved = true;
								const other = kind === 'retry' ? 'compaction' : 'retry';
								r.callsByKind[kind]--;
								r.callsByKind[other]++;
							}
						},
						() => run(60, (l) => (current = l), allowance)
					);
					const { leg, compaction } = result;
					expect(moved).toBe(true);
					if (!compaction) throw new Error(JSON.stringify(leg.reasons));
					expect(compaction.status, JSON.stringify(compaction)).toBe('failed');
					expect(compaction.assertion.detail).toContain(failure);
					expect(compaction.observed).toMatchObject({ compactionSends: 1, retrySends });
					// The turn's own record is honest; only the ledger disagrees with it.
					const sends = compaction.turns.slice(1).map((t) => t.callsRecorded);
					expect(sends[0].compaction).toBe(
						((allowance as { compaction?: number }).compaction ?? 0) + 1
					);
				},
				30_000
			);
		}
	);

	describe.skipIf(process.platform === 'win32')('utility-leg retries on the shared ledger', () => {
		const { REL, ROOT, BIN, MODE_FILE, OPERATOR_HOME } = createStandInPaths('gt1-11-11d3-spend');
		const COUNT_FILE = path.join(ROOT, 'log', 'second-message-count');
		const E09 = syntheticCase('E09', 'E09:native-headless:local', 'grok-harness-utility-tests');
		let sha = '';
		const utilityConfig = (): QualificationConfig =>
			createRunScopedConfig({
				rel: REL,
				sha,
				perTurnCalls: {},
				limits: {
					maxCalls: 80,
					maxTurns: 12,
					cleanupSeconds: 1,
					perCase: { maxCalls: 60, maxTurns: 10 },
				},
			});
		const run = async (
			mode: 'ok' | 'badretry' | 'stdin',
			onLedger?: (l: BudgetLedger) => void,
			turnTimeoutMs?: number
		) => {
			fs.writeFileSync(MODE_FILE, mode);
			fs.rmSync(COUNT_FILE, { force: true });
			resetDirs(ROOT, ['grok-a']);
			const config = utilityConfig();
			const ledger = ledgerFor(config, E09);
			onLedger?.(ledger);
			const {
				legs: [leg],
			} = await runPaidCaseForTest(E09, config, {
				operatorHome: OPERATOR_HOME,
				ledger,
				validate: false,
				capabilities: createHarnessCapabilities({ utilityLegs: true, cheapUtilityLegs: true }),
				turnTimeoutMs,
			});
			const wizard = leg.utilityLegs.find((l) => l.leg === 'wizard-structured');
			const sends = fs.existsSync(COUNT_FILE) ? Number(fs.readFileSync(COUNT_FILE, 'utf8')) : 0;
			return { leg, ledger, wizard, sends };
		};
		const rowsOf = (leg: Awaited<ReturnType<typeof run>>['leg']) =>
			[...leg.turns, ...leg.utilityLegs.flatMap((l) => l.turns)].map(
				(t) => t.callsRecorded as unknown as Record<string, number>
			);

		beforeAll(() => {
			setupStandInWorkspace(ROOT);
			fs.writeFileSync(MODE_FILE, 'ok');
			sha = writeExecutableStandIn(
				BIN,
				buildUtilityStandInScript({ modeFile: MODE_FILE, countFile: COUNT_FILE })
			);
		});
		afterAll(() => {
			cleanupStandInWorkspace(ROOT, [BIN], [OPERATOR_HOME]);
		});
		beforeEach(() => {
			spawnSpies.forEach((s) => s.mockClear());
		});

		it('the wizard retry is drawn once as a retry before its spawn, and every utility call is on the shared ledger', async () => {
			const atSpawn: number[] = [];
			let current: BudgetLedger | null = null;
			const result = await withSpawnSpy(
				spawnSpies[0],
				(a) => {
					const argv = (a[1] ?? []) as string[];
					const i = argv.indexOf('--prompt-file');
					const r = current?.reservations[0];
					if (r && i >= 0 && fs.readFileSync(argv[i + 1], 'utf8').includes('in that order'))
						atSpawn.push(r.callsByKind.retry);
				},
				() => run('ok', (l) => (current = l))
			);
			const { leg, ledger, wizard, sends } = result;
			expect(wizard?.status, JSON.stringify(wizard?.assertions)).toBe('passed');
			expect(leg.utilityLegs.map((l) => l.status)).toEqual(Array(6).fill('passed'));
			// The forced send drew no retry; the resend's retry was on the reservation when its child started.
			expect(atSpawn).toEqual([0, 1]);
			expect(sends).toBe(2);
			const r = ledger.reservations[0];
			expect(r.callsByKind.retry).toBe(1);
			const rows = rowsOf(leg);
			expect(rows).toHaveLength(10);
			for (const kind of CALL_KINDS)
				expect(sum(rows, kind), kind).toBe((r.callsByKind as Record<string, number>)[kind]);
			expect(ledger.calls).toBe(r.callsUsed);
			expect(ledger.turns).toBe(rows.length);
		}, 60_000);

		it('a resend answered malformed again draws no second retry and sends nothing more', async () => {
			const { leg, ledger, wizard, sends } = await run('badretry');
			expect(wizard?.status).toBe('failed');
			expect(sends).toBe(2);
			const r = ledger.reservations[0];
			expect(r.callsByKind.retry).toBe(1);
			const rows = rowsOf(leg);
			for (const kind of CALL_KINDS)
				expect(sum(rows, kind), kind).toBe((r.callsByKind as Record<string, number>)[kind]);
			expect(ledger.turns).toBe(rows.length);
		}, 60_000);

		it('a utility turn that times out keeps its charge uncertain, draws no retry and refuses every later utility turn', async () => {
			const { leg, ledger, wizard } = await run('stdin', undefined, 2_000);
			expect(wizard?.status).toBe('failed');
			expect(wizard?.turns.map((t) => t.timedOut)).toEqual([true]);
			const r = ledger.reservations[0];
			expect(r.uncertainEffect).toBe(true);
			expect(r.callsByKind.retry).toBe(0);
			// The fixture turn and the one stalled utility turn: nothing after the uncertain effect.
			expect(ledger.turns).toBe(2);
			expect(leg.utilityLegs.slice(1).map((l) => l.status)).toEqual(Array(5).fill('not-run'));
		}, 60_000);
	});

	describe.skipIf(process.platform === 'win32')('workflow legs on the shared ledger', () => {
		const { REL, ROOT, BIN, OPERATOR_HOME } = createStandInPaths('gt1-11-11e4-spend');
		const E09 = syntheticCase('E09', 'E09:native-headless:local', 'grok-harness-workflow-tests');
		/** The Auto Run legs and the turns each may dispatch (`paid-fixtures.ts`). */
		const AUTORUN = [
			['autorun-document', 2],
			['autorun-failed-turn', 1],
			['autorun-cancel', 1],
			['autorun-goal', 1],
		] as const;
		let sha = '';
		const workflowConfig = (limits: {
			maxTurns: number;
			perCaseTurns: number;
		}): QualificationConfig =>
			createRunScopedConfig({
				rel: REL,
				sha,
				// A retry allowance on every turn: the workflow legs must draw it too.
				perTurnCalls: { retries: 1 },
				limits: {
					maxCalls: 80,
					maxTurns: limits.maxTurns,
					cleanupSeconds: 1,
					perCase: { maxCalls: 60, maxTurns: limits.perCaseTurns },
				},
				patch: { selection: { effort: 'high' } as never },
			});
		const run = async (limits: { maxTurns: number; perCaseTurns: number }) => {
			resetDirs(ROOT, ['grok-a']);
			const config = workflowConfig(limits);
			const ledger = ledgerFor(config, E09);
			// The ledger's turn count at every start of the pinned stand-in: a turn is counted before its child.
			const atSpawn: number[] = [];
			const {
				legs: [leg],
			} = await withSpawnSpy(
				spawnSpies[0],
				(a) => {
					if (a[0] === BIN) atSpawn.push(ledger.turns);
				},
				() =>
					runPaidCaseForTest(E09, config, {
						operatorHome: OPERATOR_HOME,
						ledger,
						validate: false,
						// Only the Auto Run legs: the orchestration and contribution legs stay not-run and hold nothing.
						capabilities: createHarnessCapabilities({ workflowLegs: true }),
					})
			);
			return { leg, ledger, config, atSpawn };
		};

		beforeAll(() => {
			setupStandInWorkspace(ROOT, ['home', 'grok-a', 'grok-b', 'bin', path.join('cache', 'tmp')]);
			sha = writeExecutableStandIn(BIN, buildWorkflowStandInScript({}));
		});
		afterAll(() => {
			cleanupStandInWorkspace(ROOT, [BIN], [OPERATOR_HOME]);
		});
		beforeEach(() => {
			spawnSpies.forEach((s) => s.mockClear());
		});

		it('every workflow turn and its retry allowance is drawn on the shared ledger, before its spawn, within the leg allowance', async () => {
			const { leg, ledger, config, atSpawn } = await run({ maxTurns: 20, perCaseTurns: 10 });
			expect(
				leg.workflowLegs.slice(0, 4).map((l) => [l.leg, l.status]),
				JSON.stringify(leg.workflowLegs.map((l) => l.reasons))
			).toEqual(AUTORUN.map(([id]) => [id, 'passed']));
			// Orchestration and contribution legs: off, so not-run with no reservation.
			expect(
				leg.workflowLegs.slice(4).every((l) => l.status === 'not-run' && !l.reservationId)
			).toBe(true);
			const main = ledger.reservations.find((x) => x.leg === null)!;
			const perKind = paidCallsPerTurn(config, main) as unknown as Record<string, number>;
			const perTurn = Object.values(perKind).reduce((n, x) => n + x, 0);
			expect(perKind.retry).toBe(1);
			expect(perTurn).toBe(4);
			expect(ledger.reservations.map((x) => x.leg)).toEqual([
				null,
				...AUTORUN.map(([id]) => `workflow:${id}`),
			]);
			for (const [id, maxTurns] of AUTORUN) {
				const r = ledger.reservations.find((x) => x.leg === `workflow:${id}`)!;
				const l = leg.workflowLegs.find((x) => x.leg === id)!;
				expect(l.reservationId, id).toBe(r.id);
				expect(r.turnAllowance, id).toBe(maxTurns);
				expect(r.callAllowance, id).toBe(perTurn * maxTurns);
				expect(r.turnsUsed, id).toBe(l.turns.length);
				expect(r.turnsUsed, id).toBeLessThanOrEqual(maxTurns);
				// Every turn draws its whole per-turn allowance, the retry included, never more.
				expect(r.callsUsed, id).toBe(r.turnsUsed * perTurn);
				expect(r.callsByKind.retry, id).toBe(r.turnsUsed);
				const rows = l.turns.map((t) => t.callsRecorded as unknown as Record<string, number>);
				for (const kind of CALL_KINDS)
					expect(sum(rows, kind), `${id} ${kind}`).toBe(
						(r.callsByKind as Record<string, number>)[kind]
					);
				expect(['settled', 'uncertain']).toContain(r.state);
			}
			expect(ledger.turns).toBe(ledger.reservations.reduce((n, x) => n + x.turnsUsed, 0));
			expect(ledger.calls).toBe(ledger.reservations.reduce((n, x) => n + x.callsUsed, 0));
			expect(ledger.turns).toBe(1 + 2 + 1 + 1 + 1);
			// The k-th child of the pinned stand-in started after the k-th turn was counted.
			expect(atSpawn).toEqual([1, 2, 3, 4, 5, 6]);
		}, 120_000);

		it('a run turn limit the earlier legs exhausted refuses the next workflow reservation: nothing more spawned or counted', async () => {
			const { leg, ledger, atSpawn } = await run({ maxTurns: 3, perCaseTurns: 3 });
			const [doc, ...rest] = leg.workflowLegs.slice(0, 4);
			expect(doc.status, JSON.stringify(doc.reasons)).toBe('passed');
			for (const l of rest) {
				expect(l.status, l.leg).toBe('not-run');
				expect(l.spawned, l.leg).toBe(0);
				expect(l.reservationId, l.leg).toBeNull();
				expect(l.reasons.length, l.leg).toBeGreaterThan(0);
			}
			expect(ledger.turns).toBe(3);
			expect(atSpawn).toEqual([1, 2, 3]);
			expect(ledger.reservations.map((x) => x.leg)).toEqual([null, 'workflow:autorun-document']);
		}, 120_000);
	});

	describe.skipIf(process.platform === 'win32')('accounting legs on the shared ledger', () => {
		const { REL, ROOT, BIN, MODE_FILE, OPERATOR_HOME } = createStandInPaths('gt1-11-11f3-spend');
		const E06 = syntheticCase('E06', 'E06:native-headless:local', 'grok-harness-accounting-tests');
		let sha = '';
		const accountingConfig = (limits: {
			maxTurns: number;
			perCaseTurns: number;
		}): QualificationConfig =>
			createRunScopedConfig({
				rel: REL,
				sha,
				// A retry allowance on every turn: each accounting turn draws it, the retried send once more.
				perTurnCalls: { retries: 1 },
				limits: {
					maxCalls: 80,
					maxTurns: limits.maxTurns,
					cleanupSeconds: 1,
					perCase: { maxCalls: 60, maxTurns: limits.perCaseTurns },
				},
			});
		const run = async (
			mode: 'ok' | 'nocost',
			limits: { maxTurns: number; perCaseTurns: number }
		) => {
			fs.writeFileSync(MODE_FILE, mode);
			resetDirs(ROOT, ['grok-a']);
			const config = accountingConfig(limits);
			const ledger = ledgerFor(config, E06);
			// The ledger's turn count at every start of the pinned stand-in: a turn is counted before its child.
			const atSpawn: number[] = [];
			const {
				legs: [leg],
			} = await withSpawnSpy(
				spawnSpies[0],
				(a) => {
					if (a[0] === BIN) atSpawn.push(ledger.turns);
				},
				() =>
					runPaidCaseForTest(E06, config, {
						operatorHome: OPERATOR_HOME,
						ledger,
						validate: false,
						capabilities: createHarnessCapabilities({
							accountingLegs: true,
							accountingConsumers: true,
						}),
					})
			);
			return { leg, ledger, config, atSpawn };
		};
		const byLeg = (ledger: BudgetLedger, leg: string | null) => {
			const r = ledger.reservations.find((x) => x.leg === leg);
			if (!r) throw new Error(`no reservation ${leg}`);
			return r;
		};

		beforeAll(() => {
			setupStandInWorkspace(ROOT, ['home', 'grok-a', 'grok-b', 'bin', path.join('cache', 'tmp')]);
			fs.writeFileSync(MODE_FILE, 'ok');
			sha = writeExecutableStandIn(BIN, buildAccountingStandInScript({ modeFile: MODE_FILE }));
		});
		afterAll(() => {
			cleanupStandInWorkspace(ROOT, [BIN], [OPERATOR_HOME]);
		});
		beforeEach(() => {
			spawnSpies.forEach((s) => s.mockClear());
		});

		it('each accounting leg holds a reservation of its own; every turn is counted before its child, the retried send draws one retry beyond its allowance, a fault counts a turn but never starts the pinned binary, and the consumers hold nothing', async () => {
			const { leg, ledger, config, atSpawn } = await run('ok', {
				maxTurns: 20,
				perCaseTurns: 10,
			});
			expect(
				leg.accountingLegs.map((l) => [l.leg, l.status]),
				JSON.stringify(leg.accountingLegs.map((l) => l.reasons))
			).toEqual([
				['usage-capture', 'passed'],
				['child-usage', 'not-evaluated'],
				['fault-retry', 'passed'],
			]);
			expect(leg.accountingConsumers.every((l) => l.status === 'passed')).toBe(true);
			// The consumers send nothing and reserve nothing.
			expect(ledger.reservations.map((x) => x.leg)).toEqual([
				null,
				'accounting:usage-capture',
				'accounting:fault-retry',
				'accounting:fault-retry:transport',
			]);
			const main = byLeg(ledger, null);
			const perKind = paidCallsPerTurn(config, main) as unknown as Record<string, number>;
			const perTurn = Object.values(perKind).reduce((n, x) => n + x, 0);
			expect(perKind.retry).toBe(1);
			const usage = byLeg(ledger, 'accounting:usage-capture');
			expect(usage.id).toBe(leg.accountingLegs[0].reservationId);
			expect(usage.turnAllowance).toBe(1);
			expect(usage.turnsUsed).toBe(1);
			expect(usage.callsUsed).toBe(perTurn);
			expect(usage).toMatchObject({ state: 'settled', settledUsd: 0.001, uncertainUsd: 0 });
			const retry = byLeg(ledger, 'accounting:fault-retry');
			expect(retry.turnAllowance).toBe(HARNESS_CEILINGS.accountingTurnsPerLeg);
			// The counted rate-limit attempt and the one retried send.
			expect(retry.turnsUsed).toBe(2);
			expect(retry.callsByKind.retry).toBe(perKind.retry * 2 + 1);
			expect(retry).toMatchObject({ state: 'settled', settledUsd: 0.001, uncertainUsd: 0 });
			const transport = byLeg(ledger, 'accounting:fault-retry:transport');
			expect(transport.turnsUsed).toBe(1);
			expect(transport.state).toBe('uncertain');
			expect(transport.uncertainEffect).toBe(true);
			expect(transport.settledUsd).toBe(0);
			expect(transport.uncertainUsd).toBe(transport.holdUsd);
			expect(() => releaseReservation(ledger, transport.id, NOW)).toThrow();
			expect(ledger.turns).toBe(ledger.reservations.reduce((n, x) => n + x.turnsUsed, 0));
			expect(ledger.turns).toBe(1 + 1 + 2 + 1);
			expect(ledger.uncertainUsd).toBe(transport.uncertainUsd);
			expect(ledger.settledUsd).toBeCloseTo(0.003, 9);
			// The pinned binary: the fixture turn, the usage turn, the retry. The faults (turns 3 and 5) never.
			expect(atSpawn).toEqual([1, 2, 4]);
		}, 120_000);

		it('an unknown charge settles nothing: every reservation that sent a turn stays uncertain, never settled at 0', async () => {
			const { leg, ledger } = await run('nocost', { maxTurns: 20, perCaseTurns: 10 });
			expect(leg.accountingLegs[0].status).toBe('passed');
			for (const r of ledger.reservations) {
				expect(r.state, r.leg ?? 'main').toBe('uncertain');
				expect(r.settledUsd, r.leg ?? 'main').toBe(0);
				expect(r.uncertainUsd, r.leg ?? 'main').toBeGreaterThan(0);
			}
			expect(ledger.settledUsd).toBe(0);
			expect(ledger.uncertainUsd).toBeCloseTo(
				ledger.reservations.reduce((n, x) => n + x.uncertainUsd, 0),
				9
			);
		}, 120_000);

		it('a run turn limit the earlier legs exhausted refuses the next accounting reservation: no fixture, no spawn, nothing counted', async () => {
			const { leg, ledger, atSpawn } = await run('ok', { maxTurns: 2, perCaseTurns: 2 });
			const [usage, , fault] = leg.accountingLegs;
			expect(usage.status, JSON.stringify(usage.reasons)).toBe('passed');
			expect(fault.status).toBe('not-run');
			expect(fault.reservationId).toBeNull();
			expect(fault.reasons.length).toBeGreaterThan(0);
			expect(fault.spawned + fault.fixtureSpawned + fault.paidRequests).toBe(0);
			expect(fault.faults).toEqual([]);
			expect(ledger.turns).toBe(2);
			expect(atSpawn).toEqual([1, 2]);
			expect(ledger.reservations.map((x) => x.leg)).toEqual([null, 'accounting:usage-capture']);
		}, 120_000);
	});

	describe.skipIf(process.platform === 'win32')('negative policy legs on the shared ledger', () => {
		const { REL, ROOT, BIN, OPERATOR_HOME } = createStandInPaths('gt1-11-12d-spend');
		const E10 = syntheticCase('E10', 'E10:native-headless:local', 'grok-harness-policy-tests');
		let sha = '';
		const policyConfig = (maxTurns: number): QualificationConfig =>
			createRunScopedConfig({
				rel: REL,
				sha,
				perTurnCalls: {},
				limits: {
					maxCalls: 120,
					maxTurns,
					cleanupSeconds: 1,
					perCase: { maxCalls: 60, maxTurns: Math.min(10, maxTurns) },
				},
				isolation: { resources: 'synthetic-owned' },
			});
		/** The turn-bearing legs a native E10 run sends, in fixture order. */
		const TURN_LEGS = POLICY_LEGS.filter(
			(l) => l.kind === 'effect' || l.kind === 'tool-surface'
		).map((l) => l.id as string);
		const run = async (
			opts: { maxTurns?: number; policyLegs?: boolean; ledger?: BudgetLedger } = {}
		) => {
			resetDirs(ROOT, ['grok-a']);
			const config = policyConfig(opts.maxTurns ?? 20);
			const ledger = opts.ledger ?? ledgerFor(config, E10);
			// The ledger's turn count at every start of the pinned stand-in: a turn is counted before its child.
			const atSpawn: number[] = [];
			const {
				legs: [leg],
			} = await withSpawnSpy(
				spawnSpies[0],
				(a) => {
					if (a[0] === BIN) atSpawn.push(ledger.turns);
				},
				() =>
					runPaidCaseForTest(E10, config, {
						operatorHome: OPERATOR_HOME,
						ledger,
						validate: false,
						capabilities: createHarnessCapabilities({ policyLegs: opts.policyLegs ?? true }),
					})
			);
			return { leg, ledger, atSpawn };
		};

		beforeAll(() => {
			setupStandInWorkspace(ROOT, ['home', 'grok-a', 'grok-b', 'bin', path.join('cache', 'tmp')]);
			sha = writeExecutableStandIn(BIN, buildPolicyStandInScript({}));
		});
		afterAll(() => {
			cleanupStandInWorkspace(ROOT, [BIN], [OPERATOR_HOME]);
		});
		beforeEach(() => {
			spawnSpies.forEach((s) => s.mockClear());
		});

		it('each turn-bearing policy leg holds one policy reservation of its own, counted before its child and settled once; approval, refusal and authority legs hold none', async () => {
			const { leg, ledger, atSpawn } = await run();
			expect(
				leg.policyLegs.filter((l) => TURN_LEGS.includes(l.leg)).map((l) => [l.leg, l.status]),
				JSON.stringify(leg.policyLegs.map((l) => [l.leg, l.assertion.detail]))
			).toEqual(TURN_LEGS.map((id) => [id, 'passed']));
			expect(ledger.reservations.map((x) => x.leg)).toEqual([
				null,
				...TURN_LEGS.map((id) => `policy:${id}`),
			]);
			for (const l of leg.policyLegs) {
				const res = ledger.reservations.filter((x) => x.leg === `policy:${l.leg}`);
				if (!TURN_LEGS.includes(l.leg)) {
					expect(res, l.leg).toEqual([]);
					expect(l.reservationId, l.leg).toBeNull();
					expect(l.spawned + l.paidRequests, l.leg).toBe(0);
					continue;
				}
				expect(res, l.leg).toHaveLength(1);
				expect(res[0].id, l.leg).toBe(l.reservationId);
				expect(res[0].caseId, l.leg).toBe(E10.caseId);
				expect(res[0].turnAllowance, l.leg).toBe(1);
				expect(res[0].turnsUsed, l.leg).toBe(1);
				expect(res[0], l.leg).toMatchObject({
					state: 'settled',
					settledUsd: 0.001,
					uncertainUsd: 0,
				});
			}
			expect(ledger.turns).toBe(1 + TURN_LEGS.length);
			expect(ledger.settledUsd).toBeCloseTo(
				ledger.reservations.reduce((n, x) => n + x.settledUsd, 0),
				5
			);
			expect(ledger.uncertainUsd).toBe(0);
			// The base turn, then one child per turn leg, each started after its turn was counted.
			expect(atSpawn).toEqual(Array.from({ length: 1 + TURN_LEGS.length }, (_, i) => i + 1));
		}, 120_000);

		it('a second run on the same ledger reserves nothing more and starts nothing: no policy leg runs twice', async () => {
			const first = await run();
			const before = first.ledger.reservations.length;
			const turns = first.ledger.turns;
			const again = await run({ ledger: first.ledger });
			expect(again.atSpawn).toEqual([]);
			expect(again.ledger.reservations).toHaveLength(before);
			expect(again.ledger.turns).toBe(turns);
			for (const l of again.leg.policyLegs) {
				expect(l.status, l.leg).not.toBe('passed');
				expect(l.spawned + l.paidRequests, l.leg).toBe(0);
			}
		}, 120_000);

		it('a policy reservation already held for a leg refuses that leg (leg-already-run): no second reservation, no spawn; the other legs still run', async () => {
			const config = policyConfig(20);
			const ledger = ledgerFor(config, E10);
			const first = `policy:${TURN_LEGS[0]}`;
			held(reserveSpend(ledger, config, request(E10, config, { leg: first }), NOW));
			const { leg, atSpawn } = await run({ ledger });
			const r = leg.policyLegs.find((l) => l.leg === TURN_LEGS[0])!;
			expect(r.status).toBe('not-run');
			expect(r.reasons.map((x) => x.id)).toEqual(['leg-already-run']);
			expect(r.reservationId).toBeNull();
			expect(r.spawned + r.paidRequests).toBe(0);
			expect(ledger.reservations.filter((x) => x.leg === first)).toHaveLength(1);
			for (const id of TURN_LEGS.slice(1))
				expect(leg.policyLegs.find((l) => l.leg === id)!.status, id).toBe('passed');
			expect(atSpawn).toHaveLength(TURN_LEGS.length);
		}, 120_000);

		it('flags off: no policy leg reserves, counts or spawns; only the base turn ran', async () => {
			const { leg, ledger, atSpawn } = await run({ policyLegs: false });
			expect(leg.policyLegs.every((l) => l.status === 'not-run')).toBe(true);
			expect(ledger.reservations.map((x) => x.leg)).toEqual([null]);
			expect(ledger.turns).toBe(1);
			expect(atSpawn).toEqual([1]);
		}, 120_000);

		it('a run turn limit the earlier legs exhausted refuses the next policy reservation: unsent, uncounted, nothing spawned', async () => {
			const { leg, ledger, atSpawn } = await run({ maxTurns: 3 });
			const [a, b, c] = TURN_LEGS.map((id) => leg.policyLegs.find((l) => l.leg === id)!);
			expect(a.status, a.assertion.detail).toBe('passed');
			expect(b.status, b.assertion.detail).toBe('passed');
			expect(c.status).toBe('not-run');
			expect(c.reservationId).toBeNull();
			expect(c.reasons.length).toBeGreaterThan(0);
			expect(c.spawned + c.paidRequests).toBe(0);
			expect(ledger.turns).toBe(3);
			expect(atSpawn).toEqual([1, 2, 3]);
			expect(ledger.reservations.map((x) => x.leg)).toEqual([
				null,
				`policy:${TURN_LEGS[0]}`,
				`policy:${TURN_LEGS[1]}`,
			]);
		}, 120_000);
	});

	describe.skipIf(process.platform === 'win32')('cross-provider legs on the shared ledger', () => {
		const { REL, ROOT, BIN, MODE_FILE, LOG, OPERATOR_HOME } =
			createStandInPaths('gt1-11-13d-spend');
		const CLAUDE = path.join(ROOT, 'bin', 'claude');
		const CODEX = path.join(ROOT, 'bin', 'codex');
		const E11N = syntheticCase(
			'E11',
			'E11:native-headless:local',
			'grok-harness-cross-provider-tests'
		);
		const sha: Record<string, string> = {};
		const translationConfig = (maxTurns: number): QualificationConfig =>
			createCrossProviderConfig({
				rel: REL,
				root: ROOT,
				sha,
				claudeSecretName: 'GT13D_SPEND_CLAUDE_A',
				codexSecretName: 'GT13D_SPEND_CODEX_A',
				maxTurns,
			});
		/** Every E11 leg in schedule order; the Codex rollback is an owned gap that holds nothing. */
		const ORDER = crossProviderLegSchedule(CROSS_PROVIDER_DIRECTIONS).map((s) =>
			translationLegName(s.spec.id, s.leg)
		);
		const GAP = translationLegName('grok-to-codex', 'interrupt-rollback');
		const TURNLESS = ORDER.filter(
			(l) => (l.endsWith(':interrupt-rollback') || l.endsWith(':unowned-target')) && l !== GAP
		);
		const destinationOf = (leg: string) => leg.split(':')[1].split('-to-')[1];
		const run = async (
			opts: { maxTurns?: number; crossProviderLegs?: boolean; ledger?: BudgetLedger } = {}
		) => {
			fs.writeFileSync(MODE_FILE, 'ok');
			resetDirs(ROOT, ['grok-a', 'claude', 'codex', 'home']);
			const config = translationConfig(opts.maxTurns ?? 60);
			const ledger = opts.ledger ?? ledgerFor(config, E11N);
			// What the ledger held at every start of a pinned stand-in: a turn is counted before its child.
			const atSpawn: Array<{
				bin: string;
				resume: boolean;
				held: Array<[string | null, number]>;
			}> = [];
			const {
				legs: [leg],
			} = await withSpawnSpy(
				spawnSpies[0],
				(a) => {
					if ([BIN, CLAUDE, CODEX].includes(String(a[0]))) {
						const argv = (a[1] ?? []) as string[];
						atSpawn.push({
							bin: path.basename(String(a[0])),
							resume: argv.includes('--resume') || argv.includes('resume'),
							held: ledger.reservations
								.filter((r) => r.state === 'held')
								.map((r) => [r.leg ?? null, r.turnsUsed]),
						});
					}
				},
				() =>
					runPaidCaseForTest(E11N, config, {
						operatorHome: OPERATOR_HOME,
						ledger,
						validate: false,
						capabilities: createHarnessCapabilities({
							crossProviderLegs: opts.crossProviderLegs ?? true,
						}),
					})
			);
			return { leg, ledger, atSpawn, config };
		};

		beforeAll(() => {
			setupStandInWorkspace(ROOT, [
				'home',
				'grok-a',
				'grok-b',
				'claude',
				'codex',
				'bin',
				'log',
				path.join('cache', 'tmp'),
			]);
			fs.mkdirSync(OPERATOR_HOME, { recursive: true });
			fs.writeFileSync(MODE_FILE, 'ok');
			const scripts = buildCrossProviderStandInScripts({
				modeFile: MODE_FILE,
				logFile: LOG,
				operatorHome: OPERATOR_HOME,
			});
			for (const [file, src, key] of [
				[BIN, scripts.grok, 'grok'],
				[CLAUDE, scripts.claude, 'claude'],
				[CODEX, scripts.codex, 'codex'],
			] as const) {
				sha[key] = writeExecutableStandIn(file, src);
			}
			process.env.GT13D_SPEND_CLAUDE_A = 'synthetic-claude-key';
			process.env.GT13D_SPEND_CODEX_A = 'synthetic-codex-key';
		});
		afterAll(() => {
			cleanupStandInWorkspace(ROOT, [BIN, CLAUDE, CODEX], [OPERATOR_HOME]);
			delete process.env.GT13D_SPEND_CLAUDE_A;
			delete process.env.GT13D_SPEND_CODEX_A;
		});
		beforeEach(() => {
			spawnSpies.forEach((s) => s.mockClear());
		});

		it('reserveTranslationLeg bills the destination on its own endpoint and model, once per leg, and refuses an unknown or unready leg without a reservation', () => {
			const config = translationConfig(60);
			const ctx = { workspace: WORKSPACE, operatorHome: OPERATOR_HOME };
			const preflight = preflightCrossProvider(E11N, config, ctx);
			const plan = planCaseReservation(E11N, config, { peersPerDirection: true });
			const ledger = ledgerFor(config, E11N);
			const reserve = (direction: string, leg: string, p = preflight) =>
				reserveTranslationLeg(
					ledger,
					config,
					E11N,
					p,
					{ direction, leg, grokModel: PRICED, plan },
					NOW
				);
			const toClaude = held(reserve('grok-to-claude-code', 'translate-resume'));
			expect(toClaude).toMatchObject({
				caseId: E11N.caseId,
				leg: 'translation:grok-to-claude-code:translate-resume',
				provider: 'claude-code',
				endpoint: 'https://api.anthropic.com',
				models: [PEER_MODEL],
				turnAllowance: 1,
				state: 'held',
			});
			const toGrok = held(reserve('claude-code-to-grok', 'reverse'));
			expect(toGrok).toMatchObject({ provider: 'grok', endpoint: ENDPOINT, models: [PRICED] });
			expect(held(reserve('grok-to-codex', 'round-trip-1'))).toMatchObject({
				provider: 'codex',
				endpoint: 'https://api.openai.com',
				models: [PRICED],
			});
			expect(ledger.byProvider['claude-code'].reservedUsd).toBe(toClaude.holdUsd);
			expect(toGrok.deadlineAt).toBe(toClaude.deadlineAt);
			// The same leg again is refused while its reservation is open; a released one may be reserved again.
			const again = reserve('grok-to-claude-code', 'translate-resume');
			expect(refusal(again)).toEqual(['leg-already-run']);
			expect(again.ok ? null : again.reasons[0].owner).toBe(CROSS_PROVIDER_PREFLIGHT_OWNER);
			releaseReservation(ledger, toClaude.id, NOW);
			held(reserve('grok-to-claude-code', 'translate-resume'));
			const before = ledger.reservations.length;
			expect(refusal(reserve('grok-to-grok', 'translate-resume'))).toEqual([
				'translation-direction-unknown',
			]);
			expect(refusal(reserve('grok-to-claude-code', 'reverse'))).toEqual([
				'translation-leg-unknown',
			]);
			const noCodex = translationConfig(60);
			noCodex.crossProvider = { 'claude-code': noCodex.crossProvider!['claude-code'] };
			expect(
				refusal(
					reserve('codex-to-grok', 'translate-resume', preflightCrossProvider(E11N, noCodex, ctx))
				)
			).toEqual(['peer-declaration-absent']);
			expect(ledger.reservations).toHaveLength(before);
			for (const s of spawnSpies) expect(s).not.toHaveBeenCalled();
		});

		it('every E11 leg holds one translation reservation of its own on the shared ledger, billed to its destination; a resuming leg is counted before its child, a turnless one releases its turn', async () => {
			const { leg, ledger, atSpawn } = await run();
			expect(
				leg.crossProviderLegs.map((l) => [l.leg, l.status]),
				JSON.stringify(leg.crossProviderLegs.map((l) => [l.leg, l.assertion.detail]))
			).toEqual(ORDER.map((l) => [l, l === GAP ? 'not-evaluated' : 'passed']));
			expect(ledger.reservations.map((r) => r.leg)).toEqual([
				null,
				...ORDER.filter((l) => l !== GAP),
			]);
			for (const l of leg.crossProviderLegs) {
				const res = ledger.reservations.filter((r) => r.leg === l.leg);
				if (l.leg === GAP) {
					expect(res).toEqual([]);
					expect(l.reservationId).toBeNull();
					continue;
				}
				expect(res, l.leg).toHaveLength(1);
				expect(res[0].id, l.leg).toBe(l.reservationId);
				expect(res[0].caseId, l.leg).toBe(E11N.caseId);
				expect(res[0].provider, l.leg).toBe(destinationOf(l.leg));
				expect(res[0].turnAllowance, l.leg).toBe(1);
				expect(res[0].turnsUsed, l.leg).toBe(TURNLESS.includes(l.leg) ? 0 : 1);
				expect(res[0].state, l.leg).not.toBe('held');
				if (TURNLESS.includes(l.leg)) expect(res[0].state, l.leg).toBe('released');
				expect(l.settlement?.state, l.leg).toBe(res[0].state);
			}
			expect(ledger.turns).toBe(ledger.reservations.reduce((n, r) => n + r.turnsUsed, 0));
			expect(ledger.turns).toBe(2 + ORDER.length - TURNLESS.length - 1);
			expect(ledger.reservedUsd).toBe(0);
			// Every stand-in started while exactly one reservation was open; every resume after its turn was counted.
			expect(atSpawn.length).toBeGreaterThan(0);
			for (const s of atSpawn) {
				expect(s.held, JSON.stringify(s)).toHaveLength(1);
				if (s.resume) expect(s.held[0][1], JSON.stringify(s)).toBeGreaterThan(0);
			}
			const peerSpawns = atSpawn.filter((s) => s.bin !== 'grok' || s.resume);
			for (const s of peerSpawns.filter((x) => x.bin !== 'grok'))
				expect(String(s.held[0][0]), JSON.stringify(s)).toMatch(/^translation:grok-to-/);
			expect(atSpawn.filter((s) => s.bin === 'claude')).toHaveLength(4);
			expect(atSpawn.filter((s) => s.bin === 'codex')).toHaveLength(8);
		}, 120_000);

		it('a second run on the same ledger reserves nothing more and starts nothing: no E11 leg runs twice', async () => {
			const first = await run();
			const before = first.ledger.reservations.length;
			const turns = first.ledger.turns;
			const again = await run({ ledger: first.ledger });
			expect(again.atSpawn).toEqual([]);
			expect(again.ledger.reservations).toHaveLength(before);
			expect(again.ledger.turns).toBe(turns);
			for (const l of again.leg.crossProviderLegs) {
				expect(l.status, l.leg).not.toBe('passed');
				expect(l.spawned + l.paidRequests, l.leg).toBe(0);
			}
		}, 120_000);

		it('a translation reservation already held for a leg refuses that leg (leg-already-run) and the chain after it; the other directions still run', async () => {
			const config = translationConfig(60);
			const ledger = ledgerFor(config, E11N);
			const first = translationLegName('grok-to-claude-code', 'translate-resume');
			held(
				reserveTranslationLeg(
					ledger,
					config,
					E11N,
					preflightCrossProvider(E11N, config, {
						workspace: WORKSPACE,
						operatorHome: OPERATOR_HOME,
					}),
					{
						direction: 'grok-to-claude-code',
						leg: 'translate-resume',
						grokModel: PRICED,
						plan: planCaseReservation(E11N, config, { peersPerDirection: true }),
					},
					NOW
				)
			);
			const { leg, atSpawn } = await run({ ledger });
			const of = (id: string) => leg.crossProviderLegs.find((l) => l.leg === id)!;
			expect(of(first).status).toBe('not-run');
			expect(of(first).reasons.map((r) => r.id)).toEqual(['leg-already-run']);
			// Refused by the executor's own guard, before any reservation is attempted.
			expect(of(first).reasons[0].owner).toBe(CROSS_PROVIDER_LEGS_OWNER);
			expect(of(first).reservationId).toBeNull();
			expect(ledger.reservations.filter((r) => r.leg === first)).toHaveLength(1);
			const claudeChain = ORDER.filter(
				(l) => /:(reverse|round-trip-\d)$/.test(l) && l.includes('claude-code')
			);
			for (const id of claudeChain) {
				expect(of(id).status, id).toBe('not-run');
				expect(
					of(id).reasons.map((r) => r.id),
					id
				).toEqual(['round-trip-chain-unavailable']);
			}
			for (const id of ORDER.filter((l) => l !== first && !claudeChain.includes(l) && l !== GAP))
				expect(of(id).status, id).toBe('passed');
			// The Claude destination ran only its recover leg.
			expect(atSpawn.filter((s) => s.bin === 'claude')).toHaveLength(1);
		}, 120_000);

		it('flags off: no E11 leg reserves, counts or spawns', async () => {
			const { leg, ledger, atSpawn } = await run({ crossProviderLegs: false });
			expect(leg.status).toBe('not-run');
			expect(leg.crossProviderLegs).toEqual([]);
			expect(ledger.reservations).toEqual([]);
			expect(ledger.turns).toBe(0);
			expect(atSpawn).toEqual([]);
		}, 120_000);

		it('a run turn limit the earlier legs exhausted refuses the next translation reservation: unsent, uncounted, nothing spawned', async () => {
			const { leg, ledger, atSpawn } = await run({ maxTurns: 4 });
			const [a, b, c] = ORDER.map((id) => leg.crossProviderLegs.find((l) => l.leg === id)!);
			expect(a.status, a.assertion.detail).toBe('passed');
			expect(b.status, b.assertion.detail).toBe('passed');
			expect(c.status).toBe('not-run');
			expect(c.reservationId).toBeNull();
			expect(c.reasons.length).toBeGreaterThan(0);
			expect(c.spawned + c.paidRequests).toBe(0);
			expect(ledger.turns).toBe(4);
			expect(ledger.reservations.map((r) => r.leg)).toEqual([null, ORDER[0], ORDER[1]]);
			for (const l of leg.crossProviderLegs.slice(2)) {
				expect(l.status, l.leg).not.toBe('passed');
				expect(l.spawned + l.paidRequests, l.leg).toBe(0);
			}
			expect(atSpawn.filter((s) => s.bin !== 'grok')).toHaveLength(3);
		}, 120_000);
	});
});
