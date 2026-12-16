/**
 * Pins the CSS half of the phone tap-target fixes in src/renderer/index.css.
 *
 * Each of these rules is paired with a JSX attribute (`data-tab-label`,
 * `data-tab-close`, `data-modal-resize-key`) and nothing in the type system
 * ties the two halves together: jsdom never applies index.css, so a renamed
 * or deleted rule passes every component test and only reappears on a phone as
 * a close button painted under the "+" cluster, or a modal whose top edge sits
 * inside the iOS status-bar band that swallows taps.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const css = readFileSync(resolve(process.cwd(), 'src/renderer/index.css'), 'utf8');
const PHONE = String.raw`html\[data-runtime='web-desktop'\]\[data-bp='xs'\]`;

describe('phone tap-target rules', () => {
	it('pads the overlay of every resizable modal, not only <Modal>', () => {
		// Nine modals draw their own `fixed inset-0` overlay without the
		// `.modal-overlay` class; keying on the modal's parent covers them all.
		expect(css).toMatch(new RegExp(`${PHONE} :has\\(> \\[data-modal-resize-key\\]\\)`));
	});

	it('caps a tab chip and lets only its label shrink', () => {
		expect(css).toMatch(new RegExp(`${PHONE} \\[data-tab-id\\]\\s*\\{\\s*max-width:\\s*60vw;`));
		expect(css).toMatch(
			new RegExp(`${PHONE} \\[data-tab-label\\]\\s*\\{[^}]*text-overflow:\\s*ellipsis;`)
		);
	});

	it('grows the close x hit area on any coarse pointer', () => {
		expect(css).toMatch(/\[data-tab-close\]::before\s*\{[^}]*inset:\s*-8px;/);
	});

	it('reveals hover-only controls on a coarse pointer but never a hover tooltip', () => {
		// The blanket reveal used to match tooltips too, which pinned every one
		// of them open: a tablet with the Left Bar folded to its strip painted
		// the hover card of every agent over the main panel at once.
		expect(css).toMatch(
			/\[class\*='group-hover:opacity-100'\]:not\(\[class\*='pointer-events-none'\]\)\s*\{\s*opacity:\s*1 !important;/
		);
		expect(css).not.toMatch(/\[class\*='group-hover:opacity-100'\]\s*\{/);
	});

	it('keeps the folded Left Bar hover card a tooltip the reveal rule skips', () => {
		// The exclusion keys on `pointer-events-none`; a card that lost the class
		// would be pinned open on every touch screen again.
		const strip = readFileSync(
			resolve(process.cwd(), 'src/renderer/components/SessionList/SkinnySidebar.tsx'),
			'utf8'
		);
		const card = strip.match(/className="([^"]*group-hover:opacity-100[^"]*)"/);
		expect(card?.[1]).toContain('pointer-events-none');
	});
});
