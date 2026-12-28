/**
 * What a bug report needs to say about the app it came from: version, build
 * commit, operating system and architecture. One shape and one text for About
 * Maestro's version plate (click to copy) and `maestro-cli version`.
 */

export interface AppDiagnostics {
	version: string;
	/** The commit the build came from; empty when the build does not know it. */
	commitHash: string;
	/** `process.platform` of the app: `darwin`, `win32`, `linux`. */
	platform: string;
	arch: string;
	/** The OS's own version: `15.2` on macOS, the kernel release elsewhere. */
	osVersion: string;
	electron: string;
}

const PLATFORM_NAMES: Record<string, string> = {
	darwin: 'macOS',
	win32: 'Windows',
	linux: 'Linux',
};

/** The operating system line: `macOS 15.2 (darwin arm64)`. Empty with no platform. */
export function formatAppSystem(info: Partial<AppDiagnostics>): string {
	if (!info.platform) return '';
	const name = PLATFORM_NAMES[info.platform] ?? info.platform;
	const os = info.osVersion ? `${name} ${info.osVersion}` : name;
	return `${os} (${[info.platform, info.arch].filter(Boolean).join(' ')})`;
}

/**
 * The text copied into a bug report. Takes a partial record: a client that
 * could not ask the app still reports the version and commit it was built with.
 */
export function formatAppDiagnostics(info: Partial<AppDiagnostics>): string {
	const lines = [
		`Maestro ${info.version || 'unknown'}${info.commitHash ? ` (${info.commitHash})` : ''}`,
	];
	const system = formatAppSystem(info);
	if (system) lines.push(system);
	if (info.electron) lines.push(`Electron ${info.electron}`);
	return lines.join('\n');
}
