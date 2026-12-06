/**
 * Tests for the Memory Agent installer bridge.
 *
 * Pure helpers are checked directly. installMemoryKit runs the real bundled
 * scripts/agent-memory-kit/install.sh against throwaway git repositories, the
 * generated Cue config is read back through the engine's own loader, and the
 * kit's `mem` lock helper is exercised for the review findings (unvalidated
 * lock metadata, ownership tokens, stale reclaim, symlinks).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync, spawnSync } from 'child_process';

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
const windows = vi.hoisted(() => ({ value: false }));
vi.mock('../../shared/platformDetection', async (importOriginal) => ({
	...(await importOriginal<typeof import('../../shared/platformDetection')>()),
	isWindows: () => windows.value,
}));

import {
	buildMemoryKitInstallArgs,
	claudeLocalProblem,
	finishMemoryKit,
	installFailureReleasesName,
	memoryAgentName,
	memoryCueSubscriptions,
	memoryKitProvider,
	prepareMemoryKit,
	releaseMemoryKit,
	reserveMemoryName,
	resolveMemoryKitDir,
	writeMemoryCueSubscriptions,
} from '../../main/memory-kit';
import {
	combineSessionMessages,
	MEMORY_AGENT_SSH_REFUSAL,
	memoryAgentSessionMessage,
	memoryAgentSshRefusal,
	memoryNameInSessionMessage,
	stripMemorySessionMessage,
} from '../../shared/memoryKit';

/** prepare + finish, the way the app runs them around agent creation. */
async function installMemoryKit(r: {
	cwd: string;
	agentName: string;
	toolType: string;
	agentId: string;
}) {
	const prepared = await prepareMemoryKit(r);
	if (!prepared.success) return prepared;
	const finished = await finishMemoryKit({
		cwd: r.cwd,
		memoryName: prepared.memoryName,
		agentId: r.agentId,
	});
	return finished.success ? { ...finished, output: prepared.output } : finished;
}
import { loadCueConfigDetailed } from '../../main/cue/cue-yaml-loader';

/** Real installer and `mem` runs spawn many processes; a loaded machine can take over 10 s. */
const SPAWN_TEST_TIMEOUT_MS = 30_000;

const tempDirs: string[] = [];
afterEach(() => {
	windows.value = false;
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix = 'memory-kit-test-'): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function tempRepo(): string {
	const dir = tempDir();
	execFileSync('git', ['init', '-q'], { cwd: dir });
	return dir;
}

/** A folder with fake commands to put first on PATH (root-safe, unlike read-only folders). */
function fakeCommands(commands: Record<string, string>): { PATH: string } {
	const dir = tempDir('memory-kit-fakebin-');
	for (const [name, body] of Object.entries(commands)) {
		fs.writeFileSync(path.join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
	}
	return { PATH: `${dir}:${process.env.PATH}` };
}

const request = (cwd: string, over: Record<string, string> = {}) => ({
	cwd,
	agentName: 'Dev',
	toolType: 'claude-code',
	agentId: 'id-dev',
	...over,
});

describe('memory-kit helpers', () => {
	it('turns display names into memory-safe names', () => {
		expect(memoryAgentName('API-Gateway-Tester')).toBe('API-Gateway-Tester');
		expect(memoryAgentName('  My Dev Agent! ')).toBe('My-Dev-Agent');
		expect(memoryAgentName('../etc/passwd')).toBe('etc-passwd');
		expect(memoryAgentName('***')).toBe('agent');
		expect(memoryAgentName('x'.repeat(100))).toHaveLength(64);
		// Truncation never leaves edge punctuation, so every result is a fixed point.
		for (const n of [`${'x'.repeat(63)}.suffix`, 'a'.repeat(64) + '-b', '.-.', 'Dev One']) {
			const once = memoryAgentName(n);
			expect(memoryAgentName(once)).toBe(once);
			expect(once).not.toMatch(/^[-.]|[-.]$/);
		}
	});

	it('strips only the naming line, keeping the rest of a message', () => {
		const line = memoryAgentSessionMessage('Dev');
		expect(stripMemorySessionMessage(combineSessionMessages(line, 'Be terse.'))).toBe('Be terse.');
		expect(stripMemorySessionMessage(line)).toBeUndefined();
		expect(stripMemorySessionMessage('Be terse.')).toBe('Be terse.');
		expect(stripMemorySessionMessage(undefined)).toBeUndefined();
		// Text the user put on the same line is kept; a look-alike line is not touched.
		expect(stripMemorySessionMessage(`${line} Be terse.`)).toBe('Be terse.');
		const lookalike = line.replace('mem init Dev', 'mem init Other');
		expect(stripMemorySessionMessage(lookalike)).toBe(lookalike);
	});

	it('finds a Memory Agent by its naming line and refuses one on an SSH remote', () => {
		const line = memoryAgentSessionMessage('Dev');
		expect(memoryNameInSessionMessage(combineSessionMessages(line, 'Be terse.'))).toBe('Dev');
		expect(memoryNameInSessionMessage('Be terse.')).toBeUndefined();
		expect(memoryNameInSessionMessage(undefined)).toBeUndefined();
		expect(memoryAgentSshRefusal(line, true)).toBe(MEMORY_AGENT_SSH_REFUSAL);
		expect(memoryAgentSshRefusal(line, false)).toBeUndefined();
		expect(memoryAgentSshRefusal('Be terse.', true)).toBeUndefined();
	});

	it('gives Claude Code the CLAUDE.local.md route and everyone else the session message route', () => {
		expect(memoryKitProvider('claude-code')).toBe('claude');
		expect(memoryKitProvider('codex')).toBe('codex');
		expect(memoryKitProvider('opencode')).toBe('codex');
	});

	it('runs the installer without its own Cue writer', () => {
		expect(buildMemoryKitInstallArgs('/kit/install.sh', '/repo', 'Dev-1', 'codex')).toEqual([
			'/kit/install.sh',
			'/repo',
			'Dev-1',
			'--provider',
			'codex',
			'--no-cue',
			'--no-claude-local',
		]);
	});

	it('finds the bundled kit in the repository during development', () => {
		expect(fs.existsSync(path.join(resolveMemoryKitDir(), 'install.sh'))).toBe(true);
	});

	it('refuses on Windows without running anything', async () => {
		windows.value = true;
		const result = await prepareMemoryKit(request(tempDir()));
		expect(result.success).toBe(false);
		expect(result.error).toMatch(/Windows/);
	});

	it('reserves names atomically: colliding display names get their own memory', () => {
		const repo = tempDir();
		expect(reserveMemoryName(repo, 'Dev One')).toBe('Dev-One');
		expect(reserveMemoryName(repo, 'Dev-One')).toBe('Dev-One-2'); // reserved, even before finish
		fs.mkdirSync(path.join(repo, '.maestro', 'memory', 'agents', 'Solo')); // standalone, unowned
		expect(reserveMemoryName(repo, 'Solo')).toBe('Solo-2');
	});

	it('never hands an unbound reservation to a second agent, however old', () => {
		const repo = tempDir();
		expect(reserveMemoryName(repo, 'Dev')).toBe('Dev');
		const marker = path.join(repo, '.maestro', 'memory', 'agents', 'Dev', '.reserved');
		const old = new Date(Date.now() - 24 * 60 * 60_000);
		fs.utimesSync(marker, old, old);
		expect(reserveMemoryName(repo, 'Dev')).toBe('Dev-2'); // an agent may already use Dev
	});

	it('releases a reservation whose agent was not created, and only such a one', async () => {
		const repo = tempDir();
		expect(reserveMemoryName(repo, 'Dev')).toBe('Dev');
		expect((await releaseMemoryKit({ cwd: repo, memoryName: 'Dev' })).success).toBe(true);
		expect(reserveMemoryName(repo, 'Dev')).toBe('Dev');
		fs.writeFileSync(path.join(repo, '.maestro', 'memory', 'agents', 'Dev', '.agent-id'), 'a\n');
		expect((await releaseMemoryKit({ cwd: repo, memoryName: 'Dev' })).success).toBe(false);
		expect(fs.existsSync(path.join(repo, '.maestro', 'memory', 'agents', 'Dev'))).toBe(true);
	});

	it('binds only a reserved name, never through a symlinked folder', async () => {
		const repo = tempDir();
		fs.mkdirSync(path.join(repo, '.maestro', 'memory', 'agents', 'Solo'), { recursive: true });
		const unreserved = await finishMemoryKit({ cwd: repo, memoryName: 'Solo', agentId: 'x' });
		expect(unreserved.error).toMatch(/not reserved/);

		const linked = tempDir();
		const outside = tempDir('memory-kit-outside-');
		fs.mkdirSync(path.join(linked, '.maestro', 'memory'), { recursive: true });
		fs.mkdirSync(path.join(outside, 'Dev'));
		fs.writeFileSync(path.join(outside, 'Dev', '.reserved'), '1\n');
		fs.symlinkSync(outside, path.join(linked, '.maestro', 'memory', 'agents'));
		const result = await finishMemoryKit({ cwd: linked, memoryName: 'Dev', agentId: 'x' });
		expect(result.error).toMatch(/symlink/);
		expect(fs.existsSync(path.join(outside, 'Dev', '.agent-id'))).toBe(false);
	});
});

describe('installFailureReleasesName', () => {
	it('gives the name back only when nothing of the install can still be running', () => {
		expect(installFailureReleasesName(3)).toBe(true); // the installer stopped on its own failure
		expect(installFailureReleasesName('ENOENT')).toBe(true); // bash never started
		expect(installFailureReleasesName('EACCES')).toBe(true);
		expect(installFailureReleasesName('ETIMEDOUT')).toBe(false); // only the shell was killed
		expect(installFailureReleasesName('ERR_CHILD_PROCESS_STDIO_MAXBUFFER')).toBe(false);
		for (const code of [1, 2, 4, 137, 143]) expect(installFailureReleasesName(code)).toBe(false);
	});
});

describe('malformed requests', () => {
	it('are refused as internal errors before anything is written', async () => {
		const dir = tempDir();
		const cases: [Promise<{ success: boolean; error?: string }>, RegExp][] = [
			[prepareMemoryKit(undefined as never), /\(prepare; request: undefined\)/],
			[prepareMemoryKit(null as never), /\(prepare; request: null\)/],
			[prepareMemoryKit('x' as never), /\(prepare; request: string\)/],
			[prepareMemoryKit({ cwd: dir } as never), /agentName: missing, toolType: missing/],
			[prepareMemoryKit({ ...request(dir), cwd: '' }), /cwd: empty/],
			[prepareMemoryKit({ ...request(dir), cwd: 'relative/dir' }), /cwd: not an absolute path/],
			[
				finishMemoryKit({ cwd: dir, memoryName: 'Dev', agentId: 7 } as never),
				/\(finish; agentId: number\)/,
			],
			[releaseMemoryKit({ cwd: dir } as never), /\(release; memoryName: missing\)/],
		];
		for (const [result, pattern] of cases) {
			const r = await result;
			expect(r.success).toBe(false);
			expect(r.error).toMatch(/^internal error: malformed memory kit request/);
			expect(r.error).toMatch(pattern);
		}
		expect(fs.readdirSync(dir)).toEqual([]);
	});
});

describe('reserveMemoryName on a failed marker write', () => {
	it('gives the name back, removing only what it made', () => {
		const repo = tempDir();
		const agents = path.join(repo, '.maestro', 'memory', 'agents');
		const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
		const spy = vi.spyOn(fs, 'writeSync').mockImplementationOnce(() => {
			throw full;
		});
		try {
			expect(() => reserveMemoryName(repo, 'Dev')).toThrow(/no space left/);
			expect(fs.readdirSync(agents)).toEqual([]); // the partial marker and the folder are gone
			// Something another writer put in the folder meanwhile is kept, and the name stays taken.
			spy.mockImplementationOnce(() => {
				fs.writeFileSync(path.join(agents, 'Dev', 'theirs.md'), 'x');
				throw full;
			});
			let thrown: unknown;
			try {
				reserveMemoryName(repo, 'Dev');
			} catch (error) {
				thrown = error;
			}
			expect((thrown as NodeJS.ErrnoException).code).toBe('ENOSPC');
			expect(fs.readdirSync(path.join(agents, 'Dev'))).toEqual(['theirs.md']);
		} finally {
			spy.mockRestore();
		}
		expect(reserveMemoryName(repo, 'Dev')).toBe('Dev-2');
	});
});

describe('claudeLocalProblem', () => {
	it('reports a CLAUDE.local.md it cannot read instead of throwing, and refuses a dangling symlink', () => {
		const dir = tempDir();
		const file = path.join(dir, 'CLAUDE.local.md');
		expect(claudeLocalProblem(dir)).toBeUndefined();
		fs.mkdirSync(file);
		expect(claudeLocalProblem(dir)).toMatch(/cannot read .*CLAUDE\.local\.md/);
		fs.rmdirSync(file);
		fs.symlinkSync(path.join(dir, 'missing-target'), file);
		expect(claudeLocalProblem(dir)).toMatch(/refusing to follow symlink/);
		const notADir = path.join(dir, 'plain-file');
		fs.writeFileSync(notADir, 'x');
		expect(claudeLocalProblem(notADir)).toMatch(/cannot read/);
	});
});

describe('writeMemoryCueSubscriptions', () => {
	it('keeps an existing config (other subscriptions, settings) and the engine accepts the result', () => {
		const repo = tempDir();
		fs.mkdirSync(path.join(repo, '.maestro'));
		fs.writeFileSync(
			path.join(repo, '.maestro', 'cue.yaml'),
			[
				'# Pipeline: Mine',
				'subscriptions:',
				'- name: standup',
				'  event: time.scheduled',
				'  schedule_times: ["09:30"]',
				'  prompt: hello',
				'settings:',
				'  timeout_minutes: 45',
				'',
			].join('\n')
		);
		const prompts = path.join(repo, '.maestro', 'memory', 'prompts');
		fs.mkdirSync(prompts, { recursive: true });
		for (const p of ['heartbeat', 'dream']) fs.writeFileSync(path.join(prompts, `Dev-${p}.md`), p);
		writeMemoryCueSubscriptions(repo, 'Dev', 'id-dev');
		writeMemoryCueSubscriptions(repo, 'Dev', 'id-dev'); // re-install replaces, never duplicates
		const raw = fs.readFileSync(path.join(repo, '.maestro', 'cue.yaml'), 'utf8');
		expect(raw.startsWith('# Pipeline: Mine')).toBe(true);
		expect(raw.match(/memory-heartbeat-Dev/g)).toHaveLength(1);
		const loaded = loadCueConfigDetailed(repo);
		expect(loaded.ok).toBe(true);
		if (!loaded.ok) return;
		const names = loaded.config.subscriptions.map((s) => s.name);
		expect(names).toEqual(['standup', 'memory-heartbeat-Dev', 'memory-dream-Dev']);
		expect(loaded.config.settings.timeout_minutes).toBe(45);
		expect(loaded.warnings.filter((w) => w.includes('memory-'))).toEqual([]);
	});

	it('handles an empty subscriptions list and updates a legacy maestro-cue.yaml in place', () => {
		const repo = tempDir();
		fs.writeFileSync(path.join(repo, 'maestro-cue.yaml'), 'subscriptions: []\n');
		writeMemoryCueSubscriptions(repo, 'Dev', 'id-dev');
		expect(fs.existsSync(path.join(repo, '.maestro', 'cue.yaml'))).toBe(false); // nothing shadows it
		expect(fs.readFileSync(path.join(repo, 'maestro-cue.yaml'), 'utf8')).toContain(
			'memory-heartbeat-Dev'
		);
		const loaded = loadCueConfigDetailed(repo);
		expect(loaded.ok && loaded.config.subscriptions.map((s) => s.name)).toEqual(
			memoryCueSubscriptions('Dev', 'id-dev').map((s) => s.name)
		);
	});

	it('refuses to write through a symlinked cue.yaml', () => {
		const repo = tempDir();
		const outside = path.join(tempDir(), 'elsewhere.yaml');
		fs.writeFileSync(outside, 'subscriptions: []\n');
		fs.mkdirSync(path.join(repo, '.maestro'));
		fs.symlinkSync(outside, path.join(repo, '.maestro', 'cue.yaml'));
		expect(() => writeMemoryCueSubscriptions(repo, 'Dev', 'id-dev')).toThrow(/symlink/);
		expect(fs.readFileSync(outside, 'utf8')).toBe('subscriptions: []\n');
	});
});

describe.skipIf(process.platform === 'win32')(
	'installMemoryKit (real installer)',
	{ timeout: SPAWN_TEST_TIMEOUT_MS },
	() => {
		/** The installer the way a user runs it, without python3 (Codex provider, no CLAUDE.local.md). */
		const install = (repo: string, env: Record<string, string> = {}, extra: string[] = []) =>
			spawnSync(
				'bash',
				[
					path.join(resolveMemoryKitDir(), 'install.sh'),
					repo,
					'Dev',
					'--no-cue',
					'--provider',
					'codex',
					'--no-claude-local',
					...extra,
				],
				{ encoding: 'utf8', env: { ...process.env, ...env } }
			);

		it('creates per-agent memory, Cue subscriptions, and git excludes, and is idempotent', async () => {
			const repo = tempRepo();
			const first = await installMemoryKit(request(repo));
			expect(first).toMatchObject({ success: true, memoryName: 'Dev' });
			expect(first.newSessionMessage).toBe(memoryAgentSessionMessage('Dev'));

			const mem = path.join(repo, '.maestro', 'memory');
			expect(fs.existsSync(path.join(mem, 'agents', 'Dev', 'bank', 'designPrinciples.md'))).toBe(
				true
			);
			expect(fs.readFileSync(path.join(mem, 'agents', 'Dev', '.agent-id'), 'utf8').trim()).toBe(
				'id-dev'
			);
			expect(fs.readFileSync(path.join(repo, 'CLAUDE.local.md'), 'utf8')).toContain(
				'agent-memory-kit:begin'
			);
			const loaded = loadCueConfigDetailed(repo);
			expect(loaded.ok).toBe(true);
			expect(loaded.ok && loaded.warnings).toEqual([]);
			const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
			expect(exclude).toContain('.maestro/');
			expect(exclude).toContain('CLAUDE.local.md');

			// A second agent in the same folder gets its own memory; re-running the kit and
			// finish for the first agent keeps its notes and never duplicates its Cue entries.
			fs.appendFileSync(path.join(mem, 'agents', 'Dev', 'bank', 'lessons.md'), '\nkeep me\n');
			expect(
				(
					await installMemoryKit(
						request(repo, { agentName: 'Tester', agentId: 'id-t', toolType: 'codex' })
					)
				).success
			).toBe(true);
			execFileSync('bash', [
				path.join(resolveMemoryKitDir(), 'install.sh'),
				repo,
				'Dev',
				'--no-cue',
			]);
			expect(
				(await finishMemoryKit({ cwd: repo, memoryName: 'Dev', agentId: 'id-dev' })).success
			).toBe(true);
			expect(
				fs.readFileSync(path.join(mem, 'agents', 'Dev', 'bank', 'lessons.md'), 'utf8')
			).toContain('keep me');
			expect(fs.existsSync(path.join(mem, 'agents', 'Tester', 'bank', 'lessons.md'))).toBe(true);
			const cue = fs.readFileSync(path.join(repo, '.maestro', 'cue.yaml'), 'utf8');
			expect(cue.match(/name: memory-heartbeat-Dev$/gm)).toHaveLength(1);
			expect(cue).toContain('name: memory-heartbeat-Tester');
			// Only the kit's files are hidden from git; the project's own cue.yaml stays visible.
			expect(
				execFileSync('git', ['status', '--porcelain', '-uall'], {
					cwd: repo,
					encoding: 'utf8',
				}).trim()
			).toBe('?? .maestro/cue.yaml');
		});

		it('prints the same New Session Message the app stores', async () => {
			const repo = tempRepo();
			const out = execFileSync(
				'bash',
				[
					path.join(resolveMemoryKitDir(), 'install.sh'),
					repo,
					'Dev',
					'--provider',
					'codex',
					'--no-cue',
				],
				{ encoding: 'utf8' }
			);
			expect(out).toContain(memoryAgentSessionMessage('Dev'));
		});

		it('installs parallel agents, even with the same name, without losing any', async () => {
			const repo = tempRepo();
			const results = await Promise.all(
				['a', 'b', 'c'].map((id) => installMemoryKit(request(repo, { agentId: `id-${id}` })))
			);
			expect(results.every((r) => r.success)).toBe(true);
			expect(results.map((r) => r.memoryName).sort()).toEqual(['Dev', 'Dev-2', 'Dev-3']);
			const loaded = loadCueConfigDetailed(repo);
			expect(loaded.ok && loaded.config.subscriptions.length).toBe(6);
		});

		it('refuses to bind a memory name owned by another agent', async () => {
			const repo = tempRepo();
			expect((await installMemoryKit(request(repo))).success).toBe(true);
			const clash = await finishMemoryKit({
				cwd: repo,
				memoryName: 'Dev',
				agentId: 'someone-else',
			});
			expect(clash.success).toBe(false);
			expect(clash.error).toMatch(/belongs to another agent/);
		});

		it('escapes pattern characters in a nested project path', async () => {
			const repo = tempRepo();
			const nested = path.join(repo, 'packages', '[demo]');
			fs.mkdirSync(nested, { recursive: true });
			expect((await installMemoryKit(request(nested))).success).toBe(true);
			expect(
				execFileSync('git', ['status', '--porcelain', '-uall'], {
					cwd: repo,
					encoding: 'utf8',
				}).trim()
			).toBe('?? packages/[demo]/.maestro/cue.yaml');
		});

		it('writes the shared kit files readable by everyone (0644), mem executable', async () => {
			const repo = tempRepo();
			expect((await installMemoryKit(request(repo))).success).toBe(true);
			const mode = (p: string) =>
				fs.statSync(path.join(repo, '.maestro', 'memory', p)).mode & 0o777;
			expect(mode('RULES.md')).toBe(0o644);
			expect(mode('prompts/Dev-heartbeat.md')).toBe(0o644);
			expect(mode('bin/mem')).toBe(0o755);
			expect(mode('agents/Dev/bank/lessons.md')).toBe(0o644);
			expect(mode('agents/Dev/MEMORY.md')).toBe(0o644);
		});

		it('anchors git excludes at a nested project inside a repository', async () => {
			const repo = tempRepo();
			const nested = path.join(repo, 'packages', 'app');
			fs.mkdirSync(nested, { recursive: true });
			expect((await installMemoryKit(request(nested))).success).toBe(true);
			const exclude = fs.readFileSync(path.join(repo, '.git', 'info', 'exclude'), 'utf8');
			expect(exclude).toContain('/packages/app/.maestro/memory/');
			expect(exclude).toContain('/packages/app/CLAUDE.local.md');
			expect(
				execFileSync('git', ['status', '--porcelain', '-uall'], {
					cwd: repo,
					encoding: 'utf8',
				}).trim()
			).toBe('?? packages/app/.maestro/cue.yaml');
		});

		it('never writes through planted temp-file symlinks', async () => {
			const repo = tempRepo();
			const outside = tempDir('memory-kit-outside-');
			const victim = path.join(outside, 'victim');
			fs.writeFileSync(victim, 'original\n');
			fs.mkdirSync(path.join(repo, '.maestro'));
			for (const p of ['CLAUDE.local.md.tmp', '.maestro/cue.yaml.tmp']) {
				fs.symlinkSync(victim, path.join(repo, p));
			}
			expect((await installMemoryKit(request(repo))).success).toBe(true);
			expect(fs.readFileSync(victim, 'utf8')).toBe('original\n');
		});

		it('refuses a symlinked memory directory and leaves its target alone', async () => {
			const repo = tempRepo();
			const outside = tempDir('memory-kit-outside-');
			fs.mkdirSync(path.join(repo, '.maestro'));
			fs.symlinkSync(outside, path.join(repo, '.maestro', 'memory'));
			const result = await installMemoryKit(request(repo));
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/symlink/);
			expect(fs.readdirSync(outside)).toEqual([]);
		});

		it('keeps the permissions of an existing CLAUDE.local.md', async () => {
			const repo = tempRepo();
			const file = path.join(repo, 'CLAUDE.local.md');
			fs.writeFileSync(file, 'private notes\n', { mode: 0o600 });
			fs.chmodSync(file, 0o600);
			expect((await installMemoryKit(request(repo))).success).toBe(true);
			expect(fs.statSync(file).mode & 0o777).toBe(0o600);
			expect(fs.readFileSync(file, 'utf8')).toMatch(/^private notes\n/);
		});

		it('never installs through a planted install lock', async () => {
			const repo = tempRepo();
			const outside = tempDir('memory-kit-outside-');
			fs.mkdirSync(path.join(repo, '.maestro'));
			fs.symlinkSync(outside, path.join(repo, '.maestro', '.memory-install.lock'));
			const result = install(repo, { MEMORY_KIT_LOCK_TRIES: '2' });
			expect(result.status).toBe(3);
			expect(result.stderr).toMatch(/another memory install is running/);
			expect(fs.readdirSync(outside)).toEqual([]);
			expect(fs.existsSync(path.join(repo, '.maestro', 'memory'))).toBe(false);
		});

		it('refuses a symlinked git exclude and leaves its target alone', () => {
			const repo = tempRepo();
			const outside = tempDir('memory-kit-outside-');
			const victim = path.join(outside, 'exclude');
			fs.writeFileSync(victim, 'original\n');
			const exclude = path.join(repo, '.git', 'info', 'exclude');
			fs.mkdirSync(path.dirname(exclude), { recursive: true });
			fs.rmSync(exclude, { force: true });
			fs.symlinkSync(victim, exclude);
			const result = install(repo);
			expect(result.status).toBe(3);
			expect(result.stderr).toMatch(/refusing to follow symlink/);
			expect(fs.readFileSync(victim, 'utf8')).toBe('original\n');
			expect(fs.existsSync(path.join(repo, '.maestro', 'memory'))).toBe(false);
		});

		it('refuses an empty heartbeat time before any write', () => {
			const repo = tempRepo();
			for (const heartbeat of ['09:00,,13:00', ',09:00', '09:00,']) {
				const result = install(repo, {}, ['--heartbeat', heartbeat]);
				expect(result.status).toBe(3);
				expect(result.stderr).toMatch(/invalid --heartbeat/);
			}
			expect(fs.existsSync(path.join(repo, '.maestro'))).toBe(false);
		});

		it('treats a directory at the install lock as held and never writes into it', () => {
			const repo = tempRepo();
			const lock = path.join(repo, '.maestro', '.memory-install.lock');
			fs.mkdirSync(lock, { recursive: true });
			const result = install(repo, { MEMORY_KIT_LOCK_TRIES: '1' });
			expect(result.status).toBe(3);
			expect(result.stderr).toMatch(/another memory install is running.*\(rm or rmdir\)/);
			expect(fs.readdirSync(lock)).toEqual([]); // ln's stray inner link was removed
			expect(fs.existsSync(path.join(repo, '.maestro', 'memory'))).toBe(false);
		});

		it('stops at once when the install lock cannot be created at all', () => {
			const repo = tempRepo();
			const started = Date.now();
			const result = install(repo, {
				MEMORY_KIT_LOCK_TRIES: '30',
				...fakeCommands({ ln: 'echo "ln: $3: Permission denied" >&2; exit 1' }),
			});
			expect(result.status).toBe(3);
			expect(result.stderr).toMatch(
				/cannot create the lock link .*memory-install\.lock: ln: .*Permission denied/
			);
			expect(Date.now() - started).toBeLessThan(10_000); // no lock wait
			expect(fs.existsSync(path.join(repo, '.maestro', 'memory'))).toBe(false);
		});

		it('validates the lock wait before any write', () => {
			for (const bad of ['0', '0000', 'x', '12345']) {
				const repo = tempRepo();
				const result = install(repo, { MEMORY_KIT_LOCK_TRIES: bad });
				expect(result.status).toBe(3);
				expect(result.stderr).toMatch(
					/MEMORY_KIT_LOCK_TRIES must be a whole number from 1 to 9999/
				);
				expect(fs.existsSync(path.join(repo, '.maestro'))).toBe(false);
			}
			expect(install(tempRepo(), { MEMORY_KIT_LOCK_TRIES: '08' }).status).toBe(0);
		});

		it('exits 3 for its own failures (inside functions too), and keeps a signal status', () => {
			const repo = tempRepo();
			expect(install(repo).status).toBe(0);
			// put's mktemp fails inside the function.
			expect(install(repo, fakeCommands({ mktemp: 'exit 1' })).status).toBe(3);
			// git's fatal error is 128, which is not a signal.
			const git = 'case "$*" in *--git-dir*) exit 0 ;; esac; exit 128';
			expect(install(repo, fakeCommands({ git })).status).toBe(3);
			const killed = install(repo, fakeCommands({ cp: 'kill -KILL $$' }));
			expect(killed.status).toBe(137);
			// Cleanup still ran: no install lock and no half-built template stage are left.
			const maestro = path.join(repo, '.maestro');
			expect(
				fs.lstatSync(path.join(maestro, '.memory-install.lock'), { throwIfNoEntry: false })
			).toBe(undefined);
			expect(
				fs.readdirSync(path.join(maestro, 'memory')).filter((f) => f.startsWith('.kit-'))
			).toEqual([]);
		});

		it('a cleanup step that fails never turns a finished install into a failure', () => {
			const repo = tempRepo();
			expect(install(repo).status).toBe(0);
			// The old .kit cannot be removed after the swap.
			const rm =
				'for a in "$@"; do case "$a" in *.kit-old.*) echo "rm: $a: Permission denied" >&2; exit 1 ;; esac; done; exec /bin/rm "$@"';
			const result = install(repo, fakeCommands({ rm }));
			expect(result.status).toBe(0);
			expect(
				fs.lstatSync(path.join(repo, '.maestro', '.memory-install.lock'), { throwIfNoEntry: false })
			).toBeUndefined();
		});

		it('puts the previous templates back when stopped in the middle of the .kit swap', () => {
			const repo = tempRepo();
			expect(install(repo).status).toBe(0);
			const memDir = path.join(repo, '.maestro', 'memory');
			const kitOld = () => fs.readdirSync(memDir).filter((f) => f.startsWith('.kit-old.'));
			// The stage rename never happens: the installer is terminated right there.
			const killOnSwap =
				'exec >/dev/null 2>&1; case "$1" in *.kit-new.*) kill -TERM $PPID; sleep 2; exit 1 ;; esac';
			const stopped = install(repo, fakeCommands({ mv: `${killOnSwap}; exec /bin/mv "$@"` }));
			expect(stopped.signal === 'SIGTERM' || stopped.status === 143).toBe(true);
			expect(fs.readdirSync(path.join(memDir, '.kit')).sort()).toEqual(['agent', 'bank']);
			expect(kitOld()).toEqual([]);
			expect(spawnSync('bash', [path.join(memDir, 'bin', 'mem'), 'init', 'Other']).status).toBe(0);
			// When the restore fails too, the previous templates stay in their backup folder.
			const noRestore = `${killOnSwap}; case "$1" in *.kit-old.*/kit) exit 1 ;; esac; exec /bin/mv "$@"`;
			const lost = install(repo, fakeCommands({ mv: noRestore }));
			expect(lost.signal === 'SIGTERM' || lost.status === 143).toBe(true);
			expect(fs.existsSync(path.join(memDir, '.kit'))).toBe(false);
			expect(kitOld()).toHaveLength(1);
			expect(fs.readdirSync(path.join(memDir, kitOld()[0], 'kit', 'bank')).length).toBeGreaterThan(
				0
			);
		});

		it('keeps in .kit only the templates mem init reads, readable by everyone under any umask', () => {
			const repo = tempRepo();
			const script = path.join(resolveMemoryKitDir(), 'install.sh');
			const result = spawnSync(
				'bash',
				[
					'-c',
					'umask 077; exec bash "$@"',
					'bash',
					script,
					repo,
					'Dev',
					'--no-cue',
					'--provider',
					'codex',
				],
				{ encoding: 'utf8' }
			);
			expect(result.status).toBe(0);
			const kit = path.join(repo, '.maestro', 'memory', '.kit');
			const mode = (p: string) => fs.statSync(path.join(kit, p)).mode & 0o777;
			expect(fs.readdirSync(kit).sort()).toEqual(['agent', 'bank']);
			for (const dir of ['.', 'bank', 'agent']) expect(mode(dir)).toBe(0o755);
			expect(mode('bank/lessons.md')).toBe(0o644);
			expect(mode('agent/MEMORY.md')).toBe(0o644);
		});

		it('gives the name back when the installer stops on its own failure', async () => {
			const repo = tempRepo();
			const lock = path.join(repo, '.maestro', '.memory-install.lock');
			fs.mkdirSync(lock, { recursive: true });
			process.env.MEMORY_KIT_LOCK_TRIES = '1';
			try {
				const failed = await prepareMemoryKit(request(repo));
				expect(failed.success).toBe(false);
				expect(failed.error).toMatch(/another memory install is running/);
				expect(fs.readdirSync(path.join(repo, '.maestro', 'memory', 'agents'))).toEqual([]);
				fs.rmdirSync(lock);
				expect(await prepareMemoryKit(request(repo))).toMatchObject({
					success: true,
					memoryName: 'Dev',
				});
			} finally {
				delete process.env.MEMORY_KIT_LOCK_TRIES;
			}
		});

		it('gives the name back when the preflight refuses a symlinked kit folder', async () => {
			const repo = tempRepo();
			const outside = tempDir('memory-kit-outside-');
			fs.mkdirSync(path.join(repo, '.maestro', 'memory'), { recursive: true });
			fs.symlinkSync(outside, path.join(repo, '.maestro', 'memory', 'bin'));
			const result = await prepareMemoryKit(request(repo));
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/refusing to follow symlink/);
			expect(fs.readdirSync(path.join(repo, '.maestro', 'memory', 'agents'))).toEqual([]);
			expect(fs.readdirSync(outside)).toEqual([]);
		});

		it('refuses a CLAUDE.local.md with a damaged memory block', async () => {
			const repo = tempRepo();
			fs.writeFileSync(
				path.join(repo, 'CLAUDE.local.md'),
				'mine\n<!-- agent-memory-kit:begin -->\nhalf\n'
			);
			const result = await installMemoryKit(request(repo));
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/damaged agent-memory-kit block/);
			expect(fs.readFileSync(path.join(repo, 'CLAUDE.local.md'), 'utf8')).toBe(
				'mine\n<!-- agent-memory-kit:begin -->\nhalf\n'
			);
		});

		it('fails cleanly for a missing working directory', async () => {
			const result = await prepareMemoryKit(
				request(path.join(os.tmpdir(), 'does-not-exist-memory-kit'))
			);
			expect(result.success).toBe(false);
			expect(result.error).toMatch(/does not exist/);
		});
	}
);

describe.skipIf(process.platform === 'win32')(
	'mem lock helper',
	{ timeout: SPAWN_TEST_TIMEOUT_MS },
	() => {
		async function installedMem(): Promise<{ mem: string; lockDir: string }> {
			const repo = tempRepo();
			expect((await installMemoryKit(request(repo))).success).toBe(true);
			return {
				mem: path.join(repo, '.maestro', 'memory', 'bin', 'mem'),
				lockDir: path.join(repo, '.maestro', 'memory', 'agents', 'Dev', '.lock'),
			};
		}
		const run = (mem: string, args: string[], env: Record<string, string> = {}) =>
			spawnSync('bash', [mem, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
		const token = (out: string) => /TOKEN=(\S+)/.exec(out)?.[1] ?? '';

		it('releases only with the holder token', async () => {
			const { mem } = await installedMem();
			const locked = run(mem, ['lock', 'Dev']);
			expect(locked.status).toBe(0);
			expect(run(mem, ['unlock', 'Dev', 'not-the-token']).status).not.toBe(0);
			expect(run(mem, ['lock', 'Dev', '0']).status).not.toBe(0); // still held
			expect(run(mem, ['unlock', 'Dev', token(locked.stdout)]).status).toBe(0);
			expect(run(mem, ['status', 'Dev']).stdout).toContain('Dev: free');
		});

		it('force-clears a stale lock with a warning, and the old holder learns it lost the lock', async () => {
			const { mem } = await installedMem();
			const first = run(mem, ['lock', 'Dev']);
			const second = spawnSync('bash', ['-c', `sleep 2; bash "${mem}" lock Dev`], {
				encoding: 'utf8',
				env: { ...process.env, MEM_LOCK_STALE_SECS: '1' },
			});
			expect(second.status).toBe(0);
			expect(second.stderr).toContain('WARNING: force-cleared stale memory lock');
			const stale = run(mem, ['unlock', 'Dev', token(first.stdout)]);
			expect(stale.status).not.toBe(0);
			expect(stale.stderr).toMatch(/force-cleared|another session/);
			expect(run(mem, ['unlock', 'Dev', token(second.stdout)]).status).toBe(0);
		});

		it('serializes parallel sessions of one agent', async () => {
			const { mem } = await installedMem();
			const script = `t=$(bash "${mem}" lock Dev 30 | sed -n 's/^TOKEN=//p'); sleep 0.5; bash "${mem}" unlock Dev "$t"`;
			const runs = await Promise.all(
				[1, 2, 3].map(
					() =>
						new Promise<number | null>((resolve) => {
							const child = require('child_process').spawn('bash', ['-c', script]);
							child.on('close', resolve);
						})
				)
			);
			expect(runs).toEqual([0, 0, 0]); // every session got the lock and released its own
			expect(run(mem, ['status', 'Dev']).stdout).toContain('Dev: free');
		});

		it('never evaluates lock metadata as code', async () => {
			const { mem, lockDir } = await installedMem();
			const marker = path.join(tempDir(), 'pwned');
			fs.mkdirSync(lockDir);
			fs.writeFileSync(
				path.join(lockDir, 'info'),
				`holder=Dev\ntoken=t\nsince_epoch=BASH_VERSINFO[$(touch ${marker})0]\n`
			);
			run(mem, ['status', 'Dev']);
			run(mem, ['lock', 'Dev', '0']);
			expect(fs.existsSync(marker)).toBe(false);
		});

		it('never writes through a planted daily-file or warning-log symlink', async () => {
			const { mem, lockDir } = await installedMem();
			const agentDir = path.dirname(lockDir);
			const outside = tempDir('memory-kit-outside-');
			const day = new Date();
			const ymd = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
			fs.symlinkSync(path.join(outside, 'daily-target'), path.join(agentDir, 'daily', `${ymd}.md`));
			expect(run(mem, ['today', 'Dev']).status).not.toBe(0);
			fs.symlinkSync(path.join(outside, 'log-target'), path.join(agentDir, 'lock-warnings.log'));
			const first = run(mem, ['lock', 'Dev']);
			expect(first.status).toBe(0);
			const stale = spawnSync('bash', ['-c', `sleep 2; bash "${mem}" lock Dev`], {
				encoding: 'utf8',
				env: { ...process.env, MEM_LOCK_STALE_SECS: '1' },
			});
			expect(stale.stderr).toContain('WARNING: force-cleared');
			expect(fs.readdirSync(outside)).toEqual([]);
		});

		it('reads a zero-padded lock time as decimal', async () => {
			const { mem, lockDir } = await installedMem();
			fs.mkdirSync(lockDir);
			fs.writeFileSync(path.join(lockDir, 'info'), 'holder=Dev\ntoken=t\nsince_epoch=08\n');
			const status = run(mem, ['status', 'Dev']);
			expect(status.status).toBe(0);
			expect(status.stderr).not.toMatch(/value too great|octal/i);
		});

		it('clears a guard only once its holder process is gone', async () => {
			const { mem, lockDir } = await installedMem();
			const guard = `${lockDir}-guard`;
			const host = execFileSync('uname', ['-n'], { encoding: 'utf8' }).trim();
			// A live holder (this test process) keeps its guard, however long it is held.
			fs.symlinkSync(`pid=${process.pid},host=${host},token=live`, guard);
			const blocked = run(mem, ['lock', 'Dev', '0'], { MEM_GUARD_TRIES: '3' });
			expect(blocked.status).not.toBe(0);
			expect(blocked.stderr).toMatch(/guard of Dev is held/);
			expect(fs.readlinkSync(guard)).toContain('token=live');
			// A holder that exited leaves a guard the next session clears.
			fs.unlinkSync(guard);
			const gone = spawnSync('bash', ['-c', 'echo $$']).stdout.toString().trim();
			fs.symlinkSync(`pid=${gone},host=${host},token=dead`, guard);
			const locked = run(mem, ['lock', 'Dev', '0']);
			expect(locked.status).toBe(0);
			expect(run(mem, ['unlock', 'Dev', token(locked.stdout)]).status).toBe(0);
			expect(fs.lstatSync(guard, { throwIfNoEntry: false })).toBeUndefined();
		});

		it('drops its guard only once a clearer has let go of the break lock', async () => {
			const { mem, lockDir } = await installedMem();
			const guard = `${lockDir}-guard`;
			const exists = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
			// A clearer is checking the guard: the holder waits instead of removing it under it.
			fs.mkdirSync(`${guard}.break`);
			const waited = await new Promise<{
				status: number | null;
				stdout: string;
				waitedInDrop: boolean;
			}>((resolve) => {
				const child = require('child_process').spawn('bash', [mem, 'lock', 'Dev', '0'], {
					env: { ...process.env, MEM_GUARD_TRIES: '200' },
				});
				let stdout = '';
				let closed = false;
				let waitedInDrop = false;
				child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
				child.on('close', (status: number | null) => {
					closed = true;
					resolve({ status, stdout, waitedInDrop });
				});
				// The lock is written while the guard is held, so lock info plus the guard means the
				// child reached guard_drop. Held a while longer, it must still be waiting there.
				const poll = () => {
					if (closed) return;
					if (!exists(path.join(lockDir, 'info')) || !exists(guard)) {
						setTimeout(poll, 20);
						return;
					}
					setTimeout(() => {
						waitedInDrop = !closed && exists(guard) && !/TOKEN=/.test(stdout);
						fs.rmdirSync(`${guard}.break`);
					}, 300);
				};
				poll();
			});
			expect(waited.waitedInDrop).toBe(true);
			expect(waited.status).toBe(0);
			expect(exists(guard)).toBe(false);
			expect(run(mem, ['unlock', 'Dev', token(waited.stdout)]).status).toBe(0);

			// A break lock that never goes away: mem lock gives the lock back and says why,
			// so no lock is left that nobody has the token for.
			fs.mkdirSync(`${guard}.break`);
			const stuck = run(mem, ['lock', 'Dev', '0'], { MEM_GUARD_TRIES: '2' });
			expect(stuck.status).not.toBe(0);
			expect(stuck.stdout).not.toMatch(/TOKEN=/);
			expect(stuck.stderr).toMatch(/lock not taken, the lock was given back/);
			expect(stuck.stderr).toMatch(/cannot release the memory guard of Dev/);
			expect(run(mem, ['status', 'Dev']).stdout).toContain('Dev: free');

			// Once it is removed, the guard the failed lock left behind is cleared as abandoned.
			fs.rmdirSync(`${guard}.break`);
			const locked = run(mem, ['lock', 'Dev', '0']);
			expect(locked.status).toBe(0);
			// An unlock still releases the lock when only the guard cannot be released, and warns.
			fs.mkdirSync(`${guard}.break`);
			const unlocked = run(mem, ['unlock', 'Dev', token(locked.stdout)], { MEM_GUARD_TRIES: '2' });
			expect(unlocked.status).toBe(0);
			expect(unlocked.stdout).toContain('UNLOCKED memory of Dev');
			expect(unlocked.stderr).toMatch(/WARNING: cannot release the memory guard of Dev/);
			expect(run(mem, ['status', 'Dev']).stdout).toContain('Dev: free');
			fs.rmdirSync(`${guard}.break`);
		});

		it('init copes with templates swapped while it reads them', async () => {
			const { mem, lockDir } = await installedMem();
			const root = path.dirname(path.dirname(path.dirname(lockDir)));
			const kit = path.join(root, '.kit');
			// Swap .kit away and back every few ms while several inits run.
			const toggler = require('child_process').spawn('bash', [
				'-c',
				`for i in $(seq 1 60); do mv "${kit}" "${kit}-away"; sleep 0.01; mv "${kit}-away" "${kit}"; sleep 0.02; done`,
			]);
			const toggled = new Promise((resolve) => toggler.on('close', resolve));
			const inits = ['A', 'B', 'C', 'D'].map(
				(name) =>
					new Promise<number | null>((resolve) => {
						require('child_process').spawn('bash', [mem, 'init', name]).on('close', resolve);
					})
			);
			expect(await Promise.all(inits)).toEqual([0, 0, 0, 0]);
			await toggled;
			const template = fs.readdirSync(path.join(kit, 'bank')).sort();
			for (const name of ['A', 'B', 'C', 'D']) {
				const bank = path.join(root, 'agents', name, 'bank');
				expect(fs.readdirSync(bank).sort()).toEqual(template);
				for (const f of template) expect(fs.statSync(path.join(bank, f)).size).toBeGreaterThan(0);
			}
		});

		it('refuses to publish memory files without hard links, and never overwrites notes', async () => {
			const { mem, lockDir } = await installedMem();
			const agent = path.dirname(lockDir);
			const noLinks = fakeCommands({ ln: 'echo "ln: Operation not supported" >&2; exit 1' });
			const tmpLeft = () =>
				[agent, path.join(agent, 'bank')].flatMap((d) =>
					fs.readdirSync(d).filter((f) => f.startsWith('.tmp.'))
				);
			fs.writeFileSync(path.join(agent, 'MEMORY.md'), 'my notes\n');
			fs.rmSync(path.join(agent, 'bank', 'lessons.md'));
			const result = run(mem, ['init', 'Dev'], noLinks);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/could not hard-link a memory file.*Operation not supported/);
			expect(fs.readFileSync(path.join(agent, 'MEMORY.md'), 'utf8')).toBe('my notes\n');
			expect(fs.existsSync(path.join(agent, 'bank', 'lessons.md'))).toBe(false); // nothing partial
			// The same for the index file, and no temp copies are left behind either way.
			fs.copyFileSync(
				path.join(agent, 'bank', 'progress.md'),
				path.join(agent, 'bank', 'lessons.md')
			);
			fs.rmSync(path.join(agent, 'MEMORY.md'));
			expect(run(mem, ['init', 'Dev'], noLinks).status).not.toBe(0);
			expect(fs.existsSync(path.join(agent, 'MEMORY.md'))).toBe(false);
			expect(tmpLeft()).toEqual([]);
		});

		it('never takes a guard that is a directory, or a symlink to one', async () => {
			const { mem, lockDir } = await installedMem();
			const guard = `${lockDir}-guard`;
			fs.mkdirSync(guard); // e.g. left by an older mem
			expect(run(mem, ['lock', 'Dev', '0'], { MEM_GUARD_TRIES: '2' }).status).not.toBe(0);
			expect(fs.readdirSync(guard)).toEqual([]); // the stray inner link was removed
			fs.rmdirSync(guard);
			const outside = tempDir('memory-kit-outside-');
			fs.symlinkSync(outside, guard);
			expect(run(mem, ['lock', 'Dev', '0'], { MEM_GUARD_TRIES: '2' }).status).not.toBe(0);
			expect(fs.readdirSync(outside)).toEqual([]);
			expect(fs.existsSync(lockDir)).toBe(false); // the memory lock was never taken
		});

		it('stops at once when a lock link cannot be created at all', async () => {
			const { mem, lockDir } = await installedMem();
			const started = Date.now();
			const result = run(
				mem,
				['lock', 'Dev', '0'],
				fakeCommands({ ln: 'echo "ln: $3: Permission denied" >&2; exit 1' })
			);
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(
				/cannot create the lock link .*lock-guard: ln: .*Permission denied/
			);
			expect(Date.now() - started).toBeLessThan(10_000); // no 30s guard wait
			expect(fs.existsSync(lockDir)).toBe(false);
		});

		it('validates the guard wait as a decimal from 1 to 9999', async () => {
			const { mem } = await installedMem();
			for (const bad of ['0', '0000', 'x', '12345']) {
				const result = run(mem, ['status'], { MEM_GUARD_TRIES: bad });
				expect(result.status).not.toBe(0);
				expect(result.stderr).toMatch(/MEM_GUARD_TRIES must be a whole number from 1 to 9999/);
			}
			const locked = run(mem, ['lock', 'Dev', '0'], { MEM_GUARD_TRIES: '08' });
			expect(locked.status).toBe(0);
			expect(run(mem, ['unlock', 'Dev', token(locked.stdout)]).status).toBe(0);
		});

		it('lists every agent, skipping symlinked and invalid folders without stopping', async () => {
			const { mem, lockDir } = await installedMem();
			const agents = path.dirname(path.dirname(lockDir));
			fs.symlinkSync(tempDir('memory-kit-outside-'), path.join(agents, 'Linked'));
			fs.mkdirSync(path.join(agents, 'x y'));
			const status = run(mem, ['status']);
			expect(status.status).toBe(0);
			expect(status.stdout).toContain('Dev: free');
			expect(status.stdout).toContain('Linked: skipped (symlinked folder)');
			expect(status.stdout).not.toContain('x y');
			const empty = tempDir();
			fs.mkdirSync(path.join(empty, 'bin'));
			fs.copyFileSync(mem, path.join(empty, 'bin', 'mem'));
			expect(run(path.join(empty, 'bin', 'mem'), ['status']).stdout.trim()).toBe('no agents');
		});

		it('initializes one agent from several sessions at once', async () => {
			const { mem, lockDir } = await installedMem();
			const root = path.dirname(path.dirname(path.dirname(lockDir)));
			const inits = [1, 2, 3, 4, 5, 6].map(
				() =>
					new Promise<number | null>((resolve) => {
						require('child_process').spawn('bash', [mem, 'init', 'Fresh']).on('close', resolve);
					})
			);
			expect(await Promise.all(inits)).toEqual([0, 0, 0, 0, 0, 0]);
			const template = fs.readdirSync(path.join(root, '.kit', 'bank')).sort();
			const bank = path.join(root, 'agents', 'Fresh', 'bank');
			expect(fs.readdirSync(bank).sort()).toEqual(template);
			expect(fs.existsSync(path.join(root, 'agents', 'Fresh', 'MEMORY.md'))).toBe(true);
		});

		it('rejects agent names that could leave the memory folder', async () => {
			const { mem } = await installedMem();
			for (const bad of ['..', '../x', 'a/b', '']) {
				expect(run(mem, ['lock', bad]).status).not.toBe(0);
			}
		});
	}
);
