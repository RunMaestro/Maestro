/**
 * Model lists for the CLIs that have no `models` subcommand of their own:
 * Pi, Factory Droid, Qwen Code and Hermes.
 *
 * Each one answers the question differently, so each gets its own reader, but
 * the rules live here once. Local discovery (`AgentDetector`) reads this
 * machine; SSH remote discovery (`model-discovery.ts`) runs the same command
 * or reads the same files on the remote. Both hand the text here, so the two
 * hosts list the same models for the same setup.
 *
 * Never ask any of these CLIs for its models with a bare word like `models`:
 * all four read a positional word as a prompt and would run a real turn.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { parseJsonWithBom } from '../../shared/jsonUtils';
import { isWindows } from '../../shared/platformDetection';
import { isAutoModel } from '../../shared/autoModel';

/**
 * How long a listing command may run on this machine. Pi loads every provider
 * plugin before it prints, which takes a few seconds on a cold start.
 */
export const CLI_MODEL_LIST_TIMEOUT_MS = 15_000;

function pushUnique(models: string[], id: unknown): void {
	if (typeof id !== 'string') return;
	const trimmed = id.trim();
	if (trimmed && !models.includes(trimmed)) models.push(trimmed);
}

// ---------------------------------------------------------------------------
// Pi: `pi --list-models`
// ---------------------------------------------------------------------------

/** Pi's listing flag. Prints a table and exits; it never starts a turn. */
export const PI_LIST_MODELS_ARGS: readonly string[] = ['--list-models'];

/**
 * Model ids from `pi --list-models`, as `provider/model` (the form `--model`
 * takes, unambiguous when two providers serve one model).
 *
 * Pi writes the table to stderr, so callers pass both streams. Rows follow a
 * `provider  model  context ...` heading; with no provider signed in Pi prints
 * a sentence instead of a table, which yields an empty list.
 */
export function parsePiModelList(output: string): string[] {
	const models: string[] = [];
	let inTable = false;
	for (const line of output.split('\n')) {
		const cells = line.trim().split(/\s+/);
		if (cells[0] === 'provider' && cells[1] === 'model') {
			inTable = true;
			continue;
		}
		if (!inTable) continue;
		if (cells.length < 2 || !cells[0]) {
			inTable = false;
			continue;
		}
		pushUnique(models, `${cells[0]}/${cells[1]}`);
	}
	return models;
}

// ---------------------------------------------------------------------------
// Factory Droid: `droid exec --help`
// ---------------------------------------------------------------------------

/**
 * Droid's model list lives in its `exec` help, which lists every model the
 * build supports and the user's own BYOK models. Help never starts a turn and
 * needs no sign-in.
 */
export const DROID_LIST_MODELS_ARGS: readonly string[] = ['exec', '--help'];

const DROID_MODEL_SECTIONS = new Set(['Available Models:', 'Custom Models:']);

/**
 * Model ids from `droid exec --help`: the `Available Models:` section, then
 * `Custom Models:` (ids like `custom:My-Model-0`). Rows marked `[Deprecated]`
 * are left out, and so is Droid's `auto`, which Maestro reserves.
 */
export function parseDroidModelList(helpText: string): string[] {
	const models: string[] = [];
	let inSection = false;
	for (const line of helpText.split('\n')) {
		const trimmed = line.trim();
		if (DROID_MODEL_SECTIONS.has(trimmed)) {
			inSection = true;
			continue;
		}
		if (!inSection) continue;
		// A section ends at a blank line or the next unindented heading.
		if (!trimmed || !/^\s/.test(line)) {
			inSection = false;
			continue;
		}
		const row = /^(\S+)\s{2,}(.*)$/.exec(trimmed);
		if (!row || /\[Deprecated\]/i.test(row[2])) continue;
		// Droid's own `auto` collides with Maestro's Auto choice, which is never
		// handed to a harness; offering it would pick Maestro routing instead.
		if (isAutoModel(row[1])) continue;
		pushUnique(models, row[1]);
	}
	return models;
}

// ---------------------------------------------------------------------------
// Qwen Code: `$QWEN_HOME/settings.json`
// ---------------------------------------------------------------------------

/** Qwen Code's settings file, relative to `$QWEN_HOME` (default `~/.qwen`). */
export const QWEN_SETTINGS_FILE = 'settings.json';

/** The one model Qwen OAuth serves (Qwen Code's `DEFAULT_QWEN_MODEL`). */
export const QWEN_OAUTH_MODEL = 'coder-model';

interface QwenModelEntry {
	id?: unknown;
	fastOnly?: unknown;
	voiceOnly?: unknown;
	imageOnly?: unknown;
	visionOnly?: unknown;
}

interface QwenSettings {
	model?: { name?: unknown };
	modelProviders?: Record<string, unknown>;
	security?: { auth?: { selectedType?: unknown } };
}

/**
 * The models Qwen Code's own `/model` picker offers, from its `settings.json`
 * text (or null when there is none): the configured `model.name` first, then
 * every `modelProviders` entry the main picker shows (fast, voice, image and
 * vision-only models are for other slots), then `coder-model` when the auth is
 * Qwen OAuth, which is also the default when no auth is chosen yet.
 *
 * Qwen Code has no listing command: `qwen models` would run `models` as a
 * prompt. A settings file that is not plain JSON yields only the OAuth model.
 */
export function qwenModelList(settingsText: string | null): string[] {
	let settings: QwenSettings = {};
	if (settingsText !== null) {
		try {
			const parsed = parseJsonWithBom<unknown>(settingsText);
			if (parsed && typeof parsed === 'object') settings = parsed as QwenSettings;
		} catch {
			// Unreadable settings name no models; the OAuth default still applies.
		}
	}

	const models: string[] = [];
	pushUnique(models, settings.model?.name);
	const providers = settings.modelProviders;
	if (providers && typeof providers === 'object') {
		for (const entries of Object.values(providers)) {
			if (!Array.isArray(entries)) continue;
			for (const entry of entries as QwenModelEntry[]) {
				if (!entry || typeof entry !== 'object') continue;
				if (entry.fastOnly || entry.voiceOnly || entry.imageOnly || entry.visionOnly) continue;
				pushUnique(models, entry.id);
			}
		}
	}
	const authType = settings.security?.auth?.selectedType;
	if (authType === undefined || authType === 'qwen-oauth') pushUnique(models, QWEN_OAUTH_MODEL);
	return models;
}

/** This machine's Qwen Code models, read from `$QWEN_HOME/settings.json`. */
export function readQwenModelList(env: NodeJS.ProcessEnv = process.env): string[] {
	const home = env.QWEN_HOME?.trim() || path.join(os.homedir(), '.qwen');
	return qwenModelList(readTextOrNull(path.join(home, QWEN_SETTINGS_FILE)));
}

// ---------------------------------------------------------------------------
// Hermes: `$HERMES_HOME/config.yaml` + `provider_models_cache.json`
// ---------------------------------------------------------------------------

/** Hermes' config file, relative to `$HERMES_HOME` (default `~/.hermes`). */
export const HERMES_CONFIG_FILE = 'config.yaml';

/** The per-provider model lists Hermes' `/model` picker caches. */
export const HERMES_MODELS_CACHE_FILE = 'provider_models_cache.json';

/**
 * The models Hermes can run with `-m`, from its `config.yaml` and its picker
 * cache (either may be null): the configured default model first, then every
 * model the cache holds for the configured provider. `-m` picks a model of the
 * CURRENT provider, so other providers' cached models are not offered.
 *
 * Hermes has no listing command (`hermes model` is an interactive wizard). The
 * cache is written whenever its picker opens, so a fresh install lists only
 * the configured model until then.
 */
export function hermesModelList(configText: string | null, cacheText: string | null): string[] {
	let defaultModel: unknown;
	let provider: unknown;
	if (configText !== null) {
		try {
			const config = yaml.load(configText) as { model?: unknown } | null;
			const model = config?.model;
			if (typeof model === 'string') {
				defaultModel = model;
			} else if (model && typeof model === 'object') {
				const section = model as { default?: unknown; model?: unknown; provider?: unknown };
				defaultModel = section.default ?? section.model;
				provider = section.provider;
			}
		} catch {
			// A malformed config names no model.
		}
	}

	const models: string[] = [];
	pushUnique(models, defaultModel);
	if (typeof provider === 'string' && provider.trim() && cacheText !== null) {
		try {
			const cache = parseJsonWithBom<Record<string, { models?: unknown } | undefined>>(cacheText);
			const cached = cache?.[provider.trim().toLowerCase()]?.models;
			if (Array.isArray(cached)) for (const id of cached) pushUnique(models, id);
		} catch {
			// A malformed cache adds nothing.
		}
	}
	return models;
}

/**
 * This machine's Hermes models, read from `$HERMES_HOME` (default `~/.hermes`,
 * or `%LOCALAPPDATA%\hermes` on Windows, as Hermes resolves it).
 */
export function readHermesModelList(env: NodeJS.ProcessEnv = process.env): string[] {
	const defaultHome = isWindows()
		? path.join(env.LOCALAPPDATA?.trim() || path.join(os.homedir(), 'AppData', 'Local'), 'hermes')
		: path.join(os.homedir(), '.hermes');
	const home = env.HERMES_HOME?.trim() || defaultHome;
	return hermesModelList(
		readTextOrNull(path.join(home, HERMES_CONFIG_FILE)),
		readTextOrNull(path.join(home, HERMES_MODELS_CACHE_FILE))
	);
}

function readTextOrNull(filePath: string): string | null {
	try {
		return fs.readFileSync(filePath, 'utf8');
	} catch {
		// A missing or unreadable file contributes nothing.
		return null;
	}
}
