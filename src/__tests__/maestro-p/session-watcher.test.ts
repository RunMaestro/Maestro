/**
 * @file session-watcher.test.ts
 * @description Tests for src/maestro-p/session-watcher.ts - discovers a
 * freshly-spawned claude TUI's session id by polling
 * `$CLAUDE_CONFIG_DIR/projects/<cwd-slug>/` for the first new `*.jsonl`
 * whose creation time is at or after the recorded spawn timestamp.
 *
 * Strategy: drive against real temp directories with `fs.mkdtempSync`
 * for isolation and a small poll interval for snappy assertions. Terminal
 * timeout cases fake only scheduler time; positive filesystem behavior keeps
 * native timers so birthtime, readdir, and ENOENT recovery stay exercised.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
	DEFAULT_DISCOVERY_POLL_INTERVAL_MS,
	DEFAULT_DISCOVERY_TIMEOUT_MS,
	cwdSlug,
	discoverSessionId,
	findForkedSession,
	findLatestSessionId,
	isForkedFromRow,
	noConversationFoundMessage,
	projectDirsFor,
	sessionTranscriptPath,
} from '../../maestro-p/session-watcher';
import { getErrorPatterns, matchErrorPattern } from '../../shared/agentErrorPatterns';
import { CLAUDE_PROJECT_DIR_MAX, encodeClaudeProjectPath } from '../../shared/pathUtils';

const FAST_POLL_MS = 10;

async function sleep(ms: number): Promise<void> {
	await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function expectDiscoveryRejection(
	promise: Promise<unknown>,
	message: RegExp | string
): Promise<void> {
	return promise.then(
		() => {
			throw new Error('Expected session discovery to reject');
		},
		(error: unknown) => {
			expect(error).toBeInstanceOf(Error);
			if (error instanceof Error) {
				expect(error.message).toMatch(message);
			}
		}
	);
}

describe('session-watcher', () => {
	let tempDir: string;
	let configDir: string;
	const cwd = '/Users/test/example-proj';
	const expectedSlug = '-Users-test-example-proj';

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-p-session-watcher-'));
		configDir = path.join(tempDir, '.claude');
	});

	afterEach(() => {
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	function projectsDir(): string {
		return path.join(configDir, 'projects', expectedSlug);
	}

	function ensureProjectsDir(): void {
		fs.mkdirSync(projectsDir(), { recursive: true });
	}

	function writeJsonl(sessionId: string, content = ''): string {
		ensureProjectsDir();
		const full = path.join(projectsDir(), `${sessionId}.jsonl`);
		fs.writeFileSync(full, content);
		return full;
	}

	describe('exposed constants', () => {
		it('DEFAULT_DISCOVERY_TIMEOUT_MS = 10000 (matches the run-mode spec)', () => {
			expect(DEFAULT_DISCOVERY_TIMEOUT_MS).toBe(10000);
		});

		it('DEFAULT_DISCOVERY_POLL_INTERVAL_MS = 75 (matches JsonlTailer cadence)', () => {
			expect(DEFAULT_DISCOVERY_POLL_INTERVAL_MS).toBe(75);
		});
	});

	describe('cwdSlug()', () => {
		it('replaces every non-alphanumeric character with `-` (canonical claude rule)', () => {
			expect(cwdSlug('/Users/test/example-proj')).toBe('-Users-test-example-proj');
		});

		it('replaces dots (which look alphanumeric to the eye) with `-`', () => {
			// `/Users/foo/.claude-mem/observer` and `/Users/foo/.claude-mem-observer`
			// collide under this rule - that's a known claude behavior, not our
			// problem to disambiguate.
			expect(cwdSlug('/Users/foo/.claude-mem/observer')).toBe('-Users-foo--claude-mem-observer');
		});

		it('handles a path that is already all dashes / hyphens', () => {
			expect(cwdSlug('---')).toBe('---');
		});

		it('handles an empty string', () => {
			expect(cwdSlug('')).toBe('');
		});

		it('strips trailing separators so a cwd saved with one still resolves', () => {
			expect(cwdSlug('/Users/test/example-proj/')).toBe('-Users-test-example-proj');
			expect(cwdSlug('C:\\Users\\test\\repo\\')).toBe('C--Users-test-repo');
		});

		it('leaves filesystem roots intact', () => {
			expect(cwdSlug('/')).toBe('-');
			expect(cwdSlug('C:\\')).toBe('C--');
		});

		it('names the folder the desktop reads, for a long cwd too', () => {
			const longCwd = `/Users/test/${'x'.repeat(250)}`;
			expect(cwdSlug(longCwd)).toBe(encodeClaudeProjectPath(longCwd));
			expect(cwdSlug(longCwd).length).toBeGreaterThan(CLAUDE_PROJECT_DIR_MAX);
		});
	});

	describe('sessionTranscriptPath()', () => {
		it('points at <configDir>/projects/<slug>/<id>.jsonl, where claude writes it', () => {
			const written = writeJsonl('abc-123');
			expect(sessionTranscriptPath(configDir, cwd, 'abc-123')).toBe(written);
		});
	});

	describe('a cwd whose slug is longer than claude keeps', () => {
		// Measured on claude 2.1.353: a long cwd's folder is the first 200 slug characters, `-`,
		// and a hash of the cwd. maestro-p once crashed on ENAMETOOLONG looking for the full slug.
		const longCwd = `/Users/test/${'x'.repeat(80)}/${'y'.repeat(80)}/${'z'.repeat(80)}/end`;
		const exact = cwdSlug(longCwd);
		const capped = exact.slice(0, CLAUDE_PROJECT_DIR_MAX);

		function writeLongJsonl(name: string, sessionId: string): string {
			const dir = path.join(configDir, 'projects', name);
			fs.mkdirSync(dir, { recursive: true });
			const full = path.join(dir, `${sessionId}.jsonl`);
			fs.writeFileSync(full, '');
			return full;
		}

		it('lists the exact folder first, then other hash-suffixed folders under the capped name', () => {
			writeLongJsonl(`${capped}-attqyc`, 's1');
			fs.mkdirSync(path.join(configDir, 'projects', `${capped}-x-other`), { recursive: true });
			expect(projectDirsFor(configDir, longCwd)).toEqual([
				path.join(configDir, 'projects', exact),
				path.join(configDir, 'projects', `${capped}-attqyc`),
			]);
		});

		it('names the exact folder before claude has made any', () => {
			expect(projectDirsFor(path.join(configDir, 'missing'), longCwd)).toEqual([
				path.join(configDir, 'missing', 'projects', exact),
			]);
		});

		it('resolves a resumed transcript in whichever capped folder holds it', () => {
			writeLongJsonl(`${capped}-aaaa1`, 'other');
			const written = writeLongJsonl(`${capped}-bbbb2`, 'wanted');
			expect(sessionTranscriptPath(configDir, longCwd, 'wanted')).toBe(written);
		});

		it('takes a new session from the exact folder over a sibling that shares the capped name', async () => {
			const spawnTimestamp = Date.now();
			await sleep(5);
			writeLongJsonl(`${capped}-sibling1`, 'sibling');
			await sleep(5);
			const ours = writeLongJsonl(exact, 'ours');
			await expect(
				discoverSessionId({
					configDir,
					cwd: longCwd,
					spawnTimestamp,
					pollIntervalMs: FAST_POLL_MS,
					timeoutMs: 1000,
				})
			).resolves.toEqual({ sessionId: 'ours', jsonlPath: ours });
		});

		it("continues the exact folder's latest session, not a newer sibling's", async () => {
			const ours = '11111111-1111-4111-8111-111111111111';
			writeLongJsonl(exact, ours);
			await sleep(20);
			writeLongJsonl(`${capped}-sibling1`, '22222222-2222-4222-8222-222222222222');
			await expect(findLatestSessionId(configDir, longCwd)).resolves.toBe(ours);
		});

		it('discovers a session whose folder appears after discovery starts', async () => {
			const discovering = discoverSessionId({
				configDir,
				cwd: longCwd,
				spawnTimestamp: Date.now() - 1000,
				expectSessionId: 'late',
				pollIntervalMs: FAST_POLL_MS,
				timeoutMs: 2000,
			});
			await sleep(FAST_POLL_MS * 3);
			const written = writeLongJsonl(`${capped}-cccc3`, 'late');
			await expect(discovering).resolves.toEqual({ sessionId: 'late', jsonlPath: written });
		});
	});

	describe('noConversationFoundMessage()', () => {
		// The desktop recovers a dead resume only when the failure classifies as
		// session_not_found. A TUI turn must read exactly like a print turn.
		it('classifies as session_not_found for claude-code', () => {
			const match = matchErrorPattern(
				getErrorPatterns('claude-code'),
				noConversationFoundMessage('607fee3e-cf47-4ef8-a7d9-e6bb4931cca7')
			);
			expect(match?.type).toBe('session_not_found');
		});
	});

	describe('discoverSessionId()', () => {
		it('returns the basename and full path of a file dropped after spawnTimestamp', async () => {
			const spawnTimestamp = Date.now();
			// Tiny wait so the file's birthtime is strictly after spawnTimestamp
			// on filesystems with coarse-grained timestamps.
			await sleep(5);
			const sessionId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
			const filePath = writeJsonl(sessionId);

			const result = await discoverSessionId({
				configDir,
				cwd,
				spawnTimestamp,
				timeoutMs: 1000,
				pollIntervalMs: FAST_POLL_MS,
			});

			expect(result.sessionId).toBe(sessionId);
			expect(result.jsonlPath).toBe(filePath);
		});

		it('ignores pre-existing files whose creation time is before spawnTimestamp', async () => {
			ensureProjectsDir();
			writeJsonl('old-session-id');

			// Wait so `Date.now()` is observably after the old file's birthtime.
			await sleep(20);
			const spawnTimestamp = Date.now();
			await sleep(5);

			const newId = 'new-session-id';
			writeJsonl(newId);

			const result = await discoverSessionId({
				configDir,
				cwd,
				spawnTimestamp,
				timeoutMs: 1000,
				pollIntervalMs: FAST_POLL_MS,
			});

			expect(result.sessionId).toBe(newId);
		});

		it('picks the earliest among multiple eligible candidates', async () => {
			const spawnTimestamp = Date.now();
			await sleep(5);
			const firstId = 'first-id';
			const firstPath = writeJsonl(firstId);
			// Stagger so birthtimes differ even on coarse-resolution filesystems.
			await sleep(30);
			writeJsonl('second-id');

			const result = await discoverSessionId({
				configDir,
				cwd,
				spawnTimestamp,
				timeoutMs: 1000,
				pollIntervalMs: FAST_POLL_MS,
			});

			expect(result.sessionId).toBe(firstId);
			expect(result.jsonlPath).toBe(firstPath);
		});

		it('with expectSessionId, returns THAT file even when a sibling appears first (no cross-talk)', async () => {
			const spawnTimestamp = Date.now();
			await sleep(5);
			// A concurrent sibling session writes its transcript FIRST. The legacy
			// earliest-new heuristic would wrongly attach to this one.
			writeJsonl('sibling-concurrent-id');
			await sleep(30);
			const mineId = 'my-pre-assigned-id';
			const minePath = writeJsonl(mineId);

			const result = await discoverSessionId({
				configDir,
				cwd,
				spawnTimestamp,
				expectSessionId: mineId,
				timeoutMs: 1000,
				pollIntervalMs: FAST_POLL_MS,
			});

			// Must resolve to the pre-assigned id, NOT the earlier sibling.
			expect(result.sessionId).toBe(mineId);
			expect(result.jsonlPath).toBe(minePath);
		});

		it('with expectSessionId, waits for the specific file and ignores unrelated ones', async () => {
			const spawnTimestamp = Date.now();
			const mineId = 'expected-late-id';
			const discoveryPromise = discoverSessionId({
				configDir,
				cwd,
				spawnTimestamp,
				expectSessionId: mineId,
				timeoutMs: 1500,
				pollIntervalMs: FAST_POLL_MS,
			});
			// An unrelated session appears first; discovery must NOT resolve on it.
			await sleep(30);
			writeJsonl('unrelated-id');
			await sleep(30);
			const minePath = writeJsonl(mineId);

			const result = await discoveryPromise;
			expect(result.sessionId).toBe(mineId);
			expect(result.jsonlPath).toBe(minePath);
		});

		it('with expectSessionId, rejects with a descriptive error if that file never appears', async () => {
			const spawnTimestamp = Date.now();
			// A different session shows up, but never the expected one.
			writeJsonl('some-other-id');
			vi.useFakeTimers();
			try {
				const discoveryPromise = discoverSessionId({
					configDir,
					cwd,
					spawnTimestamp,
					expectSessionId: 'never-written-id',
					timeoutMs: 250,
					pollIntervalMs: FAST_POLL_MS,
				});
				const rejection = expectDiscoveryRejection(
					discoveryPromise,
					/never-written-id\.jsonl did not appear/
				);
				await vi.advanceTimersByTimeAsync(250);
				await rejection;
			} finally {
				vi.useRealTimers();
			}
		});

		it('tolerates the projects dir not existing yet - picks up the file once it appears', async () => {
			const spawnTimestamp = Date.now();
			// Kick off discovery before the directory exists. Claude lazily
			// creates `projects/<slug>/` on the first session for a cwd.
			const discoveryPromise = discoverSessionId({
				configDir,
				cwd,
				spawnTimestamp,
				timeoutMs: 1500,
				pollIntervalMs: FAST_POLL_MS,
			});
			// Drop the file mid-flight after a brief delay.
			await sleep(40);
			const sessionId = 'late-session-id';
			const filePath = writeJsonl(sessionId);

			const result = await discoveryPromise;
			expect(result.sessionId).toBe(sessionId);
			expect(result.jsonlPath).toBe(filePath);
		});

		it('ignores non-.jsonl entries in the projects dir', async () => {
			ensureProjectsDir();
			const spawnTimestamp = Date.now();
			await sleep(5);
			fs.writeFileSync(path.join(projectsDir(), 'README.md'), 'noise');
			fs.writeFileSync(path.join(projectsDir(), 'config.json'), '{}');
			const sessionId = 'real-session';
			const filePath = writeJsonl(sessionId);

			const result = await discoverSessionId({
				configDir,
				cwd,
				spawnTimestamp,
				timeoutMs: 1000,
				pollIntervalMs: FAST_POLL_MS,
			});

			expect(result.sessionId).toBe(sessionId);
			expect(result.jsonlPath).toBe(filePath);
		});

		it('ignores subdirectories that happen to end in .jsonl', async () => {
			ensureProjectsDir();
			const spawnTimestamp = Date.now();
			await sleep(5);
			fs.mkdirSync(path.join(projectsDir(), 'weird-dir.jsonl'));
			const sessionId = 'real-session';
			writeJsonl(sessionId);

			const result = await discoverSessionId({
				configDir,
				cwd,
				spawnTimestamp,
				timeoutMs: 1000,
				pollIntervalMs: FAST_POLL_MS,
			});

			expect(result.sessionId).toBe(sessionId);
		});

		it('rejects with a descriptive error when no file appears within the timeout', async () => {
			const spawnTimestamp = Date.now();
			vi.useFakeTimers();
			try {
				const discoveryPromise = discoverSessionId({
					configDir,
					cwd,
					spawnTimestamp,
					timeoutMs: 100,
					pollIntervalMs: FAST_POLL_MS,
				});
				const rejection = expectDiscoveryRejection(discoveryPromise, /no new \.jsonl appeared/);
				await vi.advanceTimersByTimeAsync(100);
				await rejection;
			} finally {
				vi.useRealTimers();
			}
		});

		it('rejects when only pre-spawn files exist (i.e., none satisfy the timestamp filter)', async () => {
			ensureProjectsDir();
			writeJsonl('stale-session');
			await sleep(20);
			const spawnTimestamp = Date.now();
			vi.useFakeTimers();
			try {
				const discoveryPromise = discoverSessionId({
					configDir,
					cwd,
					spawnTimestamp,
					timeoutMs: 100,
					pollIntervalMs: FAST_POLL_MS,
				});
				const rejection = expectDiscoveryRejection(discoveryPromise, /no new \.jsonl appeared/);
				await vi.advanceTimersByTimeAsync(100);
				await rejection;
			} finally {
				vi.useRealTimers();
			}
		});

		it('builds the watch path from configDir + projects/ + cwdSlug(cwd)', async () => {
			// Files dropped in the WRONG cwd-slug must not be picked up.
			const otherSlugDir = path.join(configDir, 'projects', '-Users-test-other');
			fs.mkdirSync(otherSlugDir, { recursive: true });
			const spawnTimestamp = Date.now();
			await sleep(5);
			fs.writeFileSync(path.join(otherSlugDir, 'wrong-session.jsonl'), '');

			vi.useFakeTimers();
			try {
				const wrongPathPromise = discoverSessionId({
					configDir,
					cwd,
					spawnTimestamp,
					timeoutMs: 100,
					pollIntervalMs: FAST_POLL_MS,
				});
				const wrongPathRejection = expectDiscoveryRejection(
					wrongPathPromise,
					/no new \.jsonl appeared/
				);
				await vi.advanceTimersByTimeAsync(100);
				await wrongPathRejection;

				// And the error mentions the correct (expected) directory.
				const expectedPathPromise = discoverSessionId({
					configDir,
					cwd,
					spawnTimestamp,
					timeoutMs: 50,
					pollIntervalMs: FAST_POLL_MS,
				});
				const expectedPathRejection = expectDiscoveryRejection(expectedPathPromise, expectedSlug);
				await vi.advanceTimersByTimeAsync(50);
				await expectedPathRejection;
			} finally {
				vi.useRealTimers();
			}
		});

		// `/clear` rotates claude onto a new session while the old transcript is
		// still being tailed; the rotation watch must never hand back the session
		// it is already following.
		it('skips excludeSessionIds in the earliest-new scan', async () => {
			const spawnTimestamp = Date.now() - 1000;
			writeJsonl('aaaa-current');
			await sleep(20);
			writeJsonl('bbbb-rotated');
			const result = await discoverSessionId({
				configDir,
				cwd,
				spawnTimestamp,
				excludeSessionIds: new Set(['aaaa-current']),
				timeoutMs: 500,
				pollIntervalMs: FAST_POLL_MS,
			});
			expect(result.sessionId).toBe('bbbb-rotated');
		});

		it('keeps waiting when only an excluded session exists', async () => {
			writeJsonl('aaaa-current');
			await expectDiscoveryRejection(
				discoverSessionId({
					configDir,
					cwd,
					spawnTimestamp: Date.now() - 1000,
					excludeSessionIds: new Set(['aaaa-current']),
					timeoutMs: 60,
					pollIntervalMs: FAST_POLL_MS,
				}),
				/no new \.jsonl appeared/
			);
		});
	});

	// claude refuses `--continue` together with the `--session-id` maestro-p
	// pre-assigns, so run mode resolves the session `--continue` would pick.
	describe('findLatestSessionId()', () => {
		const A = '11111111-2222-4333-8444-555555555555';
		const B = '66666666-7777-4888-9999-aaaaaaaaaaaa';

		function setMtime(file: string, secondsAgo: number): void {
			const t = new Date(Date.now() - secondsAgo * 1000);
			fs.utimesSync(file, t, t);
		}

		it('returns null when the project folder does not exist', async () => {
			expect(await findLatestSessionId(configDir, cwd)).toBeNull();
		});

		it('returns null when the folder holds no session transcripts', async () => {
			ensureProjectsDir();
			fs.writeFileSync(path.join(projectsDir(), 'notes.txt'), 'x');
			expect(await findLatestSessionId(configDir, cwd)).toBeNull();
		});

		it('picks the most recently written transcript, not the newest file name', async () => {
			setMtime(writeJsonl(B), 300);
			setMtime(writeJsonl(A), 10);
			expect(await findLatestSessionId(configDir, cwd)).toBe(A);
		});

		it('ignores files that are not `<uuid>.jsonl` and folders named like one', async () => {
			setMtime(writeJsonl(A), 300);
			setMtime(writeJsonl('agent-1234'), 1);
			fs.mkdirSync(path.join(projectsDir(), `${B}.jsonl`));
			expect(await findLatestSessionId(configDir, cwd)).toBe(A);
		});
	});

	describe('findForkedSession (claude copied a resumed conversation to another account)', () => {
		const RESUMED = '11111111-1111-4111-8111-111111111111';
		const FORK = '22222222-2222-4222-8222-222222222222';
		const OTHER = '33333333-3333-4333-8333-333333333333';
		// Row shapes from claude 2.1.341's copy: metadata first, then the copied
		// conversation, each copied row tagged with the session it came from.
		const forkRows = (from: string) =>
			[
				{ type: 'session-owner', sessionId: FORK },
				{ type: 'api-request-route', sessionId: FORK },
				{
					type: 'user',
					sessionId: FORK,
					forkedFrom: { sessionId: from, messageUuid: 'm1' },
					message: { role: 'user', content: 'an earlier prompt' },
				},
			]
				.map((row) => JSON.stringify(row))
				.join('\n') + '\n';

		it('finds the copy by its forkedFrom rows, not by being the newest file', async () => {
			writeJsonl(RESUMED, '{"type":"user"}\n');
			const since = Date.now() - 1000;
			writeJsonl(FORK, forkRows(RESUMED));
			// A concurrent fresh spawn in the same folder, written after the copy.
			writeJsonl(OTHER, '{"type":"user","sessionId":"x"}\n');
			const found = await findForkedSession({
				configDir,
				cwd,
				fromSessionId: RESUMED,
				since,
				timeoutMs: 50,
				pollIntervalMs: FAST_POLL_MS,
			});
			expect(found).toEqual({
				sessionId: FORK,
				jsonlPath: path.join(projectsDir(), `${FORK}.jsonl`),
			});
		});

		it('ignores a copy of a different session, and one made before the answer', async () => {
			writeJsonl(FORK, forkRows(OTHER));
			expect(
				await findForkedSession({
					configDir,
					cwd,
					fromSessionId: RESUMED,
					since: 0,
					timeoutMs: 30,
					pollIntervalMs: FAST_POLL_MS,
				})
			).toBeNull();
			writeJsonl(FORK, forkRows(RESUMED));
			expect(
				await findForkedSession({
					configDir,
					cwd,
					fromSessionId: RESUMED,
					since: Date.now() + 60_000,
					timeoutMs: 30,
					pollIntervalMs: FAST_POLL_MS,
				})
			).toBeNull();
		});

		it('waits for a copy that lands after the call', async () => {
			ensureProjectsDir();
			const pending = findForkedSession({
				configDir,
				cwd,
				fromSessionId: RESUMED,
				since: Date.now() - 1000,
				timeoutMs: 2000,
				pollIntervalMs: FAST_POLL_MS,
			});
			await sleep(30);
			writeJsonl(FORK, forkRows(RESUMED));
			expect((await pending)?.sessionId).toBe(FORK);
		});

		it('isForkedFromRow tells copied rows from the turn the copy then runs', () => {
			expect(isForkedFromRow({ type: 'user', forkedFrom: { sessionId: RESUMED } }, RESUMED)).toBe(
				true
			);
			expect(isForkedFromRow({ type: 'user', forkedFrom: { sessionId: OTHER } }, RESUMED)).toBe(
				false
			);
			expect(isForkedFromRow({ type: 'user', sessionId: FORK }, RESUMED)).toBe(false);
			expect(isForkedFromRow(null, RESUMED)).toBe(false);
		});
	});
});
