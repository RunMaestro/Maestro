/**
 * Child processes of a process on an SSH remote: the remote counterpart of
 * `getChildProcesses()` (src/main/process-manager/utils/childProcessInfo.ts),
 * for SSH terminal tabs whose shell runs on the remote.
 */
import type { SshRemoteConfig } from '../../shared/types';
import { withSshControlPool } from '../../shared/sshControlPool';
import type { ChildProcessInfo } from '../process-manager/utils/childProcessInfo';
import type { ExecResult } from './execFile';
import { buildSshCommand, execSshCommand } from './ssh-command-builder';

/** How long one remote child-process check may take before it counts as unknown. */
export const REMOTE_CHILD_PROCESS_TIMEOUT_MS = 5_000;

/**
 * Read `pgrep -l -P <pid>` output. pgrep exits 0 when it matched and 1 when
 * nothing matched; any other exit (no pgrep, ssh could not connect, a timeout)
 * means the remote did not answer, which is `null`, not "no children". So does
 * an ssh client killed by a signal: it has no exit code, and the exec helper
 * reports it as exit 1 with the signal alongside.
 */
export function parseRemoteChildProcesses(
	result: Pick<ExecResult, 'exitCode' | 'stdout' | 'signal'>
): ChildProcessInfo[] | null {
	const stdout = result.stdout ?? '';
	if (result.signal) return null;
	if (result.exitCode === 1 && stdout.trim() === '') return [];
	if (result.exitCode !== 0) return null;
	const children: ChildProcessInfo[] = [];
	for (const line of stdout.split('\n')) {
		const match = /^\s*(\d+)\s+(\S.*?)\s*$/.exec(line);
		if (!match) continue;
		const pid = Number(match[1]);
		if (Number.isSafeInteger(pid) && pid > 0) children.push({ pid, command: match[2] });
	}
	// pgrep matched something, so output with no pid line is not pgrep's: unknown.
	return children.length > 0 ? children : null;
}

/**
 * The direct children of `parentPid` on `sshRemote`, or `null` when the remote
 * cannot be asked or its answer is unclear. Fail-closed callers read `null` as
 * "a command may be running". Reuses the remote's pooled connection when it has
 * one, the same way the background git polls do.
 */
export async function getRemoteChildProcesses(
	sshRemote: SshRemoteConfig,
	parentPid: number,
	timeoutMs: number = REMOTE_CHILD_PROCESS_TIMEOUT_MS
): Promise<ChildProcessInfo[] | null> {
	if (!Number.isSafeInteger(parentPid) || parentPid <= 0) return null;
	const result = await withSshControlPool(sshRemote, async (controlPath) => {
		const sshCommand = await buildSshCommand(sshRemote, {
			command: 'pgrep',
			args: ['-l', '-P', String(parentPid)],
			includeNodeVersionManagers: false,
			...(controlPath ? { controlPath } : {}),
		});
		return execSshCommand(sshRemote, sshCommand, { timeout: timeoutMs });
	});
	return parseRemoteChildProcesses(result);
}
