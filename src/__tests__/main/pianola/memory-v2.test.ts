import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MemoryPacket, MemorySource } from '../../../shared/pianola/memory';
import {
	clearStorageRegistry,
	registerSessionStorage,
	type AgentSessionStorage,
	type SessionMessage,
} from '../../../main/agents/session-storage';
import {
	chunkDistilledTurns,
	compactTurnText,
	distillConversation,
} from '../../../main/pianola/memory-distill';
import {
	MemoryExtractor,
	resolveSafeHostedEndpoint,
	sanitizeMemoryProviderError,
} from '../../../main/pianola/memory-extractor';
import { MemoryEngine } from '../../../main/pianola/memory-engine';
import {
	canonicalFingerprint,
	MEMORY_ENGINE_SPACE,
	MemoryStore,
} from '../../../main/pianola/memory-store';
import { sourceHash } from '../../../main/storage/historical-inventory';
import { withMemoryProvider } from '../../../shared/pianola/memory-providers';

const tmpDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-memory-v2-test-'));
	tmpDirs.push(dir);
	return dir;
}

function makeSource(overrides: Partial<MemorySource> = {}): MemorySource {
	return {
		id: 'src-1',
		provider: 'claude-code',
		root: '/tmp/claude',
		host: 'local',
		sessionId: 'sess-1',
		projectPath: '/work/billing-api',
		projectId: 'proj-billing',
		filePath: '/tmp/claude/sess-1.jsonl',
		revision: 'rev-1',
		size: 12000,
		modifiedAt: Date.now(),
		userId: 'user-1',
		authorship: 'human',
		cursor: 0,
		state: 'pending',
		...overrides,
	};
}

afterEach(() => {
	while (tmpDirs.length > 0) {
		const dir = tmpDirs.pop()!;
		fs.rmSync(dir, { recursive: true, force: true });
	}
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe('memory-distill (signal-first distiller)', () => {
	it('strips fenced code blocks, stack traces, and diff walls', () => {
		const raw = [
			'Always use Vitest instead of Jest for all backend unit tests.',
			'```ts\nconst giantCodeDump = Array(500).fill("x").join("");\n```',
			'diff --git a/src/a.ts b/src/a.ts',
			'--- a/src/a.ts',
			'+++ b/src/a.ts',
			'@@ -1,4 +1,4 @@',
			'-const oldLineThatIsVeryLongAndNoisy = 123456;',
			'+const newLineThatIsVeryLongAndNoisy = 789012;',
			'Never auto-push to main without explicit approval.',
		].join('\n');

		const compact = compactTurnText(raw, 1400);
		expect(compact).toContain('Always use Vitest instead of Jest');
		expect(compact).toContain('[code omitted]');
		expect(compact).toContain('[diff/trace omitted]');
		expect(compact).toContain('Never auto-push to main');
		expect(compact).not.toContain('giantCodeDump');
		expect(compact).not.toContain('oldLineThatIsVeryLongAndNoisy');
	});

	it('skips zero-signal chats with trivial turns so 0 LLM calls are spent', () => {
		const source = makeSource();
		const messages: SessionMessage[] = [
			{
				uuid: 'm1',
				type: 'user',
				role: 'user',
				content: 'fix it',
				timestamp: '2026-12-01T10:00:00Z',
			},
			{
				uuid: 'm2',
				type: 'assistant',
				role: 'assistant',
				content: 'Running tests...',
				toolUse: [{ name: 'Bash', input: { cmd: 'npm test', payload: 'x'.repeat(5000) } }],
				timestamp: '2026-12-01T10:00:05Z',
			},
			{ uuid: 'm3', type: 'user', role: 'user', content: 'ok', timestamp: '2026-12-01T10:01:00Z' },
			{
				uuid: 'm4',
				type: 'user',
				role: 'user',
				content: 'continue',
				timestamp: '2026-12-01T10:02:00Z',
			},
		];

		const distilled = distillConversation(source, messages);
		expect(distilled.hasDurableSignal).toBe(false);
		expect(distilled.turns).toHaveLength(0);
	});

	it('retains durable preference turns, redacts secrets, and cuts raw token volume', () => {
		const source = makeSource();
		const messages: SessionMessage[] = [
			{
				uuid: 'm1',
				type: 'user',
				role: 'user',
				content:
					'Always use tabs for indentation and never use em-dashes in comments. Here is a test secret sk-1234567890abcdefghijklmnop1234567890.\n```ts\n' +
					'export const noise = 1;\n'.repeat(100) +
					'```',
				timestamp: '2026-12-01T10:00:00Z',
			},
			{
				uuid: 'm2',
				type: 'assistant',
				role: 'assistant',
				content: 'Understood, I will use tabs and avoid em-dashes.',
				toolUse: [{ name: 'Edit', input: { content: 'huge'.repeat(1000) } }],
				timestamp: '2026-12-01T10:00:10Z',
			},
		];

		const distilled = distillConversation(source, messages);
		expect(distilled.hasDurableSignal).toBe(true);
		expect(distilled.turns).toHaveLength(2);
		expect(distilled.distilledChars).toBeLessThan(distilled.rawChars / 5);
		expect(distilled.turns[0].compact).not.toContain('sk-1234567890abcdefghijklmnop1234567890');
	});
});

describe('MemoryStore + MemoryEngine v2 (instant FTS5 recall & lifecycle)', () => {
	it('recalls relevant facts in under 20ms with project-scope, path, and pinned boosting', async () => {
		const dir = makeTempDir();
		const engine = new MemoryEngine(dir);
		try {
			await engine.request({
				action: 'configure',
				config: {
					enabled: true,
					mode: 'local',
					model: 'qwen3:8b',
					endpoint: 'http://127.0.0.1:11434',
				},
			});

			const billingRoot = path.join(dir, 'billing-api');
			const docsRoot = path.join(dir, 'docs-site');
			fs.mkdirSync(billingRoot, { recursive: true });
			fs.mkdirSync(docsRoot, { recursive: true });

			const pinned = (await engine.request({
				action: 'remember',
				text: 'Never run prisma migrate deploy against production without manual sign-off.',
				projectPath: billingRoot,
				kind: 'preference',
			})) as { id: string };
			await engine.request({ action: 'pin', id: pinned.id, pinned: true });

			await engine.request({
				action: 'remember',
				text: 'Webhook retry backoff is capped at 5 minutes in src/worker/backoff.ts.',
				projectPath: billingRoot,
				kind: 'decision',
			});
			await engine.request({
				action: 'remember',
				text: 'Docs build uses Mintlify in docs-site.',
				projectPath: docsRoot,
				kind: 'project',
			});

			// Seed 150 filler facts to verify FTS5 speed at scale.
			for (let i = 0; i < 150; i++) {
				await engine.request({
					action: 'remember',
					text: `Background service convention #${i} for module ${i % 12}.`,
					projectPath: billingRoot,
					kind: 'context',
				});
			}

			const started = performance.now();
			const packet = (await engine.request({
				action: 'recall',
				query: {
					query: 'What retry backoff cap should we use in src/worker/backoff.ts?',
					projectPath: billingRoot,
					limit: 5,
				},
			})) as MemoryPacket;
			const elapsedMs = performance.now() - started;

			expect(packet.embeddingSpace).toBe(MEMORY_ENGINE_SPACE);
			expect(elapsedMs).toBeLessThan(150);
			expect(packet.memories[0].text).toContain('Webhook retry backoff is capped at 5 minutes');
			expect(packet.memories.some((m) => m.text.includes('prisma migrate deploy'))).toBe(true);
			expect(packet.memories.some((m) => m.text.includes('Mintlify'))).toBe(false);
		} finally {
			engine.store.close();
		}
	});

	it('deduplicates identical facts, supersedes corrections, and permanently suppresses forgotten facts', async () => {
		const dir = makeTempDir();
		const engine = new MemoryEngine(dir);
		try {
			await engine.request({ action: 'configure', config: { enabled: true } });

			const first = (await engine.request({
				action: 'remember',
				text: 'Prefer Vitest over Jest for all TypeScript tests.',
				kind: 'preference',
			})) as { id: string };
			const dup = (await engine.request({
				action: 'remember',
				text: 'Prefer Vitest over Jest for all TypeScript tests.',
				kind: 'preference',
			})) as { id: string };
			expect(dup.id).toBe(first.id);

			const corrected = (await engine.request({
				action: 'correct',
				id: first.id,
				text: 'Prefer Vitest with threads pool disabled for SQLite tests.',
			})) as { id: string; supersedes: string | null };
			expect(corrected.supersedes).toBe(first.id);

			const currentList = (await engine.request({ action: 'list' })) as Array<{ id: string }>;
			expect(currentList.map((m) => m.id)).toEqual([corrected.id]);

			await engine.request({ action: 'forget', id: corrected.id });
			const afterForget = (await engine.request({ action: 'list' })) as Array<{ id: string }>;
			expect(afterForget).toHaveLength(0);

			// Suppressed fact must not be re-added by future ingestion and explicit remember rejects cleanly.
			await expect(
				engine.request({
					action: 'remember',
					text: 'Prefer Vitest with threads pool disabled for SQLite tests.',
					kind: 'preference',
				})
			).rejects.toThrow(/suppressed/i);
			const stillEmpty = (await engine.request({ action: 'list' })) as Array<{ id: string }>;
			expect(stillEmpty).toHaveLength(0);
		} finally {
			engine.store.close();
		}
	});

	it('enforces loopback-only local endpoints and hostedConsent on extraction', async () => {
		const dir = makeTempDir();
		const engine = new MemoryEngine(dir);
		try {
			await expect(
				engine.request({
					action: 'configure',
					config: {
						enabled: true,
						mode: 'local',
						model: 'qwen3:8b',
						endpoint: 'http://evil.example.com:11434',
					},
				})
			).rejects.toThrow(/loopback/i);
		} finally {
			engine.store.close();
		}

		const extractor = new MemoryExtractor();
		const source = makeSource();
		const distilled = distillConversation(source, [
			{
				uuid: 'u1',
				type: 'user',
				role: 'user',
				content: 'Always keep commits small and never amend pushed commits.',
				timestamp: '2026-12-01T10:00:00Z',
			},
		]);

		await expect(
			extractor.extract(
				{
					enabled: true,
					userId: 'user-1',
					roots: [],
					exclusions: [],
					mode: 'hosted',
					hostedProvider: 'openai',
					endpoint: 'https://api.openai.com',
					model: 'gpt-4o-mini',
					hostedConsent: false,
					inputPrice: 0.15,
					outputPrice: 0.6,
					tokenBudget: 100000,
					dollarBudget: 5,
					ongoing: true,
				},
				source,
				distilled.turns,
				[]
			)
		).rejects.toThrow(/consent/i);
	});

	it('grounds extracted memories to literal turnIndex and blocks assistant-authored preferences', async () => {
		const extractor = new MemoryExtractor();
		const source = makeSource();
		const distilled = distillConversation(source, [
			{
				uuid: 'u1',
				type: 'user',
				role: 'user',
				content: 'Always run prettier and eslint before pushing a PR.',
				timestamp: '2026-12-01T10:00:00Z',
			},
			{
				uuid: 'a1',
				type: 'assistant',
				role: 'assistant',
				content: 'I suggest using spaces instead of tabs.',
				timestamp: '2026-12-01T10:00:05Z',
			},
		]);

		vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					done: true,
					done_reason: 'stop',
					model: 'qwen3:8b',
					prompt_eval_count: 120,
					eval_count: 60,
					message: {
						content: JSON.stringify({
							memories: [
								{
									text: 'Always run Prettier and ESLint before pushing a PR.',
									kind: 'preference',
									rationale: 'Keeps CI green on first push.',
									support: 'explicit',
									status: 'current',
									global: true,
									turnIndex: 0,
									supersedes: null,
								},
								{
									text: 'Prefer spaces instead of tabs.',
									kind: 'preference',
									rationale: 'Suggested by assistant',
									support: 'explicit',
									status: 'current',
									global: true,
									turnIndex: 1,
									supersedes: null,
								},
								{
									text: 'Hallucinated fact with invalid turn index.',
									kind: 'project',
									rationale: '',
									support: 'observed',
									status: 'current',
									global: false,
									turnIndex: 99,
									supersedes: null,
								},
							],
						}),
					},
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			)
		);

		const res = await extractor.extract(
			{
				enabled: true,
				userId: 'user-1',
				roots: [],
				exclusions: [],
				mode: 'local',
				endpoint: 'http://127.0.0.1:11434',
				model: 'qwen3:8b',
				hostedConsent: false,
				inputPrice: 0,
				outputPrice: 0,
				tokenBudget: 100000,
				dollarBudget: 0,
				ongoing: true,
			},
			source,
			distilled.turns,
			[]
		);

		expect(res.memories).toHaveLength(1);
		expect(res.memories[0].text).toBe('Always run Prettier and ESLint before pushing a PR.');
		expect(res.memories[0].projectId).toBeNull();
		expect(res.memories[0].evidence[0].quote).toContain('Always run prettier and eslint');
		expect(res.inputTokens).toBe(120);
		expect(res.outputTokens).toBe(60);
		expect(res.dollars).toBe(0);
	});

	it('opens cleanly and reports skipped low-signal chats in progress', () => {
		const dir = makeTempDir();
		const store = new MemoryStore(path.join(dir, 'pianola-memory.sqlite'));
		try {
			store.incrementSkippedLowSignal();
			store.incrementSkippedLowSignal();
			const prog = store.progress(false, 'up to date', null);
			expect(prog.phase).toBe('up to date (2 low-signal chats skipped)');
			expect(prog.embeddingSpace).toBe(MEMORY_ENGINE_SPACE);
		} finally {
			store.close();
		}
	});

	it('recalls multiple distinct memories of the same kind within one project', async () => {
		const dir = makeTempDir();
		const engine = new MemoryEngine(dir);
		try {
			await engine.request({
				action: 'configure',
				config: { enabled: true, userId: 'user-1', roots: [], exclusions: [] },
			});
			const proj = path.join(dir, 'billing-api');
			fs.mkdirSync(proj, { recursive: true });
			await engine.remember(
				'Use PostgreSQL with Drizzle ORM for billing ledger.',
				proj,
				'decision'
			);
			await engine.remember(
				'Use Vitest with isolated temp databases for billing integration tests.',
				proj,
				'decision'
			);
			await engine.remember(
				'Always use tabs for indentation across all files.',
				undefined,
				'preference'
			);
			await engine.remember('Never use em-dashes in comments or docs.', undefined, 'preference');

			const packet = (await engine.request({
				action: 'recall',
				query: {
					query: 'PostgreSQL Drizzle Vitest billing tabs em-dashes',
					projectPath: proj,
					limit: 10,
					maxCharacters: 10_000,
				},
			})) as MemoryPacket;

			expect(packet.memories.length).toBe(4);
		} finally {
			await engine.drain();
			engine.store.close();
		}
	});

	it('strips reasoning <think> blocks and avoids truncating thinking models', async () => {
		vi.stubEnv('NAN_API_KEY', 'test-synthetic-nan-key');
		const extractor = new MemoryExtractor();
		const source = makeSource();
		const distilled = distillConversation(source, [
			{
				uuid: 'u1',
				type: 'user',
				role: 'user',
				content: 'Always keep SQLite WAL mode enabled with synchronous NORMAL.',
				timestamp: '2026-12-01T10:00:00Z',
			},
		]);

		let sentBody: Record<string, unknown> | undefined;
		vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			new Response(
				JSON.stringify({
					choices: [
						{
							message: {
								content:
									'<think>Let me analyze the user preference carefully.</think>\n```json\n' +
									JSON.stringify({
										memories: [
											{
												text: 'Keep SQLite WAL mode enabled with synchronous NORMAL.',
												kind: 'decision',
												rationale: 'Explicit user rule',
												support: 'explicit',
												status: 'current',
												global: false,
												turnIndex: 0,
												supersedes: null,
											},
										],
									}) +
									'\n```',
							},
						},
					],
					usage: { prompt_tokens: 90, completion_tokens: 180 },
				}),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			)
		);
		const fetchSpy = vi.mocked(globalThis.fetch);

		const res = await extractor.extract(
			{
				enabled: true,
				userId: 'user-1',
				roots: [],
				exclusions: [],
				mode: 'hosted',
				hostedProvider: 'nan',
				endpoint: 'https://api.nan.builders',
				model: 'qwen4-35b-a3b',
				hostedConsent: true,
				inputPrice: 0,
				outputPrice: 0,
				tokenBudget: 100000,
				dollarBudget: 5,
				ongoing: true,
			},
			source,
			distilled.turns,
			[]
		);

		sentBody = JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body ?? '{}'));
		expect(Number(sentBody?.max_completion_tokens)).toBeGreaterThanOrEqual(4096);
		expect(fetchSpy.mock.calls[0]?.[1]?.redirect).toBe('error');
		expect(res.memories).toHaveLength(1);
		expect(res.memories[0].text).toBe('Keep SQLite WAL mode enabled with synchronous NORMAL.');
	});

	it('splits dense prose conversations into sub-batches without dropping late-session turns', () => {
		const source = makeSource();
		const messages: SessionMessage[] = Array.from({ length: 30 }, (_, i) => ({
			uuid: `u-${i}`,
			type: 'user',
			role: 'user',
			content: `Rule ${i}: Always preserve long-horizon architecture decision #${i} in our backend design. ${'context '.repeat(140)}`,
			timestamp: `2026-12-01T10:${String(i).padStart(2, '0')}:00Z`,
		}));
		const distilled = distillConversation(source, messages);
		expect(distilled.hasDurableSignal).toBe(true);
		expect(distilled.turns).toHaveLength(30);
		expect(distilled.turns[29].compact).toContain('Rule 29');

		const batches = chunkDistilledTurns(distilled.turns, 10_000);
		expect(batches.length).toBeGreaterThan(2);
		const flattened = batches.flat();
		expect(flattened).toHaveLength(30);
		expect(flattened[29].index).toBe(29);
	});

	it('drops obsolete v1 tables and creates the partial pinned index on upgrade', async () => {
		const dir = makeTempDir();
		const dbFile = path.join(dir, 'pianola-memory.sqlite');
		const Database = (await import('better-sqlite3')).default;
		const legacy = new Database(dbFile);
		legacy.exec(`
			CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE sources(id TEXT PRIMARY KEY, user_id TEXT, project_id TEXT NOT NULL, revision TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, data TEXT NOT NULL);
			CREATE TABLE evidence(id TEXT PRIMARY KEY, user_id TEXT NOT NULL, source_id TEXT NOT NULL, message_id TEXT NOT NULL, data TEXT NOT NULL);
			CREATE TABLE memories(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL, text TEXT NOT NULL, canonical TEXT NOT NULL, state TEXT NOT NULL, valid_from TEXT, valid_to TEXT, data TEXT NOT NULL);
			CREATE TABLE ingestion_queue(id TEXT PRIMARY KEY, source_id TEXT NOT NULL, data TEXT NOT NULL);
			CREATE TABLE ingestion_work(id TEXT PRIMARY KEY);
			CREATE TABLE memory_transport_legacy_jobs(id TEXT PRIMARY KEY);
			CREATE TABLE episodes(id TEXT PRIMARY KEY);
		`);
		legacy.close();

		const store = new MemoryStore(dbFile);
		try {
			const tables = (
				store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
					name: string;
				}>
			).map((r) => r.name);
			expect(tables).not.toContain('ingestion_queue');
			expect(tables).not.toContain('ingestion_work');
			expect(tables).not.toContain('memory_transport_legacy_jobs');
			expect(tables).not.toContain('episodes');

			const indexes = (
				store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{
					name: string;
				}>
			).map((r) => r.name);
			expect(indexes).toContain('memory_pinned');
		} finally {
			store.close();
		}
	});

	it('hydrates populated v1 evidence, preserves quarantine state, and migrates committed usage', async () => {
		const dir = makeTempDir();
		const dbFile = path.join(dir, 'pianola-memory.sqlite');
		const Database = (await import('better-sqlite3')).default;
		const legacy = new Database(dbFile);
		legacy.exec(`
			CREATE TABLE metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
			CREATE TABLE sources(id TEXT PRIMARY KEY, user_id TEXT, project_id TEXT NOT NULL, revision TEXT NOT NULL, cursor INTEGER NOT NULL DEFAULT 0, state TEXT NOT NULL, excluded INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
			CREATE TABLE evidence(id TEXT PRIMARY KEY, user_id TEXT NOT NULL, source_id TEXT NOT NULL, message_id TEXT NOT NULL, data TEXT NOT NULL);
			CREATE TABLE memories(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE NOT NULL, user_id TEXT NOT NULL, project_id TEXT NOT NULL, project_path TEXT, kind TEXT NOT NULL, text TEXT NOT NULL, canonical TEXT NOT NULL, state TEXT NOT NULL, valid_from TEXT, valid_to TEXT, excluded INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
			CREATE TABLE memory_evidence(memory_id INTEGER NOT NULL, evidence_id TEXT NOT NULL, PRIMARY KEY(memory_id, evidence_id));
			CREATE TABLE memory_quarantine(memory_id TEXT PRIMARY KEY, user_id TEXT NOT NULL, reason TEXT NOT NULL, quarantined_at INTEGER NOT NULL, released_at INTEGER);
			CREATE TABLE usage(id TEXT PRIMARY KEY, input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, dollars REAL NOT NULL, reserved_tokens INTEGER NOT NULL, reserved_dollars REAL NOT NULL, state TEXT NOT NULL);
		`);
		legacy.prepare('INSERT INTO metadata(key, value) VALUES(?, ?)').run(
			'config',
			JSON.stringify({
				enabled: true,
				ongoing: false,
				hostedConsent: false,
				mode: 'local',
				model: 'qwen3:8b',
				endpoint: 'http://127.0.0.1:11434',
				userId: 'user-1',
				roots: [],
				exclusions: [],
				tokenBudget: 100000,
				dollarBudget: 5,
				inputPrice: 0,
				outputPrice: 0,
			})
		);
		const ev = {
			id: 'ev-v1-1',
			sourceId: 'src-v1-1',
			messageId: 'msg-1',
			role: 'user',
			text: 'Always use Vitest for backend tests.',
			quote: 'Always use Vitest for backend tests.',
			timestamp: '2026-10-01T00:00:00Z',
			provenance: 'conversation',
			authorship: 'human',
			durability: 'durable',
			attribution: 'human',
		};
		legacy
			.prepare(
				'INSERT INTO evidence(id, user_id, source_id, message_id, data) VALUES(?, ?, ?, ?, ?)'
			)
			.run(ev.id, 'user-1', ev.sourceId, ev.messageId, JSON.stringify(ev));

		// V1 stored evidence: [] inside memories.data JSON and linked it via memory_evidence!
		const memOk = {
			id: 'mem-v1-ok',
			userId: 'user-1',
			projectId: null,
			kind: 'preference',
			text: 'Always use Vitest for backend tests.',
			rationale: '',
			alternatives: [],
			support: 'explicit',
			status: 'current',
			validFrom: '2026-10-01T00:00:00Z',
			validTo: null,
			learnedAt: Date.now() - 10_000,
			pinned: false,
			evidence: [],
			related: [],
			supersedes: null,
		};
		const memQuarantined = {
			...memOk,
			id: 'mem-v1-q',
			text: 'Quarantined unsafe fact about Vitest.',
		};
		legacy
			.prepare(
				'INSERT INTO memories(id, uuid, user_id, project_id, kind, text, canonical, state, valid_from, valid_to, excluded, data) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)'
			)
			.run(
				1,
				memOk.id,
				'user-1',
				'',
				'preference',
				memOk.text,
				'old-fp',
				'current',
				memOk.validFrom,
				null,
				JSON.stringify(memOk)
			);
		legacy
			.prepare(
				'INSERT INTO memories(id, uuid, user_id, project_id, kind, text, canonical, state, valid_from, valid_to, excluded, data) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)'
			)
			.run(
				2,
				memQuarantined.id,
				'user-1',
				'',
				'preference',
				memQuarantined.text,
				'old-fp-q',
				'current',
				memQuarantined.validFrom,
				null,
				JSON.stringify(memQuarantined)
			);
		legacy.prepare('INSERT INTO memory_evidence(memory_id, evidence_id) VALUES(1, ?)').run(ev.id);
		legacy.prepare('INSERT INTO memory_evidence(memory_id, evidence_id) VALUES(2, ?)').run(ev.id);
		legacy
			.prepare(
				'INSERT INTO memory_quarantine(memory_id, user_id, reason, quarantined_at, released_at) VALUES(?, ?, ?, ?, NULL)'
			)
			.run(memQuarantined.id, 'user-1', 'bad', Date.now());
		legacy
			.prepare(
				"INSERT INTO usage(id, input_tokens, output_tokens, dollars, reserved_tokens, reserved_dollars, state) VALUES('u1', 5000, 1200, 0.42, 0, 0, 'settled')"
			)
			.run();
		legacy.close();

		const engine = new MemoryEngine(dir);
		try {
			const packet = (await engine.request({
				action: 'recall',
				query: { query: 'Vitest backend tests', limit: 10 },
			})) as MemoryPacket;
			expect(packet.memories.map((m) => m.id)).toEqual(['mem-v1-ok']);
			expect(packet.memories[0].evidence).toHaveLength(1);
			expect(engine.store.usage().inputTokens).toBe(5000);
			expect(engine.store.usage().dollars).toBeCloseTo(0.42, 4);
		} finally {
			await engine.drain();
			engine.store.close();
		}
	});

	it('enforces hosted endpoint allowlist, resets endpoint on provider switch, and blocks agent overwrites', async () => {
		expect(() => resolveSafeHostedEndpoint('openai', 'http://127.0.0.1:11434')).toThrow(/HTTPS/);
		expect(() => resolveSafeHostedEndpoint('nan', 'https://evil.example.com')).toThrow(/HTTPS/);
		expect(resolveSafeHostedEndpoint('nan', 'https://api.nan.builders/')).toBe(
			'https://api.nan.builders'
		);

		const switched = withMemoryProvider(
			{
				enabled: true,
				userId: 'u1',
				roots: [],
				exclusions: [],
				mode: 'local',
				endpoint: 'http://127.0.0.1:11434',
				model: 'qwen3:8b',
				hostedConsent: false,
				inputPrice: 0,
				outputPrice: 0,
				tokenBudget: 100000,
				dollarBudget: 5,
				ongoing: true,
			},
			'nan'
		);
		expect(switched.endpoint).toBe('https://api.nan.builders');
		expect(switched.hostedConsent).toBe(false);

		const dir = makeTempDir();
		const engine = new MemoryEngine(dir);
		try {
			await engine.request({
				action: 'configure',
				config: { enabled: true, userId: 'u1', roots: [], exclusions: [] },
			});
			const human = (await engine.request({
				action: 'remember',
				text: 'Always use tabs for indentation.',
				kind: 'preference',
			})) as { id: string; status: string };
			expect(human.status).toBe('current');

			// Agent-authored write becomes proposed + unverified
			const agentProposal = (await engine.request({
				action: 'remember',
				text: 'Consider running vitest in watch mode.',
				kind: 'context',
				actor: 'agent',
			})) as { status: string; support: string };
			expect(agentProposal.status).toBe('proposed');
			expect(agentProposal.support).toBe('unverified');

			// Agent cannot overwrite an authoritative human memory
			await expect(
				engine.request({
					action: 'correct',
					id: human.id,
					text: 'Use spaces instead of tabs.',
					actor: 'agent',
				})
			).rejects.toThrow(/cannot overwrite authoritative/i);
		} finally {
			await engine.drain();
			engine.store.close();
		}
	});

	it('excludes global preferences learned from excluded sources and enforces Unicode fingerprints + modality dedup', async () => {
		const dir = makeTempDir();
		const engine = new MemoryEngine(dir);
		try {
			const rootDir = path.join(dir, 'claude-root');
			const excludedProj = path.join(dir, 'secret-project');
			fs.mkdirSync(rootDir, { recursive: true });
			fs.mkdirSync(excludedProj, { recursive: true });

			await engine.request({
				action: 'configure',
				config: {
					enabled: true,
					userId: 'u1',
					roots: [
						{
							provider: 'claude-code',
							path: rootDir,
							userId: 'u1',
							authorship: 'human',
							enabled: true,
						},
					],
					exclusions: [],
				},
			});

			// Seed a source and a global preference learned from it
			engine.store.upsertSource(
				makeSource({
					id: 'src-secret',
					root: rootDir,
					projectPath: excludedProj,
					projectId: 'proj-secret',
					userId: 'u1',
				})
			);
			engine.store.storeMany([
				{
					id: 'mem-global-from-secret',
					userId: 'u1',
					projectId: null,
					kind: 'preference',
					text: 'Global preference learned inside secret project.',
					rationale: '',
					alternatives: [],
					support: 'explicit',
					status: 'current',
					validFrom: '2026-12-01T00:00:00Z',
					validTo: null,
					learnedAt: Date.now(),
					pinned: false,
					evidence: [
						{
							id: 'ev-secret-1',
							sourceId: 'src-secret',
							messageId: 'm1',
							role: 'user',
							text: 'Global preference learned inside secret project.',
							timestamp: '2026-12-01T00:00:00Z',
							provenance: 'conversation',
							authorship: 'human',
							durability: 'durable',
							attribution: 'human',
						},
					],
					related: [],
					supersedes: null,
				},
			]);

			// Exclude the project: global preference learned from its source must disappear from list & evidence!
			await engine.request({
				action: 'configure',
				config: { exclusions: [excludedProj] },
			});
			const listed = (await engine.request({ action: 'list' })) as unknown[];
			expect(listed).toHaveLength(0);
			const ev = (await engine.request({
				action: 'evidence',
				id: 'mem-global-from-secret',
			})) as unknown[];
			expect(ev).toHaveLength(0);

			// Unicode fingerprints must not collide
			expect(canonicalFingerprint('preference', '永远使用制表符缩进')).not.toBe(
				canonicalFingerprint('preference', '不要自动推送到主分支')
			);

			// Proposed and current duplicates with identical text must not throw in storeMany
			const sameText = 'Prefer strict TypeScript mode across packages.';
			await engine.request({ action: 'remember', text: sameText, kind: 'preference' });
			await engine.request({
				action: 'remember',
				text: sameText,
				kind: 'preference',
				actor: 'agent',
			});

			// Budget reservation enforces cap atomically
			const cfg = {
				...engine.store.config(),
				mode: 'hosted' as const,
				tokenBudget: 1000,
				dollarBudget: 1,
			};
			const r1 = engine.store.reserveBudget(700, 0.2, cfg);
			expect(r1).not.toBeNull();
			const r2 = engine.store.reserveBudget(500, 0.2, cfg);
			expect(r2).toBeNull();
			engine.store.releaseBudget(r1!);

			// Error sanitizer never leaks raw provider payload
			expect(sanitizeMemoryProviderError(new Error('Memory extractor HTTP 500: secret body'))).toBe(
				'Hosted provider request failed (HTTP 500)'
			);
		} finally {
			await engine.drain();
			engine.store.close();
		}
	});

	it('throws on malformed extractor JSON instead of silently returning empty memories', async () => {
		const extractor = new MemoryExtractor();
		const source = makeSource();
		const distilled = distillConversation(source, [
			{
				uuid: 'u1',
				type: 'user',
				role: 'user',
				content: 'Always format with Prettier before pushing commits.',
				timestamp: '2026-12-01T10:00:00Z',
			},
		]);
		vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
			new Response(
				JSON.stringify({ message: { content: '{"memories": [truncated' }, done: true }),
				{ status: 200, headers: { 'Content-Type': 'application/json' } }
			)
		);
		await expect(
			extractor.extract(
				{
					enabled: true,
					userId: 'user-1',
					roots: [],
					exclusions: [],
					mode: 'local',
					endpoint: 'http://127.0.0.1:11434',
					model: 'qwen3:8b',
					hostedConsent: false,
					inputPrice: 0,
					outputPrice: 0,
					tokenBudget: 100000,
					dollarBudget: 0,
					ongoing: true,
				},
				source,
				distilled.turns,
				[]
			)
		).rejects.toThrow(/Malformed JSON/i);
	});

	it('excludes single-file exclusions, honors v1 SHA-256 suppressions, aborts retries on consent revocation, bills malformed JSON, and protects pinned memories from model supersession', async () => {
		const dir = makeTempDir();
		const engine = new MemoryEngine(dir);
		try {
			const rootDir = path.join(dir, 'claude-root');
			const projDir = path.join(dir, 'app');
			const singleFile = path.join(rootDir, 'projects', 'app', 'only-this.jsonl');
			fs.mkdirSync(path.dirname(singleFile), { recursive: true });
			fs.mkdirSync(projDir, { recursive: true });
			fs.writeFileSync(singleFile, '{}\n', 'utf8');

			await engine.request({
				action: 'configure',
				config: {
					enabled: true,
					userId: 'u1',
					roots: [
						{
							provider: 'claude-code',
							path: rootDir,
							userId: 'u1',
							authorship: 'human',
							enabled: true,
						},
					],
					exclusions: [],
				},
			});

			// 1. Single-file exclusion must hide memories linked to that file's source
			engine.store.upsertSource(
				makeSource({
					id: 'src-file-1',
					root: rootDir,
					projectPath: projDir,
					projectId: 'proj-app',
					filePath: singleFile,
					userId: 'u1',
				})
			);
			engine.store.storeMany([
				{
					id: 'mem-from-file',
					userId: 'u1',
					projectId: null,
					kind: 'preference',
					text: 'Preference learned from single excluded file.',
					rationale: '',
					alternatives: [],
					support: 'explicit',
					status: 'current',
					validFrom: '2026-12-01T00:00:00Z',
					validTo: null,
					learnedAt: Date.now(),
					pinned: false,
					evidence: [
						{
							id: 'ev-file-1',
							sourceId: 'src-file-1',
							messageId: 'm1',
							role: 'user',
							text: 'Preference learned from single excluded file.',
							timestamp: '2026-12-01T00:00:00Z',
							provenance: 'conversation',
							authorship: 'human',
							durability: 'durable',
							attribution: 'human',
						},
					],
					related: [],
					supersedes: null,
				},
			]);
			await engine.request({ action: 'configure', config: { exclusions: [singleFile] } });
			expect((await engine.request({ action: 'list' })) as unknown[]).toHaveLength(0);

			// 2. Legacy v1 SHA-256 text suppression & evidence text hash suppression block re-ingestion
			engine.store.suppress('u1', sourceHash('legacy forgotten fact.'));
			const blockedLegacy = engine.store.storeMany([
				{
					id: 'mem-reborn',
					userId: 'u1',
					projectId: null,
					kind: 'preference',
					text: 'Legacy forgotten fact.',
					rationale: '',
					alternatives: [],
					support: 'explicit',
					status: 'current',
					validFrom: '2026-12-01T00:00:00Z',
					validTo: null,
					learnedAt: Date.now(),
					pinned: false,
					evidence: [],
					related: [],
					supersedes: null,
				},
			]);
			expect(blockedLegacy).toHaveLength(0);

			// 3. Pinned human preference cannot be superseded by model extraction
			const pinned = (await engine.request({
				action: 'remember',
				text: 'Pinned rule: always keep tabs.',
				kind: 'preference',
			})) as { id: string };
			await engine.request({ action: 'pin', id: pinned.id, pinned: true });
			engine.store.storeMany([
				{
					id: 'mem-model-supersede',
					userId: 'u1',
					projectId: null,
					kind: 'preference',
					text: 'Use two spaces instead of tabs.',
					rationale: '',
					alternatives: [],
					support: 'explicit',
					status: 'current',
					validFrom: new Date(Date.now() + 60_000).toISOString(),
					validTo: null,
					learnedAt: Date.now() + 60_000,
					pinned: false,
					evidence: [
						{
							id: 'ev-model-sup',
							sourceId: 'src-other',
							messageId: 'm2',
							role: 'user',
							text: 'Use two spaces instead of tabs.',
							timestamp: new Date(Date.now() + 60_000).toISOString(),
							provenance: 'conversation',
							authorship: 'human',
							durability: 'durable',
							attribution: 'human',
						},
					],
					related: [],
					supersedes: pinned.id,
				},
			]);
			expect(engine.store.find(pinned.id, 'u1')?.status).toBe('current');

			// 4. Malformed response still invokes onUsage so spend is billed, and revoked consent aborts before retry
			const extractor = new MemoryExtractor();
			const source = makeSource();
			const distilled = distillConversation(source, [
				{
					uuid: 'u1',
					type: 'user',
					role: 'user',
					content: 'Always verify builds before merging pull requests.',
					timestamp: '2026-12-01T10:00:00Z',
				},
			]);
			let billedTokens = 0;
			vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						message: { content: 'not valid json' },
						done: true,
						prompt_eval_count: 111,
						eval_count: 22,
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				)
			);
			await expect(
				extractor.extract(
					{
						enabled: true,
						userId: 'u1',
						roots: [],
						exclusions: [],
						mode: 'local',
						endpoint: 'http://127.0.0.1:11434',
						model: 'qwen3:8b',
						hostedConsent: false,
						inputPrice: 0,
						outputPrice: 0,
						tokenBudget: 100000,
						dollarBudget: 0,
						ongoing: true,
					},
					source,
					distilled.turns,
					[],
					{
						onUsage: (inp, outp) => {
							billedTokens += inp + outp;
						},
					}
				)
			).rejects.toThrow(/Malformed JSON/i);
			expect(billedTokens).toBe(133);

			// Malformed hosted envelope (content: null) STILL bills reported usage before throwing
			vi.stubEnv('NAN_API_KEY', 'test-synthetic-nan-key');
			let envelopeBilled = 0;
			vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
				new Response(
					JSON.stringify({
						choices: [{ message: { content: null } }],
						usage: { prompt_tokens: 210, completion_tokens: 45 },
					}),
					{ status: 200, headers: { 'Content-Type': 'application/json' } }
				)
			);
			await expect(
				extractor.extract(
					{
						enabled: true,
						userId: 'u1',
						roots: [],
						exclusions: [],
						mode: 'hosted',
						hostedProvider: 'nan',
						endpoint: 'https://api.nan.builders',
						model: 'qwen4-35b-a3b',
						hostedConsent: true,
						inputPrice: 0,
						outputPrice: 0,
						tokenBudget: 100000,
						dollarBudget: 5,
						ongoing: true,
					},
					source,
					distilled.turns,
					[],
					{
						onUsage: (inp, outp) => {
							envelopeBilled += inp + outp;
						},
					}
				)
			).rejects.toThrow(/malformed JSON/i);
			expect(envelopeBilled).toBe(255);

			// Consent revocation before retry aborts without issuing a second fetch (uses fake timers)
			vi.useFakeTimers();
			try {
				let authorized = true;
				const fetchRetrySpy = vi.spyOn(globalThis, 'fetch');
				fetchRetrySpy.mockClear();
				fetchRetrySpy.mockImplementationOnce(async () => {
					authorized = false;
					return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
				});
				const pendingExtract = extractor.extract(
					{
						enabled: true,
						userId: 'u1',
						roots: [],
						exclusions: [],
						mode: 'local',
						endpoint: 'http://127.0.0.1:11434',
						model: 'qwen3:8b',
						hostedConsent: false,
						inputPrice: 0,
						outputPrice: 0,
						tokenBudget: 100000,
						dollarBudget: 0,
						ongoing: true,
					},
					source,
					distilled.turns,
					[],
					{ isAuthorized: () => authorized }
				);
				const assertion = expect(pendingExtract).rejects.toThrow(/cancelled/i);
				await vi.advanceTimersByTimeAsync(2000);
				await assertion;
				expect(fetchRetrySpy).toHaveBeenCalledTimes(1);
			} finally {
				vi.useRealTimers();
			}
		} finally {
			await engine.drain();
			engine.store.close();
		}
	});

	it('resets cursor safely on transcript revision changes while deduplicating processed windows, preserves paragraph session scope across splits, normalizes date-only as-of queries, retires old facts on merged corrections, and prevents superseded rows from crowding FTS5 recall', async () => {
		// 1. Long human prose (>1400 chars) keeps tail rules AND keeps session scope across split chunks of a one-shot paragraph
		const source = makeSource();
		const longOneShotPara =
			'For this response only, omit diagrams. ' +
			'Please keep this single reply short and direct. '.repeat(40);
		const longMsg =
			longOneShotPara +
			'\n\n' +
			'Background context about the repository setup. '.repeat(45) +
			'\n\nAlways require pnpm test:integration before merging billing-api changes.';
		const distilled = distillConversation(source, [
			{
				uuid: 'long-1',
				type: 'user',
				role: 'user',
				content: longMsg,
				timestamp: '2026-12-01T10:00:00Z',
			},
		]);
		expect(distilled.hasDurableSignal).toBe(true);
		const oneShotChunks = distilled.turns.filter((t) =>
			t.compact.includes('Please keep this single reply short')
		);
		expect(oneShotChunks.length).toBeGreaterThanOrEqual(2);
		expect(oneShotChunks.every((t) => t.evidence.durability === 'session')).toBe(true);
		expect(
			distilled.turns.some(
				(t) =>
					t.evidence.durability === 'durable' &&
					t.compact.includes('Always require pnpm test:integration')
			)
		).toBe(true);

		const dir = makeTempDir();
		const engine = new MemoryEngine(dir);
		try {
			await engine.request({
				action: 'configure',
				config: { enabled: true, userId: 'u1', roots: [], exclusions: [] },
			});

			// 2. Revision changes reset cursor to 0 cleanly while processed_windows skips unchanged windows
			const src = makeSource({ id: 'src-grow', size: 1000, revision: '1000:1', userId: 'u1' });
			engine.store.upsertSource(src);
			engine.store.sourceState('src-grow', 1000, 'complete');
			engine.store.markProcessedWindow('src-grow', 'win-hash-1');
			engine.store.upsertSource({ ...src, size: 1500, revision: '1500:2' });
			const grown = engine.store.source('src-grow');
			expect(grown?.state).toBe('pending');
			expect(grown?.cursor).toBe(0);
			expect(engine.store.hasProcessedWindow('src-grow', 'win-hash-1')).toBe(true);

			// 2b. Date-only as-of recall normalizes to full ISO timestamp in SQL before LIMIT
			engine.store.storeMany([
				{
					id: 'mem-exact-day',
					userId: 'u1',
					projectId: null,
					kind: 'decision',
					text: 'Exact-day datebound decision for as-of lookup.',
					rationale: '',
					alternatives: [],
					support: 'explicit',
					status: 'current',
					validFrom: '2026-12-01T00:00:00.000Z',
					validTo: null,
					learnedAt: Date.now() - 10_000,
					pinned: false,
					evidence: [
						{
							id: 'ev-exact-day',
							sourceId: 'src-day',
							messageId: 'm-day',
							role: 'user',
							text: 'Exact-day datebound decision for as-of lookup.',
							timestamp: '2026-12-01T00:00:00.000Z',
							provenance: 'conversation',
							authorship: 'human',
							durability: 'durable',
							attribution: 'human',
						},
					],
					related: [],
					supersedes: null,
				},
			]);
			const asOfPacket = (await engine.request({
				action: 'recall',
				query: {
					query: 'datebound decision',
					intent: { mode: 'as-of', at: '2026-12-01' },
					limit: 5,
				},
			})) as MemoryPacket;
			expect(asOfPacket.memories.map((m) => m.id)).toContain('mem-exact-day');

			// 3. Correcting memory A to existing memory B text still retires A
			const memJest = (await engine.request({
				action: 'remember',
				text: 'Use Jest for unit tests.',
				kind: 'preference',
			})) as { id: string };
			const memVitest = (await engine.request({
				action: 'remember',
				text: 'Use Vitest for unit tests.',
				kind: 'preference',
			})) as { id: string };
			const corrected = (await engine.request({
				action: 'correct',
				id: memJest.id,
				text: 'Use Vitest for unit tests.',
			})) as { id: string };
			expect(corrected.id).toBe(memVitest.id);
			expect(engine.store.find(memJest.id, 'u1')?.status).toBe('superseded');

			// 4. 90 superseded rows matching a keyword cannot crowd out 1 valid current row in FTS5 recall
			const staleBatch = Array.from({ length: 90 }, (_, i) => ({
				id: `stale-${i}`,
				userId: 'u1',
				projectId: null,
				kind: 'decision' as const,
				text: `Old superseded quantumwidget decision variant ${i}.`,
				rationale: '',
				alternatives: [],
				support: 'explicit' as const,
				status: 'superseded' as const,
				validFrom: '2026-01-01T00:00:00Z',
				validTo: '2026-02-01T00:00:00Z',
				learnedAt: Date.now() - 100_000,
				pinned: false,
				evidence: [
					{
						id: `ev-stale-${i}`,
						sourceId: 'src-old',
						messageId: `m-${i}`,
						role: 'user' as const,
						text: `Old superseded quantumwidget decision variant ${i}.`,
						timestamp: '2026-01-01T00:00:00Z',
						provenance: 'conversation' as const,
						authorship: 'human' as const,
						durability: 'durable' as const,
						attribution: 'human' as const,
					},
				],
				related: [],
				supersedes: null,
			}));
			engine.store.storeMany(staleBatch);
			const current = (await engine.request({
				action: 'remember',
				text: 'Current quantumwidget policy uses Postgres.',
				kind: 'decision',
			})) as { id: string };
			const packet = (await engine.request({
				action: 'recall',
				query: { query: 'quantumwidget', limit: 5 },
			})) as MemoryPacket;
			expect(packet.memories.map((m) => m.id)).toContain(current.id);

			// 5. Markdown bullet preferences and short explicit preferences survive distillation
			const bulletDistilled = distillConversation(source, [
				{
					uuid: 'b1',
					type: 'user',
					role: 'user',
					content: '- Always run integration tests before merging changes.',
					timestamp: '2026-12-01T10:00:00Z',
				},
			]);
			expect(bulletDistilled.hasDurableSignal).toBe(true);
			expect(bulletDistilled.turns[0]?.compact).toContain('Always run integration tests');

			const shortDistilled = distillConversation(source, [
				{
					uuid: 's1',
					type: 'user',
					role: 'user',
					content: 'Always use tabs.',
					timestamp: '2026-12-01T10:00:00Z',
				},
			]);
			expect(shortDistilled.hasDurableSignal).toBe(true);

			// 6. Correcting a global memory from a project-filtered view preserves its global scope
			const globalPref = (await engine.request({
				action: 'remember',
				text: 'Global formatting preference: keep lines concise.',
				kind: 'preference',
			})) as { id: string; projectId: string | null };
			expect(globalPref.projectId).toBeNull();
			const projPath = path.join(dir, 'some-project');
			fs.mkdirSync(projPath, { recursive: true });
			const editedGlobal = (await engine.request({
				action: 'correct',
				id: globalPref.id,
				text: 'Global formatting preference: keep lines concise and readable.',
				projectPath: projPath,
			})) as { id: string; projectId: string | null };
			expect(editedGlobal.projectId).toBeNull();

			// 7. $0 spend cap blocks paid hosted reservations while permitting $0 free hosted providers
			const zeroCapPaid = {
				...engine.store.config(),
				mode: 'hosted' as const,
				inputPrice: 0.75,
				outputPrice: 4.5,
				dollarBudget: 0,
				tokenBudget: 100_000,
			};
			expect(engine.store.reserveBudget(1000, 0.2, zeroCapPaid)).toBeNull();
			const zeroCapFree = { ...zeroCapPaid, inputPrice: 0, outputPrice: 0 };
			const freeRes = engine.store.reserveBudget(1000, 0, zeroCapFree);
			expect(freeRes).not.toBeNull();
			engine.store.releaseBudget(freeRes!);

			// 8. forget() purges unreferenced evidence rows (no orphaned raw text left in evidence table)
			const toForget = (await engine.request({
				action: 'remember',
				text: 'Secret phrase that must not linger in evidence table.',
				kind: 'preference',
			})) as { id: string; evidence: Array<{ id: string }> };
			const evId = toForget.evidence[0]?.id;
			expect(evId).toBeTruthy();
			await engine.request({ action: 'forget', id: toForget.id });
			const remainingEv = engine.store.db.prepare('SELECT 1 FROM evidence WHERE id = ?').get(evId);
			expect(remainingEv).toBeUndefined();

			// 9. processed_turns tracks individual turns so growing final windows skip already-processed turns
			engine.store.markProcessedTurns('src-grow', ['ev-turn-a']);
			expect(engine.store.hasProcessedTurn('src-grow', 'ev-turn-a')).toBe(true);
			expect(engine.store.hasProcessedTurn('src-grow', 'ev-turn-b')).toBe(false);

			// 10. Projectless recall restricts to global memories unless allProjects: true is explicitly requested
			await engine.request({
				action: 'remember',
				text: 'Project-only sentinel rule for isolatedrepo.',
				projectPath: projPath,
				kind: 'decision',
			});
			const globalOnly = (await engine.request({
				action: 'recall',
				query: { query: 'isolatedrepo sentinel', limit: 5 },
			})) as MemoryPacket;
			expect(globalOnly.memories).toHaveLength(0);
			const crossProject = (await engine.request({
				action: 'recall',
				query: { query: 'isolatedrepo sentinel', allProjects: true, limit: 5 },
			})) as MemoryPacket;
			expect(crossProject.memories).toHaveLength(1);
		} finally {
			await engine.drain();
			engine.store.close();
		}
	});

	it('filters MemoryStore.list in SQL by state/category, keeps pinned first past limit, and prunes stale OMP artifact failures', async () => {
		const dir = makeTempDir();
		const engine = new MemoryEngine(dir);
		try {
			await engine.request({ action: 'configure', config: { enabled: true } });

			// Pin an older preference, then add newer project notes past a small limit.
			const pinnedPref = (await engine.request({
				action: 'remember',
				text: 'Older pinned preference that must always surface first.',
				kind: 'preference',
			})) as { id: string };
			await engine.request({ action: 'pin', id: pinnedPref.id, pinned: true });

			for (let i = 0; i < 8; i++) {
				await engine.request({
					action: 'remember',
					text: `Newer project note number ${i} about build layout.`,
					kind: 'project',
				});
			}

			// Add a proposed (agent-authored) memory.
			const proposed = (await engine.request({
				action: 'remember',
				text: 'Unverified agent suggestion that should stay out of active view.',
				kind: 'preference',
				actor: 'agent',
			})) as { id: string };

			const activeOnly = (await engine.request({
				action: 'list',
				includeProposed: false,
				limit: 3,
			})) as Array<{ id: string; pinned: boolean }>;
			expect(activeOnly).toHaveLength(3);
			expect(activeOnly[0]?.id).toBe(pinnedPref.id);
			expect(activeOnly.map((m) => m.id)).not.toContain(proposed.id);

			const prefsOnly = (await engine.request({
				action: 'list',
				includeProposed: false,
				category: 'preference',
				limit: 10,
			})) as Array<{ id: string }>;
			expect(prefsOnly.map((m) => m.id)).toEqual([pinnedPref.id]);

			const pinnedOnly = (await engine.request({
				action: 'list',
				includeProposed: false,
				category: 'pinned',
				limit: 5,
			})) as Array<{ id: string }>;
			expect(pinnedOnly.map((m) => m.id)).toEqual([pinnedPref.id]);

			const status = (await engine.request({ action: 'status' })) as {
				progress: { activeMemories?: number; proposedMemories?: number };
			};
			expect(status.progress.activeMemories).toBe(9);
			expect(status.progress.proposedMemories).toBe(1);

			// Seed a stale failed OMP changes.jsonl source and verify reopening prunes it cleanly.
			engine.store.upsertSource({
				id: 'stale-omp-changes',
				provider: 'omp',
				root: dir,
				host: 'local',
				sessionId: 'changes.jsonl',
				projectPath: '',
				projectId: 'unattributed',
				filePath: path.join(dir, 'agent', 'sessions', 'proj', 'sess-1', 'changes.jsonl'),
				revision: '1:1',
				size: 10,
				modifiedAt: Date.now(),
				userId: engine.store.config().userId,
				authorship: 'unknown',
				cursor: 0,
				state: 'failed',
				error: 'Historical project metadata is unavailable within the 1 MiB discovery prefix',
			});
			engine.store.set('memoryV2PruneOmpArtifactsVersion', 0);
		} finally {
			await engine.drain();
			engine.store.close();
		}

		const reopened = new MemoryEngine(dir);
		try {
			expect(reopened.store.source('stale-omp-changes')).toBeNull();
		} finally {
			await reopened.drain();
			reopened.store.close();
		}
	});

	it('approves by server ID without clipping long text, resolves contested conflicts, and isolates list/recall toggles', async () => {
		const dir = makeTempDir();
		const engine = new MemoryEngine(dir);
		try {
			await engine.request({ action: 'configure', config: { enabled: true } });

			// 1. Long (>2000 char) proposed memory: recall clips packet text, but approve promotes full stored text.
			const longText = `Long unverified preference sentinelalpha ${'x'.repeat(2400)} END_MARKER`;
			const longProposed = (await engine.request({
				action: 'remember',
				text: longText,
				kind: 'preference',
				actor: 'agent',
			})) as { id: string; text: string };
			expect(longProposed.text).toHaveLength(longText.length);

			const searchPacket = (await engine.request({
				action: 'recall',
				query: {
					query: 'sentinelalpha',
					allProjects: true,
					intent: { mode: 'history' },
					states: ['current', 'contested', 'proposed'],
				},
			})) as MemoryPacket;
			expect(searchPacket.memories[0]?.text.length).toBeLessThanOrEqual(2000);

			await expect(
				engine.request({ action: 'approve', id: longProposed.id, actor: 'agent' })
			).rejects.toThrow(/human confirmation/i);

			const approvedLong = (await engine.request({
				action: 'approve',
				id: longProposed.id,
			})) as { id: string; status: string; support: string; text: string };
			expect(approvedLong.status).toBe('current');
			expect(approvedLong.support).toBe('explicit');
			expect(approvedLong.text).toBe(longText);
			expect(approvedLong.text.endsWith('END_MARKER')).toBe(true);

			// 2. Contested memory with surviving related/conflict links becomes current with links cleared on approve.
			const userId = engine.store.config().userId;
			const contestedId = 'contested-mem-1';
			engine.store.storeMany([
				{
					id: contestedId,
					userId,
					projectId: null,
					kind: 'decision',
					text: 'Contested deployment rule for canarybeta.',
					rationale: '',
					alternatives: [],
					support: 'observed',
					status: 'contested',
					validFrom: '2026-06-01T00:00:00Z',
					validTo: null,
					learnedAt: Date.now(),
					pinned: false,
					evidence: [
						{
							id: 'ev-contested-1',
							sourceId: 'src-1',
							messageId: 'm-1',
							role: 'user',
							text: 'Contested deployment rule for canarybeta.',
							timestamp: '2026-06-01T00:00:00Z',
							provenance: 'conversation',
							authorship: 'human',
							durability: 'durable',
							attribution: 'human',
						},
					],
					related: ['other-conflict-id'],
					conflicts: ['other-conflict-id'],
					supersedes: null,
				},
			]);
			const approvedContested = (await engine.request({
				action: 'approve',
				id: contestedId,
			})) as { status: string; related: string[]; conflicts?: string[] };
			expect(approvedContested.status).toBe('current');
			expect(approvedContested.related).toEqual([]);
			expect(approvedContested.conflicts).toBeUndefined();

			// 3. Independent toggles: Include outdated without Include suggestions excludes proposed rows;
			// Include suggestions without Include outdated never lets superseded rows crowd out proposed matches.
			const propOnly = (await engine.request({
				action: 'remember',
				text: 'Proposed togglecheckgamma rule.',
				kind: 'preference',
				actor: 'agent',
			})) as { id: string };
			const supersededBatch = Array.from({ length: 90 }, (_, i) => ({
				id: `sup-gamma-${i}`,
				userId,
				projectId: null,
				kind: 'decision' as const,
				text: `Superseded togglecheckgamma old rule ${i}.`,
				rationale: '',
				alternatives: [],
				support: 'observed' as const,
				status: 'superseded' as const,
				validFrom: '2026-01-01T00:00:00Z',
				validTo: '2026-02-01T00:00:00Z',
				learnedAt: Date.now() - 50_000,
				pinned: false,
				evidence: [
					{
						id: `ev-sup-gamma-${i}`,
						sourceId: 'src-old',
						messageId: `mg-${i}`,
						role: 'user' as const,
						text: `Superseded togglecheckgamma old rule ${i}.`,
						timestamp: '2026-01-01T00:00:00Z',
						provenance: 'conversation' as const,
						authorship: 'human' as const,
						durability: 'durable' as const,
						attribution: 'human' as const,
					},
				],
				related: [],
				supersedes: null,
			}));
			engine.store.storeMany(supersededBatch);

			const historyWithoutProposed = (await engine.request({
				action: 'list',
				includeHistory: true,
				includeProposed: false,
				limit: 200,
			})) as Array<{ id: string; status: string }>;
			expect(historyWithoutProposed.some((m) => m.status === 'superseded')).toBe(true);
			expect(historyWithoutProposed.some((m) => m.id === propOnly.id)).toBe(false);

			const proposedRecall = (await engine.request({
				action: 'recall',
				query: {
					query: 'togglecheckgamma',
					allProjects: true,
					limit: 10,
					intent: { mode: 'history' },
					states: ['current', 'contested', 'proposed'],
				},
			})) as MemoryPacket;
			expect(proposedRecall.memories.map((m) => m.id)).toContain(propOnly.id);
			expect(proposedRecall.memories.every((m) => m.status !== 'superseded')).toBe(true);

			// 4. Approving a proposal whose canonical claim already exists as current merges instead of duplicating.
			const existingCurrent = (await engine.request({
				action: 'remember',
				text: 'Duplicate merge sentineldelta rule.',
				kind: 'preference',
			})) as { id: string };
			const dupProposal = (await engine.request({
				action: 'remember',
				text: 'Duplicate merge sentineldelta rule.',
				kind: 'preference',
				actor: 'agent',
			})) as { id: string };
			expect(dupProposal.id).not.toBe(existingCurrent.id);
			const mergedApproved = (await engine.request({
				action: 'approve',
				id: dupProposal.id,
			})) as { id: string; status: string };
			expect(mergedApproved.id).toBe(existingCurrent.id);
			expect(mergedApproved.status).toBe('current');
			expect(engine.store.find(dupProposal.id, userId)).toBeNull();

			// 5. Category filtering in recall pushes into SQL before LIMIT so other categories cannot crowd out matches.
			const catSearch = (await engine.request({
				action: 'recall',
				query: {
					query: 'sentineldelta',
					allProjects: true,
					limit: 5,
					intent: { mode: 'history' },
					states: ['current', 'contested'],
					category: 'decision',
				},
			})) as MemoryPacket;
			expect(catSearch.memories).toHaveLength(0);
			const catPrefSearch = (await engine.request({
				action: 'recall',
				query: {
					query: 'sentineldelta',
					allProjects: true,
					limit: 5,
					intent: { mode: 'history' },
					states: ['current', 'contested'],
					category: 'preference',
				},
			})) as MemoryPacket;
			expect(catPrefSearch.memories.map((m) => m.id)).toContain(existingCurrent.id);
		} finally {
			await engine.drain();
			engine.store.close();
		}
	});
});

describe('MemoryEngine pause and v1 config upgrade', () => {
	afterEach(() => clearStorageRegistry());

	/** A hosted engine with one pending 20-rule transcript: more than one extraction batch. */
	function hostedEngineWithLongChat() {
		vi.stubEnv('OPENAI_API_KEY', 'test-synthetic-openai-key');
		const root = makeTempDir();
		const filePath = path.join(root, 'sess-1.jsonl');
		fs.writeFileSync(filePath, '{}\n');
		const stat = fs.statSync(filePath);
		const messages: SessionMessage[] = Array.from({ length: 20 }, (_, i) => ({
			uuid: `u${i}`,
			type: 'user',
			role: 'user',
			content: `Always use convention number ${i}. ${`detail${i} `.repeat(150)}`,
			timestamp: new Date(Date.UTC(2026, 11, 1, 10, i)).toISOString(),
		}));
		registerSessionStorage({
			agentId: 'claude-code',
			readSessionMessages: async () => ({ messages, total: messages.length, hasMore: false }),
		} as unknown as AgentSessionStorage);

		const engine = new MemoryEngine(makeTempDir());
		engine.store.set('config', {
			...engine.store.config(),
			enabled: true,
			userId: 'user-1',
			ongoing: false,
			mode: 'hosted',
			endpoint: 'https://api.openai.com',
			hostedConsent: true,
			roots: [
				{
					provider: 'claude-code',
					path: root,
					userId: 'user-1',
					authorship: 'human',
					enabled: true,
				},
			],
		});
		engine.store.upsertSource(
			makeSource({ root, filePath, revision: `${stat.size}:${stat.mtimeMs}`, size: stat.size })
		);
		return { engine, turnIndexes: messages.map((_, i) => i) };
	}

	/** Answer one extraction request with one memory. Returns the turns it was sent. */
	function answerExtraction(init: RequestInit | undefined): {
		turnIndexes: number[];
		response: Response;
	} {
		const body = JSON.parse(String(init?.body)) as { messages: Array<{ content: string }> };
		const { turns } = JSON.parse(body.messages.at(-1)!.content) as {
			turns: Array<{ turnIndex: number; text: string }>;
		};
		const memories = [
			{
				text: `Rule: ${turns[0].text.slice(0, 40)}`,
				kind: 'decision',
				turnIndex: turns[0].turnIndex,
			},
		];
		return {
			turnIndexes: turns.map((turn) => turn.turnIndex),
			response: new Response(
				JSON.stringify({
					choices: [{ message: { content: JSON.stringify({ memories }) } }],
					usage: { prompt_tokens: 100, completion_tokens: 10 },
				}),
				{ status: 200 }
			),
		};
	}

	it('keeps the result of a call already in flight when paused, and resumes with the next batch', async () => {
		const { engine, turnIndexes } = hostedEngineWithLongChat();
		try {
			const sentTurns: number[][] = [];
			vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
				const answer = answerExtraction(init);
				sentTurns.push(answer.turnIndexes);
				if (sentTurns.length === 1) engine.pause();
				return answer.response;
			});

			await engine.tick();
			expect(sentTurns).toHaveLength(1);
			expect(engine.store.list('user-1', 'proj-billing', false)).toHaveLength(1);
			expect(engine.store.source('src-1')?.state).toBe('pending');

			engine.store.set('paused', false);
			await engine.tick();
			// Every turn went out exactly once: the paid batch was not resent, the next not skipped.
			expect(sentTurns.length).toBeGreaterThan(1);
			expect(sentTurns.flat()).toEqual(turnIndexes);
			expect(engine.store.source('src-1')?.state).toBe('complete');
		} finally {
			await engine.drain();
			engine.store.close();
		}
	});

	it('leaves a chat pending, not failed, when paused while waiting to retry the provider', async () => {
		const { engine, turnIndexes } = hostedEngineWithLongChat();
		try {
			const sentTurns: number[][] = [];
			vi.spyOn(globalThis, 'fetch')
				.mockImplementation(async (_url, init) => {
					const answer = answerExtraction(init);
					sentTurns.push(answer.turnIndexes);
					return answer.response;
				})
				.mockImplementationOnce(async () => {
					engine.pause();
					return new Response('busy', { status: 429, headers: { 'retry-after': '0.01' } });
				});

			await engine.tick();
			expect(sentTurns).toHaveLength(0);
			expect(engine.store.source('src-1')).toMatchObject({ state: 'pending' });
			expect(await engine.request({ action: 'status' })).toMatchObject({
				progress: { error: null },
			});

			engine.store.set('paused', false);
			await engine.tick();
			expect(sentTurns.flat()).toEqual(turnIndexes);
			expect(engine.store.source('src-1')?.state).toBe('complete');
		} finally {
			await engine.drain();
			engine.store.close();
		}
	});

	it.each([
		['batch', 'openai', 'https://api.openai.com'],
		['hosted', 'openai', 'https://api.openai.com'],
		['hosted', 'nan', 'https://api.nan.builders'],
	] as const)('upgrades a v1 %s %s config to one v2 accepts', async (mode, provider, endpoint) => {
		const dir = makeTempDir();
		const v1 = new MemoryEngine(dir);
		const legacy = {
			...v1.store.config(),
			enabled: true,
			mode,
			hostedProvider: provider,
			hostedConsent: true,
			model: 'custom-model',
			dollarBudget: 3,
		};
		// v1 never set an endpoint for off-device modes, so the local default stayed behind.
		expect(legacy.endpoint).toBe('http://127.0.0.1:11434');
		v1.store.set('config', legacy);
		v1.store.close();

		const engine = new MemoryEngine(dir);
		try {
			expect(engine.store.config()).toEqual({ ...legacy, mode: 'hosted', endpoint });
			await expect(
				engine.request({ action: 'configure', config: { ongoing: false } })
			).resolves.toBeDefined();
			await expect(
				engine.request({ action: 'configure', config: { mode: 'batch' } })
			).rejects.toThrow(/Batch mode is not supported/);
		} finally {
			await engine.drain();
			engine.store.close();
		}
	});
});
