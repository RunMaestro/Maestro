/**
 * TurnSettingPills - read-only badges naming a turn's provider, model and effort.
 *
 * The transcript counterpart to the composer's interactive `ModelEffortPills`:
 * same icons and same color roles (accent for model, warning for effort), but
 * static, because a finished turn's configuration is a fact, not a control.
 * Rendered in the message footer beside the Claude token-source pill so a user
 * who changes model or effort mid-conversation can read back which
 * configuration produced each response.
 *
 * Values come from the entry's send-time stamp. An unset provider is unknown;
 * unset model/effort mean the provider's defaults. Omit them instead of guessing.
 *
 * A turn that ran on a model source (`LogEntry.turnRunOn`) names the model and
 * the source in the model pill's place (`qwen3:latest · Ollama`): the agent's
 * own model was not the one asked, so it is not the one shown.
 *
 * A turn sent on the Auto model (`LogEntry.turnAuto`) gets one pill in the model
 * pill's place that names only the model it ran on (`claude-sonnet-4-5`,
 * `gpt-6.1-sol`): the model the provider reported (`AutoTurnStamp.servedModel`)
 * once it has, so the agent's default reads as a model name. It reads `Auto`
 * until something names the model. Its tooltip says what the router decided.
 * A queued message on Auto passes the stamp `queuedTurnPills()` builds, which
 * has no target yet.
 *
 * The provider pill comes first in the transcript. A queued card passes
 * `providerLast`: its pills sit in a `<FittingPillRow>`, which drops the LAST
 * pill first when the card is narrow, and the provider is the most redundant of
 * the set (the card already belongs to the agent), so it must go before the
 * effort and the model.
 *
 * Both pills carry `data-turn-setting-pill`, which the phone block in
 * `index.css` hides: they are readouts, and on a 390px screen they were sharing
 * a row with the Force Send button and the queued card's control cluster, which
 * has no room to give and overlapped them instead.
 */

import { memo } from 'react';
import { Gauge, Sparkles } from 'lucide-react';
import type { Theme } from '../../types';
import { autoTurnDetail, autoTurnLabel, type AutoTurnStamp } from '../../../shared/autoTurn';
import { readableTextOn, transparentize } from '../../../shared/colorContrast';
import { getAgentDisplayName } from '../../../shared/agentMetadata';
import type { ToolType } from '../../../shared/types';

function pillStyle(tint: string, base: string) {
	// An opaque tint keeps the contrast independent of the card behind it.
	const backgroundColor = transparentize(tint, base, 0.12);
	return { backgroundColor, color: readableTextOn(tint, [backgroundColor]) };
}

// Share the contrast calculation across every message using the same palette.
const stylesByPalette = new WeakMap<
	Theme['colors'],
	Record<'accent' | 'warning', ReturnType<typeof pillStyle>>
>();

export function turnPillStyles(colors: Theme['colors']) {
	let styles = stylesByPalette.get(colors);
	if (!styles) {
		styles = {
			accent: pillStyle(colors.accent, colors.bgMain),
			warning: pillStyle(colors.warning, colors.bgMain),
		};
		stylesByPalette.set(colors, styles);
	}
	return styles;
}

export interface TurnSettingPillsProps {
	theme: Theme;
	/** Captured owner, supplied only where a provider readout is needed. */
	provider?: ToolType;
	/** Model the turn ran under, or undefined for the agent default. */
	model?: string;
	/** Effort/reasoning level the turn ran under, or undefined for the default. */
	effort?: string;
	/** The model and source a model source turn ran on. Takes the model pill's place. */
	runOn?: string;
	/** Set for a turn sent on the Auto model. Takes the model pill's place too. */
	auto?: AutoTurnStamp;
	/** Draw the provider pill after the others, so a `<FittingPillRow>` drops it first. */
	providerLast?: boolean;
}

export const TurnSettingPills = memo(function TurnSettingPills({
	theme,
	provider,
	model,
	effort,
	runOn,
	auto,
	providerLast = false,
}: TurnSettingPillsProps) {
	if (!provider && !model && !effort && !runOn && !auto) return null;

	const styles = turnPillStyles(theme.colors);
	const providerPill = provider && (
		<span
			className="text-2xs px-1.5 py-0.5 rounded shrink-0 whitespace-nowrap"
			style={styles.accent}
			title={`Provider: ${getAgentDisplayName(provider)}`}
			data-testid="turn-provider-pill"
			data-turn-setting-pill
		>
			{getAgentDisplayName(provider)}
		</span>
	);

	return (
		<>
			{!providerLast && providerPill}
			{auto && (
				<span
					className="flex items-center gap-1 text-2xs px-1.5 py-0.5 rounded max-w-[20rem]"
					style={styles.accent}
					title={autoTurnDetail(auto)}
					data-testid="turn-auto-pill"
					data-turn-setting-pill
				>
					<Sparkles className="w-2.5 h-2.5 shrink-0" />
					<span className="truncate">{autoTurnLabel(auto, { runOn, model })}</span>
				</span>
			)}
			{!auto && runOn && (
				<span
					className="flex items-center gap-1 text-2xs px-1.5 py-0.5 rounded max-w-[16rem]"
					style={styles.accent}
					title={`Ran on: ${runOn}`}
					data-testid="turn-run-on-pill"
					data-turn-setting-pill
				>
					<Sparkles className="w-2.5 h-2.5 shrink-0" />
					<span className="truncate">{runOn}</span>
				</span>
			)}
			{!auto && !runOn && model && (
				<span
					className="flex items-center gap-1 text-2xs px-1.5 py-0.5 rounded max-w-[12rem]"
					style={styles.accent}
					title={`Model: ${model}`}
					data-testid="turn-model-pill"
					data-turn-setting-pill
				>
					<Sparkles className="w-2.5 h-2.5 shrink-0" />
					<span className="truncate">
						{model.includes('/') ? (
							<>
								<span data-turn-provider>{model.slice(0, model.lastIndexOf('/'))}</span>
								<span data-turn-slash aria-hidden="true">
									/
								</span>
								<span data-turn-model>{model.slice(model.lastIndexOf('/') + 1)}</span>
							</>
						) : (
							model
						)}
					</span>
				</span>
			)}
			{effort && (
				<span
					className="flex items-center gap-1 text-2xs px-1.5 py-0.5 rounded max-w-[12rem]"
					style={styles.warning}
					title={`Effort: ${effort}`}
					data-testid="turn-effort-pill"
					data-turn-setting-pill
				>
					<Gauge className="w-2.5 h-2.5 shrink-0" />
					<span className="truncate">{effort}</span>
				</span>
			)}
			{providerLast && providerPill}
		</>
	);
});

export default TurnSettingPills;
