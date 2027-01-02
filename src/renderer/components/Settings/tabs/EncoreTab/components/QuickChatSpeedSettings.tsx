import { Zap } from 'lucide-react';
import { getAgentDisplayName } from '../../../../../../shared/agentMetadata';
import {
	QUICK_CHAT_AGENT_DEFAULT,
	QUICK_CHAT_FAST,
	type QuickChatSettings,
} from '../../../../../../shared/quickChat';
import {
	quickChatFastSettings,
	quickChatTurnChoice,
	resolveQuickChatTurnSettings,
} from '../../../../../../shared/quickChatTurnSettings';
import {
	modelPickerRows,
	resolveModelEffort,
	useAgentModelEffortOptions,
} from '../../../../../hooks/agent/useAgentModelEffortOptions';
import type { Session, Theme } from '../../../../../types';
import { getSessionSshRemoteId } from '../../../../../utils/sessionHelpers';
import { formatModelDisplayName } from '../../../../../utils/modelFamily';
import { SettingsSectionHeading } from '../../../SettingsSectionHeading';
import { SectionCard } from '../../../primitives';

interface QuickChatSpeedSettingsProps {
	theme: Theme;
	/** The agent the next Quick Chat runs on; its provider decides what can be picked. */
	agent: Session | undefined;
	settings: QuickChatSettings;
	onChange: (patch: Partial<QuickChatSettings>) => void;
}

/**
 * The model and effort Quick Chat answers at. Fast (the provider's light model at
 * its lowest effort) unless the user picks otherwise. Picks are kept per provider,
 * because one provider's model names mean nothing to another.
 */
export function QuickChatSpeedSettings({
	theme,
	agent,
	settings,
	onChange,
}: QuickChatSpeedSettingsProps) {
	const provider = agent?.toolType;
	const options = useAgentModelEffortOptions(
		provider,
		agent && getSessionSshRemoteId(agent),
		undefined,
		agent,
		{
			// The model these turns run, so a per-model effort list is that model's.
			model:
				(provider && resolveQuickChatTurnSettings(provider, settings).model) || agent?.customModel,
		}
	);
	if (!agent || !provider) return null;

	const choice = quickChatTurnChoice(provider, settings);
	const own = resolveModelEffort(null, agent, options);
	const fast = {
		model: quickChatFastSettings(provider).model,
		effort: quickChatFastSettings(provider, resolveQuickChatTurnSettings(provider, settings).model)
			.effort,
	};
	const fields = [
		{
			key: 'models',
			label: 'Model',
			value: choice.model,
			fast: fast.model && formatModelDisplayName(fast.model),
			own: own.model && formatModelDisplayName(own.model),
			offered: options.models,
			display: formatModelDisplayName,
		},
		{
			key: 'efforts',
			label: 'Effort',
			value: choice.effort,
			fast: fast.effort,
			own: own.effort,
			offered: options.efforts,
			display: (effort: string) => effort,
		},
	] as const;

	return (
		<div data-setting-id="encore-quick-chat-model">
			<SettingsSectionHeading
				icon={Zap}
				description={`How Quick Chat answers on ${getAgentDisplayName(provider)} agents. Fast is a light model at low effort, for quick questions. It applies to the tabs Quick Chat makes, never to your own, and a model you pick on a tab wins.`}
			>
				Model and Effort
			</SettingsSectionHeading>
			<SectionCard theme={theme}>
				<div className="grid grid-cols-2 gap-3">
					{fields.map((field) => {
						const words: string[] = [QUICK_CHAT_FAST, QUICK_CHAT_AGENT_DEFAULT];
						// A saved value the provider no longer lists keeps its row, so it is never hidden.
						const saved = words.includes(field.value) ? '' : field.value;
						const offered = modelPickerRows(field.offered, saved).filter(Boolean);
						if (saved && !offered.includes(saved)) offered.unshift(saved);
						return (
							<label
								key={field.key}
								className="flex flex-col gap-1 text-xs min-w-0"
								style={{ color: theme.colors.textDim }}
							>
								{field.label}
								<select
									value={field.value}
									onChange={(e) =>
										onChange({
											[field.key]: { ...settings[field.key], [provider]: e.target.value },
										})
									}
									aria-label={`Quick Chat ${field.label.toLowerCase()}`}
									className="w-full p-2 rounded border bg-transparent outline-none text-sm"
									style={{ borderColor: theme.colors.border, color: theme.colors.textMain }}
								>
									<option value={QUICK_CHAT_FAST}>
										{`Fast (${field.fast || "same as the agent's"})`}
									</option>
									<option value={QUICK_CHAT_AGENT_DEFAULT}>
										{`The agent's own (${field.own || 'provider default'})`}
									</option>
									{offered.map((value) => (
										<option key={value} value={value}>
											{field.display(value)}
										</option>
									))}
								</select>
							</label>
						);
					})}
				</div>
			</SectionCard>
		</div>
	);
}
