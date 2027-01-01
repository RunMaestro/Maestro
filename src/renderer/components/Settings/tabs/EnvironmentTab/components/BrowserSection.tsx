import { ExternalLink } from 'lucide-react';
import { useSettingsValues } from '../../../../../hooks/settings/useSettings';
import { formatMetaKeyName } from '../../../../../utils/shortcutFormatter';
import { SettingCheckbox } from '../../../../SettingCheckbox';
import {
	ChoiceSettingRow,
	NumberSettingRow,
	SectionCard,
	ToggleSettingRow,
} from '../../../primitives';
import type { SettingsSectionProps } from '../../../settingsSections';
import { DEFAULT_BROWSER_HOME_URL } from '../utils/browserDefaults';

export function BrowserSection({ theme }: SettingsSectionProps) {
	const {
		useSystemBrowser,
		setUseSystemBrowser,
		shareBrowserSession,
		setShareBrowserSession,
		browserHomeUrl,
		setBrowserHomeUrl,
		htmlDoubleClickOpensInBrowser,
		setHtmlDoubleClickOpensInBrowser,
		browserTabKeepAlive,
		setBrowserTabKeepAlive,
		browserTabKeepAliveLimit,
		setBrowserTabKeepAliveLimit,
		browserTabKeepAliveIdleMinutes,
		setBrowserTabKeepAliveIdleMinutes,
		designModeCollapsePanels,
		setDesignModeCollapsePanels,
	} = useSettingsValues();

	return (
		<div data-setting-id="general-browser">
			<SettingCheckbox
				icon={ExternalLink}
				sectionLabel="Default Browser"
				title="Use system browser for links"
				description={`Controls the default browser for clicking links. ${formatMetaKeyName()}+Click a link to use the other browser for that one link, or right-click it to choose. A link written as maestro+https://... or system+https://... always opens in that browser.`}
				checked={useSystemBrowser}
				onChange={setUseSystemBrowser}
				theme={theme}
			/>
			<SectionCard
				theme={theme}
				data-setting-id="general-share-browser-session"
				className="mt-3 row-hover"
			>
				<ToggleSettingRow
					theme={theme}
					title="Share browser logins across agents"
					titleClassName="font-medium"
					description="When enabled, all persistent browser tabs share cookies and logins across agents (including remote web link sessions). Turn off to isolate each agent's browser cookies."
					checked={shareBrowserSession}
					onChange={setShareBrowserSession}
					ariaLabel="Share browser logins across agents"
					clickableRow
				/>
			</SectionCard>
			<SectionCard
				theme={theme}
				data-setting-id="general-html-double-click"
				className="mt-3 row-hover"
			>
				<ToggleSettingRow
					theme={theme}
					title="Open HTML files in Maestro Browser on double-click"
					titleClassName="font-medium"
					description="When enabled, double-clicking an HTML file in the file explorer opens it in the Maestro browser instead of the file preview. Right-click for the full menu either way."
					checked={htmlDoubleClickOpensInBrowser}
					onChange={setHtmlDoubleClickOpensInBrowser}
					ariaLabel="Open HTML files in Maestro Browser on double-click"
					clickableRow
				/>
			</SectionCard>
			<SectionCard theme={theme} className="mt-3">
				<div className="block text-xs opacity-70 mb-1">Browser Home URL</div>
				<div className="flex gap-2">
					<input
						type="text"
						value={browserHomeUrl}
						onChange={(e) => setBrowserHomeUrl(e.target.value)}
						placeholder={DEFAULT_BROWSER_HOME_URL}
						className="flex-1 p-1.5 rounded border bg-transparent outline-none text-xs font-mono"
						style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
					/>
					{browserHomeUrl !== DEFAULT_BROWSER_HOME_URL && (
						<button
							onClick={() => setBrowserHomeUrl(DEFAULT_BROWSER_HOME_URL)}
							className="px-2 py-1 rounded text-xs"
							style={{
								backgroundColor: theme.colors.bgActivity,
								color: theme.colors.textDim,
							}}
						>
							Reset
						</button>
					)}
				</div>
				<p className="text-xs opacity-70 mt-2">
					The URL loaded when opening a new browser tab (Cmd+B). Blank by default, so a new tab
					opens ready for you to type an address instead of loading a page first.
				</p>
			</SectionCard>
			<SectionCard theme={theme} data-setting-id="general-browser-keepalive" className="mt-3">
				<ChoiceSettingRow
					theme={theme}
					title="Background browser tabs"
					description="By default, browser tabs stay alive across tab and agent switches and automatically unload after sitting unused for the idle timeout. Choose another policy to unload immediately or pin recent/all tabs indefinitely."
					options={[
						{ value: 'idle' as const, label: 'Auto-unload when idle' },
						{ value: 'off' as const, label: 'Unload when inactive' },
						{ value: 'recent' as const, label: 'Keep recent alive' },
						{ value: 'all' as const, label: 'Keep all alive' },
					]}
					value={browserTabKeepAlive}
					onChange={setBrowserTabKeepAlive}
				/>
				{browserTabKeepAlive === 'idle' && (
					<NumberSettingRow
						theme={theme}
						label="Unload unused tabs after (minutes)"
						min={1}
						max={240}
						value={browserTabKeepAliveIdleMinutes}
						onChange={setBrowserTabKeepAliveIdleMinutes}
						className="mt-3"
					/>
				)}
				{(browserTabKeepAlive === 'recent' || browserTabKeepAlive === 'idle') && (
					<NumberSettingRow
						theme={theme}
						label={
							browserTabKeepAlive === 'idle'
								? 'Maximum warm tabs to keep alive'
								: 'Keep this many recent tabs alive'
						}
						min={1}
						max={100}
						value={browserTabKeepAliveLimit}
						onChange={setBrowserTabKeepAliveLimit}
						className="mt-3"
					/>
				)}
			</SectionCard>
			<SectionCard
				theme={theme}
				data-setting-id="general-design-mode-collapse-panels"
				className="mt-3"
			>
				<ToggleSettingRow
					theme={theme}
					title="Collapse side bars in Design Mode"
					titleClassName="font-medium"
					description="Turning on Design Mode folds the Left Bar and Right Bar away so the page gets the full width instead of its mobile layout. Turning it off, or leaving the tab, brings back only the bars Design Mode closed, unless you opened or closed one yourself in the meantime."
					checked={designModeCollapsePanels}
					onChange={setDesignModeCollapsePanels}
					ariaLabel="Collapse side bars in Design Mode"
					clickableRow
				/>
			</SectionCard>
		</div>
	);
}
