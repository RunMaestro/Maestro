// Set a single setting value
// Supports dot-notation, auto type coercion, --raw for explicit JSON

import { readSettingValue, resolveAgentId, writeSettingValue } from '../services/storage';
import { PRIMARY_AGENT_SETTING_KEY } from '../../shared/primaryAgent';
import { formatSuccess, formatError, formatWarning } from '../output/formatter';
import { emitJsonl } from '../output/jsonl';
import { SETTINGS_METADATA } from '../../shared/settingsMetadata';
import { resolveMediaModelDirectory } from '../../main/plugins/plugin-media-tools';
import { parseCliCoercedValue } from '../utils/parse';

interface SettingsSetOptions {
	json?: boolean;
	raw?: string;
}

export async function settingsSet(
	key: string,
	value: string,
	options: SettingsSetOptions
): Promise<void> {
	try {
		const oldValue = readSettingValue(key);
		const topKey = key.split('.')[0];
		const meta = SETTINGS_METADATA[topKey];

		// Warn on unknown keys but allow (schema uses [key: string]: any)
		if (!meta && !options.json) {
			console.error(formatWarning(`"${key}" is not a known setting. Writing anyway.`));
		}

		// Parse the value
		let parsedValue = parseCliCoercedValue(value, options.raw);

		if (topKey === 'mediaModelDirectory') {
			if (key !== topKey) throw new Error('mediaModelDirectory does not accept nested keys');
			parsedValue = await resolveMediaModelDirectory(parsedValue);
		}
		if (topKey === PRIMARY_AGENT_SETTING_KEY) {
			if (key !== topKey) throw new Error(`${topKey} does not accept nested keys`);
			// An agent name or a partial id is accepted, as everywhere else an agent
			// is named on the CLI; `null` or '' clears the Primary Agent.
			if (parsedValue !== null && parsedValue !== '') {
				parsedValue = resolveAgentId(String(parsedValue));
			} else {
				parsedValue = null;
			}
		}
		if (!writeSettingValue(key, parsedValue)) throw new Error('Could not persist setting');

		if (options.json) {
			emitJsonl({
				type: 'setting_set',
				key,
				oldValue,
				newValue: parsedValue,
			});
		} else {
			console.log(formatSuccess(`${key} = ${JSON.stringify(parsedValue)}`));
		}
	} catch (error) {
		const message = error instanceof Error ? error.message : 'Unknown error';
		if (options.json) {
			console.error(JSON.stringify({ error: message }));
		} else {
			console.error(formatError(`Failed to set "${key}": ${message}`));
		}
		process.exit(1);
	}
}
