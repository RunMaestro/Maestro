/**
 * Director's Notes - the Computer History tab.
 *
 * The viewer's Overview over the Director's Notes lookback, beside the switch
 * that lets the AI Overview read the same digests. Mounted only while it is
 * the active tab, and offered only where the viewer is (`canOpenComputerHistory`),
 * so a switched-off Computer History leaves no trace here.
 */

import { forwardRef, useImperativeHandle, useRef, useState } from 'react';
import type { Theme } from '../../types';
import { useSettingsValues } from '../../hooks/settings/useSettings';
import { useModalStore } from '../../stores/modalStore';
import { DURATION_MS } from '../../../shared/duration';
import { OverviewPanel } from '../ComputerHistory/OverviewPanel';
import { ToggleSettingRow } from '../Settings/primitives/ToggleSettingRow';
import type { TabFocusHandle } from './OverviewTab';
import { INCLUDE_COMPUTER_HISTORY_COPY } from './computerHistoryCopy';

interface ComputerHistoryTabProps {
	theme: Theme;
	/** The lookback the other tabs share; null is all time. */
	lookbackHours: number | null;
	/** Close Director's Notes: the viewer and Settings both open below it. */
	onClose: () => void;
	onOpenSetting: (settingId: string) => void;
}

export const ComputerHistoryTab = forwardRef<TabFocusHandle, ComputerHistoryTabProps>(
	function ComputerHistoryTab({ theme, lookbackHours, onClose, onOpenSetting }, ref) {
		const { directorNotesSettings, setDirectorNotesSettings } = useSettingsValues();
		const scrollRef = useRef<HTMLDivElement>(null);
		const [nowMs] = useState(() => Date.now());
		const included = directorNotesSettings.includeComputerHistory === true;

		useImperativeHandle(ref, () => ({ focus: () => scrollRef.current?.focus() }), []);

		return (
			<div
				ref={scrollRef}
				tabIndex={0}
				className="h-full overflow-y-auto px-6 py-5 outline-none"
				data-testid="director-notes-computer-history"
			>
				<div
					className="max-w-4xl mx-auto mb-6 pb-4 border-b select-none"
					style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
				>
					<ToggleSettingRow
						theme={theme}
						title={INCLUDE_COMPUTER_HISTORY_COPY.title}
						description={INCLUDE_COMPUTER_HISTORY_COPY.description}
						checked={included}
						onChange={(checked) =>
							setDirectorNotesSettings({
								...directorNotesSettings,
								includeComputerHistory: checked,
							})
						}
						clickableRow
					/>
				</div>
				<OverviewPanel
					theme={theme}
					sinceMs={lookbackHours === null ? undefined : nowMs - lookbackHours * DURATION_MS.hour}
					untilMs={nowMs}
					onOpenDay={(startMs, endMs) => {
						onClose();
						useModalStore
							.getState()
							.openModal('computerHistory', { timelineFocus: { startMs, endMs } });
					}}
					onOpenSettings={() => onOpenSetting('encore-computer-history')}
				/>
			</div>
		);
	}
);
