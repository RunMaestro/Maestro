// `maestro-cli achievement-card` - the CLI half of About Maestro's "Share Your
// Card": the conductor's achievement share image, as Copy to Clipboard and
// Save as Image produce it.
//
// The CLI has no canvas, so the desktop draws the card with the same
// `renderAchievementShareImage()` the About preview uses. `--output` writes the
// PNG it sends back (no save dialog); `--copy` has the desktop put it on the
// clipboard. The draw can wait up to 20 s for the cross-provider stats scan.
// `--background <n|name>` picks the painting, as the preview's dots do (the
// desktop otherwise uses the one last chosen there); `--list-backgrounds`
// prints them without the desktop. Every draw reports the painting it used.

import * as fs from 'fs';
import * as path from 'path';
import type { AchievementCardCommandResult } from '../../shared/achievementCardCommands';
import {
	ACHIEVEMENT_CARD_BACKGROUNDS,
	achievementCardBackgroundLabel,
	describeAchievementCardBackgrounds,
	resolveAchievementCardBackground,
	type AchievementCardBackgroundId,
} from '../../shared/achievementCardBackgrounds';
import { parseBase64DataUrl } from '../../shared/dataUrl';
import { failCommand, failFromError, sendSimpleCommand } from '../services/session-command';
import { resolveCliPath } from '../utils/parse';

export interface AchievementCardOptions {
	output?: string;
	copy?: boolean;
	background?: string;
	listBackgrounds?: boolean;
	json?: boolean;
}

function listBackgrounds(json?: boolean): void {
	if (json) {
		console.log(
			JSON.stringify(
				ACHIEVEMENT_CARD_BACKGROUNDS.map((background, index) => ({
					number: index + 1,
					...background,
				})),
				null,
				2
			)
		);
		return;
	}
	for (const line of describeAchievementCardBackgrounds()) console.log(line);
}

/** The stats wait (20 s), the avatar fetch, and the draw, with room to spare. */
const ACHIEVEMENT_CARD_TIMEOUT_MS = 60_000;

export async function achievementCard(options: AchievementCardOptions): Promise<void> {
	if (options.listBackgrounds) {
		listBackgrounds(options.json);
		return;
	}
	if (!options.output && !options.copy) {
		failCommand('Pass --output <path> to save the card, --copy to copy it, or both', options.json);
	}
	let background: AchievementCardBackgroundId | undefined;
	if (options.background !== undefined) {
		const resolved = resolveAchievementCardBackground(options.background);
		if (!resolved) {
			failCommand(
				`Unknown background "${options.background}". Pick one by number or name: ${describeAchievementCardBackgrounds().join(', ')}`,
				options.json
			);
		}
		background = resolved;
	}
	let result: AchievementCardCommandResult;
	try {
		result = await sendSimpleCommand<AchievementCardCommandResult>(
			{
				type: 'achievement_card_command',
				action: options.copy ? 'copy' : 'render',
				...(background ? { background } : {}),
			},
			'achievement_card_command_result',
			ACHIEVEMENT_CARD_TIMEOUT_MS
		);
	} catch (error) {
		failFromError(error, options.json);
	}
	if (!result.success || !result.dataUrl) {
		failCommand(result.error || 'Maestro could not draw the achievement card', options.json);
	}

	let written: string | undefined;
	if (options.output) {
		const parsed = parseBase64DataUrl(result.dataUrl);
		if (!parsed) failCommand('Maestro returned an image that is not base64 data', options.json);
		written = resolveCliPath(options.output);
		fs.mkdirSync(path.dirname(written), { recursive: true });
		fs.writeFileSync(written, Buffer.from(parsed.base64, 'base64'));
	}
	const copied = result.copied === true;

	if (options.json) {
		console.log(
			JSON.stringify(
				{
					success: true,
					fileName: result.fileName,
					background: result.background,
					copied,
					...(written ? { output: written } : {}),
				},
				null,
				2
			)
		);
		return;
	}
	if (result.background) {
		console.log(
			`Background: ${achievementCardBackgroundLabel(result.background)} (${result.background})`
		);
	}
	if (copied) console.log('Copied the achievement card to the clipboard');
	if (written) console.log(`Saved: ${written}`);
}
