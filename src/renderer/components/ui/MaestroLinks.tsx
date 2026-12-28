/**
 * MaestroLinks - the one list of Maestro's outward links (website, Discord,
 * docs, swag shop, privacy) with their icons, labels and hover text.
 *
 * The About modal header draws them as icon buttons and Settings -> About
 * draws them as labeled pills, each with a hover tooltip that says where the
 * link goes; both read this list so the set, order, icons, and copy never
 * drift apart.
 */

import type { ComponentType, CSSProperties } from 'react';
import { BookOpen, Globe, ShieldCheck, Shirt } from 'lucide-react';
import {
	MAESTRO_DISCORD_URL,
	MAESTRO_DOCS_URL,
	MAESTRO_PRIVACY_URL,
	MAESTRO_SWAG_URL,
	MAESTRO_WEBSITE_URL,
} from '../../utils/buildMaestroUrl';

interface IconProps {
	className?: string;
	style?: CSSProperties;
}

/** Discord brand glyph (lucide has no Discord icon). */
export function DiscordIcon({ className, style }: IconProps) {
	return (
		<svg className={className} style={style} viewBox="0 0 24 24" fill="currentColor">
			<path d="M20.317 4.37a19.791 19.791 0 0 0-4.885-1.515.074.074 0 0 0-.079.037c-.21.375-.444.864-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.057a.082.082 0 0 0 .031.057 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028 14.09 14.09 0 0 0 1.226-1.994.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128 10.2 10.2 0 0 0 .372-.292.074.074 0 0 1 .077-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z" />
		</svg>
	);
}

export interface MaestroLink {
	id: 'website' | 'discord' | 'docs' | 'swag' | 'privacy';
	/** Short visible label (pill text). */
	label: string;
	/** Accessible name for an icon-only rendering. */
	title: string;
	/** Hover tooltip: one line that says what is behind the link. */
	description: string;
	/** Base URL; pass through `buildMaestroUrl()` when opening. */
	url: string;
	Icon: ComponentType<IconProps>;
}

export const MAESTRO_LINKS: readonly MaestroLink[] = [
	{
		id: 'website',
		label: 'Website',
		title: 'Visit runmaestro.ai',
		description: 'Website: news, downloads, and the leaderboard',
		url: MAESTRO_WEBSITE_URL,
		Icon: Globe,
	},
	{
		id: 'discord',
		label: 'Discord',
		title: 'Join our Discord',
		description: 'Discord: ask questions and meet other Maestro users',
		url: MAESTRO_DISCORD_URL,
		Icon: DiscordIcon,
	},
	{
		id: 'docs',
		label: 'Docs',
		title: 'Documentation',
		description: 'Docs: guides and reference for every feature',
		url: MAESTRO_DOCS_URL,
		Icon: BookOpen,
	},
	{
		id: 'swag',
		label: 'Swag',
		title: 'Swag shop',
		description: 'Swag shop: Maestro gear, sold at cost',
		url: MAESTRO_SWAG_URL,
		Icon: Shirt,
	},
	{
		id: 'privacy',
		label: 'Privacy',
		title: 'Privacy',
		description: 'Privacy: what Maestro sends off your machine, and how to turn it off',
		url: MAESTRO_PRIVACY_URL,
		Icon: ShieldCheck,
	},
];
