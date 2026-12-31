import { spawnSync } from 'node:child_process';

/** Every process below `pid`. */
function descendants(pid) {
	const { stdout } = spawnSync('ps', ['-ax', '-o', 'pid=', '-o', 'ppid='], { encoding: 'utf-8' });
	const pairs = (stdout ?? '').split('\n').map((line) => line.trim().split(/\s+/).map(Number));
	const found = [pid];
	for (const parent of found) {
		for (const [child, ppid] of pairs) if (ppid === parent) found.push(child);
	}
	return found.slice(1);
}

function signalAll(pids, signal) {
	for (const pid of pids) {
		try {
			process.kill(pid, signal);
		} catch {
			// Already gone.
		}
	}
}

/** Signal a child and everything it started: npm and sh do not pass a signal on to all of theirs. */
export function signalTree(child, signal) {
	const children = process.platform === 'win32' ? [] : descendants(child.pid);
	child.kill(signal);
	signalAll(children, signal);
}

/** Kill a process that is not our child, and everything it started. Not for Windows. */
export function killTree(pid) {
	signalAll([pid, ...descendants(pid)], 'SIGKILL');
}
