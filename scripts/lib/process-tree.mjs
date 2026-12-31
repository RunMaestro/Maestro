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

/** Signal a child and everything it started: npm and sh do not pass a signal on to all of theirs. */
export function signalTree(child, signal) {
	const children = process.platform === 'win32' ? [] : descendants(child.pid);
	child.kill(signal);
	for (const pid of children) {
		try {
			process.kill(pid, signal);
		} catch {
			// Already gone.
		}
	}
}
