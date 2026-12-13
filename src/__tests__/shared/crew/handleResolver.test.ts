import { describe, expect, it } from 'vitest';
import { parseCrewHorizon } from '../../../shared/crew/constants';
import {
	classifyBoardPostForTelemetry,
	isBoardVerifierHandle,
	resolveCrewHandleToPersonaId,
} from '../../../shared/crew/handleResolver';

describe('Crew handleResolver', () => {
	it('preserves explicit custom persona IDs in briefPersonaName before affix inference', () => {
		expect(
			resolveCrewHandleToPersonaId('worker-1', {
				briefPersonaName: 'neckbeard-labs',
			})
		).toBe('neckbeard-labs');

		// Built-in aliases still resolve cleanly when exact
		expect(
			resolveCrewHandleToPersonaId('worker-1', {
				briefPersonaName: 'NeckBeard (code)',
			})
		).toBe('neckbeard');

		// Positional handles still use affix inference
		expect(resolveCrewHandleToPersonaId('neckbeard-s1')).toBe('neckbeard');
	});

	it('does not let a reviewer suffix override an explicit worker role in the roster', () => {
		const board = {
			slug: 'role-test',
			roster: [
				{ handle: 'neckbeard-reviewer', kind: 'worker' as const },
				{ handle: 'hipster', kind: 'worker' as const },
			],
			briefs: {},
		};

		expect(isBoardVerifierHandle('neckbeard-reviewer', board)).toBe(false);

		const classified = classifyBoardPostForTelemetry(board, {
			postNumber: 1,
			from: 'neckbeard-reviewer',
			to: 'hipster',
			verdict: 'pass',
		});
		expect(classified.kind).toBe('worker_post');
		if (classified.kind === 'worker_post') {
			expect(classified.workerHandle).toBe('neckbeard-reviewer');
		}
	});

	it('excludes monitor posts by roster role regardless of handle string while keeping verifiers', () => {
		const board = {
			slug: 'monitor-role-test',
			roster: [
				{ handle: 'ops-watch', kind: 'monitor' as const },
				{ handle: 'sec-auditor', kind: 'verifier' as const },
				{ handle: 'hipster', kind: 'worker' as const },
			],
			briefs: {},
		};

		const monitorPost = classifyBoardPostForTelemetry(board, {
			postNumber: 1,
			from: 'ops-watch',
			to: 'hipster',
			verdict: 'pass',
		});
		expect(monitorPost).toEqual({ kind: 'skip' });

		const verifierPost = classifyBoardPostForTelemetry(board, {
			postNumber: 2,
			from: 'sec-auditor',
			to: 'hipster',
			verdict: 'pass',
		});
		expect(verifierPost.kind).toBe('verifier_review');
		if (verifierPost.kind === 'verifier_review') {
			expect(verifierPost.reviewerHandle).toBe('sec-auditor');
			expect(verifierPost.workerHandle).toBe('hipster');
		}
	});

	it('preserves chained suffixes and resolves pathological repeating-suffix handles in linear time', () => {
		expect(resolveCrewHandleToPersonaId('neckbeard-s1-verifier')).toBe('neckbeard');
		expect(resolveCrewHandleToPersonaId('cipherpunk_w2_auditor')).toBe('cipherpunk');

		const adversarial = `zz${'-s1'.repeat(8000)}x`;
		const startMs = performance.now();
		const resolved = resolveCrewHandleToPersonaId(adversarial);
		const elapsedMs = performance.now() - startMs;

		expect(resolved).toBeNull();
		expect(elapsedMs).toBeLessThan(250);
	});

	it('trims leading and trailing hyphens in linear time on pathological internal hyphen runs', () => {
		const adversarialBrief = `a${'-'.repeat(20_000)}x`;
		const startMs = performance.now();
		const resolved = resolveCrewHandleToPersonaId('worker-1', {
			briefPersonaName: adversarialBrief,
		});
		const elapsedMs = performance.now() - startMs;

		expect(resolved).toBeNull();
		expect(elapsedMs).toBeLessThan(250);

		// Edge hyphens are still trimmed cleanly for valid aliases
		expect(
			resolveCrewHandleToPersonaId('worker-1', {
				briefPersonaName: '---NeckBeard---',
			})
		).toBe('neckbeard');
	});

	it('requires positive verifier evidence before reversing post direction to verifier_review', () => {
		const unrosteredBoard = {
			slug: 'no-roster',
			roster: [],
			briefs: {},
		};
		const classified = classifyBoardPostForTelemetry(unrosteredBoard, {
			postNumber: 1,
			from: 'neckbeard',
			to: 'hipster',
			verdict: 'pass',
		});
		expect(classified.kind).toBe('worker_post');
		if (classified.kind === 'worker_post') {
			expect(classified.workerHandle).toBe('neckbeard');
		}

		// Explicit checksWorkers relationship still classifies as verifier_review
		const explicitCheckBoard = {
			slug: 'explicit-check',
			roster: [],
			briefs: {
				neckbeard: { checksWorkers: ['hipster'] },
			},
		};
		const checked = classifyBoardPostForTelemetry(explicitCheckBoard, {
			postNumber: 2,
			from: 'neckbeard',
			to: 'hipster',
			verdict: 'pass',
		});
		expect(checked.kind).toBe('verifier_review');
		if (checked.kind === 'verifier_review') {
			expect(checked.reviewerHandle).toBe('neckbeard');
			expect(checked.workerHandle).toBe('hipster');
		}
	});

	it('CodeRabbit I15: uses roster roles to resolve direction when checksWorkers links are reciprocal', () => {
		const reciprocalBoard = {
			slug: 'reciprocal-links',
			roster: [
				{ handle: 'worker-a', kind: 'worker' as const },
				{ handle: 'verifier-b', kind: 'verifier' as const },
			],
			briefs: {
				'worker-a': { handle: 'worker-a', personaName: 'NeckBeard', checksWorkers: ['verifier-b'] },
				'verifier-b': {
					handle: 'verifier-b',
					personaName: 'EdgeLord',
					checksWorkers: ['worker-a'],
				},
			},
		};

		// Roster-confirmed verifier posting to worker MUST remain a verifier_review
		const verifierPass = classifyBoardPostForTelemetry(reciprocalBoard, {
			postNumber: 1,
			from: 'verifier-b',
			to: 'worker-a',
			verdict: 'pass',
		});
		expect(verifierPass.kind).toBe('verifier_review');
		if (verifierPass.kind === 'verifier_review') {
			expect(verifierPass.reviewerHandle).toBe('verifier-b');
			expect(verifierPass.workerHandle).toBe('worker-a');
		}

		// Worker posting to verifier MUST remain a worker_post handoff
		const workerHandoff = classifyBoardPostForTelemetry(reciprocalBoard, {
			postNumber: 2,
			from: 'worker-a',
			to: 'verifier-b',
			verdict: 'pass',
		});
		expect(workerHandoff.kind).toBe('worker_post');
		if (workerHandoff.kind === 'worker_post') {
			expect(workerHandoff.workerHandle).toBe('worker-a');
		}
	});

	it('CodeRabbit O5: prevents an opted-in persona pack displayName collision from hijacking exact canonical persona ID lookups', () => {
		const collidingCustomPack = [
			{
				id: 'custom-arch',
				handle: 'CustomArch',
				displayName: 'NeckBeard',
			},
		];

		expect(resolveCrewHandleToPersonaId('neckbeard', { knownPersonas: collidingCustomPack })).toBe(
			'neckbeard'
		);
		expect(resolveCrewHandleToPersonaId('NeckBeard', { knownPersonas: collidingCustomPack })).toBe(
			'neckbeard'
		);
		expect(
			resolveCrewHandleToPersonaId('neckbeard-s1', { knownPersonas: collidingCustomPack })
		).toBe('neckbeard');
		// Non-colliding custom ID and handle still resolve to custom-arch
		expect(
			resolveCrewHandleToPersonaId('custom-arch', { knownPersonas: collidingCustomPack })
		).toBe('custom-arch');
		expect(resolveCrewHandleToPersonaId('CustomArch', { knownPersonas: collidingCustomPack })).toBe(
			'custom-arch'
		);
	});

	it('CodeRabbit I35: parseCrewHorizon ignores inherited Object.prototype keys', () => {
		expect(parseCrewHorizon('constructor')).toBeNull();
		expect(parseCrewHorizon('__proto__')).toBeNull();
		expect(parseCrewHorizon('toString')).toBeNull();
		expect(parseCrewHorizon('valueOf')).toBeNull();
		expect(parseCrewHorizon('1w')).toBe('week');
		expect(parseCrewHorizon('1m')).toBe('month');
		expect(parseCrewHorizon('quarter')).toBe('quarter');
	});
});
