/**
 * @file codexLastCallUsage.ts
 * @description How full a Codex turn left its context window.
 *
 * `codex exec --json` reports usage once, on `turn.completed`, and it is the
 * thread's running total: every model call resends the conversation, so the total
 * passes the window within a few calls and says nothing about how full it is.
 * The size of the LAST call does, and Codex writes it only to the session log
 * (`token_count` / `last_token_usage`), just before it prints `turn.completed`.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	codexCallOccupancy,
	type CodexCallOccupancy,
	type CodexTokenCountInfo,
} from '../../../shared/codexTokenUsage';

/**
 * How much of the end of the log to read. In 290 measured turns the last usage
 * record started at most 2,890 bytes before the end; a long final answer is
 * logged after it, which is what the rest is for.
 */
const LOG_TAIL_BYTES = 256 * 1024;

const DAY_MS = 24 * 60 * 60 * 1000;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The log of a thread: `sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl`,
 * under the day the thread was created. That time is the first 48 bits of the id
 * (UUID v7), so no directory walk is needed. The neighbouring days cover a clock
 * whose time zone has changed since.
 */
function findSessionLog(threadId: string, codexHome: string): string | null {
	if (!UUID_V7.test(threadId)) return null;
	const createdAt = parseInt(threadId.replace(/-/g, '').slice(0, 12), 16);
	for (const offset of [0, -DAY_MS, DAY_MS]) {
		const day = new Date(createdAt + offset);
		const dir = path.join(
			codexHome,
			'sessions',
			String(day.getFullYear()),
			String(day.getMonth() + 1).padStart(2, '0'),
			String(day.getDate()).padStart(2, '0')
		);
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch {
			continue; // No sessions that day.
		}
		const name = names.find((entry) => entry.endsWith(`-${threadId}.jsonl`));
		if (name) return path.join(dir, name);
	}
	return null;
}

function readTail(filePath: string): string {
	const fd = fs.openSync(filePath, 'r');
	try {
		const { size } = fs.fstatSync(fd);
		const length = Math.min(size, LOG_TAIL_BYTES);
		const buffer = Buffer.alloc(length);
		const bytesRead = fs.readSync(fd, buffer, 0, length, size - length);
		return buffer.toString('utf8', 0, bytesRead);
	} finally {
		fs.closeSync(fd);
	}
}

/**
 * The last model call's usage for a thread that ran on this machine, or null when
 * its log cannot say. Synchronous on purpose: it reads one directory listing and
 * the tail of one file, once per turn, and the usage event has to leave complete.
 */
export function readCodexLastCallUsage(
	threadId: string | undefined,
	codexHome: string = path.join(os.homedir(), '.codex')
): CodexCallOccupancy | null {
	if (!threadId) return null;
	try {
		const filePath = findSessionLog(threadId, codexHome);
		if (!filePath) return null;
		const lines = readTail(filePath).split('\n');
		for (let i = lines.length - 1; i >= 0; i--) {
			if (!lines[i].includes('"token_count"')) continue;
			let payload: { type?: string; info?: CodexTokenCountInfo | null } | undefined;
			try {
				payload = JSON.parse(lines[i])?.payload;
			} catch {
				continue; // The tail cut this line, or it is still being written.
			}
			if (payload?.type !== 'token_count') continue;
			const occupancy = codexCallOccupancy(payload.info?.last_token_usage);
			if (occupancy) return occupancy;
		}
	} catch {
		// The gauge keeps its estimate when the log cannot be read.
	}
	return null;
}
