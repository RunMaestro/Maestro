import { Users } from 'lucide-react';
import type { Theme } from '../../../../../types';
import { useSettingsStore } from '../../../../../stores/settingsStore';

interface PlaybookChoicePanelProps {
	theme: Theme;
	/** Hidden until there is a directory to work in, like the Continue button. */
	show: boolean;
	isSkipping: boolean;
	skipError: string | null;
	onSkip: () => void;
	/** Whether Crew-compatible Auto Run Playbook mode is enabled */
	crewCompatible?: boolean;
	/** Callback when user toggles Crew-compatible Auto Run Playbook mode */
	onToggleCrewCompatible?: (enabled: boolean) => void;
}

/**
 * What the next step actually is, and how to opt out of it.
 *
 * Continue leads into a discovery conversation and then a generated playbook.
 * That is the right path for work you are about to start and the wrong one for
 * a repository that already has its own planning system, so the way out has to
 * be visible BEFORE the conversation spends a turn (issue #1225).
 */
export function PlaybookChoicePanel({
	theme,
	show,
	isSkipping,
	skipError,
	onSkip,
	crewCompatible = false,
	onToggleCrewCompatible,
}: PlaybookChoicePanelProps): JSX.Element | null {
	const crewEnabled = useSettingsStore((s) => s.encoreFeatures?.crew === true);
	if (!show) return null;

	return (
		<div className="flex flex-col items-center gap-2 mt-4">
			<p className="text-xs max-w-lg text-center" style={{ color: theme.colors.textDim }}>
				Next I'll look over the project and write you a <strong>playbook</strong>: a markdown
				checklist of tasks that Auto Run can work through unattended.
			</p>

			{crewEnabled && onToggleCrewCompatible && (
				<button
					type="button"
					onClick={() => onToggleCrewCompatible(!crewCompatible)}
					aria-pressed={Boolean(crewCompatible)}
					className="w-full max-w-lg mt-1 px-3.5 py-2.5 rounded-lg border text-left transition-all focus:outline-none focus:ring-2 focus:ring-offset-2"
					style={{
						borderColor: crewCompatible ? theme.colors.accent : theme.colors.border,
						backgroundColor: crewCompatible ? `${theme.colors.accent}12` : theme.colors.bgSidebar,
						['--tw-ring-color' as any]: theme.colors.accent,
						['--tw-ring-offset-color' as any]: theme.colors.bgMain,
					}}
					data-testid="onboarding-wizard-crew-playbook-toggle"
				>
					<div className="flex items-start gap-2.5">
						<div
							className="p-1.5 rounded-md shrink-0 mt-0.5"
							style={{
								backgroundColor: crewCompatible
									? `${theme.colors.accent}25`
									: `${theme.colors.border}40`,
							}}
						>
							<Users
								className="w-3.5 h-3.5"
								style={{
									color: crewCompatible ? theme.colors.accent : theme.colors.textDim,
								}}
							/>
						</div>
						<div className="flex-1 min-w-0">
							<div className="flex items-center justify-between gap-2">
								<span className="text-xs font-semibold" style={{ color: theme.colors.textMain }}>
									Crew-compatible Auto Run Playbook
								</span>
								<span
									className="text-2xs font-medium px-2 py-0.5 rounded-full shrink-0"
									style={{
										backgroundColor: crewCompatible
											? `${theme.colors.accent}25`
											: theme.colors.bgMain,
										color: crewCompatible ? theme.colors.accent : theme.colors.textDim,
										border: `1px solid ${
											crewCompatible ? `${theme.colors.accent}60` : theme.colors.border
										}`,
									}}
								>
									{crewCompatible ? 'On' : 'Off'}
								</span>
							</div>
							<p className="text-2xs mt-0.5" style={{ color: theme.colors.textDim }}>
								Use Crew personas for planning, decomposition, implementation waves, and adversarial
								verification.
							</p>
						</div>
					</div>
				</button>
			)}

			<button
				onClick={onSkip}
				disabled={isSkipping}
				className="text-xs underline underline-offset-2 transition-opacity focus:outline-none focus:ring-2 focus:ring-offset-2 rounded px-2 py-1"
				style={{
					color: theme.colors.textDim,
					opacity: isSkipping ? 0.6 : 1,
					cursor: isSkipping ? 'wait' : 'pointer',
					['--tw-ring-color' as any]: theme.colors.accent,
					['--tw-ring-offset-color' as any]: theme.colors.bgMain,
				}}
			>
				{isSkipping ? 'Creating your agent...' : 'Skip that, just create the agent'}
			</button>

			{skipError && (
				<p className="text-xs" style={{ color: theme.colors.error }}>
					{skipError}
				</p>
			)}
		</div>
	);
}
