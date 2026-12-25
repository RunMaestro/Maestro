/**
 * A message's Delete on a headless host: the turn leaves the agent's Claude transcript on this
 * machine first, then the tab, and the tab names what left for every client. A provider session
 * this host cannot edit is refused with nothing changed.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeClaudeProjectPath } from '../../../pathUtils';
import type { MaestroPaths } from '../../paths/resolve';
import type { AgentRecord, AITabRecord } from '../../store/records';
import { createRuntimeMessageDelete } from '../message-delete';

const CWD = '/work/project';
const SESSION = 'sess-1';

let home: string;

beforeEach(() => {
	home = fs.mkdtempSync(path.join(os.tmpdir(), 'maestro-msg-delete-'));
});

afterEach(() => {
	fs.rmSync(home, { recursive: true, force: true });
});

function transcriptFile(): string {
	return path.join(home, '.claude', 'projects', encodeClaudeProjectPath(CWD), `${SESSION}.jsonl`);
}

function writeTranscript(lines: object[]): void {
	fs.mkdirSync(path.dirname(transcriptFile()), { recursive: true });
	fs.writeFileSync(transcriptFile(), lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}

function setup(agent: Partial<AgentRecord> = {}, tab: Partial<AITabRecord> = {}) {
	const tabRecord: AITabRecord = {
		id: 't1',
		agentSessionId: SESSION,
		logs: [
			{ id: 'm1', source: 'user', text: 'first', timestamp: 1 },
			{ id: 'r1', source: 'ai', text: 'answer one', timestamp: 2 },
			{ id: 'm2', source: 'user', text: 'second', timestamp: 3 },
			{ id: 'r2', source: 'ai', text: 'answer two', timestamp: 4 },
		],
		...tab,
	};
	const record: AgentRecord = {
		id: 'a1',
		name: 'Archer',
		toolType: 'claude-code',
		cwd: CWD,
		aiTabs: [tabRecord],
		...agent,
	};
	const repository = {
		getAgent: vi.fn((id: string) => (id === record.id ? record : undefined)),
		getTab: vi.fn((_agentId: string, tabId: string) =>
			record.aiTabs?.find((candidate) => candidate.id === tabId)
		),
		deleteTranscriptEntries: vi.fn(async () => ({ ok: true as const, value: undefined })),
	};
	const transcriptChanged = vi.fn();
	const deleteMessage = createRuntimeMessageDelete({
		paths: {
			settingsFile: path.join(home, 'missing-settings.json'),
			agentConfigsFile: path.join(home, 'missing-agent-configs.json'),
		} as MaestroPaths,
		repository,
		transcriptChanged,
		deps: { homeDir: () => home, env: {} },
	});
	return { deleteMessage, repository, transcriptChanged };
}

describe('createRuntimeMessageDelete', () => {
	it('takes the turn out of the Claude transcript, then out of the tab, and tells clients', async () => {
		writeTranscript([
			{ type: 'user', uuid: 'm1', message: { content: 'first' } },
			{
				type: 'assistant',
				uuid: 'x1',
				message: { content: [{ type: 'text', text: 'answer one' }] },
			},
			{ type: 'user', uuid: 'm2', message: { content: 'second' } },
			{
				type: 'assistant',
				uuid: 'x2',
				message: { content: [{ type: 'text', text: 'answer two' }] },
			},
		]);
		const { deleteMessage, repository, transcriptChanged } = setup();

		expect(await deleteMessage('a1', 't1', 'm1')).toEqual({
			ok: true,
			value: { removedIds: ['m1', 'r1'] },
		});

		const left = fs.readFileSync(transcriptFile(), 'utf-8');
		expect(left).not.toContain('first');
		expect(left).not.toContain('answer one');
		expect(left).toContain('second');
		expect(repository.deleteTranscriptEntries).toHaveBeenCalledWith('a1', 't1', ['m1', 'r1']);
		expect(transcriptChanged).toHaveBeenCalledWith('a1', 't1');
	});

	it('deletes from the tab when Claude never wrote the transcript (a turn that failed first)', async () => {
		const { deleteMessage, repository } = setup();
		const answer = await deleteMessage('a1', 't1', 'm2');
		expect(answer).toEqual({ ok: true, value: { removedIds: ['m2', 'r2'] } });
		expect(repository.deleteTranscriptEntries).toHaveBeenCalledWith('a1', 't1', ['m2', 'r2']);
	});

	it('refuses a provider session this host cannot edit, and changes nothing', async () => {
		const { deleteMessage, repository, transcriptChanged } = setup({ toolType: 'codex' });
		const answer = await deleteMessage('a1', 't1', 'm1');
		expect(answer.ok).toBe(false);
		if (!answer.ok) {
			expect(answer.error.code).toBe('unsupported');
			expect(answer.error.message).toContain('The message is unchanged.');
		}
		expect(repository.deleteTranscriptEntries).not.toHaveBeenCalled();
		expect(transcriptChanged).not.toHaveBeenCalled();
	});

	it('refuses Grok history, whose entry ids are not native prompt indexes', async () => {
		const { deleteMessage, repository } = setup({}, { providerSessions: { grok: {} } });
		const answer = await deleteMessage('a1', 't1', 'm1');
		expect(answer.ok).toBe(false);
		expect(repository.deleteTranscriptEntries).not.toHaveBeenCalled();
	});

	it('deletes a command card alone, whatever provider the agent has', async () => {
		const card = {
			id: 'c1',
			source: 'stdout',
			text: 'out',
			timestamp: 2,
			shellCommand: { command: 'ls', cwd: CWD, status: 'finished' },
		};
		const { deleteMessage, repository } = setup({ toolType: 'codex' }, { logs: [card] });
		expect(await deleteMessage('a1', 't1', 'c1')).toEqual({
			ok: true,
			value: { removedIds: ['c1'] },
		});
		expect(repository.deleteTranscriptEntries).toHaveBeenCalledWith('a1', 't1', ['c1']);
	});

	it('refuses to take the card of a running command, alone or behind the message before it', async () => {
		const card = {
			id: 'c1',
			source: 'stdout',
			text: '',
			timestamp: 2,
			shellCommand: { command: 'make', cwd: CWD, status: 'running' },
		};
		const sent = { id: 'm1', source: 'user', text: 'first', timestamp: 1 };
		const { deleteMessage, repository } = setup({}, { logs: [sent, card] });
		for (const id of ['c1', 'm1']) {
			expect(await deleteMessage('a1', 't1', id)).toMatchObject({
				ok: false,
				error: { code: 'rejected', message: expect.stringContaining('Stop it') },
			});
		}
		expect(repository.deleteTranscriptEntries).not.toHaveBeenCalled();
	});

	it('refuses an entry that is not a message the person sent, or one the tab does not hold', async () => {
		const { deleteMessage, repository } = setup();
		const reply = await deleteMessage('a1', 't1', 'r1');
		expect(reply.ok === false && reply.error.code).toBe('invalid');
		const missing = await deleteMessage('a1', 't1', 'nope');
		expect(missing.ok === false && missing.error.code).toBe('not-found');
		expect(repository.deleteTranscriptEntries).not.toHaveBeenCalled();
	});
});
