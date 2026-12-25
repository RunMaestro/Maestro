/**
 * @file derivePortfolio.test.ts
 * @description Tests for the pure portfolio derivation: founder-ask ordering,
 * grouping running and verified tasks by program, and results reading only the
 * brief's verified list.
 */

import { describe, it, expect } from 'vitest';
import {
	derivePortfolio,
	deriveResults,
	type PortfolioSnapshot,
} from '../../../../renderer/components/PianolaDashboard/programs';
import type { Session } from '../../../../renderer/types';
import { session } from './fixtures';
import type {
	PianolaAsk,
	PianolaAskSeverity,
	PianolaBrief,
	PianolaBriefVerified,
	PianolaProgram,
} from '../../../../shared/pianola/pianola-programs';

const at = (minute: number): string => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

function ask(
	id: string,
	severity: PianolaAskSeverity,
	minute: number,
	over: Partial<PianolaAsk> = {}
) {
	return {
		id,
		createdAt: at(minute),
		updatedAt: at(minute),
		title: `ask ${id}`,
		detail: '',
		severity,
		dedupeKey: `unknown:global`,
		status: 'open',
		...over,
	} satisfies PianolaAsk;
}

function program(id: string, title: string, over: Partial<PianolaProgram> = {}): PianolaProgram {
	return {
		id,
		title,
		root: '/r',
		roles: {},
		charter: { maxConcurrent: 1, maxAttempts: 1, validationRequired: true },
		status: 'active',
		createdAt: 0,
		updatedAt: 0,
		...over,
	};
}

function brief(over: Partial<PianolaBrief> = {}): PianolaBrief {
	return { generatedAt: at(0), needsMe: [], inFlight: [], verified: [], programs: [], ...over };
}

function verified(taskId: string, minute: number, programId?: string): PianolaBriefVerified {
	return {
		programId,
		planId: 'plan',
		planTitle: 'Plan',
		taskId,
		taskTitle: `task ${taskId}`,
		checkName: 'independent-validation',
		completedAt: at(minute),
	};
}

function portfolio(snapshot: Partial<PortfolioSnapshot>, sessions: Session[] = []) {
	const full: PortfolioSnapshot = { brief: null, asks: [], programs: [], ...snapshot };
	return derivePortfolio(full, sessions);
}

describe('derivePortfolio', () => {
	it('orders open asks by severity, then oldest first, and drops settled ones', () => {
		const { asks } = portfolio({
			asks: [
				ask('low-old', 'low', 1),
				ask('high-new', 'high', 9),
				ask('critical', 'critical', 5),
				ask('high-old', 'high', 2),
				ask('resolved', 'critical', 0, { status: 'resolved' }),
			],
		});
		expect(asks.map((a) => a.id)).toEqual(['critical', 'high-old', 'high-new', 'low-old']);
	});

	it('names an ask by its program title', () => {
		const { asks } = portfolio({
			asks: [ask('a', 'medium', 1, { programId: 'p1' })],
			programs: [program('p1', 'Checkout')],
		});
		expect(asks[0].programTitle).toBe('Checkout');
	});

	it('groups running tasks by program and links one to its agent only while that agent exists', () => {
		const task = {
			planId: 'plan',
			planTitle: 'Plan A',
			taskTitle: 'Build form',
			status: 'fixing' as const,
			tabId: 'dev-tab',
		};
		const { running } = portfolio(
			{
				programs: [program('p-b', 'Beta program'), program('p-a', 'Alpha program')],
				brief: brief({
					inFlight: [
						{ ...task, programId: 'p-b', taskId: 't1', agentId: 'gone' },
						{ ...task, programId: 'p-a', taskId: 't2', agentId: 'dev' },
						{ ...task, taskId: 't3' },
					],
				}),
			},
			[session({ id: 'dev', name: 'Dev' })]
		);
		expect(running.map((group) => group.programTitle)).toEqual([
			'Alpha program',
			'Beta program',
			undefined,
		]);
		expect(running[0].rows[0]).toMatchObject({
			agentId: 'dev',
			agentName: 'Dev',
			tabId: 'dev-tab',
			fixing: true,
		});
		expect(running[1].rows[0].agentId).toBeUndefined();
	});

	it('takes Results only from the brief verified list, never from in-flight or needs items', () => {
		const { results } = portfolio({
			brief: brief({
				inFlight: [
					{
						planId: 'plan',
						planTitle: 'Plan',
						taskId: 't1',
						taskTitle: 'still running',
						status: 'running',
					},
				],
				needsMe: [{ kind: 'needs_review', id: 'plan:t2', title: 'awaiting review', since: at(1) }],
			}),
		});
		expect(results).toEqual([]);
	});
});

describe('deriveResults', () => {
	it('groups verified tasks by program, newest first, with the proving check', () => {
		const groups = deriveResults(
			[verified('old', 1, 'p1'), verified('loose', 3), verified('new', 5, 'p1')],
			new Map([['p1', 'Checkout']])
		);
		expect(groups.map((g) => g.programTitle)).toEqual(['Checkout', undefined]);
		expect(groups[0].rows.map((r) => r.taskTitle)).toEqual(['task new', 'task old']);
		expect(groups[0].rows[0].checkName).toBe('independent-validation');
		expect(groups[0].rows[0].completedAt).toBe(Date.parse(at(5)));
	});

	it('is empty when nothing is verified', () => {
		expect(deriveResults([])).toEqual([]);
	});
});
