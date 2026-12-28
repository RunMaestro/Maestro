import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	getSessionDiskSyncState,
	readOmpLikeSessionTranscript,
	scanRecentExternalSessions,
} from '../../main/omp-workbench/recentSessionsScanner';

function writeFileWithMtime(filePath: string, content: string, mtimeMs: number): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, content, 'utf8');
	const t = new Date(mtimeMs);
	fs.utimesSync(filePath, t, t);
}

describe('recentSessionsScanner', () => {
	let tempHome: string;
	const nowMs = Date.UTC(2026, 11, 9, 18, 0, 0);

	beforeEach(() => {
		tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-recent-sessions-'));
	});

	afterEach(() => {
		fs.rmSync(tempHome, { recursive: true, force: true });
	});

	it('discovers recent sessions across OMP, Pi, Claude, Codex, Copilot, Droid, and Grok within the lookback window', async () => {
		const twoHoursAgo = nowMs - 2 * 60 * 60 * 1000;
		const fiveHoursAgo = nowMs - 5 * 60 * 60 * 1000;
		const thirtyHoursAgo = nowMs - 30 * 60 * 60 * 1000;

		// 1. OMP recent + OMP stale (30h old, outside 24h)
		writeFileWithMtime(
			path.join(tempHome, '.omp', 'agent', 'sessions', 'proj-a', '2026-12-09_omp-recent.jsonl'),
			[
				JSON.stringify({
					type: 'session',
					id: 'omp-recent',
					cwd: 'C:\\Work\\Alpha',
					timestamp: new Date(twoHoursAgo).toISOString(),
				}),
				JSON.stringify({ type: 'title', title: 'Refactor auth middleware' }),
				JSON.stringify({
					type: 'message',
					id: 'm1',
					message: { role: 'user', content: [{ type: 'text', text: 'Refactor auth middleware' }] },
				}),
				JSON.stringify({
					type: 'message',
					id: 'm2',
					message: { role: 'assistant', content: [{ type: 'text', text: 'Starting now.' }] },
				}),
			].join('\n'),
			twoHoursAgo
		);
		writeFileWithMtime(
			path.join(tempHome, '.omp', 'agent', 'sessions', 'proj-a', '2026-12-08_omp-old.jsonl'),
			[
				JSON.stringify({ type: 'session', id: 'omp-old', cwd: 'C:\\Work\\Alpha' }),
				JSON.stringify({
					type: 'message',
					message: { role: 'user', content: 'Old session beyond 24h' },
				}),
			].join('\n'),
			thirtyHoursAgo
		);

		// 2. Pi recent
		writeFileWithMtime(
			path.join(tempHome, '.pi', 'agent', 'sessions', 'proj-b', '2026-12-09_pi-recent.jsonl'),
			[
				JSON.stringify({ type: 'session', id: 'pi-recent', cwd: 'C:\\Work\\Beta' }),
				JSON.stringify({
					type: 'message',
					id: 'pm1',
					message: { role: 'user', content: 'Benchmark streaming parser' },
				}),
			].join('\n'),
			fiveHoursAgo
		);

		// 3. Claude Code recent (plus subagent file that must be skipped)
		writeFileWithMtime(
			path.join(tempHome, '.claude', 'projects', 'C--Work-Gamma', 'claude-sess-1.jsonl'),
			[
				JSON.stringify({
					type: 'user',
					sessionId: 'claude-sess-1',
					cwd: 'C:\\Work\\Gamma',
					timestamp: new Date(twoHoursAgo - 10_000).toISOString(),
					message: { role: 'user', content: 'Fix flaky websocket reconnect test' },
				}),
			].join('\n'),
			twoHoursAgo - 10_000
		);
		writeFileWithMtime(
			path.join(tempHome, '.claude', 'projects', 'C--Work-Gamma', 'agent-sub1.jsonl'),
			JSON.stringify({
				type: 'user',
				sessionId: 'agent-sub1',
				cwd: 'C:\\Work\\Gamma',
				message: { role: 'user', content: 'Internal worker' },
			}),
			twoHoursAgo
		);

		// 4. Codex recent
		writeFileWithMtime(
			path.join(
				tempHome,
				'.codex',
				'sessions',
				'2026',
				'12',
				'09',
				'rollout-2026-12-09-codex-1.jsonl'
			),
			[
				JSON.stringify({
					type: 'session_meta',
					payload: {
						id: 'codex-1',
						cwd: 'C:\\Work\\Delta',
						timestamp: new Date(twoHoursAgo - 20_000).toISOString(),
					},
				}),
				JSON.stringify({
					type: 'response_item',
					payload: {
						type: 'message',
						role: 'user',
						content: [{ type: 'input_text', text: 'Audit SQL migrations' }],
					},
				}),
			].join('\n'),
			twoHoursAgo - 20_000
		);

		// 5. Copilot CLI recent
		const copilotDir = path.join(tempHome, '.copilot', 'session-state', 'cop-123');
		writeFileWithMtime(
			path.join(copilotDir, 'workspace.yaml'),
			'cwd: "C:\\\\Work\\\\Epsilon"\nsummary: "Add retry backoff"\n',
			fiveHoursAgo
		);
		writeFileWithMtime(
			path.join(copilotDir, 'events.jsonl'),
			JSON.stringify({ type: 'user.message', data: { content: 'Add retry backoff' } }),
			fiveHoursAgo
		);

		// 6. Factory Droid recent
		writeFileWithMtime(
			path.join(tempHome, '.factory', 'sessions', '-Work-Zeta', 'droid-1.jsonl'),
			[
				JSON.stringify({
					type: 'session_start',
					id: 'droid-1',
					cwd: 'C:\\Work\\Zeta',
					title: 'Optimize bundler',
				}),
				JSON.stringify({
					type: 'message',
					message: { role: 'user', content: 'Optimize bundler' },
				}),
			].join('\n'),
			fiveHoursAgo - 5_000
		);

		// 7. Grok CLI recent
		writeFileWithMtime(
			path.join(tempHome, '.grok', 'sessions', 'C%3A%2FWork%2FEta', 'grok-1', 'summary.json'),
			JSON.stringify({
				id: 'grok-1',
				cwd: 'C:/Work/Eta',
				title: 'Profile memory leak',
				updated_at: new Date(fiveHoursAgo - 10_000).toISOString(),
				message_count: 6,
			}),
			fiveHoursAgo - 10_000
		);

		// Scan 24h window -> should include all 7 recent sessions, exclude 30h-old OMP & Claude subagent
		const res24 = await scanRecentExternalSessions({
			sinceHours: 24,
			homeDir: tempHome,
			nowMs,
		});
		expect(res24.sinceHours).toBe(24);
		expect(res24.sessions.map((s) => `${s.provider}:${s.sessionId}`)).toEqual([
			'omp:omp-recent',
			'claude-code:claude-sess-1',
			'codex:codex-1',
			'pi:pi-recent',
			'copilot-cli:cop-123',
			'factory-droid:droid-1',
			'grok:grok-1',
		]);
		expect(res24.sessions[0].title).toBe('Refactor auth middleware');
		expect(res24.sessions[0].messageCount).toBe(2);

		// Expanding window to 48h brings in the 30h-old OMP session
		const res48 = await scanRecentExternalSessions({
			sinceHours: 48,
			homeDir: tempHome,
			nowMs,
		});
		expect(res48.sessions.some((s) => s.sessionId === 'omp-old')).toBe(true);
	});

	it('reads Pi JSONL transcripts safely and rejects paths outside allowed session roots', async () => {
		const piFile = path.join(
			tempHome,
			'.pi',
			'agent',
			'sessions',
			'proj-b',
			'2026-12-09_pi-1.jsonl'
		);
		writeFileWithMtime(
			piFile,
			[
				JSON.stringify({ type: 'session', id: 'pi-1', cwd: 'C:\\Work\\Beta' }),
				JSON.stringify({
					type: 'message',
					id: 'u1',
					timestamp: nowMs - 5_000,
					message: { role: 'user', content: [{ type: 'text', text: 'Hello Pi' }] },
				}),
				JSON.stringify({
					type: 'message',
					id: 'a1',
					timestamp: nowMs - 2_000,
					message: { role: 'assistant', content: [{ type: 'text', text: 'Hi from Pi!' }] },
				}),
			].join('\n'),
			nowMs
		);

		const messages = await readOmpLikeSessionTranscript(piFile, 20, tempHome);
		expect(messages).toHaveLength(2);
		expect(messages[0]).toMatchObject({ role: 'user', content: 'Hello Pi', uuid: 'u1' });
		expect(messages[1]).toMatchObject({ role: 'assistant', content: 'Hi from Pi!', uuid: 'a1' });

		// Path outside ~/.pi/agent/sessions and ~/.omp/agent/sessions must be refused
		const outsideFile = path.join(tempHome, 'secret.jsonl');
		writeFileWithMtime(
			outsideFile,
			'{"type":"message","message":{"role":"user","content":"nope"}}',
			nowMs
		);
		const refused = await readOmpLikeSessionTranscript(outsideFile, 20, tempHome);
		expect(refused).toEqual([]);
	});

	it('detects external disk modifications via getSessionDiskSyncState across providers', async () => {
		const t1 = nowMs - 60_000;
		const t2 = nowMs - 5_000;

		const ompPath = path.join(
			tempHome,
			'.omp',
			'agent',
			'sessions',
			'proj-x',
			'2026-12-09_sync-1.jsonl'
		);
		writeFileWithMtime(
			ompPath,
			JSON.stringify({ type: 'session', id: 'sync-1', cwd: 'C:\\Work\\Sync' }) + '\n',
			t1
		);

		// First stat by bare UUID resolves & caches the backing JSONL file
		const first = await getSessionDiskSyncState(
			{ provider: 'omp', sessionId: 'sync-1', cwd: 'C:\\Work\\Sync' },
			tempHome
		);
		expect(first.found).toBe(true);
		expect(first.sourceFilePath).toBe(ompPath);
		expect(first.fingerprint).toBeTruthy();

		// Simulate an external terminal CLI appending a new turn later
		writeFileWithMtime(
			ompPath,
			[
				JSON.stringify({ type: 'session', id: 'sync-1', cwd: 'C:\\Work\\Sync' }),
				JSON.stringify({ type: 'message', message: { role: 'user', content: 'External turn' } }),
			].join('\n'),
			t2
		);

		const second = await getSessionDiskSyncState(
			{ provider: 'omp', sessionId: ompPath, cwd: 'C:\\Work\\Sync' },
			tempHome
		);
		expect(second.found).toBe(true);
		expect(second.fingerprint).not.toBe(first.fingerprint);
		expect(second.modifiedAt).toBeGreaterThan(first.modifiedAt);
		expect(second.sizeBytes).toBeGreaterThan(first.sizeBytes);

		// Missing session returns found: false cleanly
		const missing = await getSessionDiskSyncState(
			{ provider: 'claude-code', sessionId: 'does-not-exist', cwd: 'C:\\Work\\Sync' },
			tempHome
		);
		expect(missing.found).toBe(false);
		expect(missing.fingerprint).toBeNull();
	});

	it('respects custom configDir (e.g. GROK_HOME) in getSessionDiskSyncState', async () => {
		const customGrokHome = path.join(tempHome, 'custom-grok-account');
		const historyPath = path.join(
			customGrokHome,
			'sessions',
			'C%3A%2FWork%2FProj',
			'grok-alt-1',
			'chat_history.jsonl'
		);
		writeFileWithMtime(
			historyPath,
			JSON.stringify({ role: 'user', content: 'from custom GROK_HOME' }) + '\n',
			nowMs - 5_000
		);

		const defaultLookup = await getSessionDiskSyncState(
			{ provider: 'grok', sessionId: 'grok-alt-1', cwd: 'C:/Work/Proj' },
			tempHome
		);
		expect(defaultLookup.found).toBe(false);

		const scopedLookup = await getSessionDiskSyncState(
			{
				provider: 'grok',
				sessionId: 'grok-alt-1',
				cwd: 'C:/Work/Proj',
				configDir: customGrokHome,
			},
			tempHome
		);
		expect(scopedLookup.found).toBe(true);
		expect(scopedLookup.fingerprint).toBeTruthy();
	});
});
