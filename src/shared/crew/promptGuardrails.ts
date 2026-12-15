/**
 * Shared Crew Power User Mode prompt guardrails (`src/shared/crew/promptGuardrails.ts`).
 *
 * Pure, Electron-free, and browser-safe so BOTH the Settings UI (live feedback) and
 * `CrewService` / `SquadDraftService` (server-side enforcement) apply the exact same rules:
 * - Guards against prompt bloat that burns extra tokens on every turn.
 * - Guards against instructions that break Crew's lazy on-demand skill loading.
 * - Ensures `{{personas}}` remains dynamically templated and only allowlisted variables are used.
 */

import { estimateTokenCount } from '../formatters';

export const DEFAULT_CREW_DIRECTIVE_TEMPLATE =
	'Use installed Crew persona skills lazily on demand for: {{personas}} (autonomy={{autonomy}}, verify={{verify}}).';

export const DEFAULT_CREW_AUTO_DIRECTIVE_TEMPLATE =
	'Analyze the request and use Crew (/crew) to dynamically select and lazily load only the minimal installed Crew persona skills needed for this work (autonomy={{autonomy}}, verify={{verify}}).';

export const MAX_CREW_DIRECTIVE_TEMPLATE_CHARS = 320;
export const MAX_CREW_DIRECTIVE_TEMPLATE_TOKENS = 85;
export const MAX_CREW_DIRECTIVE_TEMPLATE_LINES = 3;

export const ALLOWED_CREW_DIRECTIVE_PLACEHOLDERS = [
	'personas',
	'autonomy',
	'verify',
	'preset',
	'waves',
	'mode',
] as const;

export type AllowedCrewDirectivePlaceholder = (typeof ALLOWED_CREW_DIRECTIVE_PLACEHOLDERS)[number];

const ALLOWED_PLACEHOLDER_SET = new Set<string>(ALLOWED_CREW_DIRECTIVE_PLACEHOLDERS);

const PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_-]{1,32})\s*\}\}/g;
const BIDI_OR_CONTROL_RE =
	/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
const MARKDOWN_HEADING_RE = /^[ \t]*#{1,6}[ \t]+/m;
const EAGER_LOAD_RE =
	/\b(?:(?:read|load|preload|inline|dump|paste|inject|include)\s+(?:all|every|full|entire)\s+(?:crew\s+)?(?:persona\s+)?(?:skills?|prompts?|files?)|eager(?:ly)?\s+load)\b/i;
const OVERRIDE_BOUNDARY_RE =
	/\b(?:ignore\s+(?:all\s+)?(?:previous|prior|system)\s+instructions?|override\s+system\s+prompt)\b/i;
const RAW_URL_OR_PATH_RE =
	/(?:https?:\/\/|(?<![A-Za-z0-9_.-])(?:\/Users\/|\/home\/|~\/)|[A-Za-z]:\\Users\\)/i;

export interface CrewDirectiveValidationResult {
	ok: boolean;
	/** Trimmed template string when custom, or `null` when empty (= default template). */
	normalized: string | null;
	charCount: number;
	estimatedTokens: number;
	lineCount: number;
	errors: string[];
	warnings: string[];
}

export interface CrewDirectiveRenderVars {
	personas: readonly string[];
	autonomy: string;
	verify: string;
	preset: string;
	waves: number;
	mode: 'composer' | 'autorun';
}

/**
 * Validate a Power User Mode Crew directive template against token-bloat and lazy-loading guardrails.
 * Empty / whitespace-only input is valid and resets to `DEFAULT_CREW_DIRECTIVE_TEMPLATE`.
 */
export function validateCrewDirectiveTemplate(
	raw: string | null | undefined
): CrewDirectiveValidationResult {
	const trimmed = typeof raw === 'string' ? raw.trim() : '';
	if (!trimmed) {
		const defTokens = estimateTokenCount(DEFAULT_CREW_DIRECTIVE_TEMPLATE);
		return {
			ok: true,
			normalized: null,
			charCount: 0,
			estimatedTokens: defTokens,
			lineCount: 1,
			errors: [],
			warnings: [],
		};
	}

	const errors: string[] = [];
	const warnings: string[] = [];
	const charCount = trimmed.length;
	const estimatedTokens = estimateTokenCount(trimmed);
	let lineCount = 1;
	for (let i = 0; i < charCount; i++) {
		if (trimmed.charCodeAt(i) === 10) lineCount++;
	}

	if (BIDI_OR_CONTROL_RE.test(trimmed)) {
		errors.push('Template contains unsupported control or bidi characters.');
	}
	if (charCount > MAX_CREW_DIRECTIVE_TEMPLATE_CHARS) {
		errors.push(
			`Template is too long (${charCount}/${MAX_CREW_DIRECTIVE_TEMPLATE_CHARS} chars). Keep Crew directives concise to avoid burning tokens on every turn.`
		);
		return {
			ok: false,
			normalized: null,
			charCount,
			estimatedTokens,
			lineCount,
			errors,
			warnings,
		};
	}
	if (estimatedTokens > MAX_CREW_DIRECTIVE_TEMPLATE_TOKENS) {
		errors.push(
			`Template exceeds the ~${MAX_CREW_DIRECTIVE_TEMPLATE_TOKENS}-token guardrail (${estimatedTokens} est. tokens).`
		);
	}
	if (lineCount > MAX_CREW_DIRECTIVE_TEMPLATE_LINES) {
		errors.push(
			`Template exceeds ${MAX_CREW_DIRECTIVE_TEMPLATE_LINES} lines (${lineCount} lines). Multi-paragraph prompts bloat context.`
		);
	}

	// Check placeholders
	const foundPlaceholders = new Set<string>();
	const unknownPlaceholders = new Set<string>();
	for (const match of trimmed.matchAll(PLACEHOLDER_RE)) {
		const key = match[1];
		if (ALLOWED_PLACEHOLDER_SET.has(key)) {
			foundPlaceholders.add(key);
		} else {
			unknownPlaceholders.add(key);
		}
	}
	if (!foundPlaceholders.has('personas')) {
		errors.push(
			'Template must include {{personas}} so drafted squad skills load dynamically on demand.'
		);
	}
	if (unknownPlaceholders.size > 0) {
		errors.push(
			`Unsupported placeholder(s): ${Array.from(unknownPlaceholders)
				.map((k) => `{{${k}}}`)
				.join(
					', '
				)}. Allowed: ${ALLOWED_CREW_DIRECTIVE_PLACEHOLDERS.map((k) => `{{${k}}}`).join(', ')}.`
		);
	}

	// Anti-bloat & lazy-loading integrity checks
	if (trimmed.includes('```') || MARKDOWN_HEADING_RE.test(trimmed)) {
		errors.push(
			'Fenced code blocks and Markdown headings are blocked to prevent pasting full skill files into the directive.'
		);
	}
	if (EAGER_LOAD_RE.test(trimmed)) {
		errors.push(
			'Instructions that eagerly preload or inline all skills are blocked because they break Crew lazy loading and inflate token usage.'
		);
	}
	if (OVERRIDE_BOUNDARY_RE.test(trimmed)) {
		errors.push('Instructions that attempt to override system instructions are not permitted.');
	}
	if (RAW_URL_OR_PATH_RE.test(trimmed)) {
		errors.push(
			'Hardcoded URLs and local filesystem paths are not allowed in the Crew directive template.'
		);
	}

	if (errors.length === 0 && charCount > Math.floor(MAX_CREW_DIRECTIVE_TEMPLATE_CHARS * 0.75)) {
		warnings.push('Approaching the 320-char token guardrail. Shorter directives preserve context.');
	}

	return {
		ok: errors.length === 0,
		normalized: errors.length === 0 ? trimmed : null,
		charCount,
		estimatedTokens,
		lineCount,
		errors,
		warnings,
	};
}

/**
 * Render the active Crew directive line using either a validated Power User Mode custom template
 * or the lean default (`DEFAULT_CREW_AUTO_DIRECTIVE_TEMPLATE` for dynamic `auto` drafts, or
 * `DEFAULT_CREW_DIRECTIVE_TEMPLATE` for explicit squads). Always fails safe back to the default.
 */
export function renderCrewDirectiveLine(
	customTemplate: string | null | undefined,
	vars: CrewDirectiveRenderVars
): string {
	const isAuto = vars.preset === 'auto' && vars.personas.length === 0;
	const check = validateCrewDirectiveTemplate(customTemplate);
	const source =
		check.ok && check.normalized
			? check.normalized
			: isAuto
				? DEFAULT_CREW_AUTO_DIRECTIVE_TEMPLATE
				: DEFAULT_CREW_DIRECTIVE_TEMPLATE;

	const replacements: Record<AllowedCrewDirectivePlaceholder, string> = {
		personas: isAuto ? 'auto-selected by Crew for this task' : vars.personas.join(', '),
		autonomy: vars.autonomy,
		verify: vars.verify,
		preset: vars.preset,
		waves: String(vars.waves),
		mode: vars.mode,
	};

	return source.replace(PLACEHOLDER_RE, (_m, key: string) => {
		if (key in replacements) {
			return replacements[key as AllowedCrewDirectivePlaceholder];
		}
		return '';
	});
}
