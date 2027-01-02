import { ArrowRightLeft } from 'lucide-react';
import { getAgentDisplayName } from '../../shared/agentMetadata';
import type { ContextMarkerRecord } from '../../shared/maestro-lib/translation/types';
import type { Theme } from '../types';
import { TranslationLimitationList } from './TranslationLimitationList';

/**
 * The one line that says how a tab's context reached a provider. A native conversion opens to its
 * record, warnings included; a plain-text carry has nothing more to show than its line.
 */
export function ContextTranslationCard({
	translation,
	text,
	theme,
}: {
	translation: ContextMarkerRecord;
	/** The marker's own transcript text. */
	text: string;
	theme: Theme;
}): React.ReactElement {
	const accent = theme.colors.accent;
	if ('asText' in translation)
		return (
			<div
				className="flex items-start gap-2 text-xs"
				style={{ color: theme.colors.textDim }}
				data-testid="context-carried-as-text"
			>
				<ArrowRightLeft
					className="w-3.5 h-3.5 mt-px shrink-0"
					style={{ color: accent }}
					aria-hidden
				/>
				<span className="min-w-0 break-words">{text}</span>
			</div>
		);
	const source = getAgentDisplayName(translation.source.provider);
	const destination = getAgentDisplayName(translation.destination.provider);
	const detail = `${source} ${translation.source.version} to ${destination} ${translation.destination.version}. Native translation ${translation.verification}.`;

	return (
		<details className="max-w-full text-xs" data-testid="context-translation-card">
			<summary
				className="w-fit max-w-full cursor-pointer rounded-full border px-2.5 py-1 select-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
				style={{
					color: accent,
					backgroundColor: `color-mix(in srgb, ${accent} 10%, transparent)`,
					borderColor: `color-mix(in srgb, ${accent} 35%, ${theme.colors.border})`,
				}}
				title={detail}
			>
				<ArrowRightLeft className="inline w-3.5 h-3.5 mr-2" aria-hidden />
				Context translated from {source}
			</summary>
			<div className="mt-2 space-y-2 break-words" style={{ color: theme.colors.textDim }}>
				<p>{detail}</p>
				<p>
					{translation.counts.records} records, {translation.counts.artifacts} resources
				</p>
				<p>Plan: {translation.operationId}</p>
				<TranslationLimitationList
					limitations={translation.limitations.filter(
						(limitation) => limitation.severity !== 'block'
					)}
					theme={theme}
					titles={{ warning: 'Warnings' }}
				/>
			</div>
		</details>
	);
}
