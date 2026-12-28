import { AlertTriangle, Code2, FolderLock, FolderPlus, X } from 'lucide-react';
import { useSettingsStore } from '../../../../../stores/settingsStore';
import { notifyToast } from '../../../../../stores/notificationStore';
import { trustDataviewRoot, untrustDataviewRoot } from '../../../../../services/dataviewTrust';
import { pickDirectory } from '../../../../../services/pathPicker';
import { ipcErrorMessage } from '../../../../../utils/ipcErrorMessage';
import type { Theme } from '../../../../../types';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../DisplayTab/components/SectionCard';
import { ToggleSettingRow } from '../../DisplayTab/components/ToggleSettingRow';

interface DataviewSectionProps {
	theme: Theme;
}

/**
 * Obsidian Compatibility's settings, shown in its Extensions tile: the DataviewJS switch and
 * the vault roots whose scripts run without asking (D3). DQL needs no setting;
 * it runs whenever the tile is on. Adding and removing a vault go through main's
 * trust service (`trustDataviewRoot()`, `untrustDataviewRoot()`), the same one
 * `maestro-cli dataview trust` / `untrust` reach, so a root is normalized the same
 * way and removing one also ends that vault's "Run once" grants.
 */
export function DataviewSection({ theme }: DataviewSectionProps) {
	const dataviewJsEnabled = useSettingsStore((s) => s.dataviewJsEnabled);
	const setDataviewJsEnabled = useSettingsStore((s) => s.setDataviewJsEnabled);
	const trustedRoots = useSettingsStore((s) => s.dataviewJsTrustedRoots);

	// Vault roots are paths on this machine (the trust list is app-wide), so the
	// picker browses the local disk: no SSH remote is passed.
	const addVault = async () => {
		const root = await pickDirectory({ title: 'Trust a Vault' });
		if (!root) return;
		try {
			await trustDataviewRoot(root);
		} catch (error: unknown) {
			notifyToast({
				color: 'red',
				title: 'Obsidian Compatibility',
				message: `Could not trust ${root}: ${ipcErrorMessage(error)}`,
			});
		}
	};

	const stopTrusting = (root: string) => {
		untrustDataviewRoot(root).catch((error: unknown) => {
			notifyToast({
				color: 'red',
				title: 'Obsidian Compatibility',
				message: `Could not stop trusting ${root}: ${ipcErrorMessage(error)}`,
			});
		});
	};

	return (
		<div data-setting-id="encore-dataview" className="space-y-5 pt-4">
			<div data-setting-id="encore-dataview-js">
				<SettingsSectionHeading
					icon={Code2}
					description="Dataview queries (dataview blocks and inline = spans) and tasks blocks always render while this feature is on. DataviewJS blocks are scripts, so they have their own switch."
				>
					DataviewJS
				</SettingsSectionHeading>
				<div
					className="flex items-start gap-1.5 text-xs mb-2"
					style={{ color: theme.colors.warning }}
				>
					<AlertTriangle className="w-3.5 h-3.5 flex-shrink-0 mt-0.5" />
					<span>
						DataviewJS runs code from your notes. Scripts run in an isolated sandbox with no access
						to Maestro or your files outside the vault, and only in vaults you trust.
					</span>
				</div>
				<SectionCard theme={theme}>
					<ToggleSettingRow
						theme={theme}
						title="Run DataviewJS"
						description={
							dataviewJsEnabled
								? 'dataviewjs blocks and inline $= spans run in trusted vaults. In any other vault a block shows its source and a Run button.'
								: 'dataviewjs blocks and inline $= spans show their source and never run.'
						}
						checked={dataviewJsEnabled}
						onChange={setDataviewJsEnabled}
						clickableRow
					/>
				</SectionCard>
			</div>

			<div data-setting-id="encore-dataview-trusted-roots">
				<SettingsSectionHeading
					icon={FolderLock}
					description="Vaults whose DataviewJS scripts run without asking. Add one here, choose Always trust this vault on a block, or run maestro-cli dataview trust <root>."
				>
					Trusted Vaults
				</SettingsSectionHeading>
				<SectionCard theme={theme}>
					{trustedRoots.length === 0 ? (
						<p className="text-xs opacity-70">No vault is trusted.</p>
					) : (
						<div className="space-y-1">
							{trustedRoots.map((root) => (
								<div
									key={root}
									className="flex items-center gap-2 px-2 py-1.5 rounded text-xs font-mono"
									style={{
										backgroundColor: theme.colors.bgActivity,
										border: `1px solid ${theme.colors.border}`,
									}}
								>
									<span className="truncate flex-1" style={{ color: theme.colors.textMain }}>
										{root}
									</span>
									<button
										type="button"
										onClick={() => stopTrusting(root)}
										className="p-0.5 rounded hover:bg-white/10 transition-colors flex-shrink-0"
										style={{ color: theme.colors.error }}
										title="Stop trusting this vault"
										aria-label={`Stop trusting ${root}`}
									>
										<X className="w-3 h-3" />
									</button>
								</div>
							))}
						</div>
					)}
					<button
						type="button"
						onClick={() => void addVault()}
						className="mt-2 flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium hover:bg-white/10 transition-colors"
						style={{ color: theme.colors.accent, border: `1px solid ${theme.colors.border}` }}
						title="Pick a vault folder whose DataviewJS scripts run without asking"
					>
						<FolderPlus className="w-3.5 h-3.5" />
						Add vault…
					</button>
				</SectionCard>
			</div>
		</div>
	);
}
