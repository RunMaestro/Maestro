/**
 * Independent cross-family review-by-execution contract for Pianola orchestrator tasks.
 *
 * Pure module: selects cross-family reviewers, builds execution-focused review prompts,
 * strictly validates reviewer JSON verdicts (rejecting diff-only approvals and
 * unverified objections), and applies verdicts to AgentRun records without letting
 * minor notes trigger infinite repair loops.
 */

import type { AgentRun, AgentRunReviewFinding } from '../agent-run/types';
import { createOutputParser } from '../maestro-lib/parsers/parser-factory';
import { getAgentDefinition } from '../maestro-lib/providers/definitions';
import { isRecord } from '../typeGuards';

export const SUPPORTED_REVIEW_PROVIDERS = [
	'claude-code',
	'codex',
	'antigravity',
	'opencode',
	'omp',
	'pi',
	'qwen3-coder',
] as const;

export type ReviewCliProvider = (typeof SUPPORTED_REVIEW_PROVIDERS)[number];

export interface ReviewCliInvocation {
	command: string;
	args: string[];
	input?: string;
	promptFile?: { path: string; content: string };
	env?: Record<string, string>;
}

export interface ReviewFinding {
	problem: string;
	command: string;
	observed: string;
	expected?: string;
	blocking: boolean;
	file?: string;
	line?: number;
}

export interface ReviewCheckedItem {
	command: string;
	observed: string;
	exitCode?: number;
}

export interface ParsedReviewCliOutput {
	content: string;
	/** True when this provider's JSON stream emits completed shell tool-call events we can verify. */
	tracksToolCalls: boolean;
	/** Count of completed shell/command tool calls observed in the provider's JSON stream. */
	toolCallCount: number;
}

const TOOL_STREAM_REVIEW_PROVIDERS = new Set<ReviewCliProvider>([
	'claude-code',
	'codex',
	'antigravity',
	'opencode',
	'omp',
	'pi',
	'qwen3-coder',
]);

const SHELL_TOOL_NAMES = new Set([
	'bash',
	'powershell',
	'shell',
	'shell_command',
	'exec_command',
	'run_command',
	'run_shell_command',
]);

function normalizeShellToolName(toolName: string): string {
	const normalized = toolName.trim().toLowerCase();
	return normalized.startsWith('functions.') ? normalized.slice('functions.'.length) : normalized;
}

function isCompletedShellTool(toolName: string | undefined, status: string | undefined): boolean {
	if (!toolName || !SHELL_TOOL_NAMES.has(normalizeShellToolName(toolName))) return false;
	return status === 'completed' || status === 'failed' || status === 'error';
}

export interface ReviewVerdict {
	verdict: 'accept' | 'fix';
	reason: string;
	checked: ReviewCheckedItem[];
	blocking: ReviewFinding[];
	minor: ReviewFinding[];
}

export type ReviewerRunOutcome =
	| { ok: true; reviewer: string; verdict: ReviewVerdict }
	| { ok: false; reviewer: string; error: string };

export interface ReviewProviderCandidate {
	id: string;
	model?: string;
	path?: string;
}

export const REVIEW_VERDICT_SCHEMA: Record<string, unknown> = {
	type: 'object',
	additionalProperties: false,
	required: ['verdict', 'reason', 'checked', 'findings'],
	properties: {
		verdict: { type: 'string', enum: ['accept', 'fix'] },
		reason: { type: 'string' },
		checked: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['command', 'observed'],
				properties: {
					command: { type: 'string' },
					observed: { type: 'string' },
					exitCode: { type: 'number' },
				},
			},
		},
		findings: {
			type: 'array',
			items: {
				type: 'object',
				additionalProperties: false,
				required: ['problem', 'command', 'observed', 'blocking'],
				properties: {
					problem: { type: 'string' },
					command: { type: 'string' },
					observed: { type: 'string' },
					expected: { type: 'string' },
					blocking: { type: 'boolean' },
					file: { type: 'string' },
					line: { type: 'number' },
				},
			},
		},
	},
};

const SINGLE_FAMILY_PROVIDERS: Readonly<Record<string, string>> = {
	'claude-code': 'anthropic',
	codex: 'openai',
	'gemini-cli': 'google',
	antigravity: 'google',
	grok: 'xai',
};

function modelFamilyFromModelId(model: string): string | null {
	const normalized = model.trim().toLowerCase();
	if (!normalized) return null;
	if (/(?:^|[\s/:_-])(?:claude|anthropic|opus|sonnet|haiku)(?:$|[\s/:_.-]|\d)/.test(normalized)) {
		return 'anthropic';
	}
	if (/(?:^|[\s/:_-])(?:codex|openai|chatgpt|gpt|o1|o3|o4)(?:$|[\s/:_.-])/.test(normalized)) {
		return 'openai';
	}
	if (/(?:^|[\s/:_-])(?:gemini|google)(?:$|[\s/:_.-]|\d)/.test(normalized)) return 'google';
	if (/(?:^|[\s/:_-])(?:grok|xai)(?:$|[\s/:_.-]|\d)/.test(normalized)) return 'xai';
	if (/(?:^|[\s/:_-])(?:qwen|alibaba|dashscope)(?:$|[\s/:_.-]|\d)/.test(normalized)) {
		return 'qwen';
	}
	if (/(?:^|[\s/:_-])deepseek(?:$|[\s/:_.-]|\d)/.test(normalized)) return 'deepseek';
	if (/(?:^|[\s/:_-])(?:llama|meta)(?:$|[\s/:_.-]|\d)/.test(normalized)) return 'meta';
	if (/(?:^|[\s/:_-])(?:mistral|mixtral|codestral)(?:$|[\s/:_.-]|\d)/.test(normalized)) {
		return 'mistral';
	}
	return null;
}

/**
 * Map a Maestro provider and optional model string to its vendor/model family
 * for cross-family review. Multi-provider CLIs (opencode, omp, pi, qwen3-coder)
 * return `'unknown'` unless a model identifying a known family is supplied.
 */
export function modelFamilyOfProvider(provider: string, model?: string): string {
	if (model) {
		const fromModel = modelFamilyFromModelId(model);
		if (fromModel) return fromModel;
	}
	const key = provider.trim().toLowerCase();
	if (key in SINGLE_FAMILY_PROVIDERS) {
		return SINGLE_FAMILY_PROVIDERS[key];
	}
	return 'unknown';
}

/**
 * Pick up to `maxReviewers` installed providers from distinct, known model
 * families that do not match the worker's own family. Excludes unknown families
 * so multi-provider CLIs without resolved models cannot silently share a family
 * with the worker or with each other.
 */
export function chooseCrossFamilyReviewers<T extends ReviewProviderCandidate>(
	workerProvider: string,
	available: readonly T[],
	options?: { workerModel?: string; maxReviewers?: number }
): T[] {
	const workerFamily = modelFamilyOfProvider(workerProvider, options?.workerModel);
	if (workerFamily === 'unknown') return [];
	const maxReviewers = options?.maxReviewers ?? 2;
	const chosen: T[] = [];
	const seenFamilies = new Set<string>([workerFamily]);
	for (const candidate of available) {
		if (chosen.length >= maxReviewers) break;
		const family = modelFamilyOfProvider(candidate.id, candidate.model);
		if (family === 'unknown' || seenFamilies.has(family)) continue;
		seenFamilies.add(family);
		chosen.push(candidate);
	}
	return chosen;
}

/**
 * Parse and validate one reviewer's JSON verdict.
 * Enforces:
 * - `checked` MUST be an array of structured `{ command, observed, exitCode? }`
 *   execution records (bare prose strings like "read the diff" are rejected).
 * - `findings` MUST be an array, and every finding MUST be a complete object
 *   with non-empty `problem`, `command`, `observed`, and boolean `blocking`.
 * - `accept` MUST list at least one structured execution check in `checked`.
 * - `fix` MUST include at least one `blocking: true` finding.
 */
export function parseReviewVerdict(
	raw: string,
	options?: { requireObservedToolCall?: boolean; observedToolCalls?: number }
): { ok: true; verdict: ReviewVerdict } | { ok: false; error: string } {
	const start = raw.indexOf('{');
	const end = raw.lastIndexOf('}');
	if (start < 0 || end <= start) {
		return { ok: false, error: 'Reviewer did not return JSON verdict' };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw.slice(start, end + 1));
	} catch {
		return { ok: false, error: 'Reviewer returned malformed JSON' };
	}
	if (!isRecord(parsed)) {
		return { ok: false, error: 'Reviewer JSON must be an object' };
	}
	const verdict = parsed.verdict;
	if (verdict !== 'accept' && verdict !== 'fix') {
		return { ok: false, error: 'Reviewer verdict must be "accept" or "fix"' };
	}
	const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 400) : '';
	if (!reason) {
		return { ok: false, error: 'Reviewer verdict missing reason' };
	}
	if (!Array.isArray(parsed.checked)) {
		return { ok: false, error: 'Reviewer verdict must include a checked array' };
	}
	const checked: ReviewCheckedItem[] = [];
	for (let i = 0; i < parsed.checked.length; i++) {
		const item = parsed.checked[i];
		if (!isRecord(item)) {
			return {
				ok: false,
				error: `Reviewer checked entry at index ${i} must be an execution object with command and observed fields`,
			};
		}
		const command = typeof item.command === 'string' ? item.command.trim().slice(0, 400) : '';
		const observed = typeof item.observed === 'string' ? item.observed.trim().slice(0, 600) : '';
		if (!command || !observed) {
			return {
				ok: false,
				error: `Reviewer checked entry at index ${i} is missing required command or observed execution evidence`,
			};
		}
		if (
			item.exitCode !== undefined &&
			(typeof item.exitCode !== 'number' || !Number.isInteger(item.exitCode))
		) {
			return {
				ok: false,
				error: `Reviewer checked entry at index ${i} has an invalid exitCode`,
			};
		}
		checked.push({
			command,
			observed,
			...(item.exitCode !== undefined ? { exitCode: item.exitCode } : {}),
		});
	}
	if (!Array.isArray(parsed.findings)) {
		return { ok: false, error: 'Reviewer verdict must include a findings array' };
	}
	const validFindings: ReviewFinding[] = [];
	for (let i = 0; i < parsed.findings.length; i++) {
		const entry = parsed.findings[i];
		if (!isRecord(entry)) {
			return { ok: false, error: `Reviewer finding at index ${i} must be an object` };
		}
		const problem = typeof entry.problem === 'string' ? entry.problem.trim().slice(0, 500) : '';
		const command = typeof entry.command === 'string' ? entry.command.trim().slice(0, 400) : '';
		const observed = typeof entry.observed === 'string' ? entry.observed.trim().slice(0, 600) : '';
		if (!problem || !command || !observed) {
			return {
				ok: false,
				error: `Reviewer finding at index ${i} is missing required problem, command, or observed evidence`,
			};
		}
		if (typeof entry.blocking !== 'boolean') {
			return {
				ok: false,
				error: `Reviewer finding at index ${i} must include a boolean blocking flag`,
			};
		}
		const expected =
			typeof entry.expected === 'string' && entry.expected.trim()
				? entry.expected.trim().slice(0, 400)
				: undefined;
		const file =
			typeof entry.file === 'string' && entry.file.trim()
				? entry.file.trim().slice(0, 260)
				: undefined;
		const line =
			typeof entry.line === 'number' && Number.isInteger(entry.line) && entry.line > 0
				? entry.line
				: undefined;
		validFindings.push({
			problem,
			command,
			observed,
			...(expected ? { expected } : {}),
			blocking: entry.blocking,
			...(file ? { file } : {}),
			...(line !== undefined ? { line } : {}),
		});
	}
	const blocking = validFindings.filter((f) => f.blocking);
	const minor = validFindings.filter((f) => !f.blocking);
	if (verdict === 'accept' && blocking.length > 0) {
		return { ok: false, error: 'Reviewer returned accept alongside blocking findings' };
	}
	if (verdict === 'accept' && checked.length === 0) {
		return { ok: false, error: 'Reviewer approved without reporting what it verified' };
	}
	if (
		verdict === 'accept' &&
		options?.requireObservedToolCall &&
		(options.observedToolCalls ?? 0) === 0
	) {
		return {
			ok: false,
			error:
				'Reviewer approved without executing any completed shell commands in its session stream',
		};
	}
	if (verdict === 'fix' && blocking.length === 0) {
		return {
			ok: false,
			error: 'Reviewer objected without reproducing a concrete blocking finding',
		};
	}
	return {
		ok: true,
		verdict: { verdict, reason, checked: checked.slice(0, 20), blocking, minor },
	};
}

/**
 * Build an execution-capable CLI invocation for independent cross-family review
 * inside a disposable git worktree. Unlike memory extraction (`memoryCliInvocation`),
 * this allows read/exec tools in the scratch checkout and follows each provider's
 * verified prompt-delivery contract (stream-json stdin for Antigravity, @promptFile
 * or positional arg for OMP, raw stdin for the rest).
 */
export function buildReviewCliInvocation(
	provider: ReviewCliProvider,
	binaryPath: string,
	prompt: string,
	model?: string,
	options?: { promptFilePath?: string }
): ReviewCliInvocation {
	const trimmedModel = model?.trim() || '';
	const fullPrompt = [
		'You are an independent final reviewer. Inspect and execute verification commands inside this disposable git worktree only. Never modify or push the main checkout. Reply with strict JSON only matching this schema:',
		JSON.stringify(REVIEW_VERDICT_SCHEMA),
		'',
		prompt,
	].join('\n');

	switch (provider) {
		case 'claude-code':
			return {
				command: binaryPath,
				args: [
					'--print',
					'--verbose',
					'--output-format',
					'stream-json',
					'--json-schema',
					JSON.stringify(REVIEW_VERDICT_SCHEMA),
					'--allowedTools',
					'Bash,Read,Glob,Grep',
					'--no-session-persistence',
					...(trimmedModel ? ['--model', trimmedModel] : []),
				],
				input: fullPrompt,
				env: { CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' },
			};
		case 'codex':
			return {
				command: binaryPath,
				args: [
					'exec',
					'--json',
					'--sandbox',
					'workspace-write',
					'--skip-git-repo-check',
					'--ephemeral',
					'-c',
					'mcp_servers={}',
					...(trimmedModel ? ['-m', trimmedModel] : []),
				],
				input: fullPrompt,
			};
		case 'antigravity': {
			const def = getAgentDefinition('antigravity');
			const stdinArgs = def?.stdinPromptArgs ?? ['--input-format', 'stream-json'];
			const encodedInput = def?.stdinPromptEncoder
				? def.stdinPromptEncoder(fullPrompt)
				: `${JSON.stringify({ event: 'user', message: { content: fullPrompt } })}\n`;
			return {
				command: binaryPath,
				args: [
					'--output-format',
					'stream-json',
					...stdinArgs,
					'--dangerously-skip-permissions',
					'--sandbox',
					...(trimmedModel ? ['--model', trimmedModel] : []),
				],
				input: encodedInput,
			};
		}
		case 'opencode':
			return {
				command: binaryPath,
				args: ['run', '--format', 'json', ...(trimmedModel ? ['--model', trimmedModel] : [])],
				input: fullPrompt,
				env: {
					OPENCODE_CONFIG_CONTENT: '{"permission":{"question":"deny"},"tools":{"question":false}}',
				},
			};
		case 'omp': {
			const def = getAgentDefinition('omp');
			const baseArgs = [
				'--print',
				'--mode=json',
				'--no-session',
				...(trimmedModel ? [`--model=${trimmedModel}`] : []),
			];
			if (options?.promptFilePath) {
				const fileArgs = def?.promptFileArgs
					? def.promptFileArgs(options.promptFilePath)
					: [`@${options.promptFilePath}`];
				return {
					command: binaryPath,
					args: [...baseArgs, '--', ...fileArgs],
					promptFile: { path: options.promptFilePath, content: fullPrompt },
				};
			}
			return {
				command: binaryPath,
				args: [...baseArgs, '--', fullPrompt],
			};
		}
		case 'pi':
			return {
				command: binaryPath,
				args: ['-p', '--mode=json', ...(trimmedModel ? ['--model', trimmedModel] : [])],
				input: fullPrompt,
			};
		case 'qwen3-coder':
			return {
				command: binaryPath,
				args: [
					'--exclude-tools=write_file',
					'--exclude-tools=edit',
					'--exclude-tools=notebook_edit',
					'-y',
					'--output-format',
					'stream-json',
					...(trimmedModel ? ['-m', trimmedModel] : []),
				],
				input: fullPrompt,
			};
	}
}

/**
 * Extract the reviewer's final text payload and completed shell-command count
 * from provider CLI stdout. Throws on malformed envelopes or explicit errors.
 */
export function parseReviewCliOutput(
	provider: ReviewCliProvider,
	stdout: string
): ParsedReviewCliOutput {
	const trimmed = stdout.trim();
	if (!trimmed) throw new Error(`${provider} CLI produced empty output`);

	if (provider === 'omp') {
		let content: string | undefined;
		let toolCallCount = 0;
		for (const line of trimmed.split(/\r?\n/)) {
			if (!line.trim()) continue;
			const event: unknown = JSON.parse(line);
			if (!isRecord(event)) continue;
			if (event.type === 'tool_execution_end') {
				const toolName = typeof event.toolName === 'string' ? event.toolName : undefined;
				if (isCompletedShellTool(toolName, event.isError ? 'failed' : 'completed')) {
					toolCallCount += 1;
				}
				continue;
			}
			if (event.type !== 'message_end' || !isRecord(event.message)) continue;
			const message = event.message;
			if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
			const text = message.content
				.map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : ''))
				.join('');
			if (text.trim()) content = text;
		}
		if (!content) throw new Error('Oh My Pi CLI returned no review output');
		return { content, tracksToolCalls: true, toolCallCount };
	}

	const parser = createOutputParser(provider);
	const tracksToolCalls = TOOL_STREAM_REVIEW_PROVIDERS.has(provider);
	if (parser) {
		let content: string | undefined;
		let streamed = '';
		let toolCallCount = 0;
		for (const line of trimmed.split(/\r?\n/)) {
			if (!line.trim()) continue;
			const event = parser.parseJsonLine(line);
			if (!event) continue;
			if (event.type === 'error') throw new Error(`${provider} CLI review failed`);
			if (event.type === 'tool_use') {
				const primaryStatus = isRecord(event.toolState)
					? typeof event.toolState.status === 'string'
						? event.toolState.status
						: undefined
					: undefined;
				if (isCompletedShellTool(event.toolName, primaryStatus)) {
					toolCallCount += 1;
				}
				if (Array.isArray(event.toolResultBlocks)) {
					for (const block of event.toolResultBlocks) {
						const blockStatus = isRecord(block.toolState)
							? typeof block.toolState.status === 'string'
								? block.toolState.status
								: undefined
							: undefined;
						if (isCompletedShellTool(block.toolName, blockStatus)) {
							toolCallCount += 1;
						}
					}
				}
			}
			if (event.type === 'text' && !event.isReasoning) streamed += event.text ?? '';
			if (event.type === 'result') {
				const rawRecord = isRecord(event.raw) ? event.raw : undefined;
				if (rawRecord?.is_error === true) {
					throw new Error(`${provider} CLI review failed`);
				}
				if (rawRecord?.structured_output !== undefined) {
					content = JSON.stringify(rawRecord.structured_output);
				} else if (event.text?.trim()) {
					content = event.text;
				}
			}
		}
		if (content) return { content, tracksToolCalls, toolCallCount };
		if (streamed.trim()) return { content: streamed, tracksToolCalls, toolCallCount };
		if (provider === 'claude-code') {
			throw new Error('Claude Code CLI returned no review output');
		}
	}
	return { content: trimmed, tracksToolCalls, toolCallCount: 0 };
}

/**
 * Extract the reviewer's final text payload from provider CLI stdout.
 * Throws on malformed provider envelopes or explicit provider error responses.
 */
export function parseReviewCliStdout(provider: ReviewCliProvider, stdout: string): string {
	return parseReviewCliOutput(provider, stdout).content;
}

const MAX_REVIEW_DIFF_CHARS = 24_000;

function extractChangedFilesFromDiff(diff: string): string[] {
	const files: string[] = [];
	const seen = new Set<string>();
	for (const line of diff.split(/\r?\n/)) {
		const gitMatch = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
		const file = gitMatch?.[2]?.trim();
		if (file && !seen.has(file)) {
			seen.add(file);
			files.push(file);
		}
	}
	return files;
}

/** Build the execution-focused independent review prompt for a disposable scratch copy. */
export function buildExecutionReviewPrompt(input: {
	request: string;
	diff: string;
	checksSummary?: string;
	newFailures?: readonly string[];
}): string {
	const clippedRequest = input.request.trim().slice(0, 4000);
	const rawDiff = input.diff.trim();
	const diffTruncated = rawDiff.length > MAX_REVIEW_DIFF_CHARS;
	const clippedDiff = diffTruncated ? rawDiff.slice(0, MAX_REVIEW_DIFF_CHARS) : rawDiff;
	const changedFiles = diffTruncated ? extractChangedFilesFromDiff(rawDiff) : [];
	const checksBlock = input.checksSummary
		? `\n\nValidation check summary:\n${input.checksSummary.slice(0, 2000)}`
		: '';
	const failuresBlock =
		input.newFailures && input.newFailures.length > 0
			? `\n\nNew failure lines vs baseline:\n${input.newFailures.slice(0, 20).join('\n')}`
			: '';
	const filesBlock =
		diffTruncated && changedFiles.length > 0
			? `\nChanged files in full diff (${changedFiles.length}):\n${changedFiles.map((file) => `- ${file}`).join('\n')}\n`
			: '';
	const diffHeader = diffTruncated
		? `Diff (TRUNCATED to ${MAX_REVIEW_DIFF_CHARS} of ${rawDiff.length} characters; inspect the remaining changed files directly in this disposable worktree):`
		: 'Full diff:';
	return [
		'You are an independent final reviewer verifying a change before it reaches the owner.',
		'Never modify or commit to the main checkout. Use only this disposable working copy.',
		'',
		`Owner request:\n${clippedRequest}`,
		checksBlock,
		failuresBlock,
		filesBlock,
		`${diffHeader}\n\`\`\`diff\n${clippedDiff}\n\`\`\``,
		'',
		'Verification rules:',
		'1. Exercise the changed behavior on realistic cases and edge cases, including failure paths and existing behavior at risk. Reading the diff alone or trusting author-written tests is not enough.',
		'2. Check every removed or weakened existing test: unless made obsolete by the request, report it as a blocking finding.',
		'3. Keep checking after finding the first problem so all concrete issues are returned in one round.',
		'4. Every finding MUST include the exact command or input you ran (`command`) and what you observed (`observed`). Leave out style nits and speculation.',
		'5. Set `blocking: true` only when the owner should not merge until fixed (wrong behavior in realistic use, broken existing behavior, lost/exposed data, unmet request). Set `blocking: false` for minor rough edges.',
		'6. Return JSON only matching: {"verdict":"accept"|"fix","reason":"one plain sentence","checked":[{"command":"exact command you ran","observed":"stdout/stderr or exit code observed","exitCode":0}],"findings":[{"problem":"...","command":"...","observed":"...","expected":"...","blocking":true|false,"file":"optional","line":1}]}',
	]
		.filter((line) => line !== undefined)
		.join('\n');
}

/**
 * Apply one completed round of independent reviewer outcomes to an AgentRun.
 * - Any unavailable reviewer blocks (`verdict: 'unavailable'`); never skipped.
 * - Prior `open` independent-review findings are marked `fixed` before adding new
 *   blocking findings so repairs converge cleanly.
 * - Minor findings (`blocking: false`) are stored as a non-blocking artifact and
 *   metadata note, never as `status: 'open'` on `run.reviews`.
 */
export function applyReviewOutcomesToRun(
	run: AgentRun,
	outcomes: readonly ReviewerRunOutcome[],
	now = Date.now()
): {
	nextRun: AgentRun;
	verdict: 'accept' | 'fix' | 'unavailable';
	reason: string;
	blockingCount: number;
	minorCount: number;
} {
	if (outcomes.length === 0) {
		return {
			nextRun: run,
			verdict: 'unavailable',
			reason: 'No independent reviewers produced a verdict',
			blockingCount: 0,
			minorCount: 0,
		};
	}
	const failed = outcomes.filter(
		(entry): entry is Extract<ReviewerRunOutcome, { ok: false }> => !entry.ok
	);
	if (failed.length > 0) {
		const reason = `Independent review unavailable: ${failed.map((f) => `${f.reviewer}: ${f.error}`).join('; ')}`;
		return {
			nextRun: {
				...run,
				updatedAt: now,
				metadata: {
					...run.metadata,
					lastReviewError: reason,
					lastReviewAt: now,
				},
			},
			verdict: 'unavailable',
			reason,
			blockingCount: 0,
			minorCount: 0,
		};
	}

	const succeeded = outcomes as Extract<ReviewerRunOutcome, { ok: true }>[];
	// Mark prior open independent-review findings as fixed before ingesting this round's
	// reproduced blocking findings so repaired issues do not keep the run permanently red.
	const priorResolved: AgentRunReviewFinding[] = (run.reviews ?? []).map((finding) =>
		finding.status === 'open' && finding.category === 'independent-review'
			? { ...finding, status: 'fixed' }
			: finding
	);

	const newBlocking: AgentRunReviewFinding[] = [];
	const minorNotes: Array<{
		reviewer: string;
		problem: string;
		command: string;
		observed: string;
		expected?: string;
	}> = [];
	const checked: string[] = [];

	for (const { reviewer, verdict } of succeeded) {
		for (const item of verdict.checked) {
			const exitSuffix = item.exitCode !== undefined ? ` (exit ${item.exitCode})` : '';
			checked.push(`[${reviewer}] ${item.command}${exitSuffix}: ${item.observed}`);
		}
		for (const finding of verdict.blocking) {
			newBlocking.push({
				severity: 'high',
				category: 'independent-review',
				message: finding.problem,
				status: 'open',
				...(finding.file ? { file: finding.file } : {}),
				...(finding.line !== undefined ? { line: finding.line } : {}),
				...(finding.expected ? { suggestedFix: finding.expected } : {}),
				metadata: {
					reviewer,
					command: finding.command,
					observed: finding.observed,
					...(finding.expected ? { expected: finding.expected } : {}),
				},
			});
		}
		for (const finding of verdict.minor) {
			minorNotes.push({
				reviewer,
				problem: finding.problem,
				command: finding.command,
				observed: finding.observed,
				...(finding.expected ? { expected: finding.expected } : {}),
			});
		}
	}

	const existingArtifacts = (run.artifacts ?? []).filter(
		(artifact) => artifact.kind !== 'minor-review-notes'
	);
	const nextArtifacts =
		minorNotes.length > 0
			? [
					...existingArtifacts,
					{
						name: 'Minor review notes',
						kind: 'minor-review-notes',
						metadata: { notes: minorNotes, recordedAt: now },
					},
				]
			: existingArtifacts;

	const nextRun: AgentRun = {
		...run,
		updatedAt: now,
		reviews: [...priorResolved, ...newBlocking],
		artifacts: nextArtifacts,
		metadata: {
			...run.metadata,
			reviewedBy: succeeded.map((s) => s.reviewer),
			reviewerChecked: checked.slice(0, 30),
			minorReviewNotes: minorNotes,
			lastReviewAt: now,
			lastReviewError: undefined,
		},
	};

	if (newBlocking.length > 0) {
		const top = newBlocking[0];
		const topMeta = top.metadata as { command?: string; observed?: string } | undefined;
		const detail = [
			top.message,
			topMeta?.command ? `Command: ${topMeta.command}` : '',
			topMeta?.observed ? `Observed: ${topMeta.observed}` : '',
		]
			.filter(Boolean)
			.join(' | ');
		return {
			nextRun,
			verdict: 'fix',
			reason: `${newBlocking.length} blocking review finding(s): ${detail}`.slice(0, 600),
			blockingCount: newBlocking.length,
			minorCount: minorNotes.length,
		};
	}

	return {
		nextRun,
		verdict: 'accept',
		reason: succeeded[0].verdict.reason,
		blockingCount: 0,
		minorCount: minorNotes.length,
	};
}
