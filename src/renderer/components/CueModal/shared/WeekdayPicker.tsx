/**
 * WeekdayPicker - shared 7-day toggle strip (`mon`..`sun`) used by both
 * `CuePipelineEditor` (`TriggerConfig`) and `CueModal` (`ScheduledTaskForm`).
 */

import { memo } from 'react';
import { CUE_SCHEDULE_DAYS, type CueScheduleDay } from '../../../../shared/cue/contracts';
import type { Theme } from '../../../types';

export interface WeekdayPickerProps {
	value: readonly string[];
	onChange: (days: CueScheduleDay[]) => void;
	theme: Theme;
	/** Visual style: 'solid' (accent fill, pipeline panel) | 'tinted' (subtle fill, task form). */
	variant?: 'solid' | 'tinted';
}

export const WeekdayPicker = memo(function WeekdayPicker({
	value,
	onChange,
	theme,
	variant = 'tinted',
}: WeekdayPickerProps) {
	const toggleDay = (day: CueScheduleDay) => {
		const next = value.includes(day)
			? (value.filter((entry) => entry !== day) as CueScheduleDay[])
			: CUE_SCHEDULE_DAYS.filter((entry) => entry === day || value.includes(entry));
		onChange(next);
	};

	return (
		<div className="flex gap-1 flex-wrap">
			{CUE_SCHEDULE_DAYS.map((day) => {
				const isActive = value.includes(day);
				const activeBg = variant === 'solid' ? theme.colors.accent : `${theme.colors.accent}20`;
				const activeColor =
					variant === 'solid' ? theme.colors.accentForeground : theme.colors.accent;
				return (
					<button
						key={day}
						type="button"
						onClick={() => toggleDay(day)}
						aria-pressed={isActive}
						className={
							variant === 'solid'
								? 'px-2 py-0.5 rounded text-[11px] capitalize cursor-pointer'
								: 'px-2 py-1 rounded text-xs uppercase cursor-pointer'
						}
						style={{
							backgroundColor: isActive ? activeBg : theme.colors.bgActivity,
							color: isActive ? activeColor : theme.colors.textDim,
							border: `1px solid ${isActive ? theme.colors.accent : theme.colors.border}`,
						}}
					>
						{day}
					</button>
				);
			})}
		</div>
	);
});
