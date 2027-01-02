// `--acp-preset` on `create-agent`, `update-agent` and `acp check`: the preset picker of the
// agent dialogs.

import {
	acpPresetLaunchFields,
	acpPresetProblem,
	getAcpPreset,
	type AcpPreset,
} from '../../shared/acp/presets';
import { isInheritValue } from './parse';

export interface AcpPresetFields {
	/** Null for "none", the dialogs' "Custom command": it clears the id and nothing else. */
	acpPresetId: AcpPreset['id'] | null;
	customPath?: string;
	customArgs?: string;
}

/** The settings a preset fills in. Throws, naming the known ids, for an id nobody knows. */
export function parseAcpPreset(input: string): AcpPresetFields {
	const id = input.trim().toLowerCase();
	if (isInheritValue(id)) return { acpPresetId: null };
	const preset = getAcpPreset(id);
	if (!preset) throw new Error(`--acp-preset: ${acpPresetProblem(input.trim(), 'acp')}`);
	return { acpPresetId: preset.id, ...acpPresetLaunchFields(preset) };
}

/** Why an agent of this provider cannot take the preset, or undefined when it can. */
export function acpPresetRefusal(
	preset: { acpPresetId?: unknown },
	toolType: string
): string | undefined {
	const problem = acpPresetProblem(preset.acpPresetId, toolType);
	return problem ? `--acp-preset: ${problem}, and this is a ${toolType} agent.` : undefined;
}
