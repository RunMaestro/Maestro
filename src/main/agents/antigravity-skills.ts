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
 * An agy older than 1.1.11 does not answer `/skills` itself: it sends it to the
 * model as a prompt, which would start a real turn every time the agent is
 * selected. So `agy --version` is read first and the probe runs only on 1.1.11
 * or newer.
 *
 * The probe runs where the agent runs: on an SSH remote it runs there, in the
 * agent's folder, and never falls back to this machine.
 */

import type { SshRemoteConfig } from '../../shared/types';
import { execFileNoThrow, type ExecResult } from '../utils/execFile';
import { agentEnvOverRemote, buildSshCommand, execSshCommand } from '../utils/ssh-command-builder';
import { stripAnsiCodes as stripAnsi } from '../../shared/stringUtils';
import { logger } from '../utils/logger';
import { createTtlPromiseCache } from '../utils/ttl-promise-cache';
import { compareVersions } from '../../shared/pathUtils';
import { canonicalJson } from '../../shared/canonicalJson';

const LOG_CONTEXT = '[AntigravitySkills]';

const PROBE_ARGS = ['-p', '/skills', '--output-format', 'json'];
const VERSION_ARGS = ['--version'];

/**
 * The first agy that answers `/skills` in print mode without starting a turn
 * (changelog 1.1.11: "without starting an agent turn, spending quota, or leaving
 * a conversation behind").
 */
export const MIN_AGY_SKILLS_VERSION = '1.1.11';

/** agy takes 6 to 12 seconds to start and answer on a warm machine. */
const PROBE_TIMEOUT_MS = 30_000;
/** `agy --version` answers in well under a second. */
const VERSION_TIMEOUT_MS = 10_000;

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
	// `expandCommandArguments` replaces every `$ARGUMENTS` in the prompt, so a path
	// containing it would be rewritten; such a skill keeps only agy's own loading.
	if (skillPath.includes('$ARGUMENTS')) return `/${name} $ARGUMENTS`;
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

/** The version in `agy --version` output (`1.5.24`), or null. */
export function readAgyVersion(stdout: string): string | null {
	return stdout.match(/\b(\d+\.\d+\.\d+)\b/)?.[1] ?? null;
}

/**
 * Read agy's version, then ask it for its skills only when it answers `/skills`
 * itself. `run` executes agy with the given args where the agent runs.
 */
async function runProbe(
	run: (args: string[], timeout: number) => Promise<ExecResult>,
	{ logStderr }: { logStderr: boolean }
): Promise<AntigravitySkillCommand[] | null> {
	const versionResult = await run(VERSION_ARGS, VERSION_TIMEOUT_MS);
	const version =
		versionResult.exitCode === 0 ? readAgyVersion(stripAnsi(versionResult.stdout ?? '')) : null;
	if (!version || compareVersions(version, MIN_AGY_SKILLS_VERSION) < 0) {
		logger.info(
			`Skipping the Antigravity skill probe: agy ${version ?? 'version unknown'} does not answer /skills without a turn (needs ${MIN_AGY_SKILLS_VERSION})`,
			LOG_CONTEXT,
			{ exitCode: versionResult.exitCode }
		);
		return null;
	}
	const result = await run(PROBE_ARGS, PROBE_TIMEOUT_MS);
	// A forced TTY over SSH can paint escape sequences around the JSON.
	const skills = parseAntigravitySkillList(stripAnsi(result.stdout ?? ''));
	if (!skills) {
		logger.warn('Antigravity skill probe gave no skill list', LOG_CONTEXT, {
			exitCode: result.exitCode,
			// Over SSH a failure with no stderr of its own carries the error message,
			// which holds the ssh command line and so the env values it sends.
			...(logStderr ? { stderr: result.stderr?.substring(0, 500) } : {}),
		});
	}
	return skills;
}

/**
 * Run the probe with the agy at `commandPath`, in `cwd` on this machine. `env`
 * is the full environment for agy (with the agent's own vars), or the app's.
 */
export async function probeAntigravitySkills(
	commandPath: string,
	cwd: string,
	env?: NodeJS.ProcessEnv
): Promise<AntigravitySkillCommand[] | null> {
	return runProbe(
		(args, timeout) =>
			execFileNoThrow(commandPath, args, cwd, env ? { timeout, env } : { timeout }),
		{ logStderr: true }
	);
}

/**
 * {@link probeAntigravitySkills} on an SSH remote: `binary` (the agent's custom
 * path there, or `agy` on the remote's PATH) runs in `cwd` on the remote.
 * `env` is what a turn layers over the remote's own environment: the global
 * shell vars, then the agent's vars over them.
 */
export async function probeAntigravitySkillsRemote(
	sshRemote: SshRemoteConfig,
	binary: string,
	cwd: string,
	env: Record<string, string> = {}
): Promise<AntigravitySkillCommand[] | null> {
	// The remote's own environment, then `env`, as its turns get them there.
	const target = agentEnvOverRemote(sshRemote, env);
	return runProbe(
		async (args, timeout) => {
			const sshCommand = await buildSshCommand(target.config, {
				command: binary,
				args,
				cwd,
				env: target.env,
			});
			return execSshCommand(sshRemote, sshCommand, { timeout });
		},
		{ logStderr: false }
	);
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
	cwd: string,
	env?: NodeJS.ProcessEnv,
	envLayers: Record<string, unknown> = {}
): Promise<AntigravitySkillCommand[] | null> {
	// Keyed by the vars layered over the app's env (the agent's and the global
	// shell vars, which can move agy's config), not the whole env.
	const key = [commandPath, cwd, canonicalJson(envLayers)].join('\0');
	return cache.get(key, () => probeAntigravitySkills(commandPath, cwd, env));
}

/**
 * {@link probeAntigravitySkillsRemote}, at most once per remote, binary,
 * folder and `env` (the global shell vars and the agent's) in {@link CACHE_TTL_MS}. Keyed by the remote's id: two remotes never
 * share a list.
 */
export function probeAntigravitySkillsRemoteCached(
	sshRemote: SshRemoteConfig,
	binary: string,
	cwd: string,
	env: Record<string, string> = {}
): Promise<AntigravitySkillCommand[] | null> {
	const key = ['ssh', sshRemote.id, binary, cwd, canonicalJson(env)].join('\0');
	return cache.get(key, () => probeAntigravitySkillsRemote(sshRemote, binary, cwd, env));
}

/** For tests: forget every cached probe. */
export function clearAntigravitySkillsCache(): void {
	cache.clear();
}
