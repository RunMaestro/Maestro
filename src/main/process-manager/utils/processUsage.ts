/**
 * CPU and memory of managed processes, for the Process Monitor.
 *
 * Every figure covers the process AND its descendants. A terminal's work happens
 * in the commands its shell runs, and an agent is often a thin wrapper around the
 * CLI doing the work, so the managed PID alone reads close to idle.
 *
 * CPU is measured here from the growth of cumulative CPU time between two
 * samples. The `%cpu` that `ps` prints is a lifetime average on Linux and a
 * decaying one on macOS, and neither says what is busy right now. The cost is
 * that the first sample after a pause has no CPU figure: nothing to compare with.
 * 100% is one fully used core, so a tree can read higher.
 */

import { readdir, readFile } from 'fs/promises';
import { isLinux, isWindows } from '../../../shared/platformDetection';
import { execFileNoThrow } from '../../utils/execFile';
import { logger } from '../../utils/logger';
import { captureException } from '../../utils/sentry';

export interface ProcessUsage {
	/** Absent until two samples exist. 100 is one full core. */
	cpuPercent?: number;
	memoryBytes: number;
}

/** One OS process, as each platform's reader reports it. */
export interface ProcessStat {
	pid: number;
	ppid: number;
	/** Cumulative CPU time since the process started. */
	cpuMs: number;
	memoryBytes: number;
}

interface Snapshot {
	at: number;
	stats: Map<number, ProcessStat>;
	childrenOf: Map<number, number[]>;
	/** Absent when there was no recent snapshot to compare with. */
	cpuPercentOf?: Map<number, number>;
}

const COMMAND_TIMEOUT_MS = 5000;
/** Callers closer together than this share one snapshot. */
const MIN_INTERVAL_MS = 1000;
/** Starting PowerShell is expensive, so Windows samples less often. */
const MIN_INTERVAL_WINDOWS_MS = 5000;
/** An older snapshot would give an average over the time nobody was watching. */
const MAX_BASELINE_AGE_MS = 20_000;
/** Linux exposes CPU time in USER_HZ ticks, fixed at 100 for user space. */
const LINUX_MS_PER_TICK = 10;

const WINDOWS_QUERY =
	'Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,KernelModeTime,UserModeTime,WorkingSetSize | ' +
	"ForEach-Object { '{0} {1} {2} {3}' -f $_.ProcessId,$_.ParentProcessId,($_.KernelModeTime+$_.UserModeTime),$_.WorkingSetSize }";

let latest: Snapshot | null = null;
let inFlight: Promise<Snapshot | null> | null = null;
let linuxPageSize: Promise<number> | null = null;

/** Parse the `TIME` column of `ps`: `[[DD-]HH:]MM:SS[.cc]`. */
export function parseCpuTimeMs(value: string): number {
	const [clock, days = '0'] = value.split('-').reverse();
	const seconds = clock.split(':').reduce((total, part) => total * 60 + Number(part), 0);
	return Math.round((Number(days) * 86_400 + seconds) * 1000);
}

/** Parse `ps -axo pid=,ppid=,rss=,time=`. RSS is in KiB. */
export function parsePsStats(stdout: string): ProcessStat[] {
	return stdout.split('\n').flatMap((line) => {
		const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+([\d:.-]+)$/);
		if (!match) return [];
		return {
			pid: Number(match[1]),
			ppid: Number(match[2]),
			memoryBytes: Number(match[3]) * 1024,
			cpuMs: parseCpuTimeMs(match[4]),
		};
	});
}

/** Parse one `/proc/<pid>/stat` line. The command may hold spaces and parentheses. */
export function parseProcStat(content: string, pageSize: number): ProcessStat | null {
	const pid = parseInt(content, 10);
	const commandEnd = content.lastIndexOf(')');
	if (!Number.isFinite(pid) || commandEnd === -1) return null;
	// Counting from the state field: ppid is 1, utime 11, stime 12, rss (pages) 21.
	const fields = content
		.slice(commandEnd + 1)
		.trim()
		.split(/\s+/);
	if (fields.length < 22) return null;
	return {
		pid,
		ppid: Number(fields[1]),
		cpuMs: (Number(fields[11]) + Number(fields[12])) * LINUX_MS_PER_TICK,
		memoryBytes: Number(fields[21]) * pageSize,
	};
}

/** Parse the output of `WINDOWS_QUERY`. CPU time is in 100 ns units. */
export function parseWindowsStats(stdout: string): ProcessStat[] {
	return stdout.split('\n').flatMap((line) => {
		const match = line.trim().match(/^(\d+) (\d+) (\d+) (\d+)$/);
		if (!match) return [];
		return {
			pid: Number(match[1]),
			ppid: Number(match[2]),
			cpuMs: Number(match[3]) / 10_000,
			memoryBytes: Number(match[4]),
		};
	});
}

async function runStatsCommand(
	command: string,
	args: string[],
	parse: (stdout: string) => ProcessStat[]
): Promise<ProcessStat[]> {
	const result = await execFileNoThrow(command, args, undefined, {
		timeout: COMMAND_TIMEOUT_MS,
		// A comma decimal separator would break the CPU time parse.
		env: { ...process.env, LC_ALL: 'C' },
	});
	if (result.exitCode !== 0) {
		logger.debug('Process usage sample failed', 'ProcessUsage', {
			command,
			exitCode: result.exitCode,
			stderr: result.stderr,
		});
		return [];
	}
	return parse(result.stdout);
}

function getLinuxPageSize(): Promise<number> {
	linuxPageSize ??= execFileNoThrow('getconf', ['PAGESIZE']).then(
		(result) => parseInt(result.stdout, 10) || 4096
	);
	return linuxPageSize;
}

async function readLinuxStats(): Promise<ProcessStat[]> {
	const [entries, pageSize] = await Promise.all([readdir('/proc'), getLinuxPageSize()]);
	const stats = await Promise.all(
		entries
			.filter((entry) => /^\d+$/.test(entry))
			.map((pid) =>
				readFile(`/proc/${pid}/stat`, 'utf8').then(
					(content) => parseProcStat(content, pageSize),
					// The process exited between the listing and the read.
					() => null
				)
			)
	);
	return stats.filter((stat): stat is ProcessStat => stat !== null);
}

function readStats(): Promise<ProcessStat[]> {
	if (isWindows()) {
		return runStatsCommand(
			'powershell.exe',
			['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY],
			parseWindowsStats
		);
	}
	if (isLinux()) return readLinuxStats();
	return runStatsCommand('ps', ['-axo', 'pid=,ppid=,rss=,time='], parsePsStats);
}

async function takeSnapshot(previous: Snapshot | null): Promise<Snapshot | null> {
	const list = await readStats();
	if (list.length === 0) return null;

	const at = Date.now();
	const stats = new Map(list.map((stat) => [stat.pid, stat]));
	const childrenOf = new Map<number, number[]>();
	for (const { pid, ppid } of list) {
		const siblings = childrenOf.get(ppid);
		if (siblings) siblings.push(pid);
		else childrenOf.set(ppid, [pid]);
	}

	const elapsed = previous ? at - previous.at : 0;
	if (!previous || elapsed <= 0 || elapsed > MAX_BASELINE_AGE_MS) {
		return { at, stats, childrenOf };
	}

	const cpuPercentOf = new Map<number, number>();
	for (const { pid, cpuMs } of list) {
		const before = previous.stats.get(pid)?.cpuMs ?? 0;
		// Less time than before means the OS gave the PID to a new process, and all
		// of that process's time falls inside the interval.
		const used = cpuMs >= before ? cpuMs - before : cpuMs;
		cpuPercentOf.set(pid, (used / elapsed) * 100);
	}
	return { at, stats, childrenOf, cpuPercentOf };
}

function getSnapshot(): Promise<Snapshot | null> {
	if (inFlight) return inFlight;
	const minInterval = isWindows() ? MIN_INTERVAL_WINDOWS_MS : MIN_INTERVAL_MS;
	if (latest && Date.now() - latest.at < minInterval) return Promise.resolve(latest);

	inFlight = takeSnapshot(latest)
		.then((snapshot) => {
			latest = snapshot;
			return snapshot;
		})
		.catch((error) => {
			// Usage is an extra on the process list, so losing it must not lose the list.
			void captureException(error, { operation: 'sampleProcessUsage' });
			return null;
		})
		.finally(() => {
			inFlight = null;
		});
	return inFlight;
}

/**
 * Usage of each given process, descendants included, keyed by PID. A PID that no
 * longer exists, or a platform read that failed, leaves its entry out.
 */
export async function sampleProcessUsage(pids: number[]): Promise<Map<number, ProcessUsage>> {
	const usage = new Map<number, ProcessUsage>();
	if (pids.length === 0) return usage;
	const snapshot = await getSnapshot();
	if (!snapshot) return usage;

	for (const root of pids) {
		if (!snapshot.stats.has(root)) continue;
		let memoryBytes = 0;
		let cpuPercent = 0;
		const seen = new Set<number>();
		const pending = [root];
		while (pending.length > 0) {
			const pid = pending.pop()!;
			if (seen.has(pid)) continue;
			seen.add(pid);
			memoryBytes += snapshot.stats.get(pid)?.memoryBytes ?? 0;
			cpuPercent += snapshot.cpuPercentOf?.get(pid) ?? 0;
			pending.push(...(snapshot.childrenOf.get(pid) ?? []));
		}
		usage.set(root, {
			memoryBytes,
			cpuPercent: snapshot.cpuPercentOf ? cpuPercent : undefined,
		});
	}
	return usage;
}

/** Forget previous samples. For tests. */
export function resetProcessUsageSamples(): void {
	latest = null;
	inFlight = null;
	linuxPageSize = null;
}
