/**
 * Copilot CLI's model list: the models.dev catalogue for the `github-copilot`
 * provider, with the model the user configured in Copilot's own
 * `config.json` first when the catalogue does not list it.
 *
 * Copilot CLI has no `models` subcommand, so neither host can ask the binary.
 * Local discovery (`AgentDetector`) reads `config.json` from this machine;
 * SSH remote discovery (`model-discovery.ts`) reads the remote's copy. Both
 * hand the text here, so the two hosts apply the same rules.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fetchWithTimeout } from '../utils/fetchWithTimeout';
import { logger } from '../utils/logger';
import { parseJsonWithBom } from '../../shared/jsonUtils';

const LOG_CONTEXT = 'AgentDetector';

const MODELS_DEV_API_URL = 'https://models.dev/api.json';
const MODELS_DEV_FETCH_TIMEOUT_MS = 3000;

/** Copilot's config file, relative to its config directory. */
export const COPILOT_CONFIG_FILE = 'config.json';

/** The `model` a Copilot `config.json` names, or null when it names none. */
export function parseCopilotConfiguredModel(text: string): string | null {
	try {
		const config = parseJsonWithBom<{ model?: unknown }>(text);
		return typeof config?.model === 'string' && config.model.length > 0 ? config.model : null;
	} catch {
		// A malformed config names no model.
		return null;
	}
}

/** The model this machine's `~/.copilot/config.json` names, or null. */
export function readCopilotConfiguredModel(): string | null {
	try {
		const text = fs.readFileSync(path.join(os.homedir(), '.copilot', COPILOT_CONFIG_FILE), 'utf8');
		return parseCopilotConfiguredModel(text);
	} catch {
		// Config may not exist - fall through to null.
		return null;
	}
}

/**
 * Fetch the list of Copilot CLI models from the models.dev catalog.
 * Returns null when the request fails or the schema doesn't match; callers
 * fall back to the user-configured model in that case.
 */
export async function fetchCopilotModelsFromApi(): Promise<string[] | null> {
	try {
		const response = await fetchWithTimeout(MODELS_DEV_API_URL, {}, MODELS_DEV_FETCH_TIMEOUT_MS);
		if (!response.ok) {
			return null;
		}
		const data = (await response.json()) as Record<string, unknown>;
		const copilotProvider = data?.['github-copilot'] as
			| { models?: Record<string, unknown> }
			| undefined;
		const models = copilotProvider?.models;
		if (models && typeof models === 'object') {
			return Object.keys(models).sort();
		}
		return null;
	} catch (err) {
		logger.warn('Failed to fetch models from models.dev for copilot-cli', LOG_CONTEXT, {
			error: String(err),
		});
		return null;
	}
}

/**
 * The picker's list: the catalogue, with the configured model first when the
 * catalogue lacks it; only the configured model when the catalogue is
 * unavailable; empty when there is neither.
 */
export function copilotModelList(apiModels: string[] | null, userModel: string | null): string[] {
	if (apiModels === null) return userModel ? [userModel] : [];
	const models = [...apiModels];
	if (userModel && !models.includes(userModel)) models.unshift(userModel);
	return models;
}
