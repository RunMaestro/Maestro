/**
 * ThemeTab - Theme selection and customization tab
 *
 * Displays grouped theme buttons (dark/light/vibe) with Tab key navigation,
 * plus the custom theme builder. Self-sources theme settings from useSettings().
 */

import React, { useRef, useEffect } from 'react';
import { Moon, Sun, SunMoon, Sparkles, Check, Lightbulb } from 'lucide-react';
import { useSettings } from '../../../hooks/settings/useSettings';
import { CustomThemeBuilder } from '../../CustomThemeBuilder';
import { SettingsSectionHeading } from '../SettingsSectionHeading';
import { SectionCard, ToggleSettingRow } from '../primitives';
import { Slider } from '../../widgets';
import {
	GLOSS_LEVELS,
	GLOSS_LEVEL_META,
	asGlossLevel,
	glossLevelAtIndex,
	glossLevelIndex,
} from '../../../../shared/themeGloss';
import { inferThemeMode } from '../../../../shared/colorContrast';
import type { Theme, ThemeId } from '../../../types';

/** Stop names for the gloss slider, in ladder order. Derived so a new level cannot be added without a name. */
const GLOSS_TICK_LABELS = GLOSS_LEVELS.map((level) => GLOSS_LEVEL_META[level].label);

export interface ThemeTabProps {
	theme: Theme;
	themes: Record<string, Theme>;
	onThemeImportError?: (message: string) => void;
	onThemeImportSuccess?: (message: string) => void;
}

export function ThemeTab({
	theme,
	themes,
	onThemeImportError,
	onThemeImportSuccess,
}: ThemeTabProps) {
	const {
		activeThemeId,
		setActiveThemeId,
		customThemeColors,
		setCustomThemeColors,
		customThemeBaseId,
		setCustomThemeBaseId,
		themeGloss,
		setThemeGloss,
		themeFollowSystem,
		setThemeFollowSystem,
		lightThemeId,
		setLightThemeId,
		darkThemeId,
		setDarkThemeId,
	} = useSettings();

	const themePickerRef = useRef<HTMLDivElement>(null);
	const isLightTheme = theme.mode === 'light';

	// Narrowed rather than trusted. `GLOSS_LEVEL_META[level]` is a lookup, so an
	// undefined or unrecognized value throws and takes the ENTIRE Settings modal
	// down with it, not just this section. The store hydrates asynchronously and
	// a settings blob written by an older build has no `themeGloss` at all, so
	// undefined is a state that really occurs rather than a theoretical one.
	const glossLevel = asGlossLevel(themeGloss);

	// Auto-focus the currently active theme tile on mount so arrow keys cycle
	// themes immediately while Tab stays free to reach CustomThemeBuilder.
	// `preventScroll` keeps the scroll port at the top of the Themes tab.
	useEffect(() => {
		const timer = setTimeout(() => {
			const currentId = themeFollowSystem ? theme.id : activeThemeId;
			const target =
				themePickerRef.current?.querySelector<HTMLButtonElement>(
					`button[data-theme-id="${currentId}"]`
				) ?? themePickerRef.current?.querySelector<HTMLButtonElement>('button[data-theme-id]');
			target?.focus({ preventScroll: true });
		}, 50);
		return () => clearTimeout(timer);
		// Focus once on tab mount; do not steal focus on subsequent theme clicks.
	}, []);

	// While following the system, a pick fills the slot matching the theme's
	// own mode: light themes (including a light Custom palette) fill the light
	// slot; dark and vibe themes fill the dark slot.
	const pickTheme = (id: ThemeId) => {
		if (!themeFollowSystem) {
			setActiveThemeId(id);
		} else {
			const resolvedMode =
				id === 'custom' ? inferThemeMode(customThemeColors.bgMain) : themes[id]?.mode;
			if (resolvedMode === 'light') {
				setLightThemeId(id);
			} else {
				setDarkThemeId(id);
			}
		}
	};
	const isPicked = (id: string) =>
		themeFollowSystem ? id === lightThemeId || id === darkThemeId : id === activeThemeId;

	// Group themes by mode (exclude 'custom' theme - it's handled separately)
	const groupedThemes = Object.values(themes).reduce(
		(acc: Record<string, Theme[]>, t: Theme) => {
			if (t.id === 'custom') return acc; // Skip custom theme in regular grouping
			if (!acc[t.mode]) acc[t.mode] = [];
			acc[t.mode].push(t);
			return acc;
		},
		{} as Record<string, Theme[]>
	);

	const handleThemePickerKeyDown = (e: React.KeyboardEvent) => {
		// Only intercept arrow navigation on theme tiles; leave Tab for normal
		// focus traversal into CustomThemeBuilder and never hijack text inputs.
		const target = e.target as HTMLElement | null;
		const focusedThemeId =
			target?.closest?.<HTMLButtonElement>('button[data-theme-id]')?.dataset.themeId;
		if (!focusedThemeId) return;

		if (
			e.key === 'ArrowRight' ||
			e.key === 'ArrowDown' ||
			e.key === 'ArrowLeft' ||
			e.key === 'ArrowUp'
		) {
			e.preventDefault();
			e.stopPropagation();
			const allThemes = [
				...(groupedThemes['dark'] || []),
				...(groupedThemes['light'] || []),
				...(groupedThemes['vibe'] || []),
			];
			const allThemeIds = allThemes.map((t) => t.id);
			if (allThemeIds.length === 0) return;

			const currentIndex = Math.max(0, allThemeIds.indexOf(focusedThemeId as ThemeId));
			const step = e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 1;
			const nextIndex = (currentIndex + step + allThemeIds.length) % allThemeIds.length;
			const newThemeId = allThemeIds[nextIndex];
			pickTheme(newThemeId);

			setTimeout(() => {
				const themeButton = themePickerRef.current?.querySelector<HTMLButtonElement>(
					`button[data-theme-id="${newThemeId}"]`
				);
				themeButton?.focus({ preventScroll: true });
				themeButton?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
			}, 0);
		}
	};

	return (
		<div className="space-y-5">
			{/* Surface Gloss. Sits above the picker because it applies to whichever
			    theme is chosen below, rather than being a property of one of them. */}
			<div data-setting-id="theme-surface-gloss">
				<SettingsSectionHeading icon={Lightbulb}>Surface Gloss</SettingsSectionHeading>
				<p className="text-xs opacity-70 mb-2">
					Adds a light source to the sidebars, headers, tab bar and composer so panels read as
					stacked layers instead of one flat sheet. It only adds highlights and shadows, so no theme
					color changes and text stays exactly as legible as it is now.
				</p>
				<Slider
					theme={theme}
					label="Intensity"
					value={glossLevelIndex(glossLevel)}
					onChange={(index) => setThemeGloss(glossLevelAtIndex(index))}
					tickLabels={GLOSS_TICK_LABELS}
					disabled={isLightTheme}
				/>
				<p className="text-xs-plus opacity-55 mt-2">
					{isLightTheme
						? 'Gloss is off on light themes: a white highlight on a light surface is invisible at best and muddy at worst.'
						: GLOSS_LEVEL_META[glossLevel].description}
				</p>
			</div>

			<div data-setting-id="theme-follow-system">
				<SettingsSectionHeading icon={SunMoon}>Follow System Appearance</SettingsSectionHeading>
				<SectionCard theme={theme}>
					<ToggleSettingRow
						theme={theme}
						title="Match the device's light or dark setting"
						description="Each window resolves this on its own device, so a phone on the web interface follows the phone and the desktop follows the computer."
						checked={themeFollowSystem}
						onChange={setThemeFollowSystem}
						ariaLabel="Follow system appearance"
					/>
					{themeFollowSystem && (
						<p className="text-xs-plus opacity-55">
							Light: {themes[lightThemeId]?.name ?? lightThemeId}. Dark:{' '}
							{themes[darkThemeId]?.name ?? darkThemeId}. Pick a light theme below to set the light
							one, or a dark or vibe theme to set the dark one.
						</p>
					)}
				</SectionCard>
			</div>

			<div
				data-setting-id="theme-picker"
				ref={themePickerRef}
				className="space-y-5 outline-none"
				onKeyDown={handleThemePickerKeyDown}
				role="group"
				aria-label="Theme picker"
			>
				{['dark', 'light', 'vibe'].map((mode) => (
					<div key={mode}>
						<SettingsSectionHeading
							icon={mode === 'dark' ? Moon : mode === 'light' ? Sun : Sparkles}
						>
							{mode} Mode
						</SettingsSectionHeading>
						<div className="grid grid-cols-2 gap-3">
							{groupedThemes[mode]?.map((t: Theme) => (
								<button
									key={t.id}
									type="button"
									data-theme-id={t.id}
									aria-pressed={isPicked(t.id)}
									onClick={() => pickTheme(t.id)}
									className={`card-button p-3 rounded-lg border text-left transition-all focus-visible:outline-none focus-visible:ring-2 ${isPicked(t.id) ? 'ring-2' : ''}`}
									style={
										{
											borderColor: theme.colors.border,
											backgroundColor: t.colors.bgSidebar,
											'--tw-ring-color': t.colors.accent,
										} as React.CSSProperties
									}
								>
									<div className="flex justify-between items-center mb-2">
										<span className="text-sm font-bold" style={{ color: t.colors.textMain }}>
											{t.name}
										</span>
										{isPicked(t.id) && (
											<Check className="w-4 h-4" style={{ color: t.colors.accent }} />
										)}
									</div>
									<div className="flex h-3 rounded overflow-hidden">
										<div className="flex-1" style={{ backgroundColor: t.colors.bgMain }} />
										<div className="flex-1" style={{ backgroundColor: t.colors.bgActivity }} />
										<div className="flex-1" style={{ backgroundColor: t.colors.accent }} />
									</div>
								</button>
							))}
						</div>
					</div>
				))}

				{/* Custom Theme Builder */}
				<div data-theme-id="custom">
					<CustomThemeBuilder
						theme={theme}
						customThemeColors={customThemeColors}
						setCustomThemeColors={setCustomThemeColors}
						customThemeBaseId={customThemeBaseId}
						setCustomThemeBaseId={setCustomThemeBaseId}
						isSelected={isPicked('custom')}
						onSelect={() => pickTheme('custom')}
						onImportError={onThemeImportError}
						onImportSuccess={onThemeImportSuccess}
					/>
				</div>
			</div>
		</div>
	);
}
