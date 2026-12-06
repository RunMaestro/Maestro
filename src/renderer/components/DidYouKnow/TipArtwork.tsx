import {
	ArrowRightLeft,
	AtSign,
	BarChart3,
	ChevronRightSquare,
	ClipboardEdit,
	Clock,
	GitBranch,
	Headphones,
	Highlighter,
	Keyboard,
	Lightbulb,
	ListOrdered,
	MessagesSquare,
	Music,
	Play,
	Server,
	ShieldCheck,
	Store,
	Terminal,
	TowerControl,
	Workflow,
	Zap,
	type LucideIcon,
} from 'lucide-react';
import type { DidYouKnowTip } from '../../../shared/didYouKnow';
import type { Theme } from '../../types';

/**
 * Paintings keyed by tip id. Each is a 21:9 Artlist painting in the house style,
 * its subject in the right 40% so the placard can sit on the quiet left side.
 * Add a named import from ../../assets/did-you-know/ per tip so Vite bundles it;
 * a tip without an entry shows its icon plate instead.
 */
export const TIP_ART: Record<string, string> = {};

export const TIP_ICONS: Record<string, LucideIcon> = {
	ArrowRightLeft,
	AtSign,
	BarChart3,
	ChevronRightSquare,
	ClipboardEdit,
	Clock,
	GitBranch,
	Headphones,
	Highlighter,
	Keyboard,
	Lightbulb,
	ListOrdered,
	MessagesSquare,
	Music,
	Play,
	Server,
	ShieldCheck,
	Store,
	Terminal,
	TowerControl,
	Workflow,
	Zap,
};

// The plate stands in for a painting, so it keeps the paintings' dark velvet in
// every theme: the placard's light text sits on it the same way.
const PLATE_VELVET = '#1c1030';
const PLATE_VELVET_DEEP = '#0c0716';

interface TipArtworkProps {
	tip: DidYouKnowTip;
	theme: Theme;
}

/** Fills the aperture; OrnateFrame alone owns the artwork's aspect ratio. */
export function TipArtwork({ tip, theme }: TipArtworkProps) {
	const artSrc = Object.prototype.hasOwnProperty.call(TIP_ART, tip.id)
		? TIP_ART[tip.id]
		: undefined;
	if (artSrc) {
		// Decorative: the placard beside it carries the tip's words.
		return (
			<img
				src={artSrc}
				alt=""
				aria-hidden
				draggable={false}
				className="w-full h-full object-cover object-right"
			/>
		);
	}

	const Icon = Object.prototype.hasOwnProperty.call(TIP_ICONS, tip.icon)
		? TIP_ICONS[tip.icon]
		: Lightbulb;
	return (
		<div
			aria-hidden
			className="dyk-plate w-full h-full flex items-center justify-end"
			style={{
				backgroundImage: `radial-gradient(ellipse at 75% 50%, color-mix(in srgb, ${theme.colors.accent} 35%, ${PLATE_VELVET}) 0%, ${PLATE_VELVET} 55%, ${PLATE_VELVET_DEEP} 100%)`,
				color: theme.colors.accent,
			}}
		>
			<Icon style={{ height: '40%', width: 'auto', marginRight: '14%' }} />
		</div>
	);
}
