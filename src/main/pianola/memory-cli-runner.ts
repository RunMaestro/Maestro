/**
 * Lean CLI subprocess launcher for Pianola Memory extraction and the Pianola Turn Reader.
 * Enforces OS command-line limits and builds a clean per-provider environment.
 */

import os from 'node:os';
import path from 'node:path';
import { isBlankEnvValue } from '../../shared/agentEnvironment';
import {
	promptExceedsArgvLimit,
	windowsCommandLineLength,
} from '../../shared/maestro-lib/launch/prompt-delivery';
import { buildSpawnPath } from '../../shared/maestro-lib/launch/spawn-path';
import { cmdShellArgsRefusal } from '../../shared/maestro-lib/launch/windows-command';
import { isWindows } from '../../shared/platformDetection';
import { execFileNoThrow, needsWindowsShell } from '../utils/execFile';
import type { MemoryCliInvocation } from './memory-cli';

/** Refuse a CLI launch the OS cannot carry intact before anything is submitted. */
export function assertMemoryCliLaunch(invocation: MemoryCliInvocation): void {
	for (const prompt of invocation.promptArgs ?? []) {
		if (promptExceedsArgvLimit(prompt, isWindows())) {
			throw new Error('Prompt exceeds the operating system command-line limit');
		}
	}
	if (isWindows() && windowsCommandLineLength(invocation.command, invocation.args) > 32_767) {
		throw new Error('Windows command line exceeds the 32767-character limit');
	}
	if (!isWindows() || !needsWindowsShell(invocation.command)) return;
	const refusal = cmdShellArgsRefusal(invocation.args, new Set(invocation.promptArgs ?? []));
	if (refusal) throw new Error(refusal);
}

function memoryCliEnvironment(invocation: MemoryCliInvocation): NodeJS.ProcessEnv {
	const env = { ...process.env };
	const executable = invocation.command.replace(/^"(.*)"$/, '$1');
	env.PATH = buildSpawnPath([path.dirname(executable)]);
	for (const [key, value] of Object.entries(invocation.env ?? {})) {
		if (isBlankEnvValue(value)) delete env[key];
		else env[key] = value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
	}
	return env;
}

/** Run one tool-less CLI turn in a workspace folder with the configured provider env. */
export function runMemoryCli(
	invocation: MemoryCliInvocation,
	workspace: string,
	timeoutMs: number
): ReturnType<typeof execFileNoThrow> {
	assertMemoryCliLaunch(invocation);
	return execFileNoThrow(invocation.command, invocation.args, workspace, {
		input: invocation.input,
		timeout: timeoutMs,
		env: memoryCliEnvironment(invocation),
	});
}
