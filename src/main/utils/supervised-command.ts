/**
 * Wrap a command so that nothing it started outlives it.
 *
 * A check that starts a server in the background and forgets it would leave one
 * behind per iteration. On this machine's POSIX side the caller kills the
 * process group. The two places a caller cannot do that from outside are here:
 * an SSH host, where the group is only visible remotely, and Windows, where a
 * dead parent leaves no way to find its children.
 */

import type { ShellSpawn } from './shell-command-runner';

/** The exit code that, with its marker, stands for a remote command's own 255. */
export const REMOTE_EXIT_255_STAND_IN = 254;

/** The exit code that, with its marker, says a Windows command was not run. */
export const WINDOWS_NOT_RUN_EXIT = 1;

/**
 * True when the wrapper printed `marker`. Only a line of its own counts: a
 * command that lists processes prints the wrapper's arguments, marker included.
 */
export function printedMarker(output: string, marker: string): boolean {
	return output.split(/\r?\n/).includes(marker);
}

/** How long background processes get to finish by themselves over SSH, in quarter seconds. */
const REMOTE_GRACE_TRIES = 8;

/**
 * `$1` is the command, `$2` the marker. Runs as the recorded remote pid and
 * stays alive for the whole command, so a Stop always finds a live group to
 * signal. ssh also uses 255 for "could not connect", so a command's own 255 is
 * reported as another code plus the marker.
 */
const REMOTE_SUPERVISOR = `bash -c "$1"
code=$?
left() {
	found=1
	list=$(ps -axo pid=,pgid= 2>/dev/null)
	while read -r pid group; do
		[ "$group" = "$$" ] && [ "$pid" != "$$" ] && kill -0 "$pid" 2>/dev/null || continue
		found=0
		[ -n "$1" ] && kill -KILL "$pid" 2>/dev/null
	done <<< "$list"
	return $found
}
tries=0
while [ $tries -lt ${REMOTE_GRACE_TRIES} ] && left; do sleep 0.25; tries=$((tries+1)); done
left kill
[ "$code" = 255 ] && { printf '\\n%s\\n' "$2" >&2; code=${REMOTE_EXIT_255_STAND_IN}; }
exit "$code"`;

/** Arguments for a remote `bash` that supervises `command`. */
export function remoteSupervisorArgs(command: string, exit255Marker: string): string[] {
	return ['-c', REMOTE_SUPERVISOR, 'maestro-verify', command, exit255Marker];
}

/** PowerShell also ends a single-quoted string at a typographic single quote. */
const psQuote = (text: string): string =>
	`'${text.replace(/['\u2018\u2019\u201a\u201b]/g, '$&$&')}'`;

/**
 * Run a local Windows command inside a job object that ends every process in it
 * when the wrapper exits or is killed. The command line cmd.exe gets is the one
 * Node's `shell: true` builds.
 *
 * Prints `notRunMarker` and exits without running the command when the job
 * cannot be set up (PowerShell's constrained language mode, for one), so the
 * caller can run it without one.
 */
export function windowsJobSpawn(
	target: ShellSpawn,
	command: string,
	notRunMarker: string
): ShellSpawn {
	const systemRoot = process.env.SystemRoot || 'C:\\Windows';
	const script = `$ErrorActionPreference = 'Stop'
try {
	$api = Add-Type -PassThru -Namespace Maestro -Name Job -MemberDefinition '
[DllImport("kernel32.dll")] public static extern IntPtr CreateJobObject(IntPtr attributes, IntPtr name);
[DllImport("kernel32.dll")] public static extern bool SetInformationJobObject(IntPtr job, int kind, IntPtr info, int size);
[DllImport("kernel32.dll")] public static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
[DllImport("kernel32.dll")] public static extern IntPtr GetCurrentProcess();'
	$memory = [Runtime.InteropServices.Marshal]
	# JOBOBJECT_EXTENDED_LIMIT_INFORMATION, all zero but LimitFlags = KILL_ON_JOB_CLOSE.
	$size = if ([IntPtr]::Size -eq 8) { 144 } else { 112 }
	$info = $memory::AllocHGlobal($size)
	for ($i = 0; $i -lt $size; $i += 4) { $memory::WriteInt32($info, $i, 0) }
	$memory::WriteInt32($info, 16, 0x2000)
	$job = $api::CreateJobObject([IntPtr]::Zero, [IntPtr]::Zero)
	if (-not $api::SetInformationJobObject($job, 9, $info, $size)) { throw 'limits' }
	if (-not $api::AssignProcessToJobObject($job, $api::GetCurrentProcess())) { throw 'assign' }
	$start = New-Object Diagnostics.ProcessStartInfo
	$start.FileName = if ($env:ComSpec) { $env:ComSpec } else { 'cmd.exe' }
	$start.Arguments = ${psQuote(`/d /s /c "${command}"`)}
	$start.UseShellExecute = $false
	$process = [Diagnostics.Process]::Start($start)
} catch {
	# A cmdlet, because constrained language mode refuses [Console] as well.
	Write-Output ${psQuote(notRunMarker)}
	exit ${WINDOWS_NOT_RUN_EXIT}
}
$process.WaitForExit()
exit $process.ExitCode`;
	return {
		...target,
		// By full path: a bare name is looked up in the project directory first.
		command: `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
		args: ['-NoProfile', '-NonInteractive', '-Command', script],
		shell: false,
	};
}
