import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type Store from 'electron-store';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearStorageRegistry, registerSessionStorage } from '../../../main/agents/session-storage';
import {
	ClaudeSessionStorage,
	type ClaudeSessionOriginsData,
} from '../../../main/storage/claude-session-storage';
import { CodexSessionStorage } from '../../../main/storage/codex-session-storage';
import {
	HistoryExclusions,
	readHistoricalWindow,
} from '../../../main/storage/historical-inventory';
import type { MemorySource } from '../../../shared/pianola/memory';

const MESSAGE_COUNT = 60;
/** Holds about half the transcript, and far more than one display page of 20 messages. */
const WINDOW_BYTES = 6_000;

const TRANSCRIPT_LINE: Record<string, (text: string, index: number) => unknown> = {
	'claude-code': (text, index) => ({
		type: 'user',
		uuid: `message-${index}`,
		timestamp: '2026-12-01T10:00:00.000Z',
		message: { role: 'user', content: text },
	}),
	codex: (text) => ({
		type: 'response_item',
		timestamp: '2026-12-01T10:00:00.000Z',
		payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
	}),
};

describe('readHistoricalWindow', () => {
	let dir: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), 'historical-window-'));
		registerSessionStorage(
			new ClaudeSessionStorage({
				get: () => ({}),
			} as unknown as Store<ClaudeSessionOriginsData>)
		);
		registerSessionStorage(new CodexSessionStorage());
	});

	afterEach(async () => {
		clearStorageRegistry();
		await fs.rm(dir, { recursive: true, force: true });
	});

	it.each(Object.keys(TRANSCRIPT_LINE))(
		'reads every message of a long %s transcript, once and in order',
		async (provider) => {
			const texts = Array.from({ length: MESSAGE_COUNT }, (_, i) => `Always follow rule ${i}.`);
			const filePath = path.join(dir, 'session.jsonl');
			await fs.writeFile(
				filePath,
				texts.map((text, i) => JSON.stringify(TRANSCRIPT_LINE[provider](text, i)) + '\n').join('')
			);
			const stat = await fs.stat(filePath);
			const source: MemorySource = {
				id: 'source',
				provider,
				root: dir,
				host: 'local',
				sessionId: 'session',
				projectPath: path.join(dir, 'project'),
				projectId: 'project',
				filePath,
				revision: `${stat.size}:${stat.mtimeMs}`,
				size: stat.size,
				modifiedAt: stat.mtimeMs,
				userId: 'user',
				authorship: 'human',
				cursor: 0,
				state: 'pending',
			};
			const policy = await HistoryExclusions.create([]);

			const read: string[] = [];
			let windows = 0;
			let cursor = 0;
			let complete = false;
			while (!complete) {
				const window = await readHistoricalWindow(source, cursor, policy, WINDOW_BYTES);
				read.push(...window.messages.map((message) => message.content));
				({ cursor, complete } = window);
				windows += 1;
			}

			expect(windows).toBeGreaterThan(1);
			expect(read).toEqual(texts);
		}
	);
});
