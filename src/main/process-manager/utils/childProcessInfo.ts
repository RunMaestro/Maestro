/**
 * Utilities for inspecting child processes of a given PID.
 * Used to surface what's actually running inside terminal PTY shells.
 */

import { execFile } from 'child_process';
import { isWindows } from '../../../shared/platformDetection';

export interface ChildProcessInfo {
	pid: number;
	command: string;
}

/**
 * Check whether an OS process with the given PID currently exists.
 *
 * Signal 0 performs the permission/existence check without delivering a
 * signal: it throws ESRCH when no such process exists, and EPERM when the
 * process exists but belongs to another user. EPERM therefore still means
 * "alive", so only ESRCH is treated as dead.
 *
 * Caveat: PIDs are recycled by the OS, so a stale PID can collide with an
 * unrelated newer process and report alive. Callers must treat a `true`
 * result as "cannot prove it is dead" rather than proof of liveness.
 */
export function isPidAlive(pid: number | undefined): boolean {
	if (!pid || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException)?.code === 'EPERM';
	}
}

/**
 * Parse `wmic process ... get ProcessId,CommandLine /format:csv` stdout into
 * child process entries.
 */
export function parseWmicCsv(stdout: string): ChildProcessInfo[] {
	const children: ChildProcessInfo[] = [];
	// wmic orders /format:csv columns alphabetically: Node,CommandLine[,Name],ProcessId.
	// CommandLine may itself contain commas, so the fixed columns are read from the
	// ends. With Name selected, an elevated child whose CommandLine is hidden still
	// counts, by its image name.
	let hasName = false;
	for (const rawLine of stdout.trim().split('\n')) {
		const line = rawLine.trim();
		if (!line) continue;
		const parts = line.split(',');
		if (parts[0] === 'Node') {
			hasName = parts.includes('Name');
			continue;
		}
		const fixedTail = hasName ? 2 : 1;
		if (parts.length < 2 + fixedTail) continue;
		const pid = parseInt(parts[parts.length - 1], 10);
		const name = hasName ? parts[parts.length - 2].trim() : '';
		const command = parts.slice(1, -fixedTail).join(',').trim() || name;
		if (!isNaN(pid) && command) {
			children.push({ pid, command });
		}
	}
	return children;
}

/**
 * Parse PowerShell `Get-CimInstance Win32_Process ... | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress`
 * output. Empty stdout means zero matching children; a single object or array of
 * objects is normalized to `ChildProcessInfo[]`. Returns `null` on malformed JSON.
 */
export function parsePowerShellCimJson(stdout: string): ChildProcessInfo[] | null {
	const trimmed = stdout.trim();
	if (!trimmed) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	const items = Array.isArray(parsed) ? parsed : [parsed];
	const children: ChildProcessInfo[] = [];
	for (const item of items) {
		if (!item || typeof item !== 'object') continue;
		const rec = item as Record<string, unknown>;
		const pid = typeof rec.ProcessId === 'number' ? rec.ProcessId : Number(rec.ProcessId);
		const rawCmd = typeof rec.CommandLine === 'string' ? rec.CommandLine.trim() : '';
		const rawName = typeof rec.Name === 'string' ? rec.Name.trim() : '';
		const command = rawCmd || rawName;
		if (Number.isInteger(pid) && pid > 0 && command) {
			children.push({ pid, command });
		}
	}
	return children;
}

/**
 * Get the direct child processes of a given PID.
 * Returns an array of { pid, command } for each child process.
 * On Windows, tries `wmic` first and falls back to PowerShell CIM (`Get-CimInstance`)
 * on Windows 11 builds where `wmic` is absent.
 *
 * When `options.reportUnknown` is true and enumeration fails (e.g. both `wmic`
 * and PowerShell fail on Windows), returns `null` so fail-closed callers can
 * treat child-process state as unknown rather than idle. Otherwise returns `[]`.
 */
export function getChildProcesses(parentPid: number): Promise<ChildProcessInfo[]>;
export function getChildProcesses(
	parentPid: number,
	options: { reportUnknown: true }
): Promise<ChildProcessInfo[] | null>;
export function getChildProcesses(
	parentPid: number,
	options?: { reportUnknown?: boolean }
): Promise<ChildProcessInfo[] | null> {
	const reportUnknown = options?.reportUnknown === true;
	if (!Number.isInteger(parentPid) || parentPid <= 0) {
		return Promise.resolve(reportUnknown ? null : []);
	}
	const safePid = Math.trunc(parentPid);
	return new Promise((resolve) => {
		if (isWindows()) {
			// wmic: get child processes by parent PID
			execFile(
				'wmic',
				[
					'process',
					'where',
					`ParentProcessId=${safePid}`,
					'get',
					'ProcessId,Name,CommandLine',
					'/format:csv',
				],
				{ timeout: 3000, windowsHide: true },
				(error, stdout) => {
					if (!error) {
						resolve(parseWmicCsv(stdout || ''));
						return;
					}
					// Windows 11 builds without wmic: fall back to PowerShell CIM.
					execFile(
						'powershell.exe',
						[
							'-NoProfile',
							'-NonInteractive',
							'-Command',
							`Get-CimInstance Win32_Process -Filter "ParentProcessId=${safePid}" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress`,
						],
						{ timeout: 3000, windowsHide: true },
						(psError, psStdout) => {
							if (psError) {
								resolve(reportUnknown ? null : []);
								return;
							}
							const parsed = parsePowerShellCimJson(psStdout || '');
							if (parsed === null) {
								resolve(reportUnknown ? null : []);
								return;
							}
							resolve(parsed);
						}
					);
				}
			);
		} else {
			// macOS/Linux: use ps to get direct children
			// -o pid=,comm= gives us PID and command name without headers
			execFile(
				'ps',
				['--ppid', String(safePid), '-o', 'pid=,comm='],
				{ timeout: 3000 },
				(error, stdout) => {
					if (error || !stdout) {
						// macOS ps doesn't support --ppid, try alternate form
						execFile('ps', ['-o', 'pid=,comm=', '-p', String(safePid)], { timeout: 3000 }, () => {
							// Fall back to pgrep + ps approach for macOS
							getChildProcessesDarwin(safePid, reportUnknown).then(resolve);
						});
						return;
					}
					resolve(parsePs(stdout));
				}
			);
		}
	});
}

/**
 * macOS/POSIX fallback: use pgrep -P to find children, then ps to get their commands.
 * Distinguishes pgrep exit code 1 (no matching children -> confirmed idle `[]`)
 * from real failures (spawn error, timeout, exit code >= 2), which return `null`
 * when `reportUnknown` is true.
 */
function getChildProcessesDarwin(
	parentPid: number,
	reportUnknown: boolean
): Promise<ChildProcessInfo[] | null> {
	return new Promise((resolve) => {
		execFile('pgrep', ['-P', String(parentPid)], { timeout: 3000 }, (error, stdout) => {
			if (error) {
				const exitCode = (error as { code?: number | string }).code;
				const killed = (error as { killed?: boolean }).killed === true;
				if (!killed && exitCode === 1) {
					resolve([]);
					return;
				}
				resolve(reportUnknown ? null : []);
				return;
			}
			if (!stdout.trim()) {
				resolve([]);
				return;
			}
			const childPids = stdout
				.trim()
				.split('\n')
				.map((s) => s.trim())
				.filter(Boolean);

			if (childPids.length === 0) {
				resolve([]);
				return;
			}

			// Get command names for all child PIDs
			execFile(
				'ps',
				['-o', 'pid=,comm=', '-p', childPids.join(',')],
				{ timeout: 3000 },
				(psError, psStdout) => {
					if (psError || !psStdout) {
						// At least return PIDs without command names
						resolve(childPids.map((p) => ({ pid: parseInt(p, 10), command: '' })));
						return;
					}
					resolve(parsePs(psStdout));
				}
			);
		});
	});
}

function parsePs(stdout: string): ChildProcessInfo[] {
	const children: ChildProcessInfo[] = [];
	const lines = stdout.trim().split('\n');
	for (const line of lines) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		// Format: "  PID COMMAND" - split on first whitespace
		const match = trimmed.match(/^\s*(\d+)\s+(.+)$/);
		if (match) {
			const pid = parseInt(match[1], 10);
			const command = match[2].trim();
			// Filter out the shell itself (zsh, bash, etc.) - we already show "Terminal Shell"
			if (!isShellProcess(command)) {
				children.push({ pid, command });
			}
		}
	}
	return children;
}

/** Check if a command name is a shell (not interesting to show as a child) */
function isShellProcess(command: string): boolean {
	const basename = command.split('/').pop() || command;
	const shells = [
		'zsh',
		'bash',
		'sh',
		'fish',
		'tcsh',
		'csh',
		'dash',
		'ksh',
		'pwsh',
		'powershell',
		'cmd',
		'cmd.exe',
	];
	return shells.includes(basename.toLowerCase());
}
