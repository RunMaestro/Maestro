/**
 * What the answer that opened an ACP session says about models, modes and options, read
 * into Maestro's own shape. Any program can have sent it, so a part that does not have the
 * protocol's shape is left out.
 */

import type {
	OmpLiveConfigOption,
	OmpLiveModelOption,
	OmpLiveModeOption,
	OmpLiveSessionState,
} from '../../../ompWorkbench';
import { nonEmptyString } from '../../../typeGuards';

/** The option that chooses the model, when the session has one. */
export function findAcpModelOption(
	options: readonly OmpLiveConfigOption[] | undefined
): OmpLiveConfigOption | undefined {
	return options?.find((option) => option.category === 'model' || option.id === 'model');
}

/** The option that chooses how hard the model thinks. Agents without the category name it. */
export function findAcpEffortOption(
	options: readonly OmpLiveConfigOption[] | undefined
): OmpLiveConfigOption | undefined {
	return options?.find(
		({ id, category }) => category === 'thought_level' || /effort|thinking|reasoning/.test(id)
	);
}

/** The option that holds the session mode. Newer agents send it in place of `modes`. */
export function findAcpModeOption(
	options: readonly OmpLiveConfigOption[] | undefined
): OmpLiveConfigOption | undefined {
	return options?.find((option) => option.category === 'mode' || option.id === 'mode');
}

export function parseAcpSessionBootstrap(
	raw: unknown,
	provider: string,
	supportsFork: boolean
): OmpLiveSessionState {
	const obj = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
	const state: OmpLiveSessionState = { provider, supportsFork };

	if (obj.models && typeof obj.models === 'object') {
		const modelsObj = obj.models as Record<string, unknown>;
		const currentModelId = nonEmptyString(modelsObj.currentModelId);
		if (currentModelId) state.modelId = currentModelId;
		if (Array.isArray(modelsObj.availableModels)) {
			const availableModels: OmpLiveModelOption[] = [];
			for (const entry of modelsObj.availableModels) {
				if (!entry || typeof entry !== 'object') continue;
				const m = entry as Record<string, unknown>;
				const id = nonEmptyString(m.modelId) ?? nonEmptyString(m.id);
				if (!id) continue;
				availableModels.push({ id, name: nonEmptyString(m.name) ?? id });
			}
			if (availableModels.length > 0) state.availableModels = availableModels;
		}
	}

	if (obj.modes && typeof obj.modes === 'object') {
		const modesObj = obj.modes as Record<string, unknown>;
		const currentModeId = nonEmptyString(modesObj.currentModeId);
		if (currentModeId) state.currentModeId = currentModeId;
		if (Array.isArray(modesObj.availableModes)) {
			const availableModes: OmpLiveModeOption[] = [];
			for (const entry of modesObj.availableModes) {
				if (!entry || typeof entry !== 'object') continue;
				const m = entry as Record<string, unknown>;
				const id = nonEmptyString(m.id);
				if (!id) continue;
				availableModes.push({
					id,
					name: nonEmptyString(m.name) ?? id,
					description: nonEmptyString(m.description),
				});
			}
			if (availableModes.length > 0) state.availableModes = availableModes;
		}
	}

	if (Array.isArray(obj.configOptions)) {
		const configOptions = parseAcpConfigOptions(obj.configOptions);
		if (configOptions.length > 0) {
			state.configOptions = configOptions;
			const thoughtOpt = findAcpEffortOption(configOptions);
			if (thoughtOpt) {
				state.thinkingLevel = thoughtOpt.currentValue;
				state.thinkingLevels = thoughtOpt.options.map((o) => o.value);
			}
		}
	}

	return state;
}

export function parseAcpConfigOptions(raw: unknown): OmpLiveConfigOption[] {
	if (!Array.isArray(raw)) return [];
	const out: OmpLiveConfigOption[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const c = entry as Record<string, unknown>;
		const id = nonEmptyString(c.id);
		const currentValue = nonEmptyString(c.currentValue);
		if (!id || !currentValue) continue;
		const optionsRaw = Array.isArray(c.options) ? c.options : [];
		const options: Array<{ value: string; name: string }> = [];
		for (const opt of optionsRaw) {
			if (!opt || typeof opt !== 'object') continue;
			const o = opt as Record<string, unknown>;
			if (typeof o.value === 'string') {
				options.push({ value: o.value, name: nonEmptyString(o.name) ?? o.value });
			} else if (Array.isArray(o.options)) {
				// Grouped ACP config options
				for (const nested of o.options) {
					if (!nested || typeof nested !== 'object') continue;
					const n = nested as Record<string, unknown>;
					if (typeof n.value === 'string') {
						options.push({ value: n.value, name: nonEmptyString(n.name) ?? n.value });
					}
				}
			}
		}
		if (options.length > 0) {
			out.push({
				id,
				name: nonEmptyString(c.name) ?? id,
				category: nonEmptyString(c.category),
				currentValue,
				options,
			});
		}
	}
	return out;
}
