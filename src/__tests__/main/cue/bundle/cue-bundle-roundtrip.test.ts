/**
 * The export -> import -> re-export loop, byte for byte.
 *
 * A bundle exported on one machine, imported into a clean data dir with its
 * workspaces checked out somewhere else, and exported again must be the same
 * zip. Anything that legitimately cannot survive the trip is pinned in the
 * last test with its reason, rather than loosened out of the first two.
 *
 * Things the round trip depends on by design, and so the fixtures hold fixed:
 *
 * - A workspace KEY is the slug of the local folder's name. Mapping `web` to
 *   `/srv/web-main` re-exports as `web-main`; the bundle has no other name for
 *   a project root, so the target folders keep their names here.
 * - A workspace's git `source` is read from the target checkout. The target
 *   gets the same `.git` (remote, branch, commit) a clone would have.
 * - A subscription with no `agent_id` and no `settings.owner_agent_id` runs on
 *   the first agent stored for its root, and a bundle does not carry the
 *   source machine's agent order. The fixtures name their owners.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { exportCueBundle } from '../../../../main/cue/bundle/cue-bundle-exporter';
import { importCueBundle } from '../../../../main/cue/bundle/cue-bundle-importer';
import {
	readCueBundleArchive,
	validateCueBundleArchive,
} from '../../../../main/cue/bundle/cue-bundle-validator';
import { checkCueReadiness } from '../../../../main/cue/cue-readiness';
import { resolveConfigOwner } from '../../../../main/cue/cue-session-state';
import { readSessionsStoreFile } from '../../../../main/stores/sessions-store-file';
import { readZipArchive } from '../../../../main/utils/zip-archive';
import { planSessionTurn } from '../../../../shared/maestro-lib/run/session';
import type { CueBundleManifest } from '../../../../shared/cue-bundle-types';
import type { SessionInfo } from '../../../../shared/types';

const PRODUCER = '0.18.0';
const COMMIT = 'c0ffee'.repeat(6) + 'c0ff';

let tmp: string;

beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cue-bundle-roundtrip-')));
});

afterEach(() => {
	fs.rmSync(tmp, { recursive: true, force: true });
});

function write(file: string, content: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
}

function writeJson(file: string, value: unknown): void {
	write(file, JSON.stringify(value, null, '\t'));
}

/** What `git clone` of acme/web at COMMIT on `main` leaves in `.git`, as far as the exporter reads it. */
function fakeClone(root: string): void {
	write(
		path.join(root, '.git/config'),
		'[remote "origin"]\n\turl = https://github.com/acme/web.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n'
	);
	write(path.join(root, '.git/HEAD'), 'ref: refs/heads/main\n');
	write(path.join(root, '.git/refs/heads/main'), `${COMMIT}\n`);
}

function entries(zipPath: string): Map<string, string> {
	return new Map(
		readZipArchive(zipPath)
			.getEntries()
			.map((e) => [e.entryName, e.getData().toString('utf-8')])
	);
}

function manifestOf(zipPath: string): CueBundleManifest {
	return JSON.parse(entries(zipPath).get('manifest.json')!);
}

/**
 * Assert two zips are the same bytes. Compares entry by entry first, so a
 * failure names the file that drifted instead of two opaque hashes.
 */
function expectSameZip(a: string, b: string): void {
	expect(Object.fromEntries(entries(b))).toEqual(Object.fromEntries(entries(a)));
	expect(fs.readFileSync(b).equals(fs.readFileSync(a))).toBe(true);
}

interface Source {
	dataDir: string;
	webRoot: string;
	apiRoot: string;
}

/**
 * Two workspaces and three agents. The source roots sort `api` before `web`;
 * the target roots used below sort the other way.
 */
function seedSource(env: Record<string, string> = { LOG_LEVEL: 'debug' }, extra = {}): Source {
	const dataDir = path.join(tmp, 'source', 'data');
	const webRoot = path.join(tmp, 'source', 'z', 'web');
	const apiRoot = path.join(tmp, 'source', 'a', 'api');
	const outsideDocs = path.join(tmp, 'source', 'outside-docs');

	fakeClone(webRoot);
	write(path.join(webRoot, '.maestro/prompts/review.md'), 'Review the latest changes.\n');
	write(path.join(webRoot, '.maestro/prompts/docs.md'), 'Update the docs.\n');
	write(path.join(webRoot, '.maestro/playbooks/nightly.md'), '- [ ] nightly\n');
	write(path.join(apiRoot, '.maestro/playbooks/smoke.md'), '- [ ] smoke\n');
	write(path.join(outsideDocs, 'runbook.md'), '- [ ] run the book\n');
	fs.mkdirSync(path.join(webRoot, 'docs'), { recursive: true });

	write(
		path.join(webRoot, '.maestro/cue.yaml'),
		yaml.dump({
			settings: { owner_agent_id: 'agent-lead', timeout_minutes: 30 },
			subscriptions: [
				{
					name: 'review',
					event: 'time.heartbeat',
					agent_id: 'agent-lead',
					interval_minutes: 15,
					prompt_file: '.maestro/prompts/review.md',
					pipeline_name: 'Review',
				},
				{
					name: 'docs',
					event: 'agent.completed',
					agent_id: 'agent-docs',
					source_session: 'Lead',
					source_sub: 'review',
					prompt_file: '.maestro/prompts/docs.md',
					pipeline_name: 'Review',
				},
			],
		})
	);
	write(
		path.join(apiRoot, '.maestro/cue.yaml'),
		yaml.dump({
			settings: { owner_agent_id: 'agent-api' },
			subscriptions: [
				{
					name: 'api-check',
					event: 'agent.completed',
					agent_id: 'agent-api',
					source_session: 'Docs',
					source_sub: 'docs',
					prompt: 'Run the API checks.',
					pipeline_name: 'Review',
				},
			],
		})
	);

	writeJson(path.join(dataDir, 'maestro-sessions.json'), {
		sessions: [
			{
				id: 'agent-lead',
				name: 'Lead',
				toolType: 'claude-code',
				cwd: webRoot,
				projectRoot: webRoot,
				autoRunFolderPath: path.join(webRoot, '.maestro/playbooks'),
				customModel: 'opus',
				customEffort: 'high',
				customArgs: '--verbose',
				customContextWindow: 200000,
				newSessionMessage: 'Start by reading STATUS.md.',
				nudgeMessage: 'Keep it short.',
				enableMaestroP: true,
				maestroPMode: 'interactive',
				customEnvVars: env,
				...extra,
			},
			{
				id: 'agent-docs',
				name: 'Docs',
				toolType: 'codex',
				cwd: path.join(webRoot, 'docs'),
				projectRoot: webRoot,
				autoRunFolderPath: outsideDocs,
			},
			{
				id: 'agent-api',
				name: 'Api',
				toolType: 'claude-code',
				cwd: apiRoot,
				projectRoot: apiRoot,
				autoRunFolderPath: path.join(apiRoot, '.maestro/playbooks'),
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
				prompt: 'Work through the list.',
			},
		],
	});
	writeJson(path.join(dataDir, 'playbooks/agent-lead.json'), playbook('pb-lead', 'nightly'));
	writeJson(path.join(dataDir, 'playbooks/agent-docs.json'), playbook('pb-docs', 'runbook'));
	writeJson(path.join(dataDir, 'playbooks/agent-api.json'), playbook('pb-api', 'smoke'));
	writeJson(path.join(dataDir, 'cue-pipeline-layout.json'), {
		version: 2,
		pipelines: [
			{
				id: 'pipeline-review',
				name: 'Review',
				color: '#06b6d4',
				nodes: [{ id: 'n1', type: 'trigger', position: { x: 10, y: 20 }, data: { label: 'tick' } }],
				edges: [],
			},
		],
		selectedPipelineId: null,
		perProject: {},
	});
	return { dataDir, webRoot, apiRoot };
}

/** A clean server: an empty data dir path and the two projects checked out elsewhere. */
async function importInto(bundle: string, name: string): Promise<string> {
	const dataDir = path.join(tmp, name, 'data');
	const webRoot = path.join(tmp, name, 'a', 'web');
	const apiRoot = path.join(tmp, name, 'b', 'api');
	fakeClone(webRoot);
	fs.mkdirSync(path.join(webRoot, 'docs'), { recursive: true });
	fs.mkdirSync(apiRoot, { recursive: true });
	const workspaces: Record<string, string> = {};
	for (const ws of manifestOf(bundle).workspaces) {
		workspaces[ws.key] = ws.key === 'web' ? webRoot : apiRoot;
	}
	const result = await importCueBundle({
		bundlePath: bundle,
		dataDir,
		workspaces,
		runningVersion: PRODUCER,
		startPaused: false,
		env: {},
	});
	expect(result.applied).toBe(true);
	return dataDir;
}

/**
 * Names of the subscriptions in `root`'s cue.yaml that Cue runs on `agentId`,
 * by the runtime's own owner rule: a pinned one on its agent, an unpinned one
 * on the workspace's owner.
 */
function subscriptionsRunBy(agentId: string, root: string, sessions: SessionInfo[]): string[] {
	const doc = yaml.load(fs.readFileSync(path.join(root, '.maestro/cue.yaml'), 'utf-8')) as {
		settings?: { owner_agent_id?: string };
		subscriptions: Array<{ name: string; agent_id?: string }>;
	};
	const { owner } = resolveConfigOwner({
		projectRoot: root,
		sessions: sessions.map((s) => ({ ...s, projectRoot: s.projectRoot || s.cwd })),
		hasCueConfig: (r) => fs.existsSync(path.join(r, '.maestro/cue.yaml')),
		config: { settings: doc.settings ?? {} },
	});
	return doc.subscriptions
		.filter((sub) => (sub.agent_id ? sub.agent_id === agentId : owner?.id === agentId))
		.map((sub) => sub.name)
		.sort();
}

describe('bundle round trip', () => {
	it('re-exports a pipeline bundle byte for byte', async () => {
		const source = seedSource();
		const first = path.join(tmp, 'first.zip');
		await exportCueBundle({
			dataDir: source.dataDir,
			pipeline: 'Review',
			outputPath: first,
			producerVersion: PRODUCER,
		});
		expect(manifestOf(first).workspaces.map((w) => w.key)).toEqual(['api', 'web']);

		const target = await importInto(first, 'server');
		const second = path.join(tmp, 'second.zip');
		await exportCueBundle({
			dataDir: target,
			pipeline: 'Review',
			outputPath: second,
			producerVersion: PRODUCER,
		});

		expectSameZip(first, second);
	});

	it('re-exports an agent bundle byte for byte', async () => {
		const source = seedSource();
		const first = path.join(tmp, 'agent-first.zip');
		await exportCueBundle({
			dataDir: source.dataDir,
			agentId: 'agent-lead',
			outputPath: first,
			producerVersion: PRODUCER,
		});

		const target = await importInto(first, 'agent-server');
		const second = path.join(tmp, 'agent-second.zip');
		await exportCueBundle({
			dataDir: target,
			agentId: 'agent-lead',
			outputPath: second,
			producerVersion: PRODUCER,
		});

		expectSameZip(first, second);
	});

	it('exports an agent that does not own its workspace so it imports, runs the same subscriptions, and re-exports byte for byte', async () => {
		// Docs works in web, which Lead owns; it runs only what is pinned to it.
		const source = seedSource();
		const sourceSessions = readSessionsStoreFile(source.dataDir).sessions;
		expect(subscriptionsRunBy('agent-docs', source.webRoot, sourceSessions)).toEqual(['docs']);

		const first = path.join(tmp, 'docs-first.zip');
		await exportCueBundle({
			dataDir: source.dataDir,
			agentId: 'agent-docs',
			outputPath: first,
			producerVersion: PRODUCER,
		});
		expect(
			validateCueBundleArchive(readCueBundleArchive(first), { runningVersion: PRODUCER }).errors
		).toEqual([]);
		// Lead stays behind, so the owner naming it does not travel; the rest of
		// the settings do.
		const bundled = yaml.load(entries(first).get('workspaces/web/.maestro/cue.yaml')!) as {
			settings?: Record<string, unknown>;
		};
		expect(bundled.settings).toEqual({ timeout_minutes: 30 });

		const target = await importInto(first, 'docs-server');
		const sessions = readSessionsStoreFile(target).sessions;
		const webRoot = path.join(tmp, 'docs-server', 'a', 'web');
		expect(subscriptionsRunBy('agent-docs', webRoot, sessions)).toEqual(['docs']);

		const report = await checkCueReadiness({
			sessions,
			agentConfigs: {},
			sshRemotes: [],
			secretLookup: { env: {}, runSecretsDir: null },
			probes: {
				planSessionTurn: (request) =>
					planSessionTurn({ ...request, command: request.command ?? process.execPath }),
				isGhInstalled: async () => true,
			},
		});
		expect(report.gaps.filter((g) => g.kind === 'cue-config')).toEqual([]);
		expect(report.gaps.filter((g) => g.kind === 'nothing-to-run')).toEqual([]);

		const second = path.join(tmp, 'docs-second.zip');
		await exportCueBundle({
			dataDir: target,
			agentId: 'agent-docs',
			outputPath: second,
			producerVersion: PRODUCER,
		});
		expectSameZip(first, second);
	});

	it("gives no owner to a folder's own subscriptions when a non-owner agent is imported into it", async () => {
		const source = seedSource();
		const bundle = path.join(tmp, 'docs.zip');
		await exportCueBundle({
			dataDir: source.dataDir,
			agentId: 'agent-docs',
			outputPath: bundle,
			producerVersion: PRODUCER,
		});

		// The target folder already has an unpinned subscription and an agent
		// named Lead, which the dropped owner would have handed it to.
		const dataDir = path.join(tmp, 'busy', 'data');
		const webRoot = path.join(tmp, 'busy', 'web');
		fakeClone(webRoot);
		fs.mkdirSync(path.join(webRoot, 'docs'), { recursive: true });
		write(
			path.join(webRoot, '.maestro/cue.yaml'),
			yaml.dump({
				subscriptions: [
					{ name: 'local', event: 'time.heartbeat', interval_minutes: 60, prompt: 'hi' },
				],
			})
		);
		writeJson(path.join(dataDir, 'maestro-sessions.json'), {
			sessions: [
				{ id: 'local-first', name: 'First', toolType: 'codex', cwd: webRoot, projectRoot: webRoot },
				{ id: 'local-lead', name: 'Lead', toolType: 'codex', cwd: webRoot, projectRoot: webRoot },
			],
		});
		await importCueBundle({
			bundlePath: bundle,
			dataDir,
			workspaces: { web: webRoot },
			runningVersion: PRODUCER,
			env: {},
		});

		const merged = yaml.load(fs.readFileSync(path.join(webRoot, '.maestro/cue.yaml'), 'utf-8')) as {
			settings?: Record<string, unknown>;
		};
		expect(merged.settings).toEqual({ timeout_minutes: 30 });
		const sessions = readSessionsStoreFile(dataDir).sessions;
		expect(subscriptionsRunBy('local-first', webRoot, sessions)).toEqual(['local']);
		expect(subscriptionsRunBy('local-lead', webRoot, sessions)).toEqual([]);
		expect(subscriptionsRunBy('agent-docs', webRoot, sessions)).toEqual(['docs']);
	});

	/**
	 * What does NOT survive, and why. Each difference below is pinned exactly,
	 * so a new one fails this test instead of hiding in it.
	 *
	 * - Secret env vars (`ANTHROPIC_API_KEY`) and values that look like a
	 *   credential (`DEPLOY_REF=ghp_...`) travel by NAME only, and SURVIVE: the
	 *   importer keeps the names on the agent record (`requiredSecrets`, which
	 *   the CLI and Cue resolve at launch from files or the environment) and the
	 *   exporter writes them back into `env.required`. What is lost is the
	 *   warning about `DEPLOY_REF`'s value looking like a credential, since the
	 *   re-export has no value to judge.
	 * - Machine paths (`CLAUDE_CONFIG_DIR`) also travel by name, but an agent
	 *   record has nowhere to keep a name without a value: a blank value REMOVES
	 *   the inherited variable on the desktop (`applyEnvRecord`) and sets it to
	 *   '' under Cue (`buildCueAgentEnvironment`). So the re-export has no
	 *   `env.machineSpecific`, and none of the README lines or warnings derived
	 *   from it.
	 * - SSH: the exporter drops the remote config and warns; the imported agent
	 *   is local, so the re-export has no SSH warning.
	 */
	it('loses only the names-without-values and the warnings about them', async () => {
		const source = seedSource(
			{
				LOG_LEVEL: 'debug',
				ANTHROPIC_API_KEY: 'sk-ant-not-a-real-key',
				DEPLOY_REF: 'ghp_notarealtoken',
				CLAUDE_CONFIG_DIR: path.join(tmp, 'claude-config'),
			},
			{ sessionSshRemoteConfig: { enabled: true, remoteId: 'r1' } }
		);
		const first = path.join(tmp, 'lossy-first.zip');
		await exportCueBundle({
			dataDir: source.dataDir,
			pipeline: 'Review',
			outputPath: first,
			producerVersion: PRODUCER,
		});
		const target = await importInto(first, 'lossy-server');
		const second = path.join(tmp, 'lossy-second.zip');
		await exportCueBundle({
			dataDir: target,
			pipeline: 'Review',
			outputPath: second,
			producerVersion: PRODUCER,
		});

		const a = entries(first);
		const b = entries(second);
		const changed = [...a.keys()].filter((k) => a.get(k) !== b.get(k)).sort();
		expect(changed).toEqual(['README.md', 'agents/agent-lead.json', 'manifest.json']);
		expect([...b.keys()].sort()).toEqual([...a.keys()].sort());

		// The agent keeps its exportable values and loses only the names.
		const leadA = JSON.parse(a.get('agents/agent-lead.json')!);
		const leadB = JSON.parse(b.get('agents/agent-lead.json')!);
		expect(leadA.env).toEqual({
			values: { LOG_LEVEL: 'debug' },
			required: ['ANTHROPIC_API_KEY', 'DEPLOY_REF'],
			machineSpecific: ['CLAUDE_CONFIG_DIR'],
		});
		expect(leadB.env).toEqual({
			values: { LOG_LEVEL: 'debug' },
			required: ['ANTHROPIC_API_KEY', 'DEPLOY_REF'],
		});
		expect({ ...leadB, env: leadA.env }).toEqual(leadA);

		// The manifest differs in the warnings, and the hashes and sizes of the
		// three files above. Nothing else: the secrets survive.
		const mA = manifestOf(first);
		const mB = manifestOf(second);
		expect(mA.requirements.secrets).toEqual(['ANTHROPIC_API_KEY', 'DEPLOY_REF']);
		expect(mB.requirements.secrets).toEqual(['ANTHROPIC_API_KEY', 'DEPLOY_REF']);
		expect(mA.warnings).toEqual([
			'Agent "Lead" runs over SSH on the exporting machine; its remote configuration was not exported.',
			'Agent "Lead" sets CLAUDE_CONFIG_DIR to a local path; set it again after import.',
			'Agent "Lead" sets DEPLOY_REF to a value that looks like a credential; it was exported by name only. Set it again after import.',
		]);
		expect(mB.warnings).toBeUndefined();
		const strip = (m: CueBundleManifest) => ({
			...m,
			warnings: undefined,
			files: m.files.filter((f) => !changed.includes(f.path)),
		});
		expect(strip(mB)).toEqual(strip(mA));
	});
});

describe('Grok resources round trip', () => {
	/** A clean Grok agent and a Claude agent sharing one workspace, the Grok MCP scanner off. */
	function seedGrokSource(): { dataDir: string; root: string } {
		const dataDir = path.join(tmp, 'source', 'data');
		const root = path.join(tmp, 'source', 'z', 'web');
		fakeClone(root);
		write(path.join(root, 'AGENTS.md'), '# Agents\n');
		write(path.join(root, 'CLAUDE.md'), '# App\n');
		write(path.join(root, '.grok/skills/triage/SKILL.md'), '---\nname: triage\n---\n');
		write(path.join(root, '.agents/skills/lint/SKILL.md'), '---\nname: lint\n---\n');
		write(path.join(root, '.claude/skills/review/SKILL.md'), '---\nname: review\n---\n');
		writeJson(path.join(root, '.mcp.json'), {
			mcpServers: { github: { command: 'gh-mcp', env: { GITHUB_TOKEN: '${GITHUB_TOKEN}' } } },
		});
		write(
			path.join(root, '.maestro/cue.yaml'),
			yaml.dump({
				subscriptions: ['agent-gee', 'agent-cee'].map((id) => ({
					name: `tick-${id}`,
					event: 'time.heartbeat',
					agent_id: id,
					interval_minutes: 15,
					prompt: 'go',
					pipeline_name: 'Mixed',
				})),
			})
		);
		const agent = (id: string, name: string, toolType: string, env: Record<string, string>) => ({
			id,
			name,
			toolType,
			cwd: root,
			projectRoot: root,
			autoRunFolderPath: path.join(root, '.maestro/playbooks'),
			customEnvVars: env,
		});
		writeJson(path.join(dataDir, 'maestro-sessions.json'), {
			sessions: [
				agent('agent-gee', 'Gee', 'grok', { GROK_CLAUDE_MCPS_ENABLED: '0' }),
				agent('agent-cee', 'Cee', 'claude-code', {}),
			],
		});
		return { dataDir, root };
	}

	const exportMixed = (dataDir: string, name: string) =>
		exportCueBundle({
			dataDir,
			pipeline: 'Mixed',
			outputPath: path.join(tmp, name),
			producerVersion: PRODUCER,
			claudeConfigDir: path.join(tmp, 'claude-home'),
		}).then(() => path.join(tmp, name));

	it('imports supported Grok resources and secret names, then re-exports byte for byte', async () => {
		const source = seedGrokSource();
		const first = await exportMixed(source.dataDir, 'grok-first.zip');
		const manifest = manifestOf(first);
		expect(manifest.workspaces[0].grok?.resources.map((r) => r.path)).toEqual([
			'AGENTS.md',
			'CLAUDE.md',
			'.grok/skills/triage',
			'.agents/skills/lint',
		]);
		expect(manifest.workspaces[0].grok?.mcpServers).toEqual([
			{ name: 'github', enabled: false, secrets: ['GITHUB_TOKEN'] },
		]);
		// The Claude record keeps its own shape beside the Grok block.
		expect(manifest.workspaces[0].claude).toEqual({
			skills: ['review'],
			mcpServers: ['github'],
			projectMemory: ['CLAUDE.md'],
		});

		const dataDir = path.join(tmp, 'server', 'data');
		const root = path.join(tmp, 'server', 'a', 'web');
		fakeClone(root);
		const result = await importCueBundle({
			bundlePath: first,
			dataDir,
			workspaces: { web: root },
			runningVersion: PRODUCER,
			claudeConfigDir: path.join(tmp, 'server-claude'),
			allowMcpCommands: true,
			startPaused: false,
			env: {},
			runSecretsDir: null,
		});
		expect(result.applied).toBe(true);
		for (const rel of [
			'AGENTS.md',
			'.grok/skills/triage/SKILL.md',
			'.agents/skills/lint/SKILL.md',
		]) {
			expect(fs.existsSync(path.join(root, rel)), rel).toBe(true);
		}
		const sessions = readSessionsStoreFile(dataDir).sessions;
		const gee = sessions.find((s) => s.id === 'agent-gee')!;
		expect(gee.requiredSecrets).toEqual(['GITHUB_TOKEN']);
		expect(gee.customEnvVars).toEqual({ GROK_CLAUDE_MCPS_ENABLED: '0' });

		const second = await exportMixed(dataDir, 'grok-second.zip');
		expectSameZip(first, second);
	});
});
