/**
 * Pianola on a headless host: a turn that ends here is decided and answered here, with no
 * desktop connected.
 *
 * Off by default (`hostPianolaEnabled` in the host's own settings, `maestro-cli host pianola on`),
 * because each answer starts another turn that nobody may be watching. An agent still has to be
 * covered by an enabled, driving Pianola scope in `<userDataDir>/maestro-pianola-supervisor.json`.
 * While it is on, the host marks every agent it drives (`AgentRecord.hostPianolaDrives`), and a
 * connected desktop leaves those turns alone so the two never answer the same turn.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'crypto';

import { runsOverSsh } from '../../executionTarget';
import { createPianolaFsStore } from '../../pianola/fs-store';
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
} from '../../pianola/turn/decide-turn';
import {
	instructionsFor,
	readPianolaInstructions,
	type PianolaInstructions,
} from '../../pianola/turn/instructions';
import type { PianolaDecisionRecord, PianolaDriveRecord } from '../../pianola/storage';
import type { PianolaMessage } from '../../pianola/types';
import { errorText } from '../../serializeError';
import { typedWordsOf } from '../../typedWords';
import type { AgentRepository } from '../agents/repository';
import type { EventBus } from '../client/event-bus';
import type { MaestroEvent, TurnsApi } from '../client/types';
import { logger } from '../host';
import type { MaestroPaths } from '../paths/resolve';
import { createPromptLoaderFor } from '../prompts/load';
import { readSettingsStore } from '../store/read-stores';
import type { AgentRecord, AITabRecord } from '../store/records';
import { transcriptOf, TURN_CANCELED_NOTE, type LogEntryRecord } from '../store/transcript';
import type { BackgroundTurns } from './background-turns';
import type { RuntimeTurnOptions } from './turns';

const LOG_CONTEXT = '[HostPianola]';
const INSTRUCTIONS_FILENAME = 'maestro-pianola-instructions.json';
const READ_TIMEOUT_MS = 2 * 60_000;
const OUTPUT_TOKENS = 900;
const TURN_FORCE_KILLED_NOTE = 'Process forcefully terminated';
const FALLBACK_SYSTEM_PROMPT =
	'You decide what to do after an AI agent finishes a turn for a user. Return one JSON object matching the requested schema with outcome "send", "done", or "person".';

/** The host's own switch. A desktop does not read it: desktop Pianola follows its own scopes. */
export const HOST_PIANOLA_SETTING_KEY = 'hostPianolaEnabled';

/** Whether the settings in `settingsFile` turn headless host Pianola on. Anything else is off. */
export function readHostPianola(settingsFile: string): boolean {
	const read = readSettingsStore(settingsFile);
	return read.status === 'ok' && read.data[HOST_PIANOLA_SETTING_KEY] === true;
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

function toPianolaMessages(logs: readonly LogEntryRecord[]): PianolaMessage[] {
	const out: PianolaMessage[] = [];
	for (const entry of logs) {
		if (entry.source === 'user') {
			out.push({
				id: entry.id,
				role: 'user',
				source: 'user',
				content: entry.text,
				timestamp: new Date(entry.timestamp).toISOString(),
			});
		} else if (entry.source === 'ai' || entry.source === 'stdout') {
			out.push({
				id: entry.id,
				role: 'assistant',
				source: entry.source,
				content: entry.text,
				timestamp: new Date(entry.timestamp).toISOString(),
			});
		}
	}
	return out;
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

export interface RuntimePianolaDeps {
	/** Test seam: replace the turn reader call. */
	readTurn?: TurnReader;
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

export function createRuntimePianola(options: RuntimePianolaOptions): RuntimePianola {
	const { paths, repository, bus, turns, background, deps } = options;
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

	function coveringScopeFor(agentId: string): {
		scope: PianolaScopeCandidate;
		owners: Map<string, PianolaScopeOwner>;
	} | null {
		if (!on || disposed) return null;
		const agents = repository.listAgents();
		const owners = ownersFromAgents(agents);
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

	async function askViaBackgroundCli(
		choice: Extract<PianolaReaderChoice, { mode: 'cli' }>,
		system: string,
		user: string
	): Promise<string | null> {
		if (!background) return null;
		const agent = await background.resolveAgent(choice.provider);
		if (!agent) return null;
		const runner = background.consultRunner();
		const workspace = await fs.promises.mkdtemp(
			path.join(os.tmpdir(), 'maestro-host-pianola-turn-')
		);
		const processId = `host-pianola-read-${randomUUID()}`;
		const prompt = `${user}\n\nReturn ONLY one JSON object matching this schema:\n${JSON.stringify(TURN_READING_SCHEMA)}`;
		const args = [...(agent.args ?? [])];
		if (choice.model && agent.modelArgs) {
			args.push(...agent.modelArgs(choice.model));
		}
		try {
			return await new Promise<string | null>((resolve) => {
				let settled = false;
				const finish = (value: string | null): void => {
					if (settled) return;
					settled = true;
					clearTimeout(timer);
					resolve(value);
				};
				const timer = setTimeout(() => {
					runner.stop(processId);
					finish(null);
				}, READ_TIMEOUT_MS);
				timer.unref?.();
				void runner
					.start(
						{
							processId,
							providerId: choice.provider,
							agent,
							cwd: workspace,
							args,
							prompt,
							appendSystemPrompt: system,
							debugLabel: 'host-pianola-reader',
						},
						{
							onActivity: () => {},
							onSessionId: () => {},
							onEnd: ({ exitCode, readText }) => {
								finish(exitCode === 0 ? readText() : null);
							},
						}
					)
					.then((started) => {
						if (!started.success) finish(null);
					})
					.catch(() => finish(null));
			});
		} finally {
			await fs.promises.rm(workspace, { recursive: true, force: true }).catch(() => undefined);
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
		try {
			const content =
				choice.mode === 'local'
					? (
							await askLocalEndpoint(
								choice.endpoint,
								choice.model,
								{ system, user, schema: TURN_READING_SCHEMA, output: OUTPUT_TOKENS },
								READ_TIMEOUT_MS
							)
						).content
					: await askViaBackgroundCli(choice, system, user);
			if (!content) return null;
			return parseTurnReading(content);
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
		agent: AgentRecord,
		tabId: string,
		lastRequestAtIso: string
	): { exchanges: DriveExchange[]; pastAnswers: PastAnswer[] } {
		let decisions: PianolaDecisionRecord[] = [];
		try {
			decisions = store.readDecisions();
		} catch {
			return { exchanges: [], pastAnswers: [] };
		}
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
							progressed: chain[index + 1]?.drive?.progressed ?? true,
							...(entry.drive.stopped ? { stopped: entry.drive.stopped } : {}),
						},
					]
				: []
		);
		const pastAnswers: PastAnswer[] = decisions
			.flatMap((entry): PastAnswer[] => {
				if (entry.dryRun || entry.projectPath !== agent.cwd) return [];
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
		return { exchanges, pastAnswers };
	}

	function recordHostDecision(
		agent: AgentRecord,
		tabId: string,
		messageId: string,
		drive: PianolaDriveRecord,
		answer: string | null,
		dispatched: boolean
	): void {
		const record: PianolaDecisionRecord = {
			id: randomUUID(),
			timestamp: new Date().toISOString(),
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

	async function turnFinished(agentId: string, tabId: string): Promise<void> {
		if (!on || disposed) return;
		const key = `${agentId}\u0000${tabId}`;
		if (inFlight.has(key)) return;
		inFlight.add(key);
		try {
			if (options.isTabBusy(agentId, tabId)) return;
			const covered = coveringScopeFor(agentId);
			if (!covered) return;
			const agent = repository.getAgent(agentId);
			const tab = repository.getTab(agentId, tabId);
			if (!agent || !tab || !tabEligible(agent, tab)) return;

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
			const earlier: string[] = [];
			let lastRequestAtIso = '';
			for (let i = 0; i <= lastUserIdx; i++) {
				const entry = logs[i] as LogEntryRecord & { typed?: true | string; byPianola?: string };
				if (entry.source === 'user' && entry.text.trim()) {
					if (entry.byPianola && i > 0) continue;
					const words = typedWordsOf({ text: entry.text, typed: entry.typed });
					if (words !== null) requests.push(words);
					else tasks.push(entry.text);
					lastRequestAtIso = new Date(entry.timestamp).toISOString();
				} else if (i < lastUserIdx && isAssistantAnswer(entry)) {
					earlier.push(entry.text);
				}
			}
			const { exchanges, pastAnswers } = buildExchangesAndPast(agent, tabId, lastRequestAtIso);
			const profile = store.getProfile(agent.cwd).entry?.profile.trim();
			const finishedTurn: FinishedTurn = {
				messages: toPianolaMessages(logs.slice(lastUserIdx)),
				requests: requests.slice(-20),
				tasks: tasks.slice(-5),
				earlier: earlier.slice(-60),
				exchanges,
				instructions: instructionsText,
				...(profile ? { profile } : {}),
				pastAnswers,
				observedHigh: false,
			};

			const verdict = await decideTurn(finishedTurn, reader);
			if (disposed || !on || options.isTabBusy(agentId, tabId)) return;
			if (!coveringScopeFor(agentId)) return;

			// Re-verify the tab did not advance while the model was reading.
			const latestTab = repository.getTab(agentId, tabId);
			if (!latestTab) return;
			const latestLogs = transcriptOf(latestTab);
			if (
				latestLogs.length !== lastEntryCount ||
				latestLogs[latestLogs.length - 1]?.id !== lastEntryId
			) {
				logger.info('Tab moved on while host Pianola was reading', LOG_CONTEXT, { agentId, tabId });
				return;
			}

			if (verdict.outcome === 'unread') {
				logger.warn(`Turn unread: ${verdict.reason}`, LOG_CONTEXT, { agentId, tabId });
				return;
			}

			if (verdict.outcome === 'send') {
				const sent = await turns.send(agentId, tabId, {
					text: verdict.message,
					...(readOnly ? { overrides: { readOnly: true } } : {}),
				});
				if (!sent.ok) {
					logger.warn(`Host Pianola answer was not sent: ${sent.error.message}`, LOG_CONTEXT, {
						agentId,
						tabId,
					});
					recordHostDecision(
						agent,
						tabId,
						reply.id,
						{
							version: 1,
							outcome: 'person',
							stuck: true,
							reason: sent.error.message,
							...(verdict.read ? { read: true as const } : {}),
						},
						null,
						false
					);
					return;
				}
				logger.info(`Turn sent (${verdict.kind})`, LOG_CONTEXT, { agentId, tabId });
				recordHostDecision(
					agent,
					tabId,
					reply.id,
					{
						version: 1,
						outcome: 'send',
						kind: verdict.kind,
						reason: verdict.reason,
						progressed: true,
						...(verdict.read ? { read: true as const } : {}),
						...(verdict.decided ? { decided: verdict.decided } : {}),
					},
					verdict.message,
					true
				);
				return;
			}

			logger.info(`Turn ${verdict.outcome}: ${verdict.reason}`, LOG_CONTEXT, { agentId, tabId });
			recordHostDecision(
				agent,
				tabId,
				reply.id,
				{
					version: 1,
					outcome: verdict.outcome,
					reason: verdict.reason,
					...(verdict.read ? { read: true as const } : {}),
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
		}
	}

	/** Clients read `hostPianolaDrives` off each agent frame, so emit updates when the switch flips. */
	function follow(): void {
		const next = readHostPianola(paths.settingsFile);
		if (next === on) return;
		on = next;
		logger.info(`Pianola on this host is ${on ? 'on' : 'off'}`, LOG_CONTEXT);
		for (const agent of repository.listAgents()) {
			bus.emit({ type: 'agent.updated', agent });
		}
	}

	function onEvent(event: MaestroEvent): void {
		if (event.type === 'settings.changed') {
			if (event.keys.includes(HOST_PIANOLA_SETTING_KEY)) follow();
			return;
		}
		if (event.type !== 'turn' || event.event.kind !== 'outcome' || !on) return;
		const { outcome } = event.event;
		if (outcome !== 'completed' && outcome !== 'completed-with-warning') return;
		const { agentId, tabId } = event;
		// Let the turn queue settle before checking if the tab is idle.
		setImmediate(() => void turnFinished(agentId, tabId));
	}

	const unsubscribe = bus.subscribe(onEvent, { types: ['settings.changed', 'turn'] });

	return {
		enabled: () => on && !disposed,
		drivesAgent: (agentId: string) => coveringScopeFor(agentId) !== null,
		dispose() {
			disposed = true;
			unsubscribe();
		},
	};
}
