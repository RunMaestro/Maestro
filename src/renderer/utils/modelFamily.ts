/**
 * Model family labelling.
 *
 * An agent's model list is a flat array of ids with no provider metadata, and
 * for a multi-provider CLI (Copilot-CLI resolves its catalog from models.dev,
 * so one list holds Claude, GPT, Gemini and Grok entries) a flat list of
 * thirty ids is hard to scan. Grouping them under the vendor that made them
 * turns that into four short lists.
 *
 * This is a display aid only: nothing here decides what gets spawned, so an
 * unrecognized id simply lands under "Other" rather than being rejected.
 */

import { AUTO_MODEL_LABEL, isAutoModel } from '../../shared/autoModel';

/** Families in the order they should be listed, with the id prefixes that select them. */
const MODEL_FAMILIES: Array<{ label: string; matches: (id: string) => boolean }> = [
	{
		label: 'Claude',
		matches: (id) =>
			id.startsWith('claude') ||
			id.startsWith('anthropic') ||
			// Claude Code offers bare aliases alongside dated ids ('opus',
			// 'sonnet[1m]'), and they are Anthropic models however they are spelled.
			/^(fable|opus|sonnet|haiku)(\[|-|\.|$)/.test(id),
	},
	{
		label: 'OpenAI',
		matches: (id) =>
			id.startsWith('gpt') ||
			id.startsWith('openai') ||
			id.startsWith('codex') ||
			/^o\d/.test(id) ||
			id.startsWith('chatgpt'),
	},
	{ label: 'Gemini', matches: (id) => id.startsWith('gemini') || id.startsWith('google') },
	{ label: 'Grok', matches: (id) => id.startsWith('grok') || id.startsWith('xai') },
	{ label: 'Llama', matches: (id) => id.startsWith('llama') || id.startsWith('meta') },
	{ label: 'Mistral', matches: (id) => id.startsWith('mistral') || id.startsWith('codestral') },
	{ label: 'DeepSeek', matches: (id) => id.startsWith('deepseek') },
	{ label: 'Qwen', matches: (id) => id.startsWith('qwen') },
];

/** The vendor family a model id belongs to, or 'Other' when nothing matches. */
export function getModelFamily(modelId: string): string {
	const id = modelId.trim().toLowerCase();
	// A provider-qualified id ("github-copilot/claude-sonnet-4.5") names its
	// vendor after the slash, so match on the last segment when one is present.
	const tail = id.includes('/') ? id.slice(id.lastIndexOf('/') + 1) : id;
	return MODEL_FAMILIES.find((family) => family.matches(tail))?.label ?? 'Other';
}

/**
 * Group model ids by family, preserving the incoming order inside each group
 * and ordering the groups by MODEL_FAMILIES (with 'Other' last).
 *
 * Returns a single unlabelled group when every model lands in the same family:
 * a lone "Claude" header over a list of Claude models is noise.
 */
export function groupModelsByFamily(
	models: string[]
): Array<{ family: string | null; models: string[] }> {
	const byFamily = new Map<string, string[]>();
	for (const model of models) {
		const family = getModelFamily(model);
		const bucket = byFamily.get(family);
		if (bucket) {
			bucket.push(model);
		} else {
			byFamily.set(family, [model]);
		}
	}

	if (byFamily.size <= 1) {
		return [{ family: null, models }];
	}

	const order = [...MODEL_FAMILIES.map((f) => f.label), 'Other'];
	return [...byFamily.entries()]
		.sort(([a], [b]) => order.indexOf(a) - order.indexOf(b))
		.map(([family, grouped]) => ({ family, models: grouped }));
}

/** Shorten recognized provider prefixes and Claude ids without guessing unknown models. */
export function formatModelDisplayName(modelId: string): string {
	const bare = modelId.includes('/') ? modelId.slice(modelId.lastIndexOf('/') + 1) : modelId;
	const match = /^claude-(opus|sonnet|haiku)-(\d{1,2})(?:[.-](\d{1,2}))?(?:-\d{8})?$/.exec(bare);
	if (!match) return bare || modelId;
	const name = match[1][0].toUpperCase() + match[1].slice(1);
	return `${name} ${match[2]}${match[3] ? `.${match[3]}` : ''}`;
}

export interface ModelDisplayParts {
	/** Provider/router prefix before the last `/` (e.g. `openai-codex`, `anthropic`, `openrouter/anthropic`), or `null` when bare. */
	provider: string | null;
	/** Readable model name after the last `/` (e.g. `Opus 4.6`, `gpt-5.3-codex`). */
	model: string;
}

/**
 * Split a model ID into its provider prefix (when qualified with `/`) and
 * formatted model name so multi-provider CLIs (OMP, OpenCode, Copilot,
 * OpenRouter) never lose which provider backs a model.
 */
export function splitModelDisplayParts(modelId: string): ModelDisplayParts {
	const trimmed = modelId.trim();
	if (!trimmed) return { provider: null, model: '' };
	const slash = trimmed.lastIndexOf('/');
	if (slash === -1) {
		return { provider: null, model: formatModelDisplayName(trimmed) };
	}
	const provider = trimmed.slice(0, slash).trim() || null;
	const bare = trimmed.slice(slash + 1).trim();
	return {
		provider,
		model: bare ? formatModelDisplayName(bare) : trimmed,
	};
}

const MODEL_ALIAS = /^(opus|sonnet|haiku|fable|opusplan)(\[1m\])?$/;

/** Split a Studio model ID (including bare Claude aliases) into provider + display model name. */
export function studioModelParts(modelId: string): ModelDisplayParts {
	if (!modelId) return { provider: null, model: 'Default' };
	if (isAutoModel(modelId)) return { provider: null, model: AUTO_MODEL_LABEL };
	const alias = MODEL_ALIAS.exec(modelId);
	if (alias) {
		const name =
			alias[1] === 'opusplan' ? 'Opus Plan' : alias[1][0].toUpperCase() + alias[1].slice(1);
		return { provider: null, model: alias[2] ? `${name} (1M context)` : name };
	}
	return splitModelDisplayParts(modelId);
}

/** Resolve the active turn's provider + display model name, expanding aliases via `reported`. */
export function studioResolvedModelParts(
	selected: string | undefined,
	reported?: string
): ModelDisplayParts {
	if (!selected) return studioModelParts(reported ?? '');
	const alias = MODEL_ALIAS.exec(selected);
	if (!alias || !reported?.includes(alias[1])) return studioModelParts(selected);
	const parts = splitModelDisplayParts(reported);
	return {
		provider: parts.provider,
		model: `${parts.model}${alias[2] ? ' (1M context)' : ''}`,
	};
}

/** Format structured model parts as a single string, preserving provider when present. */
export function formatModelParts(parts: ModelDisplayParts): string {
	if (!parts.model) return '';
	return parts.provider ? `${parts.provider} / ${parts.model}` : parts.model;
}

/** A model id as Studio's menus name it: aliases capitalized, provider preserved when qualified. */
export function studioModelName(modelId: string): string {
	return formatModelParts(studioModelParts(modelId));
}

/**
 * The model a turn runs, by its full name where Maestro knows it. An alias like
 * "opus" names a family; the last turn's report says which version it stands for.
 */
export function studioResolvedModelName(selected: string | undefined, reported?: string): string {
	return formatModelParts(studioResolvedModelParts(selected, reported));
}

/** An effort level as Studio's menus name it. */
export function studioEffortName(effort: string): string {
	if (!effort) return 'Default';
	if (effort === 'xhigh') return 'Extra high';
	return effort[0].toUpperCase() + effort.slice(1);
}
