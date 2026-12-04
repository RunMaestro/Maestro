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
import { buildSshCommand, execSshCommand } from '../../../main/utils/ssh-command-builder';
import type { SshRemoteConfig } from '../../../shared/types';
import { expandCommandArguments } from '../../../shared/maestro-lib/turns/prompt';
import {
	ANTIGRAVITY_SKILLS_FAILURE_TTL_MS,
	antigravitySkillPrompt,
	clearAntigravitySkillsCache,
	parseAntigravitySkillList,
	probeAntigravitySkills,
	probeAntigravitySkillsCached,
	probeAntigravitySkillsRemoteCached,
} from '../../../main/agents/antigravity-skills';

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

describe('antigravitySkillPrompt', () => {
	// agy loads a skill natively only when the message STARTS with `/<skill>`, and a
	// tab's first turn starts with Maestro's embedded system prompt instead, so the
	// expansion also names the SKILL.md file.
	it('keeps the slash text first and names the skill file', () => {
		expect(antigravitySkillPrompt('release-notes', '/proj/a b/SKILL.md')).toBe(
			'/release-notes $ARGUMENTS\n\nUse the skill at "/proj/a b/SKILL.md".'
		);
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

describe('probeAntigravitySkills', () => {
	it('asks agy for /skills as JSON in the agent folder, with a timeout', async () => {
		vi.mocked(execFileNoThrow).mockResolvedValue({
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

	it('returns null when agy could not run', async () => {
		vi.mocked(execFileNoThrow).mockResolvedValue({
			stdout: '',
			stderr: 'agy: not found',
			exitCode: 127,
		});

		await expect(probeAntigravitySkills('/bin/agy', '/proj')).resolves.toBeNull();
	});
});

describe('probeAntigravitySkillsCached', () => {
	it('probes once per binary and folder', async () => {
		vi.mocked(execFileNoThrow).mockResolvedValue({
			stdout: skillsResult([PROJECT]),
			stderr: '',
			exitCode: 0,
		});

		await Promise.all([
			probeAntigravitySkillsCached('/bin/agy', '/proj'),
			probeAntigravitySkillsCached('/bin/agy', '/proj'),
		]);
		await probeAntigravitySkillsCached('/bin/agy', '/proj');
		expect(execFileNoThrow).toHaveBeenCalledTimes(1);

		await probeAntigravitySkillsCached('/bin/agy', '/other');
		expect(execFileNoThrow).toHaveBeenCalledTimes(2);
	});

	it('probes again after five minutes, so an added skill shows up', async () => {
		vi.useFakeTimers();
		try {
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: skillsResult([PROJECT]),
				stderr: '',
				exitCode: 0,
			});
			await probeAntigravitySkillsCached('/bin/agy', '/proj');
			vi.advanceTimersByTime(4 * 60 * 1000);
			await probeAntigravitySkillsCached('/bin/agy', '/proj');
			expect(execFileNoThrow).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(60 * 1000 + 1);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: skillsResult([PROJECT, BUILTIN]),
				stderr: '',
				exitCode: 0,
			});
			const skills = await probeAntigravitySkillsCached('/bin/agy', '/proj');
			expect(skills?.map((s) => s.name)).toEqual(['release-notes', 'agy-customizations']);
			expect(execFileNoThrow).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it('keeps a failed probe only briefly', async () => {
		vi.useFakeTimers();
		try {
			vi.mocked(execFileNoThrow).mockResolvedValue({ stdout: '', stderr: '', exitCode: 1 });
			await expect(probeAntigravitySkillsCached('/bin/agy', '/proj')).resolves.toBeNull();
			await probeAntigravitySkillsCached('/bin/agy', '/proj');
			expect(execFileNoThrow).toHaveBeenCalledTimes(1);

			vi.advanceTimersByTime(ANTIGRAVITY_SKILLS_FAILURE_TTL_MS + 1);
			vi.mocked(execFileNoThrow).mockResolvedValue({
				stdout: skillsResult([PROJECT]),
				stderr: '',
				exitCode: 0,
			});
			const skills = await probeAntigravitySkillsCached('/bin/agy', '/proj');
			expect(skills?.map((s) => s.name)).toEqual(['release-notes']);
			expect(execFileNoThrow).toHaveBeenCalledTimes(2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('probeAntigravitySkillsRemoteCached', () => {
	it('runs the probe on the remote, in the agent folder there, and strips terminal codes', async () => {
		vi.mocked(execSshCommand).mockResolvedValue({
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

	it('keeps each remote list apart from the local one', async () => {
		vi.mocked(execSshCommand).mockResolvedValue({
			stdout: skillsResult([PROJECT]),
			stderr: '',
			exitCode: 0,
		});
		vi.mocked(execFileNoThrow).mockResolvedValue({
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
