/**
 * Live mode (ADR-003): the switch, the model, and what one session may spend.
 *
 * It sits in Voice setup rather than Voice Controls because it changes where
 * text goes, and the sentence that says so is on the same panel.
 */

import type { ReactNode } from 'react';

import {
	LIVE_MODEL_WARNINGS,
	LIVE_MODELS,
	MAX_LIVE_LIMIT_USD,
	MIN_LIVE_LIMIT_USD,
	readLiveModel,
} from '../../../../shared/acappella/live-mode';
import type { Theme } from '../../../types';
import { ThemedSelect } from '../../shared/ThemedSelect';
import { ToggleSwitch } from '../../ui/ToggleSwitch';
import { SectionCard } from '../tabs/DisplayTab/components/SectionCard';
import type { VoiceControls } from './useVoiceControls';

interface LiveModeSectionProps {
	theme: Theme;
	enabled: boolean;
	controls: VoiceControls;
	/** The OpenAI key field, when live mode is on and no key is stored. */
	children?: ReactNode;
}

const MODEL_OPTIONS = LIVE_MODELS.map((model) => ({ value: model, label: model }));

export function LiveModeSection({ theme, enabled, controls, children }: LiveModeSectionProps) {
	const warning = LIVE_MODEL_WARNINGS[controls.liveModel];

	return (
		<SectionCard theme={theme}>
			<div
				className="flex items-start justify-between gap-3"
				data-setting-id="encore-a-cappella-live-mode"
			>
				<div className="min-w-0">
					<div className="font-medium text-sm" style={{ color: theme.colors.textMain }}>
						Live mode (early version)
					</div>
					<p className="text-xs opacity-70 mt-0.5">
						Not ready for daily use. Typed lines in Conductor and Agent mode go to one ongoing
						OpenAI conversation, with the names of your agents and tabs, and a tab&rsquo;s text when
						you ask about it. It hands work to your agents. Only a development build has a place to
						type. What you say out loud still runs as a command.
					</p>
				</div>
				<ToggleSwitch
					theme={theme}
					checked={controls.liveMode}
					disabled={!enabled}
					ariaLabel="Live mode"
					onChange={(checked) => void controls.update({ liveMode: checked })}
				/>
			</div>

			{controls.liveMode && (
				<>
					<div className="space-y-1" data-setting-id="encore-a-cappella-live-model">
						<div className="text-xs opacity-70">Model, from the next voice session</div>
						<ThemedSelect
							theme={theme}
							value={controls.liveModel}
							aria-label="Live mode model"
							options={MODEL_OPTIONS}
							onChange={(model) => void controls.update({ liveModel: readLiveModel(model) })}
							disabled={!enabled}
						/>
						{warning && (
							<p className="text-xs-plus" style={{ color: theme.colors.warning }}>
								{warning}
							</p>
						)}
					</div>

					<div className="flex items-center gap-3" data-setting-id="encore-a-cappella-live-limit">
						<label className="text-xs opacity-70 w-28" htmlFor="acappella-live-limit">
							Limit per session
						</label>
						<input
							id="acappella-live-limit"
							type="range"
							min={MIN_LIVE_LIMIT_USD}
							max={MAX_LIVE_LIMIT_USD}
							step={1}
							disabled={!enabled}
							value={controls.liveLimitUsd}
							onChange={(event) =>
								void controls.update({ liveLimitUsd: Number(event.target.value) })
							}
							className="flex-1"
						/>
						<span className="text-xs tabular-nums opacity-70">${controls.liveLimitUsd}</span>
					</div>
					{children}
				</>
			)}
		</SectionCard>
	);
}
