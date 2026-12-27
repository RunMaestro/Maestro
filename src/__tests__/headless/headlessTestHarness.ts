import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CAPTURED_RECORDINGS } from '../main/process-manager/recordings/captured';
import {
	FAKE_AGENT_PATH,
	fakeTurnFromRecording,
	writeFakeTurn,
} from '../shared/maestro-lib/run/fakeAgent';
import {
	createFakeGroupChatProvider,
	type FakeGroupChatProvider,
} from '../shared/maestro-lib/run/fakeGroupChatProvider';
import { DEFAULT_TAB_DEFAULTS } from '../../shared/maestro-lib/agents/rules';
import type { ClientResult } from '../../shared/maestro-lib/client/types';
import { runAgentTurn } from '../../shared/maestro-lib/turns/run-agent-turn';
import {
	createMaestroRuntime,
	type MaestroRuntime,
	type RuntimeDeps,
} from '../../shared/maestro-lib/runtime';
import type { WatchDirectory } from '../../shared/maestro-lib/runtime/settings-watch';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const HEADLESS_T0 = Date.parse('2026-10-04T12:00:00Z');
export const DEFAULT_BUNDLED_PROMPTS = path.resolve(__dirname, '../../shared/prompts');
export const ROOT_BUNDLED_PROMPTS = path.resolve(__dirname, '../../prompts');

/** What the fake provider answers a consult or a group chat turn with. */
export const BACKGROUND_ANSWER = 'The fake answer.';

export function unwrapClientResult<T>(result: ClientResult<T>): T {
	if (!result.ok) throw new Error(`expected ok, got ${result.error.code}: ${result.error.message}`);
	return result.value;
}

export interface HeadlessHarnessOptions {
	prefix: string;
	bundledPromptsDir?: string;
	recordings?: Partial<Record<string, keyof typeof CAPTURED_RECORDINGS>>;
	createPlaybooksDir?: boolean;
}

export interface SeedAgentOptions {
	id?: string;
	name?: string;
	tabIds?: string[];
	extra?: Record<string, unknown>;
}

export function createHeadlessHarness(options: HeadlessHarnessOptions) {
	const bundledPromptsDir = options.bundledPromptsDir ?? DEFAULT_BUNDLED_PROMPTS;
	const recordingSpec: Partial<Record<string, keyof typeof CAPTURED_RECORDINGS>> =
		options.recordings ?? { 'claude-code': 'captured-claude-code-normal' };

	let dir = '';
	let work = '';
	let recordings: Record<string, string> = {};
	let backgroundProvider: FakeGroupChatProvider;

	const watchDirectory: WatchDirectory = () => ({ close: () => undefined });

	const fakeProvider: RuntimeDeps['turns']['runAgentTurn'] = (turn, turnOptions) => {
		return runAgentTurn(
			{
				...turn,
				launch: {
					...turn.launch,
					command: process.execPath,
					args: [FAKE_AGENT_PATH, ...turn.launch.args],
					sessionCustomEnvVars: {
						...turn.launch.sessionCustomEnvVars,
						FAKE_AGENT_RECORDING: recordings[turn.provider.id],
					},
				},
			},
			{ ...turnOptions, stopGraceMs: 200 }
		);
	};

	function deps(): Partial<RuntimeDeps> {
		let id = 0;
		let now = 1_000;
		return {
			pid: 100,
			now: () => HEADLESS_T0,
			bootTime: () => HEADLESS_T0 - 3_600_000,
			isPidAlive: (pid) => pid === 100,
			hostname: () => 'testhost',
			rules: { newId: () => `id-${++id}`, now: () => ++now, random: () => 0 },
			checkCwd: () => null,
			readTabDefaults: async () => DEFAULT_TAB_DEFAULTS,
			watchDirectory,
			probeBinary: async () => ({ exists: true, path: '/fake/bin/claude' }),
			turns: { runAgentTurn: fakeProvider },
			// Consults and group chat turns start through a seam of their own. Left out, they launch the
			// probe's `/fake/bin/claude` for real, which on Windows starts PowerShell for each one.
			background: { runTurn: backgroundProvider.runTurn },
		};
	}

	function setup(): void {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), `${options.prefix}-`));
		work = fs.mkdtempSync(path.join(os.tmpdir(), `${options.prefix}-work-`));
		recordings = {};
		backgroundProvider = createFakeGroupChatProvider(work, () => ({ text: BACKGROUND_ANSWER }));
		for (const [providerId, recordingKey] of Object.entries(recordingSpec)) {
			if (!recordingKey) continue;
			recordings[providerId] = writeFakeTurn(
				work,
				fakeTurnFromRecording(CAPTURED_RECORDINGS[recordingKey])
			);
		}
		if (options.createPlaybooksDir) {
			fs.mkdirSync(path.join(work, '.maestro', 'playbooks'), { recursive: true });
		}
	}

	function cleanup(): void {
		fs.rmSync(dir, { recursive: true, force: true });
		fs.rmSync(work, { recursive: true, force: true });
	}

	function seedAgent(agentOptions: SeedAgentOptions = {}) {
		const id = agentOptions.id ?? 'a1';
		const name = agentOptions.name ?? 'TestAgent';
		const tabIds = agentOptions.tabIds ?? ['t1'];
		return {
			id,
			name,
			toolType: 'claude-code',
			cwd: work,
			projectRoot: work,
			aiTabs: tabIds.map((tabId) => ({ id: tabId, agentSessionId: null, name: null, logs: [] })),
			activeTabId: tabIds[0],
			unifiedTabOrder: tabIds.map((tabId) => ({ type: 'ai', id: tabId })),
			...agentOptions.extra,
		};
	}

	async function startRuntime(sessions: unknown[] = []): Promise<MaestroRuntime> {
		const activeId =
			Array.isArray(sessions) && sessions.length > 0 ? (sessions[0] as { id?: string }).id : 'a1';
		fs.writeFileSync(
			path.join(dir, 'maestro-sessions.json'),
			JSON.stringify({ sessions, activeSessionId: activeId ?? 'a1' }, null, '\t')
		);
		const started = await createMaestroRuntime({
			dataDir: dir,
			mode: 'tui',
			deps: deps(),
			turns: { bundledPromptsDir },
		});
		if (!started.ok) throw new Error(`refused: ${started.refusal.message}`);
		return started.runtime;
	}

	/** Start a runtime on the data directory as the last one left it, without reseeding sessions. */
	async function reopenRuntime(): Promise<MaestroRuntime> {
		const started = await createMaestroRuntime({
			dataDir: dir,
			mode: 'tui',
			deps: deps(),
			turns: { bundledPromptsDir },
		});
		if (!started.ok) throw new Error(`refused: ${started.refusal.message}`);
		return started.runtime;
	}

	function readStoredSessions(): { sessions: any[]; activeSessionId?: string } {
		return JSON.parse(fs.readFileSync(path.join(dir, 'maestro-sessions.json'), 'utf8'));
	}

	return {
		get dir() {
			return dir;
		},
		get work() {
			return work;
		},
		get recordings() {
			return recordings;
		},
		setup,
		cleanup,
		deps,
		seedAgent,
		startRuntime,
		reopenRuntime,
		readStoredSessions,
	};
}

export function watchTab(runtime: MaestroRuntime, agentId: string, tabId: string) {
	const events: any[] = [];
	const waiting: Array<{ resolve: () => void }> = [];
	runtime.turns.subscribe(agentId, tabId, (event) => {
		events.push(event);
		if (event.kind === 'outcome') {
			for (const waiter of waiting.splice(0)) waiter.resolve();
		}
	});
	return {
		events,
		kinds: () => events.map((event) => event.kind),
		outcomes: () => events.flatMap((event) => (event.kind === 'outcome' ? [event.outcome] : [])),
		outcome: (ms = 8_000) =>
			new Promise<void>((resolve, reject) => {
				if (events.some((e) => e.kind === 'outcome')) return resolve();
				const timer = setTimeout(
					() => reject(new Error(`no outcome; saw ${events.map((e) => e.kind)}`)),
					ms
				);
				waiting.push({
					resolve: () => {
						clearTimeout(timer);
						resolve();
					},
				});
			}),
	};
}
