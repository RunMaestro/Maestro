import { useEffect, useState } from 'react';
import { Download, FlaskConical, RefreshCw } from 'lucide-react';
import type { Theme } from '../../../../../types';
import { formatCalendarDay } from '../../../../../../shared/formatters';
import { harnessRulesInactiveText } from '../../../../../../shared/harness-rules/status';
import type { HarnessRulesStatus } from '../../../../../../shared/harness-rules/status';
import { toLocalYmd } from '../../../../../../shared/localDay';
import { ToggleSwitch } from '../../../../ui/ToggleSwitch';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { ToggleSettingRow } from '../../DisplayTab/components/ToggleSettingRow';

interface UpdatesSectionProps {
	theme: Theme;
	checkForUpdatesOnStartup: boolean;
	setCheckForUpdatesOnStartup: (enabled: boolean) => void;
	autoInstallUpdates: boolean;
	setAutoInstallUpdates: (enabled: boolean) => void;
	autoInstallUpdatesMaxWaitHours: number;
	setAutoInstallUpdatesMaxWaitHours: (hours: number) => void;
	enableBetaUpdates: boolean;
	setEnableBetaUpdates: (enabled: boolean) => void;
	harnessRuleUpdates: boolean;
	setHarnessRuleUpdates: (enabled: boolean) => void;
}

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
				// Expected when the host cannot answer (an older host over the web
				// bridge, the service not started yet): show no status line.
				if (!cancelled) setLine(null);
			});
		return () => {
			cancelled = true;
		};
	}, [enabled]);
	return line;
}

export function UpdatesSection({
	theme,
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
}: UpdatesSectionProps) {
	const harnessStatusLine = useHarnessRulesStatusLine(harnessRuleUpdates);
	return (
		<div>
			<SettingsSectionHeading icon={Download}>Updates</SettingsSectionHeading>
			<div
				className="p-3 rounded border space-y-3"
				style={{ borderColor: theme.colors.border, backgroundColor: theme.colors.bgMain }}
			>
				<div
					data-setting-id="general-updates"
					className="flex items-center justify-between cursor-pointer"
					onClick={() => setCheckForUpdatesOnStartup(!checkForUpdatesOnStartup)}
					role="button"
					tabIndex={0}
					onKeyDown={(e) => {
						if (e.key === 'Enter' || e.key === ' ') {
							e.preventDefault();
							setCheckForUpdatesOnStartup(!checkForUpdatesOnStartup);
						}
					}}
				>
					<div className="flex-1 pr-3">
						<div className="font-medium" style={{ color: theme.colors.textMain }}>
							Check for updates automatically
						</div>
						<div className="text-xs opacity-70 mt-0.5">
							Check for new Maestro versions on startup and once per day while the app is running.
							Also sends an anonymous check-in (a random install ID, app version, OS, and theme) so
							we can count active installs. Turning this off disables both.
						</div>
					</div>
					<ToggleSwitch
						checked={checkForUpdatesOnStartup}
						onChange={setCheckForUpdatesOnStartup}
						theme={theme}
						ariaLabel="Check for updates automatically"
					/>
				</div>

				{checkForUpdatesOnStartup && (
					<div
						data-setting-id="general-auto-install-updates"
						className="pt-3 border-t space-y-3"
						style={{ borderColor: theme.colors.border }}
					>
						<div
							className="flex items-center justify-between cursor-pointer"
							onClick={() => setAutoInstallUpdates(!autoInstallUpdates)}
							role="button"
							tabIndex={0}
							onKeyDown={(e) => {
								if (e.key === 'Enter' || e.key === ' ') {
									e.preventDefault();
									setAutoInstallUpdates(!autoInstallUpdates);
								}
							}}
						>
							<div className="flex-1 pr-3">
								<div
									className="font-medium flex items-center gap-2"
									style={{ color: theme.colors.textMain }}
								>
									<RefreshCw className="w-4 h-4" />
									Install updates automatically
								</div>
								<div className="text-xs opacity-70 mt-0.5">
									Download a new version and restart into it on its own, once no work would be lost.
									Agents finish their turns first. An Auto Run that will finish within the wait
									below finishes first; a longer one is saved and resumes after the restart with its
									elapsed time and stats intact.
								</div>
							</div>
							<ToggleSwitch
								checked={autoInstallUpdates}
								onChange={setAutoInstallUpdates}
								theme={theme}
								ariaLabel="Install updates automatically"
							/>
						</div>
						{autoInstallUpdates && (
							<div className="flex items-center gap-2">
								<label className="text-xs opacity-70" htmlFor="auto-install-updates-max-wait">
									Wait for Auto Runs that finish within (hours)
								</label>
								<input
									id="auto-install-updates-max-wait"
									type="number"
									min={0}
									value={autoInstallUpdatesMaxWaitHours}
									onChange={(e) =>
										setAutoInstallUpdatesMaxWaitHours(parseInt(e.target.value, 10) || 0)
									}
									className="w-20 p-1.5 rounded border bg-transparent outline-none text-xs"
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								/>
							</div>
						)}
					</div>
				)}

				<div
					data-setting-id="general-beta-updates"
					className="flex items-center justify-between cursor-pointer pt-3 border-t"
					style={{ borderColor: theme.colors.border }}
					onClick={() => setEnableBetaUpdates(!enableBetaUpdates)}
					role="button"
					tabIndex={0}
					onKeyDown={(e) => {
						if (e.key === 'Enter' || e.key === ' ') {
							e.preventDefault();
							setEnableBetaUpdates(!enableBetaUpdates);
						}
					}}
				>
					<div className="flex-1 pr-3">
						<div
							className="font-medium flex items-center gap-2"
							style={{ color: theme.colors.textMain }}
						>
							<FlaskConical className="w-4 h-4" />
							Include beta and release candidate updates
						</div>
						<div className="text-xs opacity-70 mt-0.5">
							Opt-in to receive pre-release versions (e.g., v0.11.1-rc, v0.12.0-beta). These may
							contain experimental features and bugs.
						</div>
					</div>
					<ToggleSwitch
						checked={enableBetaUpdates}
						onChange={setEnableBetaUpdates}
						theme={theme}
						ariaLabel="Include beta and release candidate updates"
					/>
				</div>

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
			</div>
		</div>
	);
}
