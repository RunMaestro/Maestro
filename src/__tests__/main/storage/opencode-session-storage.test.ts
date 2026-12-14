// @vitest-environment node
/**
 * OpenCode session storage against a real `opencode.db`.
 *
 * OpenCode v1.2+ keeps every conversation in SQLite. On macOS the Go binary
 * uses XDG paths, not `~/Library/Application Support`, so the database lives
 * at `~/.local/share/opencode/opencode.db` (or `$XDG_DATA_HOME/opencode/`).
 * Pre-v1.2 installs left JSON under `.../opencode/storage/`, and a migrated
 * machine can have both.
 *
 * These tests build that layout under a temp home and run the real queries
 * (through the `node:sqlite` shim, since the better-sqlite3 binary is built
 * for Electron). They cover what the resume flow reads back: the turns a
 * `run --session <id>` continuation appended, which project a session belongs
 * to, and the JSON fallback/merge.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import * as path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { canLoadNodeSqlite } from '../../helpers/nodeSqlite';

const { homeRef } = vi.hoisted(() => ({ homeRef: { current: '' } }));

// Keep real fixture I/O while allowing spies on the adapter's default fs import.
vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	const mocked = { ...actual };
	return { ...mocked, default: mocked };
});

vi.mock('os', async () => {
	const actual = await vi.importActual<typeof import('os')>('os');
	const mocked = { ...actual, homedir: () => homeRef.current };
	return { ...mocked, default: mocked };
});

vi.mock('better-sqlite3', async () => {
	const { nodeSqliteBetterSqlite3Mock } = await import('../../helpers/nodeSqlite');
	return nodeSqliteBetterSqlite3Mock();
});

vi.mock('../../../shared/platformDetection', async () => {
	const actual = await vi.importActual<typeof import('../../../shared/platformDetection')>(
		'../../../shared/platformDetection'
	);
	// macOS: no %APPDATA% fallback candidate.
	return { ...actual, isWindows: () => false, isMacOS: () => true };
});

type Storage = import('../../../main/storage/opencode-session-storage').OpenCodeSessionStorage;

// Resolved so the fixtures speak the host's native path form: the storage
// compares path.resolve()d paths, and OpenCode records native ones (on the
// Windows CI leg this becomes a drive-letter path).
const PROJECT = path.resolve('/Users/jane/Code/my_app');

interface Turn {
	id: string;
	role: 'user' | 'assistant';
	text: string;
	at: number;
	tokens?: { input: number; output: number; cache?: { read: number; write: number } };
	cost?: number;
}

/** Create `opencode.db` with the v1.2 tables Maestro reads. */
function createDb(dbPath: string): DatabaseSync {
	fs.mkdirSync(path.dirname(dbPath), { recursive: true });
	const db = new DatabaseSync(dbPath);
	db.exec(`
		CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL);
		CREATE TABLE session (
			id TEXT PRIMARY KEY, project_id TEXT NOT NULL, directory TEXT, title TEXT,
			version TEXT, time_created INTEGER, time_updated INTEGER,
			summary_additions INTEGER, summary_deletions INTEGER, summary_files INTEGER
		);
		CREATE TABLE message (
			id TEXT PRIMARY KEY, session_id TEXT NOT NULL, time_created INTEGER,
			time_updated INTEGER, data TEXT NOT NULL
		);
		CREATE TABLE part (
			id TEXT PRIMARY KEY, message_id TEXT NOT NULL, time_created INTEGER, data TEXT NOT NULL
		);
	`);
	return db;
}

function addProject(db: DatabaseSync, id: string, worktree: string): void {
	db.prepare('INSERT INTO project (id, worktree) VALUES (?, ?)').run(id, worktree);
}

function addSession(
	db: DatabaseSync,
	s: {
		id: string;
		projectId: string;
		directory: string;
		title?: string;
		created: number;
		updated: number;
	}
): void {
	db.prepare(
		'INSERT INTO session (id, project_id, directory, title, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
	).run(s.id, s.projectId, s.directory, s.title ?? '', '1.2.0', s.created, s.updated);
}

function addTurns(db: DatabaseSync, sessionId: string, turns: Turn[]): void {
	for (const t of turns) {
		db.prepare(
			'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
		).run(
			t.id,
			sessionId,
			t.at,
			t.at,
			JSON.stringify({ role: t.role, tokens: t.tokens, cost: t.cost })
		);
		db.prepare('INSERT INTO part (id, message_id, time_created, data) VALUES (?, ?, ?, ?)').run(
			`${t.id}-p`,
			t.id,
			t.at,
			JSON.stringify({ type: 'text', text: t.text })
		);
	}
}

/** Write a pre-v1.2 JSON store under `<dataDir>/storage`. */
function writeJsonSession(
	dataDir: string,
	s: { projectId: string; worktree: string; sessionId: string; turns: Turn[]; updated: number }
): void {
	const storage = path.join(dataDir, 'storage');
	const write = (rel: string, data: unknown) => {
		const file = path.join(storage, rel);
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, JSON.stringify(data));
	};
	write(`project/${s.projectId}.json`, { id: s.projectId, worktree: s.worktree });
	write(`session/${s.projectId}/${s.sessionId}.json`, {
		id: s.sessionId,
		projectID: s.projectId,
		directory: s.worktree,
		title: 'legacy',
		time: { created: s.turns[0]?.at ?? s.updated, updated: s.updated },
	});
	for (const t of s.turns) {
		write(`message/${s.sessionId}/${t.id}.json`, {
			id: t.id,
			sessionID: s.sessionId,
			role: t.role,
			time: { created: t.at },
		});
		write(`part/${t.id}/${t.id}-p.json`, {
			id: `${t.id}-p`,
			messageID: t.id,
			type: 'text',
			text: t.text,
		});
	}
}

/** Two `opencode run --session <id>` invocations appending to one conversation. */
function twoResumedTurns(prefix: string, start: number): Turn[] {
	return [
		{
			id: `${prefix}-m1`,
			role: 'user',
			text: 'add a test',
			at: start,
		},
		{
			id: `${prefix}-m2`,
			role: 'assistant',
			text: 'Added a test.',
			at: start + 5_000,
			tokens: { input: 100, output: 20, cache: { read: 50, write: 10 } },
			cost: 0.01,
		},
		// Turn 2: a later `run --session` continuation of the same conversation.
		{ id: `${prefix}-m3`, role: 'user', text: 'now run it', at: start + 60_000 },
		{
			id: `${prefix}-m4`,
			role: 'assistant',
			text: 'All tests pass.',
			at: start + 65_000,
			tokens: { input: 200, output: 30, cache: { read: 80, write: 0 } },
			cost: 0.02,
		},
	];
}

describe.skipIf(!canLoadNodeSqlite())('OpenCodeSessionStorage (SQLite, macOS layout)', () => {
	let root: string;
	let dataDir: string;
	const savedXdg = process.env.XDG_DATA_HOME;

	/** Fresh adapter import; storage paths must resolve only when local operations run. */
	async function loadStorage(): Promise<Storage> {
		vi.resetModules();
		const mod = await import('../../../main/storage/opencode-session-storage');
		return new mod.OpenCodeSessionStorage();
	}

	beforeEach(() => {
		vi.clearAllMocks();
		root = fs.mkdtempSync(path.join(fs.realpathSync(require('os').tmpdir()), 'maestro-opencode-'));
		homeRef.current = path.join(root, 'Users', 'jane');
		dataDir = path.join(homeRef.current, '.local', 'share', 'opencode');
		delete process.env.XDG_DATA_HOME;
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (savedXdg === undefined) delete process.env.XDG_DATA_HOME;
		else process.env.XDG_DATA_HOME = savedXdg;
		fs.rmSync(root, { recursive: true, force: true });
	});

	describe('deferred storage discovery', () => {
		it('does not probe XDG or home storage candidates during import and construction', async () => {
			process.env.XDG_DATA_HOME = path.join(root, 'xdg');
			const xdgDataDir = path.join(process.env.XDG_DATA_HOME, 'opencode');
			const exists = vi.spyOn(fs, 'existsSync');

			const storage = await loadStorage();

			expect(storage.agentId).toBe('opencode');
			// Ignore loader/source metadata probes; neither candidate resolver may run.
			for (const candidate of [xdgDataDir, dataDir]) {
				expect(exists).not.toHaveBeenCalledWith(candidate);
				expect(exists).not.toHaveBeenCalledWith(path.join(candidate, 'opencode.db'));
			}
		});

		it.each(['SQLite', 'JSON'] as const)(
			'resolves and reads the %s fixture selected after import and construction',
			async (format) => {
				writeJsonSession(dataDir, {
					projectId: 'proj1',
					worktree: PROJECT,
					sessionId: 'ses_decoy',
					updated: 1,
					turns: [{ id: 'decoy', role: 'user', text: 'unselected home', at: 1 }],
				});
				const storage = await loadStorage();

				// An eager path cache would retain the home candidate and miss this selection.
				process.env.XDG_DATA_HOME = path.join(root, 'selected-xdg');
				const selectedDataDir = path.join(process.env.XDG_DATA_HOME, 'opencode');
				const dbPath = path.join(selectedDataDir, 'opencode.db');
				const turns = twoResumedTurns('selected', 1_000);
				if (format === 'SQLite') {
					const db = createDb(dbPath);
					addProject(db, 'proj1', PROJECT);
					addSession(db, {
						id: 'ses_selected',
						projectId: 'proj1',
						directory: PROJECT,
						created: 1_000,
						updated: 66_000,
					});
					addTurns(db, 'ses_selected', turns);
					db.close();
				} else {
					writeJsonSession(selectedDataDir, {
						projectId: 'proj1',
						worktree: PROJECT,
						sessionId: 'ses_selected',
						updated: 66_000,
						turns,
					});
				}
				const exists = vi.spyOn(fs, 'existsSync');

				expect((await storage.listSessions(PROJECT)).map((s) => s.sessionId)).toEqual([
					'ses_selected',
				]);
				const { messages } = await storage.readSessionMessages(PROJECT, 'ses_selected');
				expect(messages.map((m) => [m.role, m.content])).toEqual([
					['user', 'add a test'],
					['assistant', 'Added a test.'],
					['user', 'now run it'],
					['assistant', 'All tests pass.'],
				]);
				expect(storage.getSessionPath(PROJECT, 'ses_selected')).toBe(
					format === 'SQLite'
						? dbPath
						: path.join(selectedDataDir, 'storage', 'message', 'ses_selected')
				);
				expect(exists).toHaveBeenCalledWith(dbPath);
				expect(exists).toHaveBeenCalledWith(selectedDataDir);
			}
		);

		it('returns the remote session path without probing an existing local session', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			addSession(db, {
				id: 'ses_remote',
				projectId: 'proj1',
				directory: PROJECT,
				created: 1,
				updated: 2,
			});
			db.close();
			const storage = await loadStorage();
			const exists = vi.spyOn(fs, 'existsSync');

			expect(
				storage.getSessionPath(PROJECT, 'ses_remote', {
					id: 'test-remote',
					name: 'Test Remote',
					host: 'remote.example.test',
					port: 22,
					username: 'testuser',
					privateKeyPath: '',
					enabled: true,
					useSshConfig: true,
				})
			).toBe(
				path.posix.join('~', '.local', 'share', 'opencode', 'storage', 'message', 'ses_remote')
			);
			expect(exists).not.toHaveBeenCalled();
		});
	});

	describe('locating opencode.db', () => {
		it('reads ~/.local/share/opencode/opencode.db (XDG layout, not ~/Library)', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			addSession(db, {
				id: 'ses_a',
				projectId: 'proj1',
				directory: PROJECT,
				created: 1,
				updated: 2,
			});
			db.close();

			const storage = await loadStorage();
			expect((await storage.listSessions(PROJECT)).map((s) => s.sessionId)).toEqual(['ses_a']);
		});

		it('prefers $XDG_DATA_HOME/opencode when it holds the database', async () => {
			const xdg = path.join(root, 'xdg');
			process.env.XDG_DATA_HOME = xdg;
			const preferred = createDb(path.join(xdg, 'opencode', 'opencode.db'));
			addProject(preferred, 'proj1', PROJECT);
			addSession(preferred, {
				id: 'ses_xdg',
				projectId: 'proj1',
				directory: PROJECT,
				created: 1,
				updated: 2,
			});
			preferred.close();
			const other = createDb(path.join(dataDir, 'opencode.db'));
			addProject(other, 'proj1', PROJECT);
			addSession(other, {
				id: 'ses_home',
				projectId: 'proj1',
				directory: PROJECT,
				created: 1,
				updated: 2,
			});
			other.close();

			const storage = await loadStorage();
			expect((await storage.listSessions(PROJECT)).map((s) => s.sessionId)).toEqual(['ses_xdg']);
		});

		it('falls back to ~/.local/share when $XDG_DATA_HOME has no database', async () => {
			process.env.XDG_DATA_HOME = path.join(root, 'empty-xdg');
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			addSession(db, {
				id: 'ses_home',
				projectId: 'proj1',
				directory: PROJECT,
				created: 1,
				updated: 2,
			});
			db.close();

			const storage = await loadStorage();
			expect((await storage.listSessions(PROJECT)).map((s) => s.sessionId)).toEqual(['ses_home']);
		});
	});

	describe('locating kilo.db (KILO_DB override)', () => {
		const savedKiloDb = process.env.KILO_DB;
		const kiloDataDir = () => path.join(homeRef.current, '.local', 'share', 'kilo');

		afterEach(() => {
			if (savedKiloDb === undefined) delete process.env.KILO_DB;
			else process.env.KILO_DB = savedKiloDb;
		});

		function writeKiloDb(dbPath: string, sessionId: string): void {
			const db = createDb(dbPath);
			addProject(db, 'proj1', PROJECT);
			addSession(db, {
				id: sessionId,
				projectId: 'proj1',
				directory: PROJECT,
				created: 1,
				updated: 2,
			});
			db.close();
		}

		async function listKiloSessionIds(): Promise<string[]> {
			vi.resetModules();
			const mod = await import('../../../main/storage/kilo-session-storage');
			const sessions = await new mod.KiloSessionStorage().listSessions(PROJECT);
			return sessions.map((s) => s.sessionId);
		}

		it('reads the absolute path KILO_DB names instead of the default kilo.db', async () => {
			writeKiloDb(path.join(kiloDataDir(), 'kilo.db'), 'ses_default');
			const custom = path.join(root, 'elsewhere', 'custom.db');
			writeKiloDb(custom, 'ses_custom');
			process.env.KILO_DB = custom;

			expect(await listKiloSessionIds()).toEqual(['ses_custom']);
		});

		it('resolves a relative KILO_DB inside the Kilo data directory', async () => {
			writeKiloDb(path.join(kiloDataDir(), 'kilo.db'), 'ses_default');
			writeKiloDb(path.join(kiloDataDir(), 'team.db'), 'ses_team');
			process.env.KILO_DB = 'team.db';

			expect(await listKiloSessionIds()).toEqual(['ses_team']);
		});

		it('falls back to the default kilo.db when KILO_DB is :memory:', async () => {
			writeKiloDb(path.join(kiloDataDir(), 'kilo.db'), 'ses_default');
			process.env.KILO_DB = ':memory:';

			expect(await listKiloSessionIds()).toEqual(['ses_default']);
		});
	});

	describe('turn continuation', () => {
		it('reads back every turn a resumed session accumulated, in order', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			addSession(db, {
				id: 'ses_resumed',
				projectId: 'proj1',
				directory: PROJECT,
				created: 1_000,
				updated: 66_000,
			});
			// Insert out of order: reads must sort by time, not insertion.
			const turns = twoResumedTurns('r', 1_000);
			addTurns(db, 'ses_resumed', [turns[2], turns[0], turns[3], turns[1]]);
			db.close();

			const storage = await loadStorage();
			const { messages } = await storage.readSessionMessages(PROJECT, 'ses_resumed');

			expect(messages.map((m) => [m.role, m.content])).toEqual([
				['user', 'add a test'],
				['assistant', 'Added a test.'],
				['user', 'now run it'],
				['assistant', 'All tests pass.'],
			]);
		});

		it('aggregates tokens and cost across both turns in the listing', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			addSession(db, {
				id: 'ses_resumed',
				projectId: 'proj1',
				directory: PROJECT,
				created: 1_000,
				updated: 66_000,
			});
			addTurns(db, 'ses_resumed', twoResumedTurns('r', 1_000));
			db.close();

			const storage = await loadStorage();
			const [info] = await storage.listSessions(PROJECT);

			expect(info).toMatchObject({
				sessionId: 'ses_resumed',
				messageCount: 4,
				inputTokens: 300,
				outputTokens: 50,
				cacheReadTokens: 130,
				cacheCreationTokens: 10,
				durationSeconds: 65,
				// Preview is the first assistant reply.
				firstMessage: 'Added a test.',
			});
			expect(info.costUsd).toBeCloseTo(0.03);
		});

		it('returns an empty history for a session created but not yet answered, without a JSON fallback', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			addSession(db, {
				id: 'ses_new',
				projectId: 'proj1',
				directory: PROJECT,
				created: 1,
				updated: 1,
			});
			db.close();
			// A stale JSON copy with the same id must not be served instead.
			writeJsonSession(dataDir, {
				projectId: 'proj1',
				worktree: PROJECT,
				sessionId: 'ses_new',
				updated: 1,
				turns: [{ id: 'stale', role: 'user', text: 'stale json', at: 1 }],
			});

			const storage = await loadStorage();
			expect((await storage.readSessionMessages(PROJECT, 'ses_new')).messages).toEqual([]);
		});
	});

	describe('which sessions belong to the agent', () => {
		it('includes a session started in a subdirectory of the project, and tolerates a trailing slash', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', path.join(PROJECT, 'packages', 'web'));
			addSession(db, {
				id: 'ses_sub',
				projectId: 'proj1',
				directory: path.join(PROJECT, 'packages', 'web'),
				created: 1,
				updated: 2,
			});
			db.close();

			const storage = await loadStorage();
			expect((await storage.listSessions(`${PROJECT}${path.sep}`)).map((s) => s.sessionId)).toEqual(
				['ses_sub']
			);
		});

		it('matches global-project sessions by directory, treating _ and % literally', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'global', '/');
			addSession(db, {
				id: 'ses_mine',
				projectId: 'global',
				directory: path.join(PROJECT, 'src'),
				created: 1,
				updated: 3,
			});
			// `my_app` as a LIKE pattern would also match `myXapp`; it must not.
			addSession(db, {
				id: 'ses_lookalike',
				projectId: 'global',
				directory: path.resolve('/Users/jane/Code/myXapp/src'),
				created: 1,
				updated: 2,
			});
			db.close();

			const storage = await loadStorage();
			expect((await storage.listSessions(PROJECT)).map((s) => s.sessionId)).toEqual(['ses_mine']);
		});

		it('lists newest first across dedicated and global projects', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			addProject(db, 'global', '/');
			addSession(db, {
				id: 'ses_old',
				projectId: 'proj1',
				directory: PROJECT,
				created: 1,
				updated: 10,
			});
			addSession(db, {
				id: 'ses_new',
				projectId: 'global',
				directory: PROJECT,
				created: 1,
				updated: 20,
			});
			db.close();

			const storage = await loadStorage();
			expect((await storage.listSessions(PROJECT)).map((s) => s.sessionId)).toEqual([
				'ses_new',
				'ses_old',
			]);
		});
	});

	describe('pre-v1.2 JSON storage', () => {
		it('falls back to JSON when there is no database (older OpenCode on this Mac)', async () => {
			writeJsonSession(dataDir, {
				projectId: 'proj1',
				worktree: PROJECT,
				sessionId: 'ses_json',
				updated: 66_000,
				turns: twoResumedTurns('j', 1_000),
			});

			const storage = await loadStorage();
			expect((await storage.listSessions(PROJECT)).map((s) => s.sessionId)).toEqual(['ses_json']);
			const { messages } = await storage.readSessionMessages(PROJECT, 'ses_json');
			expect(messages.map((m) => m.content)).toEqual([
				'add a test',
				'Added a test.',
				'now run it',
				'All tests pass.',
			]);
		});

		it('merges a migrated machine: SQLite wins for shared ids, JSON-only sessions still show', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			addSession(db, {
				id: 'ses_both',
				projectId: 'proj1',
				directory: PROJECT,
				title: 'sqlite',
				created: 1,
				updated: 30,
			});
			db.close();
			writeJsonSession(dataDir, {
				projectId: 'proj1',
				worktree: PROJECT,
				sessionId: 'ses_both',
				updated: 5,
				turns: [],
			});
			writeJsonSession(dataDir, {
				projectId: 'proj1',
				worktree: PROJECT,
				sessionId: 'ses_legacy_only',
				updated: 10,
				turns: [{ id: 'l1', role: 'user', text: 'legacy', at: 10 }],
			});

			const storage = await loadStorage();
			const sessions = await storage.listSessions(PROJECT);

			expect(sessions.map((s) => s.sessionId)).toEqual(['ses_both', 'ses_legacy_only']);
			expect(sessions[0].firstMessage).toBe('sqlite');
		});
	});

	describe('batched & bounded SQLite queries', () => {
		it('falls back past initial tool-only assistant messages to find the first text preview', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			addSession(db, {
				id: 'ses_tools',
				projectId: 'proj1',
				directory: PROJECT,
				title: 'fallback title',
				created: 1_000,
				updated: 10_000,
			});
			// 4 assistant messages with only tool parts before the 5th assistant text message
			for (let i = 0; i < 4; i++) {
				const msgId = `m-tool-${i}`;
				db.prepare(
					'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
				).run(
					msgId,
					'ses_tools',
					1_000 + i * 100,
					1_000 + i * 100,
					JSON.stringify({ role: 'assistant' })
				);
				db.prepare('INSERT INTO part (id, message_id, time_created, data) VALUES (?, ?, ?, ?)').run(
					`p-tool-${i}`,
					msgId,
					1_000 + i * 100,
					JSON.stringify({ type: 'tool', tool: 'bash', state: { output: 'x'.repeat(20_000) } })
				);
			}
			addTurns(db, 'ses_tools', [
				{ id: 'm-text-5', role: 'assistant', text: 'Found after tool turns', at: 5_000 },
			]);
			db.close();

			const storage = await loadStorage();
			const [info] = await storage.listSessions(PROJECT);
			expect(info.firstMessage).toBe('Found after tool turns');
			expect(info.messageCount).toBe(5);
		});

		it('handles >500 sessions and >500 messages via chunked IN (...) batches', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			db.exec('BEGIN');
			const insertSession = db.prepare(
				'INSERT INTO session (id, project_id, directory, title, version, time_created, time_updated) VALUES (?, ?, ?, ?, ?, ?, ?)'
			);
			const insertMsg = db.prepare(
				'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
			);
			const insertPart = db.prepare(
				'INSERT INTO part (id, message_id, time_created, data) VALUES (?, ?, ?, ?)'
			);
			for (let i = 0; i < 520; i++) {
				insertSession.run(`ses_${i}`, 'proj1', PROJECT, `Title ${i}`, '1.2.0', i, i);
			}
			for (let m = 0; m < 520; m++) {
				const id = `msg_${m}`;
				insertMsg.run(
					id,
					'ses_0',
					m,
					m,
					JSON.stringify({ role: m % 2 === 0 ? 'user' : 'assistant' })
				);
				insertPart.run(`part_${m}`, id, m, JSON.stringify({ type: 'text', text: `msg ${m}` }));
			}
			db.exec('COMMIT');
			db.close();

			const storage = await loadStorage();
			const sessions = await storage.listSessions(PROJECT);
			expect(sessions).toHaveLength(520);
			const ses0 = sessions.find((s) => s.sessionId === 'ses_0');
			expect(ses0?.messageCount).toBe(520);
			expect(ses0?.firstMessage).toBe('msg 1');

			const { messages } = await storage.readSessionMessages(PROJECT, 'ses_0', {
				offset: 0,
				limit: 600,
			});
			expect(messages).toHaveLength(520);
			expect(messages[0].content).toBe('msg 0');
			expect(messages[519].content).toBe('msg 519');
		});

		it('skips malformed part JSON and non-string text fields without aborting session listing', async () => {
			const db = createDb(path.join(dataDir, 'opencode.db'));
			addProject(db, 'proj1', PROJECT);
			addSession(db, {
				id: 'ses_corrupt_part',
				projectId: 'proj1',
				directory: PROJECT,
				title: 'Title fallback',
				created: 1_000,
				updated: 2_000,
			});
			addSession(db, {
				id: 'ses_healthy',
				projectId: 'proj1',
				directory: PROJECT,
				title: 'Healthy title',
				created: 3_000,
				updated: 4_000,
			});

			db.prepare(
				'INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?)'
			).run('m_bad', 'ses_corrupt_part', 1_000, 1_000, JSON.stringify({ role: 'assistant' }));
			// Malformed JSON part and non-string text part in the same batch.
			db.prepare('INSERT INTO part (id, message_id, time_created, data) VALUES (?, ?, ?, ?)').run(
				'p_malformed',
				'm_bad',
				1_000,
				'{not valid json'
			);
			db.prepare('INSERT INTO part (id, message_id, time_created, data) VALUES (?, ?, ?, ?)').run(
				'p_non_string',
				'm_bad',
				1_001,
				JSON.stringify({ type: 'text', text: 12345 })
			);
			addTurns(db, 'ses_healthy', [
				{ id: 'm_good', role: 'assistant', text: 'Valid preview', at: 3_500 },
			]);
			db.close();

			const storage = await loadStorage();
			const sessions = await storage.listSessions(PROJECT);
			expect(sessions.map((s) => s.sessionId)).toEqual(['ses_healthy', 'ses_corrupt_part']);
			expect(sessions[0].firstMessage).toBe('Valid preview');
			expect(sessions[1].firstMessage).toBe('Title fallback');
		});

		it('matches global sessions on Windows case-insensitively with mixed separators and literal %/_', async () => {
			const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
			try {
				const db = createDb(path.join(dataDir, 'opencode.db'));
				addProject(db, 'global', '/');
				const targetDir = path.resolve(dataDir, 'Proj_100%', 'App');
				const forwardTarget = targetDir.replace(/\\/g, '/');
				const backwardTarget = forwardTarget.replace(/\//g, '\\');
				addSession(db, {
					id: 'ses_win_exact',
					projectId: 'global',
					directory: forwardTarget.toLowerCase(),
					title: 'Exact case/sep diff',
					created: 1_000,
					updated: 3_000,
				});
				addSession(db, {
					id: 'ses_win_sub',
					projectId: 'global',
					directory: `${backwardTarget.toUpperCase()}/SubDir\\Leaf`,
					title: 'Subdir mixed seps',
					created: 1_000,
					updated: 2_000,
				});
				addSession(db, {
					id: 'ses_win_sibling',
					projectId: 'global',
					directory: `${backwardTarget}-other`,
					title: 'Sibling must not match',
					created: 1_000,
					updated: 4_000,
				});
				addSession(db, {
					id: 'ses_win_wildcard',
					projectId: 'global',
					directory: backwardTarget.replace('Proj_100%', 'ProjX100ZZZ'),
					title: 'Wildcard spoof must not match',
					created: 1_000,
					updated: 5_000,
				});
				db.close();

				const storage = await loadStorage();
				const sessions = await storage.listSessions(targetDir);
				expect(sessions.map((s) => s.sessionId)).toEqual(['ses_win_exact', 'ses_win_sub']);
			} finally {
				platformSpy.mockRestore();
			}
		});
	});
});
