/**
 * Renderer-side platform detection helpers.
 *
 * Reads `window.maestro.platform` (set via the Electron preload bridge), which
 * is the only authoritative source in the renderer:
 *   - navigator.userAgent / navigator.platform are unreliable and deprecated.
 *   - `process.platform` is the string 'browser', hard-coded by the renderer's
 *     polyfill (`src/renderer/public/process-shim.js`).
 *
 * Renderer code should prefer these helpers. `src/shared/platformDetection.ts`
 * covers code that also runs in the main process; it reads `process.platform`
 * first (rejecting the 'browser' sentinel) and falls back to this same bridge.
 */

/** The host's `process.platform` value (`darwin`, `win32`, `linux`), or '' when unknown. */
export function getPlatform(): string {
	return (window as any).maestro?.platform ?? '';
}

export function isWindowsPlatform(): boolean {
	return getPlatform() === 'win32';
}

export function isMacOSPlatform(): boolean {
	return getPlatform() === 'darwin';
}

export function isLinuxPlatform(): boolean {
	return getPlatform() === 'linux';
}

/**
 * Whether the page is drawn by WebKit: desktop Safari, and every browser on iOS
 * (Chrome and Firefox there are WebKit too). This is the CLIENT's engine, not the
 * host platform above, so it has to come from the user agent. Electron, Chrome,
 * Edge and Android all carry a `Chrome/` token as well.
 */
export function isWebKitEngine(userAgent: string = navigator.userAgent): boolean {
	return userAgent.includes('AppleWebKit/') && !userAgent.includes('Chrome/');
}

/**
 * The platform's name for its file manager, for use inside a sentence.
 *   darwin (and other/unknown) → "Finder"
 *   win32               → "Explorer"
 *   linux               → "File Manager"
 *
 * Every label below reads the noun from here so a new piece of copy can't
 * hard-code "Finder" and then read wrong on Windows.
 */
export function getFileManagerName(platform: string): string {
	if (platform === 'win32') return 'Explorer';
	if (platform === 'linux') return 'File Manager';
	return 'Finder';
}

/** Same as `getFileManagerName`, resolving the platform from the bridge. */
export function fileManagerName(): string {
	return getFileManagerName(getPlatform());
}

/**
 * Returns the platform-appropriate label for the "reveal in file manager" action.
 *   darwin (and other/unknown) → "Reveal in Finder" (macOS default)
 *   win32               → "Reveal in Explorer" (Windows)
 *   linux               → "Reveal in File Manager" (Linux)
 */
export function getRevealLabel(platform: string): string {
	return `Reveal in ${getFileManagerName(platform)}`;
}

/**
 * Returns the platform-appropriate label for "open folder in file manager".
 *   darwin (and other/unknown) → "Open in Finder"
 *   win32               → "Open in Explorer"
 *   linux               → "Open in File Manager"
 */
export function getOpenInLabel(platform: string): string {
	return `Open in ${getFileManagerName(platform)}`;
}
