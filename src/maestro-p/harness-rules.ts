// The dialog rules one maestro-p run answers with: the built-ins, merged with
// the signed pack the desktop handed over in the environment (see
// src/shared/harness-rules/handoff.ts). maestro-p re-verifies the pack itself,
// so a pack that is unsigned, tampered with or expired never reaches the driver.

import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';

import {
	readHarnessRulesPackFromEnv,
	type HarnessRulesPackSource,
} from '../shared/harness-rules/handoff';
import {
	parseClaudeVersion,
	resolveHarnessRules,
	type ResolvedHarnessRules,
} from '../shared/harness-rules/resolve';
import { VERSION } from './package-info';

const CLAUDE_VERSION_TIMEOUT_MS = 5000;

function onPath(bin: string, env: NodeJS.ProcessEnv): string | null {
	if (bin.includes('/') || bin.includes('\\')) return bin;
	for (const dir of (env.PATH ?? '').split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, bin);
		if (fs.existsSync(candidate)) return candidate;
	}
	return null;
}

/**
 * The Claude Code version `binPath` runs. The native installer keeps each
 * release under `.../claude/versions/<version>` and points `claude` at it, so
 * the resolved path names the version for free; otherwise `claude --version`
 * is asked once. Null when neither tells.
 */
export function detectClaudeVersion(
	binPath: string,
	env: NodeJS.ProcessEnv = process.env
): string | null {
	const found = onPath(binPath, env);
	if (found) {
		try {
			const real = fs.realpathSync(found);
			const fromPath = /[\\/]versions[\\/]([^\\/]+)$/.exec(real);
			const version = fromPath ? parseClaudeVersion(fromPath[1]) : null;
			if (version) return version;
		} catch {
			// Fall through to asking the binary.
		}
	}
	try {
		const output = execFileSync(binPath, ['--version'], {
			encoding: 'utf8',
			env,
			timeout: CLAUDE_VERSION_TIMEOUT_MS,
			stdio: ['ignore', 'pipe', 'ignore'],
		});
		return parseClaudeVersion(output);
	} catch {
		return null;
	}
}

/**
 * The rules this run answers dialogs with. A pack that cannot be read or
 * verified leaves the built-ins in force and says why on stderr; nothing about
 * it fails the turn.
 */
export function loadDialogRules(
	binPath: string,
	env: NodeJS.ProcessEnv = process.env,
	now: number = Date.now()
): ResolvedHarnessRules {
	let source: HarnessRulesPackSource | null = null;
	let readProblem: string | undefined;
	try {
		source = readHarnessRulesPackFromEnv(env);
	} catch (err) {
		readProblem = err instanceof Error ? err.message : String(err);
	}
	const resolved = resolveHarnessRules({
		source,
		claudeVersion: () => detectClaudeVersion(binPath, env),
		maestroVersion: VERSION,
		now,
	});
	const problem = readProblem ?? resolved.problem;
	if (problem) {
		process.stderr.write(
			`maestro-p: harness rules pack not used (${problem}); answering dialogs with the built-in rules.\n`
		);
	}
	return problem && !resolved.problem ? { ...resolved, problem } : resolved;
}
