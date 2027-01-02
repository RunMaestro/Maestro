import { useEffect, useState } from 'react';
import { Download, FlaskConical, RefreshCw } from 'lucide-react';
import { formatCalendarDay } from '../../../../../../shared/formatters';
import { harnessRulesInactiveText } from '../../../../../../shared/harness-rules/status';
import type { HarnessRulesStatus } from '../../../../../../shared/harness-rules/status';
import { toLocalYmd } from '../../../../../../shared/localDay';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { NumberSettingRow, SectionCard, ToggleSettingRow } from '../../../primitives';
import type { SettingsSectionProps } from '../../../settingsSections';

/** The one line under the Claude dialog fixes toggle: what is in force right now. */
export function harnessRulesStatusLine(status: HarnessRulesStatus): string {
	if (!status.effective.active) return harnessRulesInactiveText(status.effective.reason);
	if (!status.pack) return 'Using the built-in rules.';
	const expires = new Date(status.pack.expiresAt);
	const expiry = Number.isNaN(expires.getTime())
		? status.pack.expiresAt
		: formatCalendarDay(toLocalYmd(expires));
	return `Using fix pack #${status.pack.serial}, valid until ${expiry}.`;
}

/**
 * Reads the effective harness rules state from the main process. Refetches when
 * the setting changes; a failed read shows nothing rather than a wrong state.
 */
function useHarnessRulesStatusLine(enabled: boolean): string | null {
	const [line, setLine] = useState<string | null>(null);
	useEffect(() => {
		let cancelled = false;
		const api = window.maestro?.harnessRules;
		if (!api) {
			setLine(null);
			return;
		}
		api
			.status()
			.then((status) => {
				if (!cancelled) setLine(harnessRulesStatusLine(status));
			})
			.catch(() => {
				if (!cancelled) setLine(null);
			});
		return () => {
			cancelled = true;
		};
	}, [enabled]);
	return line;
}

export function UpdatesSection({ theme }: SettingsSectionProps) {
	const {
		checkForUpdatesOnStartup,
		setCheckForUpdatesOnStartup,
		autoInstallUpdates,
		setAutoInstallUpdates,
		autoInstallUpdatesMaxWaitHours,
		setAutoInstallUpdatesMaxWaitHours,
		enableBetaUpdates,
		setEnableBetaUpdates,
		harnessRuleUpdates,
		setHarnessRuleUpdates,
	} = useSettingsValues();
	const harnessStatusLine = useHarnessRulesStatusLine(harnessRuleUpdates);

	return (
		<div>
			<SettingsSectionHeading icon={Download}>Updates</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					data-setting-id="general-updates"
					theme={theme}
					title="Check for updates automatically"
					titleClassName="font-medium"
					description="Check for new Maestro versions on startup and once per day while the app is running. Also sends an anonymous check-in (a random install ID, app version, OS, and theme) so we can count active installs. Turning this off disables both."
					checked={checkForUpdatesOnStartup}
					onChange={setCheckForUpdatesOnStartup}
					ariaLabel="Check for updates automatically"
					clickableRow
				/>

				{checkForUpdatesOnStartup && (
					<div
						data-setting-id="general-auto-install-updates"
						className="pt-3 border-t space-y-3"
						style={{ borderColor: theme.colors.border }}
					>
						<ToggleSettingRow
							theme={theme}
							title={
								<span className="flex items-center gap-2">
									<RefreshCw className="w-4 h-4" />
									Install updates automatically
								</span>
							}
							titleClassName="font-medium"
							description="Download a new version and restart into it on its own, once no work would be lost. Agents finish their turns first. An Auto Run that will finish within the wait below finishes first; a longer one is saved and resumes after the restart with its elapsed time and stats intact."
							checked={autoInstallUpdates}
							onChange={setAutoInstallUpdates}
							ariaLabel="Install updates automatically"
							clickableRow
						/>
						{autoInstallUpdates && (
							<NumberSettingRow
								theme={theme}
								id="auto-install-updates-max-wait"
								data-setting-id="general-auto-install-max-wait"
								label="Wait for Auto Runs that finish within (hours)"
								min={0}
								value={autoInstallUpdatesMaxWaitHours}
								onChange={setAutoInstallUpdatesMaxWaitHours}
							/>
						)}
					</div>
				)}

				<ToggleSettingRow
					data-setting-id="general-beta-updates"
					theme={theme}
					title={
						<span className="flex items-center gap-2">
							<FlaskConical className="w-4 h-4" />
							Include beta and release candidate updates
						</span>
					}
					titleClassName="font-medium"
					description="Opt-in to receive pre-release versions (e.g., v0.11.1-rc, v0.12.0-beta). These may contain experimental features and bugs."
					checked={enableBetaUpdates}
					onChange={setEnableBetaUpdates}
					ariaLabel="Include beta and release candidate updates"
					borderTop
					clickableRow
				/>

				<div data-setting-id="general-harness-rule-updates">
					<ToggleSettingRow
						theme={theme}
						title="Claude dialog fixes"
						description="Downloads signed fixes for Claude Code's startup dialogs from runmaestro.ai, so a Claude Code update that changes a dialog does not break TUI-mode agents until the next Maestro release. Nothing about you is sent."
						checked={harnessRuleUpdates}
						onChange={setHarnessRuleUpdates}
						ariaLabel="Claude dialog fixes"
						borderTop
						clickableRow
					/>
					{harnessStatusLine && <p className="text-xs-plus opacity-55 mt-1">{harnessStatusLine}</p>}
				</div>
			</SectionCard>
		</div>
	);
}
