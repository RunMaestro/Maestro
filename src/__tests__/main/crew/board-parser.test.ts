import * as fs from 'fs';
import * as os from 'os';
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

describe('CrewFlashMob board-parser (Source B1)', () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-board-parser-'));
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it('has zero electron imports (Electron-free invariant)', () => {
		const src = fs.readFileSync(
			path.resolve(__dirname, '../../../main/crew/ingestors/board-parser.ts'),
			'utf8'
		);
		expect(src).not.toMatch(/from\s+['"]electron['"]/);
		expect(src).not.toMatch(/require\(['"]electron['"]\)/);
	});

	it('parses closed-marker posts, extracts roster/wire envelopes/review rounds, and passes all 3 landing gates', () => {
		const board = [
			'<!-- crew-board:v1 flashmob=demo-run -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @worker-a build @worker-b build @verifier-1 verify @monitor monitor',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=worker-a -->',
			'You are NeckBeard (build) in flashmob demo-run.',
			'Goal: Build safe file reader',
			'You own: src/a.ts, src/a-helper.ts',
			'You must not touch: src/b.ts',
			'<!-- /post -->',
			'<!-- post 3 from=coordinator to=worker-b -->',
			'You are Hipster (build) in flashmob demo-run.',
			'Goal: Build clean UI card',
			'You own: src/b.ts',
			'You must not touch: src/a.ts',
			'<!-- /post -->',
			'<!-- post 4 from=coordinator to=verifier-1 -->',
			'You are EdgeLord (verify) in flashmob demo-run.',
			'Check these workers: worker-a, worker-b',
			'<!-- /post -->',
			'<!-- post 5 from=worker-a to=all -->',
			'[NECKBEARD-DONE] Completed bounded file reader.',
			'<!-- /post -->',
			'<!-- post 6 from=verifier-1 to=worker-a -->',
			'[EDGELORD-REPORT] CHANGES REQUESTED: add FIFO check.',
			'<!-- /post -->',
			'<!-- post 7 from=verifier-1 to=worker-a -->',
			'[EDGELORD-REPORT] APPROVED vv=6.5 accepted_by=rainmaker',
			'<!-- /post -->',
			'<!-- /crew-board -->',
		].join('\n');

		const parsed = parseBoardMarkdown(board);
		expect(parsed.slug).toBe('demo-run');
		expect(parsed.hasValidHeader).toBe(true);
		expect(parsed.roster).toHaveLength(4);
		expect(parsed.posts).toHaveLength(7);
		expect(parsed.auditGates).toEqual({
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		});
		expect(parsed.reviewRoundsByWorker['worker-a']).toBe(2);

		const approvalPost = parsed.posts.find((p) => p.postNumber === 7);
		expect(approvalPost?.verdict).toBe('pass');
		expect(approvalPost?.wireTags).toContain('[EDGELORD-REPORT]');
		expect(approvalPost?.explicitVvAward).toEqual({ vv: 6.5, acceptedBy: 'rainmaker' });
	});

	it('fails landing gates on overlapping ownership, >4 workers per verifier, duplicate post numbers, or partial writes', () => {
		const broken = [
			'<!-- crew-board:v1 flashmob=broken-run -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @w1 build @w2 build @w3 build @w4 build @w5 build @v1 verify',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=w1 -->',
			'You own: src/shared',
			'<!-- /post -->',
			'<!-- post 3 from=coordinator to=w2 -->',
			'You own: src/shared/util.ts',
			'<!-- /post -->',
			'<!-- post 4 from=coordinator to=v1 -->',
			'Check these workers: w1, w2, w3, w4, w5',
			'<!-- /post -->',
			'<!-- post 4 from=w1 to=all -->',
			'Duplicate post number 4',
			'<!-- /post -->',
			'<!-- post 5 from=w2 to=all -->',
			'Partial trailing write without closing tag...',
		].join('\n');

		const parsed = parseBoardMarkdown(broken);
		expect(parsed.auditGates.disjointOwnership).toBe('fail');
		expect(parsed.auditGates.verified1to4).toBe('fail');
		expect(parsed.auditGates.idempotentBoard).toBe('fail');
		expect(parsed.boardParseWarning).toBe('partial_write_pending');
	});

	it('strips bidi overrides, raw HTML/SVG XSS payloads, and external Markdown image URLs', () => {
		const hostile = [
			'<!-- crew-board:v1 flashmob=hostile -->',
			'<!-- post 1 from=worker-a to=all -->',
			'Clean text \u202Ebidi\u2066 <svg onload="alert(1)">xss</svg> <script>steal()</script> ![pixel](https://evil.example/track.png)',
			'<!-- /post -->',
		].join('\n');

		const parsed = parseBoardMarkdown(hostile);
		expect(parsed.posts).toHaveLength(1);
		const body = parsed.posts[0].body;
		expect(body).not.toContain('\u202E');
		expect(body).not.toContain('\u2066');
		expect(body).not.toContain('<svg');
		expect(body).not.toContain('<script');
		expect(body).not.toContain('https://evil.example/track.png');
		expect(body).toContain('[external image blocked]');
		expect(parsed.rawHtmlStrippedCount).toBeGreaterThanOrEqual(3);
		expect(parsed.externalImagesBlockedCount).toBe(1);
	});

	it('enforces the 64-directory scan cap and 1 MB / 256 KB / 512 KB file size caps', () => {
		const fmRoot = path.join(tempDir, '.crew', 'flashmob');
		fs.mkdirSync(fmRoot, { recursive: true });

		// Create 70 flashmob directories (> MAX_FLASHMOB_DIRS = 64)
		for (let i = 0; i < 70; i++) {
			const slug = `fm-${String(i).padStart(3, '0')}`;
			const dir = path.join(fmRoot, slug);
			fs.mkdirSync(dir);
			fs.writeFileSync(
				path.join(dir, 'board.md'),
				`<!-- crew-board:v1 flashmob=${slug} -->\n<!-- post 1 from=coordinator to=all -->\nRoster: @w1 build\n<!-- /post -->\n`,
				'utf8'
			);
		}

		const scan = scanWorkspaceFlashMobs(tempDir);
		expect(scan.dirsScanned).toBe(MAX_FLASHMOB_DIRS);
		expect(scan.dirsOmitted).toBe(6);
		expect(scan.boards).toHaveLength(MAX_FLASHMOB_DIRS);

		// Oversized board (> 1 MB) + oversized plan.json (> 512 KB)
		const bigSlug = 'fm-000';
		const bigDir = path.join(fmRoot, bigSlug);
		const header = `<!-- crew-board:v1 flashmob=${bigSlug} -->\n`;
		const filler = 'x'.repeat(MAX_BOARD_BYTES + 2048);
		const tailPost =
			'\n<!-- post 99 from=worker-a to=all -->\n[NECKBEARD-DONE] Tail survived\n<!-- /post -->\n';
		fs.writeFileSync(path.join(bigDir, 'board.md'), header + filler + tailPost, 'utf8');
		fs.writeFileSync(
			path.join(bigDir, 'plan.json'),
			JSON.stringify({ slug: bigSlug, blob: 'y'.repeat(MAX_SIDECAR_BYTES + 1024) }),
			'utf8'
		);

		const headRead = readFlashMobBoard(tempDir, bigSlug, { liveTail: false });
		expect(headRead?.truncated).toBe(true);
		expect(headRead?.boardParseWarning).toBe('board_size_capped');
		// Oversized plan.json (> 512 KB) fails closed to null
		expect(headRead?.plan).toBeNull();

		const tailRead = readFlashMobBoard(tempDir, bigSlug, { liveTail: true });
		expect(tailRead?.truncated).toBe(true);
		expect(tailRead?.liveTailOnly).toBe(true);
		expect(
			tailRead?.posts.some((p) => p.postNumber === 99 && p.body.includes('Tail survived'))
		).toBe(true);
		expect(MAX_BOARD_LIVE_TAIL_BYTES).toBe(256 * 1024);
	});

	it('does not treat zero-fail tallies as rejections or count worker-to-coordinator reports as coordinator review rounds', () => {
		const board = [
			'<!-- crew-board:v1 flashmob=audit-wave -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @code-arch implement @ux-exp experience @reviewer-1 verify',
			'<!-- /post -->',
			'<!-- post 2 from=code-arch to=coordinator -->',
			'NeckBeard audit complete. Unit tests run: 61 pass / 0 fail / 14 skipped.',
			'<!-- /post -->',
			'<!-- post 3 from=ux-exp to=coordinator -->',
			'Hipster audit complete. Gates: Obvious=FAIL, Polished=WARN.',
			'<!-- /post -->',
			'<!-- post 4 from=reviewer-1 to=code-arch -->',
			'NeckBeard Reviewer (verify) on @code-arch (#2): PASS WITH NOTES (round 1/3). Verified: unit tests 61 pass / 0 fail.',
			'<!-- /post -->',
			'<!-- /crew-board -->',
		].join('\n');

		const parsed = parseBoardMarkdown(board);
		expect(parsed.posts.find((p) => p.postNumber === 2)?.verdict).toBe('pass');
		expect(parsed.posts.find((p) => p.postNumber === 4)?.verdict).toBe('pass');
		expect(parsed.reviewRoundsByWorker['coordinator']).toBeUndefined();
		expect(parsed.reviewRoundsByWorker['code-arch']).toBe(1);
	});

	it('runs strictly linear O(N) on 60 KB ReDoS payloads and strips >600-char tags, nested tags, and dangerous Markdown URLs', () => {
		// 60 KB repeated `![` and 60 KB repeated `<a` must complete in linear time (< 250ms under load)
		const repeatedImg = '!['.repeat(30_000);
		const t0 = performance.now();
		sanitizeBoardText(repeatedImg);
		expect(performance.now() - t0).toBeLessThan(250);

		const repeatedTag = '<a'.repeat(30_000);
		const t1 = performance.now();
		sanitizeBoardText(repeatedTag);
		expect(performance.now() - t1).toBeLessThan(250);

		// Long >600-char HTML tag and nested tag reconstruction (<scr<script>ipt>, <<script>script>)
		const longImgTag = `<img src="x" data-pad="${'a'.repeat(650)}" onerror="alert(1)">`;
		const nestedTag = '<scr<script>ipt>alert(1)</scr</script>ipt> <<script>script>bad';
		const htmlRes = sanitizeBoardText(`safe ${longImgTag} ${nestedTag}`);
		expect(htmlRes.text).not.toContain('<img');
		expect(htmlRes.text).not.toContain('<script');
		expect(htmlRes.text).not.toContain('</script');
		expect(htmlRes.text).not.toContain('onerror');
		expect(htmlRes.rawHtmlStrippedCount).toBeGreaterThanOrEqual(5);

		// Reference-style definitions, angle-bracketed URLs, protocol-relative, data:, file://, javascript:
		const mdPayload = [
			'![angle](<https://evil.example/a.png>)',
			'![proto](//evil.example/b.png)',
			'![data](data:image/svg+xml;base64,PHN2Zz4=)',
			'![file](file:///etc/passwd)',
			'![js](javascript:alert(1))',
			'[badlink](javascript:alert(2))',
			'[ref1]: https://evil.example/ref.png',
			'  [ref2]: <//evil.example/ref2.png>',
			'[ref3]: data:text/html,evil',
		].join('\n');
		const mdRes = sanitizeBoardText(mdPayload);
		expect(mdRes.text).not.toContain('evil.example');
		expect(mdRes.text).not.toContain('data:image');
		expect(mdRes.text).not.toContain('data:text/html');
		expect(mdRes.text).not.toContain('file:///etc/passwd');
		expect(mdRes.text).not.toContain('javascript:');
		expect(mdRes.externalImagesBlockedCount).toBe(9);
	});

	it('strictly validates slug format and contains readFlashMobBoard within .crew/flashmob/', () => {
		const fmRoot = path.join(tempDir, '.crew', 'flashmob');
		fs.mkdirSync(fmRoot, { recursive: true });

		// Create a decoy board outside .crew/flashmob/ (at workspaceRoot/other/board.md)
		const outsideDir = path.join(tempDir, 'other');
		fs.mkdirSync(outsideDir, { recursive: true });
		fs.writeFileSync(
			path.join(outsideDir, 'board.md'),
			'<!-- crew-board:v1 flashmob=other -->\n<!-- post 1 from=coordinator to=all -->\nSecret\n<!-- /post -->\n',
			'utf8'
		);

		expect(readFlashMobBoard(tempDir, '../../other')).toBeNull();
		expect(readFlashMobBoard(tempDir, '..')).toBeNull();
		expect(readFlashMobBoard(tempDir, '.')).toBeNull();
		expect(readFlashMobBoard(tempDir, 'a/b')).toBeNull();
		expect(readFlashMobBoard(tempDir, 'a\\b')).toBeNull();

		// Valid slug inside .crew/flashmob/ still works
		const validDir = path.join(fmRoot, 'valid-run_01');
		fs.mkdirSync(validDir, { recursive: true });
		fs.writeFileSync(
			path.join(validDir, 'board.md'),
			'<!-- crew-board:v1 flashmob=valid-run_01 -->\n<!-- post 1 from=coordinator to=all -->\nRoster: @w1 build\n<!-- /post -->\n',
			'utf8'
		);
		const valid = readFlashMobBoard(tempDir, 'valid-run_01');
		expect(valid).not.toBeNull();
		expect(valid?.slug).toBe('valid-run_01');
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
		expect(parsed.posts[1].wireTags).toContain('[CREW-PUSHBACK]');
		expect(parsed.posts[1].wireTags).toContain('[CREW-SYNC]');

		// Pathological unclosed attributed wire tag must remain strictly linear (no ReDoS)
		const evil = `<!-- crew-board:v1 flashmob=redos -->\n<!-- post 1 from=w1 to=all -->\n${'[CREW-PUSHBACK '.repeat(4000)}\n<!-- /post -->\n`;
		const t0 = performance.now();
		parseBoardMarkdown(evil);
		expect(performance.now() - t0).toBeLessThan(100);
	});

	it('parses CrewFlashMob v0.7+ plan.json members array with name, host, basisPersona, role, kind, and owns', () => {
		const fmDir = path.join(tempDir, '.crew', 'flashmob', 'members-plan-demo');
		fs.mkdirSync(fmDir, { recursive: true });
		fs.writeFileSync(
			path.join(fmDir, 'plan.json'),
			JSON.stringify(
				{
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
				null,
				2
			),
			'utf8'
		);
		fs.writeFileSync(
			path.join(fmDir, 'board.md'),
			'<!-- crew-board:v1 flashmob=members-plan-demo -->\n<!-- post 1 from=coordinator to=all -->\nRoster: @ble-engine-review implement @edgelord-verifier verify\n<!-- /post -->\n',
			'utf8'
		);

		const parsed = readFlashMobBoard(tempDir, 'members-plan-demo');
		expect(parsed).not.toBeNull();
		expect(parsed?.plan?.slug).toBe('members-plan-demo');
		expect(parsed?.plan?.host).toBe('claude');
		expect(parsed?.plan?.wavesCount).toBe(2);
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
		// 1. Glob ownership overlap (`src/**` vs `src/core.ts` -> fail; `src/a` vs `src/ab` -> pass; `src/a/**` vs `src/b/**` -> pass)
		const globOverlapBoard = [
			'<!-- crew-board:v1 flashmob=glob-overlap -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @w1 build @w2 build @v1 verify',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=w1 -->',
			'You own: src/**',
			'<!-- /post -->',
			'<!-- post 3 from=coordinator to=w2 -->',
			'You own: src/core.ts',
			'<!-- /post -->',
			'<!-- post 4 from=coordinator to=v1 -->',
			'Check these workers: w1, w2',
			'<!-- /post -->',
		].join('\n');
		expect(parseBoardMarkdown(globOverlapBoard).auditGates.disjointOwnership).toBe('fail');

		const siblingPrefixBoard = [
			'<!-- crew-board:v1 flashmob=sibling-prefix -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @w1 build @w2 build @v1 verify',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=w1 -->',
			'You own: src/a, src/a/**',
			'<!-- /post -->',
			'<!-- post 3 from=coordinator to=w2 -->',
			'You own: src/ab, src/b/**',
			'<!-- /post -->',
		].join('\n');
		expect(parseBoardMarkdown(siblingPrefixBoard).auditGates.disjointOwnership).toBe('pass');

		// 2. Ambiguous wildcard patterns that cannot be proven disjoint return unknown (never false pass)
		const ambiguousGlobBoard = [
			'<!-- crew-board:v1 flashmob=ambig-glob -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @w1 build @w2 build',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=w1 -->',
			'You own: src/*.ts',
			'<!-- /post -->',
			'<!-- post 3 from=coordinator to=w2 -->',
			'You own: src/core.*',
			'<!-- /post -->',
		].join('\n');
		expect(parseBoardMarkdown(ambiguousGlobBoard).auditGates.disjointOwnership).toBe('unknown');

		// 3. Large disjoint literal ownership lists stay fast (O(N) trie, not O(N^2))
		const manyA = Array.from({ length: 15_000 }, (_, i) => `a/f${i}`).join(', ');
		const manyB = Array.from({ length: 15_000 }, (_, i) => `b/f${i}`).join(', ');
		const bigOwnBoard = [
			'<!-- crew-board:v1 flashmob=big-own -->',
			'<!-- post 1 from=coordinator to=w1 -->',
			`You own: ${manyA}`,
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=w2 -->',
			`You own: ${manyB}`,
			'<!-- /post -->',
		].join('\n');
		const tOwn = performance.now();
		expect(parseBoardMarkdown(bigOwnBoard).auditGates.disjointOwnership).toBe('pass');
		expect(performance.now() - tOwn).toBeLessThan(500);

		// 4. Duplicate post after post 200 fails idempotency, and truncated board returns unknown (never pass)
		const postLines = ['<!-- crew-board:v1 flashmob=over-200 -->'];
		for (let i = 1; i <= 200; i += 1) {
			postLines.push(`<!-- post ${i} from=w1 to=all -->\nok ${i}\n<!-- /post -->`);
		}
		postLines.push('<!-- post 200 from=w1 to=all -->\nduplicate 200\n<!-- /post -->');
		const over200Parsed = parseBoardMarkdown(postLines.join('\n'));
		expect(over200Parsed.posts).toHaveLength(200);
		expect(over200Parsed.auditGates.idempotentBoard).toBe('fail');

		const cleanTruncated = parseBoardMarkdown(
			'<!-- crew-board:v1 flashmob=trunc -->\n<!-- post 1 from=coordinator to=all -->\nRoster: @w1 build\n<!-- /post -->\n',
			{ truncated: true }
		);
		expect(cleanTruncated.auditGates.idempotentBoard).toBe('unknown');

		// 5. Many unclosed posts scan strictly linearly (no O(N^2) rescanning)
		const unclosedParts = ['<!-- crew-board:v1 flashmob=unclosed-flood -->'];
		for (let i = 1; i <= 3000; i += 1) {
			unclosedParts.push(`<!-- post ${i} from=w1 to=all -->\nbody ${i}`);
		}
		const tScan = performance.now();
		const unclosedRes = parseBoardMarkdown(unclosedParts.join('\n'));
		expect(performance.now() - tScan).toBeLessThan(250);
		expect(unclosedRes.auditGates.idempotentBoard).toBe('fail');

		// 6. Workers checking each other MUST fail verified1to4, and worker-to-worker PASS must NOT count as review round
		const mutualWorkerBoard = [
			'<!-- crew-board:v1 flashmob=mutual-workers -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @w1 build @w2 build',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=w1 -->',
			'You own: src/a.ts',
			'Check these workers: w2',
			'<!-- /post -->',
			'<!-- post 3 from=coordinator to=w2 -->',
			'You own: src/b.ts',
			'Check these workers: w1',
			'<!-- /post -->',
			'<!-- post 4 from=w2 to=w1 -->',
			'PASS looks good to me',
			'<!-- /post -->',
		].join('\n');
		const mutualParsed = parseBoardMarkdown(mutualWorkerBoard);
		expect(mutualParsed.auditGates.verified1to4).toBe('fail');
		expect(mutualParsed.reviewRoundsByWorker['w1']).toBeUndefined();
	});

	it('groups same-owner wildcard claims before pair checks and preserves slice verdicts beyond MAX_BOARD_POSTS', () => {
		// 1. 20,000 distinct same-owner wildcard claims must finish linearly without quadratic self-scans
		const wildcards = Array.from({ length: 20_000 }, (_, i) => `p${i}/*`).join(', ');
		const wildcardBoard = [
			'<!-- crew-board:v1 flashmob=wildcard-single-owner -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @worker-a build @verifier-1 verify',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=worker-a -->',
			`You own: ${wildcards}`,
			'<!-- /post -->',
			'<!-- post 3 from=coordinator to=verifier-1 -->',
			'Check these workers: worker-a',
			'<!-- /post -->',
		].join('\n');
		const t0 = performance.now();
		const wildcardParsed = parseBoardMarkdown(wildcardBoard);
		expect(performance.now() - t0).toBeLessThan(500);
		expect(wildcardParsed.auditGates.disjointOwnership).toBe('pass');

		// 2. Post 201 rejection must supersede an earlier post 100 approval even while posts DTO stays capped at 200
		const lines = [
			'<!-- crew-board:v1 flashmob=over-200-verdict -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @worker-a build @verifier-1 verify',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=worker-a -->',
			'You own: src/a.ts',
			'<!-- /post -->',
			'<!-- post 3 from=coordinator to=verifier-1 -->',
			'Check these workers: worker-a',
			'<!-- /post -->',
		];
		for (let p = 4; p <= 200; p += 1) {
			if (p === 100) {
				lines.push('<!-- post 100 from=verifier-1 to=worker-a -->\nAPPROVED\n<!-- /post -->');
			} else {
				lines.push(`<!-- post ${p} from=coordinator to=all -->\nNote ${p}\n<!-- /post -->`);
			}
		}
		lines.push(
			'<!-- post 201 from=verifier-1 to=worker-a -->\nCHANGES REQUESTED: regression found\n<!-- /post -->'
		);

		const parsed = parseBoardMarkdown(lines.join('\n'));
		expect(parsed.posts).toHaveLength(200);
		expect(parsed.postsOmittedCount).toBe(1);
		expect(parsed.reviewRoundsByWorker['worker-a']).toBe(2);
		expect(parsed.sliceVerdicts?.['worker-a']?.lastVerdict).toBe('reject');
		expect(parsed.sliceVerdicts?.['worker-a']?.approvals).toBe(1);
		expect(parsed.sliceVerdicts?.['worker-a']?.rejections).toBe(1);
		expect(parsed.sliceVerdicts?.['worker-a']?.lastVerdictPostNumber).toBe(201);
	});

	it('flattens CrewFlashMob v0.8.5+ multi-wave plan.json waves with deduplication and preserves recommendedMaxTurns', () => {
		const fmDir = path.join(tempDir, '.crew', 'flashmob', 'multi-wave-funnel');
		fs.mkdirSync(fmDir, { recursive: true });
		fs.writeFileSync(
			path.join(fmDir, 'plan.json'),
			JSON.stringify(
				{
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
									// Duplicate (handle, sliceId) from wave 1 should be deduplicated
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
									recommendedMaxTurns: -5, // Invalid non-positive ignored
								},
							],
						},
					],
				},
				null,
				2
			),
			'utf8'
		);
		fs.writeFileSync(
			path.join(fmDir, 'board.md'),
			'<!-- crew-board:v1 flashmob=multi-wave-funnel -->\n<!-- post 1 from=coordinator to=all -->\nRoster: @worker-core implement @edgelord-redteam verify\n<!-- /post -->\n',
			'utf8'
		);

		const parsed = readFlashMobBoard(tempDir, 'multi-wave-funnel');
		expect(parsed?.plan?.wavesCount).toBe(3);
		expect(parsed?.plan?.recommendedMaxTurns).toBe(120);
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
		const lines = [
			'<!-- crew-board:v1 flashmob=turn-cap-demo -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @worker-a build @worker-b build',
			'TURN_CAP_HIT | handle=worker-a | turns=10 | limit=10 | remaining=ignored in post 1',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=worker-a -->',
			'If you hit turn limit, post TURN_CAP_HIT | handle=<handle> | turns=N | limit=M',
			'<!-- /post -->',
			'<!-- post 3 from=worker-a to=coordinator -->',
			'TURN_CAP_HIT | handle=worker-a | turns=30 | limit=30 | remaining=2 files left',
			'Worker reached max turns while auditing.',
			'<!-- /post -->',
			'<!-- post 4 from=worker-b to=coordinator -->',
			'Checkpoint saved: stopped at max turns (45/45 turns) pending cap raise.',
			'<!-- /post -->',
		];
		// Add 14 more structured turn cap posts to verify hard cap of 12 alerts
		for (let i = 5; i <= 18; i += 1) {
			lines.push(
				`<!-- post ${i} from=worker-${i} to=coordinator -->\nTURN_CAP_HIT | handle=worker-${i} | turns=60 | limit=60 | remaining=pending\n<!-- /post -->`
			);
		}
		lines.push('<!-- /crew-board -->');

		const parsed = parseBoardMarkdown(lines.join('\n'));
		expect(parsed.turnCapAlerts).toBeDefined();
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
		// Post 1 and coordinator brief placeholder line (post 2) must not generate alerts
		expect(parsed.turnCapAlerts?.some((a) => a.postNumber <= 2)).toBe(false);
	});
});
