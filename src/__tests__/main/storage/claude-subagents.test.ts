/** Listing and reading a session's subagents from Claude Code's files, local and over SSH. */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import fsPromises from 'fs/promises';
import os from 'os';
import path from 'path';

vi.mock('../../../main/utils/remote-fs', () => ({
	readFileRemote: vi.fn(),
	readMetaFilesRemote: vi.fn(),
}));

import {
	readFileRemote,
	readMetaFilesRemote,
	type RemoteClockOffset,
} from '../../../main/utils/remote-fs';
import { listClaudeSubagents, readClaudeSubagent } from '../../../main/storage/claude-subagents';
import type { SshRemoteConfig } from '../../../shared/types';

const ssh = { id: 'r1', host: 'box', port: 22, username: 'me' } as unknown as SshRemoteConfig;
const at = (second: number) => `2026-12-28T05:13:${String(second).padStart(2, '0')}.000Z`;
const meta = (toolUseId: string, extra = {}) =>
	JSON.stringify({ toolUseId, agentType: 'Explore', description: `job ${toolUseId}`, ...extra });
const transcript = (second: number, stopReason = 'end_turn') =>
	[
		{ type: 'user', timestamp: at(second), message: { content: 'the prompt' } },
		{
			type: 'assistant',
			timestamp: at(second + 5),
			message: { stop_reason: stopReason, content: [{ type: 'text', text: 'the answer' }] },
		},
	]
		.map((row) => JSON.stringify(row))
		.join('\n') + '\n';

describe('claude-subagents', () => {
	let root: string;
	let sessionFile: string;

	beforeEach(() => {
		vi.clearAllMocks();
		root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-subagents-'));
		sessionFile = path.join(root, 'sess-1.jsonl');
	});
	afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

	function write(agentId: string, metaText: string, body?: string) {
		const dir = path.join(root, 'sess-1', 'subagents');
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(path.join(dir, `agent-${agentId}.meta.json`), metaText);
		if (body !== undefined) fs.writeFileSync(path.join(dir, `agent-${agentId}.jsonl`), body);
	}

	describe('on this machine', () => {
		it('answers an empty list for a session that started none', async () => {
			expect(await listClaudeSubagents(sessionFile)).toEqual([]);
		});

		it('lists them oldest first, and skips a meta file still being written', async () => {
			write('late', meta('t2', { parentAgentId: 'early' }), transcript(20, 'tool_use'));
			write('early', meta('t1'), transcript(1));
			write('half', '{"toolUse');
			expect(await listClaudeSubagents(sessionFile)).toMatchObject([
				{ toolCallId: 't1', agentId: 'early', ended: 'completed', startedAt: Date.parse(at(1)) },
				{ toolCallId: 't2', agentId: 'late', ended: null, parentAgentId: 'early' },
			]);
		});

		it('lists a subagent whose transcript does not exist yet', async () => {
			write('new', meta('t1'));
			expect(await listClaudeSubagents(sessionFile)).toMatchObject([
				{ toolCallId: 't1', ended: null },
			]);
		});

		it('sees a transcript that grew since the last list', async () => {
			write('a', meta('t1'), transcript(1, 'tool_use'));
			expect((await listClaudeSubagents(sessionFile))[0].ended).toBeNull();
			write('a', meta('t1'), transcript(1, 'tool_use') + transcript(10));
			expect((await listClaudeSubagents(sessionFile))[0].ended).toBe('completed');
		});

		it('rejects when the folder is there and cannot be read', async () => {
			const denied = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
			vi.spyOn(fsPromises, 'readdir').mockRejectedValueOnce(denied);
			await expect(listClaudeSubagents(sessionFile)).rejects.toThrow('EACCES');
		});

		it('reads one by the call that started it, and answers null for an unknown call', async () => {
			write('a', meta('t1'), transcript(1));
			expect(await readClaudeSubagent(sessionFile, 't1')).toMatchObject({
				prompt: 'the prompt',
				answer: 'the answer',
			});
			expect(await readClaudeSubagent(sessionFile, 'nope')).toBeNull();
		});
	});

	describe('over SSH', () => {
		const remoteFile = '~/.claude/projects/p/sess-1.jsonl';
		const remoteList = (clock?: RemoteClockOffset, stopReason = 'end_turn') =>
			vi.mocked(readMetaFilesRemote).mockResolvedValue({
				success: true,
				data: {
					files: [
						{
							stem: 'agent-a',
							meta: meta('t1'),
							matches: [`"timestamp":"${at(3)}"`, `"stop_reason":"${stopReason}"`],
						},
						{ stem: 'agent-b', meta: meta('t0'), matches: [`"timestamp":"${at(1)}"`] },
					],
					clock,
				},
			});

		it('reads the remote folder, with POSIX paths', async () => {
			remoteList({ offsetMs: 0, errorMs: 500 });
			expect(await listClaudeSubagents(remoteFile, ssh)).toMatchObject([
				{ toolCallId: 't0', agentId: 'b', ended: null },
				{ toolCallId: 't1', agentId: 'a', ended: 'completed' },
			]);
			expect(vi.mocked(readMetaFilesRemote).mock.calls[0][0]).toBe(
				'~/.claude/projects/p/sess-1/subagents'
			);

			vi.mocked(readFileRemote).mockResolvedValue({ success: true, data: transcript(1) });
			expect(await readClaudeSubagent(remoteFile, 't1', ssh)).toMatchObject({
				answer: 'the answer',
			});
			expect(vi.mocked(readFileRemote).mock.calls[0][0]).toBe(
				'~/.claude/projects/p/sess-1/subagents/agent-a.jsonl'
			);
		});

		it("puts the remote's times on this machine's clock, and says how far off they may be", async () => {
			remoteList({ offsetMs: 2_000, errorMs: 700 }, 'tool_use');
			vi.mocked(readFileRemote).mockResolvedValue({ success: true, data: transcript(3) });
			const time = Date.parse(at(5));
			const moved = { startedAt: time, lastActivityAt: time, timeErrorMs: 700 };
			expect((await listClaudeSubagents(remoteFile, ssh))[1]).toMatchObject(moved);
			// The steps too: a call still running shows how long it has run.
			expect(await readClaudeSubagent(remoteFile, 't1', ssh)).toMatchObject({
				record: moved,
				steps: [{ text: 'the answer', timestamp: Date.parse(at(10)) }],
			});
		});

		it("gives no times when the remote's clock could not be read, and keeps the order", async () => {
			remoteList(undefined, 'tool_use');
			vi.mocked(readFileRemote).mockResolvedValue({ success: true, data: transcript(3) });
			const records = await listClaudeSubagents(remoteFile, ssh);
			expect(records.map((record) => record.toolCallId)).toEqual(['t0', 't1']);
			for (const record of records) {
				expect(record.startedAt).toBeUndefined();
				expect(record.lastActivityAt).toBeUndefined();
			}
			const detail = await readClaudeSubagent(remoteFile, 't1', ssh);
			expect(detail?.steps.map((step) => step.timestamp)).toEqual([undefined]);
		});

		it('rejects with the reason when the host cannot be read, never an empty list', async () => {
			vi.mocked(readMetaFilesRemote).mockResolvedValue({
				success: false,
				error: 'Unable to connect over SSH',
			});
			await expect(listClaudeSubagents(remoteFile, ssh)).rejects.toThrow(
				'Unable to connect over SSH'
			);
			await expect(readClaudeSubagent(remoteFile, 't1', ssh)).rejects.toThrow(
				'Unable to connect over SSH'
			);
		});
	});
});
