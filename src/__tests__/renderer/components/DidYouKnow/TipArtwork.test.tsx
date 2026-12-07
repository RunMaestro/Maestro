import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import * as icons from 'lucide-react';
import { DID_YOU_KNOW_TIPS, getTipById } from '../../../../shared/didYouKnow';
import { TIP_ART, TipArtwork } from '../../../../renderer/components/DidYouKnow/TipArtwork';
import frameSrc from '../../../../renderer/assets/did-you-know-frame.png';
import { createMockTheme, mockTheme } from '../../../helpers/mockTheme';

vi.unmock('lucide-react');

describe('TipArtwork', () => {
	it.each(DID_YOU_KNOW_TIPS)('fills exactly one artwork branch for $id', (tip) => {
		const { container } = render(<TipArtwork tip={tip} theme={mockTheme} />);
		expect(container.children).toHaveLength(1);
		if (Object.prototype.hasOwnProperty.call(TIP_ART, tip.id)) {
			expect(TIP_ART[tip.id]).toBeTruthy();
			expect(container.querySelectorAll('img')).toHaveLength(1);
			expect(container.querySelector('img')).toHaveAttribute('src', TIP_ART[tip.id]);
			expect(container.querySelector('img')).toHaveClass('object-cover', 'object-right');
			expect(container.querySelector('svg')).toBeNull();
		} else {
			const ExpectedIcon = icons[tip.icon as keyof typeof icons] as icons.LucideIcon;
			expect(ExpectedIcon).toBeDefined();
			const expected = render(
				<ExpectedIcon style={{ height: '40%', width: 'auto', marginRight: '14%' }} />
			);
			expect(container.querySelectorAll('svg')).toHaveLength(1);
			expect(container.querySelector('svg')?.outerHTML).toBe(
				expected.container.querySelector('svg')?.outerHTML
			);
			expect(container.querySelector('img')).toBeNull();
		}
	});

	it.each(DID_YOU_KNOW_TIPS)('$id ships its painting', (tip) => {
		// A new tip without art would quietly fall back to the plate; fail instead.
		expect(Object.prototype.hasOwnProperty.call(TIP_ART, tip.id)).toBe(true);
		expect(TIP_ART[tip.id]).toContain(`did-you-know/${tip.id}.webp`);
	});

	it.each(['UnknownIcon', 'constructor', 'toString'])('falls back for unknown icon %s', (icon) => {
		const { container } = render(
			<TipArtwork tip={{ ...DID_YOU_KNOW_TIPS[0], id: 'no-painting', icon }} theme={mockTheme} />
		);
		expect(container.querySelector('svg')).toHaveClass('lucide-lightbulb');
	});

	it('paints a dark velvet plate in every theme, the icon tinted by the accent', () => {
		const tip = { ...DID_YOU_KNOW_TIPS[0], id: 'no-painting-yet' };
		const { container, rerender } = render(<TipArtwork tip={tip} theme={mockTheme} />);
		const plate = container.firstElementChild as HTMLElement;
		expect(plate).toHaveClass('dyk-plate', 'w-full', 'h-full', 'items-center', 'justify-end');
		expect(plate).toHaveAttribute('aria-hidden', 'true');
		expect(plate).toHaveStyle({ color: mockTheme.colors.accent });
		expect(plate.style.backgroundImage).toContain('radial-gradient');
		// #1c1030, the velvet, as the DOM serializes it.
		expect(plate.style.backgroundImage).toContain('rgb(28, 16, 48)');
		expect(plate.style.aspectRatio).toBe('');
		// A light theme still gets the dark plate: the placard's light text sits on it.
		const theme = createMockTheme({ colors: { accent: '#126789', bgMain: '#ffffff' } });
		rerender(<TipArtwork tip={tip} theme={theme} />);
		expect(plate).toHaveStyle({ color: theme.colors.accent });
		expect(plate.style.backgroundColor).toBe('');
		expect(plate.style.backgroundImage).toContain('rgb(18, 103, 137)');
	});

	it.each(['missing-tip', 'constructor'])(
		'uses the icon plate for a tip id %s without art',
		(id) => {
			const { container } = render(
				<TipArtwork tip={{ ...getTipById('maestro-cue')!, id }} theme={mockTheme} />
			);
			expect(container.querySelector('img')).toBeNull();
			expect(container.querySelector('svg')).toHaveClass('lucide-zap');
		}
	);

	it('prefers a mapped painting over the icon and returns to the plate on the next tip', () => {
		// Exercise the painting branch with an existing bundled image.
		const tip = { ...getTipById('maestro-cue')!, id: 'test-preview' };
		TIP_ART[tip.id] = frameSrc;
		try {
			const { container, rerender } = render(<TipArtwork tip={tip} theme={mockTheme} />);
			const image = container.querySelector('img')!;
			expect(image).toHaveAttribute('src', frameSrc);
			// Decorative: the placard carries the words.
			expect(image).toHaveAttribute('alt', '');
			expect(image).toHaveAttribute('aria-hidden', 'true');
			expect(image).toHaveClass('w-full', 'h-full', 'object-cover', 'object-right');
			expect(container.querySelector('svg')).toBeNull();
			rerender(
				<TipArtwork tip={{ ...getTipById('auto-run')!, id: 'test-plate' }} theme={mockTheme} />
			);
			expect(container.querySelector('img')).toBeNull();
			expect(container.querySelector('svg')).toHaveClass('lucide-play');
		} finally {
			delete TIP_ART[tip.id];
		}
	});
});
