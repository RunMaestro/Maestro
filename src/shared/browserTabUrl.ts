/**
 * What a programmatic "open this in a browser tab" request may carry.
 *
 * Shared by `maestro-cli open-browser` and the `open_browser_tab` WebSocket
 * handler so the two can never disagree about what a URL means. The address
 * bar has its own, looser rules (search fallback) in
 * `src/renderer/utils/browserTabPersistence.ts`.
 *
 * `file:` is opt-in per caller. The same WebSocket handler serves remote web
 * and phone clients, and a remote client must never be able to point the
 * desktop's webview at an arbitrary local file, so the handler allows it only
 * for the CLI socket (`client.cli`).
 */

/** Matches a URL that names its own scheme (`https://`, `file://`). */
const EXPLICIT_SCHEME_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//;

export type OpenBrowserTabUrlResult =
	| { ok: true; url: string; protocol: string }
	| { ok: false; reason: 'invalid' | 'protocol' | 'network-file'; protocol?: string };

export interface ParseOpenBrowserTabUrlOptions {
	/** Scheme prepended to a scheme-less input such as `localhost:3000`. */
	defaultScheme: 'http' | 'https';
	/** Whether `file:` URLs are accepted. Only a local caller may set this. */
	allowFile: boolean;
}

/**
 * Parse and validate a URL for a browser tab. Scheme-less input gets
 * `defaultScheme`; only `http:`, `https:` and (when allowed) `file:` pass.
 */
export function parseOpenBrowserTabUrl(
	input: string,
	options: ParseOpenBrowserTabUrlOptions
): OpenBrowserTabUrlResult {
	const trimmed = input.trim();
	if (!trimmed) return { ok: false, reason: 'invalid' };

	// Require `://` so `localhost:3000` or `example.com:8080` read as a
	// scheme-less host:port rather than an unknown protocol.
	const hasExplicitScheme = EXPLICIT_SCHEME_PATTERN.test(trimmed);
	const candidate = hasExplicitScheme ? trimmed : `${options.defaultScheme}://${trimmed}`;

	let parsed: URL;
	try {
		parsed = new URL(candidate);
	} catch {
		return { ok: false, reason: 'invalid' };
	}

	// A scheme-less input that parses with userinfo (`foo:bar@baz`) is almost
	// certainly malformed, not `user:pass@host`.
	if (!hasExplicitScheme && (parsed.username || parsed.password)) {
		return { ok: false, reason: 'invalid' };
	}

	const { protocol } = parsed;
	if (protocol === 'http:' || protocol === 'https:') {
		return { ok: true, url: parsed.toString(), protocol };
	}
	if (protocol === 'file:' && options.allowFile) {
		// A file URL with a host (`file://server/share`) or a UNC path
		// (`file:////server/share`) reaches over the network, and on Windows
		// that hands the user's NTLM hash to whoever runs the server.
		const isNetwork =
			(parsed.hostname !== '' && parsed.hostname !== 'localhost') ||
			parsed.pathname.startsWith('//');
		if (isNetwork) return { ok: false, reason: 'network-file', protocol };
		return { ok: true, url: parsed.toString(), protocol };
	}
	return { ok: false, reason: 'protocol', protocol };
}

/**
 * The `file://` URL for an absolute local path, each segment percent-encoded
 * so spaces, `#` and `?` survive. Handles POSIX paths and Windows drive paths
 * (`C:\a\b.html` -> `file:///C:/a/b.html`); the drive letter stays unencoded.
 */
export function localPathToFileUrl(absolutePath: string): string {
	const normalizedPath = absolutePath.replace(/\\/g, '/');
	const isWindowsDrivePath = /^[A-Za-z]:/.test(normalizedPath);
	const pathForUrl = isWindowsDrivePath ? `/${normalizedPath}` : normalizedPath;
	const encodedPath = pathForUrl
		.split('/')
		.map((seg, index) => (isWindowsDrivePath && index === 1 ? seg : encodeURIComponent(seg)))
		.join('/');
	return pathForUrl.startsWith('/') ? `file://${encodedPath}` : `file:///${encodedPath}`;
}
