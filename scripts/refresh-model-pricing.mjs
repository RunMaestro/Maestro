#!/usr/bin/env node
/**
 * Refresh the model price snapshot.
 *
 * Fetches LiteLLM's public price feed, keeps the chat models of the providers
 * Maestro runs (Anthropic, OpenAI, Google Gemini, xAI, DeepSeek), validates
 * every number, and writes `src/shared/modelPricing.generated.json`. The
 * snapshot is committed: `src/shared/modelPricing.ts` reads ONLY the snapshot,
 * never the network, and layers its hand-written provider semantics and
 * overrides on top.
 *
 * Runs as the first step of `npm run build`. It never fails the build: an
 * offline machine, a failed fetch, or a feed that fails validation leaves the
 * committed snapshot as it is and logs why.
 *
 * It does NOT fetch on CI (`CI` set). Release builds run on CI, and a release
 * must ship the prices that are in git, reviewed, not whatever the feed served
 * at the minute the tag was built. Local builds refresh; the resulting diff is
 * committed like any other change.
 *
 * Usage:
 *   node scripts/refresh-model-pricing.mjs          # refresh (skipped on CI)
 *   node scripts/refresh-model-pricing.mjs --fetch  # refresh even on CI
 *   MAESTRO_SKIP_PRICING_REFRESH=1 npm run build    # skip (offline work)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SNAPSHOT_PATH = path.join(
	__dirname,
	'..',
	'src',
	'shared',
	'modelPricing.generated.json'
);
export const FEED_URL =
	'https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json';

const FETCH_TIMEOUT_MS = 15_000;
const MAX_FEED_BYTES = 64 * 1024 * 1024;
/** No chat model lists above this ($ per million tokens); a bigger number is a unit error. */
export const MAX_PRICE_PER_MILLION = 1000;
/** A known model whose input or output price moves by more than this factor is held back. */
export const MAX_PRICE_CHANGE_FACTOR = 5;
/** Feed entries the snapshot cannot do without. Missing any one means the feed changed shape. */
export const ANCHOR_MODELS = ['claude-opus-4-8', 'claude-sonnet-4-6', 'gpt-5', 'gemini-3.8-flash'];

/** LiteLLM provider -> Maestro pricing provider, and which model ids to keep from it. */
const PROVIDERS = {
	anthropic: { provider: 'anthropic', keep: /^claude-/ },
	openai: { provider: 'openai', keep: /^(gpt-([5-9]|daybreak)|codex)/ },
	gemini: { provider: 'google', keep: /^gemini-/ },
	xai: { provider: 'xai', keep: /^grok-/ },
	deepseek: { provider: 'deepseek', keep: /^deepseek-/ },
};
const CHAT_MODES = new Set(['chat', 'responses']);
/** Non-text models a provider files under `chat` anyway. */
const NON_TEXT = /(live|tts|image|transcribe|embedding|imagine|voice|audio|realtime)/;
/** Dated snapshots duplicate their undated alias; `normalizeModelId` strips the date. */
const DATED = /-(\d{8}|\d{4}-\d{2}-\d{2}|\d{4})$/;

const round6 = (n) => Math.round(n * 1e6) / 1e6;

/** Per-token feed price -> per-million price, or null when absent. Throws on a bad number. */
function perMillion(value, field, id) {
	if (value === undefined || value === null) return null;
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		throw new Error(`${id}.${field} is not a finite number (${JSON.stringify(value)})`);
	}
	const price = round6(value * 1_000_000);
	if (price < 0 || price > MAX_PRICE_PER_MILLION) {
		throw new Error(`${id}.${field} = $${price}/M is outside 0..${MAX_PRICE_PER_MILLION}`);
	}
	return price;
}

/**
 * Turn the raw feed into snapshot entries. Pure, so tests drive it with a
 * fixture. Throws when the feed as a whole has drifted (wrong shape, anchors
 * missing); a single bad entry is skipped and reported instead.
 *
 * @typedef {{ provider: string, input: number, output: number, cacheRead?: number, cacheWrite?: number, cacheWrite1h?: number }} ModelRates
 * @param {unknown} feed
 * @returns {{ models: Record<string, ModelRates>, skipped: string[] }}
 */
export function extractPrices(feed) {
	if (!feed || typeof feed !== 'object' || Array.isArray(feed)) {
		throw new Error('feed is not a JSON object');
	}
	/** @type {Record<string, ModelRates>} */
	const models = {};
	/** @type {string[]} */
	const skipped = [];
	for (const [key, entry] of Object.entries(feed)) {
		if (!entry || typeof entry !== 'object') continue;
		const source = PROVIDERS[entry.litellm_provider];
		if (!source || !CHAT_MODES.has(entry.mode)) continue;
		const id = key.startsWith(`${entry.litellm_provider}/`)
			? key.slice(entry.litellm_provider.length + 1)
			: key;
		if (!source.keep.test(id) || /[/:@]/.test(id) || NON_TEXT.test(id) || DATED.test(id)) continue;
		try {
			const input = perMillion(entry.input_cost_per_token, 'input_cost_per_token', id);
			const output = perMillion(entry.output_cost_per_token, 'output_cost_per_token', id);
			if (input === null || output === null) continue; // priced per request/second, not per token
			const rates = { provider: source.provider, input, output };
			const cacheRead = perMillion(entry.cache_read_input_token_cost, 'cache_read', id);
			const cacheWrite = perMillion(entry.cache_creation_input_token_cost, 'cache_creation', id);
			const cacheWrite1h = perMillion(
				entry.cache_creation_input_token_cost_above_1hr,
				'cache_creation_above_1hr',
				id
			);
			if (cacheRead !== null) {
				if (cacheRead > input) throw new Error(`${id} cache read $${cacheRead} > input $${input}`);
				rates.cacheRead = cacheRead;
			}
			if (cacheWrite !== null) rates.cacheWrite = cacheWrite;
			if (cacheWrite1h !== null) rates.cacheWrite1h = cacheWrite1h;
			models[id] = rates;
		} catch (err) {
			skipped.push(err.message);
		}
	}
	const missing = ANCHOR_MODELS.filter((id) => !models[id]);
	if (missing.length > 0) {
		throw new Error(`schema drift: anchor models missing or invalid: ${missing.join(', ')}`);
	}
	return { models, skipped };
}

const PRICE_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'cacheWrite1h'];

function changedBeyondFactor(before, after) {
	return ['input', 'output'].some((field) => {
		const a = before[field];
		const b = after[field];
		if (!(a > 0) || !(b > 0)) return a !== b;
		return Math.max(a / b, b / a) > MAX_PRICE_CHANGE_FACTOR;
	});
}

/**
 * Merge fresh feed prices into the previous snapshot. A model that left the
 * feed keeps its last price (old stats rows still name it); a known model whose
 * price jumps past {@link MAX_PRICE_CHANGE_FACTOR} keeps its old price and is
 * reported, since that is far likelier a feed error than a real repricing.
 *
 * @param {Record<string, ModelRates> | null | undefined} previousModels
 * @param {Record<string, ModelRates>} freshModels
 */
export function mergeSnapshot(previousModels, freshModels) {
	/** @type {Record<string, ModelRates>} */
	const previous = previousModels ?? {};
	const freshCount = Object.keys(freshModels).length;
	const previousCount = Object.keys(previous).length;
	if (previousCount > 0 && freshCount < previousCount / 2) {
		throw new Error(
			`schema drift: feed yielded ${freshCount} models, under half of the ${previousCount} in the snapshot`
		);
	}
	const merged = { ...previous };
	const added = [];
	const changed = [];
	const heldBack = [];
	for (const [id, rates] of Object.entries(freshModels)) {
		const before = previous[id];
		if (!before) {
			added.push(id);
			merged[id] = rates;
			continue;
		}
		const diffs = PRICE_FIELDS.filter((f) => before[f] !== rates[f]).map(
			(f) => `${f} ${before[f] ?? '-'} -> ${rates[f] ?? '-'}`
		);
		if (before.provider !== rates.provider)
			diffs.push(`provider ${before.provider} -> ${rates.provider}`);
		if (diffs.length === 0) continue;
		if (changedBeyondFactor(before, rates)) {
			heldBack.push(`${id}: ${diffs.join(', ')}`);
			continue;
		}
		changed.push(`${id}: ${diffs.join(', ')}`);
		merged[id] = rates;
	}
	const retained = Object.keys(previous).filter((id) => !freshModels[id]);
	const sorted = Object.fromEntries(
		Object.keys(merged)
			.sort()
			.map((id) => [id, merged[id]])
	);
	return { models: sorted, added, changed, heldBack, retained };
}

function readSnapshot() {
	try {
		return JSON.parse(fs.readFileSync(SNAPSHOT_PATH, 'utf8'));
	} catch {
		return null;
	}
}

async function fetchFeed() {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
	try {
		const res = await fetch(FEED_URL, { signal: controller.signal });
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const text = await res.text();
		if (text.length > MAX_FEED_BYTES) throw new Error(`feed is ${text.length} bytes`);
		return JSON.parse(text);
	} finally {
		clearTimeout(timer);
	}
}

const log = (msg) => console.log(`[model-pricing] ${msg}`);

async function main() {
	const force = process.argv.includes('--fetch');
	if (process.env.MAESTRO_SKIP_PRICING_REFRESH === '1') {
		log('skipped (MAESTRO_SKIP_PRICING_REFRESH=1); using the committed snapshot');
		return;
	}
	if (process.env.CI && !force) {
		log('CI build: using the committed snapshot (pass --fetch to refresh)');
		return;
	}
	const snapshot = readSnapshot();
	let feed;
	try {
		feed = await fetchFeed();
	} catch (err) {
		log(`fetch failed (${err.message}); keeping the committed snapshot`);
		return;
	}
	let result;
	try {
		const { models, skipped } = extractPrices(feed);
		for (const reason of skipped) log(`skipped entry: ${reason}`);
		result = mergeSnapshot(snapshot?.models, models);
	} catch (err) {
		log(`update rejected (${err.message}); keeping the committed snapshot`);
		return;
	}
	const { models, added, changed, heldBack, retained } = result;
	for (const line of heldBack) log(`HELD BACK (price moved >${MAX_PRICE_CHANGE_FACTOR}x): ${line}`);
	if (added.length === 0 && changed.length === 0) {
		log(`no price changes (${Object.keys(models).length} models)`);
		return;
	}
	for (const id of added) log(`added ${id}`);
	for (const line of changed) log(`changed ${line}`);
	if (retained.length > 0) log(`kept ${retained.length} models no longer in the feed`);
	const out = {
		$comment:
			'Generated by scripts/refresh-model-pricing.mjs from the LiteLLM price feed. Do not edit: hand-written corrections go in PRICE_OVERRIDES in modelPricing.ts. Prices are USD per million tokens.',
		source: FEED_URL,
		fetchedAt: new Date().toISOString().slice(0, 10),
		models,
	};
	fs.writeFileSync(SNAPSHOT_PATH, `${JSON.stringify(out, null, '\t')}\n`);
	log(
		`wrote ${path.relative(process.cwd(), SNAPSHOT_PATH)}: ${added.length} added, ${changed.length} changed`
	);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
	main().catch((err) => {
		// Never fail the build over prices: the committed snapshot still works.
		log(`unexpected error (${err.message}); keeping the committed snapshot`);
	});
}
