import type { DidYouKnowTip } from '../../../shared/didYouKnow';
import {
	resolveEncoreFeatures,
	type EncoreFeatureDefaults,
} from '../../../shared/encoreFeatureDefaults';
import { FIXED_SHORTCUTS } from '../../constants/shortcuts';
import type { Shortcut, Theme } from '../../types';
import { ShortcutKeys } from '../ui/ShortcutHint';

interface TipCardProps {
	tip: DidYouKnowTip;
	theme: Theme;
	// The shell supplies live settings; the placard never subscribes to the store.
	shortcuts?: Record<string, Shortcut>;
	tabShortcuts?: Record<string, Shortcut>;
	encoreFeatures?: Partial<EncoreFeatureDefaults>;
}

/**
 * The placard painted inside the frame, over the quiet side of the artwork.
 * Its colors are fixed (styled in tipTransition.css): it always sits on dark velvet.
 */
export function TipCard({ tip, theme, shortcuts, tabShortcuts, encoreFeatures }: TipCardProps) {
	const shortcut = tip.shortcutId
		? (shortcuts?.[tip.shortcutId] ??
			tabShortcuts?.[tip.shortcutId] ??
			FIXED_SHORTCUTS[tip.shortcutId])
		: undefined;
	const keys = shortcut?.keys;
	const showEncore = tip.encore && !resolveEncoreFeatures(encoreFeatures)[tip.encore];

	return (
		<div className="dyk-placard select-text">
			<div className="flex flex-wrap items-center gap-2">
				<h2 className="dyk-title">{tip.title}</h2>
				{showEncore && <span className="dyk-encore">Encore</span>}
			</div>
			<p className="dyk-headline">{tip.headline}</p>
			<p className="dyk-summary">{tip.summary}</p>
			{tip.ask && (
				<figure className="dyk-ask">
					<figcaption>{tip.askCaption ?? 'Or just ask your agent'}</figcaption>
					<blockquote>{`“${tip.ask}”`}</blockquote>
				</figure>
			)}
			{!!keys?.length && <ShortcutKeys theme={theme} keys={keys} size="md" />}
		</div>
	);
}
