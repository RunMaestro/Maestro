/**
 * The mode of an ACP Agent tab ("Ask", "Plan", "Code"): a pill beside the model and effort
 * in the toolbar, or a section of the phone's options sheet. The agent names its modes, so
 * nothing is drawn for an agent that offers no choice.
 */

import { memo, useState } from 'react';
import { Compass } from 'lucide-react';
import { useAcpTabMode } from '../../../hooks/agent/useAcpTabMode';
import { isProviderEnabled } from '../../../../shared/providerEncoreGate';
import { useSettingsStore } from '../../../stores/settingsStore';
import type { Session, Theme } from '../../../types';
import { FilterableSelect } from '../../ui/FilterableSelect';
import { PhoneSheetOptionRow, PhoneSheetSection } from '../../ui/PhoneSheetRows';

interface AcpModePickerProps {
	theme: Theme;
	session: Session;
	surface: 'toolbar' | 'sheet';
}

/** Shown until the tab's session says which mode it is in. */
const UNKNOWN_MODE = 'default';

export const AcpModePicker = memo(function AcpModePicker(props: AcpModePickerProps) {
	// With the ACP feature off the agent cannot run, so nothing is asked and nothing is drawn.
	const enabled = useSettingsStore((s) => isProviderEnabled('acp', s.encoreFeatures));
	return enabled ? <ModePicker {...props} /> : null;
});

function ModePicker({ theme, session, surface }: AcpModePickerProps) {
	const { modes, current, setMode } = useAcpTabMode(session, session.activeTabId);
	const [expanded, setExpanded] = useState(false);
	if (modes.length < 2) return null;

	if (surface === 'toolbar') {
		return (
			<FilterableSelect
				theme={theme}
				options={modes.map(({ id, name }) => ({ value: id, label: name }))}
				value={current}
				onChange={setMode}
				prefix="Mode"
				emptyLabel={UNKNOWN_MODE}
				filterPlaceholder="Filter modes..."
				ariaLabel="Mode of the agent"
				title="How the agent works in this tab. The agent names its own modes."
				placement="above"
				testId="acp-mode-picker"
			/>
		);
	}

	return (
		<PhoneSheetSection
			icon={Compass}
			label="Mode"
			value={modes.find(({ id }) => id === current)?.name ?? UNKNOWN_MODE}
			accent={theme.colors.accentText}
			expanded={expanded}
			onToggle={() => setExpanded((open) => !open)}
			theme={theme}
			testId="composer-options-acp-mode"
		>
			{modes.map(({ id, name }) => (
				<PhoneSheetOptionRow
					key={id}
					label={name}
					selected={id === current}
					accent={theme.colors.accentText}
					onSelect={() => setMode(id)}
					theme={theme}
				/>
			))}
		</PhoneSheetSection>
	);
}
