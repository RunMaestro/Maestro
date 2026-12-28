import { useCallback } from 'react';
import { useInlineWizardContext } from '../../contexts/InlineWizardContext';
import { controlMirroredWizard } from '../../services/wizardControl';
import { selectSessionById, useSessionStore } from '../../stores/sessionStore';
import { isMirroredWizard } from '../../utils/wizardMirror';

/** The Crew Playbook switch of one tab's wizard, whether it runs here or on the desktop. */
export function useWizardCrewToggle(sessionId: string, tabId: string | undefined) {
	const { getStateForTab, setCrewCompatible } = useInlineWizardContext();
	const mirrored = useSessionStore((state) => {
		const tab = selectSessionById(sessionId)(state)?.aiTabs.find((item) => item.id === tabId);
		return isMirroredWizard(tab) ? Boolean(tab?.wizardState?.crewCompatible) : undefined;
	});
	const crewCompatible =
		mirrored ?? (tabId ? Boolean(getStateForTab(tabId)?.crewCompatible) : false);
	const onToggleCrewCompatible = useCallback(() => {
		if (mirrored === undefined || !tabId) {
			setCrewCompatible(!crewCompatible, tabId);
			return;
		}
		void controlMirroredWizard(sessionId, tabId, { action: 'crew', enabled: !crewCompatible });
	}, [crewCompatible, mirrored, sessionId, setCrewCompatible, tabId]);
	return { crewCompatible, onToggleCrewCompatible };
}
