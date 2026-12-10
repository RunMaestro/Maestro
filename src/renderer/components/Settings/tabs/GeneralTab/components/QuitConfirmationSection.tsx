import { LogOut } from 'lucide-react';
import type { Theme } from '../../../../../types';
import { SettingCheckbox } from '../../../../SettingCheckbox';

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
			<SettingCheckbox
				icon={LogOut}
				sectionLabel="Quit Confirmation"
				title="Confirm before quitting while agents are working"
				description="Ask before quitting Maestro or closing its main window while an agent is thinking, an Auto Run is going, or a terminal task, Cue run, or group chat is active. Enabled by default."
				checked={confirmQuitWhileBusy}
				onChange={setConfirmQuitWhileBusy}
				theme={theme}
			/>
		</div>
	);
}
