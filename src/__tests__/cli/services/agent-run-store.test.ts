import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
	appendAgentRunEvent,
	compactAgentRunLedger,
	findActiveRunBySession,
	getAgentRun,
	getCampaign,
	listAgentRuns,
	listCampaigns,
	readAgentRunEvents,
	readAgentRuns,
	readCampaigns,
	readPianolaCampaigns,
	trackForeignWrites,
	updateAgentRun,
	upsertAgentRun,
	upsertCampaign,
	type AgentRun,
	type AgentRunEvent,
	type Campaign,
} from '../../../cli/services/agent-run-store';
import { summarizeAgentRun } from '../../../shared/agent-run';

const mockFs = vi.hoisted(() => ({
	configDir: '/config/Maestro',
	files: new Map<string, string>(),
	dirs: new Set<string>(),
}));

vi.mock('fs', () => ({
	rmSync: vi.fn((filePath: string) => {
		mockFs.files.delete(String(filePath));
	}),
	existsSync: vi.fn((filePath: string) => {
		const key = String(filePath);
		return mockFs.files.has(key) || mockFs.dirs.has(key);
	}),
	mkdirSync: vi.fn((dirPath: string) => {
		mockFs.dirs.add(String(dirPath));
	}),
	readFileSync: vi.fn((filePath: string) => {
		const key = String(filePath);
		if (!mockFs.files.has(key)) {
			throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
		}
		return mockFs.files.get(key);
	}),
	writeFileSync: vi.fn((filePath: string, content: string) => {
		mockFs.files.set(String(filePath), String(content));
	}),
	renameSync: vi.fn((fromPath: string, toPath: string) => {
		const fromKey = String(fromPath);
		const toKey = String(toPath);
		const content = mockFs.files.get(fromKey);
		if (content === undefined) {
			throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
		}
		mockFs.files.set(toKey, content);
		mockFs.files.delete(fromKey);
	}),
	statSync: vi.fn((filePath: string) => {
		const content = mockFs.files.get(String(filePath));
		if (content === undefined) {
			throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
		}
		return { size: Buffer.byteLength(content) };
	}),
	appendFileSync: vi.fn((filePath: string, content: string) => {
		const key = String(filePath);
		mockFs.files.set(key, `${mockFs.files.get(key) ?? ''}${content}`);
	}),
	// The store caches parsed files keyed on this signature. Derive it from the
	// content so a test that rewrites a file directly invalidates the cache, the
	// way a real write changes size/mtime.
	statSync: vi.fn((filePath: string) => {
		const content = mockFs.files.get(String(filePath));
		if (content === undefined) {
			throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
		}
		let hash = 0n;
		for (let index = 0; index < content.length; index += 1) {
			hash = (hash * 31n + BigInt(content.charCodeAt(index))) % 2n ** 61n;
		}
		return { ino: 1n, size: BigInt(Buffer.byteLength(content)), mtimeNs: hash };
	}),
}));

vi.mock('../../../cli/services/storage', () => ({
	getConfigDirectory: vi.fn(() => mockFs.configDir),
}));

// The lock runs on the real fs in its own tests (agent-run-lock.test.ts and the
// real-fs agent-run-store-concurrency.test.ts); this in-memory fs only models
// the store's files, so the lock is a pass-through here.
vi.mock('../../../cli/services/agent-run-lock', () => ({
	withStoreLock: <T>(fn: () => T): T => fn(),
}));

describe('agent-run-store', () => {
	const runsPath = path.join(mockFs.configDir, 'maestro-agent-runs.json');
	const eventsPath = path.join(mockFs.configDir, 'maestro-agent-run-events.jsonl');
	const campaignsPath = path.join(mockFs.configDir, 'maestro-campaigns.json');
	const pianolaPlansPath = path.join(mockFs.configDir, 'maestro-pianola-plans.json');

	const run = (overrides: Partial<AgentRun> = {}): AgentRun => ({
		id: 'run-1',
		createdAt: 100,
		updatedAt: 100,
		provider: 'claude-code',
		status: 'queued',
		artifacts: [],
		touchedFiles: [],
		checks: [],
		reviews: [],
		...overrides,
	});

	const event = (overrides: Partial<AgentRunEvent> = {}): AgentRunEvent => ({
		id: 'event-1',
		runId: 'run-1',
		timestamp: 200,
		type: 'status',
		...overrides,
	});

	const campaign = (overrides: Partial<Campaign> = {}): Campaign => ({
		id: 'campaign-1',
		title: 'Campaign One',
		createdAt: 100,
		updatedAt: 100,
		status: 'queued',
		runIds: [],
		tasks: [],
		...overrides,
	});

	beforeEach(() => {
		vi.clearAllMocks();
		mockFs.files.clear();
		mockFs.dirs.clear();
		mockFs.dirs.add(mockFs.configDir);
	});

	it('returns empty arrays when store files are missing', () => {
		expect(readAgentRuns()).toEqual([]);
		expect(readAgentRunEvents()).toEqual([]);
		expect(readCampaigns()).toEqual([]);
	});

	it('returns empty arrays for malformed JSON snapshots', () => {
		mockFs.files.set(runsPath, '{not valid json');
		mockFs.files.set(campaignsPath, '{not valid json');

		expect(readAgentRuns()).toEqual([]);
		expect(readCampaigns()).toEqual([]);
	});

	it('drops invalid run entries while preserving future provider metadata', () => {
		mockFs.files.set(
			runsPath,
			JSON.stringify({
				runs: [
					run({ provider: 'future-provider', metadata: { adapter: 'alpha' }, source: 'plugin-x' }),
					{ id: 'missing-status', createdAt: 1, updatedAt: 1, provider: 'claude-code' },
					{
						id: 'bad-time',
						createdAt: null,
						updatedAt: 1,
						provider: 'claude-code',
						status: 'queued',
					},
					null,
				],
			})
		);

		const result = readAgentRuns();

		expect(result).toHaveLength(1);
		expect(result[0].provider).toBe('future-provider');
		expect(result[0].metadata).toEqual({ adapter: 'alpha' });
		expect(result[0].source).toBe('plugin-x');
	});

	it('atomically writes runs and replaces an existing run by id', () => {
		upsertAgentRun(run({ status: 'queued' }));

		const updated = upsertAgentRun(run({ status: 'running', updatedAt: 300 }));
		const persisted = JSON.parse(mockFs.files.get(runsPath) ?? '{"runs":[]}') as {
			runs: AgentRun[];
		};

		expect(updated.status).toBe('running');
		expect(persisted.runs).toHaveLength(1);
		expect(persisted.runs[0].status).toBe('running');
		expect(getAgentRun('run-1')?.updatedAt).toBe(300);
		expect(
			vi.mocked(fs.writeFileSync).mock.calls.some(([filePath]) => String(filePath).includes('.tmp'))
		).toBe(true);
		expect(vi.mocked(fs.renameSync)).toHaveBeenCalled();
	});

	it('preserves future run fields when replacing an existing run by id', () => {
		mockFs.files.set(
			runsPath,
			JSON.stringify({
				runs: [{ ...run({ status: 'queued' }), futureField: 'keep-me' }],
			})
		);

		upsertAgentRun(run({ status: 'running', updatedAt: 300 }));

		const persisted = JSON.parse(mockFs.files.get(runsPath) ?? '{"runs":[]}') as {
			runs: Array<AgentRun & { futureField?: string }>;
		};
		expect(persisted.runs).toHaveLength(1);
		expect(persisted.runs[0]).toMatchObject({
			status: 'running',
			updatedAt: 300,
			futureField: 'keep-me',
		});
	});

	it('rejects malformed child evidence on writes instead of dropping it', () => {
		const invalid = {
			...run(),
			checks: [{ status: 'passed' }],
		} as unknown as AgentRun;

		expect(() => upsertAgentRun(invalid)).toThrow('Invalid agent run');
		expect(mockFs.files.has(runsPath)).toBe(false);
	});

	it('rejects malformed existing run snapshots during upsert instead of dropping them', () => {
		mockFs.files.set(
			runsPath,
			JSON.stringify({
				runs: [
					run({ id: 'valid-run' }),
					{ ...run({ id: 'bad-run' }), checks: [{ status: 'passed' }] },
				],
			})
		);

		expect(() => upsertAgentRun(run({ id: 'new-run' }))).toThrow('Invalid runs entry');
		const persisted = JSON.parse(mockFs.files.get(runsPath) ?? '{"runs":[]}') as {
			runs: AgentRun[];
		};
		expect(persisted.runs.map((entry) => entry.id)).toEqual(['valid-run', 'bad-run']);
	});

	it('lists runs sorted by recency with status, campaign, and limit filters', () => {
		for (const entry of [
			run({ id: 'old', status: 'running', updatedAt: 10 }),
			run({ id: 'new-not-campaign', status: 'running', updatedAt: 50 }),
			run({ id: 'new-campaign', status: 'running', updatedAt: 40 }),
			run({
				id: 'completed-campaign',
				status: 'completed',
				updatedAt: 60,
				metadata: { campaignId: 'campaign-1' },
			}),
		]) {
			upsertAgentRun(entry);
		}
		upsertCampaign(
			campaign({
				id: 'campaign-1',
				runIds: ['old'],
				tasks: [
					{
						id: 'task-1',
						title: 'Task One',
						status: 'queued',
						dependsOn: [],
						runId: 'new-campaign',
					},
				],
			})
		);

		const result = listAgentRuns({ status: 'running', campaignId: 'campaign-1', limit: 2 });

		expect(result.map((entry) => entry.id)).toEqual(['new-campaign', 'old']);
	});

	it('appends events as JSONL and updates an existing run status and timestamp', () => {
		upsertAgentRun(run({ status: 'running', updatedAt: 100 }));

		appendAgentRunEvent(event({ status: 'completed', timestamp: 500 }));
		appendAgentRunEvent(event({ id: 'event-2', runId: 'other-run', timestamp: 600 }));

		const lines = (mockFs.files.get(eventsPath) ?? '').trim().split('\n');
		expect(lines.map((line) => JSON.parse(line).id)).toEqual(['event-1', 'event-2']);
		expect(readAgentRunEvents('run-1').map((entry) => entry.id)).toEqual(['event-1']);
		expect(getAgentRun('run-1')).toMatchObject({ status: 'completed', updatedAt: 500 });
	});

	it('preserves future run fields when updating a run from an event', () => {
		mockFs.files.set(
			runsPath,
			JSON.stringify({
				runs: [{ ...run({ status: 'running', updatedAt: 100 }), futureField: 'keep-me' }],
			})
		);

		appendAgentRunEvent(event({ status: 'completed', timestamp: 500 }));

		const persisted = JSON.parse(mockFs.files.get(runsPath) ?? '{"runs":[]}') as {
			runs: Array<AgentRun & { futureField?: string }>;
		};
		expect(persisted.runs[0]).toMatchObject({
			status: 'completed',
			updatedAt: 500,
			futureField: 'keep-me',
		});
	});

	it('does not append events when strict run snapshot update would fail', () => {
		mockFs.files.set(
			runsPath,
			JSON.stringify({
				runs: [run(), { ...run({ id: 'bad-run' }), reviews: [{ status: 'open' }] }],
			})
		);

		expect(() => appendAgentRunEvent(event({ status: 'completed' }))).toThrow('Invalid runs entry');
		expect(mockFs.files.get(eventsPath)).toBeUndefined();
		expect(getAgentRun('run-1')).toMatchObject({ status: 'queued', updatedAt: 100 });
	});

	it('drops malformed JSONL lines and invalid events during event reads', () => {
		mockFs.files.set(
			eventsPath,
			[
				JSON.stringify(event({ id: 'older', timestamp: 50 })),
				'not json',
				JSON.stringify({ id: 'bad', runId: 'run-1', timestamp: 60 }),
				JSON.stringify(event({ id: 'newer', timestamp: 70 })),
			].join('\n')
		);

		expect(readAgentRunEvents('run-1').map((entry) => entry.id)).toEqual(['older', 'newer']);
	});

	it('drops invalid campaigns and invalid tasks while preserving metadata', () => {
		mockFs.files.set(
			campaignsPath,
			JSON.stringify({
				campaigns: [
					{
						id: 'campaign-1',
						title: 'Campaign One',
						createdAt: 100,
						updatedAt: 100,
						status: 'queued',
						runIds: [],
						metadata: { adapter: 'future' },
						tasks: [
							{ id: 'task-1', title: 'Task One', status: 'queued', dependsOn: [] },
							{ id: 'bad-task', title: 'Bad Task', status: 'not-real', dependsOn: [] },
						],
					},
					{ id: 'bad-campaign', title: 'Bad', createdAt: 1, updatedAt: 1, status: 'not-real' },
				],
			})
		);

		const result = readCampaigns();

		expect(result).toHaveLength(1);
		expect(result[0].metadata).toEqual({ adapter: 'future' });
		expect(result[0].tasks.map((task) => task.id)).toEqual(['task-1']);
	});

	it('rejects malformed campaign tasks on writes instead of dropping them', () => {
		const invalid = {
			...campaign(),
			tasks: [{ id: 'task-1', title: 'Bad Task', status: 'not-real', dependsOn: [] }],
		} as unknown as Campaign;

		expect(() => upsertCampaign(invalid)).toThrow('Invalid campaign');
		expect(mockFs.files.has(campaignsPath)).toBe(false);
	});

	it('rejects malformed existing campaign snapshots during upsert instead of dropping them', () => {
		mockFs.files.set(
			campaignsPath,
			JSON.stringify({
				campaigns: [
					campaign({ id: 'valid-campaign' }),
					{
						...campaign({ id: 'bad-campaign' }),
						tasks: [{ id: 'task-1', title: 'Bad Task', status: 'not-real', dependsOn: [] }],
					},
				],
			})
		);

		expect(() => upsertCampaign(campaign({ id: 'new-campaign' }))).toThrow(
			'Invalid campaigns entry'
		);
		const persisted = JSON.parse(mockFs.files.get(campaignsPath) ?? '{"campaigns":[]}') as {
			campaigns: Campaign[];
		};
		expect(persisted.campaigns.map((entry) => entry.id)).toEqual([
			'valid-campaign',
			'bad-campaign',
		]);
	});

	it('preserves future campaign fields when replacing an existing campaign by id', () => {
		mockFs.files.set(
			campaignsPath,
			JSON.stringify({
				campaigns: [{ ...campaign({ title: 'Original' }), futureField: 'keep-me' }],
			})
		);

		upsertCampaign(campaign({ title: 'Updated', updatedAt: 300 }));

		const persisted = JSON.parse(mockFs.files.get(campaignsPath) ?? '{"campaigns":[]}') as {
			campaigns: Array<Campaign & { futureField?: string }>;
		};
		expect(persisted.campaigns).toHaveLength(1);
		expect(persisted.campaigns[0]).toMatchObject({
			title: 'Updated',
			updatedAt: 300,
			futureField: 'keep-me',
		});
	});

	it('atomically writes campaigns, replaces by id, and lists with filters', () => {
		for (const entry of [
			campaign({ id: 'campaign-old', status: 'running', updatedAt: 10 }),
			campaign({ id: 'campaign-keep', status: 'running', updatedAt: 20 }),
			campaign({ id: 'campaign-archived', status: 'archived', updatedAt: 30 }),
		]) {
			upsertCampaign(entry);
		}

		upsertCampaign(
			campaign({ id: 'campaign-old', title: 'Updated', status: 'running', updatedAt: 40 })
		);

		expect(getCampaign('campaign-old')?.title).toBe('Updated');
		expect(listCampaigns({ status: 'running', limit: 1 }).map((entry) => entry.id)).toEqual([
			'campaign-old',
		]);
		expect(vi.mocked(fs.renameSync)).toHaveBeenCalled();
	});

	it('surfaces Pianola plans as read-only campaign records', () => {
		mockFs.files.set(
			pianolaPlansPath,
			JSON.stringify({
				plans: [
					{
						id: 'plan-1',
						title: 'Autonomous plan',
						createdAt: 100,
						tasks: [
							{
								id: 'setup',
								title: 'Setup',
								prompt: 'prepare',
								dependsOn: [],
								status: 'done',
								agentType: 'claude-code',
								cwd: '/repo',
							},
							{
								id: 'build',
								title: 'Build',
								prompt: 'build',
								dependsOn: ['setup'],
								status: 'pending',
							},
						],
					},
				],
			})
		);

		expect(readPianolaCampaigns().map((entry) => entry.id)).toEqual(['pianola:plan-1']);
		expect(getCampaign('pianola:plan-1')?.tasks[0]).toMatchObject({
			status: 'passed',
			prompt: 'prepare',
			agentType: 'claude-code',
			cwd: '/repo',
		});
		expect(listCampaigns({ status: 'queued' }).map((entry) => entry.id)).toEqual([
			'pianola:plan-1',
		]);
		mockFs.files.set(
			campaignsPath,
			JSON.stringify({
				campaigns: [
					campaign({
						id: 'pianola:plan-1',
						title: 'Stale Shadow',
						status: 'running',
						updatedAt: 999,
					}),
				],
			})
		);

		expect(getCampaign('pianola:plan-1')?.title).toBe('Autonomous plan');
		expect(readCampaigns().map((entry) => entry.id)).toEqual(['pianola:plan-1']);
	});

	it('rejects native writes that would shadow read-only Pianola campaigns', () => {
		const bridged = campaign({ id: 'pianola:plan-1' });

		expect(() => upsertCampaign(bridged)).toThrow('Pianola campaign ids are read-only');
		expect(mockFs.files.has(campaignsPath)).toBe(false);
	});

	it('rejects existing native snapshots that contain Pianola adapter ids during upsert', () => {
		mockFs.files.set(
			campaignsPath,
			JSON.stringify({
				campaigns: [campaign({ id: 'pianola:plan-1', title: 'Stale Shadow' })],
			})
		);

		expect(() => upsertCampaign(campaign({ id: 'campaign-2' }))).toThrow('Invalid campaigns entry');
	});

	// The runs file is rewritten in full by every upsert and every event append,
	// so its size is a direct per-write cost on the main thread. These cover the
	// bound that keeps it from growing without limit, and the guarantee that
	// bounding it never loses a run.
	describe('retention', () => {
		const archivePath = path.join(mockFs.configDir, 'maestro-agent-runs.1.json');

		/** `count` terminal runs, oldest first, ids run-0000.. */
		const terminalRuns = (count: number, startIndex = 0): AgentRun[] =>
			Array.from({ length: count }, (_, offset) => {
				const index = startIndex + offset;
				return run({
					id: `run-${String(index).padStart(4, '0')}`,
					status: 'completed',
					createdAt: index + 1,
					updatedAt: index + 1,
				});
			});

		const idsIn = (filePath: string): string[] => {
			const raw = mockFs.files.get(filePath);
			if (raw === undefined) return [];
			return (JSON.parse(raw).runs as AgentRun[]).map((entry) => entry.id);
		};

		/** Seed `entries` into the runs file and flush retention via the live upsert path. */
		const seedAndFlush = (entries: AgentRun[]): void => {
			mockFs.files.set(runsPath, JSON.stringify({ runs: entries.slice(0, -1) }));
			upsertAgentRun(entries[entries.length - 1]);
		};

		it('leaves the live file untouched until it passes the cap by the slack', () => {
			seedAndFlush(terminalRuns(700));

			expect(idsIn(runsPath)).toHaveLength(700);
			expect(mockFs.files.has(archivePath)).toBe(false);
		});

		// Each eviction rewrites the whole archive, so a full store must not evict
		// on every run that finishes.
		it('evicts in one batch, then leaves the archive alone for the next runs', () => {
			seedAndFlush(terminalRuns(700));
			const finish = (index: number) => upsertAgentRun(terminalRuns(1, index)[0]);
			const archiveWrites = () =>
				vi.mocked(fs.renameSync).mock.calls.filter(([, target]) => String(target) === archivePath)
					.length;
			vi.mocked(fs.renameSync).mockClear();

			finish(700);
			expect(idsIn(runsPath)).toHaveLength(500);
			expect(idsIn(archivePath)).toHaveLength(201);
			expect(archiveWrites()).toBe(1);

			for (let index = 701; index < 711; index += 1) finish(index);
			expect(idsIn(runsPath)).toHaveLength(510);
			expect(archiveWrites()).toBe(1);
			expect(readAgentRuns()).toHaveLength(711);
		});

		it('writes evicted runs to the archive before the live file drops them', () => {
			vi.mocked(fs.renameSync).mockClear();
			seedAndFlush(terminalRuns(750));

			const targets = vi.mocked(fs.renameSync).mock.calls.map(([, target]) => String(target));
			expect(targets).toEqual([archivePath, runsPath]);
		});

		it('evicts the oldest terminal runs past the cap into the archive', () => {
			seedAndFlush(terminalRuns(750));

			const live = idsIn(runsPath);
			const archived = idsIn(archivePath);
			expect(live).toHaveLength(500);
			expect(archived).toHaveLength(250);
			// The 250 oldest went to the archive; the newest 500 stayed live.
			expect(archived).toEqual(
				terminalRuns(250)
					.map((entry) => entry.id)
					.reverse()
			);
			expect(live).not.toContain('run-0000');
			expect(live).toContain('run-0749');
		});

		it('still returns evicted runs from readAgentRuns, so history is not lost', () => {
			seedAndFlush(terminalRuns(750));

			const all = readAgentRuns().map((entry) => entry.id);
			expect(all).toHaveLength(750);
			expect(all).toContain('run-0000');
			expect(getAgentRun('run-0000')?.status).toBe('completed');
		});

		it('never evicts a non-terminal run, however old', () => {
			const ancientLive = run({
				id: 'run-live',
				status: 'running',
				createdAt: 0,
				updatedAt: 0,
			});
			seedAndFlush([ancientLive, ...terminalRuns(750)]);

			expect(idsIn(runsPath)).toContain('run-live');
			expect(idsIn(archivePath)).not.toContain('run-live');
		});

		it('bounds the archive itself rather than growing a second unbounded file', () => {
			// Two evictions of 2500 each: the archive must cap at 3500, not reach 5000.
			seedAndFlush(terminalRuns(3000));
			seedAndFlush(terminalRuns(3000, 10000));

			expect(idsIn(archivePath)).toHaveLength(3500);
			expect(readAgentRuns()).toHaveLength(4000);
		});

		it('prefers the live copy when a run also exists in the archive', () => {
			seedAndFlush(terminalRuns(750));
			// Reopen the oldest archived run; the upsert puts it back in the live file.
			upsertAgentRun(run({ id: 'run-0000', status: 'running', createdAt: 1, updatedAt: 99999 }));

			const reopened = readAgentRuns().filter((entry) => entry.id === 'run-0000');
			expect(reopened).toHaveLength(1);
			expect(reopened[0].status).toBe('running');
		});

		it('applies the bound on the upsert path, not just explicit writes', () => {
			mockFs.files.set(runsPath, JSON.stringify({ runs: terminalRuns(750) }));

			upsertAgentRun(run({ id: 'run-new', status: 'running', createdAt: 5, updatedAt: 99999 }));

			expect(idsIn(runsPath)).toHaveLength(501);
			expect(idsIn(archivePath)).toHaveLength(250);
		});

		// A run can be archived, reopened by an audited action (which writes a
		// fresh copy to the live file), and then archived again. Both copies land
		// in the archive, and the live-wins dedupe in readAgentRuns cannot see an
		// archive-vs-archive collision - so the archive has to dedupe itself.
		it('never lists a run twice after it is archived, reopened, and archived again', () => {
			seedAndFlush(terminalRuns(750));
			expect(idsIn(archivePath)).toContain('run-0000');

			// Reopen the archived run, then complete it and push it back out.
			upsertAgentRun(run({ id: 'run-0000', status: 'running', createdAt: 1, updatedAt: 50_000 }));
			seedAndFlush([
				run({ id: 'run-0000', status: 'completed', createdAt: 1, updatedAt: 60_000 }),
				...terminalRuns(750, 100_000),
			]);

			const ids = readAgentRuns().map((entry) => entry.id);
			expect(ids.filter((id) => id === 'run-0000')).toHaveLength(1);
			expect(new Set(ids).size).toBe(ids.length);
		});

		it('keeps the newest copy when the archive dedupes a run', () => {
			seedAndFlush(terminalRuns(750));
			upsertAgentRun(run({ id: 'run-0000', status: 'running', createdAt: 1, updatedAt: 50_000 }));
			seedAndFlush([
				run({ id: 'run-0000', status: 'discarded', createdAt: 1, updatedAt: 60_000 }),
				...terminalRuns(750, 100_000),
			]);

			expect(getAgentRun('run-0000')?.status).toBe('discarded');
		});

		// Retention never evicts a non-terminal run, so an active run is by
		// definition in the live file. Touching the archive here would add a
		// multi-MB read to a lookup that runs every time work is dispatched.
		it('finds an active run without reading the archive at all', () => {
			seedAndFlush([
				run({ id: 'run-live', sessionId: 'agent-1', status: 'running', updatedAt: 10 }),
				...terminalRuns(750),
			]);
			expect(mockFs.files.has(archivePath)).toBe(true);
			vi.mocked(fs.readFileSync).mockClear();
			vi.mocked(fs.statSync).mockClear();

			expect(findActiveRunBySession('agent-1')?.id).toBe('run-live');

			// The live file was just written, so it is served from the cache (a stat,
			// no read). The archive must not be touched in either way.
			const touched = [
				...vi.mocked(fs.readFileSync).mock.calls,
				...vi.mocked(fs.statSync).mock.calls,
			].map(([target]) => String(target));
			expect(touched).toContain(runsPath);
			expect(touched).not.toContain(archivePath);
		});

		it('looks a run up in the live file first, and in the archive only when it is not there', () => {
			seedAndFlush(terminalRuns(750));
			vi.mocked(fs.statSync).mockClear();
			const archiveLookups = () =>
				vi.mocked(fs.statSync).mock.calls.filter(([target]) => String(target) === archivePath)
					.length;

			expect(getAgentRun('run-0749')?.id).toBe('run-0749');
			expect(archiveLookups()).toBe(0);
			expect(getAgentRun('run-0000')?.id).toBe('run-0000');
			expect(archiveLookups()).toBe(1);
		});

		// A run that finished a few hundred runs ago is still one a person can act
		// on, so moving it out of the live file must not freeze it.
		it.each([
			[
				'an update',
				() => updateAgentRun('run-0000', (run) => ({ ...run, status: 'merged', updatedAt: 9000 })),
			],
			[
				'an event',
				() => appendAgentRunEvent(event({ runId: 'run-0000', status: 'merged', timestamp: 9000 })),
			],
		])('applies %s to an archived run and keeps its future fields', (_name, change) => {
			const [oldest, ...rest] = terminalRuns(750);
			seedAndFlush([{ ...oldest, futureField: 'keep-me' } as AgentRun, ...rest]);
			expect(idsIn(runsPath)).not.toContain('run-0000');

			change();

			expect(idsIn(runsPath)).toContain('run-0000');
			expect(readAgentRuns()).toHaveLength(750);
			expect(getAgentRun('run-0000')).toMatchObject({ status: 'merged', updatedAt: 9000 });
			const stored = JSON.parse(mockFs.files.get(runsPath) ?? '{}').runs as AgentRun[];
			expect(stored.find((entry) => entry.id === 'run-0000')).toMatchObject({
				futureField: 'keep-me',
			});
		});

		// Writes validate the live file strictly, reads of the archive do not.
		it('does not carry a malformed archived field into the live file', () => {
			mockFs.files.set(archivePath, JSON.stringify({ runs: [{ ...run(), branch: 42 }] }));

			appendAgentRunEvent(event({ status: 'completed' }));

			expect(getAgentRun('run-1')?.status).toBe('completed');
			expect(() => upsertAgentRun(run({ id: 'run-2' }))).not.toThrow();
		});

		it('keeps an archived Pianola run closed to events from a worker', () => {
			const [oldest, ...rest] = terminalRuns(750);
			seedAndFlush([{ ...oldest, metadata: { reviewedCommit: 'b'.repeat(40) } }, ...rest]);

			expect(() =>
				appendAgentRunEvent(event({ runId: 'run-0000', status: 'failed' }), {
					rejectPianolaManaged: true,
				})
			).toThrow(/Pianola acceptance runs/i);
			expect(getAgentRun('run-0000')?.status).toBe('completed');
		});
	});

	// The runs ledger is rewritten on every agent spawn and exit, on the Electron
	// main thread. These pin the in-memory cache that keeps that cheap without
	// ever serving another process's stale data.
	describe('process-local cache', () => {
		it('serves an unchanged runs file without reading it again', () => {
			upsertAgentRun(run({ id: 'run-a' }));
			vi.mocked(fs.readFileSync).mockClear();

			expect(readAgentRuns().map((entry) => entry.id)).toEqual(['run-a']);
			expect(getAgentRun('run-a')?.id).toBe('run-a');

			const reads = vi.mocked(fs.readFileSync).mock.calls.map(([target]) => String(target));
			expect(reads).not.toContain(runsPath);
		});

		it('validates an unchanged run once, however often it is read', () => {
			mockFs.files.set(runsPath, JSON.stringify({ runs: [run({ id: 'run-a', sessionId: 's' })] }));
			const first = getAgentRun('run-a');

			// Validation builds a new object, so the same object means it did not run.
			expect(getAgentRun('run-a')).toBe(first);
			expect(readAgentRuns()[0]).toBe(first);
			expect(findActiveRunBySession('s')).toBe(first);

			upsertAgentRun(run({ id: 'run-b' }));
			expect(getAgentRun('run-a')).toBe(first);
		});

		it('picks up a write made by another process', () => {
			upsertAgentRun(run({ id: 'run-a' }));
			expect(readAgentRuns().map((entry) => entry.id)).toEqual(['run-a']);

			// Another process (maestro-cli) replaces the file behind our back.
			mockFs.files.set(runsPath, JSON.stringify({ runs: [run({ id: 'run-from-cli' })] }));

			expect(readAgentRuns().map((entry) => entry.id)).toEqual(['run-from-cli']);
			upsertAgentRun(run({ id: 'run-b' }));
			expect(
				JSON.parse(mockFs.files.get(runsPath) ?? '{}').runs.map((entry: AgentRun) => entry.id)
			).toEqual(['run-from-cli', 'run-b']);
		});

		it('writes the same bytes as a plain tab-indented stringify', () => {
			upsertAgentRun(run({ id: 'run-a', prompt: 'first' }));
			upsertAgentRun(run({ id: 'run-b', prompt: 'second' }));
			upsertAgentRun(run({ id: 'run-a', prompt: 'first, edited', updatedAt: 300 }));

			const written = mockFs.files.get(runsPath) ?? '';
			expect(written).toBe(`${JSON.stringify(JSON.parse(written), null, '\t')}\n`);
			expect(readAgentRuns().find((entry) => entry.id === 'run-a')?.prompt).toBe('first, edited');
		});

		it('caches what a re-read would produce, not the object it was handed', () => {
			// An explicit `undefined` field is dropped by JSON. If the cache held the
			// caller's object instead, the next strict validation would disagree
			// with the file on disk.
			upsertAgentRun({ ...run({ id: 'run-a' }), model: undefined });
			upsertAgentRun(run({ id: 'run-b' }));

			expect(readAgentRuns().map((entry) => entry.id)).toEqual(['run-a', 'run-b']);
			expect(Object.keys(readAgentRuns()[0])).not.toContain('model');
		});

		it('skips the runs rewrite when an event changes nothing on its run', () => {
			upsertAgentRun(run({ id: 'run-1', status: 'running', updatedAt: 200 }));
			vi.mocked(fs.writeFileSync).mockClear();

			appendAgentRunEvent(event({ timestamp: 200, status: 'running' }));

			// The store lock writes its holder file; the runs file must not be touched.
			const writes = vi.mocked(fs.writeFileSync).mock.calls.map(([target]) => String(target));
			expect(writes.filter((target) => target.includes('maestro-agent-runs'))).toEqual([]);
			expect(readAgentRunEvents('run-1')).toHaveLength(1);
		});

		it('still rewrites the run when an event moves it forward', () => {
			upsertAgentRun(run({ id: 'run-1', status: 'running', updatedAt: 200 }));

			appendAgentRunEvent(event({ timestamp: 300, status: 'completed' }));

			expect(getAgentRun('run-1')).toMatchObject({ status: 'completed', updatedAt: 300 });
		});

		it('keeps the cached events log in step with its own appends and foreign ones', () => {
			appendAgentRunEvent(event({ id: 'event-1' }));
			appendAgentRunEvent(event({ id: 'event-2', timestamp: 201 }));
			expect(readAgentRunEvents('run-1').map((entry) => [entry.id, entry.seq])).toEqual([
				['event-1', 1],
				['event-2', 2],
			]);

			// A CLI process appends directly to the log.
			mockFs.files.set(
				eventsPath,
				`${mockFs.files.get(eventsPath)}${JSON.stringify(event({ id: 'event-cli', seq: 3, timestamp: 202 }))}\n`
			);
			const next = appendAgentRunEvent(event({ id: 'event-4', timestamp: 203 }));

			expect(next.seq).toBe(4);
			expect(readAgentRunEvents('run-1').map((entry) => entry.id)).toEqual([
				'event-1',
				'event-2',
				'event-cli',
				'event-4',
			]);
		});
	});

	// The app watches the store files, and the OS reports its own writes along
	// with those of maestro-cli. Only the second kind may reach the watcher.
	describe('foreign write tracking', () => {
		const NOTHING = { runsChanged: false, events: [] };
		const cliWritesRuns = (...runs: AgentRun[]): void => {
			mockFs.files.set(runsPath, JSON.stringify({ runs }));
		};
		const cliAppendsEvent = (overrides: Partial<AgentRunEvent>): void => {
			const log = mockFs.files.get(eventsPath) ?? '';
			mockFs.files.set(eventsPath, `${log}${JSON.stringify(event(overrides))}\n`);
		};

		it('takes what is on disk as the baseline', () => {
			cliWritesRuns(run({ id: 'run-old' }));
			cliAppendsEvent({ id: 'event-old' });

			const tracker = trackForeignWrites();
			readAgentRuns();

			expect(tracker.take()).toEqual(NOTHING);
		});

		it('reports none of the writes this process makes, and reads no file to say so', () => {
			const tracker = trackForeignWrites();
			upsertAgentRun(run({ status: 'running' }));
			appendAgentRunEvent(event({ id: 'event-1' }));
			appendAgentRunEvent(event({ id: 'event-2', status: 'completed', timestamp: 300 }));
			updateAgentRun('run-1', (current) => ({ ...current, branch: 'main' }));
			vi.mocked(fs.readFileSync).mockClear();

			expect(tracker.take()).toEqual(NOTHING);
			expect(fs.readFileSync).not.toHaveBeenCalled();
		});

		it('reports each write of another process once', () => {
			const tracker = trackForeignWrites();
			cliWritesRuns(run({ id: 'run-cli' }));
			expect(tracker.take()).toEqual({ runsChanged: true, events: [] });

			cliAppendsEvent({ id: 'event-cli', runId: 'run-cli' });
			const { runsChanged, events } = tracker.take();
			expect(runsChanged).toBe(false);
			expect(events.map((entry) => entry.id)).toEqual(['event-cli']);

			expect(tracker.take()).toEqual(NOTHING);
		});

		// The app can write between the CLI's write and the debounced check. The
		// file then carries the app's own signature, and the CLI's run is in it.
		it('still reports a foreign write that this process has written on top of', () => {
			upsertAgentRun(run({ id: 'run-app' }));
			const tracker = trackForeignWrites();

			cliWritesRuns(run({ id: 'run-app' }), run({ id: 'run-cli' }));
			cliAppendsEvent({ id: 'event-cli', runId: 'run-cli' });
			upsertAgentRun(run({ id: 'run-app', status: 'running' }));
			appendAgentRunEvent(event({ id: 'event-app', runId: 'run-app' }));

			const { runsChanged, events } = tracker.take();
			expect(runsChanged).toBe(true);
			expect(events.map((entry) => entry.id)).toEqual(['event-cli']);
			expect(tracker.take()).toEqual(NOTHING);
		});

		it('does not take its own event for a foreign one after it rotates the log', () => {
			const full = Array.from({ length: 5000 }, (_, index) =>
				JSON.stringify(event({ id: `event-old-${index}`, seq: index + 1 }))
			);
			mockFs.files.set(eventsPath, `${full.join('\n')}\n`);
			const tracker = trackForeignWrites();

			appendAgentRunEvent(event({ id: 'event-new' }));

			expect(readAgentRunEvents().map((entry) => entry.id)).toEqual(['event-new']);
			expect(tracker.take()).toEqual(NOTHING);
		});
	});

	describe('entry bounds', () => {
		const archivePath = path.join(mockFs.configDir, 'maestro-agent-runs.1.json');
		const manyFiles = (count: number) => Array.from({ length: count }, (_, i) => `src/f${i}.ts`);
		const hugePrompt = 'p'.repeat(50_000);
		const storedRuns = (filePath: string): AgentRun[] =>
			JSON.parse(mockFs.files.get(filePath) ?? '{"runs":[]}').runs;

		it('clips touchedFiles and the prompt on write and keeps the true file count', () => {
			upsertAgentRun(run({ touchedFiles: manyFiles(5000), prompt: hugePrompt }));

			const [stored] = storedRuns(runsPath);
			expect(stored.touchedFiles).toHaveLength(100);
			expect(stored.metadata?.touchedFilesTotal).toBe(5000);
			expect(stored.prompt!.length).toBeLessThan(4100);
			expect(stored.prompt).toContain('[truncated 46000 chars]');
			expect(listAgentRuns()[0]).toBeDefined();
		});

		it('leaves an entry within the bounds exactly as written', () => {
			upsertAgentRun(run({ touchedFiles: manyFiles(3), prompt: 'short' }));

			const [stored] = storedRuns(runsPath);
			expect(stored.touchedFiles).toEqual(manyFiles(3));
			expect(stored.prompt).toBe('short');
			expect(stored.metadata).toBeUndefined();
		});

		it('heals oversized entries already on disk in both files, then writes nothing', () => {
			const oversized = (id: string) =>
				run({ id, touchedFiles: manyFiles(2000), prompt: hugePrompt });
			mockFs.files.set(
				runsPath,
				JSON.stringify({ runs: [oversized('live-1'), run({ id: 'ok' })] })
			);
			mockFs.files.set(
				archivePath,
				JSON.stringify({ runs: [oversized('old-1'), oversized('old-2')] })
			);

			const first = compactAgentRunLedger();

			expect(first.compacted).toBe(3);
			expect(first.bytesAfter.live < first.bytesBefore.live).toBe(true);
			expect(first.bytesAfter.archive < first.bytesBefore.archive).toBe(true);
			for (const stored of [...storedRuns(runsPath), ...storedRuns(archivePath)]) {
				expect(stored.touchedFiles.length).toBeLessThanOrEqual(100);
			}
			expect(readAgentRuns().map((entry) => entry.id)).toEqual(['live-1', 'ok', 'old-1', 'old-2']);

			// A clipped prompt carries its marker past the cap; it must not count as
			// oversized again, or every launch would rewrite the ledger.
			vi.mocked(fs.writeFileSync).mockClear();
			expect(compactAgentRunLedger().compacted).toBe(0);
			expect(fs.writeFileSync).not.toHaveBeenCalled();
		});

		it('counts the list a later write puts in place of a clipped one', () => {
			upsertAgentRun(run({ touchedFiles: manyFiles(5000) }));
			const [clipped] = storedRuns(runsPath);
			expect(summarizeAgentRun(clipped).touchedFileCount).toBe(5000);

			// A later enrichment replaces the list; the old total must not stick.
			upsertAgentRun({ ...clipped, touchedFiles: manyFiles(300) });
			const [larger] = storedRuns(runsPath);
			expect(summarizeAgentRun(larger).touchedFileCount).toBe(300);
			upsertAgentRun({ ...larger, touchedFiles: manyFiles(7) });
			expect(summarizeAgentRun(storedRuns(runsPath)[0]).touchedFileCount).toBe(7);
		});
	});

	it('updateAgentRun atomically patches only target fields without erasing newer checks or reviews', () => {
		upsertAgentRun(
			run({
				id: 'run-merge',
				status: 'completed',
				checks: [{ name: 'independent-validation', status: 'passed' }],
				reviews: [],
			})
		);
		// Simulate concurrent validation/review writing fresh evidence before merge saves outcome
		upsertAgentRun(
			run({
				id: 'run-merge',
				status: 'completed',
				checks: [
					{ name: 'independent-validation', status: 'passed' },
					{ name: 'extra-check', status: 'passed' },
				],
				reviews: [
					{
						severity: 'high',
						category: 'independent-review',
						message: 'Late finding',
						status: 'open',
					},
				],
			})
		);
		const updated = updateAgentRun('run-merge', (latest) => ({
			...latest,
			updatedAt: 999,
			status: 'merged',
			merge: { status: 'merged', commit: 'a'.repeat(40) },
		}));
		expect(updated?.status).toBe('merged');
		expect(updated?.checks).toHaveLength(2);
		expect(updated?.reviews).toHaveLength(1);
		expect(updated?.reviews[0].message).toBe('Late finding');
		expect(getAgentRun('run-merge')?.merge?.commit).toBe('a'.repeat(40));
		expect(updateAgentRun('missing-run', (latest) => latest)).toBeUndefined();
	});

	it('rejects Pianola-managed run mutations inside the locked write when rejectPianolaManaged is set', () => {
		upsertAgentRun(
			run({
				id: 'captured-uuid-1',
				status: 'running',
				metadata: { pianola: { planId: 'plan-1', taskId: 'task-1' } },
			})
		);
		expect(() =>
			upsertAgentRun(run({ id: 'captured-uuid-1', status: 'completed' }), {
				rejectPianolaManaged: true,
			})
		).toThrow(/Pianola acceptance runs/i);
		expect(() =>
			appendAgentRunEvent(event({ runId: 'captured-uuid-1', status: 'completed' }), {
				rejectPianolaManaged: true,
			})
		).toThrow(/Pianola acceptance runs/i);
		expect(getAgentRun('captured-uuid-1')?.status).toBe('running');

		// A run with a stamped reviewedCommit is also protected even if it lacks metadata.pianola
		upsertAgentRun(
			run({
				id: 'stamped-uuid-2',
				status: 'completed',
				metadata: { reviewedCommit: 'b'.repeat(40) },
			})
		);
		expect(() =>
			upsertAgentRun(run({ id: 'stamped-uuid-2', status: 'failed' }), {
				rejectPianolaManaged: true,
			})
		).toThrow(/Pianola acceptance runs/i);
		expect(() =>
			appendAgentRunEvent(event({ runId: 'stamped-uuid-2', status: 'failed' }), {
				rejectPianolaManaged: true,
			})
		).toThrow(/Pianola acceptance runs/i);
		expect(getAgentRun('stamped-uuid-2')?.status).toBe('completed');
	});

	it('preserves terminal merged status when a late event with an older status is appended', () => {
		upsertAgentRun(
			run({
				id: 'run-already-merged',
				status: 'merged',
				updatedAt: 100,
				merge: { status: 'merged', commit: 'd'.repeat(40) },
			})
		);
		appendAgentRunEvent(
			event({ id: 'evt-late', runId: 'run-already-merged', status: 'completed', timestamp: 200 })
		);
		expect(getAgentRun('run-already-merged')?.status).toBe('merged');
		expect(getAgentRun('run-already-merged')?.merge?.status).toBe('merged');
	});
});
