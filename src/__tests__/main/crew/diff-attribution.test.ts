/**
 * Phase 7A Tests (`CP-08-01`): Diff-to-Persona Attribution Resolver (`diff-attribution.ts`)
 * and Canonical Repo-Root Containment Guard (`resolveSafeRepoFilePath`).
 */

import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CrewLedgerSnapshot } from '../../../main/crew/crew-ledger-types';
import {
	isSafeGitRef,
	parseBoundedGitLogOutput,
	parseCrewGitTrailers,
	resolveDiffAttribution,
	resolveSafeRepoFilePath,
	sanitizeTrailerText,
	type ParsedGitCommitAttribution,
} from '../../../main/crew/diff-attribution';
import type { ParsedFlashMobBoard } from '../../../main/crew/ingestors/board-parser';
import {
	DIFF_ATTRIBUTION_MAX_FILES,
	DIFF_ATTRIBUTION_MAX_TRAILER_CHARS,
	DIFF_ATTRIBUTION_MAX_TRAILERS_PER_COMMIT,
} from '../../../shared/crew/constants';
import {
	makeLedgerEffort,
	makeLedgerRun,
	makeLedgerSnapshot,
	makeLedgerStat,
	makeTempDir,
	makeWaveEvent,
	tryCreateSymlink,
	type TempDirHandle,
} from '../../helpers/crewFixtures';

const T0 = 1_700_000_000_000;

function makeBoard(overrides: Partial<ParsedFlashMobBoard> = {}): ParsedFlashMobBoard {
	return {
		slug: 'demo-flashmob',
		hasValidHeader: true,
		roster: [
			{ handle: 'build-worker', role: 'build', kind: 'worker' },
			{ handle: 'sec-verifier', role: 'verify', kind: 'verifier' },
		],
		briefs: {
			'build-worker': {
				handle: 'build-worker',
				personaName: 'NeckBeard',
				goal: 'Implement feature',
				ownedPaths: ['src/core/ledger.ts'],
				checkedPaths: [],
				mustNotTouchPaths: [],
				checksWorkers: [],
			},
			'sec-verifier': {
				handle: 'sec-verifier',
				personaName: 'EdgeLord',
				goal: 'Verify feature',
				ownedPaths: [],
				checkedPaths: ['src/core/ledger.ts'],
				mustNotTouchPaths: [],
				checksWorkers: ['build-worker'],
			},
		},
		posts: [
			{
				postNumber: 4,
				from: 'build-worker',
				to: 'all',
				body: 'Implemented src/core/ledger.ts in commit abc1234',
				wireTags: [],
				verdict: 'info',
				explicitVvAward: null,
				rawHtmlStrippedCount: 0,
				externalImagesBlockedCount: 0,
			},
			{
				postNumber: 5,
				from: 'sec-verifier',
				to: 'build-worker',
				body: 'VERIFIED clean',
				wireTags: [],
				verdict: 'pass',
				explicitVvAward: null,
				rawHtmlStrippedCount: 0,
				externalImagesBlockedCount: 0,
			},
		],
		reviewRoundsByWorker: { 'build-worker': 1 },
		auditGates: { disjointOwnership: 'pass', verified1to4: 'pass', idempotentBoard: 'pass' },
		truncated: false,
		liveTailOnly: false,
		boardParseWarning: null,
		rawHtmlStrippedCount: 0,
		externalImagesBlockedCount: 0,
		plan: {
			slug: 'demo-flashmob',
			title: 'Demo',
			wavesCount: 1,
			slices: [
				{
					sliceId: 'slice-ledger',
					personaId: 'neckbeard',
					handle: 'build-worker',
					ownedPaths: ['src/core/ledger.ts', 'src/core/board-only.ts'],
					checkerHandle: 'sec-verifier',
				},
			],
		},
		...overrides,
	};
}

function makeLedger(
	workspaceHash: string,
	overrides: Partial<CrewLedgerSnapshot> = {}
): CrewLedgerSnapshot {
	const effort = makeLedgerEffort({
		effortId: 'eff-1',
		title: 'Demo Effort',
		domain: 'eng',
		northStar: 'Ship safely',
		workspaceLabel: 'demo-repo',
		workspaceHash,
		budgetCapUsd: 100,
		spentUsd: 12,
		tokensInput: 10000,
		tokensOutput: 2000,
		verifiedValueVv: 18,
		activePersona: 'neckbeard',
		createdAtMs: T0,
		updatedAtMs: T0 + 100_000,
	});
	const run = makeLedgerRun({
		runId: 'run-1',
		effortId: 'eff-1',
		personaId: 'neckbeard',
		harnessSessionRef: 'commit:abc1234def5678',
		sliceId: 'slice-ledger',
		startedAtMs: T0,
		endedAtMs: T0 + 50_000,
	});
	const stat = makeLedgerStat({
		statId: 42,
		idempotencyKey: 'k-42',
		effortId: 'eff-1',
		runId: 'run-1',
		personaId: 'neckbeard',
		milestoneId: 'm-1',
		currentFocus: 'Hardened src/core/ledger.ts at abc1234',
		sliceId: 'slice-ledger',
		tokensInput: 5000,
		tokensOutput: 1500,
		costUsd: 0.42,
		durationMs: 12000,
		rawVerifiedValueVv: 10,
		effectiveVerifiedValueVv: 10,
		acceptedBy: 'executive',
		gatePassed: true,
		createdAtMs: T0 + 40_000,
	});
	return {
		...makeLedgerSnapshot([stat], [effort], [], T0 + 200_000),
		runs: [run],
		...overrides,
	};
}

describe('diff-attribution.ts (CP-08-01)', () => {
	let repoTmp: TempDirHandle;
	let outTmp: TempDirHandle;
	let tempRoot: string;
	let outsideRoot: string;

	beforeEach(() => {
		repoTmp = makeTempDir('crew-diff-repo-');
		outTmp = makeTempDir('crew-diff-outside-');
		tempRoot = repoTmp.dir;
		outsideRoot = outTmp.dir;
		fs.mkdirSync(path.join(tempRoot, 'src', 'core'), { recursive: true });
		fs.writeFileSync(path.join(tempRoot, 'src', 'core', 'ledger.ts'), 'export const ok = true;\n');
		fs.writeFileSync(path.join(outsideRoot, 'secret.txt'), 'top-secret\n');
	});

	afterEach(() => {
		repoTmp.cleanup();
		outTmp.cleanup();
	});

	describe('Precedence ladder (ledger_verified > board_slice > git_trailer_unverified > unattributed)', () => {
		it('enforces exact 4-tier provenance precedence across files in one diff', async () => {
			const wsHash = 'ws-hash-1';
			const board = makeBoard({
				plan: {
					slug: 'demo-flashmob',
					title: 'Demo',
					wavesCount: 1,
					slices: [
						{
							sliceId: 'slice-ledger',
							personaId: 'neckbeard',
							handle: 'build-worker',
							ownedPaths: ['src/core/ledger.ts'],
							checkerHandle: 'sec-verifier',
						},
						{
							sliceId: 'slice-board-only',
							personaId: 'hipster',
							handle: 'ux-worker',
							ownedPaths: ['src/ui/panel.tsx'],
							checkerHandle: 'sec-verifier',
						},
					],
				},
			});
			const commits: ParsedGitCommitAttribution[] = [
				{
					commitSha: 'abc1234def567890123456789012345678901234',
					timestampMs: T0 + 45_000,
					subject: 'Harden ledger reader',
					rawCrewTrailers: ['Crew: NeckBeard <https://thecrewis.here/neckbeard>'],
					files: ['src/core/ledger.ts'],
				},
				{
					commitSha: 'def5678901234567890123456789012345678901',
					timestampMs: T0 + 46_000,
					subject: 'Polish panel',
					rawCrewTrailers: [],
					files: ['src/ui/panel.tsx'],
				},
				{
					commitSha: '111222333444555666777888999000aaabbbcccd',
					timestampMs: T0 + 47_000,
					subject: 'Standalone commit with trailer only',
					rawCrewTrailers: ['Crew: RainMaker (value) <https://thecrewis.here/rainmaker>'],
					files: ['src/docs/readme.md'],
				},
				{
					commitSha: '999888777666555444333222111000fffeeedddc',
					timestampMs: T0 + 48_000,
					subject: 'Plain manual edit',
					rawCrewTrailers: [],
					files: ['src/misc/manual.ts'],
				},
			];

			const result = await resolveDiffAttribution({
				workspaceHash: wsHash,
				workspaceLabel: 'demo-repo',
				files: [
					'src/core/ledger.ts',
					'src/ui/panel.tsx',
					'src/docs/readme.md',
					'src/misc/manual.ts',
				],
				boards: [board],
				ledger: makeLedger(wsHash),
				gitLogEntries: commits,
			});

			expect(result.files['src/core/ledger.ts']).toMatchObject({
				provenance: 'ledger_verified',
				authorPersonaId: 'neckbeard',
				verifierPersonaId: 'edgelord',
				verifierVerdict: 'pass',
				flashmobSlug: 'demo-flashmob',
				boardPostNumber: 5,
			});
			expect(result.files['src/core/ledger.ts'].receiptRef).toContain('ledger:stat:42');

			expect(result.files['src/ui/panel.tsx']).toMatchObject({
				provenance: 'board_slice',
				authorPersonaId: 'hipster',
				verifierPersonaId: 'edgelord',
				flashmobSlug: 'demo-flashmob',
			});
			expect(result.files['src/docs/readme.md']).toMatchObject({
				provenance: 'git_trailer_unverified',
				authorPersonaId: 'rainmaker',
				verifierPersonaId: null,
				receiptRef: 'commit:1112223',
			});
			expect(result.files['src/misc/manual.ts']).toMatchObject({
				provenance: 'unattributed',
				authorPersonaId: null,
				verifierPersonaId: null,
				receiptRef: null,
				unattributedReason: 'no_matching_evidence',
			});
		});

		it('refuses bare-timestamp matching for Tier 1 ledger_verified', async () => {
			const wsHash = 'ws-ts-only';
			const ledger = makeLedger(wsHash, {
				runs: [
					makeLedgerRun({
						runId: 'run-ts',
						harnessSessionRef: null,
						sliceId: null,
						startedAtMs: T0,
						endedAtMs: T0 + 50_000,
					}),
				],
				personaRunStats: [
					makeLedgerStat({
						statId: 99,
						idempotencyKey: 'k-99',
						runId: 'run-ts',
						personaId: 'neckbeard',
						milestoneId: null,
						currentFocus: 'Worked on backend reliability improvements',
						sliceId: null,
						rawVerifiedValueVv: 8,
						effectiveVerifiedValueVv: 8,
						acceptedBy: 'executive',
						createdAtMs: T0 + 45_000,
					}),
				],
			});

			const result = await resolveDiffAttribution({
				workspaceHash: wsHash,
				files: ['src/auth/token.ts'],
				boards: [],
				ledger,
				gitLogEntries: [
					{
						commitSha: 'aaaaaaa111111122222223333333444444455555',
						timestampMs: T0 + 45_000,
						subject: 'Touch auth file',
						rawCrewTrailers: [],
						files: ['src/auth/token.ts'],
					},
				],
			});
			expect(result.files['src/auth/token.ts']).toMatchObject({
				provenance: 'unattributed',
				authorPersonaId: null,
				unattributedReason: 'bare_timestamp_rejected',
			});
		});

		it('demotes overlapping multi-owner board claims to unattributed without guessing', async () => {
			const overlappingBoard = makeBoard({
				plan: {
					slug: 'overlap',
					title: 'Overlap',
					wavesCount: 1,
					slices: [
						{
							sliceId: 's1',
							personaId: 'neckbeard',
							handle: 'w1',
							ownedPaths: ['src/shared/'],
							checkerHandle: 'edgelord',
						},
						{
							sliceId: 's2',
							personaId: 'hipster',
							handle: 'w2',
							ownedPaths: ['src/shared/widget.ts'],
							checkerHandle: 'edgelord',
						},
					],
				},
			});

			const result = await resolveDiffAttribution({
				workspaceHash: 'ws-overlap',
				files: ['src/shared/widget.ts'],
				boards: [overlappingBoard],
				gitLogEntries: [],
			});
			expect(result.files['src/shared/widget.ts']).toMatchObject({
				provenance: 'unattributed',
				authorPersonaId: null,
				unattributedReason: 'ambiguous_multi_owner',
			});
		});

		it('demotes multi-persona Crew trailer commits without per-file slice ownership to unattributed', async () => {
			const result = await resolveDiffAttribution({
				workspaceHash: 'ws-squash',
				files: ['src/squash.ts'],
				gitLogEntries: [
					{
						commitSha: 'abcdef0123456789abcdef0123456789abcdef01',
						timestampMs: T0 + 50_000,
						subject: 'Squash commit',
						rawCrewTrailers: [
							'Crew: NeckBeard <https://thecrewis.here/neckbeard>',
							'Crew: Hipster <https://thecrewis.here/hipster>',
						],
						files: ['src/squash.ts'],
					},
				],
			});
			expect(result.files['src/squash.ts']).toMatchObject({
				provenance: 'unattributed',
				authorPersonaId: null,
				unattributedReason: 'multi_persona_commit',
				trailerPersonas: ['neckbeard', 'hipster'],
			});
		});

		it('keeps the newest telemetry verdict, redacts ambiguous-owner commit subjects in sanitized mode, and requires file or commit evidence for ledger_verified', async () => {
			const wsHash = 'ws-regressions';
			const board = makeBoard({
				posts: [],
				plan: {
					slug: 'demo-flashmob',
					title: 'Demo',
					wavesCount: 1,
					slices: [
						{
							sliceId: 'slice-shared-id',
							personaId: 'neckbeard',
							handle: 'build-worker',
							ownedPaths: ['src/core/only-slice-match.ts'],
							checkerHandle: 'sec-verifier',
						},
					],
				},
			});
			const ledger = makeLedger(wsHash, {
				runs: [
					makeLedgerRun({
						runId: 'run-other-effort',
						harnessSessionRef: null,
						sliceId: 'slice-shared-id',
						startedAtMs: T0,
						endedAtMs: T0 + 50_000,
					}),
				],
				personaRunStats: [
					makeLedgerStat({
						statId: 77,
						runId: 'run-other-effort',
						personaId: 'neckbeard',
						currentFocus: 'Worked on src/other/unrelated.ts',
						sliceId: 'slice-shared-id',
						rawVerifiedValueVv: 10,
						effectiveVerifiedValueVv: 10,
						acceptedBy: 'executive',
					}),
				],
			});

			const res = await resolveDiffAttribution({
				workspaceHash: wsHash,
				files: ['src/core/only-slice-match.ts'],
				boards: [board],
				ledger,
				gitLogEntries: [],
				waveTelemetry: [
					makeWaveEvent({
						recordedAtMs: 2000,
						flashmobSlug: 'demo-flashmob',
						sliceId: 'slice-shared-id',
						checkerVerdict: 'reject',
						workerModelFamily: null,
						checkerModelFamily: null,
						estimatedCostUsd: null,
					}),
					makeWaveEvent({
						recordedAtMs: 1000,
						flashmobSlug: 'demo-flashmob',
						sliceId: 'slice-shared-id',
						checkerVerdict: 'pass',
						workerModelFamily: null,
						checkerModelFamily: null,
						estimatedCostUsd: null,
					}),
				],
			});
			expect(res.files['src/core/only-slice-match.ts']).toMatchObject({
				provenance: 'board_slice',
				verifierVerdict: 'reject',
			});

			const overlappingBoard = makeBoard({
				plan: {
					slug: 'overlap-san',
					title: 'Overlap',
					wavesCount: 1,
					slices: [
						{
							sliceId: 's1',
							personaId: 'neckbeard',
							handle: 'w1',
							ownedPaths: ['src/shared/'],
							checkerHandle: 'edgelord',
						},
						{
							sliceId: 's2',
							personaId: 'hipster',
							handle: 'w2',
							ownedPaths: ['src/shared/secret.ts'],
							checkerHandle: 'edgelord',
						},
					],
				},
			});
			const sanitizedRes = await resolveDiffAttribution({
				workspaceHash: wsHash,
				sanitized: true,
				files: ['src/shared/secret.ts'],
				boards: [overlappingBoard],
				gitLogEntries: [
					{
						commitSha: '1234567890abcdef1234567890abcdef12345678',
						timestampMs: T0,
						subject: 'Internal codename Project-Omega migration',
						rawCrewTrailers: [],
						files: ['src/shared/secret.ts'],
					},
				],
			});
			expect(sanitizedRes.files['src/shared/secret.ts']).toMatchObject({
				unattributedReason: 'ambiguous_multi_owner',
				commitSubject: '[REDACTED_SUBJECT]',
			});
		});

		it('does not attach unlinked effort-wide release SHAs to unrelated accepted stats while preserving linked release matches', async () => {
			const wsHash = 'ws-release-scope';
			const commitSha = 'aabbccdd11223344556677889900aabbccdd1122';
			const board = makeBoard({
				plan: {
					slug: 'rel-scope-mob',
					title: 'Release Scope Mob',
					wavesCount: 1,
					slices: [
						{
							sliceId: 'slice-auth',
							personaId: 'neckbeard',
							handle: 'nb-auth',
							ownedPaths: ['src/auth/login.ts'],
							checkerHandle: 'edgelord',
						},
					],
				},
			});
			const unlinkedLedger = makeLedger(wsHash, {
				runs: [
					makeLedgerRun({
						runId: 'run-unrelated-99',
						sliceId: 'slice-other',
						startedAtMs: T0 + 10_000,
						endedAtMs: T0 + 20_000,
					}),
				],
				personaRunStats: [
					makeLedgerStat({
						statId: 77,
						idempotencyKey: 'stat-77',
						runId: 'run-unrelated-99',
						personaId: 'neckbeard',
						milestoneId: 'v0.9.0',
						currentFocus: 'Unrelated billing cleanup',
						sliceId: 'slice-other',
						rawVerifiedValueVv: 3,
						effectiveVerifiedValueVv: 3,
						acceptedBy: 'rainmaker',
						createdAtMs: T0 + 30_000,
					}),
				],
				effortReleases: [
					{
						releaseId: 'rel-b',
						effortId: 'eff-1',
						versionLabel: 'v2.0.0',
						targetSurface: 'prod',
						verdict: 'verified',
						vibesSealVerified: true,
						vvShipped: 10,
						notes: `Shipped commit ${commitSha} for auth rework`,
						createdAtMs: T0 + 50_000,
					},
				],
			});
			const gitLogEntries: ParsedGitCommitAttribution[] = [
				{
					commitSha,
					timestampMs: T0 + 45_000,
					subject: 'Auth rework',
					rawCrewTrailers: [],
					files: ['src/auth/login.ts'],
				},
			];

			const unlinkedRes = await resolveDiffAttribution({
				workspaceHash: wsHash,
				files: ['src/auth/login.ts'],
				boards: [board],
				ledger: unlinkedLedger,
				gitLogEntries,
			});
			expect(unlinkedRes.files['src/auth/login.ts'].provenance).toBe('board_slice');

			const linkedLedger = makeLedger(wsHash, {
				...unlinkedLedger,
				effortReleases: [
					{
						...unlinkedLedger.effortReleases[0],
						notes: `Shipped commit ${commitSha} from run-unrelated-99`,
					},
				],
			});
			const linkedRes = await resolveDiffAttribution({
				workspaceHash: wsHash,
				files: ['src/auth/login.ts'],
				boards: [board],
				ledger: linkedLedger,
				gitLogEntries,
			});
			expect(linkedRes.files['src/auth/login.ts'].provenance).toBe('ledger_verified');
		});
	});

	describe('Caps, XSS/50KB trailer hardening & option injection safety', () => {
		it('enforces the <= 200 files/diff cap and reports truncatedCount accurately', async () => {
			const result = await resolveDiffAttribution({
				workspaceHash: 'ws-cap',
				files: Array.from({ length: 245 }, (_, i) => `src/file-${i}.ts`),
				gitLogEntries: [],
			});
			expect(result).toMatchObject({
				fileCap: DIFF_ATTRIBUTION_MAX_FILES,
				totalFilesInspected: 245,
				truncatedCount: 45,
			});
			expect(Object.keys(result.files)).toHaveLength(200);
		});

		it('truncates 50KB crafted XSS/bidi Crew: trailers to <= 128 chars and <= 16 trailers', () => {
			const parsed = parseCrewGitTrailers([
				`Crew: <script>alert(1)</script>\u202E<img src=x onerror=alert(2)>NeckBeard ${'A'.repeat(50_000)}`,
				...Array.from({ length: 25 }, (_, i) => `Crew: persona-${i}`),
			]);
			expect(parsed.sanitizedTrailers.length).toBeLessThanOrEqual(
				DIFF_ATTRIBUTION_MAX_TRAILERS_PER_COMMIT
			);
			expect(parsed.truncatedTrailersCount).toBeGreaterThan(0);
			for (const line of parsed.sanitizedTrailers) {
				expect(line.length).toBeLessThanOrEqual(DIFF_ATTRIBUTION_MAX_TRAILER_CHARS);
				expect(line).not.toContain('<script>');
				expect(line).not.toContain('<img');
				expect(line).not.toContain('\u202E');
			}

			const sanitized = sanitizeTrailerText('<svg onload=alert(1)>hello\u202Eworld');
			expect(sanitized).toBe('helloworld');
			expect(sanitized).not.toMatch(/[<>]/);
		});

		it('rejects option-like git refs starting with dash', () => {
			for (const safe of ['HEAD', 'main~3', 'feat/maestro-crew-plugin'])
				expect(isSafeGitRef(safe)).toBe(true);
			for (const bad of ['--exec=evil', '-n1']) expect(isSafeGitRef(bad)).toBe(false);
		});

		it('parses bounded git log output cleanly', () => {
			const parsed = parseBoundedGitLogOutput(
				'\x1eabc1234def567890123456789012345678901234\x1f1700000000\x1fCrew: EdgeLord <https://thecrewis.here/edgelord>\x1fFix security gate\nsrc/core/ledger.ts\n'
			);
			expect(parsed).toHaveLength(1);
			expect(parsed[0]).toMatchObject({
				commitSha: 'abc1234def567890123456789012345678901234',
				files: ['src/core/ledger.ts'],
				rawCrewTrailers: ['Crew: EdgeLord <https://thecrewis.here/edgelord>'],
			});
		});
	});

	describe('resolveSafeRepoFilePath (Floor #11 Canonical Repo Containment)', () => {
		it('accepts valid repo-relative files strictly inside repoRoot', () => {
			expect(resolveSafeRepoFilePath(tempRoot, 'src/core/ledger.ts')).toMatchObject({
				ok: true,
				relPath: 'src/core/ledger.ts',
				resolvedPath: fs.realpathSync(path.join(tempRoot, 'src', 'core', 'ledger.ts')),
			});
		});

		it('rejects parent directory traversal (../ and nested ..)', () => {
			for (const rel of ['../secret.txt', 'src/../../etc/passwd', '..\\secret.txt']) {
				expect(resolveSafeRepoFilePath(tempRoot, rel)).toMatchObject({
					ok: false,
					reason: 'traversal',
				});
			}
		});

		it('rejects absolute paths, NUL bytes, and URL schemes', () => {
			const cases: Array<[string, string]> = [
				['/etc/passwd', 'absolute_path'],
				['C:\\Windows\\System32\\cmd.exe', 'absolute_path'],
				['src/core/ledger.ts\0.txt', 'invalid_path'],
				['file:///etc/passwd', 'url_scheme'],
				['https://evil.example/a.ts', 'url_scheme'],
				['javascript:alert(1)', 'url_scheme'],
			];
			for (const [input, reason] of cases) {
				expect(resolveSafeRepoFilePath(tempRoot, input)).toMatchObject({ ok: false, reason });
			}
		});

		it('rejects leaf and intermediate symlink escapes outside repoRoot', () => {
			const leafLink = path.join(tempRoot, 'src', 'core', 'escape-link.ts');
			if (!tryCreateSymlink(path.join(outsideRoot, 'secret.txt'), leafLink)) return;
			expect(resolveSafeRepoFilePath(tempRoot, 'src/core/escape-link.ts')).toMatchObject({
				ok: false,
				reason: 'symlink',
			});

			const dirLink = path.join(tempRoot, 'src', 'linked-dir');
			if (!tryCreateSymlink(outsideRoot, dirLink, 'dir')) return;
			expect(resolveSafeRepoFilePath(tempRoot, 'src/linked-dir/secret.txt')).toMatchObject({
				ok: false,
				reason: 'symlink',
			});
		});
	});
});
