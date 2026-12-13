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
import {
	CREW_REGULATED_COMPLIANCE_POSTURES,
	isRegulatedEnclaveValues,
	MAX_BANTER_CHARS,
} from '../../../shared/crew/constants';
import { runCrewChaosDrill } from '../../../main/crew/chaos-drill';
import { CrewCacheDB } from '../../../main/crew/crew-cache-db';
import {
	createEmptyCrewLedgerSnapshot,
	type CrewLedgerEffortRow,
	type CrewLedgerPersonaStatRow,
	type CrewLedgerRunRow,
	type CrewLedgerSnapshot,
	type CrewLedgerTeamRow,
} from '../../../main/crew/crew-ledger-types';
import {
	CrewService,
	resolveCrewWorkspaceHash,
	type CrewSettingsStore,
} from '../../../main/crew/crew-service';
import {
	BoundedDedupSet,
	resolveCrewGraphTaskStatus,
} from '../../../main/crew/crew-service-helpers';
import { createCrewSupervisorHooks } from '../../../main/crew/crew-supervisor';
import { readCrewRegistry } from '../../../main/crew/ingestors/crew-registry-reader';
import { CrewRosterService, extractReadOnlyPostureBadges } from '../../../main/crew/roster-service';
import type { CrewExecFileRequest, CrewExecFileResult } from '../../../main/crew/subprocess-runner';
import {
	hasForbiddenCrewDtoKeys,
	isCrewDossierFirewallIntact,
	type CrewStateDelta,
	type PersonaMetricsSnapshot,
} from '../../../shared/crew/types';
import { makeSettingsStore, openNodeSqliteDb, type SqliteLikeDb } from '../../helpers/crewFixtures';

vi.mock('better-sqlite3', async () =>
	(await import('../../helpers/crewFixtures')).crewSqliteBetterSqlite3Mock()
);

function makeMemorySettingsStore(initial: Record<string, unknown> = {}): CrewSettingsStore {
	return makeSettingsStore(initial);
}

const fastSetupCommandRunner = async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
	if (req.command === 'git') return { exitCode: 0, stdout: 'git version 2.43.0\n', stderr: '' };
	if (req.command === 'node') return { exitCode: 0, stdout: 'v22.11.0\n', stderr: '' };
	return { exitCode: 1, stdout: '', stderr: 'not installed' };
};

interface SimpleLedgerSeed {
	teams?: Array<[string, string, string, string | null, string?]>;
	efforts?: Array<{
		effortId: string;
		teamId: string | null;
		title: string;
		domain?: string;
		workspaceLabel: string;
		workspaceHash: string;
		enclaveId?: string | null;
		compliancePosture?: string | null;
		activePersona?: string | null;
		updatedAtMs: number;
	}>;
	runs?: Array<[string, string, string, string, number, number]>;
	stats?: Array<{
		statId: number;
		runId: string | null;
		effortId: string;
		personaId: string;
		workflowMode?: string;
		acceptedBy?: string | null;
		gatePassed?: number;
		isRetryChurn?: number;
		vv: number;
		tokensInput?: number;
		tokensOutput?: number;
		tokensCacheRead?: number;
		tokensCacheWrite?: number;
		costUsd?: number;
		createdAtMs: number;
	}>;
}

function buildServiceLedgerResolver(
	data: SimpleLedgerSeed
): (requestedEnclaveId: string | null) => CrewLedgerSnapshot {
	const teamMetaById = new Map<
		string,
		{
			row: CrewLedgerTeamRow;
			wsHash: string | null;
		}
	>();
	for (const [teamId, displayName, posture, enclaveId, wsHash] of data.teams ?? []) {
		const isRegulated =
			isRegulatedEnclaveValues(posture, enclaveId, { posturePresent: true }) ||
			CREW_REGULATED_COMPLIANCE_POSTURES.has(posture.toLowerCase());
		teamMetaById.set(teamId, {
			row: {
				teamId,
				displayName,
				compliancePosture: posture,
				enclaveId,
				isRegulated,
				memberPersonaIds: [],
			},
			wsHash: wsHash ?? null,
		});
	}

	return (requestedEnclaveId: string | null): CrewLedgerSnapshot => {
		const normalizedEnclave = requestedEnclaveId?.trim() || null;
		const teams: CrewLedgerTeamRow[] = [];
		const efforts: CrewLedgerEffortRow[] = [];
		const allowedEffortIds = new Set<string>();
		const withheldHashes = new Set<string>();
		let withheldCount = 0;

		for (const { row, wsHash } of teamMetaById.values()) {
			const matchesCompartment =
				normalizedEnclave === null ? !row.isRegulated : row.enclaveId === normalizedEnclave;
			if (matchesCompartment) {
				teams.push(row);
			} else if (normalizedEnclave === null && row.isRegulated && wsHash) {
				withheldHashes.add(wsHash);
			}
		}

		for (const e of data.efforts ?? []) {
			const team = e.teamId ? teamMetaById.get(e.teamId)?.row : undefined;
			const effEnclave = e.enclaveId ?? team?.enclaveId ?? null;
			const effPosture = e.compliancePosture ?? team?.compliancePosture ?? 'commercial';
			const isRegulated =
				(team?.isRegulated ?? false) ||
				isRegulatedEnclaveValues(effPosture, effEnclave, { posturePresent: true });

			const matchesCompartment =
				normalizedEnclave === null ? !isRegulated : effEnclave === normalizedEnclave;
			if (!matchesCompartment) {
				if (normalizedEnclave === null && isRegulated) {
					withheldCount += 1;
					if (e.workspaceHash) withheldHashes.add(e.workspaceHash);
				}
				continue;
			}
			allowedEffortIds.add(e.effortId);
			efforts.push({
				effortId: e.effortId,
				title: e.title,
				domain: e.domain ?? 'dev',
				status: 'active',
				northStar: 'ship',
				workspaceLabel: e.workspaceLabel,
				workspaceHash: e.workspaceHash,
				workspaceHashResolved: Boolean(e.workspaceHash),
				budgetCapUsd: null,
				spentUsd: null,
				tokensInput: 0,
				tokensOutput: 0,
				tokensCacheRead: 0,
				cacheSavingsUsd: null,
				verifiedValueVv: 0,
				activePersona: e.activePersona ?? null,
				activeHarness: 'claude',
				latestReleaseVersion: null,
				latestReleaseVerdict: null,
				teamId: e.teamId,
				enclaveId: effEnclave,
				createdAtMs: e.updatedAtMs - 60_000,
				updatedAtMs: e.updatedAtMs,
			});
		}

		const runs: CrewLedgerRunRow[] = [];
		for (const [runId, effortId, personaId, mode, startMs, endMs] of data.runs ?? []) {
			if (!allowedEffortIds.has(effortId)) continue;
			runs.push({
				runId,
				effortId,
				personaId,
				harnessType: 'claude',
				harnessSessionRef: null,
				sliceId: null,
				status: 'completed',
				startedAtMs: startMs,
				endedAtMs: endMs,
				exitCode: 0,
				workflowMode: mode === 'fast' ? 'fast' : 'standard',
			});
		}

		const personaRunStats: CrewLedgerPersonaStatRow[] = [];
		for (const s of data.stats ?? []) {
			if (!allowedEffortIds.has(s.effortId)) continue;
			const gatePassed = (s.gatePassed ?? 1) === 1;
			const isRetryChurn = (s.isRetryChurn ?? 0) === 1;
			const workflowMode = s.workflowMode === 'fast' ? 'fast' : 'standard';
			const acceptedBy = (s.acceptedBy ?? 'rainmaker') as CrewLedgerPersonaStatRow['acceptedBy'];
			const effectiveVv =
				gatePassed && !isRetryChurn && workflowMode === 'standard' && acceptedBy ? s.vv : 0;
			personaRunStats.push({
				statId: s.statId,
				idempotencyKey: null,
				effortId: s.effortId,
				runId: s.runId,
				personaId: s.personaId,
				harnessType: 'claude',
				milestoneId: null,
				currentFocus: '',
				sliceId: null,
				workflowMode,
				tokensInput: s.tokensInput ?? 1000,
				tokensOutput: s.tokensOutput ?? 500,
				tokensCacheRead: s.tokensCacheRead ?? 0,
				tokensCacheWrite: s.tokensCacheWrite ?? 0,
				costUsd: s.costUsd ?? 0.25,
				cacheSavingsUsd: 0,
				durationMs: 50_000,
				latencyP95Ms: null,
				rawVerifiedValueVv: s.vv,
				effectiveVerifiedValueVv: effectiveVv,
				acceptedBy,
				gatePassed,
				isRetryChurn,
				bloatCutUsd: 0,
				slicesVerified: gatePassed ? 1 : 0,
				frictionRemoved: 0,
				vectorsBlocked: 0,
				openCriticalRisks: 0,
				createdAtMs: s.createdAtMs,
			});
		}

		return {
			ledgerStatus: 'connected',
			userVersion: 12,
			activeEnclaveId: normalizedEnclave,
			regulatedEffortsWithheldCount: withheldCount,
			withheldRegulatedWorkspaceHashes: Array.from(withheldHashes),
			teams,
			efforts,
			runs,
			personaRunStats,
			fastRuns: [],
			teamContributions: [],
			canonDecisions: [],
			effortReleases: [],
			harnessSessionsCache: [],
			queriedAtMs: Date.now(),
		};
	};
}

describe('CrewService Facade, FirstPartySupervisorHooks & Chaos Drill', () => {
	let tmpDir: string;
	let workspaceDir: string;
	let cacheDbPath: string;
	let configDir: string;
	let activeServices: CrewService[] = [];

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-service-test-'));
		workspaceDir = path.join(tmpDir, 'MySecretRepo');
		cacheDbPath = path.join(tmpDir, 'crew-cache.sqlite');
		configDir = path.join(tmpDir, 'crew-config');
		fs.mkdirSync(path.join(workspaceDir, '.crew', 'flashmob', 'sprint-1'), { recursive: true });
		fs.writeFileSync(
			path.join(workspaceDir, '.crew', 'flashmob', 'sprint-1', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=sprint-1 -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-a code @verifier-a verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=worker-a -->',
				'You are NeckBeard (code) in flashmob sprint-1.',
				'You own: src/a.ts',
				'<!-- /post -->',
				'<!-- post 3 from=coordinator to=verifier-a -->',
				'You are EdgeLord (verify) in flashmob sprint-1.',
				'Check these workers: worker-a',
				'<!-- /post -->',
				'<!-- post 4 from=verifier-a to=worker-a -->',
				`[EDGELORD-REPORT] APPROVED cleanly for /Users/alice/secret/repo ${'ghp_'}${'1234567890abcdefghijklmnopqrstuv'}`,
				'<!-- /post -->',
			].join('\n')
		);
		activeServices = [];
	});

	afterEach(() => {
		for (const svc of activeServices) {
			svc.stopAll();
		}
		activeServices = [];
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	it('enforces live requireCrew() Encore gate across read, write, and setup verbs', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: false } });
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
		});
		activeServices.push(service);

		await expect(service.getStatus()).rejects.toThrow('CrewDisabled');
		expect(() => service.getRoster()).toThrow('CrewDisabled');
		await expect(service.getDossier({ personaId: 'edgelord' })).rejects.toThrow('CrewDisabled');
		expect(() => service.hire('edgelord')).toThrow('CrewDisabled');
		await expect(service.getSetupStatus()).rejects.toThrow('CrewDisabled');
		await expect(service.runChaosDrill()).rejects.toThrow('CrewDisabled');

		// Flip flag ON -> immediately unlocked
		store.set('encoreFeatures', { crew: true });
		const roster = service.getRoster();
		expect(roster.length).toBeGreaterThanOrEqual(15);

		// Flip flag OFF again -> immediately re-locked
		store.set('encoreFeatures', { crew: false });
		expect(() => service.getRoster()).toThrow('CrewDisabled');
	});

	it('runs ONLY read-only readiness probe on enable (zero silent install) and tears down every handle including in-flight installs on stopAll()', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const invokedCommands: string[] = [];
		let installAborted = false;
		let markProbesDone!: () => void;
		const probesDone = new Promise<void>((resolve) => {
			markProbesDone = resolve;
		});
		let markCloneEntered!: () => void;
		const cloneEntered = new Promise<void>((resolve) => {
			markCloneEntered = resolve;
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
			if (invokedCommands.length >= 2) {
				markProbesDone();
			}
			return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
		});

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			setupCommandRunner: setupRunner,
		});
		activeServices.push(service);

		const hooks = createCrewSupervisorHooks(() => service);
		hooks.reconcile();
		await probesDone;
		await Promise.resolve();

		// On enable: ONLY read-only probe commands ran (ZERO git clone / install-all.js!)
		expect(service.isStarted()).toBe(true);
		expect(invokedCommands.some((c) => c.includes('clone') || c.includes('install-all.js'))).toBe(
			false
		);
		expect(service.getOpenHandleCounts().watchers).toBe(1);
		expect(service.getOpenHandleCounts().cacheOpen).toBe(true);
		expect(service.getOpenHandleCounts().tapAttached).toBe(true);

		// Kick off an explicit user-initiated install, then invoke supervisor stopAll() mid-flight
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

	it('coalesces onChange bursts at 250ms and pauses/resumes broadcasts when hidden/blurred', async () => {
		vi.useFakeTimers();
		try {
			const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
			const service = new CrewService({
				settingsStore: store,
				cacheDbPath,
				configDirOverride: configDir,
				watchLedgerWal: false,
				throttleMs: 250,
			});
			activeServices.push(service);

			const deltas: CrewStateDelta[] = [];
			const unsub = service.onChange((d) => deltas.push(d));

			// Burst of 3 mutations within 10ms -> coalesces into 1 delta after 250ms
			service.hire('edgelord');
			service.hire('neckbeard');
			service.setNickname('edgelord', 'RedTeam');
			expect(deltas).toHaveLength(0);

			vi.advanceTimersByTime(260);
			expect(deltas).toHaveLength(1);

			// Pause when hidden/blurred -> mutations do NOT broadcast until resumed
			service.setVisibilityPaused(true);
			service.bench('neckbeard');
			vi.advanceTimersByTime(260);
			expect(deltas).toHaveLength(1);

			// Resume -> flushes queued delta once
			service.setVisibilityPaused(false);
			expect(deltas).toHaveLength(2);
			unsub();
		} finally {
			vi.useRealTimers();
		}
	});

	it('exports --sanitized executive dossiers (omitting socialStats by default) and diagrams with zero leaked secrets or canonical roots', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
		});
		activeServices.push(service);

		await service.addKudos('edgelord', 'Caught secret /Users/alice/x', { stamp: 'MVP' });
		const dossier = await service.getDossier({ personaId: 'edgelord', sanitized: true });
		expect(isCrewDossierFirewallIntact(dossier)).toBe(true);
		expect(hasForbiddenCrewDtoKeys(dossier)).toBe(false);

		// Default JSON export omits socialStats (INV-CREW-FUN-01)
		const execJson = await service.exportDossier({
			personaId: 'edgelord',
			format: 'json',
			sanitized: true,
		});
		expect(execJson.includeBanter).toBe(false);
		expect(execJson.content).toContain('REDACTION VERIFIED');
		expect(execJson.content).not.toContain('"socialStats"');
		expect(execJson.content).not.toContain('/Users/alice');

		// Explicit --include-banter Markdown export includes clearly marked Non-Audited section
		const withBanterMd = await service.exportDossier({
			personaId: 'edgelord',
			format: 'md',
			includeBanter: true,
			sanitized: true,
		});
		expect(withBanterMd.content).toContain('## Team Banter & Commendations (Non-Audited)');
		expect(withBanterMd.content).toContain('REDACTION VERIFIED');

		// Sanitized SVG diagram export
		const tasks = service.listTasks();
		expect(tasks.length).toBe(1);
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

	it('preserves local installation paths in setup progress events and Crew settings while keeping workspace/export path redaction intact', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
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

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			reposDirOverride: path.join(tmpDir, 'repos'),
			homeDir: tmpDir,
			watchLedgerWal: false,
			setupCommandRunner: setupRunner,
		});
		activeServices.push(service);

		const progressLogs: string[] = [];
		const unsub = service.onSetupProgress((ev) => {
			progressLogs.push(...ev.logTail);
		});

		await service.installCrew({ preset: 'founding-5', antigravityMode: 'skills' });
		unsub();

		const joined = progressLogs.join('\n');
		expect(joined).toContain(`Cloning into '${fakeCloneTarget}'...`);
		expect(joined).not.toContain('[REDACTED_PATH]');
		expect(joined).not.toContain('secret-token-1234567890');
		expect(joined).toContain('[REDACTED_BEARER_TOKEN]');

		// Local settings path overrides are also preserved unredacted (host-native paths for Windows CI)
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
		const fetched = service.getSettings();
		expect(fetched.configDirOverride).toBe(expectedConfigOverride);
		expect(fetched.reposDirOverride).toBe(expectedReposOverride);
	});

	it('runs end-to-end Chaos Drill returning BULLETPROOF', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
		});
		activeServices.push(service);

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
		cache.upsertLocalPersonaRun({
			localRunId: 'tierB:board:proj-a:slug-1:p1:neckbeard',
			taskId: 'proj-a:slug-1',
			idempotencyKey: 'tierB:board:proj-a:slug-1:p1:neckbeard',
			personaId: 'neckbeard',
			workspaceHash: 'proj-a',
			workspaceLabel: 'Project Alpha',
			effortId: 'flashmob:slug-1',
			effortLabel: 'Auth Hardening',
			flashmobSlug: 'slug-1',
			sliceId: 'auth',
			summary: 'Hardened OAuth token rotation',
			sourceTier: 'B',
			workflowMode: 'standard',
			acceptedBy: 'rainmaker',
			tokensInput: 4000,
			tokensOutput: 1200,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			costUsd: 0.04,
			durationMs: 12_000,
			verifiedValueVv: 4.5,
			gatePassed: true,
			isRetryChurn: false,
			bloatCutUsd: 0,
			slicesVerified: 1,
			frictionRemoved: 0,
			vectorsBlocked: 0,
			invariantsLocked: 0,
			rootCausesResolved: 0,
			liveGlassProofs: 0,
			openCriticalRisks: 0,
			receiptsJson: '[]',
			createdAtMs: baseTs,
		});
		cache.upsertLocalPersonaRun({
			localRunId: 'tierB:board:proj-b:slug-2:p2:neckbeard',
			taskId: 'proj-b:slug-2',
			idempotencyKey: 'tierB:board:proj-b:slug-2:p2:neckbeard',
			personaId: 'neckbeard',
			workspaceHash: 'proj-b',
			workspaceLabel: 'Project Beta',
			effortId: 'flashmob:slug-2',
			effortLabel: 'Rate Limiter',
			flashmobSlug: 'slug-2',
			sliceId: 'limits',
			summary: 'Added atomic token bucket',
			sourceTier: 'B',
			workflowMode: 'standard',
			acceptedBy: 'executive',
			tokensInput: 3500,
			tokensOutput: 900,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			costUsd: 0.03,
			durationMs: 9_000,
			verifiedValueVv: 6.0,
			gatePassed: true,
			isRetryChurn: false,
			bloatCutUsd: 0,
			slicesVerified: 1,
			frictionRemoved: 0,
			vectorsBlocked: 0,
			invariantsLocked: 0,
			rootCausesResolved: 0,
			liveGlassProofs: 0,
			openCriticalRisks: 0,
			receiptsJson: '[]',
			createdAtMs: baseTs + 20_000,
		});
		// Failed/unverified run must contribute 0 VVU (INV-14 Honest VV) while still tracking the run
		cache.upsertLocalPersonaRun({
			localRunId: 'tierC:stats:sess-9:123:neckbeard',
			taskId: 'sess-9',
			idempotencyKey: 'tierC:stats:sess-9:123:neckbeard',
			personaId: 'neckbeard',
			workspaceHash: 'proj-b',
			workspaceLabel: 'Project Beta',
			effortId: null,
			effortLabel: '',
			flashmobSlug: null,
			sliceId: null,
			summary: 'Unverified exploratory turn',
			sourceTier: 'C',
			workflowMode: 'standard',
			acceptedBy: null,
			tokensInput: 1000,
			tokensOutput: 200,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			costUsd: 0.01,
			durationMs: 3_000,
			verifiedValueVv: 99,
			gatePassed: false,
			isRetryChurn: false,
			bloatCutUsd: 0,
			slicesVerified: 0,
			frictionRemoved: 0,
			vectorsBlocked: 0,
			invariantsLocked: 0,
			rootCausesResolved: 0,
			liveGlassProofs: 0,
			openCriticalRisks: 0,
			receiptsJson: '[]',
			createdAtMs: baseTs + 40_000,
		});
		cache.close();

		const store = makeMemorySettingsStore({
			encoreFeatures: { crew: true },
			crewSettings: { workspaceScope: 'all' },
		});
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
		});
		activeServices.push(service);

		const roster = service.getRoster();
		const nb = roster.find((p) => p.id === 'neckbeard');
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
		fs.mkdirSync(path.join(wsRoot, '.crew', 'flashmob', 'oauth-sprint'), { recursive: true });

		// Public `.rainmaker.json` matching RainMaker/hooks/ledger.js schema (including churn-capped & unverified items)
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

		// Public FlashMob `board.md` with `[CREW-SYNC ... from=rainmaker ... vv=8.5]` on an APPROVED post
		fs.writeFileSync(
			path.join(wsRoot, '.crew', 'flashmob', 'oauth-sprint', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=oauth-sprint -->',
				'',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @edgelord worker @neckbeard verifier',
				'<!-- /post -->',
				'',
				'<!-- post 2 from=coordinator to=edgelord -->',
				'You are EdgeLord',
				'You own: `src/security/replay.ts`',
				'<!-- /post -->',
				'',
				'<!-- post 3 from=coordinator to=neckbeard -->',
				'You are NeckBeard',
				'Check these workers: @edgelord',
				'<!-- /post -->',
				'',
				'<!-- post 4 from=neckbeard to=edgelord -->',
				'[CREW-SYNC id=SYNC-09 from=rainmaker to=edgelord kind=vv-digest vv=8.5]',
				'APPROVED - replay attack vector blocked and verified.',
				'<!-- /post -->',
				'',
			].join('\n'),
			'utf8'
		);

		const store = makeMemorySettingsStore({
			encoreFeatures: { crew: true },
			crewSettings: { workspaceScope: 'all' },
		});
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: path.join(tmpDir, 'empty-config-no-ledger'),
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-pub-1', workspaceRoot: wsRoot }],
		});
		activeServices.push(service);

		const roster = service.getRoster();
		const hipster = roster.find((p) => p.id === 'hipster');
		const neckbeard = roster.find((p) => p.id === 'neckbeard');
		const edgelord = roster.find((p) => p.id === 'edgelord');

		// VAL-01 (12 VV) split evenly across hipster (6) & neckbeard (6); VAL-02 (>3 rounds) & VAL-03 (no proof) = 0 VV!
		expect(hipster?.vvuStats?.totalVvu).toBe(6);
		expect(hipster?.vvuStats?.runsCount).toBe(1);
		expect(hipster?.vvuStats?.projectsCount).toBe(1);

		expect(neckbeard?.vvuStats?.totalVvu).toBe(6);
		expect(neckbeard?.vvuStats?.runsCount).toBe(1);

		// Board [CREW-SYNC from=rainmaker vv=8.5] on APPROVED post credited 8.5 VV to edgelord
		expect(edgelord?.vvuStats?.totalVvu).toBe(8.5);
		expect(edgelord?.vvuStats?.runsCount).toBe(1);

		// Dossier reflects exact audited VV without double-counting persisted local runs!
		const hipsterDossier = await service.getDossier({ personaId: 'hipster' });
		expect(hipsterDossier.auditedMetrics.totalAuditedVv).toBe(6);
		const edgelordDossier = await service.getDossier({ personaId: 'edgelord' });
		expect(edgelordDossier.auditedMetrics.totalAuditedVv).toBe(8.5);
	});

	it('validates updateSettings path overrides (rejecting system/symlink paths and web callers), validates addKudos before dispatch, and scrubs lastRewardReinforcement', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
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

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			reposDirOverride: reposDir,
			homeDir: tmpDir,
			watchLedgerWal: false,
		});
		activeServices.push(service);

		// (a) Invalid system paths and symlinks rejected in updateSettings()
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
		const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-sym-outside-'));
		const symOverride = path.join(tmpDir, 'sym-override');
		fs.symlinkSync(outside, symOverride);
		try {
			expect(() => service.updateSettings({ reposDirOverride: symOverride })).toThrow(
				/Invalid reposDirOverride/
			);
			expect(() => service.updateSettings({ configDirOverride: symOverride })).toThrow(
				/Invalid configDirOverride/
			);
		} finally {
			fs.rmSync(outside, { recursive: true, force: true });
		}

		// Non-desktop / web-bridge callers cannot mutate path overrides
		expect(() => service.updateSettings({ reposDirOverride: reposDir }, { caller: 'web' })).toThrow(
			/non-desktop caller/i
		);
		expect(() =>
			service.updateSettings({ configDirOverride: configDir }, { caller: 'web' })
		).toThrow(/non-desktop caller/i);

		// (b) Invalid addKudos() inputs throw BEFORE dispatching reinforcement script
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

		// (e) Valid addKudos() dispatches asynchronously and scrubs stderr secrets in lastRewardReinforcement
		const profile = await service.addKudos('edgelord', 'Solid adversarial catch', {
			stamp: 'MVP',
		});
		expect(fs.existsSync(markerFile)).toBe(true);
		expect(profile.lastRewardReinforcement).toBeDefined();
		expect(profile.lastRewardReinforcement?.status).toBe('error');
		expect(profile.lastRewardReinforcement?.detail).not.toContain(
			['ghp', 'abcdefghijklmnopqrstuvwxyz123456'].join('_')
		);
		expect(profile.lastRewardReinforcement?.detail).toContain('[REDACTED_API_KEY]');
	});

	it('re-reads updated board.md from disk on listTasks and getTaskGraph without requiring restart or manual refresh', () => {
		const wsRoot = path.join(tmpDir, 'live-board-ws');
		const fmDir = path.join(wsRoot, '.crew', 'flashmob', 'public-release-audit');
		fs.mkdirSync(fmDir, { recursive: true });
		const boardPath = path.join(fmDir, 'board.md');

		const initialBoard = [
			'<!-- crew-board:v1 flashmob=public-release-audit -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @code-arch implement @reviewer-1 verify',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=code-arch -->',
			'You are NeckBeard (implement).',
			'You own: src/a.ts',
			'<!-- /post -->',
			'<!-- post 3 from=coordinator to=reviewer-1 -->',
			'You are NeckBeard (verify).',
			'Check these workers: code-arch',
			'<!-- /post -->',
			'<!-- post 4 from=reviewer-1 to=code-arch -->',
			'CHANGES REQUESTED: fix missing bounds check.',
			'<!-- /post -->',
			'<!-- /crew-board -->',
		].join('\n');
		fs.writeFileSync(boardPath, initialBoard, 'utf8');

		const store = makeMemorySettingsStore({
			encoreFeatures: { crew: true },
			crewSettings: { workspaceScope: 'all' },
		});
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: path.join(tmpDir, 'empty-config-live'),
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-live', workspaceRoot: wsRoot }],
		});
		activeServices.push(service);

		const beforeTasks = service.listTasks();
		expect(beforeTasks).toHaveLength(1);
		expect(beforeTasks[0].status).not.toBe('completed');
		const beforeGraph = service.getTaskGraph({ taskId: beforeTasks[0].taskId });
		expect(beforeGraph?.nodes.find((n) => n.id === 'code-arch')?.status).toBe('changes_requested');

		// Simulate an agent fixing the fault on disk while CrewService already has cachedWorkspaces populated
		const fixedBoard = initialBoard.replace(
			'<!-- /crew-board -->',
			[
				'<!-- post 5 from=reviewer-1 to=code-arch -->',
				'APPROVED / PASS: bounds check verified.',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n')
		);
		fs.writeFileSync(boardPath, fixedBoard, 'utf8');

		const afterTasks = service.listTasks();
		expect(afterTasks[0].status).toBe('completed');
		expect(afterTasks[0].progressPct).toBe(100);
		const afterGraph = service.getTaskGraph({ taskId: afterTasks[0].taskId });
		expect(afterGraph?.overallProgressPct).toBe(100);
		expect(afterGraph?.nodes.find((n) => n.id === 'code-arch')?.status).toBe('verified');
		expect(afterGraph?.nodes.find((n) => n.id === 'coordinator')?.status).toBe('verified');
		expect(afterGraph?.nodes.find((n) => n.id === 'coordinator')?.reviewRounds).toBe(0);
	});

	it('refreshes workspace data before listPushbacks/resolvePushback so stale caches cannot bypass SafeGate hard-blocks, and fails closed when liveMeta is null', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const boardPath = path.join(workspaceDir, '.crew', 'flashmob', 'sprint-1', 'board.md');
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
		});
		activeServices.push(service);

		const wsHash = resolveCrewWorkspaceHash(workspaceDir);

		// Warm `cachedWorkspaces` BEFORE any SafeGate pushback exists on disk
		expect(
			service.listPushbacks({ workspaceScope: 'current', workspaceHash: wsHash })
		).toHaveLength(0);

		// Append a SafeGate hard-block pushback directly to board.md on disk (while cache is warm)
		const initialBoard = fs.readFileSync(boardPath, 'utf8');
		const withHardBlock = [
			initialBoard,
			'<!-- post 5 from=edgelord to=coordinator -->',
			'[CREW-PUSHBACK] id=PB-STALE-SAFEGATE SafeGate hard-block: unverified token write',
			'<!-- /post -->',
		].join('\n');
		fs.writeFileSync(boardPath, withHardBlock, 'utf8');

		// (a) Calling resolvePushback directly (without manual refresh) MUST pick up the live SafeGate hard-block and refuse override
		const bypassAttempt = await service.resolvePushback({
			pushbackId: 'PB-STALE-SAFEGATE',
			action: 'override',
			reason: 'Attempting stale-cache bypass',
			expectedStatus: 'open',
		});
		expect(bypassAttempt.ok).toBe(false);
		expect(bypassAttempt.errorCode).toBe('SAFEGATE_NON_OVERRIDABLE');

		// listPushbacks() also refreshes immediately and returns the new SafeGate item
		const livePushbacks = service.listPushbacks({
			workspaceScope: 'current',
			workspaceHash: wsHash,
		});
		expect(
			livePushbacks.some((p) => p.pushbackId === 'PB-STALE-SAFEGATE' && p.safeGateHardBlock)
		).toBe(true);

		// (b) When liveMeta === null (unknown pushback ID) and caller omits safeGateHardBlock on override -> fail closed
		const unknownOverride = await service.resolvePushback({
			pushbackId: 'PB-UNKNOWN-CARD-999',
			action: 'override',
			reason: 'Trying to override unknown pushback',
			expectedStatus: 'open',
		});
		expect(unknownOverride.ok).toBe(false);
		expect(unknownOverride.errorCode).toBe('SAFEGATE_NON_OVERRIDABLE');
		expect(unknownOverride.error).toMatch(/fail-closed|metadata/i);
	});

	it('scopes roster VVU and pushbacks strictly to Current Workspace (failing closed when workspaceHash is absent) and deduplicates Tier B board+localRuns without ghost IDs', async () => {
		const wsA = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ws-a-'));
		const wsB = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-ws-b-'));
		try {
			const boardDirA = path.join(wsA, '.crew', 'flashmob', 'sprint-a');
			const boardDirB = path.join(wsB, '.crew', 'flashmob', 'sprint-b');
			fs.mkdirSync(boardDirA, { recursive: true });
			fs.mkdirSync(boardDirB, { recursive: true });

			fs.writeFileSync(
				path.join(boardDirA, 'board.md'),
				[
					'<!-- crew-board:v1 flashmob=sprint-a -->',
					'<!-- post 1 from=coordinator to=all -->',
					'Roster: @NeckBeard-S1 implement @edgelord-verifier verify @monitor monitor',
					'<!-- /post -->',
					'<!-- post 2 from=coordinator to=NeckBeard-S1 -->',
					'You are NeckBeard (implement) in flashmob sprint-a.',
					'You own: src/a.ts',
					'<!-- /post -->',
					'<!-- post 3 from=coordinator to=edgelord-verifier -->',
					'You are EdgeLord (verify) in flashmob sprint-a.',
					'Check these workers: NeckBeard-S1',
					'<!-- /post -->',
					'<!-- post 4 from=NeckBeard-S1 to=edgelord-verifier -->',
					'Implemented slice A, all tests PASS.',
					'<!-- /post -->',
					'<!-- post 5 from=edgelord-verifier to=NeckBeard-S1 -->',
					'APPROVED vv=5.5 signed_by=rainmaker',
					'<!-- /post -->',
					'<!-- post 6 from=edgelord-verifier to=coordinator -->',
					'[CREW-PUSHBACK] id=PB-WS-A Critical check on workspace A',
					'<!-- /post -->',
					'<!-- post 7 from=monitor to=coordinator -->',
					'Monitor check PASS',
					'<!-- /post -->',
				].join('\n')
			);
			fs.writeFileSync(
				path.join(boardDirB, 'board.md'),
				[
					'<!-- crew-board:v1 flashmob=sprint-b -->',
					'<!-- post 1 from=coordinator to=all -->',
					'Roster: @hipster-s1 ux @edgelord-verifier verify',
					'<!-- /post -->',
					'<!-- post 2 from=edgelord-verifier to=hipster-s1 -->',
					'APPROVED vv=9.0 signed_by=rainmaker',
					'<!-- /post -->',
					'<!-- post 3 from=edgelord-verifier to=coordinator -->',
					'[CREW-PUSHBACK] id=PB-WS-B Critical check on workspace B',
					'<!-- /post -->',
				].join('\n')
			);

			const hashA = resolveCrewWorkspaceHash(wsA);
			const hashB = resolveCrewWorkspaceHash(wsB);

			const store = makeMemorySettingsStore({
				encoreFeatures: { crew: true },
				crewSettings: { workspaceScope: 'current' },
			});
			const service = new CrewService({
				settingsStore: store,
				cacheDbPath,
				configDirOverride: configDir,
				watchLedgerWal: false,
				getActiveWorkspaces: () => [
					{ workspaceId: 'sess-a', workspaceRoot: wsA },
					{ workspaceId: 'sess-b', workspaceRoot: wsB },
				],
			});
			activeServices.push(service);

			// 1. Fail-closed when workspaceScope === 'current' and workspaceHash is absent
			expect(service.listPushbacks({ workspaceScope: 'current' })).toEqual([]);
			const unscopedCurrentRoster = service.getRoster({ workspaceScope: 'current' });
			expect(unscopedCurrentRoster.find((p) => p.id === 'neckbeard')?.vvuStats?.totalVvu).toBe(0);
			expect(unscopedCurrentRoster.find((p) => p.id === 'hipster')?.vvuStats?.totalVvu).toBe(0);

			// 2. Current workspace A never leaks workspace B pushbacks or VVU stats
			const pushbacksA = service.listPushbacks({
				workspaceScope: 'current',
				workspaceHash: hashA,
			});
			expect(pushbacksA.map((p) => p.pushbackId)).toEqual(['PB-WS-A']);

			const rosterA = service.getRoster({ workspaceScope: 'current', workspaceHash: hashA });
			expect(rosterA.find((p) => p.id === 'neckbeard')?.vvuStats?.totalVvu).toBe(5.5);
			expect(rosterA.find((p) => p.id === 'hipster')?.vvuStats?.totalVvu).toBe(0);
			expect(rosterA.some((p) => p.id === 'neckbeard-s1' || p.id === 'monitor')).toBe(false);

			// 3. Dossier on workspace A yields exact single-counted VV (5.5, never 11.0 double-counted)
			const dossierA = await service.getDossier({
				personaId: 'neckbeard',
				workspaceScope: 'current',
				workspaceHash: hashA,
			});
			expect(dossierA.auditedMetrics.totalAuditedVv).toBe(5.5);
			expect(dossierA.auditedMetrics.verifiedRunsCount).toBe(1);

			// 4. All workspaces scope returns both pushbacks cleanly
			const allPushbacks = service.listPushbacks({ workspaceScope: 'all' });
			expect(allPushbacks.map((p) => p.pushbackId).sort()).toEqual(['PB-WS-A', 'PB-WS-B']);
			expect(hashA).not.toBe(hashB);
		} finally {
			fs.rmSync(wsA, { recursive: true, force: true });
			fs.rmSync(wsB, { recursive: true, force: true });
		}
	});

	it('derives listTasks & pushback timestamps from board mtime/posts (not now()), resolves attributed pushbacks & brief personaName, and preserves pinHighlight scope/windowMode', async () => {
		const boardPath = path.join(workspaceDir, '.crew', 'flashmob', 'sprint-1', 'board.md');
		const oldMtimeMs = Date.UTC(2026, 9, 1, 10, 0, 0);
		const postTsMs = Date.UTC(2026, 9, 1, 11, 30, 0);
		const simulatedNowMs = Date.UTC(2026, 11, 10, 12, 0, 0);

		fs.writeFileSync(
			boardPath,
			[
				'<!-- crew-board:v1 flashmob=sprint-1 -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-a code @sec-verifier verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=worker-a -->',
				'You are NeckBeard (code) in flashmob sprint-1.',
				'You own: src/a.ts',
				'<!-- /post -->',
				'<!-- post 3 from=coordinator to=sec-verifier -->',
				'You are TinFoil (verify) in flashmob sprint-1.',
				'Check these workers: worker-a',
				'<!-- /post -->',
				`<!-- post 4 from=worker-a to=sec-verifier ts=${oldMtimeMs} -->`,
				'[NECKBEARD-DONE] Implemented slice a.ts.',
				'<!-- /post -->',
				`<!-- post 5 from=sec-verifier to=worker-a ts=${postTsMs} -->`,
				'[CREW-PUSHBACK id=PB-ATTR-99 severity=hard-block] Unpinned dependency hash.',
				'<!-- /post -->',
				`<!-- post 6 from=sec-verifier to=worker-a ts=${postTsMs} -->`,
				'APPROVED vv=8.0 signed_by=rainmaker',
				'<!-- /post -->',
				`<!-- post 7 from=coordinator to=all ts=${postTsMs} -->`,
				'APPROVED final verified ship.',
				'<!-- /post -->',
			].join('\n')
		);
		const oldDate = new Date(oldMtimeMs);
		fs.utimesSync(boardPath, oldDate, oldDate);

		let clock = simulatedNowMs;
		const wsHash = resolveCrewWorkspaceHash(workspaceDir);
		const store = makeMemorySettingsStore({
			encoreFeatures: { crew: true },
			crewSettings: { workspaceScope: 'current', defaultWindowMode: 'calendar' },
		});
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			now: () => clock,
		});
		activeServices.push(service);

		// 1. listTasks derives real timestamps (postTsMs) and never stamps this.now() on reads
		const tasksFirst = service.listTasks({ workspaceScope: 'current', workspaceHash: wsHash });
		expect(tasksFirst).toHaveLength(1);
		expect(tasksFirst[0].updatedAtMs).toBe(postTsMs);
		expect(tasksFirst[0].endedAtMs).toBe(postTsMs);

		clock += 60_000;
		const tasksSecond = service.listTasks({ workspaceScope: 'current', workspaceHash: wsHash });
		expect(tasksSecond[0].updatedAtMs).toBe(postTsMs);

		// Old completed board (> 7 days old) must NOT inflate 7-day standup completedEfforts
		const standup = await service.getStandupDigest({
			days: 7,
			workspaceScope: 'current',
			workspaceHash: wsHash,
		});
		expect(standup.stats.completedEfforts).toBe(0);

		// 2. Attributed [CREW-PUSHBACK id=... severity=...] resolves brief personaName (tinfoil),
		// consistent taskId matching listTasks(), and real post/mtime createdAtMs
		const pushbacks = service.listPushbacks({ workspaceScope: 'current', workspaceHash: wsHash });
		expect(pushbacks).toHaveLength(1);
		expect(pushbacks[0].pushbackId).toBe('PB-ATTR-99');
		expect(pushbacks[0].taskId).toBe(tasksFirst[0].taskId);
		expect(pushbacks[0].personaId).toBe('tinfoil');
		expect(pushbacks[0].severity).toBe('hard-block');
		expect(pushbacks[0].safeGateHardBlock).toBe(true);
		expect(pushbacks[0].createdAtMs).toBe(postTsMs);

		// 3. applyRosterAction('pinHighlight') preserves workspaceScopeKey & windowMode for current+calendar dossiers
		const dossierBefore = await service.getDossier({
			personaId: 'neckbeard',
			horizon: 'year',
			windowMode: 'calendar',
			workspaceScope: 'current',
			workspaceHash: wsHash,
		});
		const realCandidateId = dossierBefore.highlights.year.candidateId;
		expect(realCandidateId).toBeTruthy();

		await service.applyRosterAction({
			action: 'pinHighlight',
			personaId: 'neckbeard',
			horizon: 'year',
			candidateId: realCandidateId!,
			windowMode: 'calendar',
			workspaceScope: 'current',
			workspaceHash: wsHash,
		});
		const dossier = await service.getDossier({
			personaId: 'neckbeard',
			horizon: 'year',
			windowMode: 'calendar',
			workspaceScope: 'current',
			workspaceHash: wsHash,
		});
		expect(dossier.highlights.year.pinned).toBe(true);
		expect(dossier.highlights.year.pinnedCandidateId).toBe(realCandidateId);
	});

	it('resets visibilityPaused on start(), reloads path-bound subsystems on updateSettings(), coalesces heterogeneous deltas without dropping kinds, and avoids redundant local run syncs', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const altConfigDir = path.join(tmpDir, 'alt-crew-config');
		const altReposDir = path.join(tmpDir, 'alt-crew-repos');
		fs.mkdirSync(altConfigDir, { recursive: true });
		fs.mkdirSync(altReposDir, { recursive: true });

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: tmpDir,
			watchLedgerWal: false,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			throttleMs: 250,
		});
		activeServices.push(service);

		// Pause visibility, stopAll(), then start() -> visibilityPaused resets to false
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

			// Heterogeneous burst within 250ms preserves distinct delta kinds instead of overwriting a single slot
			const receivedKinds: string[] = [];
			const unsub = service.onChange((d) => receivedKinds.push(d.kind));
			await service.triggerBanter({ kind: 'poke', personaId: 'edgelord' });
			await service.setPosture({ workspaceId: 'ws-1', rigor: 'paranoid' });
			service.hire('neckbeard');
			vi.advanceTimersByTime(260);
			expect(receivedKinds).toContain('banter_added');
			expect(receivedKinds).toContain('posture_updated');
			expect(receivedKinds).toContain('roster_updated');
			unsub();
		} finally {
			vi.useRealTimers();
		}

		// Updating configDirOverride & reposDirOverride reloads path-bound subsystems cleanly
		const updated = service.updateSettings({
			configDirOverride: altConfigDir,
			reposDirOverride: altReposDir,
		});
		expect(updated.configDirOverride).toBe(path.resolve(altConfigDir));
		expect(updated.reposDirOverride).toBe(path.resolve(altReposDir));
		expect(service.getOpenHandleCounts().watchers).toBe(1);

		// Batched syncLocalRunLedger skips redundant re-syncs across getStatus + getRoster + listTasks
		const cacheDb = (service as unknown as { cacheDb: CrewCacheDB }).cacheDb;
		const batchSpy = vi.spyOn(cacheDb, 'upsertLocalPersonaRunsBatch');
		await service.getStatus();
		service.getRoster();
		service.listTasks();
		expect(batchSpy).toHaveBeenCalledTimes(1);
		batchSpy.mockRestore();

		// stopAll() tears down cleanly with zero leaked timers/handles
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
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });
		const nowMs = Date.UTC(2026, 11, 10, 12, 0, 0);
		const syntheticStripeKey = ['sk', 'live', 'abcdefghijklmnopqrstuvwx'].join('_');
		const syntheticGhToken = ['ghp', '1234567890abcdefghijklmnopqrstuv'].join('_');
		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify(
				{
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
				},
				null,
				2
			)
		);

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			now: () => nowMs,
		});
		activeServices.push(service);

		const reportCurrent = service.getModelEfficacyReport({ workspaceScope: 'current' });
		expect(reportCurrent.totalRuns).toBe(1);
		expect(reportCurrent.modelsTracked).toBe(1);
		expect(reportCurrent.enclaveNotice).toBeNull();
		const cell = reportCurrent.cells['claude-opus-4-6||software-dev'];
		expect(cell).toBeDefined();
		expect(cell.runs).toHaveLength(1);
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
			patch: {
				promptWeight: 'lean',
				preferSingleBelowSlices: 3,
				boardCeremony: 'minimal',
			},
		});
		expect(updateReceipt.ok).toBe(true);
		expect(updateReceipt.action).toBe('update');
		expect(updateReceipt.profile?.promptWeight).toBe('lean');

		// Cache must invalidate immediately so the very next read reflects the written override
		const reportAfterUpdate = service.getModelEfficacyReport({ workspaceScope: 'all' });
		expect(reportAfterUpdate.userProfiles['claude-opus-4-6']?.promptWeight).toBe('lean');
		expect(reportAfterUpdate.userProfiles['claude-opus-4-6']?.preferSingleBelowSlices).toBe(3);

		const resetReceipt = service.resetModelProfile('claude-opus-4-6');
		expect(resetReceipt.ok).toBe(true);
		expect(resetReceipt.action).toBe('reset');
		expect(resetReceipt.removed).toBe(true);

		const reportAfterReset = service.getModelEfficacyReport({ workspaceScope: 'all' });
		expect(reportAfterReset.userProfiles['claude-opus-4-6']).toBeUndefined();
	});

	it('enforces regulated enclave compartment wall on SQLite model_runs across all, current, and explicit enclave scopes', () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });

		const commHash = crypto
			.createHash('sha256')
			.update('crew-effort-ws:CommApp')
			.digest('hex')
			.slice(0, 16);
		const cmmcHash = crypto
			.createHash('sha256')
			.update('crew-effort-ws:DefenseApp')
			.digest('hex')
			.slice(0, 16);

		// Inject an in-memory ledger snapshot with one commercial team/effort and one regulated CMMC enclave team/effort
		const ledgerSnapshotOverride = buildServiceLedgerResolver({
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
					updatedAtMs: nowMs,
				},
				{
					effortId: 'eff-cmmc',
					teamId: 'team-cmmc',
					title: 'Regulated Work',
					domain: 'sec',
					workspaceLabel: 'DefenseApp',
					workspaceHash: cmmcHash,
					activePersona: 'tinfoil',
					updatedAtMs: nowMs,
				},
			],
		});

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			ledgerSnapshotOverride,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			now: () => nowMs,
		});
		activeServices.push(service);

		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify(
				{
					runs: [
						{
							run_id: `live-fm:${commHash}:comm-mob:s1`,
							recorded_at: new Date(nowMs - 1000).toISOString(),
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
							recorded_at: new Date(nowMs - 1000).toISOString(),
							model_id: 'claude-opus-4-6',
							harness: 'claude',
							outcome: 'passed',
							success: 1,
							run_source: 'live_flashmob',
							workspace_hash: cmmcHash,
							work_domain: 'security',
						},
					],
				},
				null,
				2
			)
		);

		// 1. Commercial "all" scope MUST exclude regulated-enclave SQLite runs
		const commercialAll = service.getModelEfficacyReport({ workspaceScope: 'all' });
		expect(commercialAll.byModel.map((m) => m.modelId)).toEqual(['claude-sonnet-4-6']);

		// 2. Commercial "current" scope targeting a regulated workspaceHash MUST NOT leak its SQLite runs
		const commercialCurrentRegulated = service.getModelEfficacyReport({
			workspaceScope: 'current',
			workspaceHash: cmmcHash,
		});
		expect(commercialCurrentRegulated.byModel.map((m) => m.modelId)).toEqual([]);

		// 3. Explicit regulated enclaveId MUST return ONLY that enclave's SQLite runs
		const regulatedOnly = service.getModelEfficacyReport({
			workspaceScope: 'all',
			enclaveId: 'enclave-cmmc-1',
		});
		expect(regulatedOnly.byModel.map((m) => m.modelId)).toEqual(['claude-opus-4-6']);
	});

	it('Greptile P1 #1: excludes regulated workspaces/boards from listTasks, getTaskGraph, listPushbacks, and Federation mirror egress', () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const commWsDir = path.join(tmpDir, 'ws-commercial');
		const regWsDir = path.join(tmpDir, 'ws-classified-cmmc');
		fs.mkdirSync(path.join(commWsDir, '.crew', 'flashmob', 'comm-launch'), { recursive: true });
		fs.mkdirSync(path.join(regWsDir, '.crew', 'flashmob', 'classified-missile'), {
			recursive: true,
		});

		fs.writeFileSync(
			path.join(commWsDir, '.crew', 'flashmob', 'comm-launch', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=comm-launch -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @neckbeard-1 build @edgelord-1 verify',
				'Public commercial release checklist.',
				'<!-- /post -->',
				'<!-- post 2 from=edgelord-1 to=coordinator -->',
				'[CREW-PUSHBACK] id=PB-COMM-1 Commercial rate-limit review.',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n'),
			'utf8'
		);
		fs.writeFileSync(
			path.join(regWsDir, '.crew', 'flashmob', 'classified-missile', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=classified-missile -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @tinfoil-1 sec @edgelord-1 verify',
				'TOP SECRET CMMC GUIDANCE PAYLOAD.',
				'<!-- /post -->',
				'<!-- post 2 from=tinfoil-1 to=coordinator -->',
				'[CREW-PUSHBACK] id=PB-REG-99 Classified ITAR export gate.',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n'),
			'utf8'
		);

		const commHash = resolveCrewWorkspaceHash(commWsDir);
		const regHash = resolveCrewWorkspaceHash(regWsDir);
		fs.mkdirSync(configDir, { recursive: true });
		const ledgerSnapshotOverride = buildServiceLedgerResolver({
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
					updatedAtMs: nowMs,
				},
				{
					effortId: 'eff-reg',
					teamId: 'team-cmmc',
					title: 'Classified Work',
					domain: 'sec',
					workspaceLabel: 'ws-classified-cmmc',
					workspaceHash: regHash,
					updatedAtMs: nowMs,
				},
			],
		});

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			ledgerSnapshotOverride,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-reg', workspaceRoot: regWsDir },
				{ workspaceId: 'ws-comm', workspaceRoot: commWsDir },
			],
			now: () => nowMs,
		});
		activeServices.push(service);

		const tasksAll = service.listTasks({ workspaceScope: 'all' });
		expect(tasksAll.map((t) => t.flashmobSlug)).toEqual(['comm-launch']);
		expect(JSON.stringify(tasksAll)).not.toContain('classified-missile');
		expect(JSON.stringify(tasksAll)).not.toContain('TOP SECRET');

		// Regulated graph MUST fail closed (null) on commercial path
		expect(service.getTaskGraph({ taskId: `${regHash}:classified-missile` })).toBeNull();
		expect(service.getTaskGraph({ taskId: 'classified-missile' })).toBeNull();
		expect(service.getTaskGraph({ taskId: `${commHash}:comm-launch` })).not.toBeNull();

		// Regulated pushbacks MUST NOT surface in commercial listPushbacks
		const pushbacks = service.listPushbacks({ workspaceScope: 'all', includeResolved: true });
		expect(pushbacks.map((p) => p.pushbackId)).toEqual(['PB-COMM-1']);

		// Outgoing Federation mirror egress MUST contain zero regulated tasks/graphs/strings
		const egress = service.buildLocalMirrorEgressSnapshot({ maxTasks: 16, includeRoster: true });
		const egressText = JSON.stringify(egress);
		expect(egressText).toContain('comm-launch');
		expect(egressText).not.toContain('classified-missile');
		expect(egressText).not.toContain('TOP SECRET');
		expect(egressText).not.toContain('PB-REG-99');
	});

	it('Greptile P1 #2: enclave getEfficiencyQuadrant never pollutes commercial roster or dossier caches (even with legacy rows)', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const commHash = resolveCrewWorkspaceHash(workspaceDir);
		const regHash = crypto
			.createHash('sha256')
			.update('regulated-enclave-ws')
			.digest('hex')
			.slice(0, 16);

		const ledgerSnapshotOverride = buildServiceLedgerResolver({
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
					updatedAtMs: nowMs,
				},
				{
					effortId: 'eff-reg',
					teamId: 'team-cmmc',
					title: 'Secret Defense',
					domain: 'sec',
					workspaceLabel: 'DefenseApp',
					workspaceHash: regHash,
					updatedAtMs: nowMs,
				},
			],
			runs: [['run-reg-1', 'eff-reg', 'neckbeard', 'standard', nowMs - 60_000, nowMs - 10_000]],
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
					createdAtMs: nowMs - 5000,
				},
			],
		});

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			ledgerSnapshotOverride,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-comm', workspaceRoot: workspaceDir }],
			now: () => nowMs,
		});
		activeServices.push(service);

		// 1. Open enclave-specific efficiency quadrant report first
		const enclaveQuadrant = service.getEfficiencyQuadrant({
			enclaveId: 'enclave-cmmc-1',
			workspaceScope: 'all',
		});
		expect(enclaveQuadrant.scope.enclaveId).toBe('enclave-cmmc-1');

		// 2. Commercial roster & dossier MUST NOT contain regulated run totals (99.5 VV)
		const commercialRoster = service.getRoster({ workspaceScope: 'all' });
		const neckbeardProfile = commercialRoster.find((p) => p.id === 'neckbeard');
		expect(neckbeardProfile?.vvuStats?.totalVvu ?? 0).toBe(0);

		const commercialDossier = await service.getDossier({
			personaId: 'neckbeard',
			workspaceScope: 'all',
		});
		expect(commercialDossier.auditedMetrics.totalAuditedVv).toBe(0);
		expect(JSON.stringify(commercialDossier)).not.toContain('Secret Defense');

		// 3. Even a pre-existing legacy row with enclave_id IS NULL for regHash is filtered out
		const cacheRaw = openNodeSqliteDb<SqliteLikeDb>(cacheDbPath);
		cacheRaw
			.prepare(
				`INSERT INTO crew_persona_runs_local (local_run_id, persona_id, workspace_hash, workspace_label, effort_label, summary, source_tier, workflow_mode, verified_value_vv, gate_passed, is_retry_churn, created_at_ms)
				 VALUES ('legacy-reg-row', 'neckbeard', ?, 'DefenseApp', 'Secret Legacy', 'Legacy regulated row', 'A', 'standard', 77.0, 1, 0, ?)`
			)
			.run(regHash, nowMs - 2000);
		cacheRaw.close();

		const rosterAfterLegacy = service.getRoster({ workspaceScope: 'all' });
		const nbAfterLegacy = rosterAfterLegacy.find((p) => p.id === 'neckbeard');
		expect(nbAfterLegacy?.vvuStats?.totalVvu ?? 0).toBe(0);

		// 4. Regulated kudos are rejected on write AND excluded from commercial dossiers in both scopes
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
			.run(regHash, nowMs + 5000);
		cacheForKudos.close();

		const dossierAll = await service.getDossier({
			personaId: 'neckbeard',
			workspaceScope: 'all',
		});
		const dossierCurrent = await service.getDossier({
			personaId: 'neckbeard',
			workspaceHash: commHash,
			workspaceScope: 'current',
		});
		for (const dossier of [dossierAll, dossierCurrent]) {
			expect(dossier.socialStats.kudosCount).toBe(1);
			expect(dossier.socialStats.commendations.map((c) => c.note)).toEqual([
				'Commercial kudos note',
			]);
			expect(dossier.socialStats.managerStamp?.label).toBe('Promoted');
			expect(JSON.stringify(dossier.socialStats)).not.toContain('Secret Defense');
		}
	});

	it('Greptile P1 #3: MaestroSessionTap usage and [crew-meter] lines feed AnomalyWatchdog live meters and INV-LLM-07 alerts', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		let emitChunk:
			| ((ev: {
					sessionId: string;
					tabId?: string | null;
					projectPath?: string | null;
					chunk: string;
					timestampMs?: number;
			  }) => void)
			| null = null;
		let emitUsage:
			| ((ev: {
					sessionId: string;
					tabId?: string | null;
					projectPath?: string | null;
					inputTokens?: number | null;
					outputTokens?: number | null;
					costUsd?: number | null;
					timestampMs?: number;
			  }) => void)
			| null = null;
		let emitHistory:
			| ((ev: {
					sessionId: string;
					tabId?: string | null;
					projectPath?: string | null;
					summary?: string;
					timestampMs?: number;
			  }) => void)
			| null = null;
		const notifications: Array<{ title: string; message: string }> = [];

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			tapCallbacks: {
				subscribeProcessChunk: (fn) => {
					emitChunk = fn;
					return () => {
						emitChunk = null;
					};
				},
				subscribeUsage: (fn) => {
					emitUsage = fn;
					return () => {
						emitUsage = null;
					};
				},
				subscribeHistoryAdded: (fn) => {
					emitHistory = fn;
					return () => {
						emitHistory = null;
					};
				},
			},
			pushNotification: (rec) => {
				notifications.push({ title: rec.title, message: rec.message });
			},
			now: () => nowMs,
		});
		activeServices.push(service);

		await service.start();
		expect(emitChunk).not.toBeNull();
		expect(emitUsage).not.toBeNull();
		expect(emitHistory).not.toBeNull();

		// 1. Live attribution + live usage event flushed on turn boundary populates getMeter().meters
		emitChunk!({
			sessionId: 'sess-wd',
			tabId: 'tab-1',
			projectPath: workspaceDir,
			chunk: '[NECKBEARD-TASK] Refactoring cache layer',
			timestampMs: nowMs - 120_000,
		});
		emitUsage!({
			sessionId: 'sess-wd',
			tabId: 'tab-1',
			projectPath: workspaceDir,
			inputTokens: 12_000,
			outputTokens: 3_000,
			costUsd: 0.18,
			timestampMs: nowMs - 60_000,
		});
		emitHistory!({
			sessionId: 'sess-wd',
			tabId: 'tab-1',
			projectPath: workspaceDir,
			summary: 'Refactored cache layer',
			timestampMs: nowMs - 55_000,
		});

		const meterAfterUsage = service.getMeter({ workspaceScope: 'all' });
		expect(meterAfterUsage.meters.length).toBeGreaterThanOrEqual(1);
		const usageMeter = meterAfterUsage.meters.find((m) => m.personaId === 'neckbeard');
		expect(usageMeter?.observedBillableTokens).toBe(15_000);
		expect(usageMeter?.pricingStatus).toBe('priced');

		// 2. Live `[crew-meter ... round=4]` triggers INV-LLM-07 retry loop alert & notification
		emitChunk!({
			sessionId: 'sess-wd',
			tabId: 'tab-1',
			projectPath: workspaceDir,
			chunk: '\n[crew-meter tokens=9500 cost=0.11 slice=slice-retry round=4]\n',
			timestampMs: nowMs,
		});

		const meterAfterAlert = service.getMeter({ workspaceScope: 'all' });
		expect(
			meterAfterAlert.alerts.some((a) => a.triggeredRules.includes('inv_llm_07_retry_loop'))
		).toBe(true);
		expect(notifications.some((n) => n.title.includes('Crew Watchdog'))).toBe(true);
	});

	it('readOnly mode (headless runtime-host): builds mirror egress snapshot with boards without creating crew-cache.sqlite', () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const freshCachePath = path.join(tmpDir, 'fresh-host', 'crew-cache.sqlite');
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath: freshCachePath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			readOnly: true,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
		});
		activeServices.push(service);

		const snapshot = service.buildLocalMirrorEgressSnapshot({ maxTasks: 8, includeRoster: true });
		expect(fs.existsSync(freshCachePath)).toBe(false);
		expect(service.getOpenHandleCounts().cacheOpen).toBe(false);
		expect(Array.isArray(snapshot.tasks)).toBe(true);
		expect((snapshot.tasks as unknown[]).length).toBeGreaterThan(0);
	});

	it('scopes model efficacy sessionFootprint by compartment/workspace and forwards expectedUpdatedAt on resetModelProfile', () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });

		const commHash = crypto
			.createHash('sha256')
			.update('crew-effort-ws:CommFootprintApp')
			.digest('hex')
			.slice(0, 16);
		const regHash = crypto
			.createHash('sha256')
			.update('crew-effort-ws:DefenseFootprintApp')
			.digest('hex')
			.slice(0, 16);

		// Inject in-memory ledger snapshot with commercial and CMMC enclave compartments
		const ledgerSnapshotOverride = buildServiceLedgerResolver({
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
					updatedAtMs: nowMs,
				},
				{
					effortId: 'eff-reg-fp',
					teamId: 'team-cmmc',
					title: 'Regulated Work',
					domain: 'sec',
					workspaceLabel: 'DefenseFootprintApp',
					workspaceHash: regHash,
					activePersona: 'tinfoil',
					updatedAtMs: nowMs,
				},
			],
		});

		// Seed sessions_cache in crew-hq.sqlite with one commercial session and one regulated enclave session
		const hqDb = openNodeSqliteDb<SqliteLikeDb>(path.join(telemetryDir, 'crew-hq.sqlite'));
		hqDb.exec(`
			CREATE TABLE sessions_cache (
				session_key TEXT PRIMARY KEY NOT NULL,
				harness TEXT NOT NULL,
				mtime_ms INTEGER NOT NULL,
				file_size INTEGER NOT NULL,
				payload_json TEXT NOT NULL
			);
		`);
		hqDb.prepare('INSERT INTO sessions_cache VALUES (?, ?, ?, ?, ?)').run(
			'claude:comm-sess-1',
			'claude',
			nowMs - 5_000,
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
				endedAtUtc: new Date(nowMs - 5_000).toISOString(),
			})
		);
		hqDb.prepare('INSERT INTO sessions_cache VALUES (?, ?, ?, ?, ?)').run(
			'claude:reg-sess-1',
			'claude',
			nowMs - 4_000,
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
				endedAtUtc: new Date(nowMs - 4_000).toISOString(),
			})
		);
		hqDb.close();

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			ledgerSnapshotOverride,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			now: () => nowMs,
		});
		activeServices.push(service);

		const commAll = service.getModelEfficacyReport({ workspaceScope: 'all' });
		expect(commAll.sessionFootprint.map((f) => f.model)).toEqual(['claude-sonnet-4-6']);
		expect(commAll.sessionFootprint[0].costUsd).toBe(0.42);

		const commCurrentReg = service.getModelEfficacyReport({
			workspaceScope: 'current',
			workspaceHash: regHash,
		});
		expect(commCurrentReg.sessionFootprint).toEqual([]);

		const enclaveAll = service.getModelEfficacyReport({
			workspaceScope: 'all',
			enclaveId: 'enclave-cmmc-fp',
		});
		expect(enclaveAll.sessionFootprint.map((f) => f.model)).toEqual(['claude-opus-4-6']);
		expect(enclaveAll.sessionFootprint[0].costUsd).toBe(3.15);

		// resetModelProfile forwards expectedUpdatedAt and rejects stale resets without deleting newer edits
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

		const staleReset = service.resetModelProfile({
			modelKey: 'claude-opus-4-6',
			expectedUpdatedAt: edit1.updatedAt,
		});
		expect(staleReset.ok).toBe(false);
		expect(staleReset.removed).toBe(false);

		const validReset = service.resetModelProfile({
			modelKey: 'claude-opus-4-6',
			expectedUpdatedAt: edit2.updatedAt,
		});
		expect(validReset.ok).toBe(true);
		expect(validReset.removed).toBe(true);
	});

	it('selects matching board by BOTH workspaceHash and flashmobSlug when exporting a DAG playbook', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const wsOtherDir = path.join(tmpDir, 'ws-other-listed-first');
		const wsTargetDir = path.join(tmpDir, 'ws-target-listed-second');
		const sharedSlug = 'shared-playbook-slug';

		fs.mkdirSync(path.join(wsOtherDir, '.crew', 'flashmob', sharedSlug), { recursive: true });
		fs.mkdirSync(path.join(wsTargetDir, '.crew', 'flashmob', sharedSlug), { recursive: true });

		fs.writeFileSync(
			path.join(wsOtherDir, '.crew', 'flashmob', sharedSlug, 'board.md'),
			[
				`<!-- crew-board:v1 flashmob=${sharedSlug} -->`,
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-a code @verifier-a verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=worker-a -->',
				'You are NeckBeard (code) in flashmob shared-playbook-slug.',
				'Goal: OTHER_WORKSPACE_SECRET_GOAL_MUST_NOT_LEAK',
				'You own: src/other.ts',
				'<!-- /post -->',
				'<!-- post 3 from=coordinator to=verifier-a -->',
				'You are EdgeLord (verify) in flashmob shared-playbook-slug.',
				'Check these workers: worker-a',
				'<!-- /post -->',
				'<!-- post 4 from=verifier-a to=worker-a -->',
				'[EDGELORD-REPORT] APPROVED cleanly.',
				'<!-- /post -->',
			].join('\n'),
			'utf8'
		);
		fs.writeFileSync(
			path.join(wsTargetDir, '.crew', 'flashmob', sharedSlug, 'board.md'),
			[
				`<!-- crew-board:v1 flashmob=${sharedSlug} -->`,
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-a code @verifier-a verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=worker-a -->',
				'You are NeckBeard (code) in flashmob shared-playbook-slug.',
				'Goal: TARGET_WORKSPACE_EXPECTED_GOAL',
				'You own: src/target.ts',
				'<!-- /post -->',
				'<!-- post 3 from=coordinator to=verifier-a -->',
				'You are EdgeLord (verify) in flashmob shared-playbook-slug.',
				'Check these workers: worker-a',
				'<!-- /post -->',
				'<!-- post 4 from=verifier-a to=worker-a -->',
				'[EDGELORD-REPORT] APPROVED cleanly.',
				'<!-- /post -->',
			].join('\n'),
			'utf8'
		);

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-other', workspaceRoot: wsOtherDir },
				{ workspaceId: 'ws-target', workspaceRoot: wsTargetDir },
			],
			now: () => nowMs,
		});
		activeServices.push(service);

		const targetTasks = service.listTasks({ workspaceScope: 'all', limit: 20 });
		const targetTask = targetTasks.find(
			(t) => t.flashmobSlug === sharedSlug && t.workspaceLabel === 'ws-target-listed-second'
		);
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
		const store = makeMemorySettingsStore({
			encoreFeatures: { crew: true },
			crewSettings: { defaultBanterLevel: 'playful', banterMode: 'ai_spiced' },
		});
		const wsAlphaDir = path.join(tmpDir, 'ws-banter-alpha');
		const wsBetaDir = path.join(tmpDir, 'ws-banter-beta');
		fs.mkdirSync(wsAlphaDir, { recursive: true });
		fs.mkdirSync(wsBetaDir, { recursive: true });

		const capturedPrompts: string[] = [];
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			setupCommandRunner: fastSetupCommandRunner,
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
			now: () => Date.parse('2026-12-10T18:00:00.000Z') + capturedPrompts.length * 1000,
		});
		activeServices.push(service);
		await service.refresh();

		const alphaHash = resolveCrewWorkspaceHash(wsAlphaDir);
		const betaHash = resolveCrewWorkspaceHash(wsBetaDir);

		await service.triggerBanter({
			kind: 'watercooler',
			personaId: 'edgelord',
			workspaceHash: alphaHash,
			userMessage: 'Alpha secret topic',
			ai: true,
		});
		await service.triggerBanter({
			kind: 'watercooler',
			personaId: 'edgelord',
			workspaceHash: betaHash,
			userMessage: 'Beta fresh topic',
			ai: true,
		});

		expect(capturedPrompts).toHaveLength(2);
		expect(capturedPrompts[1]).toContain('ws-banter-beta');
		expect(capturedPrompts[1]).not.toContain('ALPHA_WORKSPACE_BANTER_REPLY');
		expect(capturedPrompts[1]).not.toContain('Alpha secret topic');
	});

	it('fails closed for mixed commercial + withheld-regulated workspaces across tasks, graphs, pushbacks, diff attribution, and mirror egress', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const mixedWsDir = path.join(tmpDir, 'ws-mixed-commercial-cmmc');
		const pureCommWsDir = path.join(tmpDir, 'ws-pure-commercial');
		fs.mkdirSync(path.join(mixedWsDir, '.crew', 'flashmob', 'mixed-secret-fm'), {
			recursive: true,
		});
		fs.mkdirSync(path.join(pureCommWsDir, '.crew', 'flashmob', 'comm-open-fm'), {
			recursive: true,
		});

		const mixedBoardMd = [
			'<!-- crew-board:v1 flashmob=mixed-secret-fm -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @worker-mix code @verifier-mix verify',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=worker-mix -->',
			'You are NeckBeard (code) in flashmob mixed-secret-fm.',
			'Goal: CLASSIFIED_MIXED_WORKSPACE_BOARD_GOAL',
			'You own: src/classified-module.ts',
			'<!-- /post -->',
			'<!-- post 3 from=verifier-mix to=coordinator -->',
			'[CREW-PUSHBACK id=PB-MIXED-SECRET severity=critical]',
			'Do not ship classified payload outside enclave.',
			'<!-- /post -->',
		].join('\n');
		fs.writeFileSync(
			path.join(mixedWsDir, '.crew', 'flashmob', 'mixed-secret-fm', 'board.md'),
			mixedBoardMd,
			'utf8'
		);

		const commBoardMd = [
			'<!-- crew-board:v1 flashmob=comm-open-fm -->',
			'<!-- post 1 from=coordinator to=all -->',
			'Roster: @worker-comm code',
			'<!-- /post -->',
			'<!-- post 2 from=coordinator to=worker-comm -->',
			'You are Hipster (code) in flashmob comm-open-fm.',
			'Goal: COMMERCIAL_PUBLIC_BOARD_GOAL',
			'You own: src/public-ui.tsx',
			'<!-- /post -->',
			'<!-- post 3 from=worker-comm to=coordinator -->',
			'[CREW-PUSHBACK id=PB-COMM-OPEN severity=strategic]',
			'Confirm commercial UI copy.',
			'<!-- /post -->',
		].join('\n');
		fs.writeFileSync(
			path.join(pureCommWsDir, '.crew', 'flashmob', 'comm-open-fm', 'board.md'),
			commBoardMd,
			'utf8'
		);

		const mixedHash = resolveCrewWorkspaceHash(mixedWsDir);
		const commHash = resolveCrewWorkspaceHash(pureCommWsDir);

		// Inject in-memory ledger snapshot where mixedWsDir has BOTH a commercial effort AND a regulated CMMC effort.
		// The withheld regulated effort MUST override the commercial entry fail-closed.
		const ledgerSnapshotOverride = buildServiceLedgerResolver({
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
					updatedAtMs: nowMs,
				},
				{
					effortId: 'eff-mixed-reg',
					teamId: 'team-cmmc',
					title: 'Classified Effort In Same Workspace',
					domain: 'sec',
					workspaceLabel: 'ws-mixed-commercial-cmmc',
					workspaceHash: mixedHash,
					activePersona: 'edgelord',
					updatedAtMs: nowMs,
				},
				{
					effortId: 'eff-pure-comm',
					teamId: 'team-comm',
					title: 'Pure Commercial Effort',
					workspaceLabel: 'ws-pure-commercial',
					workspaceHash: commHash,
					activePersona: 'hipster',
					updatedAtMs: nowMs,
				},
			],
		});

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			ledgerSnapshotOverride,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-mixed', workspaceRoot: mixedWsDir },
				{ workspaceId: 'ws-comm', workspaceRoot: pureCommWsDir },
			],
			now: () => nowMs,
		});
		activeServices.push(service);
		await service.refresh();

		const tasks = service.listTasks({ workspaceScope: 'all', limit: 20 });
		expect(tasks.map((t) => t.flashmobSlug)).toEqual(['comm-open-fm']);

		const mixedGraph = service.getTaskGraph({ taskId: `${mixedHash}:mixed-secret-fm` });
		expect(mixedGraph).toBeNull();
		expect(service.getTaskGraph({ taskId: 'mixed-secret-fm' })).toBeNull();

		const pushbacks = service.listPushbacks({ workspaceScope: 'all', includeResolved: true });
		expect(pushbacks.map((p) => p.pushbackId)).toEqual(['PB-COMM-OPEN']);

		const egress = service.buildLocalMirrorEgressSnapshot({ maxTasks: 16, includeRoster: true });
		const egressJson = JSON.stringify(egress);
		expect(egressJson).toContain('comm-open-fm');
		expect(egressJson).not.toContain('mixed-secret-fm');
		expect(egressJson).not.toContain('CLASSIFIED_MIXED_WORKSPACE_BOARD_GOAL');
		expect(egressJson).not.toContain('PB-MIXED-SECRET');

		const diffAttr = await service.getDiffAttribution({
			cwd: mixedWsDir,
			files: ['src/classified-module.ts'],
		});
		expect(Object.keys(diffAttr.files)).toEqual([]);
	});

	it('getDiffAttribution scans explicit workspace B instead of falling back to open workspace A', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const wsADir = path.join(tmpDir, 'ws-diff-alpha');
		const wsBDir = path.join(tmpDir, 'ws-diff-beta');
		fs.mkdirSync(path.join(wsADir, '.crew', 'flashmob', 'fm-alpha'), { recursive: true });
		fs.mkdirSync(path.join(wsBDir, '.crew', 'flashmob', 'fm-beta'), { recursive: true });

		fs.writeFileSync(
			path.join(wsADir, '.crew', 'flashmob', 'fm-alpha', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=fm-alpha -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-a code',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=worker-a -->',
				'You are NeckBeard (code) in flashmob fm-alpha.',
				'You own: src/shared.ts',
				'<!-- /post -->',
			].join('\n'),
			'utf8'
		);
		fs.writeFileSync(
			path.join(wsBDir, '.crew', 'flashmob', 'fm-beta', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=fm-beta -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-b design',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=worker-b -->',
				'You are Hipster (design) in flashmob fm-beta.',
				'You own: src/shared.ts',
				'<!-- /post -->',
			].join('\n'),
			'utf8'
		);

		// Only workspace A is open in active workspaces
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-a', workspaceRoot: wsADir }],
			now: () => nowMs,
		});
		activeServices.push(service);
		await service.refresh();

		const diffB = await service.getDiffAttribution({
			cwd: wsBDir,
			files: ['src/shared.ts'],
		});
		expect(diffB.workspaceHash).toBe(resolveCrewWorkspaceHash(wsBDir));
		expect(diffB.workspaceLabel).toBe('ws-diff-beta');
		expect(Object.keys(diffB.files)).toEqual(['src/shared.ts']);
		expect(diffB.files['src/shared.ts']?.authorPersonaId).toBe('hipster');
		expect(diffB.files['src/shared.ts']?.flashmobSlug).toBe('fm-beta');
		expect(diffB.files['src/shared.ts']?.authorPersonaId).not.toBe('neckbeard');
	});

	it('refreshHighlight preserves Sanitized Share Mode codenames and scrubs raw workspace names', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const secretWsDir = path.join(tmpDir, 'UltraSecretProjectOrion');
		fs.mkdirSync(path.join(secretWsDir, '.crew', 'flashmob', 'orion-launch'), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(secretWsDir, '.crew', 'flashmob', 'orion-launch', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=orion-launch -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-nb code @verifier-el verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=worker-nb -->',
				'You are NeckBeard (code) in flashmob orion-launch.',
				'Goal: Ship UltraSecretProjectOrion core module',
				'You own: src/core.ts',
				'<!-- /post -->',
				'<!-- post 3 from=verifier-el to=worker-nb -->',
				'[EDGELORD-REPORT] APPROVED vv=14 signed_by=rainmaker for UltraSecretProjectOrion',
				'<!-- /post -->',
			].join('\n'),
			'utf8'
		);

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-orion', workspaceRoot: secretWsDir }],
			now: () => nowMs,
		});
		activeServices.push(service);
		await service.refresh();

		const wsHash = resolveCrewWorkspaceHash(secretWsDir);
		const sanitizedHighlight = await service.refreshHighlight({
			personaId: 'neckbeard',
			horizon: 'week',
			workspaceHash: wsHash,
			workspaceScope: 'current',
			sanitized: true,
		});
		const serialized = JSON.stringify(sanitizedHighlight);
		expect(serialized).not.toContain('UltraSecretProjectOrion');
		expect(serialized).not.toContain(secretWsDir);
	});

	it('runCrewChaosDrill distinguishes Windows EPERM symlink capability restrictions and still runs the independent SQLite busy probe', async () => {
		const epermSymlink = () => {
			const err = new Error('operation not permitted, symlink') as NodeJS.ErrnoException;
			err.code = 'EPERM';
			throw err;
		};
		const winReport = await runCrewChaosDrill({
			platform: 'win32',
			symlinkSync: epermSymlink,
		});
		expect(winReport.passed).toBe(true);
		expect(winReport.summary).toContain('skipped');
		const symlinkCheck = winReport.checks.find((c) => c.id === 'symlink_secret');
		expect(symlinkCheck?.passed).toBe(true);
		expect(symlinkCheck?.detail).toContain('EPERM');
		const walBusyCheck = winReport.checks.find((c) => c.id === 'sqlite_wal_busy');
		expect(walBusyCheck?.passed).toBe(true);
		expect(walBusyCheck?.detail).toContain('status=busy');
		expect(walBusyCheck?.detail).toContain('skipped');
	});

	it('excludes older commercial watchdog alerts from enclave standups even when the workspace later joins that enclave', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const sharedWsDir = path.join(tmpDir, 'ws-later-enclave');
		fs.mkdirSync(sharedWsDir, { recursive: true });
		const sharedWsHash = resolveCrewWorkspaceHash(sharedWsDir);

		// Inject in-memory ledger snapshot where sharedWsHash belongs to enclave-sec-01
		fs.mkdirSync(configDir, { recursive: true });
		const ledgerSnapshotOverride = buildServiceLedgerResolver({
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
					updatedAtMs: nowMs - 10_000,
				},
			],
		});

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			ledgerSnapshotOverride,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-enc', workspaceRoot: sharedWsDir }],
			now: () => nowMs,
		});
		activeServices.push(service);
		await service.refresh();

		// 1. Emit an old commercial alert (enclaveId: null) for sharedWsHash
		service.evaluateWatchdogTurn({
			runOrSliceKey: 'slice-old-commercial',
			personaId: 'hipster',
			workspaceId: sharedWsHash,
			enclaveId: null,
			turnIndexInRun: 1,
			observedTurnBillable: 12_000,
			attemptCount: 4,
			verifiedValueVv: 0,
			runTurns: [{ billableTokens: 12_000, costUsd: 0.1, timestampMs: nowMs - 1000 }],
			baselineSamples: [],
			nowMs: nowMs - 1000,
		});

		// 2. Emit an authentic enclave alert tagged with enclave-sec-01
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
			runTurns: [{ billableTokens: 15_000, costUsd: 0.12, timestampMs: nowMs }],
			baselineSamples: [],
			nowMs,
		});

		const digest = await service.getStandupDigest({
			workspaceScope: 'all',
			enclaveId: 'enclave-sec-01',
			sanitized: false,
		});
		expect(digest.activeWatchdogFlags.map((f) => f.personaId)).toEqual(['edgelord']);
		expect(digest.activeWatchdogFlags.some((f) => f.personaId === 'hipster')).toBe(false);
	});

	it('isolates Watercooler triggerBanter and getBanterHistory from regulated enclave workspaces', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const regWsDir = path.join(tmpDir, 'ws-reg-watercooler');
		const commWsDir = path.join(tmpDir, 'ws-comm-watercooler');
		fs.mkdirSync(regWsDir, { recursive: true });
		fs.mkdirSync(commWsDir, { recursive: true });
		const regWsHash = resolveCrewWorkspaceHash(regWsDir);
		const commWsHash = resolveCrewWorkspaceHash(commWsDir);

		const ledgerSnapshotOverride = buildServiceLedgerResolver({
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
					updatedAtMs: nowMs,
				},
			],
		});

		// Pre-seed a regulated banter row directly into crew-cache.sqlite to test read-path filtering too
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
			createdAtMs: nowMs - 5000,
		});
		seedCache.close();

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			ledgerSnapshotOverride,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-reg', workspaceRoot: regWsDir },
				{ workspaceId: 'ws-comm', workspaceRoot: commWsDir },
			],
			now: () => nowMs,
		});
		activeServices.push(service);
		await service.refresh();

		// triggerBanter on regulated workspace MUST be blocked before persistence
		await expect(
			service.triggerBanter({
				kind: 'watercooler',
				personaId: 'neckbeard',
				workspaceHash: regWsHash,
				userMessage: 'Any CMMC details?',
			})
		).rejects.toThrow(/regulated enclave/i);

		// triggerBanter on commercial workspace succeeds
		const okBanter = await service.triggerBanter({
			kind: 'watercooler',
			personaId: 'neckbeard',
			workspaceHash: commWsHash,
			userMessage: 'How is the build?',
		});
		expect(okBanter.receiptRefs).toContain(`workspace:${commWsHash}`);

		// getBanterHistory / getWatercooler MUST withhold the pre-seeded regulated row
		const history = service.getBanterHistory({ limit: 50 });
		expect(history.some((e) => e.banterId === 'banter-reg-preseeded')).toBe(false);
		expect(JSON.stringify(history)).not.toContain('CLASSIFIED-WATERCOOLER');
		expect(history.some((e) => e.banterId === okBanter.banterId)).toBe(true);
	});

	it('wires production reconcileTimeoutStatus on CrewService and rejects cross-workspace ambiguous pushbacks', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const wsOneDir = path.join(tmpDir, 'ws-pb-one');
		const wsTwoDir = path.join(tmpDir, 'ws-pb-two');
		for (const dir of [wsOneDir, wsTwoDir]) {
			fs.mkdirSync(path.join(dir, '.crew', 'flashmob', 'shared-slug'), { recursive: true });
			fs.writeFileSync(
				path.join(dir, '.crew', 'flashmob', 'shared-slug', 'board.md'),
				[
					'<!-- crew-board:v1 flashmob=shared-slug -->',
					'<!-- post 1 from=coordinator to=all -->',
					'Roster: @worker-el code',
					'<!-- /post -->',
					'<!-- post 2 from=worker-el to=coordinator -->',
					'[CREW-PUSHBACK severity=critical] Need approval on shared card',
					'<!-- /post -->',
				].join('\n'),
				'utf8'
			);
		}

		const fakeCrewBin = path.join(
			tmpDir,
			process.platform === 'win32' ? 'fake-crew-svc.exe' : 'fake-crew-svc'
		);
		fs.writeFileSync(fakeCrewBin, '#!/bin/sh\necho "{}"\n', 'utf8');
		if (process.platform !== 'win32') fs.chmodSync(fakeCrewBin, 0o755);

		let resolveCalls = 0;
		let statusProbeResponse: { exitCode: number; stdout: string } = {
			exitCode: 1,
			stdout: '',
		};
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			crewBinaryPath: fakeCrewBin,
			watchLedgerWal: false,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [
				{ workspaceId: 'ws-one', workspaceRoot: wsOneDir },
				{ workspaceId: 'ws-two', workspaceRoot: wsTwoDir },
			],
			cliBridgeExecRunner: async (_bin, argv) => {
				if (argv.includes('status')) {
					return {
						exitCode: statusProbeResponse.exitCode,
						stdout: statusProbeResponse.stdout,
						stderr: '',
						timedOut: false,
						notFound: false,
					};
				}
				resolveCalls += 1;
				if (resolveCalls === 1) {
					return {
						exitCode: null,
						stdout: '',
						stderr: '',
						timedOut: true,
						notFound: false,
						errorMessage: 'Timed out',
					};
				}
				return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
			},
			now: () => nowMs,
		});
		activeServices.push(service);
		await service.refresh();

		const wsOneHash = resolveCrewWorkspaceHash(wsOneDir);
		const listed = service.listPushbacks({ workspaceScope: 'all' });
		const sharedId = listed[0]?.pushbackId;
		expect(sharedId).toBeDefined();
		expect(listed.filter((p) => p.pushbackId === sharedId)).toHaveLength(2);

		// Omitting workspaceHash when two workspaces share pushbackId rejects as CONFLICT
		const ambiguous = await service.resolvePushback({
			pushbackId: sharedId!,
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(ambiguous.ok).toBe(false);
		expect(ambiguous.errorCode).toBe('CONFLICT');
		expect(resolveCalls).toBe(0);

		// First attempt on ws-one times out
		const timedOut = await service.resolvePushback({
			pushbackId: sharedId!,
			workspaceHash: wsOneHash,
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(timedOut.ok).toBe(false);
		expect(timedOut.errorCode).toBe('TIMEOUT');

		// While status probe fails/ambiguous, retry stays blocked
		const stillBlocked = await service.resolvePushback({
			pushbackId: sharedId!,
			workspaceHash: wsOneHash,
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(stillBlocked.ok).toBe(false);
		expect(stillBlocked.errorCode).toBe('CONFLICT');
		expect(resolveCalls).toBe(1);

		// An unscoped `{ status: 'open' }` response MUST NOT authorize retry when two workspaces share the card ID
		const wsTwoHash = resolveCrewWorkspaceHash(wsTwoDir);
		statusProbeResponse = { exitCode: 0, stdout: JSON.stringify({ status: 'open' }) };
		const stillBlockedUnscoped = await service.resolvePushback({
			pushbackId: sharedId!,
			workspaceHash: wsOneHash,
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(stillBlockedUnscoped.ok).toBe(false);
		expect(stillBlockedUnscoped.errorCode).toBe('CONFLICT');
		expect(resolveCalls).toBe(1);

		// A response bound to the OTHER workspace MUST ALSO stay blocked
		statusProbeResponse = {
			exitCode: 0,
			stdout: JSON.stringify({ status: 'open', workspaceHash: wsTwoHash }),
		};
		const stillBlockedWrongWs = await service.resolvePushback({
			pushbackId: sharedId!,
			workspaceHash: wsOneHash,
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(stillBlockedWrongWs.ok).toBe(false);
		expect(stillBlockedWrongWs.errorCode).toBe('CONFLICT');
		expect(resolveCalls).toBe(1);

		// Once crew CLI status probe confirms wsOne's card is still open with workspace identity, retry recovers cleanly
		statusProbeResponse = {
			exitCode: 0,
			stdout: JSON.stringify({ status: 'open', workspaceHash: wsOneHash }),
		};
		const recovered = await service.resolvePushback({
			pushbackId: sharedId!,
			workspaceHash: wsOneHash,
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(recovered.ok).toBe(true);
		expect(resolveCalls).toBe(2);

		// Positive control: an unambiguous single-workspace card ID recovers cleanly with `{ status: 'open' }`
		const wsUniqueDir = path.join(tmpDir, 'ws-pb-unique');
		fs.mkdirSync(path.join(wsUniqueDir, '.crew', 'flashmob', 'unique-slug'), { recursive: true });
		fs.writeFileSync(
			path.join(wsUniqueDir, '.crew', 'flashmob', 'unique-slug', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=unique-slug -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-el code',
				'<!-- /post -->',
				'<!-- post 2 from=worker-el to=coordinator -->',
				'[CREW-PUSHBACK severity=critical] Unique workspace card',
				'<!-- /post -->',
			].join('\n'),
			'utf8'
		);
		let uniqueResolveCalls = 0;
		const uniqueService = new CrewService({
			settingsStore: store,
			cacheDbPath: path.join(tmpDir, 'unique-reconcile-cache.sqlite'),
			configDirOverride: configDir,
			crewBinaryPath: fakeCrewBin,
			watchLedgerWal: false,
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
				if (uniqueResolveCalls === 1) {
					return {
						exitCode: null,
						stdout: '',
						stderr: '',
						timedOut: true,
						notFound: false,
						errorMessage: 'Timed out',
					};
				}
				return { exitCode: 0, stdout: '{}', stderr: '', timedOut: false, notFound: false };
			},
			now: () => nowMs,
		});
		activeServices.push(uniqueService);
		await uniqueService.refresh();
		const uniqueCard = uniqueService.listPushbacks({ workspaceScope: 'all' })[0]!;
		const uniqueTimedOut = await uniqueService.resolvePushback({
			pushbackId: uniqueCard.pushbackId,
			workspaceHash: uniqueCard.workspaceHash,
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(uniqueTimedOut.errorCode).toBe('TIMEOUT');
		const uniqueRecovered = await uniqueService.resolvePushback({
			pushbackId: uniqueCard.pushbackId,
			workspaceHash: uniqueCard.workspaceHash,
			action: 'approve',
			expectedStatus: 'open',
		});
		expect(uniqueRecovered.ok).toBe(true);
		expect(uniqueResolveCalls).toBe(2);
	});

	it('reads and atomically updates CrewFlashMob runtime config files and blocks agent callers', () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
		});
		activeServices.push(service);

		const initial = service.getFlashMobConfig();
		expect(initial.turnCap.default_quit).toBe(true);
		expect(initial.autoUpdate.intervalHours).toBe(8);
		expect(initial.userStyle.enabled).toBe(false);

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
		expect(updated.turnCap.default_quit).toBe(false);
		expect(updated.turnCap.maxCapTurns).toBe(300);
		expect(updated.autoUpdate.intervalHours).toBe(24);
		expect(updated.autoUpdate.updatePersonas).toBe(false);
		expect(updated.userStyle.enabled).toBe(true);
		expect(updated.userStyle.thinkingStyle.depth).toBe('deep');
		expect(updated.userStyle.writingVoice.tone).toBe('direct and concise');

		// Agent actor is rejected fail-closed at service layer
		expect(() =>
			service.updateFlashMobConfig({ turnCap: { default_quit: true } }, 'agent-cli')
		).toThrow(/POLICY_DENIED/);
	});

	it('namespaces cached Tier A ledger runs by source path across configDirOverride switches and reconciles legacy tierA keys without double counting', async () => {
		const nowMs = Date.parse('2026-12-10T18:00:00.000Z');
		const cfgA = path.join(tmpDir, 'ledger-cfg-a');
		const cfgB = path.join(tmpDir, 'ledger-cfg-b');
		fs.mkdirSync(cfgA, { recursive: true });
		fs.mkdirSync(cfgB, { recursive: true });

		const buildLedger = (personaId: string, wsHash: string, vv: number) =>
			buildServiceLedgerResolver({
				teams: [['team-comm', 'Commercial', 'commercial', null]],
				efforts: [
					{
						effortId: 'eff-1',
						teamId: 'team-comm',
						title: `Effort for ${personaId}`,
						workspaceLabel: `Repo-${personaId}`,
						workspaceHash: wsHash,
						updatedAtMs: nowMs,
					},
				],
				runs: [['run-1', 'eff-1', personaId, 'standard', nowMs - 60_000, nowMs - 10_000]],
				stats: [
					{
						statId: 1,
						runId: 'run-1',
						effortId: 'eff-1',
						personaId,
						vv,
						createdAtMs: nowMs - 10_000,
					},
				],
			});

		const resolverA = buildLedger('neckbeard', 'ws-ledger-a', 10);
		const resolverB = buildLedger('edgelord', 'ws-ledger-b', 25);

		// Pre-seed a legacy unscoped `tierA:1` row to verify upgrade reconciliation avoids double-counting
		const preCache = new CrewCacheDB(cacheDbPath);
		preCache.initialize();
		preCache.upsertLocalPersonaRun({
			localRunId: 'tierA:1',
			taskId: 'run-1',
			idempotencyKey: 'tierA:1',
			personaId: 'neckbeard',
			enclaveId: null,
			workspaceHash: 'ws-ledger-a',
			workspaceLabel: 'Repo-neckbeard',
			effortId: 'eff-1',
			effortLabel: 'Legacy Effort',
			flashmobSlug: null,
			sliceId: null,
			summary: 'Legacy row',
			sourceTier: 'A',
			workflowMode: 'standard',
			acceptedBy: 'rainmaker',
			tokensInput: 1000,
			tokensOutput: 500,
			tokensCacheRead: 0,
			tokensCacheWrite: 0,
			costUsd: 0.25,
			durationMs: 50_000,
			verifiedValueVv: 10,
			gatePassed: true,
			isRetryChurn: false,
			bloatCutUsd: 0,
			slicesVerified: 1,
			frictionRemoved: 0,
			vectorsBlocked: 0,
			invariantsLocked: 0,
			rootCausesResolved: 0,
			liveGlassProofs: 0,
			openCriticalRisks: 0,
			receiptsJson: '[]',
			createdAtMs: nowMs - 10_000,
		});
		preCache.close();

		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: cfgA,
			watchLedgerWal: false,
			ledgerSnapshotOverride: (enclaveId, activeConfigDir) =>
				path.resolve(activeConfigDir) === path.resolve(cfgB)
					? resolverB(enclaveId)
					: resolverA(enclaveId),
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [],
			now: () => nowMs,
		});
		activeServices.push(service);
		service.updateSettings({ workspaceScope: 'all' });

		// 1. Config A: neckbeard has 10 VV (legacy tierA:1 reconciled, NOT 20!), edgelord has 0
		const rosterA = service.getRoster({ workspaceScope: 'all' });
		expect(rosterA.find((p) => p.id === 'neckbeard')?.vvuStats.totalVvu).toBe(10);
		expect(rosterA.find((p) => p.id === 'neckbeard')?.vvuStats.runsCount).toBe(1);
		expect(rosterA.find((p) => p.id === 'edgelord')?.vvuStats.totalVvu).toBe(0);

		// Replaying stat 1 from Config A updates the same single row
		await service.refresh();
		const rosterAReplay = service.getRoster({ workspaceScope: 'all' });
		expect(rosterAReplay.find((p) => p.id === 'neckbeard')?.vvuStats.totalVvu).toBe(10);
		expect(rosterAReplay.find((p) => p.id === 'neckbeard')?.vvuStats.runsCount).toBe(1);

		// 2. Switch configDirOverride to Config B (also has stat_id = '1', but for edgelord = 25 VV)
		service.updateSettings({ configDirOverride: cfgB });
		const rosterB = service.getRoster({ workspaceScope: 'all' });
		expect(rosterB.find((p) => p.id === 'edgelord')?.vvuStats.totalVvu).toBe(25);
		expect(rosterB.find((p) => p.id === 'edgelord')?.vvuStats.runsCount).toBe(1);
		expect(rosterB.find((p) => p.id === 'neckbeard')?.vvuStats.totalVvu).toBe(0);

		// 3. Switch back to Config A: neckbeard's 10 VV is preserved intact, edgelord is 0
		service.updateSettings({ configDirOverride: cfgA });
		const rosterABack = service.getRoster({ workspaceScope: 'all' });
		expect(rosterABack.find((p) => p.id === 'neckbeard')?.vvuStats.totalVvu).toBe(10);
		expect(rosterABack.find((p) => p.id === 'neckbeard')?.vvuStats.runsCount).toBe(1);
		expect(rosterABack.find((p) => p.id === 'edgelord')?.vvuStats.totalVvu).toBe(0);
	});

	it('keeps Watercooler chat deterministic under default banterMode even when a zero-tool CLI is detected and userMessage/ai flags are passed', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const groomSpy = vi.fn(async () => 'AI reply that must not run under deterministic default');
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			synthesizer: {
				resolveAgent: () => ({ id: 'claude-code', noToolsArgs: ['--tools', ''] }),
				groom: groomSpy,
			},
			now: () => Date.parse('2026-12-10T18:00:00.000Z'),
		});
		activeServices.push(service);
		await service.refresh();

		// Default banterMode is 'deterministic'
		expect(service.getSettings().banterMode).toBe('deterministic');
		const detEvent = await service.triggerBanter({
			kind: 'watercooler',
			personaId: 'edgelord',
			userMessage: 'Hey EdgeLord, how do you review PRs?',
			ai: true,
		});
		expect(detEvent.mode).toBe('deterministic');
		expect(groomSpy).not.toHaveBeenCalled();

		// Explicitly opting into 'ai_spiced' unlocks zero-tool AI synthesis when requested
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
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		let markCloneEntered!: () => void;
		const cloneEntered = new Promise<void>((r) => {
			markCloneEntered = r;
		});
		let finishChildGrace!: () => void;
		const childGrace = new Promise<void>((r) => {
			finishChildGrace = r;
		});
		let abortedSignalSeen = false;

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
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
					// Simulate child process termination grace period AFTER abort signal fires
					await childGrace;
					return { exitCode: 1, stdout: '', stderr: 'terminated', cancelled: true };
				}
				return { exitCode: 0, stdout: 'v22.5.0', stderr: '' };
			},
		});
		activeServices.push(service);
		const hooks = createCrewSupervisorHooks(() => service);

		// Idle stopAll completes immediately in 'stopped' state
		expect(service.getLifecycleState()).toBe('stopped');
		hooks.stopAll();
		expect(service.getLifecycleState()).toBe('stopped');
		expect(service.isStopping()).toBe(false);

		// Start service and launch an active setup install
		await service.start();
		expect(service.getLifecycleState()).toBe('running');
		const installPromise = service.installCrew({ preset: 'founding-5', antigravityMode: 'skills' });
		await cloneEntered;
		expect(service.getOpenHandleCounts().installInFlight).toBe(true);

		// Trigger teardown while child is still in its termination grace period
		hooks.stopAll();
		expect(abortedSignalSeen).toBe(true);
		expect(service.isStarted()).toBe(false);
		expect(service.getLifecycleState()).toBe('stopping');
		expect(service.isStopping()).toBe(true);
		expect(service.getOpenHandleCounts().installInFlight).toBe(true);

		// Starting another install while cleanup is still running MUST fail closed
		await expect(
			service.installCrew({ preset: 'founding-5', antigravityMode: 'skills' })
		).rejects.toThrow(/still stopping|already in progress/i);

		// Finish child grace period -> transitions cleanly from 'stopping' to 'stopped'
		finishChildGrace();
		await expect(installPromise).rejects.toThrow(/cancelled/i);
		await service.waitForStop();
		expect(service.getLifecycleState()).toBe('stopped');
		expect(service.isStopping()).toBe(false);
		expect(service.getOpenHandleCounts().installInFlight).toBe(false);
	});

	it('populates gateLedgerBadge on CrewDossier from audited persona telemetry', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		let activeBadgeSnapshot: CrewLedgerSnapshot = createEmptyCrewLedgerSnapshot(null);
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			ledgerSnapshotOverride: () => activeBadgeSnapshot,
			setupCommandRunner: fastSetupCommandRunner,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			now: () => Date.parse('2026-12-10T18:00:00.000Z'),
		});
		activeServices.push(service);
		await service.refresh();

		// Persona with no audited runs reports UNVERIFIED on CrewDossier
		const unverifiedDossier = await service.getDossier({
			personaId: 'hipster',
			workspaceScope: 'all',
		});
		expect(unverifiedDossier.gateLedgerBadge).toBe('UNVERIFIED');

		// Inject an audited verified run -> BULLETPROOF badge propagates to CrewDossier
		const badgeNowMs = Date.parse('2026-12-10T18:00:00.000Z');
		activeBadgeSnapshot = buildServiceLedgerResolver({
			teams: [['team-comm', 'Commercial', 'commercial', null]],
			efforts: [
				{
					effortId: 'eff-1',
					teamId: 'team-comm',
					title: 'Verified Effort',
					workspaceLabel: 'ws-1',
					workspaceHash: resolveCrewWorkspaceHash(workspaceDir),
					updatedAtMs: badgeNowMs,
				},
			],
			runs: [
				['task-1', 'eff-1', 'neckbeard', 'standard', badgeNowMs - 65_000, badgeNowMs - 60_000],
			],
			stats: [
				{
					statId: 1,
					runId: 'task-1',
					effortId: 'eff-1',
					personaId: 'neckbeard',
					acceptedBy: 'edgelord',
					gatePassed: 1,
					isRetryChurn: 0,
					vv: 12,
					tokensInput: 1000,
					tokensOutput: 500,
					costUsd: 0.05,
					createdAtMs: badgeNowMs - 60_000,
				},
			],
		})(null);

		await service.refresh();
		const verifiedDossier = await service.getDossier({
			personaId: 'neckbeard',
			workspaceScope: 'all',
		});
		expect(verifiedDossier.gateLedgerBadge).toBe('BULLETPROOF');
	});

	it('CodeRabbit I1: keeps hashless historical live runs out of workspace-attributed totals and avoids double-counting live board rows', () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const nowMs = Date.now() + 60_000;
		const telemetryDir = path.join(configDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });

		// Create a live FlashMob board in workspaceDir
		const liveBoardDir = path.join(workspaceDir, '.crew', 'flashmob', 'live-dedup-board');
		fs.mkdirSync(liveBoardDir, { recursive: true });
		fs.writeFileSync(
			path.join(liveBoardDir, 'plan.json'),
			JSON.stringify({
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
			}),
			'utf8'
		);
		fs.writeFileSync(
			path.join(liveBoardDir, 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=live-dedup-board -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @worker-a implement @verifier-1 verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=worker-a -->',
				'You own: src/a.ts',
				'<!-- /post -->',
				'<!-- post 3 from=coordinator to=verifier-1 -->',
				'Check these workers: worker-a',
				'<!-- /post -->',
				'<!-- post 4 from=verifier-1 to=worker-a -->',
				'APPROVED',
				'<!-- /post -->',
			].join('\n'),
			'utf8'
		);

		// Seed model-runs.json with:
		// 1. A hashless historical live_flashmob row (same slug, no workspace_hash)
		// 2. A hashless historical live_session row (no workspace_hash)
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

		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			homeDir: path.join(tmpDir, 'fake-home'),
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
			now: () => nowMs,
		});
		activeServices.push(service);

		// Current workspace scope MUST exclude both hashless historical workspace runs (keeping only the synthesized live board row)
		const currentReport = service.getModelEfficacyReport({ workspaceScope: 'current' });
		expect(currentReport.totalRuns).toBe(1);
		expect(currentReport.byModel.some((m) => m.modelId === 'gpt-5-codex')).toBe(false);

		// All-workspaces scope MUST NOT double-count the hashless live_flashmob row alongside the synthesized live board row
		const allReport = service.getModelEfficacyReport({ workspaceScope: 'all' });
		const liveBoardRuns = Object.values(allReport.cells)
			.flatMap((c) => c.runs)
			.filter((r) => r.runSource === 'live_flashmob');
		expect(liveBoardRuns).toHaveLength(1);
		expect(liveBoardRuns[0].runId).toContain(':live-dedup-board:worker-a');
	});

	it('CodeRabbit I4, O7 & BoundedDedupSet: uses explicit completion status, redacts roster secrets before clipping, and bounds dedup memory', () => {
		// I4: resolveCrewGraphTaskStatus never treats unfinished progress as completed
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

		// O7: DLP redacts multi-line PEM blocks and long API keys BEFORE flattening and clipping
		const rosterCache = new CrewCacheDB(path.join(tmpDir, 'roster-o7.sqlite'));
		rosterCache.initialize();
		try {
			const roster = new CrewRosterService(rosterCache);
			const longSecretToken = ['ghp', '1234567890abcdefghijklmnopqrstuv123456'].join('_');
			const nickPref = roster.setNickname('neckbeard', `Lead ${longSecretToken}`);
			expect(nickPref.nickname).not.toContain('ghp_');
			expect(nickPref.nickname).not.toContain('1234567890');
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
			expect(kudos.commendation.note).not.toContain('PRIVATE KEY');
			expect(kudos.commendation.note).not.toContain('MIIEvQIBADAN');
			expect(kudos.commendation.taskTitle).not.toContain('ghp_');
			expect(kudos.commendation.taskTitle).not.toContain('1234567890');
		} finally {
			rosterCache.close();
		}

		// Memory leak guard: BoundedDedupSet caps entries and evicts oldest
		const dedup = new BoundedDedupSet(20);
		for (let i = 0; i < 50; i += 1) {
			dedup.add(`entity-${i}`);
		}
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

				// Nickname edit alone preserves default benched/banter inheritance
				roster.setNickname('edgelord', '  RedTeam /Users/alice/x  ', 'ws-1', 1000);
				const mergedBefore = roster.mergeRosterProfiles(personas, {
					scopeKey: 'ws-1',
					defaultBanterLevel: 'off',
					sidecars,
				});
				const elBefore = mergedBefore.find((p) => p.id === 'edgelord')!;
				expect(elBefore.nickname).not.toContain('/Users/alice');
				expect(elBefore.hired).toBe(false);
				expect(elBefore.banterLevel).toBe('off');

				// Explicit hire, alter-ego, banterLevel, kudos + Manager Stamp without touching VV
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
				const social = roster.getSocialStats('edgelord', 20, {
					excludeWorkspaceHashes: new Set(['ws-reg']),
				});
				expect(social.kudosCount).toBe(1);
				expect(social.managerStamp?.label).toBe('MVP');

				const superlatives = computeWeeklySuperlatives({
					rainmaker: {
						personaId: 'rainmaker',
						provenanceSources: ['crew_ledger'],
						auditedMetrics: sampleMetrics({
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
						gateLedgerBadge: 'BULLETPROOF',
						candidates: [],
						recentEfforts: [],
						unverifiedEvents: [],
					},
					edgelord: {
						personaId: 'edgelord',
						provenanceSources: ['crew_ledger'],
						auditedMetrics: sampleMetrics({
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
						gateLedgerBadge: 'BULLETPROOF',
						candidates: [],
						recentEfforts: [],
						unverifiedEvents: [],
					},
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

				// Sanitizer: strips images, scripts, secrets, clamps <= 280, linear on 32k unmatched openers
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

				// Suppression on active error/pushback, cooldown, PIP grounding, fail-closed without noToolsArgs
				const groomSpy = vi.fn(async (_req: ZeroToolGroomRequest) => 'Should not run');
				const engine = new CrewBanterEngine({
					cacheDb,
					pokeCooldownMs: 5_000,
					synthesizer: { resolveAgent: () => ({ id: 'codex', noToolsArgs: [] }), groom: groomSpy },
				});
				expect(
					(
						await engine.generate({
							kind: 'poke',
							persona: edgelord,
							globalBanterLevel: 'playful',
							allowAiBanter: false,
							hasActiveError: true,
							nowMs: 10_000,
						})
					).ok
				).toBe(false);
				expect(
					(
						await engine.generate({
							kind: 'poke',
							persona: edgelord,
							globalBanterLevel: 'playful',
							allowAiBanter: false,
							nowMs: 20_000,
						})
					).ok
				).toBe(true);
				expect(
					(
						await engine.generate({
							kind: 'poke',
							persona: edgelord,
							globalBanterLevel: 'playful',
							allowAiBanter: false,
							nowMs: 22_000,
						})
					).ok
				).toBe(false);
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

				// Quota release on resolveAgent throw + isolated tmpdir + workspace-scoped Watercooler history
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
				expect(captured[0].disableTools).toBe(true);
				expect(captured[0].requireDisabledTools).toBe(true);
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
