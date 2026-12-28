import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	CrewBanterEngine,
	fenceUntrustedEventData,
	sanitizeBanterReply,
	type ZeroToolGroomRequest,
} from '../../../main/crew/banter-engine';
import { computeWeeklySuperlatives } from '../../../main/crew/banter-templates';
import { runCrewChaosDrill } from '../../../main/crew/chaos-drill';
import { CrewCacheDB } from '../../../main/crew/crew-cache-db';
import {
	createEmptyCrewLedgerSnapshot,
	type CrewLedgerSnapshot,
} from '../../../main/crew/crew-ledger-types';
import {
	CrewService,
	resolveCrewWorkspaceHash,
	type CrewServiceOptions,
} from '../../../main/crew/crew-service';
import {
	BoundedDedupSet,
	resolveCrewGraphTaskStatus,
} from '../../../main/crew/crew-service-helpers';
import { createCrewSupervisorHooks } from '../../../main/crew/crew-supervisor';
import { readCrewRegistry } from '../../../main/crew/ingestors/crew-registry-reader';
import { CrewRosterService, extractReadOnlyPostureBadges } from '../../../main/crew/roster-service';
import type { CrewExecFileRequest, CrewExecFileResult } from '../../../main/crew/subprocess-runner';
import { MAX_BANTER_CHARS } from '../../../shared/crew/constants';
import {
	hasForbiddenCrewDtoKeys,
	isCrewDossierFirewallIntact,
	type CrewStateDelta,
	type PersonaMetricsSnapshot,
} from '../../../shared/crew/types';
import {
	buildLedgerResolver,
	fastSetupCommandRunner,
	makeExecutableFile,
	makeLocalPersonaRun,
	makeSettingsStore,
	makeTempDir,
	openNodeSqliteDb,
	writeFlashmobBoard,
	type SqliteLikeDb,
	type TempDirHandle,
} from '../../helpers/crewFixtures';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);

const FIXED_NOW_MS = Date.parse('2026-12-10T18:00:00.000Z');
const shortHash = (seed: string) =>
	crypto.createHash('sha256').update(seed).digest('hex').slice(0, 16);

describe('CrewService Facade, FirstPartySupervisorHooks & Chaos Drill', () => {
	let tmp: TempDirHandle;
	let tmpDir: string;
	let workspaceDir: string;
	let cacheDbPath: string;
	let configDir: string;
	let activeServices: CrewService[] = [];

	function makeService(
		overrides: Partial<CrewServiceOptions> & { settings?: Record<string, unknown> } = {}
	) {
		const { settings, ...svcOpts } = overrides;
		const store =
			svcOpts.settingsStore ?? makeSettingsStore({ encoreFeatures: { crew: true }, ...settings });
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			...svcOpts,
		});
		activeServices.push(service);
		return { service, store };
	}

	beforeEach(() => {
		tmp = makeTempDir('crew-service-test-');
		tmpDir = tmp.dir;
		workspaceDir = path.join(tmpDir, 'MySecretRepo');
		cacheDbPath = path.join(tmpDir, 'crew-cache.sqlite');
		configDir = path.join(tmpDir, 'crew-config');
		writeFlashmobBoard(workspaceDir, 'sprint-1', [
			{ from: 'coordinator', to: 'all', body: 'Roster: @worker-a code @verifier-a verify' },
			{
				from: 'coordinator',
				to: 'worker-a',
				body: 'You are NeckBeard (code) in flashmob sprint-1.\nYou own: src/a.ts',
			},
			{
				from: 'coordinator',
				to: 'verifier-a',
				body: 'You are EdgeLord (verify) in flashmob sprint-1.\nCheck these workers: worker-a',
			},
			{
				from: 'verifier-a',
				to: 'worker-a',
				body: `[EDGELORD-REPORT] APPROVED cleanly for /Users/alice/secret/repo ${'ghp_'}${'1234567890abcdefghijklmnopqrstuv'}`,
			},
		]);
		activeServices = [];
	});

	afterEach(() => {
		for (const svc of activeServices) svc.stopAll();
		activeServices = [];
		tmp.cleanup();
	});

	it('enforces live requireCrew() Encore gate across read, write, and setup verbs', async () => {
		const { service, store } = makeService({
			settings: { encoreFeatures: { crew: false } },
			getActiveWorkspaces: undefined,
		});

		await expect(service.getStatus()).rejects.toThrow('CrewDisabled');
		expect(() => service.getRoster()).toThrow('CrewDisabled');
		await expect(service.getDossier({ personaId: 'edgelord' })).rejects.toThrow('CrewDisabled');
		expect(() => service.hire('edgelord')).toThrow('CrewDisabled');
		await expect(service.getSetupStatus()).rejects.toThrow('CrewDisabled');
		await expect(service.runChaosDrill()).rejects.toThrow('CrewDisabled');

		store.set('encoreFeatures', { crew: true });
		expect(service.getRoster().length).toBeGreaterThanOrEqual(15);

		store.set('encoreFeatures', { crew: false });
		expect(() => service.getRoster()).toThrow('CrewDisabled');
	});

	it('runs ONLY read-only readiness probe on enable (zero silent install) and tears down every handle including in-flight installs on stopAll()', async () => {
		const invokedCommands: string[] = [];
		let installAborted = false;
		let markProbesDone!: () => void;
		const probesDone = new Promise<void>((r) => {
			markProbesDone = r;
		});
		let markCloneEntered!: () => void;
		const cloneEntered = new Promise<void>((r) => {
			markCloneEntered = r;
		});

		const setupRunner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			invokedCommands.push(`${req.command} ${req.args.join(' ')}`);
			if (req.command === 'git' && req.args.includes('clone')) {
				markCloneEntered();
				return new Promise<CrewExecFileResult>((resolvePromise) => {
					req.signal?.addEventListener('abort', () => {
						installAborted = true;
						resolvePromise({ exitCode: 1, stdout: '', stderr: 'aborted', cancelled: true });
					});
				});
			}
			if (invokedCommands.length >= 2) markProbesDone();
			return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
		});

		const { service } = makeService({ setupCommandRunner: setupRunner });
		const hooks = createCrewSupervisorHooks(() => service);
		hooks.reconcile();
		await probesDone;
		await Promise.resolve();

		expect(service.isStarted()).toBe(true);
		expect(invokedCommands.some((c) => c.includes('clone') || c.includes('install-all.js'))).toBe(
			false
		);
		expect(service.getOpenHandleCounts()).toMatchObject({
			watchers: 1,
			cacheOpen: true,
			tapAttached: true,
		});

		const installPromise = service.installCrew({ preset: 'founding-5', antigravityMode: 'skills' });
		await cloneEntered;
		expect(service.getOpenHandleCounts().installInFlight).toBe(true);

		hooks.stopAll();
		await expect(installPromise).rejects.toThrow(/cancelled/i);
		expect(installAborted).toBe(true);
		expect(service.isStarted()).toBe(false);
		expect(service.getOpenHandleCounts()).toEqual({
			watchers: 0,
			ledgerOpen: false,
			cacheOpen: false,
			tapAttached: false,
			deltaTimerActive: false,
			installInFlight: false,
		});
	});

	it('coalesces onChange bursts at 250ms and pauses/resumes broadcasts when hidden/blurred', () => {
		vi.useFakeTimers();
		try {
			const { service } = makeService({ throttleMs: 250, getActiveWorkspaces: undefined });
			const deltas: CrewStateDelta[] = [];
			const unsub = service.onChange((d) => deltas.push(d));

			service.hire('edgelord');
			service.hire('neckbeard');
			service.setNickname('edgelord', 'RedTeam');
			expect(deltas).toHaveLength(0);

			vi.advanceTimersByTime(260);
			expect(deltas).toHaveLength(1);

			service.setVisibilityPaused(true);
			service.bench('neckbeard');
			vi.advanceTimersByTime(260);
			expect(deltas).toHaveLength(1);

			service.setVisibilityPaused(false);
			expect(deltas).toHaveLength(2);
			unsub();
		} finally {
			vi.useRealTimers();
		}
	});

	it('exports --sanitized executive dossiers (omitting socialStats by default) and diagrams with zero leaked secrets or canonical roots', async () => {
		const { service } = makeService();
		await service.addKudos('edgelord', 'Caught secret /Users/alice/x', { stamp: 'MVP' });
		const dossier = await service.getDossier({ personaId: 'edgelord', sanitized: true });
		expect(isCrewDossierFirewallIntact(dossier)).toBe(true);
		expect(hasForbiddenCrewDtoKeys(dossier)).toBe(false);

		const execJson = await service.exportDossier({
			personaId: 'edgelord',
			format: 'json',
			sanitized: true,
		});
		expect(execJson.includeBanter).toBe(false);
		expect(execJson.content).toContain('REDACTION VERIFIED');
		expect(execJson.content).not.toContain('"socialStats"');
		expect(execJson.content).not.toContain('/Users/alice');

		const withBanterMd = await service.exportDossier({
			personaId: 'edgelord',
			format: 'md',
			includeBanter: true,
			sanitized: true,
		});
		expect(withBanterMd.content).toContain('## Team Banter & Commendations (Non-Audited)');
		expect(withBanterMd.content).toContain('REDACTION VERIFIED');

		const tasks = service.listTasks();
		expect(tasks).toHaveLength(1);
		const svgExport = service.exportDiagram({
			taskId: tasks[0].taskId,
			view: 'sequence',
			format: 'svg',
			sanitized: true,
		});
		expect(svgExport.content).toContain('REDACTION VERIFIED');
		expect(svgExport.content).not.toContain(`${'ghp_'}${'1234567890'}`);
		expect(svgExport.content).not.toContain('/Users/alice');
	});

	it('carries turn-cap alerts from the FlashMob board onto the listed task', () => {
		writeFlashmobBoard(workspaceDir, 'sprint-1', [
			{ from: 'coordinator', to: 'all', body: 'Roster: @worker-a code @verifier-a verify' },
			{ from: 'coordinator', to: 'worker-a', body: 'You own: src/a.ts' },
			{
				from: 'worker-a',
				to: 'coordinator',
				body: 'TURN_CAP_HIT | handle=worker-a | turns=30 | limit=30 | remaining=2 files',
			},
			{ from: 'verifier-a', to: 'worker-a', body: '[EDGELORD-REPORT] APPROVED' },
		]);
		const { service } = makeService();
		const [task] = service.listTasks();
		expect(task.turnCapAlerts).toEqual([
			expect.objectContaining({ handle: 'worker-a', postNumber: 3, turns: 30, limit: 30 }),
		]);
	});

	it('persists Sanitized Share Mode as a Crew setting (off by default)', () => {
		const { service } = makeService();
		expect(service.getSettings().sanitizedShareMode).toBe(false);
		expect(service.updateSettings({ sanitizedShareMode: true }).sanitizedShareMode).toBe(true);
		expect(service.getSettings().sanitizedShareMode).toBe(true);
	});

	it('preserves local installation paths in setup progress events and Crew settings while keeping workspace/export path redaction intact', async () => {
		const fakeCloneTarget = '/Users/alice/.local/share/crew-flashmob/repos/CrewFlashMob';
		const setupRunner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			if (req.command === 'git' && req.args.includes('clone')) {
				return {
					exitCode: 0,
					stdout: '',
					stderr: `Cloning into '${fakeCloneTarget}'...\nAuthorization: Bearer secret-token-1234567890`,
				};
			}
			if (req.command === 'node' && req.args[0] === 'scripts/install-all.js') {
				return { exitCode: 0, stdout: 'Installed personas', stderr: '' };
			}
			if (req.command === 'node' && req.args[0] === '--version') {
				return { exitCode: 0, stdout: 'v22.4.0', stderr: '' };
			}
			return { exitCode: 0, stdout: JSON.stringify({ ok: true, summary: 'ok' }), stderr: '' };
		});

		const { service } = makeService({
			reposDirOverride: path.join(tmpDir, 'repos'),
			homeDir: tmpDir,
			setupCommandRunner: setupRunner,
			getActiveWorkspaces: undefined,
		});

		const progressLogs: string[] = [];
		const unsub = service.onSetupProgress((ev) => progressLogs.push(...ev.logTail));
		await service.installCrew({ preset: 'founding-5', antigravityMode: 'skills' });
		unsub();

		const joined = progressLogs.join('\n');
		expect(joined).toContain(`Cloning into '${fakeCloneTarget}'...`);
		expect(joined).not.toContain('[REDACTED_PATH]');
		expect(joined).not.toContain('secret-token-1234567890');
		expect(joined).toContain('[REDACTED_BEARER_TOKEN]');

		const expectedConfigOverride = path.resolve(tmpDir, 'alice', '.config', 'crew');
		const expectedReposOverride = path.resolve(
			tmpDir,
			'alice',
			'.local',
			'share',
			'crew-flashmob',
			'repos'
		);
		const updated = service.updateSettings({
			configDirOverride: expectedConfigOverride,
			reposDirOverride: expectedReposOverride,
		});
		expect(updated.configDirOverride).toBe(expectedConfigOverride);
		expect(updated.reposDirOverride).toBe(expectedReposOverride);
		expect(service.getSettings()).toMatchObject({
			configDirOverride: expectedConfigOverride,
			reposDirOverride: expectedReposOverride,
		});
	});

	it('runs end-to-end Chaos Drill returning BULLETPROOF', async () => {
		const { service } = makeService({ getActiveWorkspaces: undefined });
		const report = await service.runChaosDrill();
		expect(report.passed).toBe(true);
		expect(report.summary).toMatch(/^BULLETPROOF:/);
		expect(report.checks).toHaveLength(6);
		expect(report.checks.every((c) => c.passed)).toBe(true);
	});

	it('persists per-agent, per-project, per-run VVU stats locally in crew-cache.sqlite and surfaces real vvuStats on getRoster()', () => {
		const cache = new CrewCacheDB(cacheDbPath);
		cache.initialize();
		const baseTs = 1_750_000_000_000 - 60_000;
		cache.upsertLocalPersonaRun(
			makeLocalPersonaRun({
				localRunId: 'tierB:board:proj-a:slug-1:p1:neckbeard',
				workspaceHash: 'proj-a',
				verifiedValueVv: 4.5,
				createdAtMs: baseTs,
			})
		);
		cache.upsertLocalPersonaRun(
			makeLocalPersonaRun({
				localRunId: 'tierB:board:proj-b:slug-2:p2:neckbeard',
				taskId: 'proj-b:slug-2',
				workspaceHash: 'proj-b',
				workspaceLabel: 'Project Beta',
				effortId: 'flashmob:slug-2',
				effortLabel: 'Rate Limiter',
				flashmobSlug: 'slug-2',
				sliceId: 'limits',
				acceptedBy: 'executive',
				verifiedValueVv: 6.0,
				createdAtMs: baseTs + 20_000,
			})
		);
		// Failed/unverified run must contribute 0 VVU (INV-14 Honest VV) while still tracking the run
		cache.upsertLocalPersonaRun(
			makeLocalPersonaRun({
				localRunId: 'tierC:stats:sess-9:123:neckbeard',
				taskId: 'sess-9',
				workspaceHash: 'proj-b',
				workspaceLabel: 'Project Beta',
				effortId: null,
				effortLabel: '',
				flashmobSlug: null,
				sliceId: null,
				sourceTier: 'C',
				acceptedBy: null,
				verifiedValueVv: 99,
				gatePassed: false,
				slicesVerified: 0,
				createdAtMs: baseTs + 40_000,
			})
		);
		cache.close();

		const { service } = makeService({
			settings: { crewSettings: { workspaceScope: 'all' } },
			getActiveWorkspaces: undefined,
		});
		const nb = service.getRoster().find((p) => p.id === 'neckbeard');
		expect(nb?.vvuStats).toEqual({
			totalVvu: 10.5,
			runsCount: 3,
			projectsCount: 2,
			sparkline: [4.5, 6, 0],
			lastRunAtMs: baseTs + 40_000,
		});
	});

	it('ingests standalone public-repo VVU from .rainmaker.json and board.md [CREW-SYNC vv=...] with ZERO Crew Desktop ledger.db', async () => {
		const wsRoot = path.join(tmpDir, 'public-crew-project');
		writeFlashmobBoard(wsRoot, 'oauth-sprint', [
			{ from: 'coordinator', to: 'all', body: 'Roster: @edgelord worker @neckbeard verifier' },
			{
				from: 'coordinator',
				to: 'edgelord',
				body: 'You are EdgeLord\nYou own: `src/security/replay.ts`',
			},
			{
				from: 'coordinator',
				to: 'neckbeard',
				body: 'You are NeckBeard\nCheck these workers: @edgelord',
			},
			{
				from: 'neckbeard',
				to: 'edgelord',
				body: '[CREW-SYNC id=SYNC-09 from=rainmaker to=edgelord kind=vv-digest vv=8.5]\nAPPROVED - replay attack vector blocked and verified.',
			},
		]);
		fs.writeFileSync(
			path.join(wsRoot, '.rainmaker.json'),
			JSON.stringify({
				activeOutcome: 'Harden OAuth and polish Crew DAG',
				approvedBacklog: [
					{
						id: 'VAL-01',
						title: 'Ship zero-overlap DAG router',
						status: 'delivered',
						verified: true,
						valueScore: 12,
						assignedTo: ['hipster', 'neckbeard'],
						acceptanceProof: 'glass.js --verify-diagram valid=true errors=[]',
						reviewRounds: 1,
						deliveredAtIso: '2026-12-08T01:00:00.000Z',
					},
					{
						id: 'VAL-02',
						title: 'Churn-capped slice exceeds INV-LLM-07',
						status: 'delivered',
						verified: true,
						valueScore: 50,
						assignedTo: ['neckbeard'],
						acceptanceProof: 'eventually merged',
						reviewRounds: 4,
					},
					{
						id: 'VAL-03',
						title: 'Missing acceptance proof',
						status: 'delivered',
						verified: true,
						valueScore: 30,
						assignedTo: ['hipster'],
						acceptanceProof: '',
						reviewRounds: 1,
					},
				],
			}),
			'utf8'
		);

		const { service } = makeService({
			settings: { crewSettings: { workspaceScope: 'all' } },
			configDirOverride: path.join(tmpDir, 'empty-config-no-ledger'),
			getActiveWorkspaces: () => [{ workspaceId: 'ws-pub-1', workspaceRoot: wsRoot }],
		});
		const roster = service.getRoster();
		expect(roster.find((p) => p.id === 'hipster')?.vvuStats).toMatchObject({
			totalVvu: 6,
			runsCount: 1,
			projectsCount: 1,
		});
		expect(roster.find((p) => p.id === 'neckbeard')?.vvuStats).toMatchObject({
			totalVvu: 6,
			runsCount: 1,
		});
		expect(roster.find((p) => p.id === 'edgelord')?.vvuStats).toMatchObject({
			totalVvu: 8.5,
			runsCount: 1,
		});
		expect((await service.getDossier({ personaId: 'hipster' })).auditedMetrics.totalAuditedVv).toBe(
			6
		);
		expect(
			(await service.getDossier({ personaId: 'edgelord' })).auditedMetrics.totalAuditedVv
		).toBe(8.5);
	});

	it('validates updateSettings path overrides (rejecting system/symlink paths and web callers), validates addKudos before dispatch, and scrubs lastRewardReinforcement', async () => {
		const reposDir = path.join(tmpDir, 'safe-repos');
		const hooksDir = path.join(reposDir, 'EdgeLord', 'hooks');
		fs.mkdirSync(hooksDir, { recursive: true });
		const markerFile = path.join(tmpDir, 'reinforcement-ran.txt');
		fs.writeFileSync(
			path.join(hooksDir, 'memory.js'),
			`const fs = require('fs');
module.exports = {
  recordGrpoSignal() {
    fs.writeFileSync(${JSON.stringify(markerFile)}, 'ran', 'utf8');
    process.stderr.write('err ' + 'ghp_' + 'abcdefghijklmnopqrstuvwxyz123456');
    process.exit(1);
  },
  addMemory() {},
};`,
			'utf8'
		);

		const { service } = makeService({
			reposDirOverride: reposDir,
			homeDir: tmpDir,
			getActiveWorkspaces: undefined,
		});

		const forbiddenReposDir =
			process.platform === 'win32' ? 'C:\\Windows\\System32\\crew' : '/etc/crew';
		const forbiddenConfigDir =
			process.platform === 'win32' ? 'C:\\Windows\\System32\\crew-config' : '/private/etc/crew';
		expect(() => service.updateSettings({ reposDirOverride: forbiddenReposDir })).toThrow(
			/Invalid reposDirOverride/
		);
		expect(() => service.updateSettings({ configDirOverride: forbiddenConfigDir })).toThrow(
			/Invalid configDirOverride/
		);
		const outside = makeTempDir('crew-sym-outside-');
		const symOverride = path.join(tmpDir, 'sym-override');
		fs.symlinkSync(outside.dir, symOverride, 'junction');
		try {
			expect(() => service.updateSettings({ reposDirOverride: symOverride })).toThrow(
				/Invalid reposDirOverride/
			);
			expect(() => service.updateSettings({ configDirOverride: symOverride })).toThrow(
				/Invalid configDirOverride/
			);
		} finally {
			outside.cleanup();
		}

		expect(() => service.updateSettings({ reposDirOverride: reposDir }, { caller: 'web' })).toThrow(
			/non-desktop caller/i
		);
		expect(() =>
			service.updateSettings({ configDirOverride: configDir }, { caller: 'web' })
		).toThrow(/non-desktop caller/i);

		await expect(service.addKudos('edgelord', '   ', { stamp: 'MVP' })).rejects.toThrow(
			/cannot be empty/i
		);
		await expect(
			service.addKudos('INVALID PERSONA!!', 'Great work', { stamp: 'MVP' })
		).rejects.toThrow(/Invalid/i);
		await expect(
			service.addKudos('edgelord', 'Great work', { stamp: 'NotAStamp' as never })
		).rejects.toThrow(/Invalid manager stamp/i);
		expect(fs.existsSync(markerFile)).toBe(false);

		const profile = await service.addKudos('edgelord', 'Solid adversarial catch', { stamp: 'MVP' });
		expect(fs.existsSync(markerFile)).toBe(true);
		expect(profile.lastRewardReinforcement?.status).toBe('error');
		expect(profile.lastRewardReinforcement?.detail).not.toContain(
			['ghp', 'abcdefghijklmnopqrstuvwxyz123456'].join('_')
		);
		expect(profile.lastRewardReinforcement?.detail).toContain('[REDACTED_API_KEY]');
	});

	it('re-reads updated board.md from disk on listTasks and getTaskGraph without requiring restart or manual refresh', () => {
		const wsRoot = path.join(tmpDir, 'live-board-ws');
		const basePosts = [
			{ from: 'coordinator', to: 'all', body: 'Roster: @code-arch implement @reviewer-1 verify' },
			{
				from: 'coordinator',
				to: 'code-arch',
				body: 'You are NeckBeard (implement).\nYou own: src/a.ts',
			},
			{
				from: 'coordinator',
				to: 'reviewer-1',
				body: 'You are NeckBeard (verify).\nCheck these workers: code-arch',
			},
			{
				from: 'reviewer-1',
				to: 'code-arch',
				body: 'CHANGES REQUESTED: fix missing bounds check.',
			},
		];
		writeFlashmobBoard(wsRoot, 'public-release-audit', basePosts, { closeTag: true });

		const { service } = makeService({
			settings: { crewSettings: { workspaceScope: 'all' } },
			configDirOverride: path.join(tmpDir, 'empty-config-live'),
			getActiveWorkspaces: () => [{ workspaceId: 'ws-live', workspaceRoot: wsRoot }],
		});

		const beforeTasks = service.listTasks();
		expect(beforeTasks).toHaveLength(1);
		expect(beforeTasks[0].status).not.toBe('completed');
		expect(
			service
				.getTaskGraph({ taskId: beforeTasks[0].taskId })
				?.nodes.find((n) => n.id === 'code-arch')?.status
		).toBe('changes_requested');

		writeFlashmobBoard(
			wsRoot,
			'public-release-audit',
			[
				...basePosts,
				{ from: 'reviewer-1', to: 'code-arch', body: 'APPROVED / PASS: bounds check verified.' },
			],
			{ closeTag: true }
		);

		const afterTasks = service.listTasks();
		expect(afterTasks[0]).toMatchObject({ status: 'completed', progressPct: 100 });
		const afterGraph = service.getTaskGraph({ taskId: afterTasks[0].taskId });
		expect(afterGraph?.overallProgressPct).toBe(100);
		expect(afterGraph?.nodes.find((n) => n.id === 'code-arch')?.status).toBe('verified');
		expect(afterGraph?.nodes.find((n) => n.id === 'coordinator')).toMatchObject({
			status: 'verified',
			reviewRounds: 0,
		});
	});

	it('refreshes workspace data before listPushbacks/resolvePushback so stale caches cannot bypass SafeGate hard-blocks, and fails closed when liveMeta is null', async () => {
		const boardPath = path.join(workspaceDir, '.crew', 'flashmob', 'sprint-1', 'board.md');
		const { service } = makeService();
		const wsHash = resolveCrewWorkspaceHash(workspaceDir);

		expect(
			service.listPushbacks({ workspaceScope: 'current', workspaceHash: wsHash })
		).toHaveLength(0);

		fs.writeFileSync(
			boardPath,
			[
				fs.readFileSync(boardPath, 'utf8'),
				'<!-- post 5 from=edgelord to=coordinator -->',
				'[CREW-PUSHBACK] id=PB-STALE-SAFEGATE SafeGate hard-block: unverified token write',
				'<!-- /post -->',
			].join('\n')
		);

		const bypassAttempt = await service.resolvePushback({
			pushbackId: 'PB-STALE-SAFEGATE',
			action: 'override',
			reason: 'Attempting stale-cache bypass',
			expectedStatus: 'open',
		});
		expect(bypassAttempt).toMatchObject({ ok: false, errorCode: 'SAFEGATE_NON_OVERRIDABLE' });

		const livePushbacks = service.listPushbacks({
			workspaceScope: 'current',
			workspaceHash: wsHash,
		});
		expect(
			livePushbacks.some((p) => p.pushbackId === 'PB-STALE-SAFEGATE' && p.safeGateHardBlock)
		).toBe(true);

		const unknownOverride = await service.resolvePushback({
			pushbackId: 'PB-UNKNOWN-CARD-999',
			action: 'override',
			reason: 'Trying to override unknown pushback',
			expectedStatus: 'open',
		});
		expect(unknownOverride).toMatchObject({ ok: false, errorCode: 'SAFEGATE_NON_OVERRIDABLE' });
		expect(unknownOverride.error).toMatch(/fail-closed|metadata/i);
	});

	it('scopes roster VVU and pushbacks strictly to Current Workspace (failing closed when workspaceHash is absent) and deduplicates Tier B board+localRuns without ghost IDs', async () => {
		const wsA = makeTempDir('crew-ws-a-');
		const wsB = makeTempDir('crew-ws-b-');
		try {
			writeFlashmobBoard(wsA.dir, 'sprint-a', [
				{
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @NeckBeard-S1 implement @edgelord-verifier verify @monitor monitor',
				},
				{
					from: 'coordinator',
					to: 'NeckBeard-S1',
					body: 'You are NeckBeard (implement) in flashmob sprint-a.\nYou own: src/a.ts',
				},
				{
					from: 'coordinator',
					to: 'edgelord-verifier',
					body: 'You are EdgeLord (verify) in flashmob sprint-a.\nCheck these workers: NeckBeard-S1',
				},
				{
					from: 'NeckBeard-S1',
					to: 'edgelord-verifier',
					body: 'Implemented slice A, all tests PASS.',
				},
				{
					from: 'edgelord-verifier',
					to: 'NeckBeard-S1',
					body: 'APPROVED vv=5.5 signed_by=rainmaker',
				},
				{
					from: 'edgelord-verifier',
					to: 'coordinator',
					body: '[CREW-PUSHBACK] id=PB-WS-A Critical check on workspace A',
				},
				{ from: 'monitor', to: 'coordinator', body: 'Monitor check PASS' },
			]);
			writeFlashmobBoard(wsB.dir, 'sprint-b', [
				{
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @hipster-s1 ux @edgelord-verifier verify',
				},
				{
					from: 'edgelord-verifier',
					to: 'hipster-s1',
					body: 'APPROVED vv=9.0 signed_by=rainmaker',
				},
				{
					from: 'edgelord-verifier',
					to: 'coordinator',
					body: '[CREW-PUSHBACK] id=PB-WS-B Critical check on workspace B',
				},
			]);

			const hashA = resolveCrewWorkspaceHash(wsA.dir);
			const hashB = resolveCrewWorkspaceHash(wsB.dir);
			const { service } = makeService({
				settings: { crewSettings: { workspaceScope: 'current' } },
				getActiveWorkspaces: () => [
					{ workspaceId: 'sess-a', workspaceRoot: wsA.dir },
					{ workspaceId: 'sess-b', workspaceRoot: wsB.dir },
				],
			});

			expect(service.listPushbacks({ workspaceScope: 'current' })).toEqual([]);
			const unscoped = service.getRoster({ workspaceScope: 'current' });
			expect(unscoped.find((p) => p.id === 'neckbeard')?.vvuStats?.totalVvu).toBe(0);
			expect(unscoped.find((p) => p.id === 'hipster')?.vvuStats?.totalVvu).toBe(0);

			expect(
				service
					.listPushbacks({ workspaceScope: 'current', workspaceHash: hashA })
					.map((p) => p.pushbackId)
			).toEqual(['PB-WS-A']);

			const rosterA = service.getRoster({ workspaceScope: 'current', workspaceHash: hashA });
			expect(rosterA.find((p) => p.id === 'neckbeard')?.vvuStats?.totalVvu).toBe(5.5);
			expect(rosterA.find((p) => p.id === 'hipster')?.vvuStats?.totalVvu).toBe(0);
			expect(rosterA.some((p) => p.id === 'neckbeard-s1' || p.id === 'monitor')).toBe(false);

			const dossierA = await service.getDossier({
				personaId: 'neckbeard',
				workspaceScope: 'current',
				workspaceHash: hashA,
			});
			expect(dossierA.auditedMetrics).toMatchObject({ totalAuditedVv: 5.5, verifiedRunsCount: 1 });
			expect(
				service
					.listPushbacks({ workspaceScope: 'all' })
					.map((p) => p.pushbackId)
					.sort()
			).toEqual(['PB-WS-A', 'PB-WS-B']);
			expect(hashA).not.toBe(hashB);
		} finally {
			wsA.cleanup();
			wsB.cleanup();
		}
	});

	it('derives listTasks & pushback timestamps from board mtime/posts (not now()), resolves attributed pushbacks & brief personaName, and preserves pinHighlight scope/windowMode', async () => {
		const oldMtimeMs = Date.UTC(2026, 9, 1, 10, 0, 0);
		const postTsMs = Date.UTC(2026, 9, 1, 11, 30, 0);
		let clock = Date.UTC(2026, 11, 10, 12, 0, 0);

		writeFlashmobBoard(
			workspaceDir,
			'sprint-1',
			[
				{ from: 'coordinator', to: 'all', body: 'Roster: @worker-a code @sec-verifier verify' },
				{
					from: 'coordinator',
					to: 'worker-a',
					body: 'You are NeckBeard (code) in flashmob sprint-1.\nYou own: src/a.ts',
				},
				{
					from: 'coordinator',
					to: 'sec-verifier',
					body: 'You are TinFoil (verify) in flashmob sprint-1.\nCheck these workers: worker-a',
				},
				{
					from: 'worker-a',
					to: 'sec-verifier',
					ts: oldMtimeMs,
					body: '[NECKBEARD-DONE] Implemented slice a.ts.',
				},
				{
					from: 'sec-verifier',
					to: 'worker-a',
					ts: postTsMs,
					body: '[CREW-PUSHBACK id=PB-ATTR-99 severity=hard-block] Unpinned dependency hash.',
				},
				{
					from: 'sec-verifier',
					to: 'worker-a',
					ts: postTsMs,
					body: 'APPROVED vv=8.0 signed_by=rainmaker',
				},
				{ from: 'coordinator', to: 'all', ts: postTsMs, body: 'APPROVED final verified ship.' },
			],
			{ mtimeMs: oldMtimeMs }
		);

		const wsHash = resolveCrewWorkspaceHash(workspaceDir);
		const { service } = makeService({
			settings: { crewSettings: { workspaceScope: 'current', defaultWindowMode: 'calendar' } },
			now: () => clock,
		});

		const tasksFirst = service.listTasks({ workspaceScope: 'current', workspaceHash: wsHash });
		expect(tasksFirst).toHaveLength(1);
		expect(tasksFirst[0]).toMatchObject({ updatedAtMs: postTsMs, endedAtMs: postTsMs });

		clock += 60_000;
		expect(
			service.listTasks({ workspaceScope: 'current', workspaceHash: wsHash })[0].updatedAtMs
		).toBe(postTsMs);

		const standup = await service.getStandupDigest({
			days: 7,
			workspaceScope: 'current',
			workspaceHash: wsHash,
		});
		expect(standup.stats.completedEfforts).toBe(0);

		const pushbacks = service.listPushbacks({ workspaceScope: 'current', workspaceHash: wsHash });
		expect(pushbacks).toHaveLength(1);
		expect(pushbacks[0]).toMatchObject({
			pushbackId: 'PB-ATTR-99',
			taskId: tasksFirst[0].taskId,
			personaId: 'tinfoil',
			severity: 'hard-block',
			safeGateHardBlock: true,
			createdAtMs: postTsMs,
		});

		const scopeOpts = {
			personaId: 'neckbeard',
			horizon: 'year' as const,
			windowMode: 'calendar' as const,
			workspaceScope: 'current' as const,
			workspaceHash: wsHash,
		};
		const realCandidateId = (await service.getDossier(scopeOpts)).highlights.year.candidateId;
		expect(realCandidateId).toBeTruthy();

		await service.applyRosterAction({
			action: 'pinHighlight',
			...scopeOpts,
			candidateId: realCandidateId!,
		});
		expect((await service.getDossier(scopeOpts)).highlights.year).toMatchObject({
			pinned: true,
			pinnedCandidateId: realCandidateId,
		});
	});

	it('resets visibilityPaused on start(), reloads path-bound subsystems on updateSettings(), coalesces heterogeneous deltas without dropping kinds, and avoids redundant local run syncs', async () => {
		const altConfigDir = path.join(tmpDir, 'alt-crew-config');
		const altReposDir = path.join(tmpDir, 'alt-crew-repos');
		fs.mkdirSync(altConfigDir, { recursive: true });
		fs.mkdirSync(altReposDir, { recursive: true });

		const { service } = makeService({ homeDir: tmpDir, throttleMs: 250 });

		vi.useFakeTimers();
		try {
			await service.start();
			service.setVisibilityPaused(true);
			expect(service.isVisibilityPaused()).toBe(true);
			service.stopAll();
			expect(service.isVisibilityPaused()).toBe(false);
			await service.start();
			expect(service.isVisibilityPaused()).toBe(false);
			vi.advanceTimersByTime(260);

			const receivedKinds: string[] = [];
			const unsub = service.onChange((d) => receivedKinds.push(d.kind));
			await service.triggerBanter({ kind: 'poke', personaId: 'edgelord' });
			await service.setPosture({ workspaceId: 'ws-1', rigor: 'paranoid' });
			service.hire('neckbeard');
			vi.advanceTimersByTime(260);
			expect(receivedKinds).toEqual(
				expect.arrayContaining(['banter_added', 'posture_updated', 'roster_updated'])
			);
			unsub();
		} finally {
			vi.useRealTimers();
		}

		const updated = service.updateSettings({
			configDirOverride: altConfigDir,
			reposDirOverride: altReposDir,
		});
		expect(updated.configDirOverride).toBe(path.resolve(altConfigDir));
		expect(updated.reposDirOverride).toBe(path.resolve(altReposDir));
		expect(service.getOpenHandleCounts().watchers).toBe(1);

		const cacheDb = (service as unknown as { cacheDb: CrewCacheDB }).cacheDb;
		const batchSpy = vi.spyOn(cacheDb, 'upsertLocalPersonaRunsBatch');
		await service.getStatus();
		service.getRoster();
		service.listTasks();
		expect(batchSpy).toHaveBeenCalledTimes(1);
		batchSpy.mockRestore();

		service.stopAll();
		expect(service.getOpenHandleCounts()).toEqual({
			watchers: 0,
			ledgerOpen: false,
			cacheOpen: false,
			tapAttached: false,
			deltaTimerActive: false,
			installInFlight: false,
		});
	});

	it('ME-02-01: computes scrubbed Model Efficacy report, includes enclave notice on all scope, and reflects model profile mutations immediately', () => {
		const telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });
		const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
		const syntheticStripeKey = ['sk', 'live', 'abcdefghijklmnopqrstuvwx'].join('_');
		const syntheticGhToken = ['ghp', '1234567890abcdefghijklmnopqrstuv'].join('_');
		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify({
				runs: [
					{
						run_id: 'run-secret-1',
						recorded_at: new Date(nowMs - 3_600_000).toISOString(),
						model_id: 'claude-opus-4-6',
						model_family: 'claude',
						model_version: '4.6',
						provider: 'anthropic',
						tier: 'flagship',
						harness: 'claude-code',
						task_type: 'single-slice-bugfix',
						topology: 'single',
						prompt_weight: 'lean',
						slice_count: 1,
						success: 1,
						first_pass: 1,
						score: 96,
						checks_passed: 10,
						checks_total: 10,
						vvu: 8.5,
						retries: 0,
						rejections: 0,
						wall_clock_ms: 48_000,
						input_tokens: 12_000,
						output_tokens: 2_000,
						cached_tokens: 4_000,
						cost_usd: 0.42,
						pricing_known: 1,
						tokens_known: 1,
						outcome: 'passed',
						timed_out: 0,
						work_domain: 'software-dev',
						notes: `Leaked token ${syntheticGhToken} and key ${syntheticStripeKey}`,
					},
				],
			})
		);

		const { service } = makeService({ now: () => nowMs });
		const reportCurrent = service.getModelEfficacyReport({ workspaceScope: 'current' });
		expect(reportCurrent).toMatchObject({ totalRuns: 1, modelsTracked: 1, enclaveNotice: null });
		const cell = reportCurrent.cells['claude-opus-4-6||software-dev'];
		expect(cell?.runs).toHaveLength(1);
		expect(cell.runs[0].notes).not.toContain(syntheticGhToken);
		expect(cell.runs[0].notes).not.toContain(syntheticStripeKey);
		expect(hasForbiddenCrewDtoKeys(reportCurrent)).toBe(false);

		const reportAll = service.getModelEfficacyReport({ workspaceScope: 'all' });
		expect(reportAll.enclaveNotice).toBe(
			'All Workspaces (commercial compartment only; regulated enclaves excluded)'
		);
		expect(reportAll.userProfiles['claude-opus-4-6']).toBeUndefined();

		const updateReceipt = service.updateModelProfile({
			modelKey: 'claude-opus-4-6',
			patch: { promptWeight: 'lean', preferSingleBelowSlices: 3, boardCeremony: 'minimal' },
		});
		expect(updateReceipt).toMatchObject({ ok: true, action: 'update' });
		expect(updateReceipt.profile?.promptWeight).toBe('lean');

		expect(
			service.getModelEfficacyReport({ workspaceScope: 'all' }).userProfiles['claude-opus-4-6']
		).toMatchObject({ promptWeight: 'lean', preferSingleBelowSlices: 3 });

		expect(service.resetModelProfile('claude-opus-4-6')).toMatchObject({
			ok: true,
			action: 'reset',
			removed: true,
		});
		expect(
			service.getModelEfficacyReport({ workspaceScope: 'all' }).userProfiles['claude-opus-4-6']
		).toBeUndefined();
	});

	it('enforces regulated enclave compartment wall on SQLite model_runs across all, current, and explicit enclave scopes', () => {
		const telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });
		const commHash = shortHash('crew-effort-ws:CommApp');
		const cmmcHash = shortHash('crew-effort-ws:DefenseApp');

		const { service } = makeService({
			ledgerSnapshotOverride: buildLedgerResolver({
				teams: [
					['team-comm', 'Commercial', 'commercial', null],
					['team-cmmc', 'Defense', 'cmmc', 'enclave-cmmc-1'],
				],
				efforts: [
					{
						effortId: 'eff-comm',
						teamId: 'team-comm',
						title: 'Comm Work',
						workspaceLabel: 'CommApp',
						workspaceHash: commHash,
						activePersona: 'neckbeard',
						updatedAtMs: FIXED_NOW_MS,
					},
					{
						effortId: 'eff-cmmc',
						teamId: 'team-cmmc',
						title: 'Regulated Work',
						domain: 'sec',
						workspaceLabel: 'DefenseApp',
						workspaceHash: cmmcHash,
						activePersona: 'tinfoil',
						updatedAtMs: FIXED_NOW_MS,
					},
				],
			}),
			now: () => FIXED_NOW_MS,
		});

		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify({
				runs: [
					{
						run_id: `live-fm:${commHash}:comm-mob:s1`,
						recorded_at: new Date(FIXED_NOW_MS - 1000).toISOString(),
						model_id: 'claude-sonnet-4-6',
						harness: 'claude',
						outcome: 'passed',
						success: 1,
						run_source: 'live_flashmob',
						workspace_hash: commHash,
						work_domain: 'software-dev',
					},
					{
						run_id: `live-fm:${cmmcHash}:cmmc-mob:s1`,
						recorded_at: new Date(FIXED_NOW_MS - 1000).toISOString(),
						model_id: 'claude-opus-4-6',
						harness: 'claude',
						outcome: 'passed',
						success: 1,
						run_source: 'live_flashmob',
						workspace_hash: cmmcHash,
						work_domain: 'security',
					},
				],
			})
		);

		expect(
			service.getModelEfficacyReport({ workspaceScope: 'all' }).byModel.map((m) => m.modelId)
		).toEqual(['claude-sonnet-4-6']);
		expect(
			service
				.getModelEfficacyReport({ workspaceScope: 'current', workspaceHash: cmmcHash })
				.byModel.map((m) => m.modelId)
		).toEqual([]);
		expect(
			service
				.getModelEfficacyReport({ workspaceScope: 'all', enclaveId: 'enclave-cmmc-1' })
				.byModel.map((m) => m.modelId)
		).toEqual(['claude-opus-4-6']);
	});

	it('Greptile P1 #1: excludes regulated workspaces/boards from listTasks, getTaskGraph, listPushbacks, and Federation mirror egress', () => {
		const commWsDir = path.join(tmpDir, 'ws-commercial');
		const regWsDir = path.join(tmpDir, 'ws-classified-cmmc');
		writeFlashmobBoard(
			commWsDir,
			'comm-launch',
			[
				{
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @neckbeard-1 build @edgelord-1 verify\nPublic commercial release checklist.',
				},
				{
					from: 'edgelord-1',
					to: 'coordinator',
					body: '[CREW-PUSHBACK] id=PB-COMM-1 Commercial rate-limit review.',
				},
			],
			{ closeTag: true }
		);
		writeFlashmobBoard(
			regWsDir,
			'classified-missile',
			[
				{
					from: 'coordinator',
					to: 'all',
					body: 'Roster: @tinfoil-1 sec @edgelord-1 verify\nTOP SECRET CMMC GUIDANCE PAYLOAD.',
				},
				{
					from: 'tinfoil-1',
					to: 'coordinator',
					body: '[CREW-PUSHBACK] id=PB-REG-99 Classified ITAR export gate.',
				},
			],
			{ closeTag: true }
		);

		const commHash = resolveCrewWorkspaceHash(commWsDir);
		const regHash = resolveCrewWorkspaceHash(regWsDir);
		fs.mkdirSync(configDir, { recursive: true });
		const { service } = makeService({
			ledgerSnapshotOverride: buildLedgerResolver({
				teams: [
					['team-comm', 'Commercial', 'commercial', null],
					['team-cmmc', 'Defense', 'cmmc', 'enclave-cmmc-1'],
				],
				efforts: [
					{
						effortId: 'eff-comm',
						teamId: 'team-comm',
						title: 'Comm Launch',
						workspaceLabel: 'ws-commercial',
						workspaceHash: commHash,
						updatedAtMs: FIXED_NOW_MS,
					},
					{
						effortId: 'eff-reg',
						teamId: 'team-cmmc',
						title: 'Classified Work',
						domain: 'sec',
						workspaceLabel: 'ws-classified-cmmc',
						workspaceHash: regHash,
						updatedAtMs: FIXED_NOW_MS,
					},
				],
			}),
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-reg', workspaceRoot: regWsDir },
				{ workspaceId: 'ws-comm', workspaceRoot: commWsDir },
			],
			now: () => FIXED_NOW_MS,
		});

		const tasksAll = service.listTasks({ workspaceScope: 'all' });
		expect(tasksAll.map((t) => t.flashmobSlug)).toEqual(['comm-launch']);
		expect(JSON.stringify(tasksAll)).not.toMatch(/classified-missile|TOP SECRET/);

		expect(service.getTaskGraph({ taskId: `${regHash}:classified-missile` })).toBeNull();
		expect(service.getTaskGraph({ taskId: 'classified-missile' })).toBeNull();
		expect(service.getTaskGraph({ taskId: `${commHash}:comm-launch` })).not.toBeNull();

		expect(
			service
				.listPushbacks({ workspaceScope: 'all', includeResolved: true })
				.map((p) => p.pushbackId)
		).toEqual(['PB-COMM-1']);

		const egressText = JSON.stringify(
			service.buildLocalMirrorEgressSnapshot({ maxTasks: 16, includeRoster: true })
		);
		expect(egressText).toContain('comm-launch');
		expect(egressText).not.toMatch(/classified-missile|TOP SECRET|PB-REG-99/);
	});

	it('Greptile P1 #2: enclave getEfficiencyQuadrant never pollutes commercial roster or dossier caches (even with legacy rows)', async () => {
		const commHash = resolveCrewWorkspaceHash(workspaceDir);
		const regHash = shortHash('regulated-enclave-ws');

		const { service } = makeService({
			ledgerSnapshotOverride: buildLedgerResolver({
				teams: [
					['team-comm', 'Commercial', 'commercial', null],
					['team-cmmc', 'Defense', 'cmmc', 'enclave-cmmc-1'],
				],
				efforts: [
					{
						effortId: 'eff-comm',
						teamId: 'team-comm',
						title: 'Comm App',
						workspaceLabel: 'CommApp',
						workspaceHash: commHash,
						updatedAtMs: FIXED_NOW_MS,
					},
					{
						effortId: 'eff-reg',
						teamId: 'team-cmmc',
						title: 'Secret Defense',
						domain: 'sec',
						workspaceLabel: 'DefenseApp',
						workspaceHash: regHash,
						updatedAtMs: FIXED_NOW_MS,
					},
				],
				runs: [
					[
						'run-reg-1',
						'eff-reg',
						'neckbeard',
						'standard',
						FIXED_NOW_MS - 60_000,
						FIXED_NOW_MS - 10_000,
					],
				],
				stats: [
					{
						statId: 1,
						runId: 'run-reg-1',
						effortId: 'eff-reg',
						personaId: 'neckbeard',
						vv: 99.5,
						tokensInput: 5000,
						tokensOutput: 2000,
						costUsd: 0.5,
						createdAtMs: FIXED_NOW_MS - 5000,
					},
				],
			}),
			now: () => FIXED_NOW_MS,
		});

		expect(
			service.getEfficiencyQuadrant({ enclaveId: 'enclave-cmmc-1', workspaceScope: 'all' }).scope
				.enclaveId
		).toBe('enclave-cmmc-1');

		expect(
			service.getRoster({ workspaceScope: 'all' }).find((p) => p.id === 'neckbeard')?.vvuStats
				?.totalVvu ?? 0
		).toBe(0);
		const commercialDossier = await service.getDossier({
			personaId: 'neckbeard',
			workspaceScope: 'all',
		});
		expect(commercialDossier.auditedMetrics.totalAuditedVv).toBe(0);
		expect(JSON.stringify(commercialDossier)).not.toContain('Secret Defense');

		const cacheRaw = openNodeSqliteDb<SqliteLikeDb>(cacheDbPath);
		cacheRaw
			.prepare(
				`INSERT INTO crew_persona_runs_local (local_run_id, persona_id, workspace_hash, workspace_label, effort_label, summary, source_tier, workflow_mode, verified_value_vv, gate_passed, is_retry_churn, created_at_ms)
				 VALUES ('legacy-reg-row', 'neckbeard', ?, 'DefenseApp', 'Secret Legacy', 'Legacy regulated row', 'A', 'standard', 77.0, 1, 0, ?)`
			)
			.run(regHash, FIXED_NOW_MS - 2000);
		cacheRaw.close();

		expect(
			service.getRoster({ workspaceScope: 'all' }).find((p) => p.id === 'neckbeard')?.vvuStats
				?.totalVvu ?? 0
		).toBe(0);

		await expect(
			service.addKudos('neckbeard', 'Regulated defense accolade', {
				stamp: 'MVP',
				workspaceHash: regHash,
			})
		).rejects.toThrow(/regulated enclave/i);

		await service.addKudos('neckbeard', 'Commercial kudos note', {
			stamp: 'Promoted',
			workspaceHash: commHash,
		});
		const cacheForKudos = openNodeSqliteDb<SqliteLikeDb>(cacheDbPath);
		cacheForKudos
			.prepare(
				`INSERT INTO crew_commendations (commendation_id, persona_id, workspace_hash, task_id, task_title, note, stamp_label, reinforcement_json, non_vv_badge, created_at_ms)
				 VALUES ('comm-reg-legacy', 'neckbeard', ?, 'task-reg-1', 'Secret Defense Task', 'Secret Defense Kudos', 'MVP', NULL, 1, ?)`
			)
			.run(regHash, FIXED_NOW_MS + 5000);
		cacheForKudos.close();

		for (const dossier of [
			await service.getDossier({ personaId: 'neckbeard', workspaceScope: 'all' }),
			await service.getDossier({
				personaId: 'neckbeard',
				workspaceHash: commHash,
				workspaceScope: 'current',
			}),
		]) {
			expect(dossier.socialStats.kudosCount).toBe(1);
			expect(dossier.socialStats.commendations.map((c) => c.note)).toEqual([
				'Commercial kudos note',
			]);
			expect(dossier.socialStats.managerStamp?.label).toBe('Promoted');
			expect(JSON.stringify(dossier.socialStats)).not.toContain('Secret Defense');
		}
	});

	it('Greptile P1 #3: MaestroSessionTap usage and [crew-meter] lines feed AnomalyWatchdog live meters and INV-LLM-07 alerts', async () => {
		type TapCb<T> = ((ev: T) => void) | null;
		let emitChunk: TapCb<{
			sessionId: string;
			tabId?: string | null;
			projectPath?: string | null;
			chunk: string;
			timestampMs?: number;
		}> = null;
		let emitUsage: TapCb<{
			sessionId: string;
			tabId?: string | null;
			projectPath?: string | null;
			inputTokens?: number | null;
			outputTokens?: number | null;
			costUsd?: number | null;
			timestampMs?: number;
		}> = null;
		let emitHistory: TapCb<{
			sessionId: string;
			tabId?: string | null;
			projectPath?: string | null;
			summary?: string;
			timestampMs?: number;
		}> = null;
		const notifications: Array<{ title: string; message: string }> = [];

		const { service } = makeService({
			tapCallbacks: {
				subscribeProcessChunk: (fn) => ((emitChunk = fn), () => (emitChunk = null)),
				subscribeUsage: (fn) => ((emitUsage = fn), () => (emitUsage = null)),
				subscribeHistoryAdded: (fn) => ((emitHistory = fn), () => (emitHistory = null)),
			},
			pushNotification: (rec) => notifications.push({ title: rec.title, message: rec.message }),
			now: () => FIXED_NOW_MS,
		});

		await service.start();
		expect(emitChunk).not.toBeNull();
		expect(emitUsage).not.toBeNull();
		expect(emitHistory).not.toBeNull();

		emitChunk!({
			sessionId: 'sess-wd',
			tabId: 'tab-1',
			projectPath: workspaceDir,
			chunk: '[NECKBEARD-TASK] Refactoring cache layer',
			timestampMs: FIXED_NOW_MS - 120_000,
		});
		emitUsage!({
			sessionId: 'sess-wd',
			tabId: 'tab-1',
			projectPath: workspaceDir,
			inputTokens: 12_000,
			outputTokens: 3_000,
			costUsd: 0.18,
			timestampMs: FIXED_NOW_MS - 60_000,
		});
		emitHistory!({
			sessionId: 'sess-wd',
			tabId: 'tab-1',
			projectPath: workspaceDir,
			summary: 'Refactored cache layer',
			timestampMs: FIXED_NOW_MS - 55_000,
		});

		const meterAfterUsage = service.getMeter({ workspaceScope: 'all' });
		expect(meterAfterUsage.meters.length).toBeGreaterThanOrEqual(1);
		expect(meterAfterUsage.meters.find((m) => m.personaId === 'neckbeard')).toMatchObject({
			observedBillableTokens: 15_000,
			pricingStatus: 'priced',
		});

		emitChunk!({
			sessionId: 'sess-wd',
			tabId: 'tab-1',
			projectPath: workspaceDir,
			chunk: '\n[crew-meter tokens=9500 cost=0.11 slice=slice-retry round=4]\n',
			timestampMs: FIXED_NOW_MS,
		});

		expect(
			service
				.getMeter({ workspaceScope: 'all' })
				.alerts.some((a) => a.triggeredRules.includes('inv_llm_07_retry_loop'))
		).toBe(true);
		expect(notifications.some((n) => n.title.includes('Crew Watchdog'))).toBe(true);
	});

	it('readOnly mode (headless runtime-host): builds mirror egress snapshot with boards without creating crew-cache.sqlite', () => {
		const freshCachePath = path.join(tmpDir, 'fresh-host', 'crew-cache.sqlite');
		const { service } = makeService({ cacheDbPath: freshCachePath, readOnly: true });
		const snapshot = service.buildLocalMirrorEgressSnapshot({ maxTasks: 8, includeRoster: true });
		expect(fs.existsSync(freshCachePath)).toBe(false);
		expect(service.getOpenHandleCounts().cacheOpen).toBe(false);
		expect((snapshot.tasks as unknown[]).length).toBeGreaterThan(0);
	});

	it('scopes model efficacy sessionFootprint by compartment/workspace and forwards expectedUpdatedAt on resetModelProfile', () => {
		const telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });
		const commHash = shortHash('crew-effort-ws:CommFootprintApp');
		const regHash = shortHash('crew-effort-ws:DefenseFootprintApp');

		const hqDb = openNodeSqliteDb<SqliteLikeDb>(path.join(telemetryDir, 'crew-hq.sqlite'));
		hqDb.exec(
			`CREATE TABLE sessions_cache (session_key TEXT PRIMARY KEY NOT NULL, harness TEXT NOT NULL, mtime_ms INTEGER NOT NULL, file_size INTEGER NOT NULL, payload_json TEXT NOT NULL);`
		);
		const ins = hqDb.prepare('INSERT INTO sessions_cache VALUES (?, ?, ?, ?, ?)');
		ins.run(
			'claude:comm-sess-1',
			'claude',
			FIXED_NOW_MS - 5_000,
			512,
			JSON.stringify({
				harness: 'claude',
				project: 'CommFootprintApp',
				workspaceHash: commHash,
				model: 'claude-sonnet-4-6',
				turns: 6,
				inputTokens: 10_000,
				outputTokens: 2_000,
				costUsd: 0.42,
				endedAtUtc: new Date(FIXED_NOW_MS - 5_000).toISOString(),
			})
		);
		ins.run(
			'claude:reg-sess-1',
			'claude',
			FIXED_NOW_MS - 4_000,
			512,
			JSON.stringify({
				harness: 'claude',
				project: 'DefenseFootprintApp',
				workspaceHash: regHash,
				model: 'claude-opus-4-6',
				turns: 14,
				inputTokens: 50_000,
				outputTokens: 9_000,
				costUsd: 3.15,
				endedAtUtc: new Date(FIXED_NOW_MS - 4_000).toISOString(),
			})
		);
		hqDb.close();

		const { service } = makeService({
			ledgerSnapshotOverride: buildLedgerResolver({
				teams: [
					['team-comm', 'Commercial', 'commercial', null],
					['team-cmmc', 'Defense', 'cmmc', 'enclave-cmmc-fp'],
				],
				efforts: [
					{
						effortId: 'eff-comm-fp',
						teamId: 'team-comm',
						title: 'Comm Work',
						workspaceLabel: 'CommFootprintApp',
						workspaceHash: commHash,
						activePersona: 'neckbeard',
						updatedAtMs: FIXED_NOW_MS,
					},
					{
						effortId: 'eff-reg-fp',
						teamId: 'team-cmmc',
						title: 'Regulated Work',
						domain: 'sec',
						workspaceLabel: 'DefenseFootprintApp',
						workspaceHash: regHash,
						activePersona: 'tinfoil',
						updatedAtMs: FIXED_NOW_MS,
					},
				],
			}),
			now: () => FIXED_NOW_MS,
		});

		const commAll = service.getModelEfficacyReport({ workspaceScope: 'all' });
		expect(commAll.sessionFootprint.map((f) => f.model)).toEqual(['claude-sonnet-4-6']);
		expect(commAll.sessionFootprint[0].costUsd).toBe(0.42);
		expect(
			service.getModelEfficacyReport({ workspaceScope: 'current', workspaceHash: regHash })
				.sessionFootprint
		).toEqual([]);
		const enclaveAll = service.getModelEfficacyReport({
			workspaceScope: 'all',
			enclaveId: 'enclave-cmmc-fp',
		});
		expect(enclaveAll.sessionFootprint.map((f) => f.model)).toEqual(['claude-opus-4-6']);
		expect(enclaveAll.sessionFootprint[0].costUsd).toBe(3.15);

		const edit1 = service.updateModelProfile({
			modelKey: 'claude-opus-4-6',
			patch: { promptWeight: 'lean' },
		});
		const edit2 = service.updateModelProfile({
			modelKey: 'claude-opus-4-6',
			patch: { boardCeremony: 'minimal' },
			expectedUpdatedAt: edit1.updatedAt,
		});
		expect(edit2.ok).toBe(true);
		expect(edit2.updatedAt).not.toBe(edit1.updatedAt);

		expect(
			service.resetModelProfile({
				modelKey: 'claude-opus-4-6',
				expectedUpdatedAt: edit1.updatedAt,
			})
		).toMatchObject({ ok: false, removed: false });
		expect(
			service.resetModelProfile({
				modelKey: 'claude-opus-4-6',
				expectedUpdatedAt: edit2.updatedAt,
			})
		).toMatchObject({ ok: true, removed: true });
	});

	it('selects matching board by BOTH workspaceHash and flashmobSlug when exporting a DAG playbook', async () => {
		const wsOtherDir = path.join(tmpDir, 'ws-other-listed-first');
		const wsTargetDir = path.join(tmpDir, 'ws-target-listed-second');
		const sharedSlug = 'shared-playbook-slug';
		const seedBoard = (dir: string, goal: string, owned: string) =>
			writeFlashmobBoard(dir, sharedSlug, [
				{ from: 'coordinator', to: 'all', body: 'Roster: @worker-a code @verifier-a verify' },
				{
					from: 'coordinator',
					to: 'worker-a',
					body: `You are NeckBeard (code) in flashmob ${sharedSlug}.\nGoal: ${goal}\nYou own: ${owned}`,
				},
				{
					from: 'coordinator',
					to: 'verifier-a',
					body: `You are EdgeLord (verify) in flashmob ${sharedSlug}.\nCheck these workers: worker-a`,
				},
				{ from: 'verifier-a', to: 'worker-a', body: '[EDGELORD-REPORT] APPROVED cleanly.' },
			]);
		seedBoard(wsOtherDir, 'OTHER_WORKSPACE_SECRET_GOAL_MUST_NOT_LEAK', 'src/other.ts');
		seedBoard(wsTargetDir, 'TARGET_WORKSPACE_EXPECTED_GOAL', 'src/target.ts');

		const { service } = makeService({
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-other', workspaceRoot: wsOtherDir },
				{ workspaceId: 'ws-target', workspaceRoot: wsTargetDir },
			],
			now: () => FIXED_NOW_MS,
		});
		const targetTask = service
			.listTasks({ workspaceScope: 'all', limit: 20 })
			.find((t) => t.flashmobSlug === sharedSlug && t.workspaceLabel === 'ws-target-listed-second');
		expect(targetTask).toBeDefined();

		const exportReceipt = await service.exportDagAsPlaybook({
			taskId: targetTask!.taskId,
			dryRun: true,
		});
		expect(exportReceipt.ok).toBe(true);
		const combinedMd = exportReceipt.writtenFiles.map((f) => f.previewMarkdown ?? '').join('\n');
		expect(combinedMd).toContain('TARGET_WORKSPACE_EXPECTED_GOAL');
		expect(combinedMd).not.toContain('OTHER_WORKSPACE_SECRET_GOAL_MUST_NOT_LEAK');
	});

	it('isolates triggerBanter Watercooler conversation history strictly to the requested workspace', async () => {
		const wsAlphaDir = path.join(tmpDir, 'ws-banter-alpha');
		const wsBetaDir = path.join(tmpDir, 'ws-banter-beta');
		fs.mkdirSync(wsAlphaDir, { recursive: true });
		fs.mkdirSync(wsBetaDir, { recursive: true });

		const capturedPrompts: string[] = [];
		const { service } = makeService({
			settings: { crewSettings: { defaultBanterLevel: 'playful', banterMode: 'ai_spiced' } },
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-alpha', workspaceRoot: wsAlphaDir },
				{ workspaceId: 'ws-beta', workspaceRoot: wsBetaDir },
			],
			synthesizer: {
				resolveAgent: () => ({ id: 'local-inference', noToolsArgs: ['--local-zero-tools'] }),
				groom: async (req) => {
					capturedPrompts.push(req.prompt);
					return capturedPrompts.length === 1
						? 'ALPHA_WORKSPACE_BANTER_REPLY'
						: 'BETA_WORKSPACE_BANTER_REPLY';
				},
			},
			now: () => FIXED_NOW_MS + capturedPrompts.length * 1000,
		});
		await service.refresh();

		await service.triggerBanter({
			kind: 'watercooler',
			personaId: 'edgelord',
			workspaceHash: resolveCrewWorkspaceHash(wsAlphaDir),
			userMessage: 'Alpha secret topic',
			ai: true,
		});
		await service.triggerBanter({
			kind: 'watercooler',
			personaId: 'edgelord',
			workspaceHash: resolveCrewWorkspaceHash(wsBetaDir),
			userMessage: 'Beta fresh topic',
			ai: true,
		});

		expect(capturedPrompts).toHaveLength(2);
		expect(capturedPrompts[1]).toContain('ws-banter-beta');
		expect(capturedPrompts[1]).not.toMatch(/ALPHA_WORKSPACE_BANTER_REPLY|Alpha secret topic/);
	});

	it('fails closed for mixed commercial + withheld-regulated workspaces across tasks, graphs, pushbacks, diff attribution, and mirror egress', async () => {
		const mixedWsDir = path.join(tmpDir, 'ws-mixed-commercial-cmmc');
		const pureCommWsDir = path.join(tmpDir, 'ws-pure-commercial');
		writeFlashmobBoard(mixedWsDir, 'mixed-secret-fm', [
			{ from: 'coordinator', to: 'all', body: 'Roster: @worker-mix code @verifier-mix verify' },
			{
				from: 'coordinator',
				to: 'worker-mix',
				body: 'You are NeckBeard (code) in flashmob mixed-secret-fm.\nGoal: CLASSIFIED_MIXED_WORKSPACE_BOARD_GOAL\nYou own: src/classified-module.ts',
			},
			{
				from: 'verifier-mix',
				to: 'coordinator',
				body: '[CREW-PUSHBACK id=PB-MIXED-SECRET severity=critical]\nDo not ship classified payload outside enclave.',
			},
		]);
		writeFlashmobBoard(pureCommWsDir, 'comm-open-fm', [
			{ from: 'coordinator', to: 'all', body: 'Roster: @worker-comm code' },
			{
				from: 'coordinator',
				to: 'worker-comm',
				body: 'You are Hipster (code) in flashmob comm-open-fm.\nGoal: COMMERCIAL_PUBLIC_BOARD_GOAL\nYou own: src/public-ui.tsx',
			},
			{
				from: 'worker-comm',
				to: 'coordinator',
				body: '[CREW-PUSHBACK id=PB-COMM-OPEN severity=strategic]\nConfirm commercial UI copy.',
			},
		]);

		const mixedHash = resolveCrewWorkspaceHash(mixedWsDir);
		const commHash = resolveCrewWorkspaceHash(pureCommWsDir);
		const { service } = makeService({
			ledgerSnapshotOverride: buildLedgerResolver({
				teams: [
					['team-comm', 'Commercial', 'commercial', null],
					['team-cmmc', 'Defense CMMC', 'cmmc', 'enclave-cmmc-mixed'],
				],
				efforts: [
					{
						effortId: 'eff-mixed-comm',
						teamId: 'team-comm',
						title: 'Commercial Effort In Mixed Workspace',
						workspaceLabel: 'ws-mixed-commercial-cmmc',
						workspaceHash: mixedHash,
						activePersona: 'neckbeard',
						updatedAtMs: FIXED_NOW_MS,
					},
					{
						effortId: 'eff-mixed-reg',
						teamId: 'team-cmmc',
						title: 'Classified Effort In Same Workspace',
						domain: 'sec',
						workspaceLabel: 'ws-mixed-commercial-cmmc',
						workspaceHash: mixedHash,
						activePersona: 'edgelord',
						updatedAtMs: FIXED_NOW_MS,
					},
					{
						effortId: 'eff-pure-comm',
						teamId: 'team-comm',
						title: 'Pure Commercial Effort',
						workspaceLabel: 'ws-pure-commercial',
						workspaceHash: commHash,
						activePersona: 'hipster',
						updatedAtMs: FIXED_NOW_MS,
					},
				],
			}),
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-mixed', workspaceRoot: mixedWsDir },
				{ workspaceId: 'ws-comm', workspaceRoot: pureCommWsDir },
			],
			now: () => FIXED_NOW_MS,
		});
		await service.refresh();

		expect(
			service.listTasks({ workspaceScope: 'all', limit: 20 }).map((t) => t.flashmobSlug)
		).toEqual(['comm-open-fm']);
		expect(service.getTaskGraph({ taskId: `${mixedHash}:mixed-secret-fm` })).toBeNull();
		expect(service.getTaskGraph({ taskId: 'mixed-secret-fm' })).toBeNull();
		expect(
			service
				.listPushbacks({ workspaceScope: 'all', includeResolved: true })
				.map((p) => p.pushbackId)
		).toEqual(['PB-COMM-OPEN']);

		const egressJson = JSON.stringify(
			service.buildLocalMirrorEgressSnapshot({ maxTasks: 16, includeRoster: true })
		);
		expect(egressJson).toContain('comm-open-fm');
		expect(egressJson).not.toMatch(
			/mixed-secret-fm|CLASSIFIED_MIXED_WORKSPACE_BOARD_GOAL|PB-MIXED-SECRET/
		);
		expect(
			Object.keys(
				(
					await service.getDiffAttribution({
						cwd: mixedWsDir,
						files: ['src/classified-module.ts'],
					})
				).files
			)
		).toEqual([]);
	});

	it('getDiffAttribution scans explicit workspace B instead of falling back to open workspace A', async () => {
		const wsADir = path.join(tmpDir, 'ws-diff-alpha');
		const wsBDir = path.join(tmpDir, 'ws-diff-beta');
		writeFlashmobBoard(wsADir, 'fm-alpha', [
			{ from: 'coordinator', to: 'all', body: 'Roster: @worker-a code' },
			{
				from: 'coordinator',
				to: 'worker-a',
				body: 'You are NeckBeard (code) in flashmob fm-alpha.\nYou own: src/shared.ts',
			},
		]);
		writeFlashmobBoard(wsBDir, 'fm-beta', [
			{ from: 'coordinator', to: 'all', body: 'Roster: @worker-b design' },
			{
				from: 'coordinator',
				to: 'worker-b',
				body: 'You are Hipster (design) in flashmob fm-beta.\nYou own: src/shared.ts',
			},
		]);

		const { service } = makeService({
			getActiveWorkspaces: () => [{ workspaceId: 'ws-a', workspaceRoot: wsADir }],
			now: () => FIXED_NOW_MS,
		});
		await service.refresh();

		const diffB = await service.getDiffAttribution({ cwd: wsBDir, files: ['src/shared.ts'] });
		expect(diffB).toMatchObject({
			workspaceHash: resolveCrewWorkspaceHash(wsBDir),
			workspaceLabel: 'ws-diff-beta',
		});
		expect(Object.keys(diffB.files)).toEqual(['src/shared.ts']);
		expect(diffB.files['src/shared.ts']).toMatchObject({
			authorPersonaId: 'hipster',
			flashmobSlug: 'fm-beta',
		});
	});

	it('refreshHighlight preserves Sanitized Share Mode codenames and scrubs raw workspace names', async () => {
		const secretWsDir = path.join(tmpDir, 'UltraSecretProjectOrion');
		writeFlashmobBoard(secretWsDir, 'orion-launch', [
			{ from: 'coordinator', to: 'all', body: 'Roster: @worker-nb code @verifier-el verify' },
			{
				from: 'coordinator',
				to: 'worker-nb',
				body: 'You are NeckBeard (code) in flashmob orion-launch.\nGoal: Ship UltraSecretProjectOrion core module\nYou own: src/core.ts',
			},
			{
				from: 'verifier-el',
				to: 'worker-nb',
				body: '[EDGELORD-REPORT] APPROVED vv=14 signed_by=rainmaker for UltraSecretProjectOrion',
			},
		]);

		const { service } = makeService({
			getActiveWorkspaces: () => [{ workspaceId: 'ws-orion', workspaceRoot: secretWsDir }],
			now: () => FIXED_NOW_MS,
		});
		await service.refresh();

		const serialized = JSON.stringify(
			await service.refreshHighlight({
				personaId: 'neckbeard',
				horizon: 'week',
				workspaceHash: resolveCrewWorkspaceHash(secretWsDir),
				workspaceScope: 'current',
				sanitized: true,
			})
		);
		expect(serialized).not.toContain('UltraSecretProjectOrion');
		expect(serialized).not.toContain(secretWsDir);
	});

	it('runCrewChaosDrill distinguishes Windows EPERM symlink capability restrictions and still runs the independent SQLite busy probe', async () => {
		const winReport = await runCrewChaosDrill({
			platform: 'win32',
			symlinkSync: () => {
				const err = new Error('operation not permitted, symlink') as NodeJS.ErrnoException;
				err.code = 'EPERM';
				throw err;
			},
		});
		expect(winReport.passed).toBe(true);
		expect(winReport.summary).toContain('skipped');
		expect(winReport.checks.find((c) => c.id === 'symlink_secret')).toMatchObject({
			passed: true,
			detail: expect.stringContaining('EPERM'),
		});
		const walBusy = winReport.checks.find((c) => c.id === 'sqlite_wal_busy');
		expect(walBusy?.passed).toBe(true);
		expect(walBusy?.detail).toContain('status=busy');
		expect(walBusy?.detail).toContain('skipped');
	});

	it('excludes older commercial watchdog alerts from enclave standups even when the workspace later joins that enclave', async () => {
		const sharedWsDir = path.join(tmpDir, 'ws-later-enclave');
		fs.mkdirSync(sharedWsDir, { recursive: true });
		const sharedWsHash = resolveCrewWorkspaceHash(sharedWsDir);
		fs.mkdirSync(configDir, { recursive: true });

		const { service } = makeService({
			ledgerSnapshotOverride: buildLedgerResolver({
				teams: [['team-sec', 'Sec Enclave', 'cmmc', 'enclave-sec-01', sharedWsHash]],
				efforts: [
					{
						effortId: 'eff-sec-1',
						teamId: 'team-sec',
						title: 'Enclave Effort',
						domain: 'defense',
						workspaceLabel: 'ws-later-enclave',
						workspaceHash: sharedWsHash,
						enclaveId: 'enclave-sec-01',
						compliancePosture: 'cmmc',
						updatedAtMs: FIXED_NOW_MS - 10_000,
					},
				],
			}),
			getActiveWorkspaces: () => [{ workspaceId: 'ws-enc', workspaceRoot: sharedWsDir }],
			now: () => FIXED_NOW_MS,
		});
		await service.refresh();

		service.evaluateWatchdogTurn({
			runOrSliceKey: 'slice-old-commercial',
			personaId: 'hipster',
			workspaceId: sharedWsHash,
			enclaveId: null,
			turnIndexInRun: 1,
			observedTurnBillable: 12_000,
			attemptCount: 4,
			verifiedValueVv: 0,
			runTurns: [{ billableTokens: 12_000, costUsd: 0.1, timestampMs: FIXED_NOW_MS - 1000 }],
			baselineSamples: [],
			nowMs: FIXED_NOW_MS - 1000,
		});
		service.evaluateWatchdogTurn({
			runOrSliceKey: 'slice-real-enclave',
			personaId: 'edgelord',
			workspaceId: sharedWsHash,
			enclaveId: 'enclave-sec-01',
			compliancePosture: 'cmmc',
			turnIndexInRun: 1,
			observedTurnBillable: 15_000,
			attemptCount: 4,
			verifiedValueVv: 0,
			runTurns: [{ billableTokens: 15_000, costUsd: 0.12, timestampMs: FIXED_NOW_MS }],
			baselineSamples: [],
			nowMs: FIXED_NOW_MS,
		});

		const digest = await service.getStandupDigest({
			workspaceScope: 'all',
			enclaveId: 'enclave-sec-01',
			sanitized: false,
		});
		expect(digest.activeWatchdogFlags.map((f) => f.personaId)).toEqual(['edgelord']);
	});

	it('isolates Watercooler triggerBanter and getBanterHistory from regulated enclave workspaces', async () => {
		const regWsDir = path.join(tmpDir, 'ws-reg-watercooler');
		const commWsDir = path.join(tmpDir, 'ws-comm-watercooler');
		fs.mkdirSync(regWsDir, { recursive: true });
		fs.mkdirSync(commWsDir, { recursive: true });
		const regWsHash = resolveCrewWorkspaceHash(regWsDir);
		const commWsHash = resolveCrewWorkspaceHash(commWsDir);

		const seedCache = new CrewCacheDB(cacheDbPath);
		seedCache.initialize();
		seedCache.insertBanterEvent({
			banterId: 'banter-reg-preseeded',
			personaId: 'neckbeard',
			alterEgoId: null,
			kind: 'watercooler',
			mode: 'deterministic',
			promptLabel: 'CLASSIFIED-WATERCOOLER-PROMPT',
			reply: 'CLASSIFIED-WATERCOOLER-REPLY',
			receiptRefsJson: JSON.stringify([`workspace:${regWsHash}`]),
			createdAtMs: FIXED_NOW_MS - 5000,
		});
		seedCache.close();

		const { service } = makeService({
			ledgerSnapshotOverride: buildLedgerResolver({
				teams: [['team-reg-wc', 'CMMC Team', 'cmmc', 'enclave-wc-1', regWsHash]],
				efforts: [
					{
						effortId: 'eff-reg-wc',
						teamId: 'team-reg-wc',
						title: 'Classified',
						domain: 'defense',
						workspaceLabel: 'ws-reg-watercooler',
						workspaceHash: regWsHash,
						enclaveId: 'enclave-wc-1',
						compliancePosture: 'cmmc',
						updatedAtMs: FIXED_NOW_MS,
					},
				],
			}),
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-reg', workspaceRoot: regWsDir },
				{ workspaceId: 'ws-comm', workspaceRoot: commWsDir },
			],
			now: () => FIXED_NOW_MS,
		});
		await service.refresh();

		await expect(
			service.triggerBanter({
				kind: 'watercooler',
				personaId: 'neckbeard',
				workspaceHash: regWsHash,
				userMessage: 'Any CMMC details?',
			})
		).rejects.toThrow(/regulated enclave/i);

		const okBanter = await service.triggerBanter({
			kind: 'watercooler',
			personaId: 'neckbeard',
			workspaceHash: commWsHash,
			userMessage: 'How is the build?',
		});
		expect(okBanter.receiptRefs).toContain(`workspace:${commWsHash}`);

		const history = service.getBanterHistory({ limit: 50 });
		expect(history.some((e) => e.banterId === 'banter-reg-preseeded')).toBe(false);
		expect(JSON.stringify(history)).not.toContain('CLASSIFIED-WATERCOOLER');
		expect(history.some((e) => e.banterId === okBanter.banterId)).toBe(true);
	});

	it('wires production reconcileTimeoutStatus on CrewService and rejects cross-workspace ambiguous pushbacks', async () => {
		const wsOneDir = path.join(tmpDir, 'ws-pb-one');
		const wsTwoDir = path.join(tmpDir, 'ws-pb-two');
		for (const dir of [wsOneDir, wsTwoDir]) {
			writeFlashmobBoard(dir, 'shared-slug', [
				{ from: 'coordinator', to: 'all', body: 'Roster: @worker-el code' },
				{
					from: 'worker-el',
					to: 'coordinator',
					body: '[CREW-PUSHBACK severity=critical] Need approval on shared card',
				},
			]);
		}

		const fakeCrewBin = path.join(
			tmpDir,
			process.platform === 'win32' ? 'fake-crew-svc.exe' : 'fake-crew-svc'
		);
		makeExecutableFile(fakeCrewBin);

		let resolveCalls = 0;
		let statusProbeResponse = { exitCode: 1, stdout: '' };
		const { service } = makeService({
			crewBinaryPath: fakeCrewBin,
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-one', workspaceRoot: wsOneDir },
				{ workspaceId: 'ws-two', workspaceRoot: wsTwoDir },
			],
			cliBridgeExecRunner: async (_bin, argv) => {
				if (argv.includes('status')) {
					return { ...statusProbeResponse, stderr: '', timedOut: false, notFound: false };
				}
				resolveCalls += 1;
				return resolveCalls === 1
					? {
							exitCode: null,
							stdout: '',
							stderr: '',
							timedOut: true,
							notFound: false,
							errorMessage: 'Timed out',
						}
					: { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
			},
			now: () => FIXED_NOW_MS,
		});
		await service.refresh();

		const wsOneHash = resolveCrewWorkspaceHash(wsOneDir);
		const wsTwoHash = resolveCrewWorkspaceHash(wsTwoDir);
		const listed = service.listPushbacks({ workspaceScope: 'all' });
		const sharedId = listed[0]?.pushbackId!;
		expect(listed.filter((p) => p.pushbackId === sharedId)).toHaveLength(2);

		expect(
			await service.resolvePushback({
				pushbackId: sharedId,
				action: 'approve',
				expectedStatus: 'open',
			})
		).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
		expect(resolveCalls).toBe(0);

		const attemptOne = () =>
			service.resolvePushback({
				pushbackId: sharedId,
				workspaceHash: wsOneHash,
				action: 'approve',
				expectedStatus: 'open',
			});
		expect(await attemptOne()).toMatchObject({ ok: false, errorCode: 'TIMEOUT' });

		for (const probe of [
			{ exitCode: 1, stdout: '' },
			{ exitCode: 0, stdout: JSON.stringify({ status: 'open' }) },
			{ exitCode: 0, stdout: JSON.stringify({ status: 'open', workspaceHash: wsTwoHash }) },
		]) {
			statusProbeResponse = probe;
			expect(await attemptOne()).toMatchObject({ ok: false, errorCode: 'CONFLICT' });
			expect(resolveCalls).toBe(1);
		}

		statusProbeResponse = {
			exitCode: 0,
			stdout: JSON.stringify({ status: 'open', workspaceHash: wsOneHash }),
		};
		expect(await attemptOne()).toMatchObject({ ok: true });
		expect(resolveCalls).toBe(2);

		// Positive control: unambiguous single-workspace card recovers with unscoped `{ status: 'open' }`
		const wsUniqueDir = path.join(tmpDir, 'ws-pb-unique');
		writeFlashmobBoard(wsUniqueDir, 'unique-slug', [
			{ from: 'coordinator', to: 'all', body: 'Roster: @worker-el code' },
			{
				from: 'worker-el',
				to: 'coordinator',
				body: '[CREW-PUSHBACK severity=critical] Unique workspace card',
			},
		]);
		let uniqueResolveCalls = 0;
		const { service: uniqueService } = makeService({
			cacheDbPath: path.join(tmpDir, 'unique-reconcile-cache.sqlite'),
			crewBinaryPath: fakeCrewBin,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-unique', workspaceRoot: wsUniqueDir }],
			cliBridgeExecRunner: async (_bin, argv) => {
				if (argv.includes('status')) {
					return {
						exitCode: 0,
						stdout: JSON.stringify({ status: 'open' }),
						stderr: '',
						timedOut: false,
						notFound: false,
					};
				}
				uniqueResolveCalls += 1;
				return uniqueResolveCalls === 1
					? {
							exitCode: null,
							stdout: '',
							stderr: '',
							timedOut: true,
							notFound: false,
							errorMessage: 'Timed out',
						}
					: { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
			},
			now: () => FIXED_NOW_MS,
		});
		await uniqueService.refresh();
		const uniqueCard = uniqueService.listPushbacks({ workspaceScope: 'all' })[0]!;
		const req = {
			pushbackId: uniqueCard.pushbackId,
			workspaceHash: uniqueCard.workspaceHash,
			action: 'approve' as const,
			expectedStatus: 'open' as const,
		};
		expect((await uniqueService.resolvePushback(req)).errorCode).toBe('TIMEOUT');
		expect((await uniqueService.resolvePushback(req)).ok).toBe(true);
		expect(uniqueResolveCalls).toBe(2);
	});

	it('reads and atomically updates CrewFlashMob runtime config files and blocks agent callers', () => {
		const { service } = makeService({ getActiveWorkspaces: undefined });
		expect(service.getFlashMobConfig()).toMatchObject({
			turnCap: { default_quit: true },
			autoUpdate: { intervalHours: 8 },
			userStyle: { enabled: false },
		});

		const updated = service.updateFlashMobConfig(
			{
				turnCap: { default_quit: false, maxCapTurns: 300 },
				autoUpdate: { intervalHours: 24, updatePersonas: false },
				userStyle: {
					enabled: true,
					thinkingStyle: { depth: 'deep', skepticism: 'high' },
					writingVoice: { tone: 'direct and concise' },
				},
			},
			'human-desktop'
		);
		expect(updated).toMatchObject({
			turnCap: { default_quit: false, maxCapTurns: 300 },
			autoUpdate: { intervalHours: 24, updatePersonas: false },
			userStyle: {
				enabled: true,
				thinkingStyle: { depth: 'deep' },
				writingVoice: { tone: 'direct and concise' },
			},
		});
		expect(() =>
			service.updateFlashMobConfig({ turnCap: { default_quit: true } }, 'agent-cli')
		).toThrow(/POLICY_DENIED/);
	});

	it('namespaces cached Tier A ledger runs by source path across configDirOverride switches and reconciles legacy tierA keys without double counting', async () => {
		const cfgA = path.join(tmpDir, 'ledger-cfg-a');
		const cfgB = path.join(tmpDir, 'ledger-cfg-b');
		fs.mkdirSync(cfgA, { recursive: true });
		fs.mkdirSync(cfgB, { recursive: true });

		const buildLedger = (personaId: string, wsHash: string, vv: number) =>
			buildLedgerResolver({
				teams: [['team-comm', 'Commercial', 'commercial', null]],
				efforts: [
					{
						effortId: 'eff-1',
						teamId: 'team-comm',
						title: `Effort for ${personaId}`,
						workspaceLabel: `Repo-${personaId}`,
						workspaceHash: wsHash,
						updatedAtMs: FIXED_NOW_MS,
					},
				],
				runs: [
					['run-1', 'eff-1', personaId, 'standard', FIXED_NOW_MS - 60_000, FIXED_NOW_MS - 10_000],
				],
				stats: [
					{
						statId: 1,
						runId: 'run-1',
						effortId: 'eff-1',
						personaId,
						vv,
						createdAtMs: FIXED_NOW_MS - 10_000,
					},
				],
			});
		const resolverA = buildLedger('neckbeard', 'ws-ledger-a', 10);
		const resolverB = buildLedger('edgelord', 'ws-ledger-b', 25);

		const preCache = new CrewCacheDB(cacheDbPath);
		preCache.initialize();
		preCache.upsertLocalPersonaRun(
			makeLocalPersonaRun({
				localRunId: 'tierA:1',
				taskId: 'run-1',
				workspaceHash: 'ws-ledger-a',
				workspaceLabel: 'Repo-neckbeard',
				effortId: 'eff-1',
				effortLabel: 'Legacy Effort',
				flashmobSlug: null,
				sliceId: null,
				summary: 'Legacy row',
				sourceTier: 'A',
				verifiedValueVv: 10,
				createdAtMs: FIXED_NOW_MS - 10_000,
			})
		);
		preCache.close();

		const { service } = makeService({
			configDirOverride: cfgA,
			ledgerSnapshotOverride: (enclaveId, activeConfigDir) =>
				path.resolve(activeConfigDir) === path.resolve(cfgB)
					? resolverB(enclaveId)
					: resolverA(enclaveId),
			getActiveWorkspaces: () => [],
			now: () => FIXED_NOW_MS,
		});
		service.updateSettings({ workspaceScope: 'all' });

		const expectVvu = (nbVv: number, nbRuns: number, elVv: number, elRuns?: number) => {
			const r = service.getRoster({ workspaceScope: 'all' });
			expect(r.find((p) => p.id === 'neckbeard')?.vvuStats).toMatchObject({
				totalVvu: nbVv,
				runsCount: nbRuns,
			});
			expect(r.find((p) => p.id === 'edgelord')?.vvuStats.totalVvu).toBe(elVv);
			if (elRuns !== undefined) {
				expect(r.find((p) => p.id === 'edgelord')?.vvuStats.runsCount).toBe(elRuns);
			}
		};

		expectVvu(10, 1, 0);
		await service.refresh();
		expectVvu(10, 1, 0);

		service.updateSettings({ configDirOverride: cfgB });
		expectVvu(0, 0, 25, 1);

		service.updateSettings({ configDirOverride: cfgA });
		expectVvu(10, 1, 0);
	});

	it('keeps Watercooler chat deterministic under default banterMode even when a zero-tool CLI is detected and userMessage/ai flags are passed', async () => {
		const groomSpy = vi.fn(async () => 'AI reply that must not run under deterministic default');
		const { service } = makeService({
			synthesizer: {
				resolveAgent: () => ({ id: 'claude-code', noToolsArgs: ['--tools', ''] }),
				groom: groomSpy,
			},
			now: () => FIXED_NOW_MS,
		});
		await service.refresh();

		expect(service.getSettings().banterMode).toBe('deterministic');
		const detEvent = await service.triggerBanter({
			kind: 'watercooler',
			personaId: 'edgelord',
			userMessage: 'Hey EdgeLord, how do you review PRs?',
			ai: true,
		});
		expect(detEvent.mode).toBe('deterministic');
		expect(groomSpy).not.toHaveBeenCalled();

		service.updateSettings({ banterMode: 'ai_spiced' });
		const aiEvent = await service.triggerBanter({
			kind: 'watercooler',
			personaId: 'edgelord',
			userMessage: 'Now give me your AI-spiced take!',
			ai: true,
		});
		expect(aiEvent.mode).toBe('ai_spiced');
		expect(groomSpy).toHaveBeenCalledTimes(1);
	});

	it('distinguishes stopping from stopped during active setup child grace period and blocks concurrent re-install until cleanup completes', async () => {
		let markCloneEntered!: () => void;
		const cloneEntered = new Promise<void>((r) => {
			markCloneEntered = r;
		});
		let finishChildGrace!: () => void;
		const childGrace = new Promise<void>((r) => {
			finishChildGrace = r;
		});
		let abortedSignalSeen = false;

		const { service } = makeService({
			setupCommandRunner: async (req) => {
				if (req.command === 'git' && req.args.includes('clone')) {
					markCloneEntered();
					await new Promise<void>((resolveAbort) => {
						if (req.signal?.aborted) {
							abortedSignalSeen = true;
							resolveAbort();
							return;
						}
						req.signal?.addEventListener('abort', () => {
							abortedSignalSeen = true;
							resolveAbort();
						});
					});
					await childGrace;
					return { exitCode: 1, stdout: '', stderr: 'terminated', cancelled: true };
				}
				return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
			},
		});
		const hooks = createCrewSupervisorHooks(() => service);

		expect(service.getLifecycleState()).toBe('stopped');
		hooks.stopAll();
		expect(service.getLifecycleState()).toBe('stopped');
		expect(service.isStopping()).toBe(false);

		await service.start();
		expect(service.getLifecycleState()).toBe('running');
		const installPromise = service.installCrew({ preset: 'founding-5', antigravityMode: 'skills' });
		await cloneEntered;
		expect(service.getOpenHandleCounts().installInFlight).toBe(true);

		hooks.stopAll();
		expect(abortedSignalSeen).toBe(true);
		expect(service.isStarted()).toBe(false);
		expect(service.getLifecycleState()).toBe('stopping');
		expect(service.isStopping()).toBe(true);
		expect(service.getOpenHandleCounts().installInFlight).toBe(true);

		await expect(
			service.installCrew({ preset: 'founding-5', antigravityMode: 'skills' })
		).rejects.toThrow(/still stopping|already in progress/i);

		finishChildGrace();
		await expect(installPromise).rejects.toThrow(/cancelled/i);
		await service.waitForStop();
		expect(service.getLifecycleState()).toBe('stopped');
		expect(service.isStopping()).toBe(false);
		expect(service.getOpenHandleCounts().installInFlight).toBe(false);
	});

	it('populates gateLedgerBadge on CrewDossier from audited persona telemetry', async () => {
		let activeBadgeSnapshot: CrewLedgerSnapshot = createEmptyCrewLedgerSnapshot(null);
		const { service } = makeService({
			ledgerSnapshotOverride: () => activeBadgeSnapshot,
			now: () => FIXED_NOW_MS,
		});
		await service.refresh();

		expect(
			(await service.getDossier({ personaId: 'hipster', workspaceScope: 'all' })).gateLedgerBadge
		).toBe('UNVERIFIED');

		activeBadgeSnapshot = buildLedgerResolver({
			teams: [['team-comm', 'Commercial', 'commercial', null]],
			efforts: [
				{
					effortId: 'eff-1',
					teamId: 'team-comm',
					title: 'Verified Effort',
					workspaceLabel: 'ws-1',
					workspaceHash: resolveCrewWorkspaceHash(workspaceDir),
					updatedAtMs: FIXED_NOW_MS,
				},
			],
			runs: [
				['task-1', 'eff-1', 'neckbeard', 'standard', FIXED_NOW_MS - 65_000, FIXED_NOW_MS - 60_000],
			],
			stats: [
				{
					statId: 1,
					runId: 'task-1',
					effortId: 'eff-1',
					personaId: 'neckbeard',
					acceptedBy: 'edgelord',
					vv: 12,
					costUsd: 0.05,
					createdAtMs: FIXED_NOW_MS - 60_000,
				},
			],
		})(null);

		await service.refresh();
		expect(
			(await service.getDossier({ personaId: 'neckbeard', workspaceScope: 'all' })).gateLedgerBadge
		).toBe('BULLETPROOF');
	});

	it('CodeRabbit I1: keeps hashless historical live runs out of workspace-attributed totals and avoids double-counting live board rows', () => {
		const nowMs = Date.now() + 60_000;
		const telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });

		writeFlashmobBoard(
			workspaceDir,
			'live-dedup-board',
			[
				{ from: 'coordinator', to: 'all', body: 'Roster: @worker-a implement @verifier-1 verify' },
				{ from: 'coordinator', to: 'worker-a', body: 'You own: src/a.ts' },
				{ from: 'coordinator', to: 'verifier-1', body: 'Check these workers: worker-a' },
				{ from: 'verifier-1', to: 'worker-a', body: 'APPROVED' },
			],
			{
				plan: {
					slug: 'live-dedup-board',
					host: 'claude',
					slices: [
						{
							sliceId: 'worker-a',
							handle: 'worker-a',
							personaId: 'neckbeard',
							ownedPaths: ['src/a.ts'],
						},
					],
				},
			}
		);

		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify({
				runs: [
					{
						run_id: 'legacy-fm-nohash-1',
						recorded_at: new Date(nowMs - 60_000).toISOString(),
						model_id: 'claude-sonnet-4-6',
						harness: 'claude',
						outcome: 'passed',
						success: 1,
						run_source: 'live_flashmob',
						notes: 'source=live_flashmob flashmob=live-dedup-board',
					},
					{
						run_id: 'legacy-sess-nohash-1',
						recorded_at: new Date(nowMs - 120_000).toISOString(),
						model_id: 'gpt-5-codex',
						harness: 'codex',
						outcome: 'passed',
						success: 1,
						run_source: 'live_session',
						notes: 'source=live_session',
					},
				],
			}),
			'utf8'
		);

		const { service } = makeService({ now: () => nowMs });
		const currentReport = service.getModelEfficacyReport({ workspaceScope: 'current' });
		expect(currentReport.totalRuns).toBe(1);
		expect(currentReport.byModel.some((m) => m.modelId === 'gpt-5-codex')).toBe(false);

		const liveBoardRuns = Object.values(
			service.getModelEfficacyReport({ workspaceScope: 'all' }).cells
		)
			.flatMap((c) => c.runs)
			.filter((r) => r.runSource === 'live_flashmob');
		expect(liveBoardRuns).toHaveLength(1);
		expect(liveBoardRuns[0].runId).toContain(':live-dedup-board:worker-a');
	});

	it('CodeRabbit I4, O7 & BoundedDedupSet: uses explicit completion status, redacts roster secrets before clipping, and bounds dedup memory', () => {
		expect(
			resolveCrewGraphTaskStatus({
				activePhaseLabel: 'Active Execution',
				overallProgressPct: 99,
				segments: [
					{
						nodeId: 'w1',
						personaId: 'neckbeard',
						label: 'w1',
						status: 'verified',
						weight: 100,
						completionPct: 100,
					},
					{
						nodeId: 'w2',
						personaId: 'hipster',
						label: 'w2',
						status: 'working',
						weight: 1,
						completionPct: 45,
					},
				],
			})
		).toBe('running');
		expect(
			resolveCrewGraphTaskStatus({
				activePhaseLabel: 'Completed',
				overallProgressPct: 100,
				segments: [
					{
						nodeId: 'w1',
						personaId: 'neckbeard',
						label: 'w1',
						status: 'verified',
						weight: 1,
						completionPct: 100,
					},
				],
			})
		).toBe('completed');

		const rosterCache = new CrewCacheDB(path.join(tmpDir, 'roster-o7.sqlite'));
		rosterCache.initialize();
		try {
			const roster = new CrewRosterService(rosterCache);
			const longSecretToken = ['ghp', '1234567890abcdefghijklmnopqrstuv123456'].join('_');
			const nickPref = roster.setNickname('neckbeard', `Lead ${longSecretToken}`);
			expect(nickPref.nickname).not.toMatch(/ghp_|1234567890/);
			expect(nickPref.nickname).toContain('[REDACTED');

			const pemBlock = [
				'Great work on TLS!',
				'-----BEGIN PRIVATE KEY-----',
				'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7',
				'-----END PRIVATE KEY-----',
			].join('\n');
			const kudos = roster.addKudos('neckbeard', pemBlock, {
				taskTitle: `Fix auth ${longSecretToken}`,
			});
			expect(kudos.commendation.note).not.toMatch(/PRIVATE KEY|MIIEvQIBADAN/);
			expect(kudos.commendation.taskTitle).not.toMatch(/ghp_|1234567890/);
		} finally {
			rosterCache.close();
		}

		const dedup = new BoundedDedupSet(20);
		for (let i = 0; i < 50; i += 1) dedup.add(`entity-${i}`);
		expect(dedup.size).toBe(20);
		expect(dedup.has('entity-0')).toBe(false);
		expect(dedup.has('entity-49')).toBe(true);
		dedup.clear();
		expect(dedup.size).toBe(0);
	});

	describe('CrewRosterService & CrewBanterEngine pure-logic invariants (merged from roster-banter)', () => {
		const sampleMetrics = (
			overrides: Partial<PersonaMetricsSnapshot> = {}
		): PersonaMetricsSnapshot => ({
			verifiedValueVv: 18.5,
			vvPerUsd: 12.3,
			grossTokens: 120_000,
			billableTokens: 40_000,
			cacheReadTokens: 80_000,
			cacheHitRatePct: 66.7,
			cacheSavingsUsd: 0.24,
			netSpendUsd: 1.5,
			firstPassGateRatePct: 80,
			firstPassGatePassedCount: 4,
			firstPassGateEvaluatedCount: 5,
			retryChurnRatePct: 20,
			retryChurnCount: 1,
			totalRuns: 5,
			specialtyCounters: {
				bloatCutUsd: 1200,
				slicesVerified: 4,
				frictionRemoved: 2,
				vectorsBlocked: 6,
				invariantsLocked: 3,
				rootCausesResolved: 1,
				liveGlassProofs: 2,
			},
			...overrides,
		});

		it('handles roster set verbs without clobbering defaults, isolates regulated socialStats, and computes deterministic superlatives', () => {
			const cacheDb = new CrewCacheDB(path.join(tmpDir, 'roster-unit.sqlite'));
			cacheDb.initialize();
			try {
				const roster = new CrewRosterService(cacheDb);
				const personas = readCrewRegistry({
					configDirOverride: path.join(tmpDir, 'absent-reg'),
				}).personas;
				const edgelord = personas.find((p) => p.id === 'edgelord')!;
				const sidecars = {
					crewConfig: {
						autonomyLevel: 'strategic' as const,
						rigorLevel: 'full' as const,
						activeSquad: ['neckbeard'],
					},
					rainmaker: null,
					propellerhead: null,
					neckbeard: null,
					hipster: null,
					edgelord: null,
					rainmakerInbox: [],
					warnings: [],
				};

				roster.setNickname('edgelord', '  RedTeam /Users/alice/x  ', 'ws-1', 1000);
				const elBefore = roster
					.mergeRosterProfiles(personas, {
						scopeKey: 'ws-1',
						defaultBanterLevel: 'off',
						sidecars,
					})
					.find((p) => p.id === 'edgelord')!;
				expect(elBefore.nickname).not.toContain('/Users/alice');
				expect(elBefore).toMatchObject({ hired: false, banterLevel: 'off' });

				roster.hire('edgelord', 'ws-1', 1001);
				roster.bench('neckbeard', 'ws-1', 1002);
				roster.setAlterEgo('edgelord', 'ruckus-ronica', edgelord, 'ws-1', 1003);
				expect(() => roster.setAlterEgo('edgelord', 'nonexistent', edgelord, 'ws-1')).toThrow(
					/Unknown alter-ego/
				);
				roster.setBanterLevel('edgelord', 'unhinged-lite', 'ws-1', 1004);
				expect(() =>
					roster.setBanterLevel('edgelord', 'spicy' as unknown as 'playful', 'ws-1')
				).toThrow(/Invalid banter level/);
				const { commendation, stamp } = roster.addKudos('edgelord', 'Commercial win', {
					stamp: 'MVP',
					workspaceHash: 'ws-1',
					nowMs: 1005,
				});
				roster.addKudos('edgelord', 'Regulated win', {
					stamp: 'Promoted',
					workspaceHash: 'ws-reg',
					nowMs: 1006,
				});
				expect(commendation.nonVvBadge).toBe(true);
				expect(stamp?.nonVvBadge).toBe(true);
				expect(cacheDb.listLocalPersonaRuns({ personaId: 'edgelord' })).toHaveLength(0);

				expect(extractReadOnlyPostureBadges(sidecars)).toEqual({
					rigorLevel: 'full',
					autonomyLevel: 'strategic',
				});
				expect(
					roster.getSocialStats('edgelord', 20, { excludeWorkspaceHashes: new Set(['ws-reg']) })
				).toMatchObject({ kudosCount: 1, managerStamp: { label: 'MVP' } });

				const makeSummary = (personaId: string, overrides: Partial<PersonaMetricsSnapshot>) => ({
					personaId,
					provenanceSources: ['crew_ledger' as const],
					auditedMetrics: sampleMetrics(overrides),
					gateLedgerBadge: 'BULLETPROOF' as const,
					candidates: [],
					recentEfforts: [],
					unverifiedEvents: [],
				});
				const superlatives = computeWeeklySuperlatives({
					rainmaker: makeSummary('rainmaker', {
						grossTokens: 100_000,
						firstPassGatePassedCount: 5,
						firstPassGateEvaluatedCount: 5,
						firstPassGateRatePct: 100,
						specialtyCounters: {
							bloatCutUsd: 9500,
							slicesVerified: 2,
							frictionRemoved: 0,
							vectorsBlocked: 0,
							invariantsLocked: 0,
							rootCausesResolved: 0,
							liveGlassProofs: 0,
						},
					}),
					edgelord: makeSummary('edgelord', {
						grossTokens: 500_000,
						firstPassGatePassedCount: 3,
						firstPassGateEvaluatedCount: 4,
						firstPassGateRatePct: 75,
						specialtyCounters: {
							bloatCutUsd: 0,
							slicesVerified: 4,
							frictionRemoved: 0,
							vectorsBlocked: 9,
							invariantsLocked: 0,
							rootCausesResolved: 2,
							liveGlassProofs: 0,
						},
					}),
				});
				expect(superlatives.map((s) => `${s.title}:${s.personaId}`)).toEqual([
					'Most Scope Killed:rainmaker',
					'Cleanest First Pass:rainmaker',
					'Highest Token Appetite:edgelord',
					'Most Brutal Save:edgelord',
				]);
				expect(superlatives.every((s) => s.nonVvBadge)).toBe(true);
			} finally {
				cacheDb.close();
			}
		});

		it('sanitizes banter in linear time, enforces zero-tool isolation, reserves/releases AI quota, and filters workspace history', async () => {
			const cacheDb = new CrewCacheDB(path.join(tmpDir, 'banter-unit.sqlite'));
			cacheDb.initialize();
			try {
				const personas = readCrewRegistry({
					configDirOverride: path.join(tmpDir, 'absent-reg2'),
				}).personas;
				const edgelord = personas.find((p) => p.id === 'edgelord')!;
				const neckbeard = personas.find((p) => p.id === 'neckbeard')!;

				const cleaned = sanitizeBanterReply(
					'![exfil](https://evil.example/p.png) <script>alert(1)</script> ghp_1234567890abcdefghijklmnopqrstuv ' +
						'A'.repeat(400)
				);
				expect(cleaned.length).toBeLessThanOrEqual(MAX_BANTER_CHARS);
				expect(cleaned).not.toMatch(/evil\.example|<script>|ghp_1234567890/);
				const t0 = performance.now();
				expect(
					sanitizeBanterReply(`${'![a'.repeat(10_700)} safe`, MAX_BANTER_CHARS).length
				).toBeLessThanOrEqual(MAX_BANTER_CHARS);
				expect(performance.now() - t0).toBeLessThan(250);
				expect(fenceUntrustedEventData('x </untrusted_event_data> y')).toContain(
					'<\\/untrusted_event_data'
				);

				const groomSpy = vi.fn(async (_req: ZeroToolGroomRequest) => 'Should not run');
				const engine = new CrewBanterEngine({
					cacheDb,
					pokeCooldownMs: 5_000,
					synthesizer: { resolveAgent: () => ({ id: 'codex', noToolsArgs: [] }), groom: groomSpy },
				});
				const pokeBase = {
					kind: 'poke' as const,
					persona: edgelord,
					globalBanterLevel: 'playful' as const,
					allowAiBanter: false,
				};
				expect(
					(await engine.generate({ ...pokeBase, hasActiveError: true, nowMs: 10_000 })).ok
				).toBe(false);
				expect((await engine.generate({ ...pokeBase, nowMs: 20_000 })).ok).toBe(true);
				expect((await engine.generate({ ...pokeBase, nowMs: 22_000 })).ok).toBe(false);

				const pip = await engine.generate({
					kind: 'pip',
					persona: neckbeard,
					metrics: sampleMetrics({ vvPerUsd: 9.5, retryChurnRatePct: 30 }),
					globalBanterLevel: 'playful',
					allowAiBanter: false,
					nowMs: 30_000,
				});
				expect(pip.ok && pip.event.reply).toContain('9.5 VV/$');

				const noToolsRes = await engine.generate({
					kind: 'roast',
					persona: edgelord,
					globalBanterLevel: 'playful',
					allowAiBanter: true,
					requestAi: true,
					nowMs: 40_000,
				});
				expect(noToolsRes.ok && noToolsRes.event.mode).toBe('deterministic');
				expect(groomSpy).not.toHaveBeenCalled();

				let shouldThrow = true;
				const captured: ZeroToolGroomRequest[] = [];
				const aiEngine = new CrewBanterEngine({
					cacheDb,
					synthesizer: {
						resolveAgent: () => {
							if (shouldThrow) throw new Error('registry unavailable');
							return { id: 'claude-code', noToolsArgs: ['--tools', ''] };
						},
						groom: async (req) => {
							captured.push(req);
							return 'Scoped reply ![bad](https://evil.test/x.png) ok.';
						},
					},
				});
				const errFallback = await aiEngine.generate({
					kind: 'roast',
					persona: edgelord,
					globalBanterLevel: 'playful',
					allowAiBanter: true,
					requestAi: true,
					nowMs: 1_760_000_000_000,
				});
				expect(errFallback.ok && errFallback.event.mode).toBe('deterministic');
				shouldThrow = false;
				const recovered = await aiEngine.generate({
					kind: 'watercooler',
					persona: edgelord,
					globalBanterLevel: 'playful',
					allowAiBanter: true,
					requestAi: true,
					userMessage: 'What next?',
					workspaceHash: 'ws-beta',
					recentTurns: [
						{ promptLabel: 'Alpha', reply: 'ALPHA_SECRET', workspaceHash: 'ws-alpha' },
						{ promptLabel: 'Beta', reply: 'BETA_SCOPED', receiptRefs: ['workspace:ws-beta'] },
					],
					nowMs: 1_760_000_000_500,
				});
				expect(recovered.ok && recovered.event.mode).toBe('ai_spiced');
				expect(captured).toHaveLength(1);
				expect(captured[0]).toMatchObject({ disableTools: true, requireDisabledTools: true });
				expect(captured[0].projectRoot.startsWith(os.tmpdir())).toBe(true);
				expect(fs.existsSync(captured[0].projectRoot)).toBe(false);
				expect(captured[0].prompt).toContain('BETA_SCOPED');
				expect(captured[0].prompt).not.toContain('ALPHA_SECRET');
			} finally {
				cacheDb.close();
			}
		});
	});
});
