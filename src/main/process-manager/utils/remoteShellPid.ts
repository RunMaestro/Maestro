/**
 * Which process on the remote is an SSH terminal tab's shell.
 *
 * An SSH terminal is a local `ssh` client whose shell runs on the remote, so
 * the local child-process scan (`getChildProcesses()`) sees no command running
 * in it even while a remote build runs. To ask the remote instead, main needs
 * the remote shell's pid.
 *
 * The terminal's remote command reports it just before `exec "$SHELL"`: a
 * `sh -c` child prints its parent's pid (the shell about to `exec`, which keeps
 * the pid) inside a private OSC sequence. Main reads that sequence from the
 * terminal output and removes it before the output reaches xterm.js.
 *
 * The report goes through `sh -c` with single quotes so it works whatever the
 * user's login shell is (fish has no `$$`). It names `/bin/sh` by its full path:
 * the env exports before it can set a PATH without the system folders, and a
 * bare `sh` would then fail and stop the `&&` chain before `exec "$SHELL"`.
 * `printf` is built into sh, so nothing in it needs PATH. It is not wrapped in
 * `( ... || true)`: that subshell forks, and `$PPID` would name the subshell
 * instead of the shell `exec` keeps. No backslash in it is followed by a double
 * quote, so the Windows argv quoting of the ssh arguments leaves it intact.
 */

const MARKER_PREFIX = '\x1b]7737;maestro-shell-pid=';
const MARKER_PATTERN = /\x1b\]7737;maestro-shell-pid=(\d{1,10})\x07/;
const MARKER_MAX_LENGTH = MARKER_PREFIX.length + 11;

/**
 * Output scanned for the report before the reader stops looking. The report
 * comes before the remote shell starts, so only a login banner or a failed `cd`
 * can precede it.
 */
const SCAN_LIMIT_CHARS = 64 * 1024;

/** The remote command step that reports the shell's pid. Goes right before `exec "$SHELL"`. */
export const REMOTE_SHELL_PID_REPORT = String.raw`/bin/sh -c 'printf "\033]7737;maestro-shell-pid=%s\007" "$PPID"'`;

/** Whether `tail` could be the start of a report split across output chunks. */
function couldStartMarker(tail: string): boolean {
	if (tail.length <= MARKER_PREFIX.length) return MARKER_PREFIX.startsWith(tail);
	return tail.startsWith(MARKER_PREFIX) && /^\d*$/.test(tail.slice(MARKER_PREFIX.length));
}

/**
 * A filter for one SSH terminal's output. It passes output through, removes the
 * first pid report and hands its pid to `onPid`. After the report, or once
 * {@link SCAN_LIMIT_CHARS} have gone by without one, it passes output through
 * untouched. A later report-shaped sequence is left alone: it came from
 * something the user ran, not from Maestro.
 */
export function createRemoteShellPidReader(onPid: (pid: number) => void): (data: string) => string {
	let carry = '';
	let scanned = 0;
	let done = false;
	return (data: string): string => {
		if (done) return data;
		const text = carry + data;
		carry = '';
		const match = MARKER_PATTERN.exec(text);
		if (match) {
			done = true;
			const pid = Number(match[1]);
			if (Number.isSafeInteger(pid) && pid > 0) onPid(pid);
			return text.slice(0, match.index) + text.slice(match.index + match[0].length);
		}
		scanned += data.length;
		if (scanned > SCAN_LIMIT_CHARS) {
			done = true;
			return text;
		}
		const start = text.lastIndexOf('\x1b');
		if (
			start !== -1 &&
			text.length - start <= MARKER_MAX_LENGTH &&
			couldStartMarker(text.slice(start))
		) {
			carry = text.slice(start);
			return text.slice(0, start);
		}
		return text;
	};
}
