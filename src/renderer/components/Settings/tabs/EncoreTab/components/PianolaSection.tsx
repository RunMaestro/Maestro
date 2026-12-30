import { useEffect, useState } from 'react';
import { Globe, Wrench } from 'lucide-react';
import type { Theme } from '../../../../../types';
import type { WebUserPublic } from '../../../../../../shared/webLogin';
import { useSettingsStore } from '../../../../../stores/settingsStore';
import { notifyToast } from '../../../../../stores/notificationStore';
import { ipcErrorMessage } from '../../../../../utils/ipcErrorMessage';
import { isWebDesktop } from '../../../../../utils/runtimeContext';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../DisplayTab/components/SectionCard';
import { ToggleSettingRow } from '../../DisplayTab/components/ToggleSettingRow';

/** What the workspace cannot decide for itself: who counts as you, and repairs. */
export function PianolaSection({ theme }: { theme: Theme }) {
	const [saving, setSaving] = useState(false);
	const enabled = useSettingsStore((s) => s.encoreFeatures.pianola);
	const autoFixEnabled = useSettingsStore((s) => s.pianolaAutoFixEnabled);
	const setAutoFixEnabled = useSettingsStore((s) => s.setPianolaAutoFixEnabled);

	return (
		<div className="space-y-6">
			{/* Only this window can name the account, so a browser never sees the choice. */}
			{enabled && !isWebDesktop() && <WebOwner theme={theme} />}
			<div data-setting-id="encore-pianola-auto-fix">
				<SettingsSectionHeading
					icon={Wrench}
					description="Applies to automatic PR CI check fixes and bounded task plan repairs."
				>
					Automatic repairs
				</SettingsSectionHeading>
				<SectionCard theme={theme}>
					<ToggleSettingRow
						theme={theme}
						title="Allow automatic repairs"
						ariaLabel="Allow automatic repairs"
						description="Let Pianola send failing PR check names to idle agent tabs so they can inspect logs and fix CI (when your instructions allow it), and send bounded repair attempts (default 2, overridable by program charter) when a planned task fails verification. Nothing is merged automatically."
						checked={autoFixEnabled}
						disabled={saving || !enabled}
						onChange={(value) => {
							setSaving(true);
							void setAutoFixEnabled(value)
								.catch((error: unknown) =>
									notifyToast({
										color: 'red',
										title: 'Pianola',
										message: `Could not save repair permission: ${ipcErrorMessage(error)}`,
									})
								)
								.finally(() => setSaving(false));
						}}
						clickableRow
					/>
				</SectionCard>
			</div>
		</div>
	);
}

/** Names the Web Login account that may choose watched agents from a browser or phone. */
function WebOwner({ theme }: { theme: Theme }) {
	const webLogin = useSettingsStore((s) => s.encoreFeatures.webLogin);
	const [accounts, setAccounts] = useState<WebUserPublic[]>([]);
	const [owner, setOwner] = useState<string | null>(null);

	useEffect(() => {
		if (!webLogin) return;
		let live = true;
		Promise.all([window.maestro.webLogin.listUsers(), window.maestro.pianola.getWebOwner()])
			.then(([users, current]) => {
				if (!live) return;
				setAccounts(users.filter((user) => !user.disabled));
				setOwner(current);
			})
			.catch((error: unknown) =>
				notifyToast({ color: 'red', title: 'Pianola', message: ipcErrorMessage(error) })
			);
		return () => {
			live = false;
		};
	}, [webLogin]);

	return (
		<div data-setting-id="encore-pianola-web-owner">
			<SettingsSectionHeading
				icon={Globe}
				description="Lets you choose which agents Pianola watches from a browser or phone, signed in as yourself. Nobody else who opens Maestro on the web can change that choice."
			>
				Your web account
			</SettingsSectionHeading>
			<SectionCard theme={theme}>
				{webLogin && accounts.length > 0 ? (
					<select
						aria-label="Your web account"
						className="w-full px-3 py-2 rounded-lg border text-sm focus-ring"
						style={{
							backgroundColor: theme.colors.bgMain,
							borderColor: theme.colors.border,
							color: theme.colors.textMain,
						}}
						value={accounts.some((user) => user.id === owner) ? (owner ?? '') : ''}
						onChange={(event) => {
							const next = event.target.value || null;
							window.maestro.pianola
								.setWebOwner(next)
								.then(() => setOwner(next))
								.catch((error: unknown) =>
									notifyToast({ color: 'red', title: 'Pianola', message: ipcErrorMessage(error) })
								);
						}}
					>
						<option value="">None. Agents are chosen on this desktop only.</option>
						{accounts.map((user) => (
							<option key={user.id} value={user.id}>
								{user.displayName} ({user.username})
							</option>
						))}
					</select>
				) : (
					<p className="text-sm" style={{ color: theme.colors.textMain }}>
						Turn on Web Login under Plugins and add an account for yourself first.
					</p>
				)}
			</SectionCard>
		</div>
	);
}
