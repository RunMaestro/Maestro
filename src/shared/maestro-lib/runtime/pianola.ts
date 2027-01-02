/**
 * Pianola on a headless host: a turn that ends here is decided and answered here, with no
 * desktop connected.
 *
 * Off by default (`hostPianolaEnabled` in the host's own settings, `maestro-cli host pianola on`),
 * because each answer starts another turn that nobody may be watching. An agent still has to be
 * covered by an enabled, driving Pianola scope in `<userDataDir>/maestro-pianola-supervisor.json`.
 * It sends only to a turn that stays read-only: no guard here can stop a step while a turn runs.
 * Any other answer is left to the person.
 * While it is on, the host marks every agent it drives (`AgentRecord.hostPianolaDrives`), and a
 * connected desktop leaves those turns alone so the two never answer the same turn.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

import { resolveTabPermissionMode } from '../../agentMetadata';
import { runsOverSsh } from '../../executionTarget';
import { activeAutoDrive } from '../../autoDrive';
import { estimateTokenCount } from '../../formatters';
import { createPianolaFsStore } from '../../pianola/fs-store';
import {
	memoryCliInvocation,
	parseMemoryCliOutput,
	type MemoryCliInput,
	type MemoryCliInvocation,
} from '../../pianola/memory-cli';
import type { MemoryConfig } from '../../pianola/memory';
import { classifyTurnEnd } from '../../pianola/pianola-classifier';
import { autoDriveOwnsAsk } from '../../pianola/pianola-policy';
import {
	isPianolaWatchSelection,
	resolvePianolaScopeOwnership,
	type PianolaScopeCandidate,
	type PianolaScopeOwner,
} from '../../pianola/pianola-scope';
import { onlyWatches } from '../../pianola/pianola-standing';
import {
	askLocalEndpoint,
	PIANOLA_READER_SETTING,
	resolveReaderChoice,
	shouldEscalateTieredReading,
	type PianolaReaderChoice,
} from '../../pianola/reader-setting';
import {
	decideTurn,
	describeTurn,
	parseTurnReading,
	TURN_READING_SCHEMA,
	type DriveExchange,
	type FinishedTurn,
	type PastAnswer,
	type TurnReader,
	type TurnTerms,
} from '../../pianola/turn/decide-turn';
import { finalInHooks, repositoryOf } from '../../pianola/turn/git';
import {
	instructionsFor,
	readPianolaInstructions,
	type PianolaInstructions,
} from '../../pianola/turn/instructions';
import { lookUp, lookUpTurn } from '../../pianola/turn/look-up';
import { onlyProse, turnEvidence } from '../../pianola/turn/turn-evidence';
import type { PianolaDecisionRecord, PianolaDriveRecord } from '../../pianola/storage';
import type { PianolaMessage } from '../../pianola/types';
import { isWindows } from '../../platformDetection';
import { errorText } from '../../serializeError';
import { typedWordsOf } from '../../typedWords';
import type { AgentRepository } from '../agents/repository';
import type { EventBus } from '../client/event-bus';
import type { MaestroEvent, TurnsApi } from '../client/types';
import { logger } from '../host';
import { parseCustomArgs } from '../launch/agent-args';
import { execFileNoThrow, type ExecResult } from '../launch/exec-file';
import { promptExceedsArgvLimit, windowsCommandLineLength } from '../launch/prompt-delivery';
import { buildSpawnPath } from '../launch/spawn-path';
import type { MaestroPaths } from '../paths/resolve';
import { createPromptLoaderFor } from '../prompts/load';
import { readAgentConfigsStore, readSettingsStore } from '../store/read-stores';
import type { AgentRecord, AITabRecord } from '../store/records';
import { transcriptOf, TURN_CANCELED_NOTE, type LogEntryRecord } from '../store/transcript';
import type { BackgroundTurns } from './background-turns';
import type { RuntimeTurnOptions } from './turns';

const LOG_CONTEXT = '[HostPianola]';
const INSTRUCTIONS_FILENAME = 'maestro-pianola-instructions.json';
const READ_TIMEOUT_MS = 2 * 60_000;
const OUTPUT_TOKENS = 900;
const TURN_FORCE_KILLED_NOTE = 'Process forcefully terminated';
const DEFAULT_RETRY_READ_MS = [60_000, 2 * 60_000, 5 * 60_000, 10 * 60_000, 15 * 60_000];
const DEFAULT_OLD_TURN_MS = 12 * 3_600_000;
const NOT_READ = 'No model could read this for twelve hours. Look at it yourself.';
const NOT_GUARDED =
	'Answer this one yourself. On this host Pianola only sends where the provider itself holds the turn to read-only, because nothing here can stop a step while it runs.';
const FALLBACK_SYSTEM_PROMPT =
	'You decide what to do after an AI agent finishes a turn for a user. Return one JSON object matching the requested schema with outcome "send", "done", or "person".';

/** The host's own switch. A desktop does not read it: desktop Pianola follows its own scopes. */
export const HOST_PIANOLA_SETTING_KEY = 'hostPianolaEnabled';

/** Whether the settings in `settingsFile` turn headless host Pianola on. Anything else is off. */
export function readHostPianola(settingsFile: string): boolean {
	const read = readSettingsStore(settingsFile);
	return read.status === 'ok' && read.data[HOST_PIANOLA_SETTING_KEY] === true;
}

/**
 * Providers whose read-only launch was seen to refuse shell commands and file writes (see their
 * `readOnlyArgs`). `readOnlyCliEnforced` is wider and does not do here: OpenCode and Kilo carry
 * it with a blanket tool allow, and Claude Code's plan mode still ran a Python command.
 */
const HOLDS_READ_ONLY: ReadonlySet<string> = new Set(['antigravity', 'codex']);

/**
 * Whether the next turn is held to read-only by the provider's own command line. The desktop can
 * refuse a tool call while a turn runs (`pianola-driven-turn.ts`). A host has no such guard, so
 * what this cannot confirm counts as able to change things.
 */
function isHeldReadOnly(
	agent: AgentRecord,
	tab: AITabRecord,
	requestReadOnly: boolean,
	agentConfigsFile: string
): boolean {
	if (!requestReadOnly && !tab.readOnlyMode && resolveTabPermissionMode(tab) !== 'readonly')
		return false;
	if (!HOLDS_READ_ONLY.has(agent.toolType)) return false;
	const configs = readAgentConfigsStore(agentConfigsFile);
	if (configs.status !== 'ok' && configs.status !== 'missing') return false;
	const shared =
		configs.status === 'ok' ? configs.data.configs?.[agent.toolType]?.customArgs : undefined;
	// Custom arguments follow Maestro's own and can lift read-only under many spellings, so none
	// are trusted here.
	return parseCustomArgs((agent.customArgs ?? shared) as string | undefined).length === 0;
}

function readInstructionsFromDir(dir: string): PianolaInstructions {
	let raw: string;
	try {
		raw = fs.readFileSync(path.join(dir, INSTRUCTIONS_FILENAME), 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return readPianolaInstructions(null);
		throw error;
	}
	return readPianolaInstructions(JSON.parse(raw));
}

function isStoppedSystemNote(entry: LogEntryRecord): boolean {
	return (
		entry.source === 'system' &&
		(entry.text === TURN_CANCELED_NOTE || entry.text === TURN_FORCE_KILLED_NOTE)
	);
}

function isAssistantAnswer(entry: LogEntryRecord): boolean {
	if (entry.source !== 'ai' && entry.source !== 'stdout') return false;
	const rec = entry as Record<string, unknown>;
	if (
		rec.shellCommand ||
		rec.retryOutageId ||
		rec.recoveryAction ||
		rec.aiCommand ||
		rec.snoozeReturn ||
		rec.delegation ||
		rec.delegationSummary ||
		rec.contextCompaction ||
		rec.refusalSideStep ||
		rec.declinedStep ||
		rec.contextTranslation
	)
		return false;
	const meta = rec.metadata as Record<string, unknown> | undefined;
	if (meta?.hiddenProgress || meta?.toolState) return false;
	return typeof entry.text === 'string' && entry.text.trim().length > 0;
}

/**
 * Convert stored host transcript rows into `PianolaMessage[]`, retaining `source: 'tool'`
 * entries and their structured `metadata.toolState` payloads so `turnEvidence` sees real
 * edits and checks.
 */
export function toHostPianolaMessages(logs: readonly LogEntryRecord[]): PianolaMessage[] {
	const out: PianolaMessage[] = [];
	for (const entry of logs) {
		const timestamp = new Date(entry.timestamp).toISOString();
		if (entry.source === 'user') {
			out.push({
				id: entry.id,
				role: 'user',
				source: 'user',
				content: entry.text,
				timestamp,
			});
		} else if (entry.source === 'tool') {
			out.push({
				id: entry.id,
				role: 'tool',
				source: 'tool',
				content: entry.text,
				timestamp,
				...(entry.metadata ? { structured: JSON.stringify({ metadata: entry.metadata }) } : {}),
			});
		} else if (entry.source === 'ai' || entry.source === 'stdout') {
			out.push({
				id: entry.id,
				role: 'assistant',
				source: entry.source,
				content: entry.text,
				timestamp,
			});
		}
	}
	return out;
}

/**
 * Measure whether a completed turn made real progress, matching `madeProgress` in
 * `src/main/pianola/pianola-driver.ts`.
 */
function madeProgress(
	messages: readonly PianolaMessage[],
	before: PianolaDecisionRecord | undefined
): Pick<PianolaDriveRecord, 'progressed' | 'failing' | 'passed' | 'edited'> & {
	progressed: boolean;
} {
	const evidence = turnEvidence(messages);
	const last = evidence.checks.at(-1);
	const failing = last && !last.passed ? last.command : undefined;
	return {
		progressed: evidence.acted && !(failing && before?.drive?.failing === failing),
		...(failing ? { failing } : {}),
		...(evidence.proven && last ? { passed: last.command } : {}),
		...(evidence.files.length > 0 && !onlyProse(evidence.files) ? { edited: true as const } : {}),
	};
}

function provenBefore(chain: readonly PianolaDecisionRecord[]): string | undefined {
	for (const { drive } of [...chain].reverse()) {
		if (drive?.passed) return drive.passed;
		if (drive?.edited) return undefined;
	}
	return undefined;
}

/** Format Pianola's per-turn terms as agent-only notes so the agent honors limits on the next turn. */
function formatTurnTermsNote(terms: TurnTerms): string | undefined {
	const lines: string[] = [];
	if (terms.limits.length > 0) {
		lines.push(
			`Limits from the user (do not violate): ${terms.limits.map((l) => `"${l}"`).join('; ')}`
		);
	}
	if (terms.look.length > 0) {
		lines.push(`Verify before acting: ${terms.look.join('; ')}`);
	}
	if (terms.allowed.length > 0) {
		lines.push(
			`Explicitly covered by the user: ${terms.allowed.map(({ does, words }) => `${does} ("${words}")`).join('; ')}`
		);
	}
	return lines.length > 0 ? `[Pianola turn terms]\n${lines.join('\n')}` : undefined;
}

function ownersFromAgents(agents: readonly AgentRecord[]): PianolaScopeOwner[] {
	return agents.map((agent) => {
		const rec = agent as Record<string, unknown>;
		const ssh = runsOverSsh(rec as Parameters<typeof runsOverSsh>[0]);
		return {
			id: agent.id,
			cwd: agent.cwd ?? '',
			groupId: typeof agent.groupId === 'string' && agent.groupId ? agent.groupId : null,
			parentSessionId: typeof agent.parentSessionId === 'string' ? agent.parentSessionId : null,
			isPianola: rec.isPianola === true,
			remote: ssh,
			autoDrive: activeAutoDrive(rec.autoDrive) !== undefined,
			...(ssh ? { ssh: true as const } : {}),
		};
	});
}

function scopesFromTargets(
	targets: ReturnType<ReturnType<typeof createPianolaFsStore>['readSupervisorTargets']>
): PianolaScopeCandidate[] {
	return targets.flatMap((target) =>
		target.kind === 'watch-scope' &&
		isPianolaWatchSelection(target.selection) &&
		typeof target.managerAgentId === 'string' &&
		target.managerAgentId
			? [{ ...target, selection: target.selection, managerAgentId: target.managerAgentId }]
			: []
	);
}

/** Build and validate a restricted, no-tools CLI invocation for a headless host reader call. */
export function buildHostReaderInvocation(
	choice: Extract<PianolaReaderChoice, { mode: 'cli' }>,
	cliPath: string,
	input: MemoryCliInput
): MemoryCliInvocation {
	const inv = memoryCliInvocation(
		{
			mode: 'cli',
			cliProvider: choice.provider,
			cliPath,
			model: choice.model.trim(),
		} as MemoryConfig,
		input
	);
	for (const prompt of inv.promptArgs ?? []) {
		if (promptExceedsArgvLimit(prompt, isWindows())) {
			throw new Error('Prompt exceeds the operating system command-line limit');
		}
	}
	if (isWindows() && windowsCommandLineLength(inv.command, inv.args) > 32_767) {
		throw new Error('Windows command line exceeds the 32767-character limit');
	}
	return inv;
}

export type HostReaderExec = (
	invocation: MemoryCliInvocation,
	workspace: string,
	timeoutMs: number
) => Promise<ExecResult>;

async function defaultExecHostReader(
	inv: MemoryCliInvocation,
	workspace: string,
	timeoutMs: number
): Promise<ExecResult> {
	const executable = inv.command.replace(/^"(.*)"$/, '$1');
	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: buildSpawnPath([path.dirname(executable)]),
		...(inv.env ?? {}),
	};
	return execFileNoThrow(inv.command, inv.args, workspace, {
		input: inv.input,
		timeout: timeoutMs,
		env,
	});
}

export interface RuntimePianolaDeps {
	/** Test seam: replace the turn reader call. */
	readTurn?: TurnReader;
	/** Test seam: replace CLI subprocess execution while keeping full invocation building. */
	execReaderCli?: HostReaderExec;
	/** Test seam: override retry backoff schedule for unread turns. */
	retryDelaysMs?: readonly number[];
	/** Test seam: override how long an unread turn waits before escalating to the person. */
	oldTurnMs?: number;
	/** Test seam: clock override. */
	now?: () => number;
}

export interface RuntimePianolaOptions {
	paths: MaestroPaths;
	repository: Pick<AgentRepository, 'getAgent' | 'getTab' | 'listAgents'>;
	bus: EventBus;
	turns: Pick<TurnsApi, 'send'>;
	background?: BackgroundTurns;
	promptOptions?: Pick<RuntimeTurnOptions, 'bundledPromptsDir' | 'moduleDirectory'>;
	/** Something runs or waits on the tab, so its last turn is not where it rests. */
	isTabBusy(agentId: string, tabId: string): boolean;
	deps?: RuntimePianolaDeps;
}

export interface RuntimePianola {
	/** Whether headless host Pianola is currently switched on. */
	enabled(): boolean;
	/** Whether this host actively drives finished turns for `agentId`. */
	drivesAgent(agentId: string): boolean;
	dispose(): void;
}

interface PendingUnread {
	agentId: string;
	tabId: string;
	lastEntryId: string;
	tries: number;
	timer: ReturnType<typeof setTimeout>;
}

export function createRuntimePianola(options: RuntimePianolaOptions): RuntimePianola {
	const { paths, repository, bus, turns, background, deps } = options;
	const retryDelays = deps?.retryDelaysMs ?? DEFAULT_RETRY_READ_MS;
	const oldTurnMs = deps?.oldTurnMs ?? DEFAULT_OLD_TURN_MS;
	const now = deps?.now ?? (() => Date.now());
	const execReaderCli = deps?.execReaderCli ?? defaultExecHostReader;

	const store = createPianolaFsStore({
		resolveDir: () => paths.userDataDir,
		indent: '\t',
		trailingNewline: false,
	});
	const promptLoader = createPromptLoaderFor({
		userDataDir: paths.userDataDir,
		...options.promptOptions,
	});
	let on = readHostPianola(paths.settingsFile);
	let disposed = false;
	const inFlight = new Set<string>();
	const pendingRescan = new Set<string>();
	const pendingUnread = new Map<string, PendingUnread>();

	function clearPendingUnread(key: string): void {
		const existing = pendingUnread.get(key);
		if (!existing) return;
		clearTimeout(existing.timer);
		pendingUnread.delete(key);
	}

	function coveringScopeFor(agentId: string): {
		scope: PianolaScopeCandidate;
		owners: Map<string, PianolaScopeOwner>;
	} | null {
		if (!on || disposed) return null;
		const agents = repository.listAgents();
		const owners = ownersFromAgents(agents);
		// One agent has one answerer: Auto Drive replies for it, here or on a connected desktop.
		if (autoDriveOwnsAsk(owners.find((owner) => owner.id === agentId))) return null;
		let targets;
		try {
			targets = store.readSupervisorTargets();
		} catch (error) {
			logger.warn(`Could not read Pianola targets: ${errorText(error)}`, LOG_CONTEXT);
			return null;
		}
		const scopes = scopesFromTargets(targets);
		if (scopes.length === 0) return null;
		const watches = targets.filter((target) => target.kind === 'watch');
		const owned = resolvePianolaScopeOwnership(
			{ agentId, tabId: '__host__', paused: false, consult: false, ephemeral: false },
			owners,
			scopes,
			watches
		);
		if (owned.kind !== 'scope') return null;
		const scope = scopes.find((candidate) => candidate.id === owned.scopeId);
		if (!scope?.enabled || scope.drive !== true || onlyWatches(scope)) return null;
		return { scope, owners: new Map(owners.map((owner) => [owner.id, owner])) };
	}

	async function runSingleCliRead(
		choice: Extract<PianolaReaderChoice, { mode: 'cli' }>,
		input: MemoryCliInput
	): Promise<{ content: string; cost?: number }> {
		let cliPath = choice.path;
		if (!cliPath && background) {
			const agent = await background.resolveAgent(choice.provider);
			cliPath = agent?.path || agent?.command;
		}
		if (!cliPath) {
			throw new Error(`${choice.provider} is not installed`);
		}
		const inv = buildHostReaderInvocation(choice, cliPath, input);
		const workspace = await fs.promises.mkdtemp(
			path.join(os.tmpdir(), 'maestro-host-pianola-turn-')
		);
		const startedAt = now();
		try {
			const result = await execReaderCli(inv, workspace, READ_TIMEOUT_MS);
			if (result.exitCode !== 0 && now() - startedAt >= READ_TIMEOUT_MS) {
				const err = new Error(`${choice.provider} did not answer in time`);
				err.name = 'TimeoutError';
				throw err;
			}
			if (result.exitCode !== 0) {
				throw new Error(`${choice.provider} stopped with ${result.exitCode}`);
			}
			const parsed = parseMemoryCliOutput(choice.provider, result.stdout, input);
			return {
				content: parsed.content,
				...(parsed.costUsd !== undefined ? { cost: parsed.costUsd } : {}),
			};
		} finally {
			await fs.promises.rm(workspace, { recursive: true, force: true }).catch(() => undefined);
		}
	}

	async function askViaCli(
		choice: Extract<PianolaReaderChoice, { mode: 'cli' }>,
		input: MemoryCliInput
	): Promise<{ content: string; cost?: number }> {
		try {
			return await runSingleCliRead(choice, input);
		} catch (error) {
			const isTimeout = error instanceof Error && error.name === 'TimeoutError';
			if (choice.fallback === undefined || isTimeout) throw error;
			return runSingleCliRead({ ...choice, model: choice.fallback }, input);
		}
	}

	const defaultReader: TurnReader = async (turn, brief) => {
		const settingsRead = readSettingsStore(paths.settingsFile);
		const rawReader =
			settingsRead.status === 'ok' ? settingsRead.data[PIANOLA_READER_SETTING] : undefined;
		const manager = repository
			.listAgents()
			.find((a) => (a as Record<string, unknown>).isPianola === true);
		const choice = resolveReaderChoice(rawReader, manager);
		if (!choice) return null;
		const system = promptLoader?.get('pianola-turn') ?? FALLBACK_SYSTEM_PROMPT;
		const user = describeTurn(turn, brief);
		const input: MemoryCliInput = {
			system,
			user,
			tokens: estimateTokenCount(system + user),
			output: OUTPUT_TOKENS,
			schema: TURN_READING_SCHEMA,
		};
		try {
			let totalCost: number | undefined;
			const canTryFast =
				choice.mode === 'cli' &&
				!!choice.fastModel &&
				!turn.observedHigh &&
				!turn.stopped &&
				!brief.proposed &&
				(turn.looked?.unclear.length ?? 0) === 0 &&
				(turn.looked?.shown.length ?? 0) === 0;
			if (canTryFast) {
				// Fast pass must be fast-only so failures fall through once to the strong model below.
				const fastAnswer = await askViaCli(
					{ ...choice, model: choice.fastModel!, fastModel: undefined, fallback: undefined },
					input
				).catch(() => null);
				if (fastAnswer) {
					if (fastAnswer.cost !== undefined) totalCost = (totalCost ?? 0) + fastAnswer.cost;
					const fastReading = parseTurnReading(fastAnswer.content);
					const editedCode = brief.evidence.files.length > 0 && !onlyProse(brief.evidence.files);
					if (
						!shouldEscalateTieredReading(fastReading, {
							proven: brief.evidence.proven,
							editedCode,
						})
					) {
						return totalCost !== undefined ? { ...fastReading!, cost: totalCost } : fastReading!;
					}
				}
			}
			const answer =
				choice.mode === 'local'
					? await askLocalEndpoint(choice.endpoint, choice.model, input, READ_TIMEOUT_MS)
					: await askViaCli(choice, input);
			if (answer.cost !== undefined) totalCost = (totalCost ?? 0) + answer.cost;
			const reading = parseTurnReading(answer.content);
			return reading && totalCost !== undefined ? { ...reading, cost: totalCost } : reading;
		} catch (error) {
			logger.warn(`Turn could not be read: ${errorText(error)}`, LOG_CONTEXT);
			return null;
		}
	};

	const reader: TurnReader = deps?.readTurn ?? defaultReader;

	function tabEligible(agent: AgentRecord, tab: AITabRecord): boolean {
		const agentRec = agent as Record<string, unknown>;
		const tabRec = tab as Record<string, unknown>;
		const wizard = tabRec.wizardState as { isActive?: unknown } | undefined;
		if (
			agentRec.isPianola === true ||
			agentRec.agentErrorPaused === true ||
			tabRec.agentError ||
			tabRec.consultOrigin ||
			tabRec.documentOrigin ||
			tabRec.sketchOrigin ||
			wizard?.isActive === true
		)
			return false;
		return true;
	}

	function buildExchangesAndPast(
		decisions: readonly PianolaDecisionRecord[],
		agent: AgentRecord,
		tabId: string,
		lastRequestAtIso: string,
		progressedNow: boolean
	): { exchanges: DriveExchange[]; pastAnswers: PastAnswer[]; chain: PianolaDecisionRecord[] } {
		const chain = decisions.filter(
			(entry) =>
				entry.agentId === agent.id &&
				entry.tabId === tabId &&
				!!entry.drive &&
				entry.timestamp > lastRequestAtIso
		);
		const exchanges: DriveExchange[] = chain.flatMap((entry, index): DriveExchange[] =>
			entry.drive?.outcome === 'send' && entry.decision.action === 'auto_answer' && entry.dispatched
				? [
						{
							sent: entry.decision.answer,
							kind: entry.drive.kind ?? 'answer',
							progressed: chain[index + 1]?.drive?.progressed ?? progressedNow,
							...(entry.drive.stopped ? { stopped: entry.drive.stopped } : {}),
						},
					]
				: []
		);
		const pastAnswers: PastAnswer[] = decisions
			.flatMap((entry): PastAnswer[] => {
				if (entry.dryRun || entry.projectPath !== (agent.cwd ?? '')) return [];
				const question = entry.classification.questionText ?? entry.classification.topic;
				if (entry.drive?.changed) {
					return [
						{
							question: entry.drive.decided ?? question,
							answer: entry.drive.changed,
							corrected: true,
						},
					];
				}
				const source = entry.lifecycle?.source;
				return entry.decision.action === 'auto_answer' &&
					source?.kind === 'human' &&
					source.actorId !== 'web-owner'
					? [{ question, answer: entry.decision.answer }]
					: [];
			})
			.slice(-20);
		return { exchanges, pastAnswers, chain };
	}

	function recordHostDecision(
		id: string,
		agent: AgentRecord,
		tabId: string,
		messageId: string,
		drive: PianolaDriveRecord,
		answer: string | null,
		dispatched: boolean
	): void {
		const record: PianolaDecisionRecord = {
			id,
			timestamp: new Date(now()).toISOString(),
			agentId: agent.id,
			tabId,
			projectPath: agent.cwd ?? '',
			classification: {
				kind: 'none',
				confidence: 'medium',
				risk: 'low',
				topic: drive.reason.slice(0, 120),
				evidence: { messageId, reason: drive.reason.slice(0, 200), structured: false },
			},
			decision:
				answer !== null
					? { action: 'auto_answer', answer, matchedRuleId: null, reason: drive.reason }
					: {
							action: drive.outcome === 'done' ? 'ignore' : 'escalate',
							matchedRuleId: null,
							reason: drive.reason,
						},
			dryRun: false,
			dispatched,
			drive,
		};
		try {
			store.appendDecision(record);
		} catch (error) {
			logger.warn(`Could not append host Pianola decision: ${errorText(error)}`, LOG_CONTEXT, {
				agentId: agent.id,
				tabId,
			});
		}
	}

	function scheduleUnreadRetry(agentId: string, tabId: string, lastEntryId: string): void {
		const key = `${agentId}\u0000${tabId}`;
		const prev = pendingUnread.get(key);
		const tries = prev && prev.lastEntryId === lastEntryId ? prev.tries + 1 : 0;
		if (prev) clearTimeout(prev.timer);
		const delay = retryDelays[Math.min(tries, retryDelays.length - 1)] ?? 60_000;
		const timer = setTimeout(() => {
			if (disposed) return;
			void turnFinished(agentId, tabId);
		}, delay);
		timer.unref?.();
		pendingUnread.set(key, { agentId, tabId, lastEntryId, tries, timer });
	}

	async function turnFinished(agentId: string, tabId: string): Promise<void> {
		if (!on || disposed) return;
		const key = `${agentId}\u0000${tabId}`;
		if (inFlight.has(key)) {
			pendingRescan.add(key);
			return;
		}
		inFlight.add(key);
		try {
			if (options.isTabBusy(agentId, tabId)) return;
			const covered = coveringScopeFor(agentId);
			if (!covered) {
				clearPendingUnread(key);
				return;
			}
			const agent = repository.getAgent(agentId);
			const tab = repository.getTab(agentId, tabId);
			if (!agent || !tab || !tabEligible(agent, tab)) {
				clearPendingUnread(key);
				return;
			}

			const logs = transcriptOf(tab);
			let lastUserIdx = -1;
			for (let i = logs.length - 1; i >= 0; i--) {
				if (logs[i].source === 'user') {
					lastUserIdx = i;
					break;
				}
			}
			if (lastUserIdx < 0) return;
			const turnSlice = logs.slice(lastUserIdx + 1);
			if (turnSlice.some(isStoppedSystemNote)) return;
			const reply = [...turnSlice].reverse().find(isAssistantAnswer);
			if (!reply) return;

			const lastEntry = logs[logs.length - 1];
			const lastEntryId = lastEntry?.id;
			if (!lastEntryId) return;
			const lastEntryCount = logs.length;
			const requestEntry = logs[lastUserIdx] as LogEntryRecord & { readOnly?: boolean };
			const readOnly = requestEntry.readOnly === true;

			let instructionsText: string;
			try {
				instructionsText = instructionsFor(
					readInstructionsFromDir(paths.userDataDir),
					agentId,
					covered.owners
				);
			} catch (error) {
				logger.warn(`Could not read Pianola instructions: ${errorText(error)}`, LOG_CONTEXT);
				return;
			}

			const requests: string[] = [];
			const tasks: string[] = [];
			const unsigned: string[] = [];
			const earlier: string[] = [];
			let lastRequestAtIso = '';
			const firstUserIdx = logs.findIndex((entry) => entry.source === 'user');
			for (let i = 0; i <= lastUserIdx; i++) {
				const entry = logs[i] as LogEntryRecord & { typed?: true | string; byPianola?: string };
				if (entry.source === 'user' && entry.text.trim()) {
					// Replies Pianola sent itself are exchanges, not new requests from the user.
					if (entry.byPianola && i !== firstUserIdx) continue;
					const words = typedWordsOf({ text: entry.text, typed: entry.typed });
					if (words !== null) requests.push(words);
					else {
						// Every client of a host holds the same secret, so an entry without the mark
						// may be the person's or an agent's.
						tasks.push(entry.text);
						unsigned.push(entry.text);
					}
					lastRequestAtIso = new Date(entry.timestamp).toISOString();
				} else if (i < lastUserIdx && isAssistantAnswer(entry)) {
					earlier.push(entry.text);
				}
			}

			const messages = toHostPianolaMessages(logs.slice(lastUserIdx));
			let decisions: PianolaDecisionRecord[] = [];
			try {
				decisions = store.readDecisions();
			} catch {
				decisions = [];
			}
			const before = [...decisions]
				.reverse()
				.find((entry) => entry.agentId === agent.id && entry.tabId === tabId && !!entry.drive);
			const did = madeProgress(messages, before);
			const { exchanges, pastAnswers, chain } = buildExchangesAndPast(
				decisions,
				agent,
				tabId,
				lastRequestAtIso,
				did.progressed
			);
			const proven = provenBefore(chain);

			const isLocal = !runsOverSsh(agent as Parameters<typeof runsOverSsh>[0]) && !!agent.cwd;
			const localCwd = isLocal ? agent.cwd! : null;
			const [repositoryInfo, looked, hooked] = await Promise.all([
				localCwd ? repositoryOf(localCwd) : undefined,
				lookUpTurn(localCwd, reply.text, earlier),
				localCwd ? finalInHooks('git commit', localCwd, {}) : null,
			]);
			if (hooked) {
				looked.shown = [
					...looked.shown,
					{ command: 'git commit', file: hooked.hook.file, content: hooked.hook.content },
				];
			}

			const profile = store.getProfile(agent.cwd ?? '').entry?.profile.trim();
			const observedHigh = classifyTurnEnd(messages)?.risk === 'high';
			const finishedTurn: FinishedTurn = {
				messages,
				requests: requests.slice(-20),
				tasks: tasks.slice(-5),
				unsigned: unsigned.slice(-20),
				earlier: earlier.slice(-60),
				exchanges,
				...(proven ? { provenBefore: proven } : {}),
				instructions: instructionsText,
				...(profile ? { profile } : {}),
				pastAnswers,
				observedHigh,
				looked,
				repository: repositoryInfo,
			};

			let cost: number | undefined;
			const verdict = await decideTurn(
				finishedTurn,
				async (finished, brief) => {
					const reading = await reader(finished, brief);
					if (reading?.cost !== undefined) cost = (cost ?? 0) + reading.cost;
					return reading;
				},
				(text) => lookUp(localCwd, text)
			);
			if (disposed || !on || options.isTabBusy(agentId, tabId)) return;
			const latestCovered = coveringScopeFor(agentId);
			if (!latestCovered) {
				clearPendingUnread(key);
				return;
			}

			// Re-verify instructions did not change while the model was reading.
			let latestInstructions: string;
			try {
				latestInstructions = instructionsFor(
					readInstructionsFromDir(paths.userDataDir),
					agentId,
					latestCovered.owners
				);
			} catch (error) {
				logger.warn(`Could not re-read Pianola instructions: ${errorText(error)}`, LOG_CONTEXT);
				return;
			}
			if (latestInstructions !== instructionsText) {
				logger.info(
					'Instructions changed while host Pianola was reading; discarding verdict',
					LOG_CONTEXT,
					{
						agentId,
						tabId,
					}
				);
				return;
			}

			// Re-verify the tab did not advance while the model was reading.
			const latestTab = repository.getTab(agentId, tabId);
			if (!latestTab) {
				clearPendingUnread(key);
				return;
			}
			const latestLogs = transcriptOf(latestTab);
			if (
				latestLogs.length !== lastEntryCount ||
				latestLogs[latestLogs.length - 1]?.id !== lastEntryId
			) {
				clearPendingUnread(key);
				logger.info('Tab moved on while host Pianola was reading', LOG_CONTEXT, { agentId, tabId });
				return;
			}

			if (verdict.outcome === 'unread') {
				if (now() - reply.timestamp < oldTurnMs) {
					logger.warn(`Turn unread, retrying later: ${verdict.reason}`, LOG_CONTEXT, {
						agentId,
						tabId,
					});
					scheduleUnreadRetry(agentId, tabId, lastEntryId);
					return;
				}
				clearPendingUnread(key);
				recordHostDecision(
					randomUUID(),
					agent,
					tabId,
					reply.id,
					{
						version: 1,
						outcome: 'person',
						stuck: true,
						reason: NOT_READ,
						...did,
					},
					null,
					false
				);
				return;
			}

			clearPendingUnread(key);
			const decisionId = randomUUID();
			const baseDrive = {
				...did,
				...(verdict.read ? { read: true as const } : {}),
				...(cost === undefined ? {} : { cost }),
			};

			if (
				verdict.outcome === 'send' &&
				!isHeldReadOnly(
					repository.getAgent(agentId) ?? agent,
					latestTab,
					readOnly,
					paths.agentConfigsFile
				)
			) {
				logger.info('Turn left to the person: it would not be read-only', LOG_CONTEXT, {
					agentId,
					tabId,
				});
				recordHostDecision(
					decisionId,
					agent,
					tabId,
					reply.id,
					{ version: 1, outcome: 'person', reason: NOT_GUARDED, ...baseDrive },
					null,
					false
				);
				return;
			}

			if (verdict.outcome === 'send') {
				const agentNotes = formatTurnTermsNote(verdict.terms);
				const sent = await turns.send(agentId, tabId, {
					text: verdict.message,
					byPianola: decisionId,
					automated: true,
					expectedLastMessageId: lastEntryId,
					...(agentNotes ? { agentNotes } : {}),
					// Stated, not left to the tab: its chip can change before this turn starts.
					overrides: { readOnly: true },
				});
				if (!sent.ok) {
					logger.warn(`Host Pianola answer was not sent: ${sent.error.message}`, LOG_CONTEXT, {
						agentId,
						tabId,
					});
					recordHostDecision(
						decisionId,
						agent,
						tabId,
						reply.id,
						{
							version: 1,
							outcome: 'person',
							stuck: true,
							reason: sent.error.message,
							...baseDrive,
						},
						null,
						false
					);
					return;
				}
				logger.info(`Turn sent (${verdict.kind})`, LOG_CONTEXT, { agentId, tabId });
				recordHostDecision(
					decisionId,
					agent,
					tabId,
					reply.id,
					{
						version: 1,
						outcome: 'send',
						kind: verdict.kind,
						reason: verdict.reason,
						terms: verdict.terms,
						...baseDrive,
						...(verdict.decided ? { decided: verdict.decided } : {}),
						...(verdict.harm ? { harm: verdict.harm } : {}),
					},
					verdict.message,
					true
				);
				return;
			}

			logger.info(`Turn ${verdict.outcome}: ${verdict.reason}`, LOG_CONTEXT, { agentId, tabId });
			recordHostDecision(
				decisionId,
				agent,
				tabId,
				reply.id,
				{
					version: 1,
					outcome: verdict.outcome,
					reason: verdict.reason,
					...baseDrive,
					...(verdict.outcome === 'done' && verdict.proof ? { proof: verdict.proof } : {}),
					...(verdict.outcome === 'person' && verdict.stop ? { stop: verdict.stop } : {}),
					...(verdict.outcome === 'person' && verdict.stuck ? { stuck: true as const } : {}),
				},
				null,
				false
			);
		} catch (error) {
			logger.warn(`Host Pianola failed on turn: ${errorText(error)}`, LOG_CONTEXT, {
				agentId,
				tabId,
			});
		} finally {
			inFlight.delete(key);
			if (pendingRescan.delete(key) && on && !disposed) {
				setImmediate(() => void turnFinished(agentId, tabId));
			}
		}
	}

	/** Clients read `hostPianolaDrives` off each agent frame, so emit updates when the switch flips. */
	function follow(): void {
		const next = readHostPianola(paths.settingsFile);
		if (next === on) return;
		on = next;
		if (!on) {
			pendingRescan.clear();
			for (const key of [...pendingUnread.keys()]) clearPendingUnread(key);
		}
		logger.info(`Pianola on this host is ${on ? 'on' : 'off'}`, LOG_CONTEXT);
		for (const agent of repository.listAgents()) {
			bus.emit({ type: 'agent.updated', agent });
		}
	}

	function retryWaitingTurns(): void {
		if (!on || disposed) return;
		for (const [key, entry] of [...pendingUnread]) {
			clearPendingUnread(key);
			setImmediate(() => void turnFinished(entry.agentId, entry.tabId));
		}
	}

	function onEvent(event: MaestroEvent): void {
		if (event.type === 'settings.changed') {
			if (event.keys.includes(HOST_PIANOLA_SETTING_KEY)) follow();
			if (event.keys.includes(PIANOLA_READER_SETTING)) retryWaitingTurns();
			return;
		}
		if (event.type !== 'turn' || event.event.kind !== 'outcome' || !on) return;
		const { outcome } = event.event;
		if (outcome !== 'completed' && outcome !== 'completed-with-warning') return;
		const { agentId, tabId } = event;
		clearPendingUnread(`${agentId}\u0000${tabId}`);
		// Let the turn queue settle before checking if the tab is idle.
		setImmediate(() => void turnFinished(agentId, tabId));
	}

	const unsubscribe = bus.subscribe(onEvent, { types: ['settings.changed', 'turn'] });

	return {
		enabled: () => on && !disposed,
		drivesAgent: (agentId: string) => coveringScopeFor(agentId) !== null,
		dispose() {
			disposed = true;
			pendingRescan.clear();
			for (const key of [...pendingUnread.keys()]) clearPendingUnread(key);
			unsubscribe();
		},
	};
}
