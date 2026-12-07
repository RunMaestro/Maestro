import type { QuickAction } from '../types';
import type { CrewModalTab } from '../../../stores/crewStore';

export interface BuildCrewCommandsArgs {
	/** Maestro Crew Encore Feature state - invisible while off. */
	crewEnabled: boolean;
	/** True while Crew HQ is popped out into a floating window. */
	crewFloating: boolean;
	/** Open Crew HQ (optionally switching to a specific tab). */
	openCrewHq: (tab?: CrewModalTab) => void;
	/** Toggle floating vs docked presentation of Crew HQ. */
	toggleCrewFloating: () => void;
	/** Trigger the Chaos Drill adversarial security self-test. */
	runCrewChaosDrill: () => void;
	setQuickActionOpen: (open: boolean) => void;
	shortcuts: {
		openCrew?: QuickAction['shortcut'];
		openCrewDossiers?: QuickAction['shortcut'];
		toggleCrewFloating?: QuickAction['shortcut'];
	};
}

/**
 * Contiguous `Crew:` Command Palette family (Way In #2).
 *
 * Returns an empty array when `encoreFeatures.crew` is off so Crew leaves zero
 * visible footprint in Quick Actions while disabled.
 */
export function buildCrewCommands({
	crewEnabled,
	crewFloating,
	openCrewHq,
	toggleCrewFloating,
	runCrewChaosDrill,
	setQuickActionOpen,
	shortcuts,
}: BuildCrewCommandsArgs): QuickAction[] {
	if (!crewEnabled) return [];

	return [
		{
			id: 'crew-open-hq',
			label: 'Crew: Open Crew HQ',
			shortcut: shortcuts.openCrew,
			subtext: 'Live FlashMob stage, UML handoff diagrams, dossiers, and watercooler',
			action: () => {
				openCrewHq();
				setQuickActionOpen(false);
			},
		},
		{
			id: 'crew-live-stage',
			label: 'Crew: Live Stage',
			subtext: 'Watch engaged personas, progress gates, and live Sequence / Activity UML',
			action: () => {
				openCrewHq('stage');
				setQuickActionOpen(false);
			},
		},
		{
			id: 'crew-team-roster-dossiers',
			label: 'Crew: Team Roster & Dossiers',
			shortcut: shortcuts.openCrewDossiers,
			subtext: 'Browse audited Verified Value KPIs and 5-horizon contribution spotlights',
			action: () => {
				openCrewHq('roster');
				setQuickActionOpen(false);
			},
		},
		{
			id: 'crew-watercooler',
			label: 'Crew: Watercooler',
			subtext: 'Manage Banter Level, Desk Pokes, Diff Roasts, Mock PIP Cards, and Non-VV Kudos',
			action: () => {
				openCrewHq('watercooler');
				setQuickActionOpen(false);
			},
		},
		{
			id: 'crew-toggle-floating',
			label: 'Crew: Toggle Floating Stage',
			shortcut: shortcuts.toggleCrewFloating,
			subtext: crewFloating
				? 'Dock Crew HQ back into a centered modal window'
				: 'Pop Crew HQ out into a floating window while you keep typing',
			action: () => {
				toggleCrewFloating();
				setQuickActionOpen(false);
			},
		},
		{
			id: 'crew-run-chaos-drill',
			label: 'Crew: Run Chaos Drill',
			subtext: 'Execute ephemeral adversarial self-test verifying read-only WAL and DLP floors',
			action: () => {
				runCrewChaosDrill();
				setQuickActionOpen(false);
			},
		},
	];
}
