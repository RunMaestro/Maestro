import { FileText } from 'lucide-react';
import { FILE_PREVIEW_TOOLBAR_BUTTON_KEYS } from '../../../../../stores/settingsStore';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { getRevealLabel } from '../../../../../utils/platformUtils';
import { ToggleSwitch } from '../../../../ui/ToggleSwitch';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard, ToggleSettingRow } from '../../../primitives';
import type { SettingsSectionProps } from '../../../settingsSections';
import { filePreviewToolbarSettingId } from '../../../searchableSettingsDisplay';
import { TOOLBAR_BUTTON_LABELS } from '../utils';

export function FileEditPreviewSection({ theme }: SettingsSectionProps) {
	const {
		fileEditShowLineNumbers,
		setFileEditShowLineNumbers,
		fileEditWordWrap,
		setFileEditWordWrap,
		fileEditVimMode,
		setFileEditVimMode,
		filePreviewToolbarVisibility,
		setFilePreviewToolbarButtonVisibility,
	} = useSettingsValues();

	return (
		<div data-setting-id="display-file-edit-preview">
			<SettingsSectionHeading icon={FileText}>File Edit &amp; Preview</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-editor-line-numbers"
					title="Show line numbers in the editor"
					description="Render a line-number gutter on the left edge of the file editor. Right-clicking a line copies a maestro:// deep link to that line."
					checked={fileEditShowLineNumbers}
					onChange={setFileEditShowLineNumbers}
					ariaLabel="Show line numbers in the editor"
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-editor-word-wrap"
					title="Wrap long lines in the editor"
					description="When on, long lines wrap at whitespace. When off, the editor scrolls horizontally. Toggle live from the editor toolbar."
					checked={fileEditWordWrap}
					onChange={setFileEditWordWrap}
					ariaLabel="Wrap long lines in the editor"
					borderTop
				/>
				<ToggleSettingRow
					theme={theme}
					data-setting-id="display-editor-vim-mode"
					title="Vim keybindings in the editor"
					description="Normal, insert, and visual modes, plus :commands, in the file editor. Escape returns to normal mode instead of leaving the editor; use Cmd+E / Ctrl+E to go back to the preview."
					checked={fileEditVimMode}
					onChange={setFileEditVimMode}
					ariaLabel="Vim keybindings in the editor"
					borderTop
				/>

				<div className="pt-3 border-t" style={{ borderColor: theme.colors.border }}>
					<p className="text-sm" style={{ color: theme.colors.textMain }}>
						Toolbar buttons
					</p>
					<p className="text-xs opacity-70 mt-0.5">
						Hide buttons you never use. Hidden actions stay reachable via command palette and
						keyboard shortcuts.
					</p>
					<div className="grid grid-cols-2 gap-2 mt-3">
						{FILE_PREVIEW_TOOLBAR_BUTTON_KEYS.map((key) => {
							const label =
								key === 'revealInFolder'
									? getRevealLabel(window.maestro?.platform ?? '')
									: TOOLBAR_BUTTON_LABELS[key];
							const enabled = filePreviewToolbarVisibility[key];
							return (
								<label
									key={key}
									data-setting-id={filePreviewToolbarSettingId(key)}
									className="flex items-center justify-between gap-2 px-2 py-1 rounded cursor-pointer hover:bg-white/5 transition-colors"
								>
									<span className="text-xs" style={{ color: theme.colors.textMain }}>
										{label}
									</span>
									<ToggleSwitch
										size="sm"
										checked={enabled}
										onChange={(next) => setFilePreviewToolbarButtonVisibility(key, next)}
										theme={theme}
										ariaLabel={`Show ${label} button`}
									/>
								</label>
							);
						})}
					</div>
				</div>
			</SectionCard>
		</div>
	);
}
