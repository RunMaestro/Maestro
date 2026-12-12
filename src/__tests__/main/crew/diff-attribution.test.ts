/**
 * Phase 7A Tests (`CP-08-01`): Diff-to-Persona Attribution Resolver (`diff-attribution.ts`)
 * and Canonical Repo-Root Containment Guard (`resolveSafeRepoFilePath`).
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
	DIFF_ATTRIBUTION_MAX_FILES,
	DIFF_ATTRIBUTION_MAX_TRAILER_CHARS,
	DIFF_ATTRIBUTION_MAX_TRAILERS_PER_COMMIT,
} from '../../../shared/crew/constants';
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
import type { CrewLedgerSnapshot } from '../../../main/crew/ingestors/crew-ledger-reader';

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
		auditGates: {
			disjointOwnership: 'pass',
			verified1to4: 'pass',
			idempotentBoard: 'pass',
		},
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
	return {
		ledgerStatus: 'connected',
		userVersion: 12,
		activeEnclaveId: null,
		regulatedEffortsWithheldCount: 0,
		teams: [],
		efforts: [
			{
				effortId: 'eff-1',
				title: 'Demo Effort',
				domain: 'eng',
				status: 'active',
				northStar: 'Ship safely',
				workspaceLabel: 'demo-repo',
				workspaceHash,
				budgetCapUsd: 100,
				spentUsd: 12,
				tokensInput: 10000,
				tokensOutput: 2000,
				tokensCacheRead: 0,
				cacheSavingsUsd: 0,
				verifiedValueVv: 18,
				activePersona: 'neckbeard',
				activeHarness: 'claude',
				latestReleaseVersion: null,
				latestReleaseVerdict: null,
				teamId: null,
				enclaveId: null,
				createdAtMs: 1_700_000_000_000,
				updatedAtMs: 1_700_000_100_000,
			},
		],
		runs: [
			{
				runId: 'run-1',
				effortId: 'eff-1',
				personaId: 'neckbeard',
				harnessType: 'claude',
				harnessSessionRef: 'commit:abc1234def5678',
				sliceId: 'slice-ledger',
				status: 'completed',
				startedAtMs: 1_700_000_000_000,
				endedAtMs: 1_700_000_050_000,
				exitCode: 0,
				workflowMode: 'standard',
			},
		],
		personaRunStats: [
			{
				statId: 42,
				idempotencyKey: 'k-42',
				effortId: 'eff-1',
				runId: 'run-1',
				personaId: 'neckbeard',
				harnessType: 'claude',
				milestoneId: 'm-1',
				currentFocus: 'Hardened src/core/ledger.ts at abc1234',
				sliceId: 'slice-ledger',
				workflowMode: 'standard',
				tokensInput: 5000,
				tokensOutput: 1500,
				tokensCacheRead: 0,
				tokensCacheWrite: 0,
				costUsd: 0.42,
				cacheSavingsUsd: 0,
				durationMs: 12000,
				latencyP95Ms: null,
				rawVerifiedValueVv: 10,
				effectiveVerifiedValueVv: 10,
				acceptedBy: 'executive',
				gatePassed: true,
				isRetryChurn: false,
				bloatCutUsd: 0,
				slicesVerified: 1,
				frictionRemoved: 0,
				vectorsBlocked: 0,
				openCriticalRisks: 0,
				createdAtMs: 1_700_000_040_000,
			},
		],
		fastRuns: [],
		teamContributions: [],
		canonDecisions: [],
		effortReleases: [],
		harnessSessionsCache: [],
		queriedAtMs: 1_700_000_200_000,
		...overrides,
	};
}

describe('diff-attribution.ts (CP-08-01)', () => {
	let tempRoot: string;
	let outsideRoot: string;

	beforeEach(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-diff-repo-'));
		outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-diff-outside-'));
		fs.mkdirSync(path.join(tempRoot, 'src', 'core'), { recursive: true });
		fs.writeFileSync(path.join(tempRoot, 'src', 'core', 'ledger.ts'), 'export const ok = true;\n');
		fs.writeFileSync(path.join(outsideRoot, 'secret.txt'), 'top-secret\n');
	});

	afterEach(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true });
		fs.rmSync(outsideRoot, { recursive: true, force: true });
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
			const ledger = makeLedger(wsHash);
			const commits: ParsedGitCommitAttribution[] = [
				{
					commitSha: 'abc1234def567890123456789012345678901234',
					timestampMs: 1_700_000_045_000,
					subject: 'Harden ledger reader',
					rawCrewTrailers: ['Crew: NeckBeard <https://thecrewis.here/neckbeard>'],
					files: ['src/core/ledger.ts'],
				},
				{
					commitSha: 'def5678901234567890123456789012345678901',
					timestampMs: 1_700_000_046_000,
					subject: 'Polish panel',
					rawCrewTrailers: [],
					files: ['src/ui/panel.tsx'],
				},
				{
					commitSha: '111222333444555666777888999000aaabbbcccd',
					timestampMs: 1_700_000_047_000,
					subject: 'Standalone commit with trailer only',
					rawCrewTrailers: ['Crew: RainMaker (value) <https://thecrewis.here/rainmaker>'],
					files: ['src/docs/readme.md'],
				},
				{
					commitSha: '999888777666555444333222111000fffeeedddc',
					timestampMs: 1_700_000_048_000,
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
				ledger,
				gitLogEntries: commits,
			});

			// Tier 1: ledger_verified
			expect(result.files['src/core/ledger.ts']).toMatchObject({
				provenance: 'ledger_verified',
				authorPersonaId: 'neckbeard',
				verifierPersonaId: 'edgelord',
				verifierVerdict: 'pass',
				flashmobSlug: 'demo-flashmob',
				boardPostNumber: 5,
			});
			expect(result.files['src/core/ledger.ts'].receiptRef).toContain('ledger:stat:42');

			// Tier 2: board_slice
			expect(result.files['src/ui/panel.tsx']).toMatchObject({
				provenance: 'board_slice',
				authorPersonaId: 'hipster',
				verifierPersonaId: 'edgelord',
				flashmobSlug: 'demo-flashmob',
			});

			// Tier 3: git_trailer_unverified
			expect(result.files['src/docs/readme.md']).toMatchObject({
				provenance: 'git_trailer_unverified',
				authorPersonaId: 'rainmaker',
				verifierPersonaId: null,
				receiptRef: 'commit:1112223',
			});

			// Tier 4: unattributed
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
					{
						runId: 'run-ts',
						effortId: 'eff-1',
						personaId: 'neckbeard',
						harnessType: 'claude',
						harnessSessionRef: null,
						sliceId: null,
						status: 'completed',
						startedAtMs: 1_700_000_000_000,
						endedAtMs: 1_700_000_050_000,
						exitCode: 0,
						workflowMode: 'standard',
					},
				],
				personaRunStats: [
					{
						statId: 99,
						idempotencyKey: 'k-99',
						effortId: 'eff-1',
						runId: 'run-ts',
						personaId: 'neckbeard',
						harnessType: 'claude',
						milestoneId: null,
						// No commitSha, no canonical file path: ONLY timestamp overlap
						currentFocus: 'Worked on backend reliability improvements',
						sliceId: null,
						workflowMode: 'standard',
						tokensInput: 3000,
						tokensOutput: 1000,
						tokensCacheRead: 0,
						tokensCacheWrite: 0,
						costUsd: 0.2,
						cacheSavingsUsd: 0,
						durationMs: 5000,
						latencyP95Ms: null,
						rawVerifiedValueVv: 8,
						effectiveVerifiedValueVv: 8,
						acceptedBy: 'executive',
						gatePassed: true,
						isRetryChurn: false,
						bloatCutUsd: 0,
						slicesVerified: 1,
						frictionRemoved: 0,
						vectorsBlocked: 0,
						openCriticalRisks: 0,
						createdAtMs: 1_700_000_045_000,
					},
				],
			});

			const commits: ParsedGitCommitAttribution[] = [
				{
					commitSha: 'aaaaaaa111111122222223333333444444455555',
					// Exact same timestamp as ledger stat!
					timestampMs: 1_700_000_045_000,
					subject: 'Touch auth file',
					rawCrewTrailers: [],
					files: ['src/auth/token.ts'],
				},
			];

			const result = await resolveDiffAttribution({
				workspaceHash: wsHash,
				files: ['src/auth/token.ts'],
				boards: [],
				ledger,
				gitLogEntries: commits,
			});

			expect(result.files['src/auth/token.ts'].provenance).toBe('unattributed');
			expect(result.files['src/auth/token.ts'].authorPersonaId).toBeNull();
			expect(result.files['src/auth/token.ts'].unattributedReason).toBe('bare_timestamp_rejected');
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
			const commits: ParsedGitCommitAttribution[] = [
				{
					commitSha: 'abcdef0123456789abcdef0123456789abcdef01',
					timestampMs: 1_700_000_050_000,
					subject: 'Squash commit',
					rawCrewTrailers: [
						'Crew: NeckBeard <https://thecrewis.here/neckbeard>',
						'Crew: Hipster <https://thecrewis.here/hipster>',
					],
					files: ['src/squash.ts'],
				},
			];

			const result = await resolveDiffAttribution({
				workspaceHash: 'ws-squash',
				files: ['src/squash.ts'],
				gitLogEntries: commits,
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

			// Ledger has same sliceId from an unrelated effort with NO matching file path or commitSha
			const ledger = makeLedger(wsHash, {
				runs: [
					{
						runId: 'run-other-effort',
						effortId: 'eff-1',
						personaId: 'neckbeard',
						harnessType: 'claude',
						harnessSessionRef: null,
						sliceId: 'slice-shared-id',
						status: 'completed',
						startedAtMs: 1_700_000_000_000,
						endedAtMs: 1_700_000_050_000,
						exitCode: 0,
						workflowMode: 'standard',
					},
				],
				personaRunStats: [
					{
						...makeLedger(wsHash).personaRunStats[0],
						statId: 77,
						runId: 'run-other-effort',
						currentFocus: 'Worked on src/other/unrelated.ts',
						sliceId: 'slice-shared-id',
					},
				],
			});

			// Wave telemetry returned newest-first: newer reject (t=2000) before older pass (t=1000)
			const waveTelemetry = [
				{
					recordedAtMs: 2000,
					flashmobSlug: 'demo-flashmob',
					waveNumber: 1,
					sliceId: 'slice-shared-id',
					personaId: 'neckbeard',
					lane: 'build',
					checkerHandle: 'edgelord',
					workerModelFamily: null,
					checkerModelFamily: null,
					latencyMs: 100,
					retryCount: 0,
					checkerVerdict: 'reject' as const,
					tokensInput: 100,
					tokensOutput: 50,
					tokensCacheRead: 0,
					estimatedCostUsd: null,
					filesOwnedCount: 1,
				},
				{
					recordedAtMs: 1000,
					flashmobSlug: 'demo-flashmob',
					waveNumber: 1,
					sliceId: 'slice-shared-id',
					personaId: 'neckbeard',
					lane: 'build',
					checkerHandle: 'edgelord',
					workerModelFamily: null,
					checkerModelFamily: null,
					latencyMs: 100,
					retryCount: 0,
					checkerVerdict: 'pass' as const,
					tokensInput: 100,
					tokensOutput: 50,
					tokensCacheRead: 0,
					estimatedCostUsd: null,
					filesOwnedCount: 1,
				},
			];

			const res = await resolveDiffAttribution({
				workspaceHash: wsHash,
				files: ['src/core/only-slice-match.ts'],
				boards: [board],
				waveTelemetry,
				ledger,
				gitLogEntries: [],
			});

			// Bare sliceId without file path or commitSha MUST NOT promote to ledger_verified
			expect(res.files['src/core/only-slice-match.ts'].provenance).toBe('board_slice');
			// Must keep the newer 'reject' verdict instead of overwriting with older 'pass'
			expect(res.files['src/core/only-slice-match.ts'].verifierVerdict).toBe('reject');

			// Ambiguous multi-owner path with sanitized: true MUST redact commitSubject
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
						timestampMs: 1_700_000_000_000,
						subject: 'Internal codename Project-Omega migration',
						rawCrewTrailers: [],
						files: ['src/shared/secret.ts'],
					},
				],
			});
			expect(sanitizedRes.files['src/shared/secret.ts'].unattributedReason).toBe(
				'ambiguous_multi_owner'
			);
			expect(sanitizedRes.files['src/shared/secret.ts'].commitSubject).toBe('[REDACTED_SUBJECT]');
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

			// Unlinked Release B mentions commitSha, while stat 77 is for an unrelated run/slice with no path or SHA
			const unlinkedLedger = makeLedger(wsHash, {
				runs: [
					{
						runId: 'run-unrelated-99',
						effortId: 'eff-1',
						personaId: 'neckbeard',
						harnessType: 'claude',
						harnessSessionRef: null,
						sliceId: 'slice-other',
						status: 'completed',
						startedAtMs: 1_700_000_010_000,
						endedAtMs: 1_700_000_020_000,
						exitCode: 0,
						workflowMode: 'standard',
					},
				],
				personaRunStats: [
					{
						statId: 77,
						idempotencyKey: 'stat-77',
						effortId: 'eff-1',
						runId: 'run-unrelated-99',
						personaId: 'neckbeard',
						harnessType: 'claude',
						milestoneId: 'v0.9.0',
						currentFocus: 'Unrelated billing cleanup',
						sliceId: 'slice-other',
						workflowMode: 'standard',
						tokensInput: 1000,
						tokensOutput: 200,
						tokensCacheRead: 0,
						tokensCacheWrite: 0,
						costUsd: 0.05,
						cacheSavingsUsd: 0,
						durationMs: 1000,
						latencyP95Ms: null,
						rawVerifiedValueVv: 3,
						effectiveVerifiedValueVv: 3,
						acceptedBy: 'rainmaker',
						gatePassed: true,
						isRetryChurn: false,
						bloatCutUsd: 0,
						slicesVerified: 1,
						frictionRemoved: 0,
						vectorsBlocked: 0,
						openCriticalRisks: 0,
						createdAtMs: 1_700_000_030_000,
					},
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
						createdAtMs: 1_700_000_050_000,
					},
				],
			});

			const unlinkedRes = await resolveDiffAttribution({
				workspaceHash: wsHash,
				files: ['src/auth/login.ts'],
				boards: [board],
				ledger: unlinkedLedger,
				gitLogEntries: [
					{
						commitSha,
						timestampMs: 1_700_000_045_000,
						subject: 'Auth rework',
						rawCrewTrailers: [],
						files: ['src/auth/login.ts'],
					},
				],
			});
			expect(unlinkedRes.files['src/auth/login.ts'].provenance).toBe('board_slice');

			// When the release explicitly links to the stat's runId/sliceId, it DOES qualify for ledger_verified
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
				gitLogEntries: [
					{
						commitSha,
						timestampMs: 1_700_000_045_000,
						subject: 'Auth rework',
						rawCrewTrailers: [],
						files: ['src/auth/login.ts'],
					},
				],
			});
			expect(linkedRes.files['src/auth/login.ts'].provenance).toBe('ledger_verified');
		});
	});

	describe('Caps, XSS/50KB trailer hardening & option injection safety', () => {
		it('enforces the <= 200 files/diff cap and reports truncatedCount accurately', async () => {
			const manyFiles = Array.from({ length: 245 }, (_, i) => `src/file-${i}.ts`);
			const result = await resolveDiffAttribution({
				workspaceHash: 'ws-cap',
				files: manyFiles,
				gitLogEntries: [],
			});

			expect(result.fileCap).toBe(DIFF_ATTRIBUTION_MAX_FILES);
			expect(Object.keys(result.files)).toHaveLength(200);
			expect(result.totalFilesInspected).toBe(245);
			expect(result.truncatedCount).toBe(45);
		});

		it('truncates 50KB crafted XSS/bidi Crew: trailers to <= 128 chars and <= 16 trailers', () => {
			const giantTrailer =
				'Crew: <script>alert(1)</script>\u202E<img src=x onerror=alert(2)>NeckBeard ' +
				'A'.repeat(50_000);
			const rawTrailers = [
				giantTrailer,
				...Array.from({ length: 25 }, (_, i) => `Crew: persona-${i}`),
			];

			const parsed = parseCrewGitTrailers(rawTrailers);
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
			expect(isSafeGitRef('HEAD')).toBe(true);
			expect(isSafeGitRef('main~3')).toBe(true);
			expect(isSafeGitRef('feat/maestro-crew-plugin')).toBe(true);
			expect(isSafeGitRef('--exec=evil')).toBe(false);
			expect(isSafeGitRef('-n1')).toBe(false);
		});

		it('parses bounded git log output cleanly', () => {
			const sampleStdout =
				'\x1eabc1234def567890123456789012345678901234\x1f1700000000\x1fCrew: EdgeLord <https://thecrewis.here/edgelord>\x1fFix security gate\nsrc/core/ledger.ts\n';
			const parsed = parseBoundedGitLogOutput(sampleStdout);
			expect(parsed).toHaveLength(1);
			expect(parsed[0].commitSha).toBe('abc1234def567890123456789012345678901234');
			expect(parsed[0].files).toEqual(['src/core/ledger.ts']);
			expect(parsed[0].rawCrewTrailers).toEqual([
				'Crew: EdgeLord <https://thecrewis.here/edgelord>',
			]);
		});
	});

	describe('resolveSafeRepoFilePath (Floor #11 Canonical Repo Containment)', () => {
		it('accepts valid repo-relative files strictly inside repoRoot', () => {
			const res = resolveSafeRepoFilePath(tempRoot, 'src/core/ledger.ts');
			expect(res.ok).toBe(true);
			expect(res.relPath).toBe('src/core/ledger.ts');
			expect(res.resolvedPath).toBe(
				fs.realpathSync(path.join(tempRoot, 'src', 'core', 'ledger.ts'))
			);
		});

		it('rejects parent directory traversal (../ and nested ..)', () => {
			const r1 = resolveSafeRepoFilePath(tempRoot, '../secret.txt');
			expect(r1.ok).toBe(false);
			expect(r1.reason).toBe('traversal');

			const r2 = resolveSafeRepoFilePath(tempRoot, 'src/../../etc/passwd');
			expect(r2.ok).toBe(false);
			expect(r2.reason).toBe('traversal');

			const r3 = resolveSafeRepoFilePath(tempRoot, '..\\secret.txt');
			expect(r3.ok).toBe(false);
			expect(r3.reason).toBe('traversal');
		});

		it('rejects absolute paths, NUL bytes, and URL schemes', () => {
			expect(resolveSafeRepoFilePath(tempRoot, '/etc/passwd')).toMatchObject({
				ok: false,
				reason: 'absolute_path',
			});
			expect(resolveSafeRepoFilePath(tempRoot, 'C:\\Windows\\System32\\cmd.exe')).toMatchObject({
				ok: false,
				reason: 'absolute_path',
			});
			expect(resolveSafeRepoFilePath(tempRoot, 'src/core/ledger.ts\0.txt')).toMatchObject({
				ok: false,
				reason: 'invalid_path',
			});
			expect(resolveSafeRepoFilePath(tempRoot, 'file:///etc/passwd')).toMatchObject({
				ok: false,
				reason: 'url_scheme',
			});
			expect(resolveSafeRepoFilePath(tempRoot, 'https://evil.example/a.ts')).toMatchObject({
				ok: false,
				reason: 'url_scheme',
			});
			expect(resolveSafeRepoFilePath(tempRoot, 'javascript:alert(1)')).toMatchObject({
				ok: false,
				reason: 'url_scheme',
			});
		});

		it('rejects leaf and intermediate symlink escapes outside repoRoot', () => {
			const tryLink = (target: string, linkPath: string, type?: fs.symlink.Type): boolean => {
				try {
					fs.symlinkSync(target, linkPath, type);
					return true;
				} catch (err) {
					const code = (err as NodeJS.ErrnoException)?.code;
					if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) {
						return false;
					}
					throw err;
				}
			};
			const leafLink = path.join(tempRoot, 'src', 'core', 'escape-link.ts');
			if (!tryLink(path.join(outsideRoot, 'secret.txt'), leafLink)) return;

			const leafRes = resolveSafeRepoFilePath(tempRoot, 'src/core/escape-link.ts');
			expect(leafRes.ok).toBe(false);
			expect(leafRes.reason).toBe('symlink');

			const dirLink = path.join(tempRoot, 'src', 'linked-dir');
			if (!tryLink(outsideRoot, dirLink, 'dir')) return;

			const dirRes = resolveSafeRepoFilePath(tempRoot, 'src/linked-dir/secret.txt');
			expect(dirRes.ok).toBe(false);
			expect(dirRes.reason).toBe('symlink');
		});
	});
});
