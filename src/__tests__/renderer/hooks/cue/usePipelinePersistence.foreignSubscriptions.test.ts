/**
 * A cue.yaml whose subscriptions belong to an agent on ANOTHER install must
 * survive every pipeline-editor save on this install, byte-for-byte when the
 * editor has nothing of its own there, and with its prompt files intact.
 *
 * Real case: a synced repo is an agent on two Macs. Its cue.yaml held 38
 * subscriptions for the other Mac's agent. A pipeline-editor save on this Mac
 * (for an unrelated project) deleted the file and every prompt file, because
 * the root sat in the editor's persisted `writtenRoots` with no local pipeline
 * left in it; another save rewrote the file with only this Mac's subscription.
 *
 * End to end, no mocks in between: the real save hook and the real YAML
 * emitter, with `cueService` routed into the real main-process IPC handlers
 * over a temp directory.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import type {
	CuePipeline,
	CuePipelineState,
	PipelineNode,
	CuePipelineSessionInfo as SessionInfo,
} from '../../../../shared/cue-pipeline-types';
import { DEFAULT_CUE_SETTINGS } from '../../../../shared/cue';

// ─── Main-process side: real handlers, captured from ipcMain ────────────────

const ipcHandlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
	ipcMain: {
		handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => {
			ipcHandlers.set(channel, handler);
		},
	},
	app: { getPath: () => os.tmpdir() },
}));

vi.mock('../../../../main/utils/ipcHandler', () => ({
	createHandlerOpts:
		(context: string, defaultLogSuccess = true) =>
		(operation: string, logSuccess = defaultLogSuccess) => ({ context, operation, logSuccess }),
	withIpcErrorLogging:
		(_opts: unknown, handler: (...args: unknown[]) => unknown) =>
		(_event: unknown, ...args: unknown[]) =>
			handler(...args),
}));

vi.mock('../../../../main/utils/sentry', () => ({ captureException: vi.fn() }));

/** The agents this install knows. The foreign owner is never in it. */
let storedSessions: Array<{ id: string; name: string; projectRoot: string; cwd: string }> = [];
vi.mock('../../../../main/stores', () => ({
	getSessionsStore: () => ({ get: () => storedSessions }),
	getLiveSessions: () => storedSessions,
	// No SSH remotes: every project root is a local path.
	getSettingsStore: () => ({ get: () => [] }),
}));

/** Cue's Encore flag reads here; unset means the default (on). */
const settingsStore = { get: () => undefined };

// ─── Renderer side: cueService routed into the handlers above ───────────────

function invoke<T>(channel: string, payload: unknown): Promise<T> {
	const handler = ipcHandlers.get(channel);
	if (!handler) throw new Error(`no handler for ${channel}`);
	return Promise.resolve(handler({}, payload) as T);
}

vi.mock('../../../../renderer/services/cue', () => ({
	cueService: {
		writeYaml: (
			projectRoot: string,
			content: string,
			promptFiles?: Record<string, string>,
			sessionId?: string,
			options?: { preserveForeign?: boolean }
		) =>
			invoke('cue:writeYaml', {
				projectRoot,
				content,
				promptFiles,
				sessionId,
				preserveForeign: options?.preserveForeign,
			}),
		readYaml: (projectRoot: string) => invoke('cue:readYaml', { projectRoot }),
		deleteYaml: (projectRoot: string, sessionId?: string) =>
			invoke('cue:deleteYaml', { projectRoot, sessionId }),
		refreshSession: vi.fn(async () => undefined),
		getGraphData: vi.fn(async () => []),
	},
}));

vi.mock('../../../../renderer/utils/sentry', () => ({ captureException: vi.fn() }));

const mockNotifyToast = vi.fn();
vi.mock('../../../../renderer/stores/notificationStore', () => ({
	notifyToast: (...args: unknown[]) => mockNotifyToast(...args),
}));

import { registerCueHandlers } from '../../../../main/ipc/handlers/cue';
import { cueService } from '../../../../renderer/services/cue';
import { usePipelinePersistence } from '../../../../renderer/hooks/cue/usePipelinePersistence';
import type { UsePipelinePersistenceParams } from '../../../../renderer/hooks/cue/usePipelinePersistence';
import { __resetPendingEditsRegistryForTests } from '../../../../renderer/hooks/cue/pendingEditsRegistry';

// ─── Fixture ────────────────────────────────────────────────────────────────

const FOREIGN_AGENT = 'db0fc93f-0fa3-4442-bf7b-9c916bd27e50';
const LOCAL_A = { id: 'local-agent-a', name: 'Substrate Local' };
const LOCAL_B = { id: 'local-agent-b', name: 'Other Project' };

/**
 * Hand-formatted the way a human or the other install left it: comments,
 * double quotes and key order that `yaml.dump` would never reproduce. Any
 * rewrite of this file, even a semantically identical one, changes its bytes.
 */
const FOREIGN_YAML = `# Substrate pipelines. These run on PedTome only.
subscriptions:
  - name: "Email Ingest"
    event: time.heartbeat
    agent_id: ${FOREIGN_AGENT}
    pipeline_name: "Substrate Ingest"
    interval_minutes: 720
    prompt_file: .maestro/prompts/email-ingest.md   # the ingest brief
  - name: "Substrate Ingest-chain-1"
    event: agent.completed
    agent_id: ${FOREIGN_AGENT}
    pipeline_name: "Substrate Ingest"
    source_session: "📜 Substrate PedTome"
    source_session_ids: ${FOREIGN_AGENT}
    prompt_file: .maestro/prompts/ingest/triage.md
    output_prompt_file: .maestro/prompts/ingest/triage-output.md
settings:
  max_concurrent: 2
`;

const FOREIGN_PROMPTS: Record<string, string> = {
	'.maestro/prompts/email-ingest.md': 'Read new mail and file it.\n',
	'.maestro/prompts/ingest/triage.md': 'Triage {{CUE_SOURCE_OUTPUT}}\n',
	'.maestro/prompts/ingest/triage-output.md': 'Summarize the triage.\n',
};

let tmp = '';
let rootA = '';
let rootB = '';

function writeFixture(root: string, yamlText: string, prompts: Record<string, string>) {
	fs.mkdirSync(path.join(root, '.maestro'), { recursive: true });
	fs.writeFileSync(path.join(root, '.maestro/cue.yaml'), yamlText, 'utf-8');
	for (const [rel, body] of Object.entries(prompts)) {
		fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
		fs.writeFileSync(path.join(root, rel), body, 'utf-8');
	}
}

function readCueYaml(root: string): string | null {
	const file = path.join(root, '.maestro/cue.yaml');
	return fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : null;
}

/** Every file under `.maestro/prompts/`, keyed by project-relative path. */
function readPrompts(root: string): Record<string, string> {
	const out: Record<string, string> = {};
	const base = path.join(root, '.maestro/prompts');
	const walk = (dir: string) => {
		if (!fs.existsSync(dir)) return;
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const abs = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(abs);
			else out[path.relative(root, abs).split(path.sep).join('/')] = fs.readFileSync(abs, 'utf-8');
		}
	};
	walk(base);
	return out;
}

function foreignSubsOnDisk(root: string): unknown[] {
	const doc = yaml.load(readCueYaml(root) ?? '') as { subscriptions?: unknown[] } | undefined;
	return (doc?.subscriptions ?? []).filter(
		(s) => (s as { agent_id?: string }).agent_id === FOREIGN_AGENT
	);
}

const ORIGINAL_FOREIGN_SUBS = (yaml.load(FOREIGN_YAML) as { subscriptions: unknown[] })
	.subscriptions;

// ─── Editor harness ─────────────────────────────────────────────────────────

function heartbeatPipeline(name: string, agent: { id: string; name: string }, prompt: string) {
	const trigger: PipelineNode = {
		id: `${name}-trigger`,
		type: 'trigger',
		position: { x: 0, y: 0 },
		data: { eventType: 'app.startup', label: 'Startup', config: {} },
	};
	const agentNode: PipelineNode = {
		id: `${name}-agent`,
		type: 'agent',
		position: { x: 200, y: 0 },
		data: {
			sessionId: agent.id,
			sessionName: agent.name,
			toolType: 'claude-code',
			inputPrompt: prompt,
		},
	};
	const pipeline: CuePipeline = {
		id: `pipeline-${name}`,
		name,
		color: '#06b6d4',
		nodes: [trigger, agentNode],
		edges: [{ id: `${name}-e`, source: trigger.id, target: agentNode.id, mode: 'pass' }],
	};
	return pipeline;
}

/** Save the editor with `pipelines` on screen, as if `previousRoots` were the
 *  roots the last save (or the persisted layout) recorded. */
async function saveEditor(pipelines: CuePipeline[], previousRoots: string[]) {
	const sessions: SessionInfo[] = [
		{ id: LOCAL_A.id, name: LOCAL_A.name, toolType: 'claude-code', projectRoot: rootA },
		{ id: LOCAL_B.id, name: LOCAL_B.name, toolType: 'claude-code', projectRoot: rootB },
	];
	let pipelineState: CuePipelineState = { pipelines, selectedPipelineId: null };
	const pipelinesRef = { current: pipelines };
	const lastWrittenRootsRef = { current: new Set(previousRoots) };
	const params: UsePipelinePersistenceParams = {
		state: {
			pipelineState,
			pipelinesRef,
			savedStateRef: { current: '' },
			lastWrittenRootsRef,
		},
		deps: { sessions, cueSettings: { ...DEFAULT_CUE_SETTINGS }, settingsLoaded: true },
		actions: {
			setPipelineState: (u) => {
				pipelineState = typeof u === 'function' ? u(pipelineState) : u;
				pipelinesRef.current = pipelineState.pipelines;
			},
			setIsDirty: () => {},
			persistLayout: () => {},
		},
	};
	const { result, unmount } = renderHook(() => usePipelinePersistence(params));
	await act(async () => {
		await result.current.handleSave();
	});
	const outcome = {
		saveStatus: result.current.saveStatus,
		validationErrors: result.current.validationErrors,
		writtenRoots: [...lastWrittenRootsRef.current],
	};
	unmount();
	return outcome;
}

function errorToasts() {
	return mockNotifyToast.mock.calls.filter(
		([opts]) => (opts as { type?: string }).type === 'error'
	);
}

// ─── Tests ──────────────────────────────────────────────────────────────────

describe('pipeline editor save keeps subscriptions owned by another install', () => {
	beforeEach(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cue-foreign-subs-'));
		rootA = path.join(tmp, 'Substrate');
		rootB = path.join(tmp, 'Other');
		fs.mkdirSync(rootA, { recursive: true });
		fs.mkdirSync(rootB, { recursive: true });
		storedSessions = [
			{ ...LOCAL_A, projectRoot: rootA, cwd: rootA },
			{ ...LOCAL_B, projectRoot: rootB, cwd: rootB },
		];
		ipcHandlers.clear();
		registerCueHandlers({ getCueEngine: () => null, settingsStore });
		mockNotifyToast.mockClear();
		__resetPendingEditsRegistryForTests();
	});

	afterEach(() => {
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	it('a save for a DIFFERENT project leaves a foreign-only cue.yaml and its prompts byte-for-byte', async () => {
		writeFixture(rootA, FOREIGN_YAML, FOREIGN_PROMPTS);

		// rootA is still in the recorded write roots (the real trigger: an
		// earlier save or a persisted layout), but no pipeline on screen is in it.
		const outcome = await saveEditor(
			[heartbeatPipeline('Other Pipeline', LOCAL_B, 'Do the other thing')],
			[rootA, rootB]
		);

		expect(outcome.saveStatus).toBe('success');
		expect(errorToasts()).toEqual([]);
		expect(readCueYaml(rootA)).toBe(FOREIGN_YAML);
		expect(readPrompts(rootA)).toEqual(FOREIGN_PROMPTS);
		// The other project's save still happened.
		expect(readCueYaml(rootB)).toContain('Other Pipeline');
		// The kept root is not re-recorded, so later saves stop visiting it.
		expect(outcome.writtenRoots).not.toContain(rootA);
	});

	it('a save that clears the editor entirely still leaves the foreign-only root alone', async () => {
		writeFixture(rootA, FOREIGN_YAML, FOREIGN_PROMPTS);

		const outcome = await saveEditor([], [rootA]);

		expect(errorToasts()).toEqual([]);
		expect(outcome.saveStatus).not.toBe('error');
		expect(readCueYaml(rootA)).toBe(FOREIGN_YAML);
		expect(readPrompts(rootA)).toEqual(FOREIGN_PROMPTS);
	});

	it('a save for THAT project keeps every foreign subscription and prompt, then removing the local pipeline restores them alone', async () => {
		writeFixture(rootA, FOREIGN_YAML, FOREIGN_PROMPTS);

		// Add a local pipeline in the same project.
		const first = await saveEditor(
			[heartbeatPipeline('Local Pipeline', LOCAL_A, 'Local work')],
			[rootA]
		);
		expect(first.saveStatus).toBe('success');
		expect(errorToasts()).toEqual([]);

		const doc = yaml.load(readCueYaml(rootA) ?? '') as {
			subscriptions: Array<Record<string, unknown>>;
		};
		const localSubs = doc.subscriptions.filter((s) => s.agent_id === LOCAL_A.id);
		expect(localSubs.length).toBeGreaterThan(0);
		// Never re-stamped onto the local agent, never altered.
		expect(foreignSubsOnDisk(rootA)).toEqual(ORIGINAL_FOREIGN_SUBS);
		const promptsAfterAdd = readPrompts(rootA);
		for (const [rel, body] of Object.entries(FOREIGN_PROMPTS)) {
			expect(promptsAfterAdd[rel]).toBe(body);
		}
		const localPromptFiles = Object.keys(promptsAfterAdd).filter(
			(rel) => !(rel in FOREIGN_PROMPTS)
		);
		expect(localPromptFiles.length).toBeGreaterThan(0);

		// Delete the local pipeline: the file stays, holding only the foreign
		// subscriptions; the local prompt is pruned, the foreign ones are not.
		mockNotifyToast.mockClear();
		const second = await saveEditor([], first.writtenRoots);
		expect(errorToasts()).toEqual([]);
		expect(second.saveStatus).not.toBe('error');
		expect(readCueYaml(rootA)).not.toBeNull();
		expect(foreignSubsOnDisk(rootA)).toEqual(ORIGINAL_FOREIGN_SUBS);
		const remaining = yaml.load(readCueYaml(rootA) ?? '') as {
			subscriptions: unknown[];
			settings?: Record<string, unknown>;
		};
		expect(remaining.subscriptions).toHaveLength(ORIGINAL_FOREIGN_SUBS.length);
		expect(remaining.settings).toEqual({ max_concurrent: 2 });
		expect(readPrompts(rootA)).toEqual(FOREIGN_PROMPTS);
	});

	it('a mixed file: editing the local subscriptions keeps the foreign ones intact', async () => {
		writeFixture(rootA, FOREIGN_YAML, FOREIGN_PROMPTS);
		// Put a local pipeline beside the foreign subscriptions, as a scheduled
		// task or an earlier save on this install would.
		await saveEditor([heartbeatPipeline('Local Pipeline', LOCAL_A, 'Version one')], [rootA]);

		// The user edits the local pipeline's prompt and saves again.
		mockNotifyToast.mockClear();
		const outcome = await saveEditor(
			[heartbeatPipeline('Local Pipeline', LOCAL_A, 'Version two')],
			[rootA]
		);

		expect(outcome.saveStatus).toBe('success');
		expect(errorToasts()).toEqual([]);
		expect(foreignSubsOnDisk(rootA)).toEqual(ORIGINAL_FOREIGN_SUBS);
		const prompts = readPrompts(rootA);
		for (const [rel, body] of Object.entries(FOREIGN_PROMPTS)) {
			expect(prompts[rel]).toBe(body);
		}
		expect(Object.values(prompts).some((body) => body.includes('Version two'))).toBe(true);
		expect(Object.values(prompts).some((body) => body.includes('Version one'))).toBe(false);
	});

	it('the raw YAML editor (preserveForeign: false) writes exactly what the user typed', async () => {
		writeFixture(rootA, FOREIGN_YAML, FOREIGN_PROMPTS);
		const typed = 'subscriptions: []\n';

		const result = await cueService.writeYaml(rootA, typed, undefined, undefined, {
			preserveForeign: false,
		});

		expect(result.content).toBe(typed);
		expect(readCueYaml(rootA)).toBe(typed);
	});

	it('"Remove Cue configuration" on a foreign-only root keeps the file and reports why', async () => {
		writeFixture(rootA, FOREIGN_YAML, FOREIGN_PROMPTS);

		const result = await cueService.deleteYaml(rootA);

		expect(result).toEqual({ deleted: false, preservedForeign: ORIGINAL_FOREIGN_SUBS.length });
		expect(readCueYaml(rootA)).toBe(FOREIGN_YAML);
		expect(readPrompts(rootA)).toEqual(FOREIGN_PROMPTS);
	});

	it('a cue.yaml with nothing foreign is still deleted with its prompts, as before', async () => {
		const localOnly = FOREIGN_YAML.split(FOREIGN_AGENT).join(LOCAL_A.id);
		writeFixture(rootA, localOnly, FOREIGN_PROMPTS);

		const result = await cueService.deleteYaml(rootA);

		expect(result).toEqual({ deleted: true, preservedForeign: 0 });
		expect(readCueYaml(rootA)).toBeNull();
		expect(readPrompts(rootA)).toEqual({});
	});
});
