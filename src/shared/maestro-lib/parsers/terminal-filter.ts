/**
 * Utility functions for cleaning and filtering terminal output
 * Removes control sequences, escape codes, and other non-visible content
 */

/**
 * Filter out shell prompts and command echoes from terminal output
 * This is used in Command Terminal mode to show ONLY stdout/stderr
 *
 * Removes:
 * - Lines that look like shell prompts (e.g., [user:~/path], user@host:~$)
 * - Lines that match the last command sent (command echoes)
 * - Git branch indicators (e.g., (main), (master))
 * - Standalone prompt markers
 */
function filterTerminalPrompts(text: string, lastCommand?: string): string {
	const lines = text.split('\n');
	const filteredLines: string[] = [];

	for (const line of lines) {
		const trimmedLine = line.trim();

		// Skip empty lines
		if (!trimmedLine) {
			continue;
		}

		// Skip lines that look like shell prompts
		// Patterns:
		// - [user:~/path] or [user:~/path]$
		// - user@host:~$
		// - ~/path $
		// - (main) or (master) - git branch indicators alone
		// - Lines ending with $ or # (common prompt endings)
		if (
			/^\[[\w\-\.]+:.*?\]/.test(trimmedLine) || // [user:~/path]
			/^[\w\-\.]+@[\w\-\.]+:.*?[\$#%>]/.test(trimmedLine) || // user@host:~$
			/^~?\/.*?[\$#%>]\s*$/.test(trimmedLine) || // ~/path $
			/^\([\w\-\/]+\)\s*$/.test(trimmedLine) || // (main) alone
			/^[\$#%>]\s*$/.test(trimmedLine) || // Just a prompt character
			/^\[.*?\]\s*\([\w\-\/]+\)\s*[\$#%>]?\s*$/.test(trimmedLine) // [user:~/path] (main) $
		) {
			continue;
		}

		// Skip command echoes (lines that match the last command sent)
		if (lastCommand && trimmedLine === lastCommand) {
			continue;
		}

		// Remove git branch indicators from the line (e.g., " (main)" or "(main) ")
		let cleanedLine = line.replace(/\s*\([\w\-\/]+\)\s*/g, ' ');

		// Remove trailing prompt characters if present
		cleanedLine = cleanedLine.replace(/[\$#%>]\s*$/, '');

		// If after all cleaning the line is empty, skip it
		if (cleanedLine.trim()) {
			filteredLines.push(cleanedLine);
		}
	}

	return filteredLines.join('\n');
}

/**
 * Strip terminal control sequences from raw PTY output
 * This removes:
 * - OSC sequences (Operating System Commands) like title changes
 * - CSI sequences (Control Sequence Introducer) like cursor positioning
 * - SGR sequences (Select Graphic Rendition) that aren't visible content
 * - Shell prompt markers and other non-content control codes
 * - Shell prompts (for terminal mode only)
 * - Command echoes (for terminal mode only)
 * - Git branch indicators (for terminal mode only)
 *
 * @param text - Raw terminal output
 * @param lastCommand - Last command sent to terminal (for filtering echoes)
 * @param isTerminal - Whether this is terminal mode (enables aggressive filtering)
 *
 * Note: This preserves ANSI color codes which are handled by ansi-to-html in the renderer
 */
/**
 * Precompiled regex guards and patterns for terminal control stripping.
 * Keeping these at module scope avoids re-creating regex instances and lets
 * `stripControlSequences` short-circuit plain output with zero allocations.
 */
const HAS_CONTROL_OR_ESC_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const HAS_STRIP_TARGET_RE = /[\x00-\x08\x0B-\x1F\u00AD]/;
const HAS_STRIPPABLE_CONTROL_RE = /[\x00-\x08\x0B-\x0C\x0E-\x1A\x1C-\x1F]/;

const OSC_SEQUENCE_RE = /\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g;
const CSI_SEQUENCE_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const KEYPAD_MODE_RE = /\x1b[=>]/g;
const OSC_133_RE = /\x1b\]133;[^\x07\x1b]*(\x07|\x1b\\)/g;
const OSC_1337_RE = /\x1b\]1337;[^\x07\x1b]*(\x07|\x1b\\)/g;
const OSC_7_RE = /\x1b\]7;[^\x07\x1b]*(\x07|\x1b\\)/g;
const OSC_NUMBERED_RE = /\x1b\][0-9];[^\x07\x1b]*(\x07|\x1b\\)/g;
const CHARSET_SEQUENCE_RE = /\x1b[()][AB012]/g;

const BARE_1337_BEL_RE = /\]1337;[^\x07]*\x07/g;
const BARE_133_BEL_RE = /\]133;[^\x07]*\x07/g;
const BARE_7_BEL_RE = /\]7;[^\x07]*\x07/g;
const BARE_1337_CHAIN_RE = /\]1337;[^\]\x07\x1b]*(?=\])/g;
const BARE_133_CHAIN_RE = /\]133;[^\]\x07\x1b]*(?=\])/g;
const BARE_7_CHAIN_RE = /\]7;[^\]\x07\x1b]*(?=\])/g;
const BARE_1337_VERSION_RE = /\]1337;ShellIntegrationVersion=[\d;a-zA-Z=]*/g;
const BARE_1337_PROP_RE = /\]1337;(?:RemoteHost|CurrentDir|User|HostName)=[^\/\]\x07\{]*/g;
const BARE_1337_EOL_RE = /^\]1337;[^\]\x07]*$/g;
const BARE_133_EOL_RE = /^\]133;[^\]\x07]*$/g;
const BARE_7_EOL_RE = /^\]7;[^\]\x07]*$/g;

const SOFT_HYPHEN_RE = /\u00AD/g;
const CRLF_RE = /\r\n/g;
const STRIPPABLE_CONTROL_RE = /[\x00-\x08\x0B-\x0C\x0E-\x1A\x1C-\x1F]/g;

function hasBareShellIntegration(text: string): boolean {
	return text.indexOf(']') !== -1 && (text.indexOf(']133') !== -1 || text.indexOf(']7;') !== -1);
}

export function stripControlSequences(
	text: string,
	lastCommand?: string,
	isTerminal: boolean = false
): string {
	// Fast path: plain text with no control/ESC/CR/soft-hyphen bytes and no bare
	// shell-integration markers needs zero regex replacement passes.
	if (!HAS_STRIP_TARGET_RE.test(text) && !hasBareShellIntegration(text)) {
		return isTerminal ? filterTerminalPrompts(text, lastCommand) : text;
	}

	let cleaned = text;

	// Escape-prefixed sequences (OSC, CSI, keypad toggles, numbered OSC)
	if (cleaned.indexOf('\x1b') !== -1) {
		// Remove OSC (Operating System Command) sequences: ESC ] ... (BEL or ST)
		cleaned = cleaned.replace(OSC_SEQUENCE_RE, '');

		// Remove CSI (Control Sequence Introducer) sequences that aren't color codes.
		// This also strips DEC private-mode toggles like ESC[?1h and bracketed paste.
		cleaned = cleaned.replace(CSI_SEQUENCE_RE, (sequence) =>
			sequence.endsWith('m') ? sequence : ''
		);

		// Remove standalone escape sequences used for keypad/application mode switching.
		cleaned = cleaned.replace(KEYPAD_MODE_RE, '');

		// Remove shell integration markers (VSCode, iTerm2, etc.) and numbered OSC
		if (cleaned.indexOf('\x1b]') !== -1) {
			cleaned = cleaned
				.replace(OSC_133_RE, '')
				.replace(OSC_1337_RE, '')
				.replace(OSC_7_RE, '')
				.replace(OSC_NUMBERED_RE, '');
		}
	}

	// Remove BARE shell integration sequences (without ESC prefix)
	// SSH interactive shells emit these when .zshrc/.bashrc loads shell integration
	if (hasBareShellIntegration(cleaned)) {
		// Process BEL-terminated sequences first
		cleaned = cleaned
			.replace(BARE_1337_BEL_RE, '')
			.replace(BARE_133_BEL_RE, '')
			.replace(BARE_7_BEL_RE, '')
			// Handle chained sequences (followed by another ])
			.replace(BARE_1337_CHAIN_RE, '')
			.replace(BARE_133_CHAIN_RE, '')
			.replace(BARE_7_CHAIN_RE, '')
			// Handle last sequence in chain (ShellIntegrationVersion followed by content)
			.replace(BARE_1337_VERSION_RE, '')
			.replace(BARE_1337_PROP_RE, '')
			// Handle sequences at end of string
			.replace(BARE_1337_EOL_RE, '')
			.replace(BARE_133_EOL_RE, '')
			.replace(BARE_7_EOL_RE, '');
	}

	// Remove soft hyphen and other invisible formatting
	if (cleaned.indexOf('\u00AD') !== -1) {
		cleaned = cleaned.replace(SOFT_HYPHEN_RE, '');
	}

	// Remove carriage returns that are followed by newlines (Windows-style)
	// But keep standalone \r for terminal overwrites
	if (cleaned.indexOf('\r') !== -1) {
		cleaned = cleaned.replace(CRLF_RE, '\n');
	}

	// Remove any remaining standalone escape sequences without parameters after
	// bare-marker and CRLF passes so text split by a charset reset cannot form a
	// spurious bare marker.
	if (cleaned.indexOf('\x1b') !== -1) {
		cleaned = cleaned.replace(CHARSET_SEQUENCE_RE, '');
	}

	// Remove BEL (\x07) and other control characters except newline, tab, CR, and ANSI ESC
	if (HAS_STRIPPABLE_CONTROL_RE.test(cleaned)) {
		cleaned = cleaned.replace(STRIPPABLE_CONTROL_RE, '');
	}

	// For terminal mode, apply aggressive filtering to show ONLY command output
	if (isTerminal) {
		cleaned = filterTerminalPrompts(cleaned, lastCommand);
	}

	return cleaned;
}

/**
 * Strip ALL ANSI escape codes from text (including color codes).
 * This is more aggressive than stripControlSequences and removes everything.
 * Use this for stderr from AI agents where we don't want any formatting.
 *
 * NOTE: This is intentionally more comprehensive than shared/stringUtils.stripAnsiCodes().
 * The shared version handles basic SGR color/style codes (sufficient for UI display cleanup).
 * This version also handles: OSC sequences, character set selection, BEL, and control chars.
 * This comprehensive version is needed for raw terminal output from AI agents.
 *
 * @see src/shared/stringUtils.ts for the basic version
 */
export function stripAllAnsiCodes(text: string): string {
	// Fast path: plain UTF-8 / JSON text without control or ESC bytes needs no regex pass.
	if (!HAS_CONTROL_OR_ESC_RE.test(text)) {
		return text;
	}

	let cleaned = text;
	// Remove all ANSI escape sequences including color codes only when ESC is present.
	// Format: ESC [ ... final byte (CSI sequences, including DEC private modes)
	// Format: ESC ] ... BEL/ST (OSC sequences)
	if (cleaned.indexOf('\x1b') !== -1) {
		cleaned = cleaned
			.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // All CSI sequences
			.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '') // OSC sequences
			.replace(/\x1b[=>]/g, '') // Keypad/application mode toggles
			.replace(/\x1b[()][AB012]/g, ''); // Character set selection
	}
	// Strips BEL (\x07) and all other control chars except \t (\x09), \n (\x0A), \r (\x0D), and ESC (\x1B).
	return cleaned.replace(/[\x00-\x08\x0B-\x0C\x0E-\x1A\x1C-\x1F]/g, '');
}

/**
 * Detect if a line is likely a command echo in terminal output
 * This helps identify when the terminal is echoing back the command the user typed
 *
 * @internal This function is exported for testing purposes only.
 * It is not used in production code - the echo detection logic is
 * handled within filterTerminalPrompts() instead.
 */
export function isCommandEcho(line: string, lastCommand?: string): boolean {
	if (!lastCommand) return false;

	const trimmedLine = line.trim();
	const trimmedCommand = lastCommand.trim();

	// Exact match
	if (trimmedLine === trimmedCommand) return true;

	// Line starts with the command (may have prompt prefix)
	if (trimmedLine.endsWith(trimmedCommand)) return true;

	return false;
}

/**
 * Extract the actual command from user input (without prompt)
 *
 * @internal This function is exported for testing purposes only.
 * It is not used in production code.
 */
export function extractCommand(input: string): string {
	// Remove common prompt patterns from the beginning
	const withoutPrompt = input.replace(/^[^$#%>]*[$#%>]\s*/, '');
	return withoutPrompt.trim();
}
