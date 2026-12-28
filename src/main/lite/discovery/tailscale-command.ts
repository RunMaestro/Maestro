import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

/** Re-resolve after installation: the running app's PATH may predate the installer. */
export function tailscaleExecutable(): string {
	const override = process.env.TAILSCALE_BIN?.trim();
	if (override && existsSync(override)) {
		return path.isAbsolute(override) ? override : path.resolve(override);
	}
	if (process.platform === 'win32') {
		const installed = path.join(
			process.env.ProgramFiles || 'C:\\Program Files',
			'Tailscale',
			'tailscale.exe'
		);
		if (existsSync(installed)) return installed;
	}
	if (process.platform === 'darwin') {
		const candidates = [
			'/Applications/Tailscale.app/Contents/MacOS/Tailscale',
			path.posix.join(homedir(), 'Applications', 'Tailscale.app', 'Contents', 'MacOS', 'Tailscale'),
			'/opt/homebrew/bin/tailscale',
			'/usr/local/bin/tailscale',
			'/opt/local/bin/tailscale',
		];
		for (const candidate of candidates) {
			if (existsSync(candidate)) return candidate;
		}
	}
	return 'tailscale';
}

/** Open only the installed vendor application, never an arbitrary path supplied by a peer. */
export function tailscaleApplication(): string | undefined {
	if (process.platform === 'win32') {
		const installed = path.join(
			process.env.ProgramFiles || 'C:\\Program Files',
			'Tailscale',
			'tailscale-ipn.exe'
		);
		return existsSync(installed) ? installed : undefined;
	}
	if (process.platform === 'darwin') {
		const candidates = [
			'/Applications/Tailscale.app',
			path.posix.join(homedir(), 'Applications', 'Tailscale.app'),
		];
		for (const candidate of candidates) {
			if (existsSync(candidate)) return candidate;
		}
	}
	return undefined;
}

export const tailscaleInstallUrl = () =>
	'https://tailscale.com/download/' +
	(process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'mac' : 'linux');
