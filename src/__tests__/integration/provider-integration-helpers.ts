/**
 * Shared CLI runner, JSONL parser, and provider arg/response helpers for
 * `provider-integration.test.ts` and `group-chat-integration.test.ts`.
 */

import { exec, spawn } from 'child_process';
import { promisify } from 'util';
import { getAgentCapabilities } from '../../main/agents';

const execAsync = promisify(exec);

export const SKIP_INTEGRATION = process.env.RUN_INTEGRATION_TESTS !== 'true';
export const PROVIDER_TIMEOUT = 120_000;
export const TEST_CWD = process.cwd();

export interface SpawnResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	timedOut: boolean;
}

export interface SpawnAndCaptureOptions {
	cwd?: string;
	stdinContent?: string;
	appendNewlineToStdin?: boolean;
	timeoutMs?: number;
	timeoutExitCode?: number;
	timeoutStderrSuffix?: string;
	killSignal?: NodeJS.Signals;
}

/**
 * Spawn a CLI command, optionally write stdin, and capture stdout/stderr/exitCode.
 */
export function spawnAndCapture(
	command: string,
	args: string[],
	options: SpawnAndCaptureOptions = {}
): Promise<SpawnResult> {
	return new Promise((resolve) => {
		let stdout = '';
		let stderr = '';
		let settled = false;

		const finish = (result: SpawnResult) => {
			if (settled) return;
			settled = true;
			if (timeoutId) clearTimeout(timeoutId);
			resolve(result);
		};

		const proc = spawn(command, args, {
			...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
			env: { ...process.env },
			shell: false,
			stdio: ['pipe', 'pipe', 'pipe'],
		});

		if (options.stdinContent) {
			proc.stdin?.write(
				options.appendNewlineToStdin ? `${options.stdinContent}\n` : options.stdinContent
			);
		}
		proc.stdin?.end();

		proc.stdout?.on('data', (data) => {
			stdout += data.toString();
		});

		proc.stderr?.on('data', (data) => {
			stderr += data.toString();
		});

		const timeoutId =
			options.timeoutMs !== undefined
				? setTimeout(() => {
						if (options.killSignal) {
							proc.kill(options.killSignal);
						} else {
							proc.kill();
						}
						finish({
							stdout,
							stderr: options.timeoutStderrSuffix ? stderr + options.timeoutStderrSuffix : stderr,
							exitCode: options.timeoutExitCode ?? 124,
							timedOut: true,
						});
					}, options.timeoutMs)
				: null;

		proc.on('close', (code) => {
			finish({
				stdout,
				stderr,
				exitCode: code ?? 1,
				timedOut: false,
			});
		});

		proc.on('error', (err) => {
			stderr += err.message;
			finish({
				stdout,
				stderr,
				exitCode: 1,
				timedOut: false,
			});
		});
	});
}

/** Check whether a CLI is installed by running its version check command. */
export async function isCliAvailable(checkCommand: string): Promise<boolean> {
	try {
		await execAsync(checkCommand);
		return true;
	} catch {
		return false;
	}
}

/** Parse newline-delimited JSON objects from stdout, ignoring non-JSON lines. */
export function parseJsonLines<T = Record<string, any>>(output: string): T[] {
	const items: T[] = [];
	for (const line of output.split('\n')) {
		try {
			items.push(JSON.parse(line) as T);
		} catch {
			/* ignore non-JSON lines */
		}
	}
	return items;
}

/**
 * Guard asserting that a non-stream-json provider does not claim `supportsStreamJsonInput`.
 */
export function assertNoStreamJsonInput(
	agentId: string,
	label: string,
	options?: { images?: string[] }
): void {
	const hasImages = Boolean(options?.images && options.images.length > 0);
	const capabilities = getAgentCapabilities(agentId);
	if (hasImages && capabilities.supportsStreamJsonInput) {
		throw new Error(`${label} should not support stream-json input - capability misconfigured`);
	}
}

export const CLAUDE_BASE_ARGS = [
	'--print',
	'--verbose',
	'--output-format',
	'stream-json',
	'--dangerously-skip-permissions',
] as const;

export function buildClaudeInitialArgs(prompt: string, options?: { images?: string[] }): string[] {
	const hasImages = Boolean(options?.images && options.images.length > 0);
	const capabilities = getAgentCapabilities('claude-code');
	if (hasImages && capabilities.supportsStreamJsonInput) {
		return [...CLAUDE_BASE_ARGS, '--input-format', 'stream-json'];
	}
	return [...CLAUDE_BASE_ARGS, '--', prompt];
}

export function parseClaudeResponse(output: string): string | null {
	for (const json of parseJsonLines(output)) {
		if (json.type === 'result' && json.result) return json.result;
	}
	return null;
}

/**
 * `-C` precedes `exec` because Codex treats it as a root-level global flag (#959).
 */
export function buildCodexBaseArgs(cwd: string = TEST_CWD): string[] {
	return [
		'-C',
		cwd,
		'exec',
		'--dangerously-bypass-approvals-and-sandbox',
		'--skip-git-repo-check',
		'--json',
	];
}

export function buildCodexInitialArgs(
	prompt: string,
	options?: { images?: string[] },
	cwd: string = TEST_CWD
): string[] {
	assertNoStreamJsonInput('codex', 'Codex', options);
	return [...buildCodexBaseArgs(cwd), '--', prompt];
}

export function parseCodexResponse(output: string): string | null {
	const responses: string[] = [];
	for (const json of parseJsonLines(output)) {
		if (json.type === 'item.completed' && json.item?.type === 'agent_message' && json.item.text) {
			responses.push(json.item.text);
		}
	}
	return responses.length > 0 ? responses.join('\n') : null;
}

export function isCodexSuccessful(output: string, exitCode: number): boolean {
	if (exitCode !== 0) return false;
	return parseJsonLines(output).some((json) => json.type === 'turn.completed');
}

export function parseOpenCodeResponse(output: string): string | null {
	const responses: string[] = [];
	for (const json of parseJsonLines(output)) {
		if (json.type === 'text' && json.part?.text) {
			responses.push(json.part.text);
		}
	}
	return responses.length > 0 ? responses.join('') : null;
}
