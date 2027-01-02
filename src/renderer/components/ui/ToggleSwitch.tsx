import React from 'react';
import { transparentize } from '../../../shared/colorContrast';
import type { Theme } from '../../types';

export type ToggleSwitchSize = 'sm' | 'md';

/**
 * Geometry per size. The knob offsets are absolute positions INSIDE the track,
 * so they only make sense next to the track dimensions they were measured
 * against - keep each row together rather than splitting sizes across maps.
 */
const TOGGLE_SWITCH_GEOMETRY: Record<
	ToggleSwitchSize,
	{ track: string; knob: string; knobOn: string; knobOff: string; spinner: string }
> = {
	md: {
		track: 'w-10 h-5',
		knob: 'w-4 h-4',
		knobOn: 'translate-x-5',
		knobOff: 'translate-x-0.5',
		spinner: 'w-3 h-3',
	},
	sm: {
		track: 'w-8 h-4',
		knob: 'w-3 h-3',
		knobOn: 'translate-x-[17px]',
		knobOff: 'translate-x-0.5',
		spinner: 'w-2.5 h-2.5',
	},
};

export interface ToggleSwitchTrackProps {
	/** Whether the toggle is on */
	checked: boolean;
	/** The current theme */
	theme: Theme;
	/** Pill size. Defaults to the full-size toggle used in settings panes. */
	size?: ToggleSwitchSize;
	/** Mid-flight: spinner in place of the knob, dimmed track */
	busy?: boolean;
	/** Overrides the checked-state track color. Defaults to the theme accent. */
	activeColor?: string;
	/** Overrides the unchecked-state track color. Defaults to the activity bg. */
	inactiveColor?: string;
}

/**
 * The pill graphic on its own - track, knob, and the busy spinner - with no
 * click target and no switch semantics. Reach for this ONLY when the host
 * already owns both (the Cue header wraps the pill and an Enabled/Disabled
 * label in one `role="switch"` button, and a nested button would be invalid).
 * Everywhere else use <ToggleSwitch>.
 */
export function ToggleSwitchTrack({
	checked,
	theme,
	size = 'md',
	busy = false,
	activeColor,
	inactiveColor,
}: ToggleSwitchTrackProps): React.ReactElement {
	const geometry = TOGGLE_SWITCH_GEOMETRY[size];
	const onColor = activeColor ?? theme.colors.accent;
	const offColor = inactiveColor ?? theme.colors.bgActivity;
	const trackColor = busy ? transparentize(onColor, offColor, 0.4) : checked ? onColor : offColor;

	return (
		<span
			className={`relative block ${geometry.track} rounded-full transition-colors`}
			style={{ backgroundColor: trackColor }}
		>
			<span
				className={`absolute left-0 top-0.5 ${geometry.knob} rounded-full bg-white transition-transform ${
					checked ? geometry.knobOn : geometry.knobOff
				} ${busy ? 'opacity-0' : ''}`}
			/>
			{busy && (
				<span className="absolute inset-0 flex items-center justify-center">
					<span
						className={`${geometry.spinner} border-2 border-white border-t-transparent rounded-full animate-spin`}
					/>
				</span>
			)}
		</span>
	);
}

export interface ToggleSwitchProps {
	/** Whether the toggle is on */
	checked: boolean;
	/** Callback when the toggle state changes */
	onChange: (checked: boolean) => void;
	/** The current theme */
	theme: Theme;
	/** Optional aria-label for accessibility */
	ariaLabel?: string;
	/** Optional native tooltip text */
	title?: string;
	/** Whether the toggle is disabled */
	disabled?: boolean;
	/**
	 * The switch is mid-flight: renders a spinner in place of the knob, dims the
	 * track, marks the control aria-busy, and refuses input until it settles.
	 */
	busy?: boolean;
	/**
	 * Overrides the checked-state track color. Defaults to the theme accent; pass
	 * a color only when the surrounding surface gives "on" its own meaning (the
	 * Remote Control modal is green because everything else in it is).
	 */
	activeColor?: string;
	/** Pill size. Defaults to the full-size toggle used in settings panes. */
	size?: ToggleSwitchSize;
	/** Write "On" or "Off" beside the pill, for a switch with no label of its own. */
	showState?: boolean;
}

/**
 * A reusable toggle switch (pill-style) with consistent styling.
 * Matches the design used in SettingsModal and other toggle UIs.
 */
export function ToggleSwitch({
	checked,
	onChange,
	theme,
	ariaLabel,
	title,
	disabled = false,
	busy = false,
	activeColor,
	size = 'md',
	showState = false,
}: ToggleSwitchProps): React.ReactElement {
	const isBlocked = disabled || busy;

	return (
		<button
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				if (!isBlocked) onChange(!checked);
			}}
			className={`focus-ring rounded-full flex-shrink-0 ${
				showState ? 'flex items-center gap-2 whitespace-nowrap ' : ''
			}${
				busy
					? 'cursor-wait animate-pulse'
					: disabled
						? 'opacity-50 cursor-not-allowed'
						: 'cursor-pointer'
			}`}
			role="switch"
			aria-checked={checked}
			aria-label={ariaLabel}
			aria-busy={busy || undefined}
			title={title}
			disabled={isBlocked}
		>
			{showState && (
				<span className="text-sm" style={{ color: theme.colors.textDim }} aria-hidden="true">
					{checked ? 'On' : 'Off'}
				</span>
			)}
			<ToggleSwitchTrack
				checked={checked}
				theme={theme}
				size={size}
				busy={busy}
				activeColor={activeColor}
			/>
		</button>
	);
}
