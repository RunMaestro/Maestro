import { ShieldCheck } from 'lucide-react';
import type { Theme } from '../../../../../types';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../DisplayTab/components/SectionCard';
import { ToggleSettingRow } from '../../DisplayTab/components/ToggleSettingRow';

interface AutoPrivilegeCueSectionProps {
	theme: Theme;
	cueAutoGrantPrivileges: boolean;
	setCueAutoGrantPrivileges: (enabled: boolean) => void;
}

export function AutoPrivilegeCueSection({
	theme,
	cueAutoGrantPrivileges,
	setCueAutoGrantPrivileges,
}: AutoPrivilegeCueSectionProps) {
	return (
		<div data-setting-id="general-cue-auto-grant-privileges">
			<SettingsSectionHeading icon={ShieldCheck}>Automatic Privilege Cues</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					theme={theme}
					title="Auto-grant privileges when a model stops and asks"
					description="Automatically approve tool permission prompts and cue agents to continue with full privileges when they stop to ask for approval. Read-only tabs are always respected."
					checked={cueAutoGrantPrivileges}
					onChange={setCueAutoGrantPrivileges}
					ariaLabel="Auto-grant privileges when a model stops and asks"
					clickableRow
				/>
			</SectionCard>
		</div>
	);
}
