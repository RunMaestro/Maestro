import { describe, expect, it } from 'vitest';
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
});
