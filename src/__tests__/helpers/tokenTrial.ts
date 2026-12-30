/**
 * The parts of the token savings trial that need no provider: its arms, the
 * order the runs go in, what one run's row holds, and which runs are finished.
 * `token-savings-trial-e2e.test.ts` is the harness that spends the tokens.
 */

import { createHash } from 'crypto';
import { appendFileSync, existsSync, readFileSync } from 'fs';
import * as path from 'path';
import type { TokenProxyRequestLog } from '../../main/local-models/proxy/server';
import { isClaudeLimitNotice } from '../../shared/agentErrorPatterns';
import { canonicalJson } from '../../shared/canonicalJson';
import { literalCommandTokens } from '../../shared/literalCommand';
import type { TokenProxyRequestMode } from '../../shared/local-models/token-proxy';
import { calculateWithPricing, resolveModelPricing } from '../../shared/modelPricing';
import { answeredUsage, type ClaudeTurn, type ClaudeTurnError, type ToolCall } from './claudeTurn';
import type { RelayedExchange } from './recordingRelay';

export interface TrialArm {
	id: string;
	/** How the Maestro proxy carries the run. Every arm goes through the proxy. */
	mode: TokenProxyRequestMode;
	/** Commands are rewritten by the RTK hook. */
	rtk: boolean;
	/** The context-mode plugin is loaded. */
	contextMode: boolean;
}

export const TRIAL_ARMS: readonly TrialArm[] = [
	{ id: 'passthrough', mode: 'passthrough', rtk: false, contextMode: false },
	{ id: 'compress', mode: 'compress', rtk: false, contextMode: false },
	{ id: 'compress-early', mode: 'compress-early', rtk: false, contextMode: false },
	{ id: 'rtk', mode: 'passthrough', rtk: true, contextMode: false },
	{ id: 'context-mode', mode: 'passthrough', rtk: false, contextMode: true },
	{ id: 'stack', mode: 'compress-early', rtk: true, contextMode: true },
];

export interface TrialCheckInput {
	/** The run's working directory, as the agent left it. */
	dir: string;
	/** The answer to each prompt. */
	replies: string[];
	/** What the agent called while it answered each prompt. */
	toolCalls: ReadonlyArray<readonly Pick<ToolCall, 'name' | 'input'>[]>;
}

export interface TrialTask {
	id: string;
	/** `smoke` proves the harness and is never part of a result. */
	set: 'smoke' | 'fixed' | 'free' | 'session';
	/** One turn each, in one session. */
	prompts: string[];
	/**
	 * What the model may use without being asked, as `--allowedTools` rules. The
	 * harness runs Bash in a sandbox, so a task may allow all of it: a narrower
	 * rule also refuses harmless forms of a command (`npm test; echo $?`), and each
	 * refusal is a request the task did not need.
	 */
	allowedTools: string[];
	/** Write the task's files into an empty directory. */
	setup: (dir: string) => void;
	/** Why the run is wrong, or null when it is right. The agent never sees this. */
	check: (input: TrialCheckInput) => Promise<string | null> | string | null;
}

/** One run of the plan. */
export interface TrialRun {
	key: string;
	task: string;
	arm: string;
	model: string;
	repetition: number;
	/** Its place in its block of (model, task, repetition), from 0. */
	order: number;
}

export interface TrialPlanOptions {
	tasks: readonly string[];
	arms: readonly string[];
	models: readonly string[];
	repetitions: number;
	seed: string;
}

/** `items` in an order that depends on the seed and each item's own name alone. */
function shuffled<T>(items: readonly T[], seed: string, nameOf: (item: T) => string): T[] {
	const rank = new Map(
		items.map((item) => [
			item,
			createHash('sha256')
				.update(`${seed}|${nameOf(item)}`)
				.digest('hex'),
		])
	);
	return [...items].sort((a, b) => (rank.get(a)! < rank.get(b)! ? -1 : 1));
}

/**
 * Every run, block after block: the arms of one (model, task, repetition) run
 * next to each other, in a random order that a restart repeats. Repetitions go
 * in turn, so a trial that is cut short has whole blocks.
 */
export function planTrial(options: TrialPlanOptions): TrialRun[] {
	const runs: TrialRun[] = [];
	for (let repetition = 1; repetition <= options.repetitions; repetition++) {
		const blocks = options.models.flatMap((model) =>
			options.tasks.map((task) => ({ model, task, name: `${model}|${task}|${repetition}` }))
		);
		for (const block of shuffled(blocks, options.seed, ({ name }) => name)) {
			const arms = shuffled(options.arms, `${options.seed}|${block.name}`, (arm) => arm);
			arms.forEach((arm, order) => {
				const { model, task } = block;
				const key = [model, task, repetition, arm].join('|');
				runs.push({ key, task, arm, model, repetition, order });
			});
		}
	}
	return runs;
}

/** One request, by the provider's own count. */
export interface TrialRequest {
	/** The model id the request named. */
	model: string;
	status: number;
	input: number;
	cacheWrite5m: number;
	cacheWrite1h: number;
	cacheRead: number;
	output: number;
	costUsd: number;
}

/**
 * The Messages requests of the sessions in `sessionIds`, taken OUT of
 * `exchanges`: one recorder serves every run, and a body is large. Claude Code
 * names its session in each body's `metadata.user_id`.
 */
export function takeTrialRequests(
	exchanges: RelayedExchange[],
	sessionIds: ReadonlySet<string>
): TrialRequest[] {
	const requests: TrialRequest[] = [];
	for (let at = 0; at < exchanges.length; ) {
		const exchange = exchanges[at];
		if (exchange.method !== 'POST' || !/\/v1\/messages(\?|$)/.test(exchange.path)) {
			exchanges.splice(at, 1);
			continue;
		}
		const body = JSON.parse(exchange.requestBody) as {
			model?: string;
			metadata?: { user_id?: string };
		};
		const user = body.metadata?.user_id ?? '';
		if (![...sessionIds].some((id) => user.includes(id))) {
			at++;
			continue;
		}
		exchanges.splice(at, 1);
		const { usage } = answeredUsage(exchange.responseBody);
		const model = body.model ?? '';
		requests.push({
			model,
			status: exchange.status,
			input: usage.input,
			cacheWrite5m: usage.write - usage.write1h,
			cacheWrite1h: usage.write1h,
			cacheRead: usage.read,
			output: usage.output,
			costUsd: calculateWithPricing(
				{
					inputTokens: usage.input,
					outputTokens: usage.output,
					cacheReadTokens: usage.read,
					cacheCreationTokens: usage.write,
					cacheCreation1hTokens: usage.write1h,
				},
				resolveModelPricing(model)
			),
		});
	}
	return requests;
}

/** The file one call reads, the command it runs, or null when it does neither. */
function readKey(call: ToolCall, cwd: string): string | null {
	const { file_path: file, command } = call.input;
	if (call.name === 'Read' && typeof file === 'string') return `file ${path.resolve(cwd, file)}`;
	if (call.name === 'Bash' && typeof command === 'string') {
		const tokens = literalCommandTokens(command);
		return tokens?.length === 2 && tokens[0] === 'cat'
			? `file ${path.resolve(cwd, tokens[1])}`
			: `command ${command.trim()}`;
	}
	if (call.name === 'Grep' || call.name === 'Glob')
		return `${call.name} ${canonicalJson(call.input)}`;
	return null;
}

const EDIT_TOOLS: ReadonlySet<string> = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/**
 * How many calls read a file or run a command that an earlier call already did,
 * with no edit tool used between the two. An edit made by a shell command is not
 * seen, so what follows one can be counted.
 */
export function countRepeatedReads(calls: readonly ToolCall[], cwd: string): number {
	const seen = new Set<string>();
	let repeated = 0;
	for (const call of calls) {
		if (EDIT_TOOLS.has(call.name)) {
			seen.clear();
			continue;
		}
		const key = readKey(call, cwd);
		if (key === null) continue;
		if (seen.has(key)) repeated++;
		seen.add(key);
	}
	return repeated;
}

/** What the proxy did to one run's requests. */
export interface TrialShortening {
	/** Distinct tool results it shortened, by the hash its store keeps them under. */
	blocksShortened: number;
	shortenedHashes: string[];
	/** Requests it sent on with something shortened. */
	requestsShortened: number;
	/** Its own estimate, at 4 characters per token, over every request. */
	estimatedTokensSaved: number;
}

export function summarizeShortening(log: readonly TokenProxyRequestLog[]): TrialShortening {
	const hashes = new Set<string>();
	let requestsShortened = 0;
	let estimatedTokensSaved = 0;
	for (const { compression } of log) {
		if (!compression) continue;
		if (compression.changed) requestsShortened++;
		for (const block of compression.blocks ?? []) hashes.add(block.hash);
		estimatedTokensSaved += (compression.originalTokens ?? 0) - (compression.sentTokens ?? 0);
	}
	return {
		blocksShortened: hashes.size,
		shortenedHashes: [...hashes],
		requestsShortened,
		estimatedTokensSaved,
	};
}

/** One finished run, as one line of the results file. */
export interface TrialRow extends TrialRun, TrialShortening {
	set: TrialTask['set'];
	startedAt: string;
	cliVersion: string;
	/**
	 * `fail` is a run that ended and whose check says it is wrong: it stays in the
	 * data. `not-comparable` never ended, or its arm was not in effect.
	 */
	outcome: 'pass' | 'fail' | 'not-comparable';
	/** What the check found wrong, or why the run is not comparable. */
	reason: string | null;
	requests: TrialRequest[];
	costUsd: number;
	toolCalls: number;
	toolCallsByName: Record<string, number>;
	repeatedReads: number;
	retrievals: number;
	/** Commands the RTK hook rewrote. */
	rtkRewrites: number;
	mcpServers: string[];
	offeredRetrieveTool: boolean;
	turnWallMs: number[];
	wallMs: number;
}

/** Why a run did not have what its arm says, or null when it did. */
export function armFault(
	arm: TrialArm,
	row: Pick<
		TrialRow,
		'mcpServers' | 'offeredRetrieveTool' | 'blocksShortened' | 'requestsShortened' | 'rtkRewrites'
	>
): string | null {
	const compresses = arm.mode !== 'passthrough';
	if (compresses !== row.offeredRetrieveTool) {
		return compresses ? 'the retrieve tool was not offered' : 'the retrieve tool was offered';
	}
	if (!compresses && row.blocksShortened + row.requestsShortened > 0) {
		return 'the proxy shortened a passthrough run';
	}
	const contextMode = row.mcpServers.some((server) => /context-mode:connected$/.test(server));
	if (arm.contextMode !== contextMode) {
		return arm.contextMode ? 'context-mode was not connected' : 'context-mode was connected';
	}
	if (!arm.rtk && row.rtkRewrites > 0) return 'RTK rewrote a command';
	return null;
}

/**
 * Why the cost of a run is not its own, or null when it is. Every session of an
 * arm starts with the same prompt, which is in the provider's cache from the
 * warm-up on. A run that does not find it there pays for the write alone.
 */
export function coldStart(requests: TrialRow['requests']): string | null {
	return (requests[0]?.cacheRead ?? 0) > 0 ? null : 'cold start: the first request read no cache';
}

/** Why no further run can succeed after this failure, or null when one can. */
export function trialStopReason(error: ClaudeTurnError): string | null {
	const failure = error.turn.failure;
	if (!failure) return null;
	if (failure.code === 'rate_limit' || isClaudeLimitNotice(failure.message)) {
		return `usage limit: ${failure.message}`;
	}
	if (failure.code === 'authentication_failed') return `not logged in: ${failure.message}`;
	return null;
}

/** The rows of a results file. A line cut short by a crash is not a row. */
export function readTrialRows(file: string): TrialRow[] {
	if (!existsSync(file)) return [];
	return readFileSync(file, 'utf-8')
		.split('\n')
		.flatMap((line) => {
			if (!line.trim()) return [];
			try {
				return [JSON.parse(line) as TrialRow];
			} catch {
				return [];
			}
		});
}

/** Add one row. The leading newline ends a line that a crash cut short. */
export function appendTrialRow(file: string, row: TrialRow): void {
	const text = existsSync(file) ? readFileSync(file, 'utf-8') : '';
	const separator = text === '' || text.endsWith('\n') ? '' : '\n';
	appendFileSync(file, `${separator}${JSON.stringify(row)}\n`);
}

/** The runs still to do. A run that was not comparable is tried again. */
export function pendingTrialRuns(plan: readonly TrialRun[], rows: readonly TrialRow[]): TrialRun[] {
	const finished = new Set(
		rows.filter((row) => row.outcome !== 'not-comparable').map((row) => row.key)
	);
	return plan.filter((run) => !finished.has(run.key));
}

/** Every tool call of a run's turns, counted by name. */
export function countToolCalls(turns: readonly ClaudeTurn[]): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const { name } of turns.flatMap((turn) => turn.toolCalls)) {
		counts[name] = (counts[name] ?? 0) + 1;
	}
	return counts;
}
