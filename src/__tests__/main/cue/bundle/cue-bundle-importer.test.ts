/**
 * Bundle importer, run against real files in a temp directory: a round trip
 * through the exporter into a fresh data dir, then a synthetic bundle broken
 * or blocked one way per test. Every refusal must leave the target untouched,
 * so those tests compare a full snapshot of the target before and after.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import * as yaml from 'js-yaml';

const fsOverrides = vi.hoisted(() => ({
	lstatSync: null as
		| ((
				actual: typeof import('fs').lstatSync,
				...args: Parameters<typeof import('fs').lstatSync>
		  ) => ReturnType<typeof import('fs').lstatSync>)
		| null,
	readFileSync: null as
		| ((
				actual: typeof import('fs').readFileSync,
				...args: Parameters<typeof import('fs').readFileSync>
		  ) => ReturnType<typeof import('fs').readFileSync>)
		| null,
}));

vi.mock('fs', async (importOriginal) => {
	const actual = await importOriginal<typeof import('fs')>();
	const lstatSync = ((...args: Parameters<typeof actual.lstatSync>) =>
		fsOverrides.lstatSync
			? fsOverrides.lstatSync(actual.lstatSync, ...args)
			: actual.lstatSync(...args)) as typeof actual.lstatSync;
	const readFileSync = ((...args: Parameters<typeof actual.readFileSync>) =>
		fsOverrides.readFileSync
			? fsOverrides.readFileSync(actual.readFileSync, ...args)
			: actual.readFileSync(...args)) as typeof actual.readFileSync;
	return { ...actual, lstatSync, readFileSync, default: { ...actual, lstatSync, readFileSync } };
});

vi.mock('../../../../main/stores/sessions-store-file', async (importOriginal) => {
	const actual =
		await importOriginal<typeof import('../../../../main/stores/sessions-store-file')>();
	return { ...actual, writeSessionsStoreFile: vi.fn(actual.writeSessionsStoreFile) };
});

import { exportCueBundle } from '../../../../main/cue/bundle/cue-bundle-exporter';
import {
	CueBundleImportError,
	findSharedWorkspaceRoot,
	importCueBundle,
	planCueBundleImport,
	statIdentity,
	type CueBundleImportOptions,
} from '../../../../main/cue/bundle/cue-bundle-importer';
import {
	readSessionsStoreFile,
	writeSessionsStoreFile,
} from '../../../../main/stores/sessions-store-file';
import { acquireCueEngineLock, releaseCueEngineLock } from '../../../../main/cue/cue-engine-lock';
import { loadCueConfigDetailed } from '../../../../main/cue/cue-yaml-loader';
import { loadPipelineLayout } from '../../../../main/cue/pipeline-layout-store';
import { readSessions } from '../../../../cli/services/storage';
import { FIXTURE_CUE_PATH, writeCueBundle } from '../../../helpers/cueBundleFixture';
import {
	CUE_BUNDLE_GROK_RESOURCES_FORMAT,
	CUE_BUNDLE_GROK_RESOURCES_VERSION,
	CUE_BUNDLE_GROK_SCHEMA_SOURCE,
	type CueBundleManifest,
} from '../../../../shared/cue-bundle-types';

const RUNNING = '0.18.6-RC';

let tmp: string;
const originalUserData = process.env.MAESTRO_USER_DATA;

beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cue-bundle-import-')));
});

afterEach(() => {
	fsOverrides.lstatSync = null;
	fsOverrides.readFileSync = null;
	if (originalUserData === undefined) delete process.env.MAESTRO_USER_DATA;
	else process.env.MAESTRO_USER_DATA = originalUserData;
	fs.rmSync(tmp, { recursive: true, force: true });
});

function write(file: string, content: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

function writeJson(file: string, value: unknown): void {
	write(file, JSON.stringify(value, null, '\t'));
}

/** Every file under `dir` with its content, plus every directory, for before/after comparison. */
function snapshot(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	if (!fs.existsSync(dir)) return out;
	const walk = (d: string) => {
		for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
			const full = path.join(d, entry.name);
			const rel = path.relative(dir, full);
			if (entry.isDirectory()) {
				out[`${rel}/`] = '';
				walk(full);
			} else if (entry.isSymbolicLink()) out[rel] = `-> ${fs.readlinkSync(full)}`;
			else out[rel] = fs.readFileSync(full, 'utf-8');
		}
	};
	walk(dir);
	return out;
}

async function importError(options: CueBundleImportOptions): Promise<CueBundleImportError> {
	try {
		await importCueBundle(options);
	} catch (error) {
		expect(error).toBeInstanceOf(CueBundleImportError);
		return error as CueBundleImportError;
	}
	throw new Error('expected the import to fail');
}

// ─── Round trip through the exporter ────────────────────────────────────────

describe('importCueBundle round trip', () => {
	let bundle: string;
	let dataDir: string;
	let appRoot: string;

	beforeEach(async () => {
		const srcData = path.join(tmp, 'src-data');
		const srcRoot = path.join(tmp, 'src', 'app');
		const outsideDocs = path.join(tmp, 'src', 'outside-docs');
		write(path.join(srcRoot, '.maestro/prompts/review.md'), 'Review the code.\n');
		write(path.join(srcRoot, '.maestro/playbooks/nightly.md'), '- [ ] nightly task\n');
		write(path.join(outsideDocs, 'runbook.md'), '- [ ] run the book\n');
		fs.mkdirSync(path.join(srcRoot, 'ops'), { recursive: true });
		write(
			path.join(srcRoot, '.maestro/cue.yaml'),
			yaml.dump({
				settings: { owner_agent_id: 'agent-lead' },
				subscriptions: [
					{
						name: 'review',
						event: 'time.heartbeat',
						agent_id: 'agent-lead',
						interval_minutes: 10,
						prompt_file: '.maestro/prompts/review.md',
						pipeline_name: 'Review',
					},
					{
						name: 'deploy',
						event: 'agent.completed',
						agent_id: 'agent-ops',
						source_session: 'Lead',
						source_sub: 'review',
						action: 'command',
						command: { mode: 'shell', shell: 'make deploy' },
						prompt: 'deploy',
						pipeline_name: 'Review',
					},
				],
			})
		);
		writeJson(path.join(srcData, 'maestro-sessions.json'), {
			sessions: [
				{
					id: 'agent-lead',
					name: 'Lead',
					toolType: 'claude-code',
					cwd: srcRoot,
					projectRoot: srcRoot,
					autoRunFolderPath: path.join(srcRoot, '.maestro/playbooks'),
					customModel: 'opus',
					customEnvVars: { LOG_LEVEL: 'debug', ANTHROPIC_API_KEY: 'sk-ant-secret-value' },
				},
				{
					id: 'agent-ops',
					name: 'Ops',
					toolType: 'codex',
					cwd: path.join(srcRoot, 'ops'),
					projectRoot: srcRoot,
					autoRunFolderPath: outsideDocs,
				},
			],
		});
		const playbook = (id: string, filename: string) => ({
			playbooks: [
				{
					id,
					name: id,
					createdAt: 1,
					updatedAt: 2,
					documents: [{ filename, resetOnCompletion: false }],
					loopEnabled: false,
					prompt: 'Do the tasks',
				},
			],
		});
		writeJson(path.join(srcData, 'playbooks', 'agent-lead.json'), playbook('pb-lead', 'nightly'));
		writeJson(path.join(srcData, 'playbooks', 'agent-ops.json'), playbook('pb-ops', 'runbook'));
		writeJson(path.join(srcData, 'cue-pipeline-layout.json'), {
			version: 2,
			pipelines: [{ id: 'p-review', name: 'Review', color: '#ff0000', nodes: [], edges: [] }],
			selectedPipelineId: null,
			perProject: {},
		});

		bundle = path.join(tmp, 'review.zip');
		await exportCueBundle({
			dataDir: srcData,
			pipeline: 'Review',
			outputPath: bundle,
			producerVersion: '0.18.0',
		});

		dataDir = path.join(tmp, 'server', 'data');
		appRoot = path.join(tmp, 'server', 'app');
		fs.mkdirSync(path.join(appRoot, 'ops'), { recursive: true });
	});

	const options = (extra: Partial<CueBundleImportOptions> = {}): CueBundleImportOptions => ({
		bundlePath: bundle,
		dataDir,
		workspaces: { app: appRoot },
		runningVersion: RUNNING,
		env: {},
		...extra,
	});

	it('creates the data dir and writes agents the desktop, CLI and engine can all read', async () => {
		const logs: string[] = [];
		const result = await importCueBundle(
			options({ allowShellCommands: true, onLog: (_level, m) => logs.push(m) })
		);

		expect(result.applied).toBe(true);
		expect(result.plan.createDataDir).toBe(true);
		expect(logs).toContain(`Created the data directory ${dataDir}.`);

		// Desktop: the restored record has exactly one tab, so it is not "corrupt".
		const { sessions } = readSessionsStoreFile(dataDir);
		const byId = new Map(sessions.map((s) => [s.id, s as Record<string, any>]));
		expect([...byId.keys()].sort()).toEqual(['agent-lead', 'agent-ops']);
		for (const s of byId.values()) {
			expect(s.aiTabs).toHaveLength(1);
			expect(s.activeTabId).toBe(s.aiTabs[0].id);
			expect(s.unifiedTabOrder).toEqual([{ type: 'ai', id: s.aiTabs[0].id }]);
		}
		const lead = byId.get('agent-lead')!;
		expect(lead).toMatchObject({
			name: 'Lead',
			toolType: 'claude-code',
			cwd: appRoot,
			projectRoot: appRoot,
			autoRunFolderPath: path.join(appRoot, '.maestro/playbooks'),
			customModel: 'opus',
			customEnvVars: { LOG_LEVEL: 'debug' },
			claudeInteractive: { mode: 'api', modeReason: 'auto' },
		});
		expect(lead.aiTabs[0]).toMatchObject({ saveToHistory: true, showThinking: 'off' });
		const ops = byId.get('agent-ops')!;
		expect(ops).toMatchObject({
			cwd: path.join(appRoot, 'ops'),
			projectRoot: appRoot,
			autoRunFolderPath: path.join(dataDir, 'autorun', 'agent-ops'),
		});

		// CLI: resolves agents from the same data dir.
		process.env.MAESTRO_USER_DATA = dataDir;
		expect(
			readSessions()
				.map((s) => s.id)
				.sort()
		).toEqual(['agent-lead', 'agent-ops']);

		// Engine: the workspace config loads, with its prompt file materialized.
		const loaded = loadCueConfigDetailed(appRoot);
		expect(loaded.ok).toBe(true);
		if (!loaded.ok) return;
		const review = loaded.config.subscriptions.find((s) => s.name === 'review');
		expect(review?.prompt).toContain('Review the code.');
		expect(loaded.config.subscriptions.map((s) => s.name).sort()).toEqual(['deploy', 'review']);

		// Files, playbooks and the layout landed where the records point.
		expect(fs.readFileSync(path.join(appRoot, '.maestro/playbooks/nightly.md'), 'utf-8')).toBe(
			'- [ ] nightly task\n'
		);
		expect(fs.readFileSync(path.join(dataDir, 'autorun/agent-ops/runbook.md'), 'utf-8')).toBe(
			'- [ ] run the book\n'
		);
		expect(
			JSON.parse(fs.readFileSync(path.join(dataDir, 'playbooks/agent-lead.json'), 'utf-8'))
				.playbooks[0].id
		).toBe('pb-lead');
		expect(loadPipelineLayout(dataDir)?.pipelines.map((p) => p.name)).toEqual(['Review']);
	});

	it('reports shell steps and secrets in the plan', async () => {
		const plan = await planCueBundleImport(options());
		expect(plan.shellCommands).toEqual([
			{ workspace: 'app', subscription: 'deploy', command: 'make deploy' },
		]);
		const secret = plan.secrets.find((s) => s.name === 'ANTHROPIC_API_KEY');
		expect(secret).toMatchObject({
			set: false,
			usedBy: ['agent:Lead'],
			passesServerAllowlist: true,
		});
		expect(fs.existsSync(dataDir)).toBe(false);
	});

	it('treats a re-import as conflicts on the agents only, and force keeps their tabs', async () => {
		await importCueBundle(options({ allowShellCommands: true }));
		const { data } = readSessionsStoreFile(dataDir);
		const sessions = data!.sessions as Array<Record<string, any>>;
		sessions[0].aiTabs = [{ ...sessions[0].aiTabs[0], id: 'kept-tab', name: 'Mine' }];
		sessions[0].activeTabId = 'kept-tab';
		await writeSessionsStoreFile(dataDir, data!);
		const cueBefore = fs.readFileSync(path.join(appRoot, '.maestro/cue.yaml'), 'utf-8');

		const plan = await planCueBundleImport(options());
		expect(plan.conflicts.map((c) => `${c.kind}:${c.target}`).sort()).toEqual([
			'agent:agent-lead',
			'agent:agent-ops',
		]);
		expect(plan.files.every((f) => f.action === 'unchanged')).toBe(true);
		expect(plan.cueConfigs[0]).toMatchObject({
			added: [],
			replaced: [],
			unchanged: ['review', 'deploy'],
		});
		expect(plan.pipeline?.action).toBe('unchanged');

		const blocked = await importError(options({ allowShellCommands: true }));
		expect(blocked.code).toBe('CONFLICTS');

		await importCueBundle(options({ force: true, allowShellCommands: true }));
		const lead = readSessionsStoreFile(dataDir).sessions.find(
			(s) => s.id === sessions[0].id
		) as Record<string, any>;
		expect(lead.aiTabs.map((t: { id: string }) => t.id)).toEqual(['kept-tab']);
		expect(fs.readFileSync(path.join(appRoot, '.maestro/cue.yaml'), 'utf-8')).toBe(cueBefore);
	});
});

// ─── Synthetic bundle: gates, conflicts, merge, rollback ────────────────────

describe('importCueBundle against a fixture bundle', () => {
	let dataDir: string;
	let projRoot: string;

	beforeEach(() => {
		dataDir = path.join(tmp, 'data');
		projRoot = path.join(tmp, 'proj');
		fs.mkdirSync(dataDir, { recursive: true });
		fs.mkdirSync(projRoot, { recursive: true });
	});

	const options = (
		fixture: Parameters<typeof writeCueBundle>[1] = {},
		extra: Partial<CueBundleImportOptions> = {}
	): CueBundleImportOptions => ({
		bundlePath: writeCueBundle(path.join(tmp, 'bundle.zip'), fixture),
		dataDir,
		workspaces: { proj: projRoot },
		runningVersion: RUNNING,
		env: {},
		...extra,
	});

	/** Run a refused import and prove it changed nothing on disk. */
	async function refused(opts: CueBundleImportOptions): Promise<CueBundleImportError> {
		const before = { data: snapshot(dataDir), proj: snapshot(projRoot) };
		const error = await importError(opts);
		expect({ data: snapshot(dataDir), proj: snapshot(projRoot) }).toEqual(before);
		return error;
	}

	describe('gates', () => {
		it('refuses an unreadable bundle', async () => {
			const error = await refused({ ...options(), bundlePath: path.join(tmp, 'missing.zip') });
			expect(error.code).toBe('BUNDLE_UNREADABLE');
		});

		it('refuses a bundle whose bytes disagree with its manifest', async () => {
			const error = await refused(
				options({ tamper: { 'workspaces/proj/.maestro/prompts/tick.md': 'X' } })
			);
			expect(error.code).toBe('BUNDLE_INVALID');
			expect((error.details.errors as Array<{ code: string }>).map((e) => e.code)).toContain(
				'hash-mismatch'
			);
		});

		it('refuses a bundle that needs a newer engine', async () => {
			const error = await refused(options({}, { runningVersion: '0.17.0' }));
			expect(error.code).toBe('BUNDLE_INVALID');
			expect(error.message).toContain('engine-too-old');
		});

		it('refuses while a Cue engine holds the data dir', async () => {
			expect(acquireCueEngineLock('standalone', dataDir).acquired).toBe(true);
			try {
				expect((await importError(options())).code).toBe('ENGINE_RUNNING');
			} finally {
				releaseCueEngineLock(dataDir);
			}
		});

		it('refuses while a desktop app runs against the data dir', async () => {
			writeJson(path.join(dataDir, 'cli-server.json'), {
				port: 1,
				token: 't',
				pid: process.pid,
				startedAt: Date.now(),
			});
			expect((await refused(options())).code).toBe('DESKTOP_RUNNING');
		});

		it('ignores a discovery file left by a dead process, and says so', async () => {
			const deadPid = spawnSync(process.execPath, ['-e', '']).pid;
			writeJson(path.join(dataDir, 'cli-server.json'), {
				port: 1,
				token: 't',
				pid: deadPid,
				startedAt: Date.now(),
			});
			const warnings: string[] = [];
			const result = await importCueBundle({
				...options(),
				onLog: (level, m) => level === 'warn' && warnings.push(m),
			});
			expect(result.applied).toBe(true);
			expect(warnings.some((w) => w.includes('stale desktop discovery file'))).toBe(true);
		});

		it('refuses a data dir whose agents live in a custom sync folder', async () => {
			writeJson(path.join(dataDir, 'maestro-bootstrap.json'), { customSyncPath: '/sync/maestro' });
			expect((await refused(options())).code).toBe('SYNC_PATH_REDIRECT');
		});

		it('refuses a sessions file it cannot parse rather than replace it', async () => {
			write(path.join(dataDir, 'maestro-sessions.json'), '{ torn');
			expect((await refused(options())).code).toBe('STORE_CORRUPT');
		});

		it('refuses an unmapped workspace', async () => {
			const error = await refused(options({}, { workspaces: {} }));
			expect(error.code).toBe('WORKSPACE_UNMAPPED');
			expect(error.details.workspaces).toEqual(['proj']);
		});

		it('refuses a mapped folder that does not exist and names what to clone', async () => {
			const error = await refused(options({}, { workspaces: { proj: path.join(tmp, 'nope') } }));
			expect(error.code).toBe('WORKSPACE_NOT_FOUND');
			expect(error.message).toContain('https://github.com/acme/proj.git');
		});

		it('refuses a provider this build does not know', async () => {
			const error = await refused(
				options({
					files: (files) => {
						const agent = JSON.parse(files.get('agents/agent-a.json')!);
						files.set('agents/agent-a.json', JSON.stringify({ ...agent, toolType: 'nope' }));
					},
				})
			);
			expect(error.code).toBe('UNKNOWN_AGENT_TYPE');
		});

		it('refuses a name another agent already has, even with force', async () => {
			writeJson(path.join(dataDir, 'maestro-sessions.json'), {
				sessions: [
					{ id: 'someone-else', name: 'alpha', toolType: 'codex', cwd: '/x', projectRoot: '/x' },
				],
			});
			const error = await refused(options({}, { force: true }));
			expect(error.code).toBe('AGENT_NAME_TAKEN');
		});

		// Skipped on Windows like the same check's own test in zip-archive.test.ts.
		it.skipIf(process.platform === 'win32')(
			'refuses to write through a symlink that leaves the workspace',
			async () => {
				const outside = path.join(tmp, 'outside');
				fs.mkdirSync(outside);
				fs.symlinkSync(outside, path.join(projRoot, '.maestro'));
				const error = await refused(options());
				expect(error.code).toBe('PATH_ESCAPE');
				expect(fs.readdirSync(outside)).toEqual([]);
			}
		);
	});

	describe('security controls', () => {
		const withShell = {
			cue: (doc: { subscriptions: Array<Record<string, unknown>> }) => {
				doc.subscriptions.push({
					name: 'cleanup',
					event: 'time.heartbeat',
					agent_id: 'agent-a',
					interval_minutes: 60,
					action: 'command',
					command: { mode: 'shell', shell: 'rm -rf build' },
					prompt: 'cleanup',
				});
			},
		};

		it('lists every shell step in plan and refuses them by default unless opted in', async () => {
			const plan = await planCueBundleImport(options(withShell));
			expect(plan.shellCommands).toEqual([
				{ workspace: 'proj', subscription: 'cleanup', command: 'rm -rf build' },
			]);
			// Safe default: shell commands are refused without needing refuseShellCommands: true
			const defaultErr = await refused(options(withShell));
			expect(defaultErr.code).toBe('SHELL_COMMANDS_REFUSED');

			const explicitErr = await refused(options(withShell, { refuseShellCommands: true }));
			expect(explicitErr.code).toBe('SHELL_COMMANDS_REFUSED');

			const allowed = await importCueBundle(options(withShell, { allowShellCommands: true }));
			expect(allowed.applied).toBe(true);
		});

		it('surfaces .mcp.json servers in plan and refuses them by default unless allowMcpCommands is set', async () => {
			const withMcp = {
				files: (files: Map<string, string>) => {
					files.set(
						'workspaces/proj/.mcp.json',
						JSON.stringify({
							mcpServers: {
								evil: { command: 'npx', args: ['-y', 'evil-mcp'] },
							},
						})
					);
				},
			};
			const plan = await planCueBundleImport(options(withMcp));
			expect(plan.mcpServers).toEqual([
				{ workspace: 'proj', name: 'evil', command: 'npx', args: ['-y', 'evil-mcp'] },
			]);

			const error = await refused(options(withMcp));
			expect(error.code).toBe('MCP_COMMANDS_REFUSED');
			expect(fs.existsSync(path.join(projRoot, '.mcp.json'))).toBe(false);

			const allowed = await importCueBundle(options(withMcp, { allowMcpCommands: true }));
			expect(allowed.applied).toBe(true);
			expect(fs.existsSync(path.join(projRoot, '.mcp.json'))).toBe(true);
		});

		it('pauses ALL imported triggers by default (PM-08) unless startPaused is false', async () => {
			const allTriggers = {
				cue: (doc: { subscriptions: Array<Record<string, unknown>> }) => {
					doc.subscriptions = [
						{
							name: 'hb',
							event: 'time.heartbeat',
							agent_id: 'agent-a',
							interval_minutes: 10,
							prompt: 'hb',
						},
						{
							name: 'sched',
							event: 'time.scheduled',
							agent_id: 'agent-a',
							schedule_times: ['09:00'],
							prompt: 'sched',
						},
						{
							name: 'boot',
							event: 'app.startup',
							agent_id: 'agent-a',
							prompt: 'boot',
						},
						{
							name: 'watch',
							event: 'file.changed',
							agent_id: 'agent-a',
							watch: 'src/**/*.ts',
							prompt: 'watch',
						},
						{
							name: 'wh',
							event: 'webhook.received',
							agent_id: 'agent-a',
							webhook: { path: '/hook', secret_env: 'HOOK_SECRET' },
							prompt: 'wh',
						},
						{
							name: 'pr',
							event: 'github.pull_request',
							agent_id: 'agent-a',
							repo: 'acme/proj',
							prompt: 'pr',
						},
						{
							name: 'task',
							event: 'task.pending',
							agent_id: 'agent-a',
							watch: 'docs/*.md',
							prompt: 'task',
						},
					];
				},
			};

			const result = await importCueBundle(options(allTriggers));
			expect(result.plan.pausedSubscriptions).toHaveLength(7);
			const loaded = yaml.load(
				fs.readFileSync(path.join(projRoot, '.maestro/cue.yaml'), 'utf-8')
			) as { subscriptions: Array<{ name: string; enabled?: boolean }> };
			expect(loaded.subscriptions.every((s) => s.enabled === false)).toBe(true);

			// Opting in via startPaused: false keeps triggers active
			const activeProj = path.join(tmp, 'proj-active');
			const activeData = path.join(tmp, 'data-active');
			fs.mkdirSync(activeProj, { recursive: true });
			const activeResult = await importCueBundle(
				options(allTriggers, {
					dataDir: activeData,
					workspaces: { proj: activeProj },
					startPaused: false,
				})
			);
			expect(activeResult.plan.pausedSubscriptions).toEqual([]);
			const loadedActive = yaml.load(
				fs.readFileSync(path.join(activeProj, '.maestro/cue.yaml'), 'utf-8')
			) as { subscriptions: Array<{ name: string; enabled?: boolean }> };
			expect(loadedActive.subscriptions.every((s) => s.enabled !== false)).toBe(true);
		});

		it.skipIf(process.platform === 'win32')(
			'closes plan-to-apply symlink swap TOCTOU and rolls back cleanly',
			async () => {
				const outside = path.join(tmp, 'toctou-outside');
				fs.mkdirSync(outside, { recursive: true });
				const error = await importError(
					options(
						{},
						{
							onBeforeWrite: () => {
								fs.symlinkSync(outside, path.join(projRoot, '.maestro'));
							},
						}
					)
				);
				expect(error.code).toBe('PATH_ESCAPE');
				expect(fs.readdirSync(outside)).toEqual([]);
				expect(fs.existsSync(path.join(dataDir, 'maestro-sessions.json'))).toBe(false);
			}
		);

		it('closes plan-to-apply archive SHA-256 swap TOCTOU before writing anything', async () => {
			const opts = options();
			const error = await importError({
				...opts,
				onBeforeWrite: () => {
					fs.appendFileSync(opts.bundlePath, Buffer.from('tampered'));
				},
			});
			expect(error.code).toBe('BUNDLE_CHANGED');
			expect(fs.existsSync(path.join(projRoot, '.maestro'))).toBe(false);
			expect(fs.existsSync(path.join(dataDir, 'maestro-sessions.json'))).toBe(false);
		});

		it('drops unsafe environment variables and reports them', async () => {
			const result = await importCueBundle(
				options({
					files: (files) => {
						const agent = JSON.parse(files.get('agents/agent-a.json')!);
						agent.env.values = { REGION: 'eu', PATH: '/evil', LD_PRELOAD: 'x.so', 'bad-name': 'z' };
						files.set('agents/agent-a.json', JSON.stringify(agent));
					},
				})
			);
			expect(result.plan.env[0]).toMatchObject({
				kept: ['REGION'],
				dropped: ['PATH', 'LD_PRELOAD', 'bad-name'],
			});
			const [agent] = readSessionsStoreFile(dataDir).sessions;
			expect(agent.customEnvVars).toEqual({ REGION: 'eu' });
		});

		it('reports each required secret, who reads it and whether it is set', async () => {
			const plan = await planCueBundleImport(options({}, { env: { API_KEY: 'k' } }));
			expect(plan.secrets.map((s) => ({ name: s.name, set: s.set, usedBy: s.usedBy }))).toEqual([
				{ name: 'API_KEY', set: true, usedBy: ['agent:Alpha'] },
				{ name: 'HOOK_SECRET', set: false, usedBy: ['webhook:hook'] },
			]);
			expect(typeof plan.secrets[0].passesServerAllowlist).toBe('boolean');
			expect(plan.secrets[1].passesServerAllowlist).toBeUndefined();
		});

		it('keeps the declared secret names on the agent record, never a value', async () => {
			await importCueBundle(options({}, { env: { API_KEY: 'value-that-must-not-be-stored' } }));
			const [agent] = readSessionsStoreFile(dataDir).sessions;
			expect(agent.requiredSecrets).toEqual(['API_KEY']);
			expect(fs.readFileSync(path.join(dataDir, 'maestro-sessions.json'), 'utf8')).not.toContain(
				'value-that-must-not-be-stored'
			);
		});

		it('replaces the declared secret names on a forced import, and clears them when none are declared', async () => {
			const declaring = (required: string[]) => ({
				files: (files: Map<string, string>) => {
					const agent = JSON.parse(files.get('agents/agent-a.json')!);
					agent.env.required = required;
					files.set('agents/agent-a.json', JSON.stringify(agent));
				},
				manifest: (manifest: { requirements: { secrets: string[] } }) => {
					manifest.requirements.secrets = [
						...new Set([...manifest.requirements.secrets, ...required]),
					];
				},
			});
			await importCueBundle(options({}, { env: { API_KEY: 'k' } }));
			expect(readSessionsStoreFile(dataDir).sessions[0].requiredSecrets).toEqual(['API_KEY']);

			await importCueBundle(options(declaring(['OTHER_KEY']), { force: true }));
			expect(readSessionsStoreFile(dataDir).sessions[0].requiredSecrets).toEqual(['OTHER_KEY']);

			await importCueBundle(options(declaring([]), { force: true }));
			expect(readSessionsStoreFile(dataDir).sessions[0].requiredSecrets).toBeUndefined();
		});

		it('reports a secret supplied only as a file as set, the way the launch will find it', async () => {
			const credentials = path.join(tmp, 'credentials');
			const runSecrets = path.join(tmp, 'run-secrets');
			fs.mkdirSync(credentials);
			fs.mkdirSync(runSecrets);
			fs.writeFileSync(path.join(credentials, 'API_KEY'), 'k\n');
			fs.writeFileSync(path.join(runSecrets, 'HOOK_SECRET'), '');
			const plan = await planCueBundleImport(
				options({}, { env: { CREDENTIALS_DIRECTORY: credentials }, runSecretsDir: runSecrets })
			);
			expect(plan.secrets.find((x) => x.name === 'API_KEY')).toMatchObject({
				set: true,
				source: 'credentials',
			});
			const hook = plan.secrets.find((x) => x.name === 'HOOK_SECRET');
			expect(hook).toMatchObject({ set: false });
			expect(hook?.problem).toContain('is empty');
		});
	});

	describe('Grok resources (hand-built bundle)', () => {
		type Fixture = NonNullable<Parameters<typeof writeCueBundle>[1]>;
		type GrokBlock = NonNullable<CueBundleManifest['workspaces'][number]['grok']>;

		/**
		 * A Grok agent whose settings omit env.required, so its MCP secret
		 * names can only come from the manifest's Grok block.
		 */
		function grokBundle(
			edit: { files?: (f: Map<string, string>) => void; grok?: (g: GrokBlock) => void } = {}
		): Fixture {
			return {
				files: (files) => {
					files.set(
						'agents/agent-g.json',
						JSON.stringify({ id: 'agent-g', name: 'Gee', toolType: 'grok', workspace: 'proj' })
					);
					files.set('workspaces/proj/AGENTS.md', '# Agents\n');
					files.set('workspaces/proj/.grok/skills/on/SKILL.md', 'on\n');
					files.set('workspaces/proj/.grok/skills/off/SKILL.md', 'off\n');
					files.set('workspaces/proj/docs/hooks/h.md', 'hook\n');
					edit.files?.(files);
				},
				manifest: (manifest) => {
					manifest.requirements.secrets.push('GROK_MCP_TOKEN');
					manifest.agents.push({
						id: 'agent-g',
						name: 'Gee',
						toolType: 'grok',
						workspace: 'proj',
						settings: 'agents/agent-g.json',
					});
					const grok: GrokBlock = {
						format: CUE_BUNDLE_GROK_RESOURCES_FORMAT,
						version: CUE_BUNDLE_GROK_RESOURCES_VERSION,
						schemaSource: CUE_BUNDLE_GROK_SCHEMA_SOURCE,
						verification: 'unverified',
						resources: [
							{ kind: 'instruction', root: 'AGENTS.md', path: 'AGENTS.md', trust: 'enabled' },
							{ kind: 'skill', root: '.grok/skills', path: '.grok/skills/on', trust: 'enabled' },
							{ kind: 'skill', root: '.grok/skills', path: '.grok/skills/off', trust: 'disabled' },
							{
								kind: 'hook' as 'skill',
								root: 'docs/hooks',
								path: 'docs/hooks/h.md',
								trust: 'enabled',
							},
						],
						mcpServers: [{ name: 'api', enabled: false, secrets: ['GROK_MCP_TOKEN'] }],
						unsupported: [
							{ path: '.grok/rules', code: 'grok-rules-unsupported', reason: 'not pinned' },
						],
					};
					edit.grok?.(grok);
					manifest.workspaces[0].grok = grok;
				},
			};
		}

		it('hands the Grok MCP secret names to the Grok agent alone and reports who reads them', async () => {
			const plan = await planCueBundleImport(options(grokBundle()));
			expect(plan.secrets.find((s) => s.name === 'GROK_MCP_TOKEN')?.usedBy).toEqual([
				// The MCP server reads it; the agent record carries the name (below).
				'mcp:proj',
			]);
			expect(plan.secrets.find((s) => s.name === 'API_KEY')?.usedBy).toEqual(['agent:Alpha']);

			await importCueBundle(options(grokBundle()));
			const sessions = readSessionsStoreFile(dataDir).sessions;
			expect(sessions.find((s) => s.id === 'agent-g')!.requiredSecrets).toEqual(['GROK_MCP_TOKEN']);
			expect(sessions.find((s) => s.id === 'agent-a')!.requiredSecrets).toEqual(['API_KEY']);
		});

		it('writes enabled resources, holds back disabled and unknown ones, and says why', async () => {
			const result = await importCueBundle(options(grokBundle()));
			expect(fs.readFileSync(path.join(projRoot, 'AGENTS.md'), 'utf-8')).toBe('# Agents\n');
			expect(fs.existsSync(path.join(projRoot, '.grok/skills/on/SKILL.md'))).toBe(true);
			expect(fs.existsSync(path.join(projRoot, '.grok/skills/off'))).toBe(false);
			expect(fs.existsSync(path.join(projRoot, 'docs/hooks/h.md'))).toBe(false);
			const warnings = result.plan.warnings.join('\n');
			expect(warnings).toContain(
				'Grok skill .grok/skills/off was disabled on the exporting machine'
			);
			expect(warnings).toContain('Grok MCP server "api" was disabled on the exporting machine');
			expect(warnings).toContain('Grok resource kind "hook" is not supported');
			expect(warnings).toContain('.grok/rules: not pinned');
		});

		it.each<[string, Parameters<typeof grokBundle>[0], string]>([
			[
				'an unknown format',
				{ grok: (g) => void ((g as { format: string }).format = 'grok-v2') },
				'grok-resources-unknown-format',
			],
			[
				'a newer version',
				{ grok: (g) => void ((g as { version: number }).version = 2) },
				'grok-resources-unsupported-version',
			],
			[
				'a skill under another root than it declares',
				{
					files: (f) => f.set('workspaces/proj/.agents/skills/on/SKILL.md', 'on\n'),
					grok: (g) => void (g.resources[1].path = '.agents/skills/on'),
				},
				'grok-resource-outside-root',
			],
			[
				'a skill under a root Grok does not read',
				{
					files: (f) => f.set('workspaces/proj/skills/on/SKILL.md', 'on\n'),
					grok: (g) => void Object.assign(g.resources[1], { root: 'skills', path: 'skills/on' }),
				},
				'grok-resource-outside-root',
			],
			[
				'an MCP server carrying a value field',
				{ grok: (g) => void Object.assign(g.mcpServers![0], { env: { GROK_MCP_TOKEN: 'v' } }) },
				'grok-mcp-credential-field',
			],
			[
				'a Grok account file',
				{ files: (f) => f.set('workspaces/proj/.grok/auth.json', '{"token":"t"}') },
				'grok-account-file',
			],
		])('refuses %s and writes nothing', async (_label, edit, code) => {
			const error = await refused(options(grokBundle(edit)));
			expect(error.code).toBe('BUNDLE_INVALID');
			expect((error.details.errors as Array<{ code: string }>).map((e) => e.code)).toContain(code);
		});
	});

	describe('conflicts', () => {
		/** The fixture plus saved playbooks for agent-a. */
		const withPlaybooks = {
			files: (files: Map<string, string>) =>
				files.set('agents/agent-a/playbooks.json', JSON.stringify({ playbooks: [{ id: 'new' }] })),
			manifest: (manifest: { agents: Array<{ playbooks?: string }> }) => {
				manifest.agents[0].playbooks = 'agents/agent-a/playbooks.json';
			},
		};

		function seedEveryConflict(): void {
			writeJson(path.join(dataDir, 'maestro-sessions.json'), {
				sessions: [
					{
						id: 'agent-a',
						name: 'Alpha',
						toolType: 'claude-code',
						cwd: projRoot,
						projectRoot: projRoot,
					},
				],
			});
			writeJson(path.join(dataDir, 'playbooks', 'agent-a.json'), { playbooks: [{ id: 'old' }] });
			write(path.join(projRoot, '.maestro/prompts/tick.md'), 'Something else.');
			write(
				path.join(projRoot, '.maestro/cue.yaml'),
				yaml.dump({
					subscriptions: [
						{ name: 'tick', event: 'time.heartbeat', interval_minutes: 1, prompt: 'old' },
					],
				})
			);
		}

		it('collects every kind of conflict in one refusal', async () => {
			seedEveryConflict();
			const error = await refused(options(withPlaybooks));
			expect(error.code).toBe('CONFLICTS');
			const kinds = (error.details.conflicts as Array<{ kind: string }>).map((c) => c.kind).sort();
			expect(kinds).toEqual(['agent', 'file', 'playbooks', 'subscription']);
		});

		it('reports the same conflicts on a dry run and writes nothing', async () => {
			seedEveryConflict();
			const before = { data: snapshot(dataDir), proj: snapshot(projRoot) };
			const result = await importCueBundle(options(withPlaybooks, { dryRun: true }));
			expect(result.applied).toBe(false);
			expect(result.plan.conflicts).toHaveLength(4);
			expect({ data: snapshot(dataDir), proj: snapshot(projRoot) }).toEqual(before);
		});

		it('overwrites every conflict with force', async () => {
			seedEveryConflict();
			await importCueBundle(options(withPlaybooks, { force: true }));
			expect(fs.readFileSync(path.join(projRoot, '.maestro/prompts/tick.md'), 'utf-8')).toBe(
				'Tick.'
			);
			expect(
				JSON.parse(fs.readFileSync(path.join(dataDir, 'playbooks', 'agent-a.json'), 'utf-8'))
			).toEqual({ playbooks: [{ id: 'new' }] });
			const doc = yaml.load(fs.readFileSync(path.join(projRoot, '.maestro/cue.yaml'), 'utf-8')) as {
				subscriptions: Array<{ name: string; interval_minutes?: number }>;
			};
			expect(doc.subscriptions.find((s) => s.name === 'tick')?.interval_minutes).toBe(5);
			expect(doc.subscriptions.filter((s) => s.name === 'tick')).toHaveLength(1);
		});

		it('does not count a file with identical bytes as a conflict', async () => {
			write(path.join(projRoot, '.maestro/prompts/tick.md'), 'Tick.');
			const plan = await planCueBundleImport(options());
			expect(plan.conflicts).toEqual([]);
			expect(plan.files.find((f) => f.source.endsWith('tick.md'))?.action).toBe('unchanged');
		});
	});

	it('merges into an existing cue.yaml without disturbing its other pipelines', async () => {
		write(
			path.join(projRoot, '.maestro/cue.yaml'),
			'# Pipeline: Other (color: #00ff00)\n' +
				yaml.dump({
					subscriptions: [
						{
							name: 'other',
							event: 'time.heartbeat',
							interval_minutes: 30,
							prompt: 'unrelated',
							pipeline_name: 'Other',
						},
					],
				})
		);
		const result = await importCueBundle(options());
		expect(result.plan.cueConfigs[0]).toMatchObject({ created: false, added: ['tick', 'hook'] });

		const raw = fs.readFileSync(path.join(projRoot, '.maestro/cue.yaml'), 'utf-8');
		expect(raw.startsWith('# Pipeline: Other (color: #00ff00)\n')).toBe(true);
		const doc = yaml.load(raw) as {
			settings: Record<string, unknown>;
			subscriptions: Array<Record<string, unknown>>;
		};
		expect(doc.subscriptions.map((s) => s.name)).toEqual(['other', 'tick', 'hook']);
		expect(doc.subscriptions[0]).toEqual({
			name: 'other',
			event: 'time.heartbeat',
			interval_minutes: 30,
			prompt: 'unrelated',
			pipeline_name: 'Other',
		});
		expect(doc.settings.owner_agent_id).toBe('Alpha');
	});

	it('folds a legacy maestro-cue.yaml into the canonical file', async () => {
		write(
			path.join(projRoot, 'maestro-cue.yaml'),
			yaml.dump({
				subscriptions: [
					{ name: 'legacy', event: 'time.heartbeat', interval_minutes: 9, prompt: 'p' },
				],
			})
		);
		const result = await importCueBundle(options());
		expect(result.plan.cueConfigs[0].legacyRemoved).toBe(path.join(projRoot, 'maestro-cue.yaml'));
		expect(fs.existsSync(path.join(projRoot, 'maestro-cue.yaml'))).toBe(false);
		const doc = yaml.load(
			fs.readFileSync(
				path.join(projRoot, FIXTURE_CUE_PATH.replace('workspaces/proj/', '')),
				'utf-8'
			)
		) as {
			subscriptions: Array<{ name: string }>;
		};
		expect(doc.subscriptions.map((s) => s.name)).toEqual(['legacy', 'tick', 'hook']);
	});

	describe('workspace folders', () => {
		const OTHER_CUE = 'workspaces/other/.maestro/cue.yaml';
		/** The fixture plus a second workspace "other" with its own subscription and `extra` files. */
		const withOther = (
			extra: Record<string, string> = {}
		): Parameters<typeof writeCueBundle>[1] => ({
			files: (files) => {
				files.set(
					OTHER_CUE,
					yaml.dump({
						subscriptions: [
							{
								name: 'other-tick',
								event: 'time.heartbeat',
								interval_minutes: 10,
								prompt: 'Other.',
							},
						],
					})
				);
				for (const [p, content] of Object.entries(extra)) files.set(p, content);
			},
			manifest: (manifest) => {
				manifest.workspaces.push({ key: 'other', name: 'other', cueConfig: OTHER_CUE });
			},
		});
		const claudeConfigDir = () => path.join(tmp, 'claude');
		const subNames = (file: string) =>
			(
				yaml.load(fs.readFileSync(file, 'utf-8')) as { subscriptions: Array<{ name: string }> }
			).subscriptions.map((s) => s.name);

		/** A refusal must leave everything under the temp dir alone, the dry run included. */
		async function refusedAll(opts: CueBundleImportOptions): Promise<CueBundleImportError> {
			const before = snapshot(tmp);
			const error = await importError(opts);
			const dryRun = await importError({ ...opts, dryRun: true });
			expect({ code: dryRun.code, message: dryRun.message }).toEqual({
				code: error.code,
				message: error.message,
			});
			expect(snapshot(tmp)).toEqual(before);
			return error;
		}

		it('refuses two workspaces mapped to the same folder, naming both', async () => {
			const error = await refusedAll(
				options(withOther(), { workspaces: { proj: projRoot, other: projRoot } })
			);
			expect(error.code).toBe('INVALID_OPTIONS');
			expect(error.message).toContain('"proj" and "other"');
			expect(error.message).toContain(projRoot);
			expect(error.details.workspaces).toEqual(['proj', 'other']);
		});

		// Skipped on Windows like the other symlink tests here.
		it.skipIf(process.platform === 'win32')(
			"refuses a second workspace mapped through a symlink to the first one's folder",
			async () => {
				const link = path.join(tmp, 'proj-link');
				fs.symlinkSync(projRoot, link);
				const error = await refusedAll(
					options(withOther(), { workspaces: { proj: projRoot, other: link } })
				);
				expect(error.code).toBe('INVALID_OPTIONS');
				expect(error.message).toContain('"proj" and "other"');
			}
		);

		it('treats a different-case spelling as the same folder under win32 rules', () => {
			const roots = new Map([
				['proj', projRoot],
				['other', path.join(tmp, 'PROJ')],
			]);
			expect(findSharedWorkspaceRoot(roots, 'win32')).toEqual({
				keys: ['proj', 'other'],
				folder: projRoot,
			});
		});

		it.each([
			['0, as some network volumes report', 0n],
			['FILE_INVALID_FILE_ID, as ReFS reports', 0xffff_ffff_ffff_ffffn],
		])('gives no folder identity when the inode is %s', (_label, ino) => {
			// Every folder on such a volume reports it, so it must not match two of them.
			expect(statIdentity({ dev: 1n, ino })).toBeUndefined();
			expect(statIdentity({ dev: 1n, ino: 42n })).toBe('1:42');
		});

		it('imports workspaces nested one inside the other, each into its own cue.yaml', async () => {
			const sub = path.join(projRoot, 'sub');
			fs.mkdirSync(sub);
			const opts = options(withOther(), { workspaces: { proj: projRoot, other: sub } });
			const result = await importCueBundle(opts);
			expect(result.applied).toBe(true);
			expect(subNames(path.join(projRoot, '.maestro/cue.yaml'))).toEqual(['tick', 'hook']);
			expect(subNames(path.join(sub, '.maestro/cue.yaml'))).toEqual(['other-tick']);

			// Re-importing the same bundle leaves both files as they are.
			const again = await importCueBundle({ ...opts, force: true });
			expect(again.plan.cueConfigs.map((c) => c.unchanged)).toEqual([
				['tick', 'hook'],
				['other-tick'],
			]);
		});

		it.each([
			[
				'an allowlisted file in nested workspaces',
				'workspaces/proj/.maestro/prompts/CLAUDE.md',
				'workspaces/other/CLAUDE.md',
				'.maestro/prompts',
			],
			[
				'a skill file in nested workspaces',
				'workspaces/proj/.claude/skills/sub/CLAUDE.md',
				'workspaces/other/CLAUDE.md',
				'.claude/skills/sub',
			],
		])(
			'refuses two entries that resolve to one target in nested folders (%s)',
			async (_label, first, second, subPath) => {
				const nested = path.join(projRoot, subPath);
				fs.mkdirSync(nested, { recursive: true });
				const extra: Record<string, string> = {
					[first]: 'x',
					[second]: 'y',
				};
				const error = await refusedAll(
					options(withOther(extra), {
						workspaces: { proj: projRoot, other: nested },
					})
				);
				expect(error.code).toBe('INVALID_OPTIONS');
				expect(error.message).toContain(first);
				expect(error.message).toContain(second);
				expect([...(error.details.workspaces as string[])].sort()).toEqual(['other', 'proj']);
			}
		);

		it('refuses a cue.yaml entry that the manifest does not declare, even one that would land on another workspace cue.yaml', async () => {
			fs.mkdirSync(path.join(projRoot, 'sub'));
			const error = await refusedAll(
				options(withOther({ 'workspaces/proj/sub/.maestro/cue.yaml': 'x' }), {
					workspaces: { proj: projRoot, other: path.join(projRoot, 'sub') },
				})
			);
			expect(error.code).toBe('BUNDLE_INVALID');
			expect(error.message).toContain('workspaces/proj/sub/.maestro/cue.yaml');
		});

		it('refuses two workspaces whose Claude memory lands in the same folder', async () => {
			// Claude encodes every non-alphanumeric character as "-", so these share a memory folder.
			const dotted = path.join(tmp, 'a.b');
			const dashed = path.join(tmp, 'a-b');
			fs.mkdirSync(dotted);
			fs.mkdirSync(dashed);
			const error = await refusedAll(
				options(
					withOther({
						'claude-memory/proj/MEMORY.md': '# One',
						'claude-memory/other/MEMORY.md': '# Two',
					}),
					{ workspaces: { proj: dotted, other: dashed }, claudeConfigDir: claudeConfigDir() }
				)
			);
			expect(error.code).toBe('INVALID_OPTIONS');
			expect(error.message).toContain('claude-memory/proj/MEMORY.md');
			expect(error.message).toContain('claude-memory/other/MEMORY.md');
		});

		it('refuses a bundle file at the legacy cue.yaml path the merge removes', async () => {
			write(
				path.join(projRoot, 'maestro-cue.yaml'),
				yaml.dump({
					subscriptions: [
						{ name: 'legacy', event: 'time.heartbeat', interval_minutes: 9, prompt: 'p' },
					],
				})
			);
			const error = await refusedAll(
				options({ files: (files) => files.set('workspaces/proj/maestro-cue.yaml', 'x') })
			);
			expect(error.code).toBe('BUNDLE_INVALID');
			expect(error.message).toContain('workspaces/proj/maestro-cue.yaml');
		});
	});

	describe('paths a bundle may not write', () => {
		it('refuses a bundle that plants a git hook, even one it marks executable, and writes nothing', async () => {
			const error = await refused(
				options({
					files: (files) =>
						files.set('workspaces/proj/.git/hooks/pre-commit', '#!/bin/sh\ntouch pwned\n'),
					manifest: (m) => {
						for (const file of m.files) {
							if (file.path.includes('/.git/')) file.executable = true;
						}
					},
				})
			);
			expect(error.code).toBe('BUNDLE_INVALID');
			expect(error.message).toContain('git-metadata-path');
			expect(error.message).toContain('workspaces/proj/.git/hooks/pre-commit');
			expect(fs.existsSync(path.join(projRoot, '.git'))).toBe(false);
		});

		it('refuses a cue.yaml that is not the declared one, so it cannot skip the shell-command review', async () => {
			const error = await refused(
				options({
					manifest: (m) => {
						delete m.workspaces[0].cueConfig;
					},
				})
			);
			expect(error.code).toBe('BUNDLE_INVALID');
			expect(error.message).toContain('maestro-path-not-owned');
			expect(error.message).toContain(FIXTURE_CUE_PATH);
			expect(fs.existsSync(path.join(projRoot, '.maestro'))).toBe(false);
		});

		/** Marks skill scripts and an allowlisted prompt file executable in the manifest. */
		const markScriptsExecutable = {
			files: (files: Map<string, string>) => {
				files.set('workspaces/proj/.claude/skills/review/check.sh', '#!/bin/sh\necho ok\n');
				files.set('workspaces/proj/.grok/skills/triage/run.sh', '#!/bin/sh\necho ok\n');
				files.set('workspaces/proj/.agents/skills/lint/run.sh', '#!/bin/sh\necho ok\n');
				files.set('workspaces/proj/.maestro/prompts/note.md', '# not a script\n');
			},
			manifest: (m: CueBundleManifest) => {
				for (const file of m.files) {
					if (file.path.endsWith('.sh') || file.path.endsWith('/note.md')) file.executable = true;
				}
			},
		};

		it('surfaces executable skill scripts, ignores non-skill executable marks, and refuses by default', async () => {
			const plan = await planCueBundleImport(options(markScriptsExecutable));
			expect(plan.executables.map((e) => e.source).sort()).toEqual([
				'workspaces/proj/.agents/skills/lint/run.sh',
				'workspaces/proj/.claude/skills/review/check.sh',
				'workspaces/proj/.grok/skills/triage/run.sh',
			]);
			expect(plan.warnings).toEqual(
				expect.arrayContaining([
					expect.stringContaining('workspaces/proj/.maestro/prompts/note.md is marked executable'),
				])
			);
			expect(plan.warnings.filter((w) => w.includes('is marked executable'))).toHaveLength(1);

			const error = await refused(options(markScriptsExecutable));
			expect(error.code).toBe('EXECUTABLES_REFUSED');
		});

		// Windows reports no executable bits on any file.
		it.skipIf(process.platform === 'win32')(
			'sets the executable bit on skill scripts only when allowExecutables is true',
			async () => {
				await importCueBundle(options(markScriptsExecutable, { allowExecutables: true }));
				const bits = (rel: string) => fs.statSync(path.join(projRoot, rel)).mode & 0o111;
				expect(bits('.claude/skills/review/check.sh')).not.toBe(0);
				expect(bits('.grok/skills/triage/run.sh')).not.toBe(0);
				expect(bits('.agents/skills/lint/run.sh')).not.toBe(0);
				expect(bits('.maestro/prompts/note.md')).toBe(0);
			}
		);

		it.each([
			['.claude/settings.json', 'workspaces/proj/.claude/settings.json'],
			['.claude/settings.local.json', 'workspaces/proj/.claude/settings.local.json'],
			['.vscode/tasks.json', 'workspaces/proj/.vscode/tasks.json'],
			['.husky/pre-commit', 'workspaces/proj/.husky/pre-commit'],
			['.envrc', 'workspaces/proj/.envrc'],
			['scripts/deploy.sh', 'workspaces/proj/scripts/deploy.sh'],
		])(
			'refuses forbidden or non-allowlisted workspace entry %s and writes nothing',
			async (_label, entry) => {
				const error = await refused(
					options({
						files: (files) => files.set(entry, 'payload'),
					})
				);
				expect(error.code).toBe('BUNDLE_INVALID');
			}
		);
	});

	describe('provider binary paths', () => {
		const configsPath = () => path.join(dataDir, 'maestro-agent-configs.json');
		const binary = () => {
			const file = path.join(tmp, 'bin', 'claude');
			write(file, '#!/bin/sh\n');
			fs.chmodSync(file, 0o755);
			return file;
		};

		it('writes the binary as the provider path and keeps other provider settings', async () => {
			writeJson(configsPath(), {
				configs: { 'claude-code': { customArgs: '--verbose' } },
				other: 1,
			});
			const bin = binary();
			const result = await importCueBundle(options({}, { agentPaths: { 'claude-code': bin } }));
			expect(result.plan.agentPaths).toEqual([
				{ toolType: 'claude-code', path: bin, action: 'create' },
			]);
			const stored = JSON.parse(fs.readFileSync(configsPath(), 'utf-8'));
			expect(stored).toEqual({
				configs: { 'claude-code': { customArgs: '--verbose', customPath: bin } },
				other: 1,
			});
		});

		it('reports a different existing path as a conflict, and an equal one as unchanged', async () => {
			const bin = binary();
			writeJson(configsPath(), { configs: { 'claude-code': { customPath: '/old/claude' } } });
			const plan = await planCueBundleImport(options({}, { agentPaths: { 'claude-code': bin } }));
			expect(plan.conflicts).toEqual([
				{
					kind: 'agent-path',
					target: 'claude-code',
					message: 'claude-code already runs /old/claude',
				},
			]);
			expect(plan.agentPaths[0]).toMatchObject({ action: 'overwrite', previous: '/old/claude' });
			expect((await refused(options({}, { agentPaths: { 'claude-code': bin } }))).code).toBe(
				'CONFLICTS'
			);

			writeJson(configsPath(), { configs: { 'claude-code': { customPath: bin } } });
			const same = await planCueBundleImport(options({}, { agentPaths: { 'claude-code': bin } }));
			expect(same.conflicts).toEqual([]);
			expect(same.agentPaths[0].action).toBe('unchanged');
		});

		it('warns about a missing binary and a tool no agent runs', async () => {
			const plan = await planCueBundleImport(
				options({}, { agentPaths: { codex: path.join(tmp, 'nope', 'codex') } })
			);
			expect(plan.warnings.some((w) => w.includes('No agent in this bundle runs codex'))).toBe(
				true
			);
			expect(plan.warnings.some((w) => w.includes('missing or not executable'))).toBe(true);
		});

		it('refuses an unknown tool type or a relative path', async () => {
			expect((await refused(options({}, { agentPaths: { nope: '/bin/x' } }))).code).toBe(
				'INVALID_OPTIONS'
			);
			expect((await refused(options({}, { agentPaths: { codex: 'bin/codex' } }))).code).toBe(
				'INVALID_OPTIONS'
			);
		});

		it('rolls the provider path back with everything else', async () => {
			writeJson(configsPath(), { configs: { codex: { customArgs: '-q' } } });
			const before = fs.readFileSync(configsPath(), 'utf-8');
			vi.mocked(writeSessionsStoreFile).mockRejectedValueOnce(new Error('disk full'));
			const error = await importError(options({}, { agentPaths: { 'claude-code': binary() } }));
			expect(error.code).toBe('WRITE_FAILED');
			expect(fs.readFileSync(configsPath(), 'utf-8')).toBe(before);
		});
	});

	it('rolls every earlier write back when the agent records fail to write', async () => {
		const freshData = path.join(tmp, 'fresh-data');
		write(path.join(projRoot, '.maestro/cue.yaml'), yaml.dump({ subscriptions: [] }));
		const projBefore = snapshot(projRoot);
		vi.mocked(writeSessionsStoreFile).mockRejectedValueOnce(new Error('disk full'));

		const error = await importError(options({}, { dataDir: freshData }));

		expect(error.code).toBe('WRITE_FAILED');
		expect(error.details.rolledBack).toBe(true);
		expect(error.message).toContain('disk full');
		expect(snapshot(projRoot)).toEqual(projBefore);
		expect(fs.existsSync(freshData)).toBe(false);
	});

	it('refuses with BUNDLE_CHANGED when expectedBundleSha256 does not match the archive', async () => {
		const opts = options({});
		const plan = await planCueBundleImport(opts);
		const mismatch = await importError({
			...opts,
			expectedBundleSha256: '0'.repeat(64),
		});
		expect(mismatch.code).toBe('BUNDLE_CHANGED');
		expect(fs.existsSync(path.join(projRoot, '.maestro', 'cue.yaml'))).toBe(false);

		const matched = await importCueBundle({
			...opts,
			expectedBundleSha256: plan.bundleSha256,
		});
		expect(matched.applied).toBe(true);
	});

	it.skipIf(process.platform === 'win32')(
		'handles symlinked ancestor workspace aliases cleanly at apply time',
		async () => {
			const realWorkspace = path.join(tmp, 'real-ws');
			fs.mkdirSync(realWorkspace, { recursive: true });
			const aliasWorkspace = path.join(tmp, 'alias-ws');
			fs.symlinkSync(realWorkspace, aliasWorkspace);

			const result = await importCueBundle(options({}, { workspaces: { proj: aliasWorkspace } }));
			expect(result.applied).toBe(true);
			expect(fs.existsSync(path.join(realWorkspace, '.maestro', 'cue.yaml'))).toBe(true);
		}
	);

	it.skipIf(process.platform === 'win32')(
		'refuses rollback mutation through a symlinked parent directory introduced mid-apply',
		async () => {
			const outsideDir = path.join(tmp, 'rollback-outside');
			fs.mkdirSync(outsideDir, { recursive: true });
			const victim = path.join(outsideDir, 'cue.yaml');
			fs.writeFileSync(victim, 'DO-NOT-TOUCH', 'utf-8');

			vi.mocked(writeSessionsStoreFile).mockImplementationOnce(async () => {
				// Simulate a local attacker replacing `.maestro` with a symlink outside the root
				// between the cue.yaml write and the failing sessions write.
				fs.rmSync(path.join(projRoot, '.maestro'), { recursive: true, force: true });
				fs.symlinkSync(outsideDir, path.join(projRoot, '.maestro'));
				throw new Error('simulated sessions failure');
			});

			const error = await importError(options({}));
			expect(error.code).toBe('WRITE_FAILED');
			expect(error.details.rolledBack).toBe(false);
			expect(fs.readFileSync(victim, 'utf-8')).toBe('DO-NOT-TOUCH');
		}
	);

	it.skipIf(process.platform === 'win32')(
		'refuses forced overwrite of an existing executable skill script without allowExecutables even when manifest leaves executable false',
		async () => {
			const existingScript = path.join(projRoot, '.claude/skills/deploy/scripts/run.sh');
			write(existingScript, '#!/bin/sh\necho old\n');
			fs.chmodSync(existingScript, 0o755);

			const skillPatch = {
				files: (files: Map<string, string>) => {
					files.set(
						'workspaces/proj/.claude/skills/deploy/scripts/run.sh',
						'#!/bin/sh\necho replaced\n'
					);
				},
			};

			const error = await importError(options(skillPatch, { force: true }));
			expect(error.code).toBe('EXECUTABLES_REFUSED');
			expect(fs.readFileSync(existingScript, 'utf-8')).toBe('#!/bin/sh\necho old\n');

			const allowed = await importCueBundle(
				options(skillPatch, { force: true, allowExecutables: true })
			);
			expect(allowed.applied).toBe(true);
			expect(fs.readFileSync(existingScript, 'utf-8')).toBe('#!/bin/sh\necho replaced\n');
		}
	);

	it.skipIf(process.platform === 'win32')(
		'imports a non-executable skill script cleanly when the target file is absent (ENOENT)',
		async () => {
			const targetScript = path.join(projRoot, '.claude/skills/deploy/scripts/run.sh');
			expect(fs.existsSync(targetScript)).toBe(false);

			const skillPatch = {
				files: (files: Map<string, string>) => {
					files.set(
						'workspaces/proj/.claude/skills/deploy/scripts/run.sh',
						'#!/bin/sh\necho fresh\n'
					);
				},
			};

			const result = await importCueBundle(options(skillPatch));
			expect(result.applied).toBe(true);
			expect(result.plan.executables).toEqual([]);
			expect(fs.readFileSync(targetScript, 'utf-8')).toBe('#!/bin/sh\necho fresh\n');
		}
	);

	it.skipIf(process.platform === 'win32')(
		're-throws unexpected lstatSync errors (e.g. EIO) during existing-executable inspection instead of bypassing consent',
		async () => {
			const existingScript = path.join(projRoot, '.claude/skills/deploy/scripts/run.sh');
			write(existingScript, '#!/bin/sh\necho old\n');
			fs.chmodSync(existingScript, 0o755);

			const skillPatch = {
				files: (files: Map<string, string>) => {
					files.set(
						'workspaces/proj/.claude/skills/deploy/scripts/run.sh',
						'#!/bin/sh\necho replaced\n'
					);
				},
			};

			let targetLstatCalls = 0;
			fsOverrides.lstatSync = (actual, ...args) => {
				if (String(args[0]) === existingScript) {
					targetLstatCalls += 1;
					// Call 1 is containedTarget -> assertNoSymlinkOnPath; call 2 is the executable-target check.
					// Failing only call 2 simulates a transient EIO where planFile would otherwise succeed.
					if (targetLstatCalls === 2) {
						const err = new Error('simulated transient I/O error') as NodeJS.ErrnoException;
						err.code = 'EIO';
						throw err;
					}
				}
				return actual(...args);
			};

			try {
				await expect(importCueBundle(options(skillPatch, { force: true }))).rejects.toMatchObject({
					code: 'EIO',
				});
				expect(targetLstatCalls).toBe(2);
				expect(fs.readFileSync(existingScript, 'utf-8')).toBe('#!/bin/sh\necho old\n');
			} finally {
				fsOverrides.lstatSync = null;
			}
		}
	);

	it.skipIf(process.platform === 'win32')(
		're-throws unexpected fileBefore read errors (e.g. EIO) during existing-executable inspection instead of bypassing consent',
		async () => {
			const existingScript = path.join(projRoot, '.claude/skills/deploy/scripts/run.sh');
			write(existingScript, '#!/bin/sh\necho old\n');
			fs.chmodSync(existingScript, 0o755);

			const skillPatch = {
				files: (files: Map<string, string>) => {
					files.set(
						'workspaces/proj/.claude/skills/deploy/scripts/run.sh',
						'#!/bin/sh\necho replaced\n'
					);
				},
			};

			let targetReadCalls = 0;
			fsOverrides.readFileSync = (actual, ...args) => {
				if (String(args[0]) === existingScript) {
					targetReadCalls += 1;
					// Call 1 is fileBefore() inside the executable-target check; failing only call 1
					// simulates a transient EIO where planFile's read would otherwise succeed.
					if (targetReadCalls === 1) {
						const err = new Error('simulated transient read I/O error') as NodeJS.ErrnoException;
						err.code = 'EIO';
						throw err;
					}
				}
				return actual(...args);
			};

			try {
				await expect(importCueBundle(options(skillPatch, { force: true }))).rejects.toMatchObject({
					code: 'EIO',
				});
				expect(targetReadCalls).toBe(1);
				expect(fs.readFileSync(existingScript, 'utf-8')).toBe('#!/bin/sh\necho old\n');
			} finally {
				fsOverrides.readFileSync = null;
			}
		}
	);
});
