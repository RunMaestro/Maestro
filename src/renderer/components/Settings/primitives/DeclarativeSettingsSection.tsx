import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';
import type { Theme } from '../../../types';
import type { SettingsStore } from '../../../stores/settingsStore';
import { useSettingsValues } from '../../../hooks/settings/useSettings';
import { SettingCheckbox } from '../../SettingCheckbox';
import type { ToggleButtonOption } from '../../ToggleButtonGroup';
import { SettingsSectionHeading } from '../SettingsSectionHeading';
import { ChoiceSettingRow } from './ChoiceSettingRow';
import { SectionCard } from './SectionCard';
import { SliderSettingRow } from './SliderSettingRow';
import { ToggleSettingRow } from './ToggleSettingRow';

export type ToggleRowSpec = {
	kind: 'toggle';
	key: string;
	/** Anchor for this one control, so Settings search can land on it. */
	'data-setting-id'?: string;
	title: ReactNode | ((settings: SettingsStore, theme: Theme) => ReactNode);
	description?: ReactNode | ((settings: SettingsStore) => ReactNode);
	getValue: (settings: SettingsStore) => boolean;
	setValue: (settings: SettingsStore, value: boolean) => void;
	ariaLabel?: string | ((settings: SettingsStore) => string);
	borderTop?: boolean;
	clickableRow?: boolean;
	titleClassName?: string;
	disabled?: (settings: SettingsStore) => boolean;
	visible?: (settings: SettingsStore) => boolean;
	className?: string | ((settings: SettingsStore) => string);
};

export type SliderRowSpec = {
	kind: 'slider';
	key: string;
	/** Anchor for this one control, so Settings search can land on it. */
	'data-setting-id'?: string;
	id?: string;
	title?: ReactNode;
	description?: ReactNode;
	footer?: ReactNode;
	min: number;
	max: number;
	step?: number;
	getValue: (settings: SettingsStore) => number;
	setValue: (settings: SettingsStore, value: number) => void;
	formatValue?: (value: number) => ReactNode;
	valueClassName?: string;
	ariaLabel?: string;
	borderTop?: boolean;
};

export type ActionRowSpec = {
	kind: 'action';
	key: string;
	title: ReactNode;
	description?: ReactNode;
	buttonLabel: string;
	onClick: (settings: SettingsStore) => void;
	disabled?: (settings: SettingsStore) => boolean;
	borderTop?: boolean;
	layout?: 'inline' | 'stacked';
};

export type CardRowSpec = ToggleRowSpec | SliderRowSpec | ActionRowSpec;

export type SettingsSectionSpec =
	| {
			kind: 'choice';
			icon: LucideIcon;
			heading: string;
			description?: ReactNode;
			options: (string | number | ToggleButtonOption<string | number>)[];
			getValue: (settings: SettingsStore) => string | number;
			setValue: (settings: SettingsStore, value: string | number) => void;
			footer?: ReactNode;
	  }
	| {
			kind: 'checkbox';
			icon: LucideIcon;
			sectionLabel: string;
			title: string;
			description: string;
			getValue: (settings: SettingsStore) => boolean;
			setValue: (settings: SettingsStore, value: boolean) => void;
	  }
	| {
			kind: 'card';
			icon: LucideIcon;
			heading: string;
			description?: ReactNode;
			cardClassName?: string;
			/** Set to false to render a transparent bordered box instead of bgMain SectionCard. */
			useCardSurface?: boolean;
			rows: readonly CardRowSpec[];
	  };

export interface DeclarativeSettingsSectionProps {
	theme: Theme;
	spec: SettingsSectionSpec;
	'data-setting-id'?: string;
}

export function DeclarativeSettingsSection({
	theme,
	spec,
	'data-setting-id': dataSettingId,
}: DeclarativeSettingsSectionProps) {
	const settings = useSettingsValues();

	if (spec.kind === 'checkbox') {
		return (
			<div data-setting-id={dataSettingId}>
				<SettingCheckbox
					icon={spec.icon}
					sectionLabel={spec.sectionLabel}
					title={spec.title}
					description={spec.description}
					checked={spec.getValue(settings)}
					onChange={(value) => spec.setValue(settings, value)}
					theme={theme}
				/>
			</div>
		);
	}

	if (spec.kind === 'choice') {
		return (
			<div data-setting-id={dataSettingId}>
				<SettingsSectionHeading icon={spec.icon} description={spec.description}>
					{spec.heading}
				</SettingsSectionHeading>
				<ChoiceSettingRow
					theme={theme}
					options={spec.options}
					value={spec.getValue(settings)}
					onChange={(value) => spec.setValue(settings, value)}
					footer={spec.footer}
				/>
			</div>
		);
	}

	const renderedRows = spec.rows.map((row) => {
		if (row.kind === 'toggle') {
			if (row.visible && !row.visible(settings)) return null;
			const title = typeof row.title === 'function' ? row.title(settings, theme) : row.title;
			const description =
				typeof row.description === 'function' ? row.description(settings) : row.description;
			const ariaLabel =
				typeof row.ariaLabel === 'function' ? row.ariaLabel(settings) : row.ariaLabel;
			const className =
				typeof row.className === 'function' ? row.className(settings) : row.className;
			return (
				<ToggleSettingRow
					key={row.key}
					data-setting-id={row['data-setting-id']}
					theme={theme}
					title={title}
					description={description}
					checked={row.getValue(settings)}
					onChange={(value) => row.setValue(settings, value)}
					ariaLabel={ariaLabel}
					borderTop={row.borderTop}
					clickableRow={row.clickableRow}
					titleClassName={row.titleClassName}
					disabled={row.disabled?.(settings)}
					className={className}
				/>
			);
		}

		if (row.kind === 'slider') {
			return (
				<SliderSettingRow
					key={row.key}
					data-setting-id={row['data-setting-id']}
					theme={theme}
					id={row.id}
					title={row.title}
					description={row.description}
					footer={row.footer}
					min={row.min}
					max={row.max}
					step={row.step}
					value={row.getValue(settings)}
					onChange={(value) => row.setValue(settings, value)}
					formatValue={row.formatValue}
					valueClassName={row.valueClassName}
					ariaLabel={row.ariaLabel}
					borderTop={row.borderTop}
				/>
			);
		}

		const isDisabled = row.disabled?.(settings) ?? false;
		if (row.layout === 'inline') {
			return (
				<div
					key={row.key}
					className={`flex items-center justify-between gap-3 ${row.borderTop ? 'pt-3 border-t' : ''}`}
					style={{ borderColor: theme.colors.border }}
				>
					<div className="min-w-0">
						<div className="text-sm font-medium" style={{ color: theme.colors.textMain }}>
							{row.title}
						</div>
						{row.description && (
							<div className="text-xs mt-1" style={{ color: theme.colors.textDim }}>
								{row.description}
							</div>
						)}
					</div>
					<button
						type="button"
						onClick={() => row.onClick(settings)}
						disabled={isDisabled}
						className="shrink-0 px-3 py-1.5 rounded text-xs font-medium transition-opacity hover:opacity-85 disabled:opacity-50"
						style={{
							backgroundColor: theme.colors.bgActivity,
							border: `1px solid ${theme.colors.border}`,
							color: theme.colors.textMain,
						}}
					>
						{row.buttonLabel}
					</button>
				</div>
			);
		}

		return (
			<div
				key={row.key}
				className={row.borderTop ? 'pt-3 border-t' : undefined}
				style={{ borderColor: theme.colors.border }}
			>
				<div className="font-medium" style={{ color: theme.colors.textMain }}>
					{row.title}
				</div>
				{row.description && <div className="text-xs opacity-70 mt-0.5 mb-2">{row.description}</div>}
				<button
					type="button"
					onClick={() => row.onClick(settings)}
					disabled={isDisabled}
					className="flex items-center gap-2 px-3 py-1.5 rounded text-xs font-medium transition-colors disabled:opacity-50"
					style={{
						backgroundColor: theme.colors.border,
						color: theme.colors.textMain,
					}}
				>
					{row.buttonLabel}
				</button>
			</div>
		);
	});

	return (
		<div data-setting-id={dataSettingId}>
			<SettingsSectionHeading icon={spec.icon} description={spec.description}>
				{spec.heading}
			</SettingsSectionHeading>
			{spec.useCardSurface === false ? (
				<div className="p-3 rounded border" style={{ borderColor: theme.colors.border }}>
					{renderedRows}
				</div>
			) : (
				<SectionCard theme={theme} className={spec.cardClassName}>
					{renderedRows}
				</SectionCard>
			)}
		</div>
	);
}
