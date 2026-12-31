/** The switch that lets the AI Overview read Computer History, as Settings and Director's Notes both word it. */
export const INCLUDE_COMPUTER_HISTORY_COPY = {
	title: 'Include Computer History in the AI Overview',
	description:
		'Adds an "Outside Maestro" section the next time the AI Overview is generated. Your synopsis provider then reads your Computer History digests, so if it is a cloud model they leave this computer. Off by default.',
} as const;
