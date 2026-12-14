import { useCallback, useState } from 'react';
import { RotateCcw, Sparkles, Terminal } from 'lucide-react';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import type { SettingsSectionProps } from '../../../settingsSections';
import {
	TYPOGRAPHY_PRESETS,
	TYPOGRAPHY_PRESET_IDS,
	matchTypographyPreset,
	type TypographyPresetId,
} from '../../../../../../shared/typographyPresets';

/**
 * Factory Reset Fonts - restore all six font families AND all six sizes to a
 * preset in one click.
 */
export function TypographyResetSection({ theme }: SettingsSectionProps) {
	const settings = useSettingsValues();
	const onReset = settings.resetTypography;
	const [pending, setPending] = useState<TypographyPresetId | null>(null);
	const activePreset = matchTypographyPreset(
		{
			fontFamily: settings.fontFamily,
			chatFontFamily: settings.chatFontFamily,
			terminalFontFamily: settings.terminalFontFamily,
			filePreviewFontFamily: settings.filePreviewFontFamily,
			fileEditorFontFamily: settings.fileEditorFontFamily,
			documentGraphFontFamily: settings.documentGraphFontFamily,
		},
		{
			fontSize: settings.fontSize,
			chatFontSize: settings.chatFontSize,
			terminalFontSize: settings.terminalFontSize,
			filePreviewFontSize: settings.filePreviewFontSize,
			fileEditorFontSize: settings.fileEditorFontSize,
			documentGraphFontSize: settings.documentGraphFontSize,
		}
	);

	const handleClick = useCallback(
		(id: TypographyPresetId) => {
			if (pending === id) {
				onReset(id);
				setPending(null);
				return;
			}
			setPending(id);
		},
		[pending, onReset]
	);

	return (
		<div data-setting-id="display-typography-reset">
			<SettingsSectionHeading
				icon={RotateCcw}
				description={
					<>
						Set every font and size below at once. Default is proportional to read and monospace to
						work; Hacker is monospace everywhere.
						{activePreset
							? ` You're on ${TYPOGRAPHY_PRESETS[activePreset].label}.`
							: " You've customized these, so neither preset is active."}
					</>
				}
			>
				Factory Reset Fonts
			</SettingsSectionHeading>
			<div className="flex gap-2">
				{TYPOGRAPHY_PRESET_IDS.map((id) => {
					const preset = TYPOGRAPHY_PRESETS[id];
					const isPending = pending === id;
					const isActive = activePreset === id;
					return (
						<button
							key={id}
							type="button"
							onClick={() => handleClick(id)}
							onBlur={() => setPending((p) => (p === id ? null : p))}
							data-testid={`typography-reset-${id}`}
							className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded border text-xs font-bold transition-colors hover:bg-white/5"
							style={{
								borderColor: isPending
									? theme.colors.warning
									: isActive
										? theme.colors.accent
										: theme.colors.border,
								color: isPending ? theme.colors.warning : theme.colors.textMain,
								backgroundColor: isActive ? `${theme.colors.accent}12` : 'transparent',
							}}
						>
							{id === 'hacker' ? (
								<Terminal className="w-3.5 h-3.5" />
							) : (
								<Sparkles className="w-3.5 h-3.5" />
							)}
							{isPending ? `Reset to ${preset.label}?` : preset.label}
						</button>
					);
				})}
			</div>
			{pending && (
				<p className="text-xs mt-2" style={{ color: theme.colors.warning }}>
					Click again to overwrite all six fonts and all six sizes. Your zoom level is kept.
				</p>
			)}
		</div>
	);
}
