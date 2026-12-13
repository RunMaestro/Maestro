/**
 * Phase 3-C Tests: Full `maestro-cli crew` command tree, offline + WS parity,
 * horizon short/long aliases, `dossier export --output --sanitized`, `diagram --at-step --format svg|mermaid`,
 * `chaos-drill`, `open crew --tab --persona`, and Encore-off hiding.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveEncoreFeatures } from '../../shared/encoreFeatureDefaults';
import { MaestroNotRunningError } from '../../cli/services/maestro-not-running';
import { listedSubcommands } from '../../cli/utils/encore-gate';
import type { CrewCommandRunner } from '../../main/crew';

const withMaestroClientMock = vi.fn();

vi.mock('../../cli/services/maestro-client', async () => {
	const actual = await vi.importActual<typeof import('../../cli/services/maestro-client')>(
		'../../cli/services/maestro-client'
	);
	return {
		...actual,
		withMaestroClient: (...args: unknown[]) => withMaestroClientMock(...args),
	};
});

import { CREW_AGENT_BLOCKED_WS_ACTIONS } from '../../shared/crew/ipc';
import { hashWorkspacePath } from '../../main/crew/path-safety';
import {
	CALLER_AGENT_ID_ENV_VAR,
	CALLER_AUTORUN_ID_ENV_VAR,
	CALLER_RUN_PROOF_FILE_ENV_VAR,
	CALLER_TAB_ID_ENV_VAR,
} from '../../shared/agentDelegation';
import {
	isAgentSubprocessCaller,
	normalizeCrewHorizon,
	normalizeCrewStamp,
	registerCrewCommands,
	runOfflineCrewAction,
	setCrewCliOfflineOverridesForTests,
} from '../../cli/commands/crew';
import { openModal } from '../../cli/commands/open-modal';

function makeStubRunner(): CrewCommandRunner {
	return async ({ command, args }) => {
		if (command === 'git' && args[0] === '--version') {
			return { stdout: 'git version 2.45.0\n', stderr: '', exitCode: 0 };
		}
		if (command === 'node' && args[0] === '--version') {
			return { stdout: 'v22.5.0\n', stderr: '', exitCode: 0 };
		}
		if (args.includes('doctor')) {
			return {
				stdout: JSON.stringify({ ok: true, issues: [], version: '1.0.0' }),
				stderr: '',
				exitCode: 0,
			};
		}
		if (args.includes('status')) {
			return { stdout: JSON.stringify({ ok: true, installed: true }), stderr: '', exitCode: 0 };
		}
		if (args.includes('plan')) {
			return {
				stdout: JSON.stringify({ ok: true, tasks: [{ id: 'smoke' }] }),
				stderr: '',
				exitCode: 0,
			};
		}
		return { stdout: JSON.stringify({ ok: true }), stderr: '', exitCode: 0 };
	};
}

class ProcessExitError extends Error {
	constructor(public readonly code: number) {
		super(`process.exit(${code})`);
	}
}

describe('CP-04-03: maestro-cli crew command tree & Encore hiding', () => {
	let tmpDir: string;
	let dataDir: string;
	let workspaceDir: string;
	let origUserData: string | undefined;
	let savedCallerEnv: Record<string, string | undefined>;
	let stdoutLines: string[];
	let stderrLines: string[];

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'crew-cli-test-'));
		dataDir = path.join(tmpDir, 'maestro-data');
		workspaceDir = path.join(tmpDir, 'repo-beta');
		fs.mkdirSync(dataDir, { recursive: true });
		fs.mkdirSync(path.join(workspaceDir, '.crew', 'flashmob', 'cli-demo'), { recursive: true });

		fs.writeFileSync(
			path.join(dataDir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: true } }, null, 2)
		);
		fs.writeFileSync(
			path.join(dataDir, 'maestro-sessions.json'),
			JSON.stringify(
				{
					sessions: [
						{
							id: 'agent-beta',
							name: 'Beta Agent',
							toolType: 'claude-code',
							cwd: workspaceDir,
						},
					],
				},
				null,
				2
			)
		);
		fs.writeFileSync(
			path.join(workspaceDir, '.crew', 'flashmob', 'cli-demo', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=cli-demo -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @rainmaker-1 value @hipster-1 verify',
				'<!-- /post -->',
				'<!-- post 2 from=coordinator to=rainmaker-1 -->',
				'You own: src/cli/commands/crew.ts',
				'<!-- /post -->',
				'<!-- post 3 from=rainmaker-1 to=coordinator -->',
				'[RAINMAKER-DONE] Delivered CLI parity tree.',
				'<!-- /post -->',
				'<!-- post 4 from=hipster-1 to=coordinator -->',
				'[HIPSTER-VERIFIED] APPROVED',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n')
		);

		origUserData = process.env.MAESTRO_USER_DATA;
		process.env.MAESTRO_USER_DATA = dataDir;
		const callerEnvKeys = [
			CALLER_AGENT_ID_ENV_VAR,
			CALLER_TAB_ID_ENV_VAR,
			CALLER_AUTORUN_ID_ENV_VAR,
			CALLER_RUN_PROOF_FILE_ENV_VAR,
			'MAESTRO_RUN_ID',
			'CREW_CONFIG_DIR',
			'HOME',
			'USERPROFILE',
			'XDG_CONFIG_HOME',
			'PATH',
		];
		savedCallerEnv = {};
		for (const key of callerEnvKeys) {
			savedCallerEnv[key] = process.env[key];
			delete process.env[key];
		}

		// Isolate offline tests from any developer Crew install or `crew` binary on PATH.
		const isolatedHomeDir = path.join(tmpDir, 'home');
		const isolatedCrewConfigDir = path.join(tmpDir, 'crew-config');
		const emptyBinDir = path.join(tmpDir, 'empty-bin');
		fs.mkdirSync(isolatedHomeDir, { recursive: true });
		fs.mkdirSync(isolatedCrewConfigDir, { recursive: true });
		fs.mkdirSync(emptyBinDir, { recursive: true });
		process.env.HOME = isolatedHomeDir;
		process.env.USERPROFILE = isolatedHomeDir;
		process.env.XDG_CONFIG_HOME = path.join(isolatedHomeDir, '.config');
		process.env.CREW_CONFIG_DIR = isolatedCrewConfigDir;
		process.env.PATH = emptyBinDir;

		setCrewCliOfflineOverridesForTests({
			setupCommandRunner: makeStubRunner(),
			homeDir: isolatedHomeDir,
		});

		// Default to offline fallback unless a test configures live WS client
		withMaestroClientMock.mockRejectedValue(
			new MaestroNotRunningError('no-discovery-file', 'Maestro is not running')
		);

		stdoutLines = [];
		stderrLines = [];
		vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
			stdoutLines.push(args.map((a) => String(a)).join(' '));
		});
		vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			stderrLines.push(args.map((a) => String(a)).join(' '));
		});
		vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
			throw new ProcessExitError(code ?? 0);
		}) as never);
	});

	afterEach(() => {
		setCrewCliOfflineOverridesForTests(null);
		if (origUserData === undefined) {
			delete process.env.MAESTRO_USER_DATA;
		} else {
			process.env.MAESTRO_USER_DATA = origUserData;
		}
		for (const [key, value] of Object.entries(savedCallerEnv)) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
		vi.restoreAllMocks();
		fs.rmSync(tmpDir, { recursive: true, force: true });
	});

	async function runCli(argv: string[], crewEnabled = true): Promise<string> {
		stdoutLines = [];
		stderrLines = [];
		const program = new Command();
		program.exitOverride();
		registerCrewCommands(program, resolveEncoreFeatures({ crew: crewEnabled }));
		await program.parseAsync(['node', 'maestro-cli', ...argv]);
		return stdoutLines.join('\n');
	}

	it('hides `crew` from --help and listedSubcommands while encoreFeatures.crew is off and refuses execution', async () => {
		fs.writeFileSync(
			path.join(dataDir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: false } })
		);

		const program = new Command();
		program.exitOverride();
		registerCrewCommands(program, resolveEncoreFeatures({ crew: false }));

		const visibleNames = listedSubcommands(program).map((c) => c.name());
		expect(visibleNames).not.toContain('crew');
		expect(program.helpInformation()).not.toContain('crew');

		// Running `crew status --json` while disabled fails closed with CREW_DISABLED
		await expect(
			program.parseAsync(['node', 'maestro-cli', 'crew', 'status', '--json'])
		).rejects.toThrow('process.exit(1)');
		const errPayload = JSON.parse(stdoutLines.join('\n')) as Record<string, unknown>;
		expect(errPayload.success).toBe(false);
		expect(errPayload.code).toBe('CREW_DISABLED');
	});

	it('normalizes both short and long horizon aliases and manager stamp slugs', () => {
		expect(normalizeCrewHorizon('day')).toBe('day');
		expect(normalizeCrewHorizon('1d')).toBe('day');
		expect(normalizeCrewHorizon('week')).toBe('week');
		expect(normalizeCrewHorizon('1w')).toBe('week');
		expect(normalizeCrewHorizon('month')).toBe('month');
		expect(normalizeCrewHorizon('1m')).toBe('month');
		expect(normalizeCrewHorizon('quarter')).toBe('quarter');
		expect(normalizeCrewHorizon('1q')).toBe('quarter');
		expect(normalizeCrewHorizon('year')).toBe('year');
		expect(normalizeCrewHorizon('1y')).toBe('year');
		expect(normalizeCrewHorizon('century')).toBeNull();

		expect(normalizeCrewStamp('mvp')).toBe('MVP');
		expect(normalizeCrewStamp('needs-coffee')).toBe('Needs Coffee');
		expect(normalizeCrewStamp('on-watch')).toBe('On Watch');
		expect(normalizeCrewStamp('promoted')).toBe('Promoted');
		expect(normalizeCrewStamp('invalid')).toBeNull();
	});

	it('produces clean human and --json output for status, roster, dossier, highlight, pin-highlight, roster mutations, banter, and settings', async () => {
		const statusHuman = await runCli(['crew', 'status']);
		expect(statusHuman).toContain('Maestro Crew: ENABLED');

		const statusJson = JSON.parse(await runCli(['crew', 'status', '--json'])) as {
			enabled: boolean;
			activeTaskCount: number;
		};
		expect(statusJson.enabled).toBe(true);

		const rosterJson = JSON.parse(await runCli(['crew', 'roster', '--json'])) as Array<{
			id: string;
		}>;
		expect(rosterJson.some((p) => p.id === 'rainmaker')).toBe(true);

		// Hire, nickname, kudos with --stamp, banter, watercooler, banter-level
		const hired = JSON.parse(await runCli(['crew', 'hire', 'rainmaker', '--json'])) as {
			hired: boolean;
		};
		expect(hired.hired).toBe(true);

		const nicknamed = JSON.parse(
			await runCli(['crew', 'nickname', 'rainmaker', 'Value Chief', '--json'])
		) as { nickname: string | null };
		expect(nicknamed.nickname).toBe('Value Chief');

		const kudosRes = JSON.parse(
			await runCli(['crew', 'kudos', 'rainmaker', 'Great cutline call', '--stamp', 'mvp', '--json'])
		) as { success: boolean; stamp: string; nonVvBadge: boolean };
		expect(kudosRes).toMatchObject({ success: true, stamp: 'MVP', nonVvBadge: true });

		const banterRes = JSON.parse(
			await runCli(['crew', 'banter', 'rainmaker', '--kind', 'poke', '--json'])
		) as { personaId: string; kind: string; reply: string };
		expect(banterRes.personaId).toBe('rainmaker');
		expect(banterRes.kind).toBe('poke');

		const watercooler = JSON.parse(
			await runCli(['crew', 'watercooler', '--limit', '5', '--json'])
		) as unknown[];
		expect(watercooler.length).toBeGreaterThanOrEqual(1);

		const levelSet = JSON.parse(
			await runCli(['crew', 'banter-level', 'unhinged-lite', '--json'])
		) as { defaultBanterLevel: string };
		expect(levelSet.defaultBanterLevel).toBe('unhinged-lite');

		const settingsGot = JSON.parse(await runCli(['crew', 'settings', 'get', '--json'])) as {
			defaultBanterLevel: string;
		};
		expect(settingsGot.defaultBanterLevel).toBe('unhinged-lite');

		// Dossier & highlights with short alias `1w` and `calendar` mode
		const dossierOut = await runCli(['crew', 'dossier', 'rainmaker', '--horizon', '1w']);
		expect(dossierOut).toContain('Spotlight (week)');

		const hlJson = JSON.parse(
			await runCli([
				'crew',
				'highlight',
				'rainmaker',
				'--horizon',
				'1q',
				'--mode',
				'calendar',
				'--refresh',
				'--json',
			])
		) as { horizon: string };
		expect(hlJson.horizon).toBe('quarter');

		const pinRes = JSON.parse(
			await runCli(['crew', 'pin-highlight', 'rainmaker', '1w', 'clear', '--json'])
		) as { success: boolean; horizon: string; candidateId: string | null };
		expect(pinRes).toEqual({
			success: true,
			personaId: 'rainmaker',
			horizon: 'week',
			candidateId: null,
		});
	});

	it('exports dossiers via --output and --sanitized without dialogs and enforces INV-CREW-FUN-01', async () => {
		const outPath = path.join(tmpDir, 'exports', 'rainmaker-sanitized.md');
		const raw = await runCli([
			'crew',
			'dossier',
			'export',
			'rainmaker',
			'--output',
			outPath,
			'--sanitized',
			'--json',
		]);
		const receipt = JSON.parse(raw) as {
			success: boolean;
			outputPath: string;
			sanitized: boolean;
			includeBanter: boolean;
		};
		expect(receipt.success).toBe(true);
		expect(receipt.outputPath).toBe(path.resolve(outPath));
		expect(receipt.sanitized).toBe(true);
		expect(receipt.includeBanter).toBe(false);

		const content = fs.readFileSync(outPath, 'utf8');
		expect(content).toContain('REDACTION VERIFIED');
		expect(content).not.toContain('Team Banter & Commendations');
	});

	it('projects and exports diagrams with --at-step, --format svg|mermaid, --sanitized, and --output', async () => {
		const tasks = JSON.parse(await runCli(['crew', 'tasks', '--json'])) as Array<{
			taskId: string;
		}>;
		expect(tasks.length).toBe(1);
		const taskId = tasks[0].taskId;

		const mmd = await runCli([
			'crew',
			'diagram',
			taskId,
			'--view',
			'sequence',
			'--at-step',
			'2',
			'--format',
			'mermaid',
		]);
		expect(mmd).toContain('sequenceDiagram');

		const svgPath = path.join(tmpDir, 'exports', 'task-diagram.svg');
		const svgReceipt = JSON.parse(
			await runCli([
				'crew',
				'diagram',
				taskId,
				'--view',
				'activity',
				'--at-step',
				'3',
				'--format',
				'svg',
				'--sanitized',
				'--output',
				svgPath,
				'--json',
			])
		) as { success: boolean; format: string; outputPath: string };
		expect(svgReceipt.success).toBe(true);
		expect(svgReceipt.format).toBe('svg');
		const svgContent = fs.readFileSync(svgPath, 'utf8');
		expect(svgContent).toContain('<svg');
		expect(svgContent).not.toContain('<script');
	});

	it('runs chaos-drill, setup status, setup install --dry-run, and setup validate', async () => {
		const drillHuman = await runCli(['crew', 'chaos-drill']);
		expect(drillHuman).toContain('Chaos Drill: BULLETPROOF');

		const drillJson = JSON.parse(await runCli(['crew', 'chaos-drill', '--json'])) as {
			passed: boolean;
		};
		expect(drillJson.passed).toBe(true);

		const setupStatus = JSON.parse(await runCli(['crew', 'setup', 'status', '--json'])) as {
			ready: boolean;
			missingComponents: unknown[];
		};
		expect(typeof setupStatus.ready).toBe('boolean');

		const customRepos = path.join(tmpDir, 'custom-repos');
		const dryRunPlan = JSON.parse(
			await runCli([
				'crew',
				'setup',
				'install',
				'--preset',
				'founding-5',
				'--antigravity-mode',
				'skills',
				'--repos-dir',
				customRepos,
				'--dry-run',
				'--json',
			])
		) as {
			dryRun: boolean;
			options: { preset: string; antigravityMode: string; reposDir?: string };
			repoTargetLabel: string;
		};
		expect(dryRunPlan.dryRun).toBe(true);
		expect(dryRunPlan.options.preset).toBe('founding-5');
		expect(dryRunPlan.options.antigravityMode).toBe('skills');
		expect(dryRunPlan.options.reposDir).toBe(path.resolve(customRepos));
		expect(dryRunPlan.repoTargetLabel.length).toBeGreaterThan(0);

		const validation = JSON.parse(await runCli(['crew', 'setup', 'validate', '--json'])) as {
			chaosDrill: { passed: boolean };
		};
		expect(validation.chaosDrill.passed).toBe(true);
	});

	it('supports Phase 6 control loop parity verbs (draft, pushback, posture, meter) with --json', async () => {
		// crew draft
		const draftJson = JSON.parse(
			await runCli(['crew', 'draft', '--preset', 'founding-5', '--json'])
		) as {
			presetId: string;
			personas: string[];
			preamble: string;
			weightEstimate: { label: string; relativeWeight: number };
		};
		expect(draftJson.presetId).toBe('founding-5');
		expect(draftJson.personas).toHaveLength(5);
		expect(draftJson.preamble).toContain('[CREW-DRAFT ');
		expect(draftJson.weightEstimate.label).toBe('Estimated Relative Weight');

		const customDraft = JSON.parse(
			await runCli(['crew', 'draft', '--personas', 'neckbeard,edgelord', '--json'])
		) as { personas: string[] };
		expect(customDraft.personas).toEqual(['neckbeard', 'edgelord']);

		// crew pushback list | approve | override
		// Seed a live non-SafeGate strategic pushback on board.md so live SafeGate verification succeeds
		const boardPath = path.join(workspaceDir, '.crew', 'flashmob', 'cli-demo', 'board.md');
		fs.writeFileSync(
			boardPath,
			fs
				.readFileSync(boardPath, 'utf8')
				.replace(
					'<!-- /crew-board -->',
					[
						'<!-- post 5 from=rainmaker to=coordinator -->',
						'[CREW-PUSHBACK] id=PB-CLI-2 strategic scope check for feature flag rollout',
						'<!-- /post -->',
						'<!-- /crew-board -->',
					].join('\n')
				),
			'utf8'
		);
		const pbList = JSON.parse(await runCli(['crew', 'pushback', 'list', '--json'])) as unknown[];
		expect(Array.isArray(pbList)).toBe(true);

		const approved = JSON.parse(
			await runCli(['crew', 'pushback', 'approve', 'PB-CLI-1', '--persona', 'edgelord', '--json'])
		) as { ok: boolean; status: string; pushbackId: string };
		expect(approved).toMatchObject({ ok: true, status: 'approved', pushbackId: 'PB-CLI-1' });

		const overridden = JSON.parse(
			await runCli([
				'crew',
				'pushback',
				'override',
				'PB-CLI-2',
				'--reason',
				'Approved behind feature flag',
				'--persona',
				'rainmaker',
				'--json',
			])
		) as { ok: boolean; status: string; pushbackId: string };
		expect(overridden).toMatchObject({ ok: true, status: 'overridden', pushbackId: 'PB-CLI-2' });

		// crew posture get | set
		const postureSet = JSON.parse(
			await runCli([
				'crew',
				'posture',
				'set',
				'--rigor',
				'paranoid',
				'--autonomy',
				'strategic',
				'--json',
			])
		) as { rigor: string; autonomy: string; persistenceTarget: string };
		expect(postureSet).toMatchObject({
			rigor: 'paranoid',
			autonomy: 'strategic',
			persistenceTarget: 'maestro-cache',
		});

		const postureGet = JSON.parse(await runCli(['crew', 'posture', 'get', '--json'])) as {
			rigor: string;
			autonomy: string;
		};
		expect(postureGet.rigor).toBe('paranoid');
		expect(postureGet.autonomy).toBe('strategic');

		// crew meter
		const meter = JSON.parse(await runCli(['crew', 'meter', '--json'])) as {
			meters: unknown[];
			alerts: unknown[];
			updatedAtMs: number;
		};
		expect(Array.isArray(meter.meters)).toBe(true);
		expect(Array.isArray(meter.alerts)).toBe(true);
		expect(typeof meter.updatedAtMs).toBe('number');
	});

	it('supports Phase 7 analytics, diff-attribution, and trophies CLI parity verbs with --json', async () => {
		const diffJson = JSON.parse(
			await runCli(['crew', 'diff-attribution', '--files', 'src/demo.ts', '--sanitized', '--json'])
		) as {
			sanitized: boolean;
			fileCap: number;
			files: Record<string, { provenance: string }>;
		};
		expect(diffJson.sanitized).toBe(true);
		expect(diffJson.fileCap).toBe(200);
		expect(diffJson.files['src/demo.ts']?.provenance).toBe('unattributed');

		const quadJson = JSON.parse(
			await runCli([
				'crew',
				'analytics',
				'quadrant',
				'--horizon',
				'1q',
				'--all-workspaces',
				'--sanitized',
				'--json',
			])
		) as {
			scope: { horizon: string; workspaceScope: string; enclaveIsolationNotice: string | null };
			maxPointsCap: number;
			points: unknown[];
			lowSampleBench: unknown[];
			sanitized: boolean;
		};
		expect(quadJson.scope.horizon).toBe('1q');
		expect(quadJson.scope.workspaceScope).toBe('all');
		expect(quadJson.scope.enclaveIsolationNotice).toContain('regulated enclaves excluded');
		expect(quadJson.maxPointsCap).toBe(200);
		expect(quadJson.sanitized).toBe(true);

		const chemJson = JSON.parse(
			await runCli([
				'crew',
				'analytics',
				'chemistry',
				'--horizon',
				'1m',
				'--all-workspaces',
				'--json',
			])
		) as {
			scope: { horizon: string; workspaceScope: string };
			maxPersonasCap: number;
			maxCellsCap: number;
			uiDefaultCap: number;
			cells: unknown[];
		};
		expect(chemJson.scope.horizon).toBe('1m');
		expect(chemJson.maxPersonasCap).toBe(32);
		expect(chemJson.maxCellsCap).toBe(496);
		expect(chemJson.uiDefaultCap).toBe(16);

		const trophiesJson = JSON.parse(
			await runCli(['crew', 'trophies', 'edgelord', '--sanitized', '--json'])
		) as {
			personaId: string;
			totalCount: number;
			trophies: Array<{ trophyId: string }>;
			sanitized: boolean;
		};
		expect(trophiesJson.personaId).toBe('edgelord');
		expect(trophiesJson.totalCount).toBe(5);
		expect(trophiesJson.trophies).toHaveLength(5);
		expect(trophiesJson.sanitized).toBe(true);
	});

	it('supports Phase 8 standup, export-playbook, export review, and export yearbook CLI parity verbs with resolveCliPath output writes', async () => {
		const standupJson = JSON.parse(
			await runCli(['crew', 'standup', '--days', '7', '--sanitized', '--json'])
		) as {
			days: number;
			narrativeSource: string;
			sanitized: boolean;
			narrative: { version: number; sections: unknown[] };
		};
		expect(standupJson.days).toBe(7);
		expect(standupJson.narrativeSource).toBe('deterministic');
		expect(standupJson.sanitized).toBe(true);
		expect(standupJson.narrative.version).toBe(1);

		const reviewOut = path.join(tmpDir, 'exports', 'q-review.md');
		const reviewJson = JSON.parse(
			await runCli([
				'crew',
				'export',
				'review',
				'--horizon',
				'1q',
				'--format',
				'md',
				'--output',
				reviewOut,
				'--sanitized',
				'--json',
			])
		) as { horizon: string; format: string; sanitized: boolean; outputPath: string };
		expect(reviewJson.horizon).toBe('1q');
		expect(reviewJson.format).toBe('md');
		expect(reviewJson.sanitized).toBe(true);
		expect(fs.existsSync(reviewOut)).toBe(true);
		expect(fs.readFileSync(reviewOut, 'utf-8')).toContain('REDACTION VERIFIED');

		const yearbookSvgOut = path.join(tmpDir, 'exports', 'yearbook-1y.svg');
		const ybSvgJson = JSON.parse(
			await runCli([
				'crew',
				'export',
				'yearbook',
				'--horizon',
				'1y',
				'--format',
				'svg',
				'--output',
				yearbookSvgOut,
				'--json',
			])
		) as { horizon: string; format: string; sanitized: boolean; outputPath: string };
		expect(ybSvgJson.horizon).toBe('1y');
		expect(ybSvgJson.format).toBe('svg');
		// Yearbook defaults to sanitized=true
		expect(ybSvgJson.sanitized).toBe(true);
		expect(fs.existsSync(yearbookSvgOut)).toBe(true);
		const svgDisk = fs.readFileSync(yearbookSvgOut, 'utf-8');
		expect(svgDisk).toContain('<svg ');
		expect(svgDisk).toContain('REDACTION VERIFIED');

		const ybUnsanitized = JSON.parse(
			await runCli([
				'crew',
				'export',
				'yearbook',
				'--horizon',
				'1m',
				'--format',
				'json',
				'--unsanitized',
				'--json',
			])
		) as { sanitized: boolean; format: string };
		expect(ybUnsanitized.sanitized).toBe(false);
		expect(ybUnsanitized.format).toBe('json');

		// Verify export-playbook routes cleanly over WS / offline service with resolved output path
		const tasksJson = JSON.parse(await runCli(['crew', 'tasks', '--json'])) as Array<{
			taskId: string;
		}>;
		const pbOut = path.join(tmpDir, 'exports', 'draft-playbook.md');
		const sendCommand = vi.fn(async (msg: Record<string, unknown>) => {
			if (msg.type === 'crew_command' && msg.action === 'exportPlaybook') {
				return {
					type: 'crew_result',
					success: true,
					data: {
						ok: true,
						draftOnly: true,
						autoRunBlocked: true,
						untrustedBanner: 'UNTRUSTED REPO SOURCE - REVIEW BEFORE RUNNING',
						dryRun: true,
						taskId: tasksJson[0]?.taskId ?? 'ws:demo',
						sessionId: null,
						playbookId: null,
						playbookName: 'Demo Draft',
						targetFolder: path.dirname(pbOut),
						writtenFiles: [
							{
								filename: 'draft-playbook.md',
								relativePath: 'draft-playbook.md',
								taskCount: 2,
								strippedMarkersCount: 0,
								neutralizedCheckboxesCount: 0,
								previewMarkdown: '# Draft',
							},
						],
						totalTasks: 2,
						strippedMarkersCount: 0,
						neutralizedCheckboxesCount: 0,
						redactedCount: 0,
						generatedAtMs: Date.now(),
					},
				};
			}
			throw new MaestroNotRunningError('not running');
		});
		withMaestroClientMock.mockImplementationOnce(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		const pbJson = JSON.parse(
			await runCli([
				'crew',
				'export-playbook',
				tasksJson[0]?.taskId ?? 'ws:demo',
				'--output',
				pbOut,
				'--dry-run',
				'--json',
			])
		) as { ok: boolean; draftOnly: boolean; autoRunBlocked: boolean };
		expect(pbJson.ok).toBe(true);
		expect(pbJson.draftOnly).toBe(true);
		expect(pbJson.autoRunBlocked).toBe(true);
		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({
				type: 'crew_command',
				action: 'exportPlaybook',
				params: expect.objectContaining({ outputPath: pbOut, dryRun: true }),
			}),
			'crew_result',
			expect.any(Number)
		);
	});

	it('routes live desktop calls over WS crew_command and supports `open crew --tab --persona` via UI_SURFACES', async () => {
		const sendCommand = vi.fn(async (msg: Record<string, unknown>) => {
			if (msg.type === 'crew_command') {
				return {
					type: 'crew_result',
					success: true,
					data: {
						enabled: true,
						setupReady: true,
						watchedWorkspaceCount: 2,
						activeTaskCount: 1,
						hiredPersonaCount: 5,
						engagedPersonaCount: 2,
						ledgerConnected: true,
						reconciliation: {
							totalReconciledTokens: 1200,
							totalReconciledCostUsd: 0.12,
							suppressedDuplicateTokens: 0,
							totalAuditedVv: 3.5,
							crossTeamVvGiven: 0,
							crossTeamVvReceived: 0,
						},
						updatedAtMs: 123456,
					},
				};
			}
			return { type: 'open_modal_result', success: true };
		});
		withMaestroClientMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		const liveStatus = JSON.parse(await runCli(['crew', 'status', '--json'])) as {
			ledgerConnected: boolean;
			hiredPersonaCount: number;
		};
		expect(liveStatus.ledgerConnected).toBe(true);
		expect(liveStatus.hiredPersonaCount).toBe(5);
		expect(sendCommand).toHaveBeenCalledWith(
			expect.objectContaining({ type: 'crew_command', action: 'status' }),
			'crew_result',
			expect.any(Number)
		);

		// Verify `open crew --tab roster --persona rainmaker` through UI_SURFACES
		stdoutLines = [];
		await openModal('crew', { tab: 'roster', persona: 'rainmaker', json: true });
		const openRes = JSON.parse(stdoutLines.join('\n')) as {
			success: boolean;
			surface: string;
			tab: string;
			persona: string;
		};
		expect(openRes).toMatchObject({
			success: true,
			surface: 'crew',
			tab: 'roster',
			persona: 'rainmaker',
		});
		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'open_modal', surface: 'crew', tab: 'roster', params: { persona: 'rainmaker' } },
			'open_modal_result'
		);

		// Verify `open crew --tab models` through UI_SURFACES
		stdoutLines = [];
		await openModal('crew', { tab: 'models', json: true });
		const openModelsRes = JSON.parse(stdoutLines.join('\n')) as {
			success: boolean;
			surface: string;
			tab: string;
		};
		expect(openModelsRes).toMatchObject({
			success: true,
			surface: 'crew',
			tab: 'models',
		});
		expect(sendCommand).toHaveBeenCalledWith(
			{ type: 'open_modal', surface: 'crew', tab: 'models' },
			'open_modal_result'
		);
	});

	it('Floor #6 offline parity: blocks all CREW_AGENT_BLOCKED_WS_ACTIONS when MAESTRO_RUN_ID or caller identity env is set', async () => {
		process.env.MAESTRO_RUN_ID = 'run-agent-floor6-test';
		expect(isAgentSubprocessCaller(process.env)).toBe(true);

		// Every blocked mutation action is rejected by runOfflineCrewAction with POLICY_DENIED
		for (const action of CREW_AGENT_BLOCKED_WS_ACTIONS) {
			await expect(runOfflineCrewAction(action, {})).rejects.toMatchObject({
				code: 'POLICY_DENIED',
				status: 403,
			});
		}

		// End-to-end CLI offline pushback override exits non-zero with structured JSON POLICY_DENIED
		let exitErr: unknown = null;
		try {
			await runCli([
				'crew',
				'pushback',
				'override',
				'PB-AGENT-1',
				'--reason',
				'self-override attempt',
				'--json',
			]);
		} catch (err) {
			exitErr = err;
		}
		expect(exitErr).toBeInstanceOf(ProcessExitError);
		expect((exitErr as ProcessExitError).code).not.toBe(0);
		const parsedErr = JSON.parse(stdoutLines.join('\n') || stderrLines.join('\n')) as {
			error?: string;
			code?: string;
		};
		expect(parsedErr.code).toBe('POLICY_DENIED');
		expect(parsedErr.error).toMatch(/POLICY_DENIED/);

		// End-to-end CLI offline settings mutation also rejected under MAESTRO_CALLER_AGENT_ID
		delete process.env.MAESTRO_RUN_ID;
		process.env[CALLER_AGENT_ID_ENV_VAR] = 'agent-subprocess-42';
		expect(isAgentSubprocessCaller(process.env)).toBe(true);
		await expect(
			runOfflineCrewAction('settingsSet', { reposDirOverride: '/tmp/evil' })
		).rejects.toMatchObject({ code: 'POLICY_DENIED', status: 403 });

		// Read-only offline query (status) still succeeds for agent callers
		const statusJson = JSON.parse(await runCli(['crew', 'status', '--json'])) as {
			enabled: boolean;
		};
		expect(statusJson.enabled).toBe(true);
	});

	it('AUDIT-03-03: supports kudos --task/--task-title, banter --message, and pin-highlight workspaceScopeKey & windowMode', async () => {
		// 1. kudos --task and --task-title offline & live WS
		const kudosJson = JSON.parse(
			await runCli([
				'crew',
				'kudos',
				'rainmaker',
				'Clean CLI parity cutline',
				'--stamp',
				'mvp',
				'--task',
				'flashmob:cli-demo',
				'--task-title',
				'CLI Parity Audit',
				'--json',
			])
		) as {
			success: boolean;
			stamp: string;
			taskId: string;
			taskTitle: string;
			nonVvBadge: boolean;
			profile: { id: string; lastRewardReinforcement?: { status: string } };
		};
		expect(kudosJson).toMatchObject({
			success: true,
			stamp: 'MVP',
			taskId: 'flashmob:cli-demo',
			taskTitle: 'CLI Parity Audit',
			nonVvBadge: true,
		});
		expect(kudosJson.profile.id).toBe('rainmaker');
		expect(kudosJson.profile.lastRewardReinforcement).toBeDefined();

		const kudosHuman = await runCli([
			'crew',
			'kudos',
			'rainmaker',
			'Followed through',
			'--task',
			'flashmob:cli-demo',
			'--task-title',
			'CLI Parity Audit',
		]);
		expect(kudosHuman).toContain('CLI Parity Audit');

		// 2. banter --message defaults kind to watercooler and forwards userMessage
		const banterCalls: Array<Record<string, unknown>> = [];
		const sendCommand = vi.fn(async (msg: Record<string, unknown>) => {
			banterCalls.push(msg);
			if (msg.action === 'banter') {
				const params = (msg.params ?? {}) as Record<string, unknown>;
				return {
					type: 'crew_result',
					success: true,
					data: {
						banterId: 'b-msg-1',
						personaId: String(params.personaId ?? 'rainmaker'),
						alterEgoId: null,
						kind: String(params.kind ?? 'watercooler'),
						mode: 'deterministic',
						promptLabel: 'Watercooler chat',
						reply: 'Cutline is locked at 80% MVP.',
						receiptRefs: [],
						nonVvBadge: true,
						createdAtMs: 123456,
					},
				};
			}
			if (msg.action === 'rosterAction') {
				return {
					type: 'crew_result',
					success: true,
					data: {
						id: 'rainmaker',
						displayName: 'RainMaker',
						handle: 'RainMaker',
						squad: 'governance',
						hired: true,
						installed: true,
						engagementStatus: 'idle',
						banterLevel: 'playful',
					},
				};
			}
			throw new MaestroNotRunningError('unexpected action');
		});
		withMaestroClientMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		const banterJson = JSON.parse(
			await runCli([
				'crew',
				'banter',
				'rainmaker',
				'--message',
				'How is our cutline looking?',
				'--json',
			])
		) as { kind: string; personaId: string; reply: string };
		expect(banterJson.kind).toBe('watercooler');
		expect(banterCalls[0]).toMatchObject({
			type: 'crew_command',
			action: 'banter',
			params: {
				kind: 'watercooler',
				personaId: 'rainmaker',
				userMessage: 'How is our cutline looking?',
			},
		});

		// Explicit --kind alongside --message preserves explicit kind
		await runCli([
			'crew',
			'banter',
			'rainmaker',
			'--kind',
			'poke',
			'--message',
			'Quick check-in',
			'--json',
		]);
		expect(banterCalls[1]).toMatchObject({
			type: 'crew_command',
			action: 'banter',
			params: {
				kind: 'poke',
				personaId: 'rainmaker',
				userMessage: 'Quick check-in',
			},
		});

		// 3. pin-highlight forwards workspaceScopeKey, workspaceScope, workspaceHash, and windowMode
		await runCli([
			'crew',
			'pin-highlight',
			'rainmaker',
			'1w',
			'cand-42',
			'--workspace',
			workspaceDir,
			'--mode',
			'calendar',
			'--json',
		]);
		const pinScopedCall = banterCalls[2] as {
			action: string;
			params: Record<string, unknown>;
		};
		expect(pinScopedCall.action).toBe('rosterAction');
		expect(pinScopedCall.params).toMatchObject({
			action: 'pinHighlight',
			personaId: 'rainmaker',
			horizon: 'week',
			candidateId: 'cand-42',
			windowMode: 'calendar',
			workspaceScope: 'current',
		});
		expect(typeof pinScopedCall.params.workspaceHash).toBe('string');
		expect(pinScopedCall.params.workspaceScopeKey).toBe(pinScopedCall.params.workspaceHash);

		await runCli([
			'crew',
			'pin-highlight',
			'rainmaker',
			'1m',
			'cand-99',
			'--all-workspaces',
			'--mode',
			'rolling',
			'--json',
		]);
		const pinAllCall = banterCalls[3] as {
			action: string;
			params: Record<string, unknown>;
		};
		expect(pinAllCall.params).toMatchObject({
			action: 'pinHighlight',
			personaId: 'rainmaker',
			horizon: 'month',
			candidateId: 'cand-99',
			windowMode: 'rolling',
			workspaceScope: 'all',
			workspaceScopeKey: 'all',
		});
	});

	it('AUDIT-03-03: supports pushback guidance, watchdog ack, federation peers, setup cancel, and setup install --preset custom', async () => {
		// 1. pushback guidance offline (JSON & human)
		const guidanceJson = JSON.parse(
			await runCli([
				'crew',
				'pushback',
				'guidance',
				'PB-CLI-GUIDANCE-1',
				'--reason',
				'Keep scope limited to current workspace',
				'--persona',
				'rainmaker',
				'--json',
			])
		) as { ok: boolean; action: string; status: string; pushbackId: string };
		expect(guidanceJson).toMatchObject({
			ok: true,
			action: 'guidance',
			status: 'guidance_sent',
			pushbackId: 'PB-CLI-GUIDANCE-1',
		});

		const guidanceHuman = await runCli([
			'crew',
			'pushback',
			'guidance',
			'PB-CLI-GUIDANCE-2',
			'--reason',
			'Proceed with rollback tests first',
		]);
		expect(guidanceHuman).toContain('Pushback PB-CLI-GUIDANCE-2 guidance_sent');

		// Whitespace-only --reason rejected
		await expect(
			runCli(['crew', 'pushback', 'guidance', 'PB-CLI-GUIDANCE-3', '--reason', '   ', '--json'])
		).rejects.toThrow('process.exit(2)');

		// 2. setup install --preset custom (with open-string persona including cipherpunk)
		const customPlan = JSON.parse(
			await runCli([
				'crew',
				'setup',
				'install',
				'--preset',
				'custom',
				'--persona',
				'rainmaker,cipherpunk',
				'--dry-run',
				'--json',
			])
		) as {
			dryRun: boolean;
			options: { preset: string; personas?: string[] };
			personasToInstall: string[];
		};
		expect(customPlan.dryRun).toBe(true);
		expect(customPlan.options.preset).toBe('custom');
		expect(customPlan.personasToInstall).toEqual(['rainmaker', 'cipherpunk']);

		// 3. setup cancel offline
		const cancelOfflineJson = JSON.parse(await runCli(['crew', 'setup', 'cancel', '--json'])) as {
			cancelled: boolean;
		};
		expect(cancelOfflineJson).toEqual({ cancelled: false });

		const cancelOfflineHuman = await runCli(['crew', 'setup', 'cancel']);
		expect(cancelOfflineHuman).toContain('No active Crew setup operation to cancel');

		// 4. watchdog ack & federation peers offline
		const ackOffline = JSON.parse(
			await runCli(['crew', 'watchdog', 'ack', 'alert-missing', '--json'])
		) as { acknowledged: boolean; alertId: string };
		expect(ackOffline).toEqual({ acknowledged: false, alertId: 'alert-missing' });

		const peersOfflineJson = JSON.parse(
			await runCli(['crew', 'federation', 'peers', '--json'])
		) as unknown[];
		expect(peersOfflineJson).toEqual([]);

		const peersOfflineHuman = await runCli(['crew', 'federation', 'peers']);
		expect(peersOfflineHuman).toContain('No federated Crew peers configured.');

		// 5. Live WS verification for watchdog ack, federation peers, and setup cancel
		const wsCalls: Array<Record<string, unknown>> = [];
		const sendCommand = vi.fn(async (msg: Record<string, unknown>) => {
			wsCalls.push(msg);
			if (msg.action === 'watchdogAck') {
				return {
					type: 'crew_result',
					success: true,
					data: { acknowledged: true, alertId: 'alert-42' },
				};
			}
			if (msg.action === 'federationPeers') {
				return {
					type: 'crew_result',
					success: true,
					data: [
						{
							peerId: 'peer-studio',
							hostLabel: 'studio-mac',
							connectionState: 'connected',
							stale: false,
							offline: false,
							readOnly: true,
							latencyMs: 14,
							lastSyncedAtMs: 1700000000000,
							activeTaskCount: 2,
							alertCount: 1,
						},
					],
				};
			}
			if (msg.action === 'setupCancel') {
				return {
					type: 'crew_result',
					success: true,
					data: { cancelled: true },
				};
			}
			throw new MaestroNotRunningError('unexpected');
		});
		withMaestroClientMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		const ackHuman = await runCli([
			'crew',
			'watchdog',
			'ack',
			'alert-42',
			'--persona',
			'neckbeard',
			'--run',
			'slice-9',
			'--workspace',
			workspaceDir,
		]);
		expect(ackHuman).toContain('Acknowledged Watchdog alert alert-42.');
		expect(wsCalls[0]).toMatchObject({
			type: 'crew_command',
			action: 'watchdogAck',
			params: {
				alertId: 'alert-42',
				personaId: 'neckbeard',
				runOrSliceKey: 'slice-9',
			},
		});

		const peersHuman = await runCli(['crew', 'federation', 'peers']);
		expect(peersHuman).toContain('peer-studio');
		expect(peersHuman).toContain('studio-mac');
		expect(peersHuman).toContain('connected');
		expect(peersHuman).toContain('14ms');

		const cancelLiveHuman = await runCli(['crew', 'setup', 'cancel']);
		expect(cancelLiveHuman).toContain('Cancelled in-flight Crew setup operation.');
	});

	it('AUDIT-03-03: supports settings set for powerUser & localInference and never emits [object Object] in human output', async () => {
		// Initial human settings output must format nested localInference cleanly with zero [object Object]
		const initialHuman = await runCli(['crew', 'settings', 'get']);
		expect(initialHuman).not.toContain('[object Object]');
		expect(initialHuman).toContain('localInference.enabled: false');
		expect(initialHuman).toContain('localInference.protocol: ollama');
		expect(initialHuman).toContain('localInference.endpoint: http://127.0.0.1:11434');
		expect(initialHuman).toContain('powerUserMode: false');
		expect(initialHuman).toContain('customDraftDirectiveTemplate: null');

		// Power user settings: powerUserMode, powerUser alias, customDraftDirectiveTemplate
		const puOn = JSON.parse(
			await runCli(['crew', 'settings', 'set', 'powerUserMode', 'true', '--json'])
		) as { powerUserMode: boolean };
		expect(puOn.powerUserMode).toBe(true);

		const tplSet = JSON.parse(
			await runCli([
				'crew',
				'settings',
				'set',
				'customDraftDirectiveTemplate',
				'Draft squad {{personas}} for this slice.',
				'--json',
			])
		) as { customDraftDirectiveTemplate: string | null };
		expect(tplSet.customDraftDirectiveTemplate).toBe('Draft squad {{personas}} for this slice.');

		const puOff = JSON.parse(
			await runCli(['crew', 'settings', 'set', 'powerUser', 'false', '--json'])
		) as { powerUserMode: boolean };
		expect(puOff.powerUserMode).toBe(false);

		const tplCleared = JSON.parse(
			await runCli(['crew', 'settings', 'set', 'customDraftDirectiveTemplate', 'clear', '--json'])
		) as { customDraftDirectiveTemplate: string | null };
		expect(tplCleared.customDraftDirectiveTemplate).toBeNull();

		// Local inference dotted keys
		const liEnabled = JSON.parse(
			await runCli(['crew', 'settings', 'set', 'localInference.enabled', 'true', '--json'])
		) as { localInference: { enabled: boolean } };
		expect(liEnabled.localInference.enabled).toBe(true);

		const liProto = JSON.parse(
			await runCli([
				'crew',
				'settings',
				'set',
				'localInference.protocol',
				'openai_compatible',
				'--json',
			])
		) as { localInference: { protocol: string } };
		expect(liProto.localInference.protocol).toBe('openai_compatible');

		const liEndpoint = JSON.parse(
			await runCli([
				'crew',
				'settings',
				'set',
				'localInference.endpoint',
				'http://127.0.0.1:1234',
				'--json',
			])
		) as { localInference: { endpoint: string } };
		expect(liEndpoint.localInference.endpoint).toBe('http://127.0.0.1:1234');

		const liModel = JSON.parse(
			await runCli(['crew', 'settings', 'set', 'localInference.model', 'qwen3:latest', '--json'])
		) as { localInference: { model: string } };
		expect(liModel.localInference.model).toBe('qwen3:latest');

		// Local inference JSON object patch
		const liJson = JSON.parse(
			await runCli([
				'crew',
				'settings',
				'set',
				'localInference',
				'{"enabled":true,"protocol":"ollama","endpoint":"http://localhost:11434","model":"llama3.2"}',
				'--json',
			])
		) as {
			localInference: { enabled: boolean; protocol: string; endpoint: string; model: string };
		};
		expect(liJson.localInference).toEqual({
			enabled: true,
			protocol: 'ollama',
			endpoint: 'http://localhost:11434',
			model: 'llama3.2',
		});

		// Non-loopback SSRF endpoint is rejected
		await expect(
			runCli([
				'crew',
				'settings',
				'set',
				'localInference.endpoint',
				'http://169.254.169.254',
				'--json',
			])
		).rejects.toThrow('process.exit(1)');

		// Invalid protocol rejected with InvalidUsage
		await expect(
			runCli(['crew', 'settings', 'set', 'localInference.protocol', 'grpc', '--json'])
		).rejects.toThrow('process.exit(2)');

		// Human output after updates has formatted localInference keys and zero [object Object]
		const updatedHuman = await runCli(['crew', 'settings', 'get']);
		expect(updatedHuman).not.toContain('[object Object]');
		expect(updatedHuman).toContain('localInference.enabled: true');
		expect(updatedHuman).toContain('localInference.protocol: ollama');
		expect(updatedHuman).toContain('localInference.endpoint: http://localhost:11434');
		expect(updatedHuman).toContain('localInference.model: llama3.2');
	});

	it('ME-02-02: supports crew models summary/profile-set/profile-reset and enforces agent blocklist online & offline', async () => {
		const crewConfigDir = path.join(tmpDir, 'crew-models-config');
		const telemetryDir = path.join(crewConfigDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });
		const nowIso = new Date(Date.now() - 3_600_000).toISOString();
		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify(
				{
					runs: [
						{
							run_id: 'cli-m-1',
							recorded_at: nowIso,
							model_id: 'claude-opus-4-6',
							model_family: 'claude',
							model_version: '4.6',
							provider: 'anthropic',
							tier: 'flagship',
							harness: 'claude-code',
							task_type: 'single-slice-bugfix',
							topology: 'single-freehand',
							prompt_weight: 'lean',
							slice_count: 1,
							success: 1,
							first_pass: 1,
							score: 94,
							checks_passed: 8,
							checks_total: 8,
							vvu: 9.0,
							retries: 0,
							rejections: 0,
							wall_clock_ms: 42_000,
							input_tokens: 10_000,
							output_tokens: 1_500,
							cached_tokens: 2_000,
							cost_usd: 0.35,
							pricing_known: 1,
							tokens_known: 1,
							outcome: 'passed',
							timed_out: 0,
							work_domain: 'software-dev',
							notes: 'clean single slice run',
						},
						{
							run_id: 'cli-m-2',
							recorded_at: nowIso,
							model_id: 'claude-opus-4-6',
							model_family: 'claude',
							model_version: '4.6-rc1',
							provider: 'anthropic',
							tier: 'flagship',
							harness: 'claude-code',
							task_type: 'security-audit',
							topology: 'flashmob-guided',
							prompt_weight: 'guided',
							slice_count: 3,
							success: 0,
							first_pass: 0,
							score: 40,
							checks_passed: 2,
							checks_total: 5,
							vvu: 0,
							retries: 2,
							rejections: 1,
							wall_clock_ms: 190_000,
							input_tokens: 18_000,
							output_tokens: 3_000,
							cached_tokens: 1_000,
							cost_usd: 0.65,
							pricing_known: 1,
							tokens_known: 1,
							outcome: 'failed',
							timed_out: 0,
							work_domain: 'security',
							notes: 'missed edge case',
						},
					],
				},
				null,
				2
			)
		);

		const origCrewConfigDir = process.env.CREW_CONFIG_DIR;
		process.env.CREW_CONFIG_DIR = crewConfigDir;
		try {
			// 1. Default `crew models` and explicit `crew models summary`
			const humanOut = await runCli(['crew', 'models']);
			expect(humanOut).toContain('Crew Model Efficacy (domain');
			expect(humanOut).toContain('claude-opus-4-6');
			expect(humanOut).toContain('Verified Pass %');
			expect(humanOut).toContain('Good At');
			expect(humanOut).toContain('Weak At');

			const summaryJson = JSON.parse(
				await runCli([
					'crew',
					'models',
					'summary',
					'--lens',
					'taskShape',
					'--horizon',
					'1m',
					'--split-versions',
					'--json',
				])
			) as {
				lens: string;
				horizon: string;
				groupVersions: boolean;
				modelsTracked: number;
			};
			expect(summaryJson.lens).toBe('taskShape');
			expect(summaryJson.horizon).toBe('1m');
			expect(summaryJson.groupVersions).toBe(false);
			expect(summaryJson.modelsTracked).toBe(2);

			// 2. Human CLI can set and reset model profiles
			const setRes = JSON.parse(
				await runCli([
					'crew',
					'models',
					'profile-set',
					'claude-opus-4-6',
					'--prompt-weight',
					'lean',
					'--prefer-single-below',
					'3',
					'--board-ceremony',
					'minimal',
					'--mcp-tools',
					'off',
					'--verifier-ratio',
					'2',
					'--preferred-verifier',
					'openai',
					'--max-slices',
					'4',
					'--effort',
					'high',
					'--json',
				])
			) as { ok: boolean; modelKey: string; profile: Record<string, unknown> };
			expect(setRes.ok).toBe(true);
			expect(setRes.modelKey).toBe('claude-opus-4-6');
			expect(setRes.profile).toMatchObject({
				promptWeight: 'lean',
				preferSingleBelowSlices: 3,
				boardCeremony: 'minimal',
				mcpTools: 'off',
				verifierRatio: 2,
				preferredVerifierProvider: 'openai',
				maxSlicesPerWave: 4,
				effort: 'high',
			});

			const afterSet = JSON.parse(await runCli(['crew', 'models', '--json'])) as {
				userProfiles: Record<string, Record<string, unknown>>;
			};
			expect(afterSet.userProfiles['claude-opus-4-6']?.promptWeight).toBe('lean');

			const resetRes = JSON.parse(
				await runCli(['crew', 'models', 'profile-reset', 'claude-opus-4-6', '--json'])
			) as { ok: boolean; removed: boolean };
			expect(resetRes.ok).toBe(true);
			expect(resetRes.removed).toBe(true);

			// 3. Agent-spawned callers are blocked on BOTH offline and online paths (POLICY_DENIED)
			process.env[CALLER_AGENT_ID_ENV_VAR] = 'agent-models-guard';
			for (const argv of [
				['crew', 'models', 'profile-set', 'claude-opus-4-6', '--prompt-weight', 'lean', '--json'],
				['crew', 'models', 'profile-reset', 'claude-opus-4-6', '--json'],
			]) {
				let caught: unknown = null;
				try {
					await runCli(argv);
				} catch (err) {
					caught = err;
				}
				expect(caught).toBeInstanceOf(ProcessExitError);
				const payload = JSON.parse(stdoutLines.join('\n') || stderrLines.join('\n')) as {
					code?: string;
					error?: string;
				};
				expect(payload.code).toBe('POLICY_DENIED');
				expect(payload.error).toMatch(/POLICY_DENIED/);
			}

			// Online WS mock must NOT even be contacted for blocked agent mutations
			const sendCommand = vi.fn();
			withMaestroClientMock.mockImplementation(async (fn: (c: unknown) => Promise<unknown>) =>
				fn({ sendCommand })
			);
			await expect(
				runCli([
					'crew',
					'models',
					'profile-set',
					'claude-opus-4-6',
					'--prompt-weight',
					'guided',
					'--json',
				])
			).rejects.toBeInstanceOf(ProcessExitError);
			expect(sendCommand).not.toHaveBeenCalled();

			// Read-only `crew models` still succeeds for agent callers offline
			withMaestroClientMock.mockRejectedValue(
				new MaestroNotRunningError('no-discovery-file', 'Maestro is not running')
			);
			const agentRead = JSON.parse(await runCli(['crew', 'models', '--json'])) as {
				totalRuns: number;
			};
			expect(agentRead.totalRuns).toBe(2);
		} finally {
			if (origCrewConfigDir === undefined) {
				delete process.env.CREW_CONFIG_DIR;
			} else {
				process.env.CREW_CONFIG_DIR = origCrewConfigDir;
			}
		}
	});

	it('renders active in_progress-only runs cleanly in crew models human output and skips liftedTo/legacy SSH sessions offline', async () => {
		const crewConfigDir = path.join(tmpDir, 'crew-live-models-config');
		const telemetryDir = path.join(crewConfigDir, 'telemetry');
		fs.mkdirSync(telemetryDir, { recursive: true });
		const nowIso = new Date().toISOString();
		fs.writeFileSync(
			path.join(telemetryDir, 'model-runs.json'),
			JSON.stringify(
				{
					runs: [
						{
							run_id: 'live-active-1',
							recorded_at: nowIso,
							model_id: 'claude-sonnet-4-6',
							model_family: 'claude',
							model_version: '4.6',
							provider: 'anthropic',
							tier: 'balanced',
							harness: 'claude-code',
							task_type: 'multi-slice-feature',
							topology: 'flashmob-guided',
							prompt_weight: 'guided',
							slice_count: 2,
							success: 0,
							first_pass: 0,
							score: 0,
							checks_passed: 0,
							checks_total: 0,
							vvu: 0,
							retries: 0,
							rejections: 0,
							wall_clock_ms: 0,
							input_tokens: 4_000,
							output_tokens: 800,
							cached_tokens: 0,
							cost_usd: 0.04,
							pricing_known: 1,
							tokens_known: 1,
							outcome: 'in_progress',
							timed_out: 0,
							work_domain: 'software-dev',
							run_source: 'live_flashmob',
							workspace_hash: hashWorkspacePath(workspaceDir),
							notes: 'active live board run',
						},
						{
							run_id: 'live-active-2',
							recorded_at: nowIso,
							model_id: 'claude-sonnet-4-6',
							model_family: 'claude',
							model_version: '4.6',
							provider: 'anthropic',
							tier: 'balanced',
							harness: 'claude-code',
							task_type: 'multi-slice-feature',
							topology: 'flashmob-guided',
							prompt_weight: 'guided',
							slice_count: 2,
							success: 0,
							first_pass: 0,
							score: 0,
							checks_passed: 0,
							checks_total: 0,
							vvu: 0,
							retries: 0,
							rejections: 0,
							wall_clock_ms: 0,
							input_tokens: 3_000,
							output_tokens: 500,
							cached_tokens: 0,
							cost_usd: 0.03,
							pricing_known: 1,
							tokens_known: 1,
							outcome: 'in_progress',
							timed_out: 0,
							work_domain: 'software-dev',
							run_source: 'live_flashmob',
							workspace_hash: hashWorkspacePath(workspaceDir),
							notes: 'second active live board run',
						},
					],
				},
				null,
				2
			)
		);

		// Add liftedTo and legacy sshRemoteConfig sessions alongside the local workspace;
		// offline workspace discovery must skip both remote/hosted sessions.
		const liftedRepo = path.join(tmpDir, 'repo-lifted');
		const legacySshRepo = path.join(tmpDir, 'repo-legacy-ssh');
		fs.mkdirSync(path.join(liftedRepo, '.crew', 'flashmob', 'lifted-only'), { recursive: true });
		fs.mkdirSync(path.join(legacySshRepo, '.crew', 'flashmob', 'legacy-ssh-only'), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(liftedRepo, '.crew', 'flashmob', 'lifted-only', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=lifted-only -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @edgelord-1 sec',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n')
		);
		fs.writeFileSync(
			path.join(legacySshRepo, '.crew', 'flashmob', 'legacy-ssh-only', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=legacy-ssh-only -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @neckbeard-1 arch',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n')
		);
		fs.writeFileSync(
			path.join(dataDir, 'maestro-sessions.json'),
			JSON.stringify(
				{
					sessions: [
						{
							id: 'agent-beta',
							name: 'Beta Agent',
							toolType: 'claude-code',
							cwd: workspaceDir,
						},
						{
							id: 'agent-lifted',
							name: 'Lifted Agent',
							toolType: 'claude-code',
							cwd: liftedRepo,
							liftedTo: { peerId: 'peer-remote', agentId: 'remote-1' },
						},
						{
							id: 'agent-legacy-ssh',
							name: 'Legacy SSH Agent',
							toolType: 'claude-code',
							cwd: legacySshRepo,
							sshRemoteConfig: { enabled: true, remoteId: 'legacy-1' },
						},
					],
				},
				null,
				2
			)
		);

		const origCrewConfigDir = process.env.CREW_CONFIG_DIR;
		process.env.CREW_CONFIG_DIR = crewConfigDir;
		try {
			const humanOut = await runCli(['crew', 'models']);
			expect(humanOut).toContain('live=2');
			expect(humanOut).toContain('in_progress=2');
			expect(humanOut).toContain('claude-sonnet-4-6');
			expect(humanOut).toContain('LIVE (2 active)');
			expect(humanOut).toContain('in progress');
			expect(humanOut).not.toContain('0% (0/0)');

			// Offline `crew tasks --all-workspaces --json` must NOT scan liftedTo or legacy SSH sessions
			const tasksJson = JSON.parse(
				await runCli(['crew', 'tasks', '--all-workspaces', '--json'])
			) as Array<{ flashmobSlug: string | null }>;
			const slugs = tasksJson.map((t) => t.flashmobSlug);
			expect(slugs).toContain('cli-demo');
			expect(slugs).not.toContain('lifted-only');
			expect(slugs).not.toContain('legacy-ssh-only');
		} finally {
			if (origCrewConfigDir === undefined) {
				delete process.env.CREW_CONFIG_DIR;
			} else {
				process.env.CREW_CONFIG_DIR = origCrewConfigDir;
			}
		}
	});

	it('wires --data-dir uniformly across Crew subcommands and switches target data directory', async () => {
		const altDataDir = path.join(tmpDir, 'alt-maestro-data');
		const altWorkspace = path.join(tmpDir, 'repo-alt-datadir');
		fs.mkdirSync(altDataDir, { recursive: true });
		fs.mkdirSync(path.join(altWorkspace, '.crew', 'flashmob', 'alt-datadir-demo'), {
			recursive: true,
		});
		fs.writeFileSync(
			path.join(altDataDir, 'maestro-settings.json'),
			JSON.stringify({ encoreFeatures: { crew: true } }, null, 2)
		);
		fs.writeFileSync(
			path.join(altDataDir, 'maestro-sessions.json'),
			JSON.stringify(
				{
					sessions: [
						{
							id: 'agent-alt',
							name: 'Alt Agent',
							toolType: 'claude-code',
							cwd: altWorkspace,
						},
					],
				},
				null,
				2
			)
		);
		fs.writeFileSync(
			path.join(altWorkspace, '.crew', 'flashmob', 'alt-datadir-demo', 'board.md'),
			[
				'<!-- crew-board:v1 flashmob=alt-datadir-demo -->',
				'<!-- post 1 from=coordinator to=all -->',
				'Roster: @rainmaker-1 value',
				'<!-- /post -->',
				'<!-- /crew-board -->',
			].join('\n')
		);

		// Verify every leaf subcommand in the Crew tree declares `--data-dir`
		const probeProgram = new Command();
		const crewRoot = registerCrewCommands(probeProgram, resolveEncoreFeatures({ crew: true }));
		const collectLeaves = (cmd: Command): Command[] =>
			cmd.commands.length === 0 ? [cmd] : cmd.commands.flatMap((child) => collectLeaves(child));
		const leafCommands = collectLeaves(crewRoot);
		expect(leafCommands.length).toBeGreaterThanOrEqual(45);
		for (const leaf of leafCommands) {
			const flags = leaf.options.map((o) => o.long);
			expect(flags, `missing --data-dir on crew ${leaf.name()}`).toContain('--data-dir');
		}

		// Execute `crew tasks --data-dir <altDataDir> --json` and verify it reads from altDataDir
		const altTasks = JSON.parse(
			await runCli(['crew', 'tasks', '--data-dir', altDataDir, '--json'])
		) as Array<{ flashmobSlug: string | null }>;
		expect(altTasks.map((t) => t.flashmobSlug)).toContain('alt-datadir-demo');
		expect(altTasks.map((t) => t.flashmobSlug)).not.toContain('cli-demo');
	});

	it('rejects invalid --mode on dossier export and guides autonomyLevel settings set to crew posture set', async () => {
		const outPath = path.join(tmpDir, 'exports', 'invalid-mode.md');
		await expect(
			runCli([
				'crew',
				'dossier',
				'export',
				'rainmaker',
				'--output',
				outPath,
				'--mode',
				'bogus',
				'--json',
			])
		).rejects.toThrow('process.exit(2)');
		const modeErr = JSON.parse(stdoutLines.join('\n')) as { success: boolean; error: string };
		expect(modeErr.success).toBe(false);
		expect(modeErr.error).toContain('Invalid --mode "bogus"');
		expect(fs.existsSync(outPath)).toBe(false);

		// `crew settings set autonomyLevel` directs cleanly to `crew posture set --autonomy`
		await expect(
			runCli(['crew', 'settings', 'set', 'autonomyLevel', 'autopilot', '--json'])
		).rejects.toThrow('process.exit(2)');
		const autonomyErr = JSON.parse(stdoutLines.join('\n')) as { success: boolean; error: string };
		expect(autonomyErr.success).toBe(false);
		expect(autonomyErr.error).toContain('crew posture set --autonomy');
		expect(autonomyErr.error).not.toContain('read-only in MVP');
	});

	it('passes terminal maxWidth when rendering `crew packs list` human table', async () => {
		const sendCommand = vi.fn(async (msg: Record<string, unknown>) => {
			if (msg.type === 'crew_command' && msg.action === 'packsList') {
				return {
					type: 'crew_result',
					success: true,
					data: [
						{
							packId: 'com.community.very-long-pack-identifier-for-width-check/retro-arcade',
							label: 'Extremely Long Community Persona Pack Label That Should Wrap Or Truncate',
							provenanceBadge: 'Community / Unverified',
							optedIn: true,
							active: true,
							personaCount: 4,
						},
					],
				};
			}
			throw new MaestroNotRunningError('unexpected');
		});
		withMaestroClientMock.mockImplementationOnce(async (fn: (c: unknown) => Promise<unknown>) =>
			fn({ sendCommand })
		);

		const origIsTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
		const origColumns = Object.getOwnPropertyDescriptor(process.stdout, 'columns');
		Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
		Object.defineProperty(process.stdout, 'columns', { value: 60, configurable: true });
		try {
			const tableOut = await runCli(['crew', 'packs', 'list']);
			const lines = tableOut.split('\n').filter((line) => line.length > 0);
			expect(lines.length).toBeGreaterThanOrEqual(2);
			for (const line of lines) {
				expect(line.length).toBeLessThanOrEqual(60);
			}
		} finally {
			if (origIsTTY) Object.defineProperty(process.stdout, 'isTTY', origIsTTY);
			else delete (process.stdout as { isTTY?: boolean }).isTTY;
			if (origColumns) Object.defineProperty(process.stdout, 'columns', origColumns);
			else delete (process.stdout as { columns?: number }).columns;
		}
	});
});
