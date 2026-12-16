// Read and write typography settings from the CLI.
//
// `settings set fontFamily ...` could already write these keys, but only if you
// knew the key names, the empty-string-means-inherit convention, and which of
// the ten keys go together. These verbs address the SURFACE instead - the same
// noun the Settings tab uses - and validate against the shared registry, so a
// scripted demo or screenshot setup can put the app in a known typographic
// state in one line.

import { readSettingValue, writeSettingValue } from '../services/storage';
import { formatError, formatSuccess, formatWarning } from '../output/formatter';
import { emitJsonl } from '../output/jsonl';
import {
	TYPOGRAPHY_SURFACE_LIST,
	clampFontZoom,
	clampSurfaceFontSize,
	resolveSurfaceFontSize,
	resolveInheritRoot,
	resolveInheritedFont,
	resolveTypographySurface,
	canInherit,
	inheritValueForRoot,
	TYPOGRAPHY_ROOTS,
	SURFACE_FONT_SIZE_MAX,
	SURFACE_FONT_SIZE_MIN,
} from '../../shared/typography';
import { resolveSurfaceFont, withMonoFallback } from '../../shared/fontStack';
import {
	TYPOGRAPHY_PRESETS,
	TYPOGRAPHY_PRESET_IDS,
	matchTypographyPreset,
	type TypographyPresetFonts,
	type TypographyPresetId,
	type TypographyPresetSizes,
} from '../../shared/typographyPresets';
import { BUNDLED_FONTS } from '../../shared/bundledFonts';
import { ExitCode } from '../exit-codes';

interface DisplayFontOptions {
	json?: boolean;
}

function readFonts(): TypographyPresetFonts {
	return {
		fontFamily: String(readSettingValue('fontFamily') ?? ''),
		chatFontFamily: String(readSettingValue('chatFontFamily') ?? ''),
		terminalFontFamily: String(readSettingValue('terminalFontFamily') ?? ''),
		filePreviewFontFamily: String(readSettingValue('filePreviewFontFamily') ?? ''),
		documentGraphFontFamily: String(readSettingValue('documentGraphFontFamily') ?? ''),
		fileEditorFontFamily: String(readSettingValue('fileEditorFontFamily') ?? ''),
	};
}

function readSizes(): TypographyPresetSizes {
	return {
		fontSize: Number(readSettingValue('fontSize') ?? 14),
		chatFontSize: Number(readSettingValue('chatFontSize') ?? 0),
		terminalFontSize: Number(readSettingValue('terminalFontSize') ?? 0),
		filePreviewFontSize: Number(readSettingValue('filePreviewFontSize') ?? 0),
		documentGraphFontSize: Number(readSettingValue('documentGraphFontSize') ?? 0),
		fileEditorFontSize: Number(readSettingValue('fileEditorFontSize') ?? 0),
	};
}

/** `display font` with no surface - show every surface's resolved typography. */
export function displayFontList(options: DisplayFontOptions): void {
	try {
		const fonts = readFonts();
		const sizes = readSizes();
		const zoom = clampFontZoom(Number(readSettingValue('fontZoom') ?? 1));
		const baseSize = sizes.fontSize;
		const preset = matchTypographyPreset(fonts, sizes);

		const rows = TYPOGRAPHY_SURFACE_LIST.map((spec) => {
			const rawFont = (fonts as unknown as Record<string, string>)[spec.fontKey] ?? '';
			const rawSize = Number((sizes as unknown as Record<string, number>)[spec.sizeKey] ?? 0);
			// The root this surface follows, for the "(inherits X)" note - kept
			// separate from effectiveFont below, which must stay the actual family
			// that renders so JSON consumers can answer "what am I looking at"
			// without also parsing a human-readable label out of it.
			const inheritsFrom = canInherit(spec) ? resolveInheritRoot(rawFont) : null;
			const effectiveFont = canInherit(spec)
				? resolveSurfaceFont(
						resolveInheritedFont(rawFont, {
							interface: fonts.fontFamily,
							terminal: fonts.terminalFontFamily,
						}),
						fonts.fontFamily
					)
				: withMonoFallback(fonts.fontFamily);
			return {
				surface: spec.id,
				label: spec.label,
				font: rawFont,
				inheritsFrom,
				// What actually renders, so the output answers "what am I looking
				// at" rather than only "what is stored".
				effectiveFont,
				size: rawSize,
				effectiveSize: resolveSurfaceFontSize(
					canInherit(spec) ? rawSize : baseSize,
					baseSize,
					zoom
				),
			};
		});

		if (options.json) {
			emitJsonl({ type: 'display-fonts', preset, zoom, surfaces: rows });
			return;
		}

		console.log(`Typography${preset ? ` (preset: ${TYPOGRAPHY_PRESETS[preset].label})` : ''}`);
		console.log(`Zoom: ${Math.round(zoom * 100)}%\n`);
		for (const row of rows) {
			const inheritsNote = row.inheritsFrom ? ` (inherits ${row.inheritsFrom})` : '';
			console.log(`  ${row.label.padEnd(14)} ${row.effectiveFont}${inheritsNote}`);
			console.log(
				`  ${''.padEnd(14)} ${row.size === 0 ? 'inherit' : `${row.size}px`} -> renders at ${row.effectiveSize}px\n`
			);
		}
		console.log('Surfaces: ' + TYPOGRAPHY_SURFACE_LIST.map((s) => s.id).join(', '));
	} catch (error) {
		console.error(formatError(error instanceof Error ? error.message : String(error)));
		process.exitCode = ExitCode.GeneralError;
	}
}

/** `display font <surface> [value]` - read or set one surface's family. */
export function displayFont(
	surface: string,
	value: string | undefined,
	options: DisplayFontOptions
): void {
	try {
		const spec = resolveTypographySurface(surface);
		if (!spec) {
			throw new Error(
				`Unknown surface "${surface}". Expected one of: ${TYPOGRAPHY_SURFACE_LIST.map((s) => s.id).join(', ')}.`
			);
		}

		if (value === undefined) {
			const current = String(readSettingValue(spec.fontKey) ?? '');
			const root = resolveInheritRoot(current);
			if (options.json) {
				emitJsonl({ type: 'display-font', surface: spec.id, font: current, inheritsFrom: root });
			} else {
				console.log(root ? `(inherits the ${root} font)` : current);
			}
			return;
		}

		// `inherit` and `inherit:<root>` are the spellings of the sentinels, which
		// are otherwise awkward to pass through a shell: the empty string is easy
		// to confuse with "unset", and `@terminal` needs quoting in most shells.
		// Bare `inherit` keeps meaning the interface, so existing scripts are
		// unaffected.
		const raw = value.trim();
		const inheritMatch = /^inherit(?::(.+))?$/i.exec(raw);
		let normalized = raw;
		if (inheritMatch) {
			const requested = (inheritMatch[1] ?? 'interface').toLowerCase();
			const root = TYPOGRAPHY_ROOTS.find((candidate) => candidate === requested);
			if (!root) {
				throw new Error(
					`Unknown inherit source "${inheritMatch[1]}". Expected one of: ${TYPOGRAPHY_ROOTS.join(', ')}.`
				);
			}
			if (!spec.inheritsFrom.includes(root)) {
				throw new Error(
					spec.inheritsFrom.length === 0
						? `The ${spec.label} font is a root every other surface can follow, so it cannot itself inherit.`
						: `The ${spec.label} font cannot follow the ${root} font. It may follow: ${spec.inheritsFrom.join(', ')}.`
				);
			}
			normalized = inheritValueForRoot(root);
		}

		writeSettingValue(spec.fontKey, normalized);

		if (options.json) {
			emitJsonl({ type: 'display-font-set', surface: spec.id, font: normalized });
			return;
		}
		// Checked via resolveInheritRoot, not truthiness: INHERIT_TERMINAL
		// ('@terminal') is itself a non-empty string, so a plain `normalized ?`
		// took this branch for "inherit:terminal" too and printed the raw
		// sentinel as if it were a font name instead of the inheritance message.
		const inheritsRoot = resolveInheritRoot(normalized);
		console.log(
			formatSuccess(
				inheritsRoot
					? `${spec.label} font now inherits the ${inheritsRoot} font`
					: `${spec.label} font set to "${normalized}"`
			)
		);
		// A bundled font is guaranteed to render; anything else may silently
		// fall back, and the CLI has no way to check what is installed. Gated on
		// !inheritsRoot for the same reason as the message above: '@terminal' is
		// not a font name, so it must not trip the "not bundled" warning either.
		if (
			normalized &&
			!inheritsRoot &&
			!BUNDLED_FONTS.some((f) => f.name.toLowerCase() === normalized.toLowerCase())
		) {
			console.error(
				formatWarning(
					`"${normalized}" is not bundled with Maestro, so it renders only if installed. Run "maestro-cli display fonts" to list guaranteed fonts.`
				)
			);
		}
	} catch (error) {
		console.error(formatError(error instanceof Error ? error.message : String(error)));
		process.exitCode = ExitCode.GeneralError;
	}
}

/** `display size <surface> [px|inherit]` - read or set one surface's size. */
export function displayFontSize(
	surface: string,
	value: string | undefined,
	options: DisplayFontOptions
): void {
	try {
		const spec = resolveTypographySurface(surface);
		if (!spec) {
			throw new Error(
				`Unknown surface "${surface}". Expected one of: ${TYPOGRAPHY_SURFACE_LIST.map((s) => s.id).join(', ')}.`
			);
		}

		if (value === undefined) {
			const stored = Number(readSettingValue(spec.sizeKey) ?? 0);
			if (options.json) {
				emitJsonl({ type: 'display-size', surface: spec.id, size: stored });
			} else {
				console.log(stored === 0 ? 'inherit' : `${stored}px`);
			}
			return;
		}

		const wantsInherit = value.trim().toLowerCase() === 'inherit';
		if (wantsInherit && !canInherit(spec)) {
			throw new Error(
				`The ${spec.label} size is the base every other surface inherits, so it cannot itself inherit.`
			);
		}

		let next: number;
		if (wantsInherit) {
			next = 0;
		} else {
			const parsed = Number(value.replace(/px$/i, '').trim());
			if (!Number.isFinite(parsed)) {
				throw new Error(`"${value}" is not a size. Pass a number of pixels, or "inherit".`);
			}
			next = clampSurfaceFontSize(parsed);
			if (next === 0) {
				throw new Error(
					`Size must be between ${SURFACE_FONT_SIZE_MIN} and ${SURFACE_FONT_SIZE_MAX} px.`
				);
			}
		}

		writeSettingValue(spec.sizeKey, next);

		if (options.json) {
			emitJsonl({ type: 'display-size-set', surface: spec.id, size: next });
			return;
		}
		console.log(
			formatSuccess(
				next === 0
					? `${spec.label} size now inherits the interface size`
					: `${spec.label} size set to ${next}px`
			)
		);
	} catch (error) {
		console.error(formatError(error instanceof Error ? error.message : String(error)));
		process.exitCode = ExitCode.GeneralError;
	}
}

/** `display zoom [percent]` - read or set the global multiplier. */
export function displayZoom(value: string | undefined, options: DisplayFontOptions): void {
	try {
		const current = clampFontZoom(Number(readSettingValue('fontZoom') ?? 1));

		if (value === undefined) {
			if (options.json) emitJsonl({ type: 'display-zoom', zoom: current });
			else console.log(`${Math.round(current * 100)}%`);
			return;
		}

		// Accept both "125%" and "1.25" - a percentage is what the Settings row
		// shows, a multiplier is what gets stored.
		const trimmed = value.trim();
		const raw = Number(trimmed.replace(/%$/, ''));
		if (!Number.isFinite(raw)) {
			throw new Error(`"${value}" is not a zoom level. Pass e.g. 125% or 1.25.`);
		}
		const next = clampFontZoom(trimmed.endsWith('%') || raw > 5 ? raw / 100 : raw);

		writeSettingValue('fontZoom', next);
		if (options.json) emitJsonl({ type: 'display-zoom-set', zoom: next });
		else console.log(formatSuccess(`Zoom set to ${Math.round(next * 100)}%`));
	} catch (error) {
		console.error(formatError(error instanceof Error ? error.message : String(error)));
		process.exitCode = ExitCode.GeneralError;
	}
}

/** `display preset <default|hacker|maesbro>` - the CLI form of Factory Reset Fonts. */
export function displayPreset(id: string | undefined, options: DisplayFontOptions): void {
	try {
		if (id === undefined) {
			const preset = matchTypographyPreset(readFonts(), readSizes());
			if (options.json) emitJsonl({ type: 'display-preset', preset });
			else console.log(preset ?? '(customized - matches neither preset)');
			return;
		}

		const normalized = id.trim().toLowerCase() as TypographyPresetId;
		if (!TYPOGRAPHY_PRESET_IDS.includes(normalized)) {
			throw new Error(
				`Unknown preset "${id}". Expected one of: ${TYPOGRAPHY_PRESET_IDS.join(', ')}.`
			);
		}

		const preset = TYPOGRAPHY_PRESETS[normalized];
		// Writes fonts AND sizes, exactly like the in-app Factory Reset. Zoom is
		// left alone: it is an accessibility accommodation, not part of the look.
		for (const [key, value] of Object.entries({ ...preset.fonts, ...preset.sizes })) {
			writeSettingValue(key, value);
		}

		if (options.json) {
			emitJsonl({ type: 'display-preset-set', preset: normalized });
			return;
		}
		console.log(formatSuccess(`Typography reset to ${preset.label}: ${preset.tagline}`));
	} catch (error) {
		console.error(formatError(error instanceof Error ? error.message : String(error)));
		process.exitCode = ExitCode.GeneralError;
	}
}

/** `display fonts` - list the families guaranteed to be available. */
export function displayFontsCatalog(options: DisplayFontOptions): void {
	if (options.json) {
		emitJsonl({ type: 'display-font-catalog', fonts: BUNDLED_FONTS });
		return;
	}
	console.log('Fonts bundled with Maestro (always available, no install needed):\n');
	for (const kind of ['mono', 'sans', 'serif'] as const) {
		const group = BUNDLED_FONTS.filter((f) => f.kind === kind);
		if (group.length === 0) continue;
		const heading = kind === 'mono' ? 'Monospace' : kind === 'sans' ? 'Proportional' : 'Serif';
		console.log(`  ${heading}`);
		for (const font of group) {
			const note = font.substituteFor
				? `  (metric-compatible with ${font.substituteFor})`
				: font.note
					? `  (${font.note})`
					: '';
			console.log(`    ${font.name}${note}`);
		}
		console.log('');
	}
	console.log('Any other installed font can be used too - pass its name to "display font".');
}
