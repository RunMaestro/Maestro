/**
 * DeclinedStepCard - the offer under a reply that declined one step of the work.
 *
 * The reply above did the rest, so the card names the step alone and sends
 * nothing itself: "Ask" opens the preview (`DeclinedStepModal`), where the user
 * sees what goes and to whom. Driven by `LogEntry.declinedStep`, written by
 * `services/declinedStep.ts`. A dismissed offer is not drawn.
 */

import type React from 'react';
import { CornerDownRight, X } from 'lucide-react';
import { modelMapSlotLabel } from '../../shared/local-models/model-map';
import { refusalModelsLeft } from '../../shared/refusalSideStep';
import { dismissDeclinedStep } from '../services/declinedStep';
import { useModalStore } from '../stores/modalStore';
import { useSettingsStore } from '../stores/settingsStore';
import type { LogEntry, Theme } from '../types';
import { GhostIconButton } from './ui/GhostIconButton';
import { refusalSideStepColor } from './RefusalSideStepCard';

export interface DeclinedStepCardProps {
	log: LogEntry;
	theme: Theme;
	/** The tab the reply is in. Without one the card only reports. */
	sessionId?: string;
	tabId?: string;
}

export function DeclinedStepCard({
	log,
	theme,
	sessionId,
	tabId,
}: DeclinedStepCardProps): React.ReactElement | null {
	const record = log.declinedStep;
	const refusalModel = useSettingsStore((s) => {
		const left = refusalModelsLeft(s.modelMap.refusal, record?.chain?.asked);
		return left.ok ? modelMapSlotLabel(left.models[0], s.localModelEndpoints) : 'a Refusal model';
	});
	if (!record || record.status === 'dismissed') return null;

	const accent = refusalSideStepColor(theme);
	const offered = record.status === 'offered' && !!sessionId && !!tabId;
	return (
		<div
			className="flex max-w-full items-center gap-2 px-3 py-1.5 rounded-lg border text-xs"
			style={{
				backgroundColor: `color-mix(in srgb, ${accent} 8%, transparent)`,
				borderColor: `color-mix(in srgb, ${accent} 35%, ${theme.colors.border})`,
			}}
			data-testid="declined-step-card"
		>
			<CornerDownRight className="w-3.5 h-3.5 shrink-0" style={{ color: accent }} aria-hidden />
			<span className="shrink-0 font-semibold select-none" style={{ color: accent }}>
				{record.status === 'sent'
					? `Asked ${record.toModel} for this step`
					: `${record.fromModel ?? 'The model'} declined a step`}
			</span>
			<span
				className="min-w-0 flex-1 truncate"
				style={{ color: theme.colors.textDim }}
				title={`${record.step}\n\n"${record.quote}"`}
			>
				{record.step}
			</span>
			{offered && (
				<>
					<button
						type="button"
						onClick={() =>
							useModalStore
								.getState()
								.openModal('declinedStep', { sessionId, tabId, stepId: log.id })
						}
						className="max-w-[16rem] shrink-0 truncate whitespace-nowrap rounded border px-2 py-0.5 font-medium hover:bg-white/5"
						style={{ borderColor: accent, color: theme.colors.textMain }}
						title="Shows what will be sent first"
					>
						Ask {refusalModel}...
					</button>
					<GhostIconButton
						onClick={() => dismissDeclinedStep(sessionId, tabId, log.id)}
						title="Dismiss"
						ariaLabel="Dismiss the declined step"
						color={theme.colors.textDim}
					>
						<X className="w-3.5 h-3.5" />
					</GhostIconButton>
				</>
			)}
		</div>
	);
}

export default DeclinedStepCard;
