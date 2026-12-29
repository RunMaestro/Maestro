import plugin from 'tailwindcss/plugin';

/** @type {import('tailwindcss').Config} */
export default {
	content: ['./src/renderer/**/*.{js,ts,jsx,tsx}'],
	theme: {
		extend: {
			fontFamily: {
				// `font-mono` marks the ~200 places that want a CODE face - shortcut
				// chips, hashes, paths, inline code - regardless of which surface
				// they sit on. As a hard-coded stack none of them followed the
				// user's chosen monospace font; as a variable they all do at once.
				//
				// The fallback lives INSIDE var(). A bare `var(--x)` followed by
				// comma-separated literals does not degrade to them: an undefined
				// custom property makes the whole declaration invalid at
				// computed-value time, so the literals never get a chance.
				mono: ['var(--maestro-font-mono, "JetBrains Mono", "Fira Code", "Courier New", monospace)'],
			},
			fontSize: {
				'3xs': '0.643rem', // 9px at 14px root
				'2xs': '0.714rem', // 10px at 14px root
				'xs-plus': '0.786rem', // 11px at 14px root
			},
			// Alias tokens: collapse corner-radius drift onto the two tiers the app
			// actually uses (4px and 8px) without editing a single call site.
			// rounded-full, rounded-2xl, and rounded-sm stay at their Tailwind defaults
			// because those are deliberate, distinct tiers.
			borderRadius: {
				md: '0.25rem', // was 6px - now identical to `rounded` (4px)
				xl: '0.5rem', // was 12px - now identical to `rounded-lg` (8px)
			},
			// Alias tokens: normalize the stray micro-variants onto the 150ms default.
			// duration-300 and duration-500 stay as-is - those are intentional tiers.
			transitionDuration: {
				100: '150ms',
				200: '150ms',
			},
		},
	},
	plugins: [
		// `phone:` applies on the phone layout only: the web build at the `xs`
		// breakpoint, or on a phone held in landscape (`data-phone`). Same selector
		// as the "Phone layout" block in src/renderer/index.css and the same
		// condition as usePhoneLayout(), so the Electron app can never match it. Use
		// it for pure layout (wrap, basis, hide); use the hook when a phone renders
		// different content.
		plugin(({ addVariant }) => {
			addVariant(
				'phone',
				"html[data-runtime='web-desktop']:is([data-bp='xs'], [data-phone='true']) &"
			);
		}),
	],
};
