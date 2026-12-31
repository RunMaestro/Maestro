import type { Theme } from '../../../types';
import { InlineFindBar } from '../../ui/InlineFindBar';

interface OutputSearchBarProps {
	theme: Theme;
	outputSearchQuery: string;
	outputSearchRegex: boolean;
	regexError: string | null;
	currentMatchIndex: number;
	totalMatches: number;
	setOutputSearchQuery: (query: string) => void;
	setOutputSearchRegex: (regex: boolean) => void;
	goToNextMatch: () => void;
	goToPrevMatch: () => void;
	/** Dismiss the find bar - same action the Escape layer runs. */
	onClose: () => void;
}

export function OutputSearchBar({
	theme,
	outputSearchQuery,
	outputSearchRegex,
	regexError,
	currentMatchIndex,
	totalMatches,
	setOutputSearchQuery,
	setOutputSearchRegex,
	goToNextMatch,
	goToPrevMatch,
	onClose,
}: OutputSearchBarProps) {
	return (
		<InlineFindBar
			theme={theme}
			value={outputSearchQuery}
			onChange={setOutputSearchQuery}
			placeholder={
				outputSearchRegex
					? 'Regex search... (Enter: next, Shift+Enter: prev)'
					: 'Search output... (Enter: next, Shift+Enter: prev)'
			}
			containerClassName="sticky top-0 z-10 px-3 pt-3 pb-4"
			containerStyle={{ backgroundColor: theme.colors.bgMain }}
			onClose={onClose}
			closeLabel="Close search (Esc)"
			currentMatchIndex={currentMatchIndex}
			totalMatches={totalMatches}
			onNextMatch={goToNextMatch}
			onPrevMatch={goToPrevMatch}
			matchStatusError={regexError}
			matchStatusErrorLabel="Invalid regex"
			borderColor={regexError ? theme.colors.error : theme.colors.accent}
			monospace={outputSearchRegex}
			spellCheck={outputSearchRegex ? false : undefined}
			inputProps={{ 'data-output-search-input': '' }}
			afterInputControls={
				<button
					onClick={() => setOutputSearchRegex(!outputSearchRegex)}
					className="flex items-center justify-center gap-1.5 pl-1 pr-2 rounded border text-xs font-medium whitespace-nowrap transition-colors self-stretch min-w-[7rem] phone:py-1.5 phone:mr-auto"
					style={{
						borderColor: regexError ? theme.colors.error : theme.colors.accent,
						backgroundColor: theme.colors.accent + '20',
						color: theme.colors.accent,
					}}
					title={outputSearchRegex ? 'Switch to plain-text search' : 'Switch to regex search'}
				>
					<span
						className="px-1.5 py-0.5 rounded font-mono leading-none"
						style={{
							backgroundColor: theme.colors.accent,
							color: theme.colors.accentForeground,
						}}
					>
						{outputSearchRegex ? '.*' : 'Aa'}
					</span>
					<span>{outputSearchRegex ? 'Regex' : 'Plain Text'}</span>
				</button>
			}
		/>
	);
}
