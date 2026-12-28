/**
 * @file antigravity-skills.test.ts
 * @description Tests for src/main/agents/antigravity-skills.ts - the
 * `agy -p /skills --output-format json` probe that fills the slash-command
 * list for Antigravity agents.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../main/utils/execFile', () => ({
	execFileNoThrow: vi.fn(),
}));

vi.mock('../../../main/utils/ssh-command-builder', async (importOriginal) => ({
	// The real env layering; only the command builder is faked.
	agentEnvOverRemote: (
		await importOriginal<typeof import('../../../main/utils/ssh-command-builder')>()
	).agentEnvOverRemote,
	buildSshCommand: vi.fn(
		async (_remote: unknown, options: { command: string; args: string[] }) => ({
			command: 'ssh',
			args: ['box', options.command, ...options.args],
		})
	),
	execSshCommand: vi.fn(),
}));

vi.mock('../../../main/utils/logger', () => ({
	logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

import { execFileNoThrow } from '../../../main/utils/execFile';
import { logger } from '../../../main/utils/logger';
import { buildSshCommand, execSshCommand } from '../../../main/utils/ssh-command-builder';
import type { SshRemoteConfig } from '../../../shared/types';
import { expandCommandArguments } from '../../../shared/maestro-lib/turns/prompt';
import {
	ANTIGRAVITY_SKILLS_FAILURE_TTL_MS,
	antigravitySkillPrompt,
	clearAntigravitySkillsCache,
	MIN_AGY_SKILLS_VERSION,
	parseAntigravitySkillList,
	probeAntigravitySkills,
	probeAntigravitySkillsCached,
	probeAntigravitySkillsRemoteCached,
} from '../../../main/agents/antigravity-skills';
import { readAgyVersion } from '../../../main/agents/antigravity-cli';

/** The shape agy 1.5.24 prints for `-p /skills --output-format json` (one line). */
const skillsResult = (skills: Array<Record<string, unknown>>) =>
	JSON.stringify({
		conversation_id: '',
		status: 'SUCCESS',
		response: skills.map((s) => `${s.name}\t${s.description}`).join('\n'),
		duration_seconds: 0,
		num_turns: 0,
		usage: {
			input_tokens: 0,
			output_tokens: 0,
			thinking_tokens: 0,
			cache_read_tokens: 0,
			total_tokens: 0,
		},
		command: { name: 'skills', data: { skills } },
	}) + '\n';

const BUILTIN = {
	name: 'agy-customizations',
	description: 'Guide to the Antigravity Customization System.',
	path: '/home/u/.gemini/antigravity-cli/builtin/skills/agy-customizations/SKILL.md',
	builtin: true,
	model_invocable: true,
};
const PROJECT = {
	name: 'release-notes',
	description: 'Draft release notes in the house style',
	path: '/proj/.agents/skills/release-notes/SKILL.md',
	builtin: false,
	model_invocable: false,
};

const remote = { id: 'r1', name: 'box', host: 'box' } as SshRemoteConfig;

beforeEach(() => {
	vi.mocked(execFileNoThrow).mockReset();
	vi.mocked(execSshCommand).mockReset();
	vi.mocked(buildSshCommand).mockClear();
	clearAntigravitySkillsCache();
});

type Answer = { stdout: string; stderr: string; exitCode: number | string };
const versionAnswer = (version: string): Answer => ({
	stdout: `${version}\n`,
	stderr: '',
	exitCode: 0,
});

/** agy on this machine: `--version` answers `version`, anything else answers `result`. */
function answerLocal(result: Answer, version = '1.5.24') {
	vi.mocked(execFileNoThrow).mockImplementation(async (_command, args) =>
		args?.[0] === '--version' ? versionAnswer(version) : result
	);
}

/** agy on the remote, through the faked ssh command (`['box', binary, ...args]`). */
function answerRemote(result: Answer, version = '1.5.24') {
	vi.mocked(execSshCommand).mockImplementation(async (_remote, sshCommand) =>
		sshCommand.args.includes('--version') ? versionAnswer(version) : result
	);
}

/** How many `/skills` probes ran here (the `--version` reads are not counted). */
const localProbeCount = () =>
	vi.mocked(execFileNoThrow).mock.calls.filter(([, args]) => args?.[0] === '-p').length;

describe('antigravitySkillPrompt', () => {
	// agy loads a skill natively only when the message STARTS with `/<skill>`, and a
	// tab's first turn starts with Maestro's embedded system prompt instead, so the
	// expansion also names the SKILL.md file.
	it('keeps the slash text first and names the skill file', () => {
		expect(antigravitySkillPrompt('release-notes', '/proj/a b/SKILL.md')).toBe(
			'/release-notes $ARGUMENTS\n\nUse the skill at "/proj/a b/SKILL.md".'
		);
	});

	// Every `$ARGUMENTS` in a prompt is replaced, so the path would be rewritten.
	it('leaves out a path that contains $ARGUMENTS', () => {
		expect(antigravitySkillPrompt('deploy', '/p/$ARGUMENTS/SKILL.md')).toBe('/deploy $ARGUMENTS');
	});

	it('puts typed arguments on the slash line, where agy reads them', () => {
		const prompt = antigravitySkillPrompt('release-notes', '/p/SKILL.md');
		expect(expandCommandArguments(prompt, 'v2 beta')).toBe(
			'/release-notes v2 beta\n\nUse the skill at "/p/SKILL.md".'
		);
		expect(expandCommandArguments(prompt)).toBe(
			'/release-notes \n\nUse the skill at "/p/SKILL.md".'
		);
	});
});

describe('parseAntigravitySkillList', () => {
	it('reads every skill with its description and pointer prompt', () => {
		expect(parseAntigravitySkillList(skillsResult([BUILTIN, PROJECT]))).toEqual([
			{
				name: 'agy-customizations',
				description: BUILTIN.description,
				prompt: antigravitySkillPrompt('agy-customizations', BUILTIN.path),
			},
			{
				name: 'release-notes',
				description: PROJECT.description,
				prompt: antigravitySkillPrompt('release-notes', PROJECT.path),
			},
		]);
	});

	it('finds the result after warning lines', () => {
		const stdout = 'warning: update available\n' + skillsResult([PROJECT]);
		expect(parseAntigravitySkillList(stdout)?.map((s) => s.name)).toEqual(['release-notes']);
	});

	it('drops entries it could not offer as one slash word, and repeated names', () => {
		const list = parseAntigravitySkillList(
			skillsResult([
				PROJECT,
				{ ...PROJECT, description: 'a shadowed copy' },
				{ name: 'two words', path: '/p/SKILL.md' },
				{ name: 'no-path' },
				{ name: '', path: '/p/SKILL.md' },
				{ name: 'bare', path: '/p/bare/SKILL.md' },
			])
		);
		expect(list).toEqual([
			{
				name: 'release-notes',
				description: PROJECT.description,
				prompt: antigravitySkillPrompt('release-notes', PROJECT.path),
			},
			{ name: 'bare', prompt: antigravitySkillPrompt('bare', '/p/bare/SKILL.md') },
		]);
	});

	it('returns an empty list when agy reports no skills', () => {
		expect(parseAntigravitySkillList(skillsResult([]))).toEqual([]);
	});

	// An agy older than print-mode slash commands sends `/skills` to the model, and
	// its reply carries no `command` field; an error result is not a list either.
	it('returns null for anything that is not the skills answer', () => {
		expect(
			parseAntigravitySkillList(
				JSON.stringify({ status: 'SUCCESS', response: 'Here are my skills...', num_turns: 1 })
			)
		).toBeNull();
		expect(
			parseAntigravitySkillList(
				JSON.stringify({ status: 'ERROR', error: 'boom', command: { name: 'skills' } })
			)
		).toBeNull();
		expect(
			parseAntigravitySkillList(
				JSON.stringify({ status: 'SUCCESS', command: { name: 'model', data: { skills: [] } } })
			)
		).toBeNull();
		expect(parseAntigravitySkillList('not json')).toBeNull();
		expect(parseAntigravitySkillList('')).toBeNull();
	});
});

describe('readAgyVersion', () => {
	it('reads the version agy prints', () => {
		expect(readAgyVersion('1.5.24\n')).toBe('1.5.24');
		expect(readAgyVersion('agy version 1.1.11 (linux/amd64)')).toBe('1.1.11');
		expect(readAgyVersion('')).toBeNull();
	});
});

describe('probeAntigravitySkills', () => {
	it('asks agy for /skills as JSON in the agent folder, with a timeout', async () => {
		answerLocal({
			stdout: skillsResult([PROJECT]),
			stderr: '',
			exitCode: 0,
		});

		const skills = await probeAntigravitySkills('/bin/agy', '/proj');

		expect(skills?.map((s) => s.name)).toEqual(['release-notes']);
		expect(execFileNoThrow).toHaveBeenCalledWith(
			'/bin/agy',
			['-p', '/skills', '--output-format', 'json'],
			'/proj',
			{ timeout: 30_000 }
		);
	});

	it('reads the version first, with a short timeout', async () => {
		answerLocal({ stdout: skillsResult([PROJECT]), stderr: '', exitCode: 0 });

		await probeAntigravitySkills('/bin/agy', '/proj');

		expect(vi.mocked(execFileNoThrow).mock.calls[0]).toEqual([
			'/bin/agy',
			['--version'],
			'/proj',
			{ timeout: 10_000 },
		]);
	});

	// An older agy sends `/skills` to the model, so probing it would start a real
	// turn (and spend quota) every time the agent is selected.
	it.each([
		['older than the first agy that answers /skills itself', '1.1.10'],
		['unreadable', 'agy (dev build)'],
	])('never sends /skills to an agy whose version is %s', async (_label, version) => {
		answerLocal({ stdout: skillsResult([PROJECT]), stderr: '', exitCode: 0 }, version);

		await expect(probeAntigravitySkills('/bin/agy', '/proj')).resolves.toBeNull();
		expect(localProbeCount()).toBe(0);
	});

	it('never sends /skills when the version cannot be read', async () => {
		vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: 'boom', exitCode: 1 });

		await expect(probeAntigravitySkills('/bin/agy', '/proj')).resolves.toBeNull();
		expect(localProbeCount()).toBe(0);
	});

	it(`probes from ${MIN_AGY_SKILLS_VERSION} on`, async () => {
		answerLocal(
			{ stdout: skillsResult([PROJECT]), stderr: '', exitCode: 0 },
			MIN_AGY_SKILLS_VERSION
		);

		const skills = await probeAntigravitySkills('/bin/agy', '/proj');
		expect(skills?.map((s) => s.name)).toEqual(['release-notes']);
	});

	it('returns null when agy could not run', async () => {
		answerLocal({
			stdout: '',
			stderr: 'agy: not found',
			exitCode: 127,
		});

		await expect(probeAntigravitySkills('/bin/agy', '/proj')).resolves.toBeNull();
	});
});

describe('probeAntigravitySkillsCached', () => {
	it('probes once per binary and folder', async () => {
		answerLocal({
			stdout: skillsResult([PROJECT]),
			stderr: '',
			exitCode: 0,
		});

		await Promise.all([
			probeAntigravitySkillsCached('/bin/agy', '/proj'),
			probeAntigravitySkillsCached('/bin/agy', '/proj'),
		]);
		await probeAntigravitySkillsCached('/bin/agy', '/proj');
		expect(localProbeCount()).toBe(1);

		await probeAntigravitySkillsCached('/bin/agy', '/other');
		expect(localProbeCount()).toBe(2);
	});

	it('probes again after five minutes, so an added skill shows up', async () => {
		vi.useFakeTimers();
		try {
			answerLocal({
				stdout: skillsResult([PROJECT]),
				stderr: '',
				exitCode: 0,
			});
			await probeAntigravitySkillsCached('/bin/agy', '/proj');
			vi.advanceTimersByTime(4 * 60 * 1000);
			await probeAntigravitySkillsCached('/bin/agy', '/proj');
			expect(localProbeCount()).toBe(1);

			vi.advanceTimersByTime(60 * 1000 + 1);
			answerLocal({
				stdout: skillsResult([PROJECT, BUILTIN]),
				stderr: '',
				exitCode: 0,
			});
			const skills = await probeAntigravitySkillsCached('/bin/agy', '/proj');
			expect(skills?.map((s) => s.name)).toEqual(['release-notes', 'agy-customizations']);
			expect(localProbeCount()).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps a failed probe only briefly', async () => {
		vi.useFakeTimers();
		try {
			answerLocal({ stdout: '', stderr: '', exitCode: 1 });
			await expect(probeAntigravitySkillsCached('/bin/agy', '/proj')).resolves.toBeNull();
			await probeAntigravitySkillsCached('/bin/agy', '/proj');
			expect(localProbeCount()).toBe(1);

			vi.advanceTimersByTime(ANTIGRAVITY_SKILLS_FAILURE_TTL_MS + 1);
			answerLocal({
				stdout: skillsResult([PROJECT]),
				stderr: '',
				exitCode: 0,
			});
			const skills = await probeAntigravitySkillsCached('/bin/agy', '/proj');
			expect(skills?.map((s) => s.name)).toEqual(['release-notes']);
			expect(localProbeCount()).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('probeAntigravitySkillsRemoteCached', () => {
	it('runs the probe on the remote, in the agent folder there, and strips terminal codes', async () => {
		answerRemote({
			stdout: '\u001b[?25l' + skillsResult([PROJECT]) + '\u001b[?25h',
			stderr: '',
			exitCode: 0,
		});

		const skills = await probeAntigravitySkillsRemoteCached(remote, 'agy', '/srv/proj');

		expect(skills?.map((s) => s.name)).toEqual(['release-notes']);
		expect(buildSshCommand).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'r1' }),
			expect.objectContaining({
				command: 'agy',
				args: ['-p', '/skills', '--output-format', 'json'],
				cwd: '/srv/proj',
			})
		);
		expect(execSshCommand).toHaveBeenCalledWith(remote, expect.anything(), { timeout: 30_000 });
		// Never falls back to this machine.
		expect(execFileNoThrow).not.toHaveBeenCalled();
	});

	it("sends the agent's own vars to agy there, and keeps lists per env", async () => {
		answerRemote({ stdout: skillsResult([PROJECT]), stderr: '', exitCode: 0 });

		await probeAntigravitySkillsRemoteCached(remote, 'agy', '/srv/proj', { GEMINI_CLI_HOME: '/a' });
		await probeAntigravitySkillsRemoteCached(remote, 'agy', '/srv/proj', { GEMINI_CLI_HOME: '/b' });

		const envs = vi
			.mocked(buildSshCommand)
			.mock.calls.filter(([, options]) => options.args[0] === '-p')
			.map(([, options]) => options.env?.GEMINI_CLI_HOME);
		expect(envs).toEqual(['/a', '/b']);
	});

	// A failure with no stderr of its own carries the ssh command line, env values included.
	it('never logs what a failed remote probe printed', async () => {
		answerRemote({
			stdout: '',
			stderr: 'Command failed: ssh box GEMINI_API_KEY=secret agy -p /skills',
			exitCode: 1,
		});

		await expect(
			probeAntigravitySkillsRemoteCached(remote, 'agy', '/srv/proj')
		).resolves.toBeNull();
		expect(JSON.stringify(vi.mocked(logger.warn).mock.calls)).not.toContain('secret');
	});

	it('checks the version on the remote too', async () => {
		answerRemote({ stdout: skillsResult([PROJECT]), stderr: '', exitCode: 0 }, '1.0.3');

		await expect(
			probeAntigravitySkillsRemoteCached(remote, 'agy', '/srv/proj')
		).resolves.toBeNull();
		const sent = vi.mocked(buildSshCommand).mock.calls.map(([, options]) => options.args);
		expect(sent).toEqual([['--version']]);
	});

	it('keeps each remote list apart from the local one', async () => {
		answerRemote({
			stdout: skillsResult([PROJECT]),
			stderr: '',
			exitCode: 0,
		});
		answerLocal({
			stdout: skillsResult([BUILTIN]),
			stderr: '',
			exitCode: 0,
		});

		const onRemote = await probeAntigravitySkillsRemoteCached(remote, 'agy', '/proj');
		const local = await probeAntigravitySkillsCached('agy', '/proj');

		expect(onRemote?.map((s) => s.name)).toEqual(['release-notes']);
		expect(local?.map((s) => s.name)).toEqual(['agy-customizations']);
	});
});
