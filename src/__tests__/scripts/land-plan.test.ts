import { describe, expect, it } from 'vitest';
import {
	authorTab,
	failedTestFiles,
	firstFailing,
	higherBranches,
	namedFiles,
	stalePackages,
} from '../../../scripts/lib/land-plan.mjs';

describe('failedTestFiles', () => {
	it('reads each failed file once from coloured vitest output', () => {
		const output = [
			' ✓  node  src/__tests__/ok.test.ts (3 tests)',
			'\x1b[41m\x1b[1m FAIL \x1b[22m\x1b[49m \x1b[30m\x1b[42m node \x1b[49m\x1b[39m src/__tests__/scripts/heavy-check.test.ts\x1b[2m > \x1b[22mthe lock\x1b[2m > \x1b[22mqueues',
			' FAIL   node  src/__tests__/scripts/heavy-check.test.ts > the lock > is freed',
			' FAIL  |jsdom| src/__tests__/renderer/App.test.tsx [ src/__tests__/renderer/App.test.tsx ]',
			'expected FAIL in src/__tests__/quoted.test.ts',
		].join('\n');
		expect(failedTestFiles(output)).toEqual([
			'src/__tests__/scripts/heavy-check.test.ts',
			'src/__tests__/renderer/App.test.tsx',
		]);
	});
});

describe('namedFiles', () => {
	it('keeps the changed files that Prettier or tsc complains about', () => {
		const output = "[warn] src/a.ts\nsrc/b.ts(3,1): error TS2322: Type 'x'";
		expect(namedFiles(output, ['src/a.ts', 'src/b.ts', 'src/c.ts'])).toEqual([
			'src/a.ts',
			'src/b.ts',
		]);
	});
});

describe('firstFailing', () => {
	it('finds every possible breaking commit without running the last one', async () => {
		for (let size = 1; size <= 9; size++) {
			const commits = Array.from({ length: size }, (_, i) => i);
			for (const breaking of commits) {
				const ran: number[] = [];
				const found = await firstFailing(commits, async (commit: number) => {
					ran.push(commit);
					return commit >= breaking;
				});
				expect(found).toBe(breaking);
				expect(ran).not.toContain(size - 1);
				expect(ran.length).toBeLessThanOrEqual(Math.ceil(Math.log2(size)));
			}
		}
	});
});

describe('stalePackages', () => {
	it('names wrong and missing packages, and accepts what npm may leave out', () => {
		const lockfile = {
			packages: {
				'': { version: '1.0.0' },
				'node_modules/same': { version: '1.0.0' },
				'node_modules/old': { version: '2.0.0' },
				'node_modules/missing': { version: '1.0.0' },
				'node_modules/other-os': { version: '1.0.0', optional: true },
			},
		};
		const installed = {
			packages: {
				'node_modules/same': { version: '1.0.0' },
				'node_modules/old': { version: '1.0.0' },
			},
		};
		expect(stalePackages(lockfile, installed)).toEqual([
			'node_modules/old',
			'node_modules/missing',
		]);
	});
});

describe('authorTab', () => {
	const agents = [
		{ id: 'rc', cwd: '/repo/rc' },
		{ id: 'elsewhere', cwd: '/other' },
	];
	const hit = (over: object) => ({
		agentId: 'rc',
		tabId: 'author',
		speaker: 'Agent',
		closed: false,
		timestamp: 2,
		...over,
	});

	it('takes the first agent that named the commit, not the ones that talk about it', () => {
		const hits = [
			hit({ tabId: 'later', timestamp: 9 }),
			hit({}),
			hit({ tabId: 'user', speaker: 'You', timestamp: 1 }),
			hit({ tabId: 'other', agentId: 'elsewhere', timestamp: 1 }),
		];
		expect(authorTab(hits, agents, ['/repo/rc'])).toEqual({ agentId: 'rc', tabId: 'author' });
	});

	it('does not pick a closed tab: a prompt sent there is lost', () => {
		expect(authorTab([hit({ closed: true })], agents, ['/repo/rc'])).toBeNull();
	});
});

it('lets commits move only from main to rc to acappella', () => {
	expect(higherBranches('main')).toEqual(['rc', 'acappella']);
	expect(higherBranches('rc')).toEqual(['acappella']);
	expect(higherBranches('acappella')).toEqual([]);
});
