/**
 * @file token-savings-trial-e2e.test.ts
 *
 * The token savings trial: real Claude Code sessions on real tasks, each run
 * once per arm, with what the provider counted for every request. It answers
 * two questions about the Maestro token proxy, RTK and context-mode: what each
 * one does to the cost of a task, and whether the task still comes out right.
 *
 * The arms are `TRIAL_ARMS`. Every run goes through the product's own proxy
 * service as a stored agent, the control included, so the arms differ only in
 * the mode, the hook and the plugin. The compressing arms get the retrieve tool
 * and the bridge the way a spawn gives them. A recorder stands between the proxy
 * and the provider and reads the `usage` of each answer.
 *
 * Kept apart between runs: the working directory (Claude Code keys a
 * conversation by it, and names it in the prompt), the temporary directory, the
 * proxy log, the RTK hook log and context-mode's data. Shared: the proxy's store of shortened blocks. It
 * is keyed by content, and with no local model assigned its answer for a text
 * is always the same, so a run cannot see that another one was there.
 *
 * It SPENDS REAL TOKENS on the account `claude` is logged in to. The model
 * may use the tools its task names. Claude Code's own sandbox holds Bash, the
 * same in every arm: a command writes only in the run's directories and has no
 * network. It does not hold context-mode's tools, one of which runs code, nor
 * keep a run from reading the rest of the disk. SKIPPED unless
 *   MAESTRO_TOKEN_TRIAL=1
 * Build the bridge first (`npm run build:cli`), then run with:
 *   MAESTRO_TOKEN_TRIAL=1 MAESTRO_TOKEN_TRIAL_CONTEXT_MODE_DIR=<plugin dir> npx vitest run src/__tests__/main/local-models/proxy/token-savings-trial-e2e.test.ts
 *
 * Settings, each `MAESTRO_TOKEN_TRIAL_<NAME>`:
 *   DIR               where the results go (default `$TMPDIR/maestro-token-trial`)
 *   TASKS, ARMS       comma lists of ids (default `smoke`, and every arm)
 *   MODELS            comma list of Claude Code model names (default `haiku`)
 *   REPETITIONS       runs of each task in each arm (default 1)
 *   CONCURRENCY       sessions at the same time (default 6)
 *   SEED              what the order of the runs is drawn from
 *   TURN_TIMEOUT_MIN  when a turn is given up (default 10)
 *   CONTEXT_MODE_DIR  the context-mode plugin, for the arms that load it
 *   RTK_HOOK          RTK's hook script (default `~/.claude/hooks/rtk-rewrite.sh`)
 *
 * `results.jsonl` gets one `TrialRow` as each run ends. A restart with the same
 * DIR skips the runs that ended, pass or fail, and tries the others again. The
 * CLI's own output is kept under `runs/`, how far it is in `progress.log`, and what the proxy cut from each block
 * under `data/`. A usage limit or a lost login starts no further run, and the
 * suite fails with the reason and how many runs are left.
 */

import { execFileSync } from 'child_process';
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const setting = (name: string): string => (process.env[`MAESTRO_TOKEN_TRIAL_${name}`] ?? '').trim();
const listSetting = (name: string, fallback: readonly string[]): string[] => {
	const items = setting(name)
		.split(',')
		.map((item) => item.trim())
		.filter(Boolean);
	return items.length > 0 ? items : [...fallback];
};
const countSetting = (name: string, fallback: number): number => {
	const value = Number(setting(name) || fallback);
	if (!Number.isInteger(value) || value < 1) {
		throw new Error(`MAESTRO_TOKEN_TRIAL_${name} must be a whole number of 1 or more.`);
	}
	return value;
};

const RUN = process.env.MAESTRO_TOKEN_TRIAL === '1';
const OUT_DIR = path.resolve(setting('DIR') || path.join(os.tmpdir(), 'maestro-token-trial'));
const DATA_DIR = path.join(OUT_DIR, 'data');
const RESULTS_FILE = path.join(OUT_DIR, 'results.jsonl');
const PROGRESS_FILE = path.join(OUT_DIR, 'progress.log');
const MAESTRO_CLI = path.resolve('dist/cli/maestro-cli.js');
const RTK_HOOK =
	setting('RTK_HOOK') || path.join(os.homedir(), '.claude', 'hooks', 'rtk-rewrite.sh');
const CONTEXT_MODE_DIR = setting('CONTEXT_MODE_DIR');
const CONTEXT_MODE_TOOLS = 'mcp__plugin_context-mode_context-mode__*';
/** Turns to warm the cache of one arm and model with, before the trial gives up. */
const WARMUP_TURNS = 5;
const TRIAL_TIMEOUT_MS = 7 * 24 * 60 * 60_000;

vi.mock('electron', () => ({
	app: { getPath: () => DATA_DIR },
	safeStorage: { isEncryptionAvailable: () => false },
}));
// Plugins off: the bridge must offer the core tool alone.
vi.mock('../../../../main/plugins/plugin-manager-singleton', () => ({
	getActivePluginManager: () => null,
	isPluginsFeatureEnabled: () => false,
	getHeadlessAgentRunner: () => null,
}));

import {
	createTokenProxyServer,
	type TokenProxyRequestLog,
} from '../../../../main/local-models/proxy/server';
import {
	agentHasTokenProxyRetrieval,
	configureTokenProxy,
	ensureTokenProxyForGateway,
	ensureTokenProxyPort,
	resetTokenProxyForTests,
	tokenProxyLaunchGatewayUrl,
} from '../../../../main/local-models/proxy/service';
import { mapWithConcurrency } from '../../../../main/utils/concurrency';
import {
	defaultTokenProxyUpstreams,
	tokenProxyGatewayUrl,
} from '../../../../shared/local-models/token-proxy';
import { shellEscape } from '../../../../main/utils/shell-escape';
import { BUILD_LOG_TURNS } from '../../../fixtures/token-trial/build-log';
import { TRIAL_TASKS } from '../../../fixtures/token-trial/tasks';
import { claudeTurn, ClaudeTurnError, type ClaudeTurn } from '../../../helpers/claudeTurn';
import { startRecordingRelay, type RecordingRelay } from '../../../helpers/recordingRelay';
import {
	bindRetrievalLaunch,
	RETRIEVE_TOOL,
	startBridgeHost,
} from '../../../helpers/retrievalLaunch';
import {
	appendTrialRow,
	armFault,
	coldStart,
	countRepeatedReads,
	countToolCalls,
	pendingTrialRuns,
	planTrial,
	readTrialRows,
	summarizeShortening,
	takeTrialRequests,
	TRIAL_ARMS,
	trialStopReason,
	type TrialArm,
	type TrialRow,
	type TrialRun,
	type TrialTask,
} from '../../../helpers/tokenTrial';

/** Say how the trial is going, in the file a person polls: Vitest can hold back a passing test's output. */
function report(text: string): void {
	appendFileSync(PROGRESS_FILE, `${new Date().toISOString()} ${text}\n`);
	console.log(`[token-trial] ${text}`);
}

/** The entries of `all` that `ids` name, or an error that names the ones it has. */
function selected<T extends { id: string }>(all: readonly T[], ids: string[], what: string): T[] {
	return ids.map((id) => {
		const found = all.find((item) => item.id === id);
		if (found) return found;
		throw new Error(`No ${what} ${id}. There is: ${all.map((item) => item.id).join(', ')}.`);
	});
}

describe.skipIf(!RUN)('token savings trial (MAESTRO_TOKEN_TRIAL=1)', () => {
	/** The stored agents of the runs under way, one each. */
	const agents: Array<Record<string, unknown>> = [];
	const logs = new Map<string, TokenProxyRequestLog[]>();
	let relay: RecordingRelay;
	let bridge: Awaited<ReturnType<typeof startBridgeHost>>;
	let gatewayUrl: string;
	let scratch: string;
	/** Where each run's `$TMPDIR` goes. */
	let shellTmp: string;
	let cliVersion: string;
	let launches = 0;

	beforeAll(async () => {
		mkdirSync(DATA_DIR, { recursive: true });
		// Never the live app's data: the proxy keeps its blocks and its port here.
		process.env.MAESTRO_USER_DATA = DATA_DIR;
		// The real path, which is the one Claude Code reports for a directory.
		scratch = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'token-trial-')));
		// Short on purpose: when this path is long, Claude Code uses one temporary
		// directory for every session instead, and says nothing.
		shellTmp = realpathSync(mkdtempSync('/tmp/tt-'));
		cliVersion = execFileSync('claude', ['--version'], { encoding: 'utf-8' }).trim();
		const upstreams = defaultTokenProxyUpstreams();
		relay = await startRecordingRelay(upstreams.anthropic);
		bridge = await startBridgeHost(DATA_DIR);
		configureTokenProxy({
			sessions: () => agents,
			dataDir: () => DATA_DIR,
			createServer: (options) =>
				createTokenProxyServer({
					...options,
					upstreams: { ...upstreams, anthropic: relay.url },
					// The arms are the comparison: no run may be held out of its own.
					holdoutFor: undefined,
					onRequest: (entry) => {
						if (entry.agentId) logs.get(entry.agentId)?.push(entry);
					},
				}),
		});
		gatewayUrl = tokenProxyGatewayUrl(await ensureTokenProxyPort(), 'anthropic');
	});

	afterAll(async () => {
		await resetTokenProxyForTests();
		await bridge?.close();
		await relay?.close();
		for (const dir of [scratch, shellTmp]) {
			if (dir) rmSync(dir, { recursive: true, force: true });
		}
	});

	/** One session in one arm. A turn that fails ends it and is given back. */
	async function runSession(
		arm: TrialArm,
		model: string,
		task: Pick<TrialTask, 'prompts' | 'allowedTools' | 'setup'>
	) {
		const agentId = `token-trial-${++launches}`;
		// The names say nothing of the arm: the model can read them.
		const dir = path.join(scratch, `work-${launches}`);
		const stateDir = path.join(scratch, `state-${launches}`);
		mkdirSync(dir);
		mkdirSync(stateDir);
		const tmpDir = path.join(shellTmp, String(launches));
		mkdirSync(tmpDir);
		task.setup(dir);

		const allowedTools = [...task.allowedTools];
		const extraArgs: string[] = [];
		const env: Record<string, string> = {
			// The account's connectors would join some runs and not others.
			ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
			// One CLI version for the whole trial.
			DISABLE_AUTOUPDATER: '1',
			// Two runs that write the same scratch file must not meet.
			CLAUDE_CODE_TMPDIR: tmpDir,
			// Bash in the sandbox gets its own from that. context-mode's tools do not:
			// the pilot found them writing in the one directory of the whole machine.
			TMPDIR: tmpDir,
		};
		const rtkLog = path.join(stateDir, 'rtk.jsonl');
		const settings: Record<string, unknown> = {
			// The same wall in every arm: a command writes in the run's own directories
			// and reaches no network, so all of Bash can be allowed.
			sandbox: {
				enabled: true,
				failIfUnavailable: true,
				autoAllowBashIfSandboxed: true,
				allowUnsandboxedCommands: false,
			},
		};
		if (arm.rtk) {
			const command = `${shellEscape(RTK_HOOK)} | jq -c . | tee -a ${shellEscape(rtkLog)}`;
			settings.hooks = {
				PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command }] }],
			};
		}
		const settingsFile = path.join(stateDir, 'settings.json');
		writeFileSync(settingsFile, JSON.stringify(settings));
		extraArgs.push('--settings', settingsFile);
		if (arm.contextMode) {
			extraArgs.push('--plugin-dir', CONTEXT_MODE_DIR);
			allowedTools.push(CONTEXT_MODE_TOOLS);
			env.CONTEXT_MODE_DATA_DIR = path.join(stateDir, 'context-mode');
		}

		const agent = {
			id: agentId,
			name: agentId,
			toolType: 'claude-code',
			cwd: dir,
			projectRoot: dir,
			gatewayUrl,
			tokenProxyMode: arm.mode,
		};
		const log: TokenProxyRequestLog[] = [];
		agents.push(agent);
		logs.set(agentId, log);

		const turns: ClaudeTurn[] = [];
		const turnWallMs: number[] = [];
		let error: ClaudeTurnError | null = null;
		let release = (): void => {};
		try {
			let baseUrl = (await tokenProxyLaunchGatewayUrl(agentId, gatewayUrl))!;
			const proxy = await ensureTokenProxyForGateway(baseUrl);
			if (!proxy.ok) throw new Error(proxy.error);
			let mcpArgs: string[] = [];
			if (await agentHasTokenProxyRetrieval(agentId)) {
				({ baseUrl, mcpArgs, release } = await bindRetrievalLaunch({
					agentId,
					launchUrl: baseUrl,
					cliPath: MAESTRO_CLI,
					bridgeDataDir: DATA_DIR,
				}));
				allowedTools.push(RETRIEVE_TOOL);
			}
			let resume: string | undefined;
			for (const prompt of task.prompts) {
				const started = Date.now();
				try {
					const turn = await claudeTurn(prompt, {
						cwd: dir,
						baseUrl,
						resume,
						allowedTools,
						mcpArgs,
						model,
						extraArgs,
						env,
						timeoutMs: countSetting('TURN_TIMEOUT_MIN', 10) * 60_000,
						// `--setting-sources local` already leaves out the user's own servers.
						keepPluginMcpServers: arm.contextMode,
					});
					turns.push(turn);
					resume = turn.sessionId;
				} catch (thrown) {
					if (!(thrown instanceof ClaudeTurnError)) throw thrown;
					error = thrown;
					turns.push(thrown.turn);
				}
				turnWallMs.push(Date.now() - started);
				if (error) break;
			}
			// A request the CLI left when it exited is recorded as its socket closes.
			await new Promise((resolve) => setTimeout(resolve, 500));
		} finally {
			release();
			agents.splice(agents.indexOf(agent), 1);
			logs.delete(agentId);
		}
		const requests = takeTrialRequests(
			relay.exchanges,
			new Set(turns.map((turn) => turn.sessionId).filter(Boolean))
		);
		const rtkRewrites = existsSync(rtkLog)
			? readFileSync(rtkLog, 'utf-8').split('\n').filter(Boolean).length
			: 0;
		const carried = log.filter((entry) => entry.kind === 'anthropic-messages');
		return { dir, stateDir, turns, turnWallMs, error, carried, requests, rtkRewrites };
	}

	/** One run of the plan: its row, and why the trial cannot go on when it cannot. */
	async function runTrial(run: TrialRun): Promise<{ row: TrialRow; stop: string | null }> {
		const [arm] = selected(TRIAL_ARMS, [run.arm], 'arm');
		const [task] = selected(TRIAL_TASKS, [run.task], 'task');
		const startedAt = new Date().toISOString();
		const session = await runSession(arm, run.model, task);
		const { dir, stateDir, turns, error, carried, requests } = session;

		const kept = path.join(
			OUT_DIR,
			'runs',
			run.key.replace(/\|/g, '_'),
			startedAt.replace(/:/g, '-')
		);
		mkdirSync(kept, { recursive: true });
		turns.forEach((turn, at) => writeFileSync(path.join(kept, `turn-${at + 1}.jsonl`), turn.raw));

		const toolCallsByName = countToolCalls(turns);
		const calls = turns.flatMap((turn) => turn.toolCalls);
		const measured = {
			...summarizeShortening(carried),
			requests,
			costUsd: requests.reduce((sum, request) => sum + request.costUsd, 0),
			toolCalls: calls.length,
			toolCallsByName,
			repeatedReads: countRepeatedReads(calls, dir),
			retrievals: toolCallsByName[RETRIEVE_TOOL] ?? 0,
			rtkRewrites: session.rtkRewrites,
			mcpServers: turns[0].mcpServers,
			offeredRetrieveTool: turns[0].tools.includes(RETRIEVE_TOOL),
			turnWallMs: session.turnWallMs,
			wallMs: session.turnWallMs.reduce((sum, ms) => sum + ms, 0),
		};
		let outcome: TrialRow['outcome'] = 'not-comparable';
		let reason: string | null = null;
		if (error) {
			reason = `${error.kind === 'timeout' ? 'timeout' : 'provider error'}: ${error.message.slice(0, 500)}`;
		} else if (requests.length !== carried.length) {
			reason = `usage is incomplete: the proxy carried ${carried.length} requests and ${requests.length} were read`;
		} else {
			const fault = armFault(arm, measured);
			reason = fault ? `arm not in effect: ${fault}` : coldStart(requests);
			if (reason === null) {
				reason = await task.check({
					dir,
					replies: turns.map((turn) => turn.reply),
					toolCalls: turns.map((turn) => turn.toolCalls),
				});
				outcome = reason === null ? 'pass' : 'fail';
			}
		}
		rmSync(dir, { recursive: true, force: true });
		rmSync(stateDir, { recursive: true, force: true });
		const row: TrialRow = {
			...run,
			set: task.set,
			startedAt,
			cliVersion,
			outcome,
			reason,
			...measured,
		};
		return { row, stop: error && trialStopReason(error) };
	}

	it(
		'runs every planned session and records what it cost and whether it was right',
		async () => {
			const arms = selected(
				TRIAL_ARMS,
				listSetting(
					'ARMS',
					TRIAL_ARMS.map((arm) => arm.id)
				),
				'arm'
			);
			const tasks = selected(TRIAL_TASKS, listSetting('TASKS', ['smoke']), 'task');
			const concurrency = countSetting('CONCURRENCY', 6);
			const plan = planTrial({
				arms: arms.map((arm) => arm.id),
				tasks: tasks.map((task) => task.id),
				models: listSetting('MODELS', ['haiku']),
				repetitions: countSetting('REPETITIONS', 1),
				seed: setting('SEED') || 'token-trial',
			});
			expect(existsSync(MAESTRO_CLI), `${MAESTRO_CLI} is missing: npm run build:cli`).toBe(true);
			if (arms.some((arm) => arm.rtk)) expect(existsSync(RTK_HOOK), RTK_HOOK).toBe(true);
			if (arms.some((arm) => arm.contextMode)) {
				expect(
					existsSync(path.join(CONTEXT_MODE_DIR, 'hooks')),
					'MAESTRO_TOKEN_TRIAL_CONTEXT_MODE_DIR must name the context-mode plugin'
				).toBe(true);
			}

			const pending = pendingTrialRuns(plan, readTrialRows(RESULTS_FILE));
			report(`${plan.length} runs planned, ${pending.length} to do, results in ${RESULTS_FILE}`);
			let stopped: string | null = null;
			let fault: unknown = null;
			/** Work through `items`. After a stop or a fault, what is under way ends and nothing starts. */
			const work = <T>(items: T[], each: (item: T) => Promise<void>) =>
				mapWithConcurrency(items, concurrency, async (item) => {
					if (stopped || fault) return;
					await each(item).catch((error: unknown) => {
						fault ??= error;
					});
				});

			// A throwaway turn for each arm and model first, so the part of the prompt
			// every session of an arm shares is in the provider's cache before the
			// first measured run. Without it that run pays the write alone.
			const warmups = [...new Map(pending.map((run) => [`${run.arm}|${run.model}`, run])).values()];
			// The pilot found that one turn may not be enough: go on until a turn reads it.
			await work(warmups, async (run) => {
				const [arm] = selected(TRIAL_ARMS, [run.arm], 'arm');
				for (let turn = 1; turn <= WARMUP_TURNS && !stopped; turn++) {
					const { error, requests } = await runSession(arm, run.model, {
						prompts: [BUILD_LOG_TURNS[2]],
						allowedTools: [],
						setup: () => {},
					});
					if (error) stopped ??= trialStopReason(error);
					const cold = error ? error.message.slice(0, 200) : coldStart(requests);
					report(`warm-up ${turn} ${run.model}|${run.arm}: ${cold ?? 'the cache is warm'}`);
					if (!cold) return;
				}
				if (!stopped) throw new Error(`The prompt cache does not warm up: ${run.model}|${run.arm}`);
			});

			let done = 0;
			await work(pending, async (run) => {
				const { row, stop } = await runTrial(run);
				appendTrialRow(RESULTS_FILE, row);
				stopped ??= stop;
				done++;
				report(
					`${done}/${pending.length} ${row.key} ${row.outcome} $${row.costUsd.toFixed(4)} ${Math.round(row.wallMs / 1000)}s${row.reason ? ` (${row.reason})` : ''}`
				);
			});
			if (fault) throw fault;
			const left = pendingTrialRuns(plan, readTrialRows(RESULTS_FILE)).length;
			if (stopped) {
				const message = `The trial stopped (${stopped}). ${left} of ${plan.length} runs are left: start it again with the same settings to do them.`;
				report(message);
				throw new Error(message);
			}
			report(`done, ${left} of ${plan.length} runs not comparable`);
		},
		TRIAL_TIMEOUT_MS
	);
});
