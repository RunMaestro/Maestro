/** What went wrong and what to do about it, with the system's own words kept apart. PURE. */

export interface Failure {
	message: string;
	/** The raw error, for a bug report. Absent when it already reads as a sentence. */
	detail?: string;
}

const REMEDIES: readonly [RegExp, string][] = [
	[/PianolaDisabled/, 'Pianola is turned off. Turn it on under Settings, Plugins.'],
	[
		/reconnecting to the host/i,
		'This browser lost the connection to Maestro and is reconnecting. The page catches up by itself.',
	],
	[/\block\b/i, 'Another part of Maestro is saving right now. Try again in a moment.'],
	[
		/transport admission closed/i,
		'Another copy of Maestro is still using memory. Close it, then try again.',
	],
	[
		/not a database|disk image is malformed/i,
		"Its file is damaged. Quit Maestro, rename pianola-memory.sqlite in Maestro's data folder, then start again with an empty memory.",
	],
	[/ENOSPC/, 'The disk is full. Free some space, then try again.'],
	[
		/EACCES|EPERM|EBUSY/,
		"Something is blocking a file in Maestro's data folder. Close programs that may have it open, such as a backup or antivirus scan, then try again.",
	],
	[
		/EISDIR|ENOTDIR|JSON|Unexpected token|Invalid .* (checkpoint|file)/i,
		"A Pianola file in Maestro's data folder is damaged. Rename it, then try again.",
	],
	[
		/timed? ?out|not connected|disconnected|bridge|transport/i,
		'Maestro did not answer. Check that the desktop app is running, then try again.',
	],
];

/** A message somebody wrote for people: words, not codes, paths or identifiers. */
const isSentence = (text: string): boolean =>
	/^[A-Z][a-z']* /.test(text) && !/[{}\\]|\b[A-Z]{4,}\b|[a-z][A-Z]|\w\/\w/.test(text);

export function describeFailure(what: string, raw: string): Failure {
	const remedy = REMEDIES.find(([pattern]) => pattern.test(raw))?.[1];
	if (!remedy && isSentence(raw)) return { message: `${what}. ${raw.replace(/[^.!?]$/, '$&.')}` };
	return {
		message: `${what}. ${remedy ?? 'Try again. If it keeps happening, restart Maestro.'}`,
		detail: raw,
	};
}
