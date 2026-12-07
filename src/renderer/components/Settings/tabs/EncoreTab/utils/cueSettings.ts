import {
	DEFAULT_CUE_SETTINGS,
	MAX_CUE_CONCURRENT_COMMANDS,
	type CueSettings,
} from '../../../../../../shared/cue';

export function mergeCueSettings(settings: Partial<CueSettings> | null | undefined): CueSettings {
	return {
		...DEFAULT_CUE_SETTINGS,
		...(settings && Object.keys(settings).length > 0 ? settings : {}),
	};
}

export function parseTimeoutMinutesInput(value: string): number {
	return Math.min(1440, Math.max(1, parseInt(value, 10) || 30));
}

export function parseMaxConcurrentInput(value: string): number {
	return Math.min(10, Math.max(1, parseInt(value, 10) || 1));
}

/**
 * The command-lane field's value as it should be saved: `0` for an empty
 * field (an explicit "off" that `saveSettings` turns into a cleared key in
 * every cue.yaml), a clamped 1..10 cap for a number, or `null` while the text
 * is not a number yet (leave the saved value alone).
 */
export function parseCommandLaneInput(value: string): number | null {
	if (value.trim() === '') return 0;
	const parsed = parseInt(value, 10);
	if (Number.isNaN(parsed)) return null;
	return Math.min(MAX_CUE_CONCURRENT_COMMANDS, Math.max(0, parsed));
}

/** The command-lane field's text for a saved value: empty when the lane is off. */
export function commandLaneInputText(
	settings: Pick<CueSettings, 'max_concurrent_commands'>
): string {
	const cap = settings.max_concurrent_commands;
	return cap === undefined || cap === 0 ? '' : String(cap);
}

export function parseQueueSizeInput(value: string): number | null {
	const parsed = value === '' ? 0 : parseInt(value, 10);
	if (Number.isNaN(parsed)) return null;
	return Math.min(10000, Math.max(0, parsed));
}
