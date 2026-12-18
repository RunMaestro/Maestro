import path from 'path';

export interface ResolveAppImageOptions {
	appImage?: string | undefined;
	appDir?: string | undefined;
	execPath?: string;
}

/**
 * Return the AppImage file this process runs from, or null.
 *
 * `APPIMAGE` alone is not enough: the AppImage runtime exports it, so every
 * child process (a deb/rpm build launched from an AppImage terminal, a dev
 * run, or a test run) inherits it. Require `APPDIR` as well, and require the
 * running binary to sit inside that mount.
 */
export function resolveAppImagePath(options: ResolveAppImageOptions = {}): string | null {
	const appImagePath = 'appImage' in options ? options.appImage : process.env.APPIMAGE;
	const appDir = 'appDir' in options ? options.appDir : process.env.APPDIR;
	const execPath = options.execPath ?? process.execPath;
	if (!appImagePath || !appDir) return null;
	const execDir = path.resolve(path.dirname(execPath));
	return execDir === path.resolve(appDir) ? appImagePath : null;
}
