import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
	CrewService,
	createCrewSupervisorHooks,
	type CrewExecFileRequest,
	type CrewExecFileResult,
	type CrewSettingsStore,
} from '../../../main/crew';
import { hasForbiddenCrewDtoKeys, isCrewDossierFirewallIntact } from '../../../shared/crew';
import type { CrewStateDelta } from '../../../shared/crew/types';

function makeMemorySettingsStore(initial: Record<string, unknown> = {}): CrewSettingsStore {
	const map = new Map<string, unknown>(Object.entries(initial));
	return {
		get: (key: string) => map.get(key),
		set: (key: string, value: unknown) => {
			map.set(key, value);
		},
	};
}

function collectTsFiles(dir: string): string[] {
	const out: string[] = [];
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...collectTsFiles(full));
		} else if (entry.name.endsWith('.ts')) {
			out.push(full);
		}
	}
	return out;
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
				'[EDGELORD-REPORT] APPROVED cleanly for /Users/alice/secret/repo ghp_1234567890abcdefghijklmnopqrstuv',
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

		const setupRunner = vi.fn(async (req: CrewExecFileRequest): Promise<CrewExecFileResult> => {
			invokedCommands.push(`${req.command} ${req.args.join(' ')}`);
			if (req.command === 'git' && req.args[0] === 'clone') {
				return new Promise<CrewExecFileResult>((resolvePromise) => {
					req.signal?.addEventListener('abort', () => {
						installAborted = true;
						resolvePromise({ exitCode: 1, stdout: '', stderr: 'aborted', cancelled: true });
					});
				});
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
		await new Promise((r) => setTimeout(r, 30));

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
		await new Promise((r) => setTimeout(r, 15));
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

		await new Promise((r) => setTimeout(r, 310));
		expect(deltas).toHaveLength(1);

		// Pause when hidden/blurred -> mutations do NOT broadcast until resumed
		service.setVisibilityPaused(true);
		service.bench('neckbeard');
		await new Promise((r) => setTimeout(r, 310));
		expect(deltas).toHaveLength(1);

		// Resume -> flushes queued delta once
		service.setVisibilityPaused(false);
		expect(deltas).toHaveLength(2);
		unsub();
	});

	it('exports --sanitized executive dossiers (omitting socialStats by default) and diagrams with zero leaked secrets or canonical roots', async () => {
		const store = makeMemorySettingsStore({ encoreFeatures: { crew: true } });
		const service = new CrewService({
			settingsStore: store,
			cacheDbPath,
			configDirOverride: configDir,
			watchLedgerWal: false,
			getActiveWorkspaces: () => [{ workspaceId: 'ws-1', workspaceRoot: workspaceDir }],
		});
		activeServices.push(service);

		service.addKudos('edgelord', 'Caught secret /Users/alice/x', { stamp: 'MVP' });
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
		expect(svgExport.content).not.toContain('ghp_1234567890');
		expect(svgExport.content).not.toContain('/Users/alice');
	});

	it('runs end-to-end Chaos Drill returning BULLETPROOF and confirms entire src/main/crew/ is 100% Electron-free and dash-clean', async () => {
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

		// Verify EVERY file under src/main/crew/ has zero Electron imports and zero em/en dashes
		const crewMainFiles = collectTsFiles(path.resolve('src/main/crew'));
		expect(crewMainFiles.length).toBeGreaterThanOrEqual(15);
		for (const file of crewMainFiles) {
			const content = fs.readFileSync(file, 'utf8');
			expect(content, `${file} must have zero electron imports`).not.toMatch(
				/\bfrom\s+['"]electron['"]/
			);
			expect(content, `${file} must have zero em/en dashes`).not.toMatch(/[\u2013\u2014]/);
		}
	});
});
