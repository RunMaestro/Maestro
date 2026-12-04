/**
 * Ask the Antigravity CLI (`agy`) which skills it offers in a folder.
 *
 * `agy -p /skills --output-format json` is answered by the CLI itself: no model
 * turn, no tokens, and no conversation left behind (verified on agy 1.5.24). Its
 * result carries `command.data.skills`, one entry per skill agy would load there:
 * the built-in ones, the user's (`~/.gemini/config/skills`, plugins) and the
 * project's (`.agents/skills`). A skill whose frontmatter sets
 * `disable-slash-command: true` is already left out by agy.
 *
 * agy expands `/<skill> args` itself when the message STARTS with it. A tab's
 * first turn does not: Maestro embeds its system prompt ahead of the user's text
 * (`embedSystemPromptInPrompt`), and agy then sends the slash text to the model as
 * plain words. A model-invocable skill is usually picked up anyway, but one with
 * `disable-model-invocation: true` is invisible to the model, and a test run with
 * the slash text alone came back empty. So each skill expands to its slash text
 * plus the path of its SKILL.md, the way Codex skills do (`codex-skills.ts`):
 * resumed turns keep agy's native loading, and a first turn still names the file,
 * which also keeps a skill's relative resources reachable.
 *
 * The probe runs where the agent runs: on an SSH remote it runs there, in the
 * agent's folder, and never falls back to this machine.
 */

import type { SshRemoteConfig } from '../../shared/types';
import { execFileNoThrow, type ExecResult } from '../utils/execFile';
import { agentEnvOverRemote, buildSshCommand, execSshCommand } from '../utils/ssh-command-builder';
import { stripAnsi } from '../utils/stripAnsi';
import { logger } from '../utils/logger';
import { createTtlPromiseCache } from '../utils/ttl-promise-cache';

const LOG_CONTEXT = '[AntigravitySkills]';

const PROBE_ARGS = ['-p', '/skills', '--output-format', 'json'];

/** agy takes 6 to 12 seconds to start and answer on a warm machine. */
const PROBE_TIMEOUT_MS = 30_000;

// The renderer asks again every time the agent is selected (no turn reports
// agy's skills), so this window is what keeps an agent switch from starting agy
// each time. Short enough that a skill the user just added shows up soon.
const CACHE_TTL_MS = 5 * 60 * 1000;
/** A failed probe is kept briefly, so an unreachable remote is not asked on every composer open. */
export const ANTIGRAVITY_SKILLS_FAILURE_TTL_MS = 30 * 1000;

export interface AntigravitySkillCommand {
	name: string;
	description?: string;
	prompt: string;
}

/** What one skill expands to: agy's own slash syntax, then the file it lives in. */
export function antigravitySkillPrompt(name: string, skillPath: string): string {
	return `/${name} $ARGUMENTS\n\nUse the skill at ${JSON.stringify(skillPath)}.`;
}

/** The JSON result object in the probe's output, or null. */
function readResult(stdout: string): Record<string, unknown> | null {
	const text = stdout.trim();
	const candidates = [text, ...text.split('\n').reverse()];
	for (const candidate of candidates) {
		const start = candidate.indexOf('{');
		if (start === -1) continue;
		try {
			const parsed = JSON.parse(candidate.slice(start));
			if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
		} catch {
			// A warning line, or a line of a multi-line document; keep looking.
		}
	}
	return null;
}

/**
 * The skills in `agy -p /skills --output-format json` output, or null when the
 * output is not that answer (an older agy that sends `/skills` to the model, an
 * error result, or no JSON at all).
 */
export function parseAntigravitySkillList(stdout: string): AntigravitySkillCommand[] | null {
	const result = readResult(stdout);
	if (!result || result.status !== 'SUCCESS') return null;
	const command = result.command as { name?: unknown; data?: { skills?: unknown } } | undefined;
	if (command?.name !== 'skills' || !Array.isArray(command.data?.skills)) return null;
	const skills = new Map<string, AntigravitySkillCommand>();
	for (const entry of command.data.skills as Array<Record<string, unknown>>) {
		const name = entry?.name;
		const skillPath = entry?.path;
		// A name with whitespace could not be typed as one slash word.
		if (typeof name !== 'string' || !name || /\s/.test(name) || skills.has(name)) continue;
		if (typeof skillPath !== 'string' || !skillPath) continue;
		const description =
			typeof entry.description === 'string' && entry.description ? entry.description : undefined;
		skills.set(name, {
			name,
			...(description ? { description } : {}),
			prompt: antigravitySkillPrompt(name, skillPath),
		});
	}
	return [...skills.values()];
}

function readProbe(result: ExecResult): AntigravitySkillCommand[] | null {
	const skills = parseAntigravitySkillList(result.stdout ?? '');
	if (!skills) {
		logger.warn('Antigravity skill probe gave no skill list', LOG_CONTEXT, {
			exitCode: result.exitCode,
			stderr: result.stderr?.substring(0, 500),
		});
	}
	return skills;
}

/** Run the probe with the agy at `commandPath`, in `cwd` on this machine. */
export async function probeAntigravitySkills(
	commandPath: string,
	cwd: string
): Promise<AntigravitySkillCommand[] | null> {
	return readProbe(
		await execFileNoThrow(commandPath, PROBE_ARGS, cwd, { timeout: PROBE_TIMEOUT_MS })
	);
}

/**
 * {@link probeAntigravitySkills} on an SSH remote: `binary` (the agent's custom
 * path there, or `agy` on the remote's PATH) runs in `cwd` on the remote.
 */
export async function probeAntigravitySkillsRemote(
	sshRemote: SshRemoteConfig,
	binary: string,
	cwd: string
): Promise<AntigravitySkillCommand[] | null> {
	// The remote's own environment, as the agent's turns get it there.
	const target = agentEnvOverRemote(sshRemote);
	const sshCommand = await buildSshCommand(target.config, {
		command: binary,
		args: PROBE_ARGS,
		cwd,
		env: target.env,
	});
	const result = await execSshCommand(sshRemote, sshCommand, { timeout: PROBE_TIMEOUT_MS });
	// A forced TTY can paint escape sequences around the JSON.
	return readProbe({ ...result, stdout: stripAnsi(result.stdout ?? '') });
}

const cache = createTtlPromiseCache<AntigravitySkillCommand[] | null>(
	CACHE_TTL_MS,
	(found) => found !== null,
	{ failureTtlMs: ANTIGRAVITY_SKILLS_FAILURE_TTL_MS }
);

/**
 * {@link probeAntigravitySkills}, at most once per binary and folder in
 * {@link CACHE_TTL_MS}. Concurrent callers share one probe.
 */
export function probeAntigravitySkillsCached(
	commandPath: string,
	cwd: string
): Promise<AntigravitySkillCommand[] | null> {
	return cache.get([commandPath, cwd].join('\0'), () => probeAntigravitySkills(commandPath, cwd));
}

/**
 * {@link probeAntigravitySkillsRemote}, at most once per remote, binary and
 * folder in {@link CACHE_TTL_MS}. Keyed by the remote's id: two remotes never
 * share a list.
 */
export function probeAntigravitySkillsRemoteCached(
	sshRemote: SshRemoteConfig,
	binary: string,
	cwd: string
): Promise<AntigravitySkillCommand[] | null> {
	const key = ['ssh', sshRemote.id, binary, cwd].join('\0');
	return cache.get(key, () => probeAntigravitySkillsRemote(sshRemote, binary, cwd));
}

/** For tests: forget every cached probe. */
export function clearAntigravitySkillsCache(): void {
	cache.clear();
}
