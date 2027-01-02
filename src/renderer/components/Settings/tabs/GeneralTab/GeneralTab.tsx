import { useId } from 'react';
import type { Theme } from '../../../../types';
import { SettingsSectionList } from '../../SettingsSectionList';
import type { SettingsSectionGroup } from '../../settingsSections';
import { GENERAL_SECTION_GROUPS } from './sections';
import type { GeneralTabProps } from './types';

export type { GeneralTabProps } from './types';

export function GeneralTab({ theme, isOpen }: GeneralTabProps) {
	return (
		<div className="space-y-5">
			{GENERAL_SECTION_GROUPS.map((group) => (
				<SectionGroup key={group.label} group={group} theme={theme} isOpen={isOpen} />
			))}
		</div>
	);
}

function SectionGroup({
	group,
	theme,
	isOpen,
}: {
	group: SettingsSectionGroup;
	theme: Theme;
	isOpen: boolean;
}) {
	const headingId = useId();
	return (
		<section aria-labelledby={headingId}>
			<h3
				id={headingId}
				className="text-sm font-bold border-b pb-1.5 mb-3"
				style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
			>
				{group.label}
			</h3>
			<SettingsSectionList sections={group.sections} theme={theme} isOpen={isOpen} />
		</section>
	);
}
