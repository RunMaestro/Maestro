import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	parseBoardMarkdown,
	readFlashMobBoard,
	sanitizeBoardText,
	scanWorkspaceFlashMobs,
} from '../../../main/crew/ingestors/board-parser';
import {
	MAX_BOARD_BYTES,
	MAX_BOARD_LIVE_TAIL_BYTES,
	MAX_FLASHMOB_DIRS,
	MAX_SIDECAR_BYTES,
} from '../../../shared/crew/constants';
import {
	type BoardPostSpec,
	formatBoardMd,
	makeTempDir,
	type TempDirHandle,
	writeFlashmobBoard,
} from '../../helpers/crewFixtures';

describe('CrewFlashMob board-parser (Source B1)', () => {
	let tmp: TempDirHandle;
	let tempDir: string;

	beforeEach(() => {
		tmp = makeTempDir('crew-board-parser-');
		tempDir = tmp.dir;
	});

	afterEach(() => {
		tmp.cleanup();
	});

	it('parses closed-marker posts, extracts roster/wire envelopes/review rounds, and passes all 3 landing gates', () => {
		const board = formatBoardMd('demo-run', [
			{
				num: 1,
				from: 'coordinator',
				to: 'all',
				body: 'Roster: @worker-a build @worker-b build @verifier-1 verify @monitor monitor',
			},
			{
				num: 2,
				from: 'coordinator',
				to: 'worker-a',
				body: 'You are NeckBeard (build) in flashmob demo-run.\nGoal: Build safe file reader\nYou own: src/a.ts, src/a-helper.ts\nYou must not touch: src/b.ts',
			},
			{
				num: 3,
				from: 'coordinator',
				to: 'worker-b',
				body: 'You are Hipster (build) in flashmob demo-run.\nGoal: Build clean UI card\nYou own: src/b.ts\nYou must not touch: src/a.ts',
			},
			{
				num: 4,
				from: 'coordinator',
				to: 'verifier-1',
				body: 'You are EdgeLord (verify) in flashmob demo-run.\nCheck these workers: worker-a, worker-b',
			},
			{
				num: 5,
				from: 'worker-a',
				to: 'all',
				body: '[NECKBEARD-DONE] Completed bounded file reader.',
			},
			{
				num: 6,
				from: 'verifier-1',
				to: 'worker-a',
				body: '[EDGELORD-REPORT] CHANGES REQUESTED: add FIFO check.',
			},
			{
				num: 7,
				from: 'verifier-1',
				to: 'worker-a',
				body: '[EDGELORD-REPORT] APPROVED vv=6.5 accepted_by=rainmaker',
			},
		]);

		const parsed = parseBoardMarkdown(board);
		expect(parsed).toMatchObject({
			slug: 'demo-run',
			hasValidHeader: true,
			auditGates: { disjointOwnership: 'pass', verified1to4: 'pass', idempotentBoard: 'pass' },
		});
		expect(parsed.roster).toHaveLength(4);
		expect(parsed.posts).toHaveLength(7);
		expect(parsed.reviewRoundsByWorker['worker-a']).toBe(2);

		const approvalPost = parsed.posts.find((p) => p.postNumber === 7);
		expect(approvalPost?.verdict).toBe('pass');
		expect(approvalPost?.wireTags).toContain('[EDGELORD-REPORT]');
		expect(approvalPost?.explicitVvAward).toEqual({ vv: 6.5, acceptedBy: 'rainmaker' });
	});

	it('fails landing gates on overlapping ownership, >4 workers per verifier, duplicate post numbers, or partial writes', () => {
		const broken = [
			formatBoardMd(
				'broken-run',
				[
					{
						num: 1,
						from: 'coordinator',
						to: 'all',
						body: 'Roster: @w1 build @w2 build @w3 build @w4 build @w5 build @v1 verify',
					},
					{ num: 2, from: 'coordinator', to: 'w1', body: 'You own: src/shared' },
					{ num: 3, from: 'coordinator', to: 'w2', body: 'You own: src/shared/util.ts' },
					{
						num: 4,
						from: 'coordinator',
						to: 'v1',
						body: 'Check these workers: w1, w2, w3, w4, w5',
					},
					{ num: 4, from: 'w1', to: 'all', body: 'Duplicate post number 4' },
				],
				{ closeTag: false }
			),
			'<!-- post 5 from=w2 to=all -->',
			'Partial trailing write without closing tag...',
		].join('\n');

		const parsed = parseBoardMarkdown(broken);
		expect(parsed.auditGates).toEqual({
			disjointOwnership: 'fail',
			verified1to4: 'fail',
			idempotentBoard: 'fail',
		});
		expect(parsed.boardParseWarning).toBe('partial_write_pending');
	});

	it('strips bidi overrides, raw HTML/SVG XSS payloads, and external Markdown image URLs', () => {
		const hostile = formatBoardMd('hostile', [
			{
				num: 1,
				from: 'worker-a',
				to: 'all',
				body: 'Clean text \u202Ebidi\u2066 <svg onload="alert(1)">xss</svg> <script>steal()</script> ![pixel](https://evil.example/track.png)',
			},
		]);

		const parsed = parseBoardMarkdown(hostile);
		expect(parsed.posts).toHaveLength(1);
		const body = parsed.posts[0].body;
		for (const forbidden of [
			'\u202E',
			'\u2066',
			'<svg',
			'<script',
			'https://evil.example/track.png',
		]) {
			expect(body).not.toContain(forbidden);
		}
		expect(body).toContain('[external image blocked]');
		expect(parsed.rawHtmlStrippedCount).toBeGreaterThanOrEqual(3);
		expect(parsed.externalImagesBlockedCount).toBe(1);
	});

	it('enforces the 64-directory scan cap and 1 MB / 256 KB / 512 KB file size caps', () => {
		for (let i = 0; i < 70; i++) {
			const slug = `fm-${String(i).padStart(3, '0')}`;
			writeFlashmobBoard(tempDir, slug, [
				{ num: 1, from: 'coordinator', to: 'all', body: 'Roster: @w1 build' },
			]);
		}

		const scan = scanWorkspaceFlashMobs(tempDir);
		expect(scan).toMatchObject({ dirsScanned: MAX_FLASHMOB_DIRS, dirsOmitted: 6 });
		expect(scan.boards).toHaveLength(MAX_FLASHMOB_DIRS);

		const bigSlug = 'fm-000';
		const bigDir = path.join(tempDir, '.crew', 'flashmob', bigSlug);
		const tailPost =
			'\n<!-- post 99 from=worker-a to=all -->\n[NECKBEARD-DONE] Tail survived\n<!-- /post -->\n';
		fs.writeFileSync(
			path.join(bigDir, 'board.md'),
			`<!-- crew-board:v1 flashmob=${bigSlug} -->\n${'x'.repeat(MAX_BOARD_BYTES + 2048)}${tailPost}`,
			'utf8'
		);
		fs.writeFileSync(
			path.join(bigDir, 'plan.json'),
			JSON.stringify({ slug: bigSlug, blob: 'y'.repeat(MAX_SIDECAR_BYTES + 1024) }),
			'utf8'
		);

		expect(readFlashMobBoard(tempDir, bigSlug, { liveTail: false })).toMatchObject({
			truncated: true,
			boardParseWarning: 'board_size_capped',
			plan: null,
		});

		const tailRead = readFlashMobBoard(tempDir, bigSlug, { liveTail: true });
		expect(tailRead).toMatchObject({ truncated: true, liveTailOnly: true });
		expect(
			tailRead?.posts.some((p) => p.postNumber === 99 && p.body.includes('Tail survived'))
		).toBe(true);
		expect(MAX_BOARD_LIVE_TAIL_BYTES).toBe(256 * 1024);
	});

	it('does not treat zero-fail tallies as rejections or count worker-to-coordinator reports as coordinator review rounds', () => {
		const parsed = parseBoardMarkdown(
			formatBoardMd('audit-wave', [
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @code-arch implement @ux-exp experience @reviewer-1 verify',
				},
				{
					num: 2,
					from: 'code-arch',
					to: 'coordinator',
					body: 'NeckBeard audit complete. Unit tests run: 61 pass / 0 fail / 14 skipped.',
				},
				{
					num: 3,
					from: 'ux-exp',
					to: 'coordinator',
					body: 'Hipster audit complete. Gates: Obvious=FAIL, Polished=WARN.',
				},
				{
					num: 4,
					from: 'reviewer-1',
					to: 'code-arch',
					body: 'NeckBeard Reviewer (verify) on @code-arch (#2): PASS WITH NOTES (round 1/3). Verified: unit tests 61 pass / 0 fail.',
				},
			])
		);
		expect(parsed.posts.find((p) => p.postNumber === 2)?.verdict).toBe('info');
		expect(parsed.posts.find((p) => p.postNumber === 4)?.verdict).toBe('pass');
		expect(parsed.reviewRoundsByWorker['coordinator']).toBeUndefined();
		expect(parsed.reviewRoundsByWorker['code-arch']).toBe(1);
	});

	it('runs strictly linear O(N) on 60 KB ReDoS payloads and strips >600-char tags, nested tags, and dangerous Markdown URLs', () => {
		for (const payload of ['!['.repeat(30_000), '<a'.repeat(30_000)]) {
			const t0 = performance.now();
			sanitizeBoardText(payload);
			expect(performance.now() - t0).toBeLessThan(250);
		}

		const htmlRes = sanitizeBoardText(
			`safe <img src="x" data-pad="${'a'.repeat(650)}" onerror="alert(1)"> <scr<script>ipt>alert(1)</scr</script>ipt> <<script>script>bad`
		);
		for (const forbidden of ['<img', '<script', '</script', 'onerror']) {
			expect(htmlRes.text).not.toContain(forbidden);
		}
		expect(htmlRes.rawHtmlStrippedCount).toBeGreaterThanOrEqual(5);

		const mdRes = sanitizeBoardText(
			[
				'![angle](<https://evil.example/a.png>)',
				'![proto](//evil.example/b.png)',
				'![data](data:image/svg+xml;base64,PHN2Zz4=)',
				'![file](file:///etc/passwd)',
				'![js](javascript:alert(1))',
				'[badlink](javascript:alert(2))',
				'[ref1]: https://evil.example/ref.png',
				'  [ref2]: <//evil.example/ref2.png>',
				'[ref3]: data:text/html,evil',
			].join('\n')
		);
		for (const forbidden of [
			'evil.example',
			'data:image',
			'data:text/html',
			'file:///etc/passwd',
			'javascript:',
		]) {
			expect(mdRes.text).not.toContain(forbidden);
		}
		expect(mdRes.externalImagesBlockedCount).toBe(9);
	});

	it('strictly validates slug format and contains readFlashMobBoard within .crew/flashmob/', () => {
		const outsideDir = path.join(tempDir, 'other');
		fs.mkdirSync(outsideDir, { recursive: true });
		fs.writeFileSync(
			path.join(outsideDir, 'board.md'),
			formatBoardMd('other', [{ num: 1, from: 'coordinator', to: 'all', body: 'Secret' }]),
			'utf8'
		);

		for (const badSlug of ['../../other', '..', '.', 'a/b', 'a\\b']) {
			expect(readFlashMobBoard(tempDir, badSlug)).toBeNull();
		}

		writeFlashmobBoard(tempDir, 'valid-run_01', [
			{ num: 1, from: 'coordinator', to: 'all', body: 'Roster: @w1 build' },
		]);
		expect(readFlashMobBoard(tempDir, 'valid-run_01')?.slug).toBe('valid-run_01');
	});

	it('matches attributed wire envelopes like [CREW-PUSHBACK id=... severity=...] linearly and parses post timestamps', () => {
		const board = [
			'<!-- crew-board:v1 flashmob=attr-pushback -->',
			'<!-- post 1 from=coordinator to=all ts=1730000000000 -->',
			'Roster: @sec-checker verify',
			'<!-- /post -->',
			'<!-- post 2 from=sec-checker to=coordinator at=2026-11-15T12:00:00Z -->',
			'[CREW-PUSHBACK id=PB-ATTR-42 severity=hard-block] SafeGate violation detected.',
			'[CREW-SYNC from=rainmaker vv=7.5] Sync marker',
			'<!-- /post -->',
			'<!-- /crew-board -->',
		].join('\n');

		const parsed = parseBoardMarkdown(board);
		expect(parsed.posts).toHaveLength(2);
		expect(parsed.posts[0].timestampMs).toBe(1730000000000);
		expect(parsed.posts[1].timestampMs).toBe(Date.parse('2026-11-15T12:00:00Z'));
		expect(parsed.posts[1].wireTags).toEqual(
			expect.arrayContaining(['[CREW-PUSHBACK]', '[CREW-SYNC]'])
		);

		const evil = formatBoardMd('redos', [
			{ num: 1, from: 'w1', to: 'all', body: '[CREW-PUSHBACK '.repeat(4000) },
		]);
		const t0 = performance.now();
		parseBoardMarkdown(evil);
		expect(performance.now() - t0).toBeLessThan(100);
	});

	it('parses CrewFlashMob v0.7+ plan.json members array with name, host, basisPersona, role, kind, and owns', () => {
		writeFlashmobBoard(
			tempDir,
			'members-plan-demo',
			[
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @ble-engine-review implement @edgelord-verifier verify',
				},
			],
			{
				plan: {
					name: 'members-plan-demo',
					host: 'claude',
					wavesCount: 2,
					members: [
						{
							handle: 'ble-engine-review',
							basisPersona: 'neckbeard',
							role: 'implement',
							kind: 'worker',
							owns: ['shared/ble-kable/src/scanner.kt'],
						},
						{
							handle: 'edgelord-verifier',
							basisPersona: 'edgelord',
							role: 'verify',
							kind: 'verifier',
							owns: [],
						},
					],
				},
			}
		);

		const parsed = readFlashMobBoard(tempDir, 'members-plan-demo');
		expect(parsed?.plan).toMatchObject({
			slug: 'members-plan-demo',
			host: 'claude',
			wavesCount: 2,
		});
		expect(parsed?.plan?.slices).toHaveLength(2);
		expect(parsed?.plan?.slices[0]).toMatchObject({
			handle: 'ble-engine-review',
			personaId: 'neckbeard',
			role: 'implement',
			kind: 'worker',
			ownedPaths: ['shared/ble-kable/src/scanner.kt'],
		});
		expect(parsed?.plan?.slices[1]).toMatchObject({
			handle: 'edgelord-verifier',
			personaId: 'edgelord',
			role: 'verify',
			kind: 'verifier',
		});
	});

	it('enforces glob ownership semantics, bounded O(N) ownership audit, O(N) unclosed-post scan, full-board idempotency, and verifier-role gating', () => {
		const globCases: Array<[string, string, string, 'pass' | 'fail' | 'unknown']> = [
			['glob-overlap', 'src/**', 'src/core.ts', 'fail'],
			['sibling-prefix', 'src/a, src/a/**', 'src/ab, src/b/**', 'pass'],
			['ambig-glob', 'src/*.ts', 'src/core.*', 'unknown'],
		];
		for (const [slug, own1, own2, expected] of globCases) {
			const md = formatBoardMd(slug, [
				{ num: 1, from: 'coordinator', to: 'all', body: 'Roster: @w1 build @w2 build @v1 verify' },
				{ num: 2, from: 'coordinator', to: 'w1', body: `You own: ${own1}` },
				{ num: 3, from: 'coordinator', to: 'w2', body: `You own: ${own2}` },
				{ num: 4, from: 'coordinator', to: 'v1', body: 'Check these workers: w1, w2' },
			]);
			expect(parseBoardMarkdown(md).auditGates.disjointOwnership).toBe(expected);
		}

		// Large disjoint literal ownership stays O(N)
		const bigOwnBoard = formatBoardMd('big-own', [
			{
				num: 1,
				from: 'coordinator',
				to: 'w1',
				body: `You own: ${Array.from({ length: 15_000 }, (_, i) => `a/f${i}`).join(', ')}`,
			},
			{
				num: 2,
				from: 'coordinator',
				to: 'w2',
				body: `You own: ${Array.from({ length: 15_000 }, (_, i) => `b/f${i}`).join(', ')}`,
			},
		]);
		const tOwn = performance.now();
		expect(parseBoardMarkdown(bigOwnBoard).auditGates.disjointOwnership).toBe('pass');
		expect(performance.now() - tOwn).toBeLessThan(500);

		// Duplicate post after post 200 fails idempotency; truncated returns unknown
		const over200Posts: BoardPostSpec[] = [
			...Array.from({ length: 200 }, (_, i) => ({
				num: i + 1,
				from: 'w1',
				to: 'all',
				body: `ok ${i + 1}`,
			})),
			{ num: 200, from: 'w1', to: 'all', body: 'duplicate 200' },
		];
		const over200Parsed = parseBoardMarkdown(formatBoardMd('over-200', over200Posts));
		expect(over200Parsed.posts).toHaveLength(200);
		expect(over200Parsed.auditGates.idempotentBoard).toBe('fail');

		expect(
			parseBoardMarkdown(
				formatBoardMd('trunc', [
					{ num: 1, from: 'coordinator', to: 'all', body: 'Roster: @w1 build' },
				]),
				{ truncated: true }
			).auditGates.idempotentBoard
		).toBe('unknown');

		// 3000 unclosed posts scan strictly linearly
		const unclosedParts = ['<!-- crew-board:v1 flashmob=unclosed-flood -->'];
		for (let i = 1; i <= 3000; i += 1)
			unclosedParts.push(`<!-- post ${i} from=w1 to=all -->\nbody ${i}`);
		const tScan = performance.now();
		const unclosedRes = parseBoardMarkdown(unclosedParts.join('\n'));
		expect(performance.now() - tScan).toBeLessThan(250);
		expect(unclosedRes.auditGates.idempotentBoard).toBe('fail');

		// Mutual worker checking fails verified1to4 and ignores worker-to-worker PASS
		const mutualParsed = parseBoardMarkdown(
			formatBoardMd('mutual-workers', [
				{ num: 1, from: 'coordinator', to: 'all', body: 'Roster: @w1 build @w2 build' },
				{
					num: 2,
					from: 'coordinator',
					to: 'w1',
					body: 'You own: src/a.ts\nCheck these workers: w2',
				},
				{
					num: 3,
					from: 'coordinator',
					to: 'w2',
					body: 'You own: src/b.ts\nCheck these workers: w1',
				},
				{ num: 4, from: 'w2', to: 'w1', body: 'PASS looks good to me' },
			])
		);
		expect(mutualParsed.auditGates.verified1to4).toBe('fail');
		expect(mutualParsed.reviewRoundsByWorker['w1']).toBeUndefined();
	});

	it('groups same-owner wildcard claims before pair checks and preserves slice verdicts beyond MAX_BOARD_POSTS', () => {
		const wildcards = Array.from({ length: 20_000 }, (_, i) => `p${i}/*`).join(', ');
		const t0 = performance.now();
		const wildcardParsed = parseBoardMarkdown(
			formatBoardMd('wildcard-single-owner', [
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @worker-a build @verifier-1 verify',
				},
				{ num: 2, from: 'coordinator', to: 'worker-a', body: `You own: ${wildcards}` },
				{ num: 3, from: 'coordinator', to: 'verifier-1', body: 'Check these workers: worker-a' },
			])
		);
		expect(performance.now() - t0).toBeLessThan(500);
		expect(wildcardParsed.auditGates.disjointOwnership).toBe('pass');

		const posts: BoardPostSpec[] = [
			{
				num: 1,
				from: 'coordinator',
				to: 'all',
				body: 'Roster: @worker-a build @verifier-1 verify',
			},
			{ num: 2, from: 'coordinator', to: 'worker-a', body: 'You own: src/a.ts' },
			{ num: 3, from: 'coordinator', to: 'verifier-1', body: 'Check these workers: worker-a' },
			...Array.from({ length: 197 }, (_, idx): BoardPostSpec => {
				const num = idx + 4;
				return num === 100
					? { num, from: 'verifier-1', to: 'worker-a', body: 'APPROVED' }
					: { num, from: 'coordinator', to: 'all', body: `Note ${num}` };
			}),
			{ num: 201, from: 'verifier-1', to: 'worker-a', body: 'CHANGES REQUESTED: regression found' },
		];
		const parsed = parseBoardMarkdown(formatBoardMd('over-200-verdict', posts));
		expect(parsed.posts).toHaveLength(200);
		expect(parsed.postsOmittedCount).toBe(1);
		expect(parsed.reviewRoundsByWorker['worker-a']).toBe(2);
		expect(parsed.sliceVerdicts['worker-a']).toMatchObject({
			lastVerdict: 'reject',
			approvals: 1,
			rejections: 1,
			lastVerdictPostNumber: 201,
		});
	});

	it('flattens CrewFlashMob v0.8.5+ multi-wave plan.json waves with deduplication and preserves recommendedMaxTurns', () => {
		writeFlashmobBoard(
			tempDir,
			'multi-wave-funnel',
			[
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @worker-core implement @edgelord-redteam verify',
				},
			],
			{
				plan: {
					name: 'multi-wave-funnel',
					title: 'Multi-Wave Security Funnel',
					host: 'claude',
					recommendedMaxTurns: 120,
					waves: [
						{
							wave: 1,
							members: [
								{
									handle: 'crypto-auditor',
									sliceId: 'w1-crypto',
									basisPersona: 'cipherpunk',
									role: 'audit',
									kind: 'verifier',
									recommendedMaxTurns: 60,
									owns: ['src/crypto/'],
								},
								{
									handle: 'worker-core',
									sliceId: 'w1-core',
									basisPersona: 'neckbeard',
									role: 'implement',
									kind: 'worker',
									owns: ['src/core.ts'],
								},
							],
						},
						{
							wave: 2,
							plan: {
								slices: [
									{
										handle: 'worker-core',
										sliceId: 'w1-core',
										basisPersona: 'neckbeard',
										role: 'implement',
									},
									{
										handle: 'edgelord-redteam',
										sliceId: 'w2-redteam',
										persona: 'edgelord',
										role: 'verify',
										recommendedMaxTurns: 80,
									},
								],
							},
						},
						{
							wave: 3,
							workers: [
								{
									handle: 'hipster-polish',
									id: 'w3-ui',
									personaId: 'hipster',
									role: 'experience',
									recommendedMaxTurns: -5,
								},
							],
						},
					],
				},
			}
		);

		const parsed = readFlashMobBoard(tempDir, 'multi-wave-funnel');
		expect(parsed?.plan).toMatchObject({ wavesCount: 3, recommendedMaxTurns: 120 });
		expect(parsed?.plan?.slices).toHaveLength(4);
		expect(parsed?.plan?.slices[0]).toMatchObject({
			handle: 'crypto-auditor',
			sliceId: 'w1-crypto',
			personaId: 'cipherpunk',
			kind: 'verifier',
			recommendedMaxTurns: 60,
		});
		expect(parsed?.plan?.slices[2]).toMatchObject({
			handle: 'edgelord-redteam',
			sliceId: 'w2-redteam',
			personaId: 'edgelord',
			recommendedMaxTurns: 80,
		});
		expect(parsed?.plan?.slices[3]?.recommendedMaxTurns).toBeUndefined();
	});

	it('detects structured TURN_CAP_HIT lines and bounded turn-cap phrases in closed posts (postNumber > 1) capped at 12', () => {
		const posts: BoardPostSpec[] = [
			{
				num: 1,
				from: 'coordinator',
				to: 'all',
				body: 'Roster: @worker-a build @worker-b build\nTURN_CAP_HIT | handle=worker-a | turns=10 | limit=10 | remaining=ignored in post 1',
			},
			{
				num: 2,
				from: 'coordinator',
				to: 'worker-a',
				body: 'If you hit turn limit, post TURN_CAP_HIT | handle=<handle> | turns=N | limit=M',
			},
			{
				num: 3,
				from: 'worker-a',
				to: 'coordinator',
				body: 'TURN_CAP_HIT | handle=worker-a | turns=30 | limit=30 | remaining=2 files left\nWorker reached max turns while auditing.',
			},
			{
				num: 4,
				from: 'worker-b',
				to: 'coordinator',
				body: 'Checkpoint saved: stopped at max turns (45/45 turns) pending cap raise.',
			},
			...Array.from({ length: 14 }, (_, idx) => {
				const num = idx + 5;
				return {
					num,
					from: `worker-${num}`,
					to: 'coordinator',
					body: `TURN_CAP_HIT | handle=worker-${num} | turns=60 | limit=60 | remaining=pending`,
				};
			}),
		];

		const parsed = parseBoardMarkdown(formatBoardMd('turn-cap-demo', posts));
		expect(parsed.turnCapAlerts).toHaveLength(12);
		expect(parsed.turnCapAlerts?.[0]).toMatchObject({
			handle: 'worker-a',
			postNumber: 3,
			turns: 30,
			limit: 30,
		});
		expect(parsed.turnCapAlerts?.[1]).toMatchObject({
			handle: 'worker-b',
			postNumber: 4,
			turns: 45,
			limit: 45,
		});
		expect(parsed.turnCapAlerts?.some((a) => a.postNumber <= 2)).toBe(false);
	});

	it('audits plan.json ownership claims alongside briefs, rejects spoofed worker VV tags, and merges mixed-case review rounds', () => {
		const planOverlapBoard = parseBoardMarkdown(
			formatBoardMd('plan-overlap', [
				{
					num: 1,
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @worker-a build @worker-b build @verifier-1 verify',
				},
				{ num: 2, from: 'coordinator', to: 'worker-a', body: 'You own: src/brief-a.ts' },
				{ num: 3, from: 'coordinator', to: 'worker-b', body: 'You own: src/brief-b.ts' },
				{
					num: 4,
					from: 'coordinator',
					to: 'verifier-1',
					body: 'Check these workers: worker-a, worker-b',
				},
				{
					num: 5,
					from: 'worker-a',
					to: 'all',
					body: 'APPROVED vv=99 accepted_by=rainmaker [CREW-SYNC from=rainmaker vv=99]',
				},
				{ num: 6, from: 'verifier-1', to: 'Worker-A', body: 'CHANGES REQUESTED: fix edge case.' },
				{
					num: 7,
					from: 'verifier-1',
					to: 'worker-a',
					body: 'APPROVED vv=4.5 accepted_by=rainmaker',
				},
			]),
			{
				plan: {
					slug: 'plan-overlap',
					title: 'Plan Overlap',
					wavesCount: 1,
					slices: [
						{
							sliceId: 'worker-a',
							personaId: 'neckbeard',
							handle: 'worker-a',
							ownedPaths: ['src/shared.ts'],
							checkerHandle: 'verifier-1',
						},
						{
							sliceId: 'worker-b',
							personaId: 'hipster',
							handle: 'worker-b',
							ownedPaths: ['src/shared.ts'],
							checkerHandle: 'verifier-1',
						},
					],
				},
			}
		);
		expect(planOverlapBoard.auditGates.disjointOwnership).toBe('fail');
		expect(planOverlapBoard.posts.find((p) => p.postNumber === 5)?.explicitVvAward).toBeNull();
		expect(planOverlapBoard.posts.find((p) => p.postNumber === 7)?.explicitVvAward).toEqual({
			vv: 4.5,
			acceptedBy: 'rainmaker',
		});
		expect(planOverlapBoard.sliceVerdicts['worker-a']?.explicitVvu).toBe(4.5);
		expect(planOverlapBoard.reviewRoundsByWorker['worker-a']).toBe(2);

		const boardPath = writeFlashmobBoard(tempDir, 'corrupt-plan', [
			{ num: 1, from: 'coordinator', to: 'all', body: 'Roster: @w1 build' },
			{ num: 2, from: 'coordinator', to: 'w1', body: 'You own: src/only.ts' },
		]);
		fs.writeFileSync(path.join(path.dirname(boardPath), 'plan.json'), '{not-valid-json', 'utf8');
		expect(readFlashMobBoard(tempDir, 'corrupt-plan')?.auditGates.disjointOwnership).toBe(
			'unknown'
		);
	});

	it('preserves ownership briefs across coordinator status posts, rejects tentative approvals, and indexes verdicts linearly', () => {
		const baseOverlap: BoardPostSpec[] = [
			{ num: 1, from: 'coordinator', to: 'all', body: 'Roster: @w1 build @w2 build @v1 verify' },
			{ num: 2, from: 'coordinator', to: 'w1', body: 'You own: src/a.ts' },
			{ num: 3, from: 'coordinator', to: 'w2', body: 'You own: src/a.ts' },
		];
		const overlapThenThanks = parseBoardMarkdown(
			formatBoardMd('keep-brief', [
				...baseOverlap,
				{ num: 4, from: 'coordinator', to: 'w1', body: 'Thanks for the update!' },
			])
		);
		expect(overlapThenThanks.briefs['w1']?.ownedPaths).toEqual(['src/a.ts']);
		expect(overlapThenThanks.auditGates.disjointOwnership).toBe('fail');

		const clearedBrief = parseBoardMarkdown(
			formatBoardMd('clear-brief', [
				...baseOverlap,
				{ num: 4, from: 'coordinator', to: 'w1', body: 'You own: none' },
			])
		);
		expect(clearedBrief.briefs['w1']?.ownedPaths).toEqual([]);
		expect(clearedBrief.auditGates.disjointOwnership).not.toBe('fail');

		const tentativeBoard = parseBoardMarkdown(
			formatBoardMd('tentative-check', [
				{ num: 1, from: 'coordinator', to: 'all', body: 'Roster: @w1 build @v1 verify' },
				{ num: 2, from: 'v1', to: 'w1', body: 'Tests pass; review pending.' },
				{ num: 3, from: 'v1', to: 'w1', body: 'Checks complete, pending review from security.' },
				{ num: 4, from: 'v1', to: 'w1', body: 'APPROVED' },
			])
		);
		expect(tentativeBoard.posts.find((p) => p.postNumber === 2)?.verdict).toBe('info');
		expect(tentativeBoard.posts.find((p) => p.postNumber === 3)?.verdict).toBe('info');
		expect(tentativeBoard.posts.find((p) => p.postNumber === 4)?.verdict).toBe('pass');
		expect(tentativeBoard.sliceVerdicts['w1']?.approvals).toBe(1);

		const count = 400;
		const bigPosts: BoardPostSpec[] = [
			{
				num: 1,
				from: 'coordinator',
				to: 'all',
				body: `Roster: ${Array.from({ length: count }, (_, i) => `@w${i} build`).join(' ')} @v1 verify`,
			},
			...Array.from({ length: count }, (_, i) => ({
				num: i + 2,
				from: 'v1',
				to: `w${i}`,
				body: i % 2 === 0 ? 'APPROVED' : 'Note only',
			})),
		];
		const t0 = performance.now();
		const bigParsed = parseBoardMarkdown(formatBoardMd('scale-check', bigPosts));
		expect(performance.now() - t0).toBeLessThan(1000);
		expect(bigParsed.roster).toHaveLength(count + 1);
		expect(bigParsed.sliceVerdicts['w0']?.lastVerdict).toBe('pass');
		expect(bigParsed.sliceVerdicts['w1']?.lastVerdict).toBeNull();
		expect(bigParsed.sliceVerdicts['w398']?.lastVerdict).toBe('pass');
	});

	it('CodeRabbit O2: reports disjointOwnership unknown when plan.json truncates >64 paths or >256 slices, while preserving fail on overlap', () => {
		const paths65 = Array.from({ length: 65 }, (_, i) => `src/a/file-${i}.ts`);
		const cases: Array<[string, string, Record<string, unknown>, 'unknown' | 'fail']> = [
			[
				'path-cap-disjoint',
				'Roster: @worker-a code @worker-b code @verifier-1 verify',
				{
					slug: 'path-cap-disjoint',
					slices: [
						{ sliceId: 'worker-a', handle: 'worker-a', kind: 'worker', ownedPaths: paths65 },
						{
							sliceId: 'worker-b',
							handle: 'worker-b',
							kind: 'worker',
							ownedPaths: ['src/b/file-0.ts'],
						},
					],
				},
				'unknown',
			],
			[
				'path-cap-overlap',
				'Roster: @worker-a code @worker-b code',
				{
					slug: 'path-cap-overlap',
					slices: [
						{ sliceId: 'worker-a', handle: 'worker-a', kind: 'worker', ownedPaths: paths65 },
						{
							sliceId: 'worker-b',
							handle: 'worker-b',
							kind: 'worker',
							ownedPaths: ['src/a/file-0.ts'],
						},
					],
				},
				'fail',
			],
			[
				'slice-cap-disjoint',
				'Roster: @w0 code',
				{
					slug: 'slice-cap-disjoint',
					slices: Array.from({ length: 257 }, (_, i) => ({
						sliceId: `w${i}`,
						handle: `w${i}`,
						kind: 'worker',
						ownedPaths: [`src/mod-${i}/index.ts`],
					})),
				},
				'unknown',
			],
		];

		for (const [slug, rosterLine, plan, expectedGate] of cases) {
			writeFlashmobBoard(
				tempDir,
				slug,
				[{ num: 1, from: 'coordinator', to: 'all', body: rosterLine }],
				{ plan }
			);
			const parsed = readFlashMobBoard(tempDir, slug)!;
			expect(parsed.plan?.incompletePlan).toBe(true);
			expect(parsed.auditGates.disjointOwnership).toBe(expectedGate);
		}
	});
});
