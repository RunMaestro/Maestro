/**
 * One heavy check at a time on this machine, across every worktree and clone.
 *
 * The lock is a listening socket on a fixed loopback port, not a file. The OS
 * closes it when its owner dies, however it dies, so there is no stale lock to
 * detect and no pid to mistake for a recycled one. (`cascade-lock.mjs` is a pid
 * file: right for "refuse if one is running", but it cannot queue.) A process
 * that finds the port taken connects to it, learns who holds the lock, and
 * waits for the connection to close.
 *
 * The lock saves CPU; it is not a gate. When it cannot work (a sandbox that
 * denies sockets, another program on the port), the check runs without it and
 * says so. It must never be the reason a check does not run.
 */

import { randomUUID } from 'node:crypto';
import net from 'node:net';

/** Below every OS's ephemeral range, so no outgoing connection can land on it. */
export const HEAVY_LOCK_PORT = 28769;

const HOST = '127.0.0.1';
const PROTOCOL = 'maestro-heavy-check';
const RETRY_MS = 200;
/** Consecutive answers from something that is not a holder before giving up on the lock. */
const MAX_MISSES = 10;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @typedef {{ token: string, label: string, cwd: string, pid: number, startedAt: number }} Holder
 */

/** Bind the port. Resolves the server, or the error code that stopped it. */
function listen(port, holder) {
	return new Promise((resolve) => {
		const waiting = new Set();
		const server = net.createServer((socket) => {
			waiting.add(socket);
			socket.on('error', () => {});
			socket.on('close', () => waiting.delete(socket));
			socket.resume();
			socket.write(
				`${JSON.stringify({ protocol: PROTOCOL, ...holder, position: waiting.size })}\n`
			);
		});
		server.once('error', (error) => resolve({ code: error.code }));
		server.listen({ port, host: HOST }, () =>
			resolve({
				release: () => {
					server.close();
					for (const socket of waiting) socket.destroy();
				},
			})
		);
	});
}

function parseHolder(line) {
	try {
		const holder = JSON.parse(line);
		return holder.protocol === PROTOCOL ? holder : null;
	} catch {
		return null;
	}
}

/**
 * Ask whoever has the port who they are. `gone` settles when they let go of it.
 * `holder` is null when nothing there spoke the protocol.
 */
function askHolder(port, timeoutMs) {
	return new Promise((resolve) => {
		const socket = net.connect({ port, host: HOST });
		const gone = new Promise((done) => socket.once('close', done));
		let text = '';
		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			socket.destroy();
		}, timeoutMs);
		const settle = (holder) => {
			clearTimeout(timer);
			resolve({ holder, timedOut, gone, leave: () => socket.destroy() });
		};
		socket.on('error', () => {}); // 'close' follows every error.
		socket.on('data', (chunk) => {
			text += chunk;
			const end = text.indexOf('\n');
			if (end === -1) return;
			const holder = parseHolder(text.slice(0, end));
			if (!holder) socket.destroy();
			settle(holder);
		});
		gone.then(() => settle(null));
	});
}

const describeHolder = ({ label, cwd, pid, startedAt }) =>
	`${label} in ${cwd} (pid ${pid}, running ${Math.round((Date.now() - startedAt) / 60_000)} min)`;

/**
 * Wait for the lock, then hold it until `release()` or the end of this process.
 *
 * `heldToken` is the token of a lock an ancestor process holds. While that lock
 * is still held, this returns at once instead of waiting for it forever.
 *
 * @param {{ label: string, cwd?: string, port?: number, heldToken?: string,
 *   log?: (message: string) => void, answerTimeoutMs?: number, remindMs?: number }} options
 * @returns {Promise<{ state: 'acquired' | 'inherited' | 'unlocked', token?: string, release: () => void }>}
 */
export async function acquireHeavyLock({
	label,
	cwd = process.cwd(),
	port = HEAVY_LOCK_PORT,
	heldToken,
	log = (message) => console.error(message),
	answerTimeoutMs = 15_000,
	remindMs = 60_000,
}) {
	const token = randomUUID();
	const unlocked = (reason) => {
		log(`[heavy-check] ${reason}; running ${label} without the machine-wide lock.`);
		return { state: 'unlocked', release: () => {} };
	};

	for (let misses = 0; ; ) {
		const bound = await listen(port, {
			token,
			label,
			cwd,
			pid: process.pid,
			startedAt: Date.now(),
		});
		if (bound.release) return { state: 'acquired', token, release: bound.release };
		if (bound.code !== 'EADDRINUSE') return unlocked(`Cannot use ${HOST}:${port} (${bound.code})`);

		const { holder, timedOut, gone, leave } = await askHolder(port, answerTimeoutMs);
		if (!holder) {
			// Usually a holder that finished between the two calls: try again.
			misses += 1;
			if (timedOut || misses >= MAX_MISSES) {
				return unlocked(`Whatever is on ${HOST}:${port} does not answer as a lock holder`);
			}
			await sleep(RETRY_MS);
			continue;
		}
		if (heldToken && holder.token === heldToken) {
			leave();
			return { state: 'inherited', token: heldToken, release: () => {} };
		}

		misses = 0;
		const report = () => log(`[heavy-check] ${label} is waiting for ${describeHolder(holder)}`);
		report();
		const reminder = setInterval(report, remindMs);
		await gone;
		clearInterval(reminder);
		// Everyone waiting wakes now. Go in roughly the order we arrived.
		await sleep((holder.position - 1) * RETRY_MS);
	}
}
