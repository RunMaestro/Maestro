import { useCallback, useState } from 'react';
import { BookmarkCheck, Save, Undo2 } from 'lucide-react';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../../primitives';
import type { SettingsSectionProps } from '../../../settingsSections';
import { formatRelativeTime } from '../../../../../../shared/formatters';
import { typographySnapshotMatches } from '../../../../../../shared/typographySnapshot';

/**
 * Save / Restore Customizations - the escape hatch that makes the presets
 * above safe to try.
 */
export function SavedTypographySection({ theme }: SettingsSectionProps) {
	const settings = useSettingsValues();
	const snapshot = settings.typographySnapshot ?? null;
	const isCurrent = typographySnapshotMatches(
		snapshot,
		settings as unknown as Record<string, unknown>
	);
	const onSave = settings.saveTypographySnapshot;
	const onRestore = settings.restoreTypographySnapshot;
	const [confirmingSave, setConfirmingSave] = useState(false);
	// An existing save that already matches the live settings is not at risk:
	// re-saving it writes the same values back, so the confirmation would ask
	// about a loss that cannot happen.
	const saveOverwrites = Boolean(snapshot) && !isCurrent;

	const handleSave = useCallback(() => {
		if (saveOverwrites && !confirmingSave) {
			setConfirmingSave(true);
			return;
		}
		onSave();
		setConfirmingSave(false);
	}, [saveOverwrites, confirmingSave, onSave]);

	const status = !snapshot
		? 'Nothing saved yet.'
		: isCurrent
			? `Your saved fonts are active. Saved ${formatRelativeTime(snapshot.savedAt)}.`
			: `Saved ${formatRelativeTime(snapshot.savedAt)}. The fonts below are not it.`;

	return (
		<div data-setting-id="display-typography-snapshot">
			<SettingsSectionHeading
				icon={BookmarkCheck}
				description={
					<>
						Keep the fonts and sizes you like as your own setup, then try a preset above or keep
						tinkering below and put yours back in one click. One slot, overwritten each time you
						save. Your zoom level is not part of it.
					</>
				}
			>
				Save &amp; Restore Customizations
			</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<div className="space-y-2">
					<div className="flex items-baseline justify-between gap-3">
						<span className="text-xs font-medium" style={{ color: theme.colors.textMain }}>
							Your saved fonts
						</span>
						<span className="text-xs-plus opacity-55">{status}</span>
					</div>
					<div className="flex gap-2 phone:flex-col">
						<button
							type="button"
							onClick={handleSave}
							onBlur={() => setConfirmingSave(false)}
							data-testid="typography-snapshot-save"
							className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded border text-xs font-bold transition-colors hover:bg-white/5"
							style={{
								borderColor: confirmingSave ? theme.colors.warning : theme.colors.border,
								color: confirmingSave ? theme.colors.warning : theme.colors.textMain,
							}}
						>
							<Save className="w-3.5 h-3.5" />
							{confirmingSave ? 'Replace your saved fonts?' : 'Save Customizations'}
						</button>
						<button
							type="button"
							onClick={onRestore}
							disabled={!snapshot || isCurrent}
							data-testid="typography-snapshot-restore"
							title={
								!snapshot
									? 'Save your fonts first.'
									: isCurrent
										? 'Your saved fonts are already active.'
										: undefined
							}
							className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded border text-xs font-bold transition-colors hover:bg-white/5 disabled:cursor-not-allowed disabled:hover:bg-transparent"
							style={{
								borderColor: theme.colors.border,
								color: theme.colors.textMain,
								// Dimmed rather than hidden: a Restore button that
								// disappears when there is nothing to restore leaves no
								// hint that saving is what turns it on.
								opacity: !snapshot || isCurrent ? 0.45 : 1,
							}}
						>
							<Undo2 className="w-3.5 h-3.5" />
							Restore Customizations
						</button>
					</div>
					{confirmingSave && (
						<p className="text-xs" style={{ color: theme.colors.warning }}>
							Click again to replace the setup you saved earlier. This cannot be undone.
						</p>
					)}
				</div>
			</SectionCard>
		</div>
	);
}
