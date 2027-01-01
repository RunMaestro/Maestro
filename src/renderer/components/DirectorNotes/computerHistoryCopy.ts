/** The switch that lets the AI Overview read Computer History, as Settings and the AI Overview both word it. */
export const INCLUDE_COMPUTER_HISTORY_COPY = {
	title: 'Use Computer History in the AI Overview',
	description:
		"The AI Overview also reads your Computer History digests, so it knows what became of your agents' work and what you did around it. Your synopsis provider reads them, so if it is a cloud model they leave this computer. Applies the next time the overview is generated. Off by default.",
} as const;
