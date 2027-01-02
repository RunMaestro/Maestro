import type { Theme } from '../../types';
import type { SettingsSectionDef } from './settingsSections';

interface SettingsSectionListProps {
	sections: readonly SettingsSectionDef[];
	theme: Theme;
	isOpen: boolean;
}

/** Draws a run of sections at the standard spacing: a whole tab, or one group of a tab. */
export function SettingsSectionList({ sections, theme, isOpen }: SettingsSectionListProps) {
	return (
		<div className="space-y-5">
			{sections.map(({ key, Component }) => (
				<Component key={key} theme={theme} isOpen={isOpen} />
			))}
		</div>
	);
}
