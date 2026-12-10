import { LogOut } from 'lucide-react';
import type { Theme } from '../../../../../types';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../DisplayTab/components/SectionCard';
import { ToggleSettingRow } from '../../DisplayTab/components/ToggleSettingRow';

interface QuitConfirmationSectionProps {
	theme: Theme;
	confirmQuitWhileBusy: boolean;
	setConfirmQuitWhileBusy: (enabled: boolean) => void;
}

export function QuitConfirmationSection({
	theme,
	confirmQuitWhileBusy,
	setConfirmQuitWhileBusy,
}: QuitConfirmationSectionProps) {
	return (
		<div data-setting-id="general-confirm-quit-while-busy">
			<SettingsSectionHeading icon={LogOut}>Quit Confirmation</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					theme={theme}
					title="Confirm before quitting while agents are working"
					description="Ask before quitting Maestro or closing its main window while an agent is thinking, an Auto Run is going, or a terminal task, Cue run, or group chat is active. Enabled by default."
					checked={confirmQuitWhileBusy}
					onChange={setConfirmQuitWhileBusy}
					ariaLabel="Confirm before quitting while agents are working"
					clickableRow
				/>
			</SectionCard>
		</div>
	);
}
