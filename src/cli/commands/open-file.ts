// Open file command - open a file as a preview tab in the Maestro desktop app.
//
// Focuses by default, as it always has. Two different opt-outs, deliberately
// NOT merged - folding one into the other would silently change behaviour for
// anyone already passing `--no-switch`:
//
//   --no-switch   stay on the current agent, but still activate the tab in the
//                 target agent. If you are already on that agent your view
//                 still changes, which is why the name over-promises.
//   --background  change nothing that is currently rendered, on any agent.
//                 Strictly stronger, so it wins when both are passed.
//
// `--queue` is for audio/video only: it adds the file to the floating media
// player's queue WITHOUT starting playback, and shows the player. With nothing
// loaded, the file loads paused so the user presses play themselves; with
// something already loaded, it lines up behind it and nothing is interrupted.
// It never switches agents - the player is app-wide, so there is nowhere to go.
//
// `--heading` lands a markdown file on one of its headings, the same thing
// clicking `[[Note#Heading]]` or `Note.md#heading` does. The heading is checked
// against the file first, so a typo fails here instead of opening at the top.
//
// An http(s) URL instead of a path streams it in the media player: progressive
// MP4 (H.264/AAC) and plain audio files over HTTP. It never becomes a tab and
// never switches agents. The agent it is filed under is `--agent`, else the
// agent that owns this shell, else the agent owning the shell's cwd.

import * as fs from 'fs';
import * as path from 'path';
import { resolveBackgroundFlag } from '../../shared/focusPlacement';
import {
	getRemoteMediaName,
	isMediaFile,
	isRemoteMediaUrl,
	type MediaOpenMode,
} from '../../shared/mediaTypes';
import { isTalkableDocumentPath } from '../../shared/fileKinds';
import { findHeadingLine, headingSlug } from '../../shared/markdownHeadings';
import { resolveTargetAgentOrExit } from '../utils/owning-agent';
import { failPlain, runDesktopCommand } from '../services/session-command';

interface OpenFileOptions {
	agent?: string;
	/** commander sets this false for `--no-switch`. Distinct from `background`. */
	switch?: boolean;
	background?: boolean;
	focus?: boolean;
	/** Add audio/video to the player's queue without starting playback. */
	queue?: boolean;
	/** Heading to land on: its text (`My Heading`) or its slug (`my-heading`). */
	heading?: string;
	/** Open the preview's Document Chat panel too. */
	chat?: boolean;
	json?: boolean;
}

interface ResolvedTarget {
	sessionId: string;
	absolutePath: string;
}

export async function openFile(filePath: string, options: OpenFileOptions): Promise<void> {
	const remote = isRemoteMediaUrl(filePath);
	const target = remote ? resolveUrlTarget(filePath, options) : resolveTarget(filePath, options);

	if (!remote && !fs.existsSync(target.absolutePath)) {
		return failPlain(`File not found: ${target.absolutePath}`);
	}

	if (options.queue && !remote && !isMediaFile(target.absolutePath)) {
		return failPlain(
			`--queue only applies to audio and video files: ${target.absolutePath}`,
			options.json
		);
	}
	const heading = options.heading?.trim();
	if (options.heading !== undefined) {
		const error = headingError(heading ?? '', target.absolutePath, remote);
		if (error) return failPlain(error, options.json);
	}
	const mediaMode: MediaOpenMode = options.queue ? 'queue' : 'play';
	const displayName = remote
		? getRemoteMediaName(target.absolutePath)
		: path.basename(target.absolutePath);

	const background = resolveBackgroundFlag(options, 'open-file');
	if (options.chat) {
		const error = chatError(target.absolutePath, remote, background);
		if (error) return failPlain(error, options.json);
	}
	// `--background` is strictly stronger, so it implies the weaker ask too and
	// there is no combination that has to be rejected.
	const switchToAgent = options.switch !== false;

	await runDesktopCommand({
		payload: {
			type: 'open_file_tab',
			sessionId: target.sessionId,
			filePath: target.absolutePath,
			background,
			switchToAgent,
			mediaMode,
			...(heading ? { heading } : {}),
			...(options.chat ? { documentChat: true } : {}),
		},
		responseType: 'open_file_tab_result',
		json: options.json,
		fallbackError: 'Failed to open file',
		onSuccess: () => {
			if (options.json)
				console.log(
					JSON.stringify({
						success: true,
						sessionId: target.sessionId,
						path: target.absolutePath,
						background,
						switchToAgent,
						mediaMode,
						...(heading ? { heading } : {}),
						...(options.chat ? { documentChat: true } : {}),
					})
				);
			else if (mediaMode === 'queue')
				console.log(`Queued ${displayName} in the media player (not playing)`);
			else if (remote) console.log(`Streaming ${displayName} in the media player`);
			else if (options.chat)
				console.log(`Opened ${displayName} in Maestro, with its Document Chat`);
			else console.log(`Opened ${displayName} in Maestro${background ? ' (background tab)' : ''}`);
		},
	});
}

/** Why `--chat` cannot be honored for this target, or null when it can. */
function chatError(absolutePath: string, remote: boolean, background: boolean): string | null {
	if (remote || !isTalkableDocumentPath(absolutePath) || fs.statSync(absolutePath).isDirectory()) {
		return `--chat needs a file with text to talk about: ${absolutePath}`;
	}
	// The panel lives on the preview, which a background tab does not draw.
	return background ? '--chat shows the preview, so it cannot go with --background' : null;
}

/** Why `--heading` cannot be honored for this target, or null when it can. */
function headingError(heading: string, absolutePath: string, remote: boolean): string | null {
	if (!heading) return '--heading needs the text or slug of a heading';
	if (remote || !/\.mdx?$/i.test(absolutePath)) {
		return `--heading only applies to markdown files: ${absolutePath}`;
	}
	const content = fs.readFileSync(absolutePath, 'utf-8');
	return findHeadingLine(content, headingSlug(heading)) === null
		? `No heading "${heading}" in ${absolutePath}`
		: null;
}

/**
 * Validate a remote media URL and pick the agent to file it under.
 *
 * A URL lives in no agent's working directory, so without `--agent` it goes to
 * the agent that owns this shell, else the agent owning the shell's cwd.
 */
function resolveUrlTarget(url: string, options: OpenFileOptions): ResolvedTarget {
	try {
		new URL(url);
	} catch {
		failPlain(`Not a valid URL: ${url}`);
	}
	return { sessionId: resolveTargetAgentOrExit(null, options.agent, 'opened'), absolutePath: url };
}

/**
 * Resolve the file path and the target agent.
 *
 * Relative paths are resolved against the shell's CWD (process.cwd()). The
 * agent is `--agent`, else the agent that owns this shell (its own turn or its
 * terminal tab), else the agent whose workspace holds the file: see
 * `resolveTargetAgent`.
 */
function resolveTarget(filePath: string, options: OpenFileOptions): ResolvedTarget {
	const absolutePath = path.isAbsolute(filePath)
		? path.resolve(filePath)
		: path.resolve(process.cwd(), filePath);
	return {
		sessionId: resolveTargetAgentOrExit(absolutePath, options.agent, 'opened'),
		absolutePath,
	};
}
