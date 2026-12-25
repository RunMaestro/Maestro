/**
 * What Maestro adds to an agent's HTML modal page: a stylesheet that speaks the
 * active theme, and a small `maestro` script API to read data and send an
 * answer. Both go in ahead of the page's own code, so the page's CSS wins.
 *
 * The page runs in Concerto's sandboxed frame (no network, no Maestro access).
 * It talks to its host only through `postMessage` on `AGENT_MODAL_FRAME_CHANNEL`,
 * handled in src/renderer/components/AgentModal/AgentModalFrame.tsx.
 *
 * The author's guide to both is src/prompts/_agent-modals.md. Keep them in step.
 */

import { AGENT_MODAL_FRAME_CHANNEL } from '../../shared/agentModal';
import { insertIntoHtmlHead } from '../concerto-html';

const KIT_CSS = `
:root {
	--space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px; --space-5: 24px; --space-6: 32px;
	--radius: 10px;
	--font: system-ui, sans-serif;
	--mono: ui-monospace, Menlo, Consolas, monospace;
	--ease: cubic-bezier(.2, .8, .2, 1);
}
*, *::before, *::after { box-sizing: border-box; }
html { background: var(--bg); }
html:not([data-maestro-ready]) body { opacity: 0; }
body {
	margin: 0; padding: var(--space-5);
	font: 15px/1.55 var(--font); color: var(--text);
	-webkit-font-smoothing: antialiased; transition: opacity .16s ease-out;
}
h1, h2, h3 { margin: 0 0 var(--space-2); line-height: 1.2; font-weight: 700; text-wrap: balance; }
h1 { font-size: 26px; letter-spacing: -.01em; } h2 { font-size: 19px; } h3 { font-size: 16px; }
p { margin: 0 0 var(--space-3); max-width: 70ch; }
a { color: var(--accent); }
code, pre, kbd { font-family: var(--mono); font-size: .9em; }
pre { margin: 0; padding: var(--space-4); overflow: auto; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
hr { border: 0; border-top: 1px solid var(--border); margin: var(--space-4) 0; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
th, td { padding: var(--space-2) var(--space-3); text-align: left; border-bottom: 1px solid var(--border); }
th { font-size: 13px; font-weight: 600; color: var(--dim); }
tbody tr { transition: background .12s; } tbody tr:hover { background: var(--surface); }
label { display: block; font-size: 14px; font-weight: 600; }
label > small, .help { display: block; font-weight: 400; font-size: 13px; color: var(--dim); }
input:not([type=checkbox], [type=radio], [type=range], [type=color]), select, textarea {
	display: block; width: 100%; margin-top: 6px; padding: 9px 12px;
	font: inherit; font-weight: 400; color: var(--text); background: var(--surface);
	border: 1px solid var(--border); border-radius: 8px; transition: border-color .12s, box-shadow .12s;
}
input[type=checkbox], input[type=radio], input[type=range], progress { accent-color: var(--accent); }
input[type=range], progress { width: 100%; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
button {
	padding: 9px 16px; font: inherit; font-weight: 600; white-space: nowrap; cursor: pointer;
	color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: 8px;
	transition: transform .12s var(--ease), border-color .12s, filter .12s;
}
button:hover { border-color: var(--accent); } button:active { transform: scale(.97); }
button:disabled { opacity: .5; cursor: not-allowed; }
button.primary { color: var(--accent-text); background: var(--accent); border-color: transparent; }
button.primary:hover { filter: brightness(1.08); }
button.danger { color: var(--error); border-color: var(--error); background: transparent; }
.stack { display: flex; flex-direction: column; gap: var(--space-4); }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
.row > .push { margin-left: auto; }
.grid { display: grid; gap: var(--space-4); grid-template-columns: repeat(auto-fit, minmax(var(--min, 180px), 1fr)); }
.card { padding: var(--space-4); background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); }
.dim { color: var(--dim); } .mono { font-family: var(--mono); }
.success { color: var(--success); } .warning { color: var(--warning); } .error { color: var(--error); } .accent { color: var(--accent); }
.stat { display: block; font-size: 30px; line-height: 1.1; font-weight: 700; font-variant-numeric: tabular-nums; }
.badge { display: inline-block; padding: 2px 10px; font-size: 13px; font-weight: 600; white-space: nowrap; border: 1px solid currentColor; border-radius: 99px; }
.callout { padding: var(--space-3) var(--space-4); background: var(--surface); border-left: 3px solid var(--accent); border-radius: 8px; }
.choice { display: flex; gap: var(--space-3); align-items: flex-start; padding: var(--space-4); cursor: pointer; background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); transition: border-color .12s, background .12s; }
.choice:hover, .choice:has(:checked) { border-color: var(--accent); }
.choice:has(:checked) { background: color-mix(in srgb, var(--accent) 12%, var(--surface)); }
.enter { animation: maestro-enter .42s var(--ease) both; animation-delay: calc(var(--i, 0) * 60ms); }
@keyframes maestro-enter { from { opacity: 0; transform: translateY(8px); } }
@media (prefers-reduced-motion: reduce) {
	*, *::before, *::after { animation-duration: .01ms !important; animation-delay: 0s !important; transition-duration: .01ms !important; }
}
`;

/**
 * Runs in the page. The sandbox does not allow form submission, so a submit
 * button never fires a `submit` event: the click handler does that work.
 */
const KIT_SCRIPT = `
(() => {
	const channel = ${JSON.stringify(AGENT_MODAL_FRAME_CHANNEL)};
	const root = document.documentElement;
	const post = (message) => parent.postMessage({ channel, ...message }, '*');
	const listeners = new Set();
	let started = false;
	let data = null;

	const controls = () => [...document.querySelectorAll('input[name], select[name], textarea[name]')]
		.filter((el) => !el.matches(':disabled') && !['password', 'file', 'submit', 'button', 'reset', 'image'].includes(el.type));
	const values = () => {
		const all = controls();
		const out = {};
		for (const el of all) {
			if (el.type === 'checkbox') {
				const group = all.filter((other) => other.type === 'checkbox' && other.name === el.name);
				out[el.name] = group.length > 1 ? group.filter((box) => box.checked).map((box) => box.value) : el.checked;
			} else if (el.type === 'radio') {
				if (el.checked) out[el.name] = el.value;
				else if (!(el.name in out)) out[el.name] = null;
			} else if (el.type === 'number' || el.type === 'range') {
				out[el.name] = el.value === '' ? null : Number(el.value);
			} else if (el.type === 'select-multiple') {
				out[el.name] = [...el.selectedOptions].map((option) => option.value);
			} else out[el.name] = el.value;
		}
		return out;
	};
	const valid = () => controls().every((el) => el.reportValidity());
	const submit = (answer, action) => {
		const picked = answer === undefined || answer === null ? values() : answer;
		const plain = typeof picked === 'object' && !Array.isArray(picked) ? picked : { value: picked };
		// Through JSON, so a value that cannot be cloned fails here, in the page's own log.
		post({ kind: 'submit', values: JSON.parse(JSON.stringify(plain)), action: action === undefined ? undefined : String(action) });
	};
	const dismiss = () => post({ kind: 'dismiss' });

	Object.defineProperty(globalThis, 'maestro', { value: Object.freeze({
		get data() { return data; },
		values,
		submit,
		dismiss,
		onUpdate(listener) {
			listeners.add(listener);
			if (started) listener(data);
			return () => listeners.delete(listener);
		},
	}) });

	addEventListener('message', (event) => {
		const message = event.data;
		if (event.source !== parent || !message || message.channel !== channel) return;
		if (message.kind === 'theme') {
			for (const [name, value] of Object.entries(message.vars)) root.style.setProperty(name, value);
			root.style.colorScheme = message.scheme;
			root.dataset.maestroReady = '';
		} else if (message.kind === 'data') {
			data = message.data;
			started = true;
			for (const listener of [...listeners]) listener(data);
		} else if (message.kind === 'submit' && (!message.validate || valid())) submit(undefined, message.action);
		if (message.kind !== 'submit') reportHeight();
	});
	addEventListener('input', () => post({ kind: 'edited' }), { once: true });

	// Bubble phase on the document: a page that handles a click itself calls preventDefault().
	document.addEventListener('click', (event) => {
		if (event.defaultPrevented || !(event.target instanceof Element)) return;
		const button = event.target.closest('button, input[type=submit], [data-dismiss]');
		if (!button) return;
		if (button.matches('[data-dismiss]')) dismiss();
		else if (button.matches('[data-submit]') || (button.form && button.type === 'submit')) {
			event.preventDefault();
			if (valid()) submit(undefined, button.dataset.submit || button.value || undefined);
		}
	});
	document.addEventListener('keydown', (event) => {
		if (event.defaultPrevented || event.isComposing) return;
		if (event.key === 'Escape') post({ kind: 'escape' });
		else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && valid()) submit();
	});

	// A covered window runs no resize observer, so a message from the host and the
	// user's input report the height too. A picture of the modal depends on it.
	const reportHeight = () => post({ kind: 'height', height: Math.ceil(root.getBoundingClientRect().height) });
	addEventListener('input', reportHeight);
	addEventListener('DOMContentLoaded', () => {
		new ResizeObserver(reportHeight).observe(document.body);
		post({ kind: 'ready' });
	});
	// A page is never left invisible because its host did not answer.
	setTimeout(() => { root.dataset.maestroReady = ''; }, 1500);
})();
`;

const KIT = `<meta charset="utf-8"><style>${KIT_CSS}</style><script>${KIT_SCRIPT}</script>`;

/** The document served for an HTML modal: the author's page, or their fragment wrapped in one. */
export function composeAgentModalDocument(html: string): string {
	if (/<(?:!doctype|html|head)[\s>]/i.test(html)) return insertIntoHtmlHead(html, KIT);
	return `<!doctype html><html lang="en"><head>${KIT}</head><body>${html}</body></html>`;
}
