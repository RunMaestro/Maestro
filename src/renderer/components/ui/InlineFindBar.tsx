import React from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import type { Theme } from '../../types';
import { isImeComposing } from '../../utils/ime';
import { EscCloseButton } from './EscCloseButton';

const MONO_FONT_FAMILY = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace';

export interface InlineFindBarProps {
	theme: Theme;
	value: string;
	onChange: (value: string) => void;
	placeholder: string;
	inputRef?: React.Ref<HTMLInputElement>;
	containerRef?: React.Ref<HTMLDivElement>;
	containerClassName?: string;
	containerStyle?: React.CSSProperties;
	/** Render an inline EscCloseButton adornment inside the search input. */
	onClose?: () => void;
	closeLabel?: string;
	/** Called on Escape (non-IME). When provided, calls preventDefault + stopPropagation. */
	onEscape?: () => void;
	onFocus?: React.FocusEventHandler<HTMLInputElement>;
	/** Controls rendered to the left of the search input. */
	leadingControls?: React.ReactNode;
	/** Controls rendered between the search input and the match count/navigation chrome. */
	afterInputControls?: React.ReactNode;
	/** Controls rendered after the match count/navigation chrome. */
	trailingControls?: React.ReactNode;
	/** Enable Enter/Shift+Enter navigation and match count / prev / next controls. */
	showMatchNavigation?: boolean;
	currentMatchIndex?: number;
	totalMatches?: number;
	onNextMatch?: () => void;
	onPrevMatch?: () => void;
	/** Optional error message shown as tooltip and via matchStatusErrorLabel in place of match count. */
	matchStatusError?: string | null;
	matchStatusErrorLabel?: string;
	borderColor?: string;
	monospace?: boolean;
	inputFontSize?: string;
	spellCheck?: boolean;
	/** Extra data-* or aria-* attributes forwarded to the `<input>`. */
	inputProps?: React.InputHTMLAttributes<HTMLInputElement> & Record<`data-${string}`, unknown>;
	/** Optional secondary rows or anchored popups rendered inside the relative wrapper below the search row. */
	children?: React.ReactNode;
}

/**
 * Shared sticky inline find bar used by TerminalOutput and FilePreview.
 * Handles IME-guarded Enter / Shift+Enter / Escape shortcuts, optional inline Esc close
 * adornment, match count display, and Prev/Next match buttons.
 */
export function InlineFindBar({
	theme,
	value,
	onChange,
	placeholder,
	inputRef,
	containerRef,
	containerClassName = 'sticky top-0 z-10 pb-4',
	containerStyle,
	onClose,
	closeLabel = 'Close search (Esc)',
	onEscape,
	onFocus,
	leadingControls,
	afterInputControls,
	trailingControls,
	showMatchNavigation = true,
	currentMatchIndex = 0,
	totalMatches = 0,
	onNextMatch,
	onPrevMatch,
	matchStatusError,
	matchStatusErrorLabel,
	borderColor,
	monospace = false,
	inputFontSize,
	spellCheck,
	inputProps,
	children,
}: InlineFindBarProps) {
	const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === 'Escape' && onEscape && !isImeComposing(e)) {
			e.preventDefault();
			e.stopPropagation();
			onEscape();
			return;
		}
		if (!showMatchNavigation || e.key !== 'Enter') return;
		if (isImeComposing(e)) return;
		if (e.shiftKey) {
			if (onPrevMatch) {
				e.preventDefault();
				onPrevMatch();
			}
		} else if (onNextMatch) {
			e.preventDefault();
			onNextMatch();
		}
	};

	const inputEl = (
		<input
			ref={inputRef}
			type="text"
			value={value}
			onChange={(e) => onChange(e.target.value)}
			onKeyDown={handleKeyDown}
			onFocus={onFocus}
			placeholder={placeholder}
			className={`${onClose ? 'w-full pl-3 pr-14' : 'flex-1 min-w-0 px-3'} py-2 rounded border bg-transparent outline-none text-sm`}
			style={{
				borderColor: borderColor ?? theme.colors.accent,
				color: theme.colors.textMain,
				backgroundColor: theme.colors.bgSidebar,
				fontFamily: monospace ? MONO_FONT_FAMILY : undefined,
				fontSize: inputFontSize,
			}}
			spellCheck={spellCheck}
			autoFocus
			{...inputProps}
		/>
	);

	return (
		<div ref={containerRef} className={containerClassName} style={containerStyle}>
			<div className="relative">
				<div className="flex phone:flex-wrap items-center gap-2" data-inline-find>
					{leadingControls}
					{onClose ? (
						<div className="relative flex-1 min-w-0 phone:basis-full">
							{inputEl}
							<EscCloseButton
								theme={theme}
								variant="adornment"
								label={closeLabel}
								onClose={onClose}
							/>
						</div>
					) : (
						inputEl
					)}
					{afterInputControls}
					{showMatchNavigation && value.trim() && (
						<>
							<span
								className="text-xs whitespace-nowrap"
								style={{
									color: matchStatusError ? theme.colors.error : theme.colors.textDim,
								}}
								title={matchStatusError ?? undefined}
							>
								{matchStatusError && matchStatusErrorLabel
									? matchStatusErrorLabel
									: totalMatches > 0
										? `${currentMatchIndex + 1}/${totalMatches}`
										: 'No matches'}
							</span>
							<button
								onClick={onPrevMatch}
								disabled={totalMatches === 0}
								className="p-1.5 rounded hover:bg-white/10 transition-colors disabled:opacity-30"
								style={{ color: theme.colors.textDim }}
								title="Previous match (Shift+Enter)"
								aria-label="Previous match"
							>
								<ChevronUp className="w-4 h-4" />
							</button>
							<button
								onClick={onNextMatch}
								disabled={totalMatches === 0}
								className="p-1.5 rounded hover:bg-white/10 transition-colors disabled:opacity-30"
								style={{ color: theme.colors.textDim }}
								title="Next match (Enter)"
								aria-label="Next match"
							>
								<ChevronDown className="w-4 h-4" />
							</button>
						</>
					)}
					{trailingControls}
				</div>
				{children}
			</div>
		</div>
	);
}
