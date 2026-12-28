// View command - open / update / close cadenza views in the Maestro desktop
// app. Cadenzas are small agent-opened panels that display or track what the
// user is working on (a "Poke" primitive). Rides the same bridge as notify/toast.

import { readFileSync } from 'fs';
import {
	CADENZA_COLORS,
	CADENZA_VIEW_TYPES,
	type CadenzaColor,
	type CadenzaViewType,
	type CadenzaPayload,
	type CadenzaDecisionOption,
} from '../../shared/cadenza-types';
import { errorText } from '../../shared/serializeError';
import {
	failPlain,
	resolveOptionalAgentOrFail,
	runDesktopCommand,
} from '../services/session-command';
import { resolveInlineOrFileBody } from '../utils/parse';

interface ViewOpenOptions {
	type?: string;
	title?: string;
	body?: string;
	bodyFile?: string;
	path?: string;
	lang?: string;
	color?: string;
	option?: string[];
	agent?: string;
	json?: boolean;
}

/** Parse repeatable `--option "Label:value"` into decision buttons. Bare strings
 *  (no colon) use the text as both label and reply value. */
function parseDecisionOptions(raw: string[] | undefined): CadenzaDecisionOption[] {
	if (!raw) return [];
	return raw.map((entry) => {
		const idx = entry.indexOf(':');
		if (idx === -1) return { label: entry, value: entry };
		return { label: entry.slice(0, idx), value: entry.slice(idx + 1) };
	});
}

/** Map a file extension to a syntax-highlighter language id (best-effort). */
function extToLang(filePath: string): string | undefined {
	const ext = filePath.split('.').pop()?.toLowerCase();
	const map: Record<string, string> = {
		ts: 'ts',
		tsx: 'tsx',
		js: 'js',
		jsx: 'jsx',
		mjs: 'js',
		cjs: 'js',
		py: 'python',
		rb: 'ruby',
		go: 'go',
		rs: 'rust',
		java: 'java',
		c: 'c',
		h: 'c',
		cpp: 'cpp',
		cc: 'cpp',
		cs: 'csharp',
		json: 'json',
		yaml: 'yaml',
		yml: 'yaml',
		toml: 'toml',
		md: 'markdown',
		sh: 'bash',
		bash: 'bash',
		zsh: 'bash',
		html: 'html',
		css: 'css',
		scss: 'scss',
		sql: 'sql',
		php: 'php',
		swift: 'swift',
		kt: 'kotlin',
	};
	return ext ? map[ext] : undefined;
}

interface ViewUpdateOptions {
	title?: string;
	body?: string;
	bodyFile?: string;
	path?: string;
	color?: string;
	json?: boolean;
}

/** Resolve body content from --body (inline) or --body-file (read a file). */
function resolveBody(body: string | undefined, bodyFile: string | undefined): string | undefined {
	try {
		return resolveInlineOrFileBody(body, bodyFile);
	} catch (error) {
		return failPlain(errorText(error));
	}
}

interface ViewCloseOptions {
	json?: boolean;
}

/** Send one cadenza operation over the bridge and report the result. */
async function sendCadenza(
	payload: CadenzaPayload,
	json: boolean | undefined,
	successMessage: string
): Promise<void> {
	await runDesktopCommand({
		payload: { type: 'cadenza', ...payload },
		responseType: 'cadenza_result',
		json,
		fallbackError: 'Failed to update cadenza view',
		onSuccess: () => {
			if (json) console.log(JSON.stringify({ success: true, id: payload.id, op: payload.op }));
			else console.log(successMessage);
		},
	});
}

function parseCadenzaColor(raw: string | undefined): CadenzaColor | undefined {
	if (raw === undefined) return undefined;
	const candidate = raw.toLowerCase() as CadenzaColor;
	if (!CADENZA_COLORS.includes(candidate)) {
		failPlain(`--color must be one of: ${CADENZA_COLORS.join(', ')}`);
	}
	return candidate;
}

export async function cadenzaOpen(id: string, options: ViewOpenOptions): Promise<void> {
	if (!id.trim()) {
		return failPlain('id cannot be empty');
	}

	const viewType: CadenzaViewType = (options.type ?? 'tracker') as CadenzaViewType;
	if (!CADENZA_VIEW_TYPES.includes(viewType)) {
		return failPlain(`--type must be one of: ${CADENZA_VIEW_TYPES.join(', ')}`);
	}

	const color = parseCadenzaColor(options.color);

	if ((viewType === 'file' || viewType === 'image') && !options.path) {
		return failPlain(`--path is required for --type ${viewType}`);
	}

	let body = resolveBody(options.body, options.bodyFile);
	if ((viewType === 'markdown' || viewType === 'view' || viewType === 'html') && !body) {
		return failPlain(`--body or --body-file is required for --type ${viewType}`);
	}

	// `code` renders as a syntax-highlighted snippet: pull from --path (a file) or
	// inline via --body/--body-file, then wrap in a fenced block for the Markdown
	// renderer. Language is explicit (--lang) or inferred from the file extension.
	if (viewType === 'code') {
		let code = body;
		let lang = options.lang;
		if (options.path) {
			try {
				code = readFileSync(options.path, 'utf8');
			} catch (error) {
				return failPlain(`could not read --path: ${errorText(error)}`);
			}
			if (!lang) lang = extToLang(options.path);
		}
		if (!code) {
			return failPlain('--type code requires --path, --body, or --body-file');
		}
		// Fence longer than any backtick run inside the code, so displaying a file
		// that itself contains ``` cannot close the fence early.
		const longestRun = code.match(/`+/g)?.reduce((m, r) => Math.max(m, r.length), 0) ?? 0;
		const fence = '`'.repeat(Math.max(3, longestRun + 1));
		body = `${fence}${lang ?? ''}\n${code}\n${fence}`;
	}

	const sessionId = resolveOptionalAgentOrFail(options.agent);
	if (viewType === 'file' && !sessionId && !options.json) {
		// A file cadenza without an agent still displays, but can't expand into a
		// tab. Warn rather than fail so trackers-of-files stay easy to open. Kept
		// off stderr in --json mode so scripted callers see clean streams.
		console.error('Note: --agent recommended for --type file so the panel can expand into a tab');
	}

	// `decision` needs at least one option and an agent to reply to; each click
	// injects the option's value as a live prompt into that agent's session.
	let decisionOptions: CadenzaDecisionOption[] | undefined;
	if (viewType === 'decision') {
		decisionOptions = parseDecisionOptions(options.option);
		if (decisionOptions.length === 0) {
			return failPlain('--type decision requires at least one --option "Label:value"');
		}
		if (!sessionId) {
			return failPlain('--agent is required for --type decision (the reply target)');
		}
	}

	await sendCadenza(
		{
			op: 'open',
			id,
			viewType,
			title: options.title,
			body,
			path: options.path,
			options: decisionOptions,
			color,
			sessionId,
		},
		options.json,
		`Cadenza '${id}' opened`
	);
}

export async function cadenzaUpdate(id: string, options: ViewUpdateOptions): Promise<void> {
	if (!id.trim()) {
		return failPlain('id cannot be empty');
	}

	const color = parseCadenzaColor(options.color);
	const body = resolveBody(options.body, options.bodyFile);

	await sendCadenza(
		{
			op: 'update',
			id,
			title: options.title,
			body,
			path: options.path,
			color,
		},
		options.json,
		`Cadenza '${id}' updated`
	);
}

export async function cadenzaClose(id: string, options: ViewCloseOptions): Promise<void> {
	if (!id.trim()) {
		return failPlain('id cannot be empty');
	}

	await sendCadenza({ op: 'close', id }, options.json, `Cadenza '${id}' closed`);
}
