// Replays a captured TUI byte stream onto a character grid and returns the
// screen as a terminal would show it.
//
// Why this exists
// ---------------
// Claude paints `/usage` in the alternate screen with a diffing renderer. A
// repaint rewrites only the cells that changed and jumps the cursor over the
// rest (`ESC[17C ESC[2B`), so text that stays on screen is absent from the
// later bytes. Stripping ANSI from such a stream keeps only what each paint
// happened to write: a live capture read the second weekly header as a bare
// "Fable)" because "Current week (" was left standing from the prior frame,
// and its percentage bar lost the same way. Replaying the cursor moves puts
// every cell back where the terminal drew it.
//
// Scope
// -----
// The subset claude's renderer emits: printable text, CR/LF/BS/TAB, cursor
// movement and positioning, erase in line/display, save/restore cursor, and
// the alternate screen. Styling (SGR), mode switches, and OSC/DCS strings are
// consumed and ignored. There is no wrapping or scrolling: the renderer places
// every row itself inside its fixed-size screen, so an unbounded grid yields
// the same picture without the caller having to know the PTY size. Wide
// (double-width) glyphs count as one cell; the renderer re-positions with
// absolute column moves after them, which keeps later text aligned anyway.
//
// Two readers
// -----------
// `replayTerminalScreen()` replays a whole capture at once (`--status`).
// `TerminalScreen` is the same replay fed chunk by chunk, so a run can read its
// live screen at any moment without keeping the bytes that painted it.

const ALT_SCREEN_MODES = new Set([47, 1047, 1049]);

// Sticky so the parser can match in place without slicing the stream.
const CSI_RE = /\x1b\[([?>=<]?)([0-9;:]*)[ -/]*([@-~])/y;

/** True when the capture switched into the alternate screen at any point. */
export function capturedAlternateScreen(raw: string): boolean {
	return /\x1b\[\?(?:47|1047|1049)h/.test(raw);
}

/**
 * Rows a live screen keeps. A main-screen TUI never scrolls this grid (see
 * Scope), so a long turn would grow it without end; past the cap the oldest rows
 * go. claude's renderer only reaches back over the rows it drew last.
 */
export const LIVE_SCREEN_MAX_ROWS = 6000;
const LIVE_SCREEN_TRIM_TO = 4000;

// An escape sequence cut off by the end of a chunk waits for its rest. Past this
// length it is not one claude sends, and it is dropped.
const MAX_PENDING_SEQUENCE = 64 * 1024;

const PARTIAL_CSI_RE = /\x1b(?:\[[?>=<]?[0-9;:]*[ -/]*)?$/y;

/** A terminal screen painted chunk by chunk. */
export class TerminalScreen {
	private grid: string[][] = [];
	private mainGrid: string[][] | null = null;
	private lastAltGrid: string[][] | null = null;
	private row = 0;
	private col = 0;
	private saved = { row: 0, col: 0 };
	/** An escape sequence the last chunk cut off. */
	private pending = '';
	/** text() of the current grid; null once a write has changed it. */
	private cachedText: string | null = null;

	/** `maxRows`: see LIVE_SCREEN_MAX_ROWS. A one-shot replay keeps every row. */
	constructor(private readonly maxRows = LIVE_SCREEN_MAX_ROWS) {}

	/** Paint the next chunk of PTY output. */
	write(data: string): void {
		const raw = this.pending + data;
		this.cachedText = null;
		const rest = raw.slice(this.paint(raw));
		this.pending = rest.length <= MAX_PENDING_SEQUENCE ? rest : '';
		if (this.grid.length > this.maxRows) this.dropOldRows();
	}

	/**
	 * The screen as it reads now, one row per line with trailing blanks trimmed.
	 * Once a TUI has left the alternate screen this is the main screen again.
	 */
	text(): string {
		this.cachedText ??= renderGrid(this.grid);
		return this.cachedText;
	}

	/**
	 * The last panel drawn: the alternate screen when the stream entered one and
	 * later left it, else the screen as it reads now.
	 */
	panelText(): string {
		return this.mainGrid === null && this.lastAltGrid !== null
			? renderGrid(this.lastAltGrid)
			: this.text();
	}

	private line(r: number): string[] {
		while (this.grid.length <= r) this.grid.push([]);
		return this.grid[r];
	}

	private dropOldRows(): void {
		const dropped = this.grid.length - LIVE_SCREEN_TRIM_TO;
		this.grid.splice(0, dropped);
		this.row = Math.max(0, this.row - dropped);
		this.saved.row = Math.max(0, this.saved.row - dropped);
	}

	// Paints `raw` and returns how far it got, which is short of the end only when
	// the last escape sequence is incomplete.
	private paint(raw: string): number {
		let i = 0;
		while (i < raw.length) {
			const ch = raw[i];

			if (ch === '\x1b') {
				PARTIAL_CSI_RE.lastIndex = i;
				if (PARTIAL_CSI_RE.test(raw)) return i;
				const next = raw[i + 1];
				if (next === '[') {
					CSI_RE.lastIndex = i;
					const m = CSI_RE.exec(raw);
					if (!m) {
						i += 2;
						continue;
					}
					i = CSI_RE.lastIndex;
					const [, prefix, rawParams, final] = m;
					const params = rawParams.split(/[;:]/).map((p) => (p === '' ? 0 : parseInt(p, 10)));
					const n = Math.max(1, params[0] || 1);

					if (prefix === '?') {
						if ((final === 'h' || final === 'l') && params.some((p) => ALT_SCREEN_MODES.has(p))) {
							if (final === 'h' && this.mainGrid === null) {
								this.mainGrid = this.grid;
								this.grid = [];
							} else if (final === 'l' && this.mainGrid !== null) {
								this.lastAltGrid = this.grid;
								this.grid = this.mainGrid;
								this.mainGrid = null;
							}
						}
						continue;
					}
					if (prefix !== '') continue;

					switch (final) {
						case 'A':
							this.row = Math.max(0, this.row - n);
							break;
						case 'B':
						case 'e':
							this.row += n;
							break;
						case 'C':
						case 'a':
							this.col += n;
							break;
						case 'D':
							this.col = Math.max(0, this.col - n);
							break;
						case 'E':
							this.row += n;
							this.col = 0;
							break;
						case 'F':
							this.row = Math.max(0, this.row - n);
							this.col = 0;
							break;
						case 'G':
						case '`':
							this.col = n - 1;
							break;
						case 'd':
							this.row = n - 1;
							break;
						case 'H':
						case 'f':
							this.row = Math.max(1, params[0] || 1) - 1;
							this.col = Math.max(1, params[1] || 1) - 1;
							break;
						case 'K': {
							const cells = this.line(this.row);
							if (params[0] === 1) {
								for (let k = 0; k <= this.col; k++) cells[k] = ' ';
							} else if (params[0] === 2) {
								cells.length = 0;
							} else if (cells.length > this.col) {
								cells.length = this.col;
							}
							break;
						}
						case 'J':
							if (params[0] === 1) {
								for (let r = 0; r < this.row; r++) this.line(r).length = 0;
								const cells = this.line(this.row);
								for (let k = 0; k <= this.col; k++) cells[k] = ' ';
							} else if (params[0] === 2 || params[0] === 3) {
								this.grid.length = 0;
							} else {
								const cells = this.line(this.row);
								if (cells.length > this.col) cells.length = this.col;
								if (this.grid.length > this.row + 1) this.grid.length = this.row + 1;
							}
							break;
						case 'X': {
							const cells = this.line(this.row);
							for (let k = this.col; k < this.col + n; k++) cells[k] = ' ';
							break;
						}
						case 's':
							this.saved = { row: this.row, col: this.col };
							break;
						case 'u':
							({ row: this.row, col: this.col } = this.saved);
							break;
						// SGR, device queries, scroll regions, and the rest carry no text.
					}
					continue;
				}

				if (next === ']' || next === 'P' || next === '_' || next === '^') {
					// OSC / DCS / APC / PM string: runs to BEL or ST (ESC \).
					let end = i + 2;
					while (
						end < raw.length &&
						raw[end] !== '\x07' &&
						!(raw[end] === '\x1b' && raw[end + 1] === '\\')
					) {
						end++;
					}
					if (end >= raw.length) return i;
					i = raw[end] === '\x07' ? end + 1 : end + 2;
					continue;
				}
				if (next === '7') {
					this.saved = { row: this.row, col: this.col };
				} else if (next === '8') {
					({ row: this.row, col: this.col } = this.saved);
				} else if (next === 'M') {
					this.row = Math.max(0, this.row - 1);
				} else if (next === 'D') {
					this.row++;
				} else if (next === 'E') {
					this.row++;
					this.col = 0;
				} else if (next === 'c') {
					this.grid.length = 0;
					this.row = 0;
					this.col = 0;
				} else if (next === '(' || next === ')' || next === '*' || next === '+') {
					if (i + 2 >= raw.length) return i;
					i++; // charset designation carries one extra byte
				}
				i += 2;
				continue;
			}

			if (ch === '\r') {
				this.col = 0;
			} else if (ch === '\n') {
				this.row++;
				this.col = 0;
			} else if (ch === '\b') {
				this.col = Math.max(0, this.col - 1);
			} else if (ch === '\t') {
				this.col = (Math.floor(this.col / 8) + 1) * 8;
			} else if (ch >= ' ') {
				const glyph = String.fromCodePoint(raw.codePointAt(i) as number);
				this.line(this.row)[this.col] = glyph;
				this.col++;
				i += glyph.length;
				continue;
			}
			i++;
		}
		return i;
	}
}

function renderGrid(grid: string[][]): string {
	return grid
		.map((cells) =>
			Array.from(cells, (cell) => cell ?? ' ')
				.join('')
				.trimEnd()
		)
		.join('\n')
		.replace(/\n+$/, '');
}

/**
 * Replay `raw` and return the visible screen, one row per line with trailing
 * blanks trimmed. When the stream entered the alternate screen and later left
 * it, the LAST alternate screen is returned: that is where a full-screen TUI
 * drew its panel, and quitting the TUI must not erase the reading.
 */
export function replayTerminalScreen(raw: string): string {
	const screen = new TerminalScreen(Number.POSITIVE_INFINITY);
	screen.write(raw);
	return screen.panelText();
}
