/**
 * The page of an HTML agent modal, and this end of its conversation.
 *
 * The page runs in Concerto's sandboxed frame. It gets the theme and its data
 * from here, and sends back an answer, its height, and the keys that belong to
 * the modal. Its script is KIT_SCRIPT in src/main/agent-modals/html-kit.ts.
 */

import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import type { Theme } from '../../types';
import { AGENT_MODAL_FRAME_CHANNEL, type AgentModalRecord } from '../../../shared/agentModal';
import { displayFontLabel } from '../../../shared/fontStack';
import { useFixedPitchFont } from '../../hooks/ui/useFixedPitchFont';
import { useStableCallback } from '../../hooks/utils/useStableCallback';
import { useSettingsStore } from '../../stores/settingsStore';
import { ConcertoHtmlPreview } from '../Concerto/ConcertoHtmlPreview';
import { ORANGE_HEX } from '../BlockView/tokens';

const INITIAL_HEIGHT = 240;
/** Past this a page scrolls inside itself. It also stops a page that grows forever. */
const MAX_HEIGHT = 8000;

/** What the page asks of its modal. */
export type AgentModalPageEvent =
	| { kind: 'submit'; action?: string; values: Record<string, unknown> }
	| { kind: 'dismiss' }
	| { kind: 'escape' }
	| { kind: 'edited' };

export interface AgentModalFrameHandle {
	/** Ask the page for its named controls' values. It answers with a `submit` event. */
	requestSubmit: (action: string, validate: boolean) => void;
}

interface AgentModalFrameProps {
	theme: Theme;
	modal: AgentModalRecord;
	/** Fill the modal instead of growing with the page. */
	fill: boolean;
	onEvent: (event: AgentModalPageEvent) => void;
}

/**
 * The interface font as the page can draw it. A font Maestro bundles cannot
 * load in the sandbox, so what follows the name is a system face of the same
 * sort, not the stored stack, which ends in Courier.
 */
function pageFont(font: string, isMono: boolean): string {
	const fallback = isMono ? 'ui-monospace, Menlo, Consolas, monospace' : 'system-ui, sans-serif';
	return `"${displayFontLabel(font).replace(/["\\]/g, '')}", ${fallback}`;
}

/** The active theme as the kit's CSS variables. */
function themeVars(theme: Theme, font: string): Record<string, string> {
	const { colors } = theme;
	return {
		'--bg': colors.bgSidebar,
		'--surface': colors.bgActivity,
		'--border': colors.border,
		'--text': colors.textMain,
		'--dim': colors.textDim,
		'--accent': colors.accent,
		'--accent-text': colors.accentForeground,
		'--success': colors.success,
		'--warning': colors.warning,
		'--error': colors.error,
		'--orange': ORANGE_HEX,
		'--font': font,
	};
}

function readPageEvent(message: Record<string, unknown>): AgentModalPageEvent | null {
	switch (message.kind) {
		case 'dismiss':
		case 'escape':
		case 'edited':
			return { kind: message.kind };
		case 'submit': {
			const { action, values } = message;
			if (typeof values !== 'object' || values === null || Array.isArray(values)) return null;
			return {
				kind: 'submit',
				values: values as Record<string, unknown>,
				action: typeof action === 'string' ? action : undefined,
			};
		}
		default:
			return null;
	}
}

export const AgentModalFrame = forwardRef<AgentModalFrameHandle, AgentModalFrameProps>(
	function AgentModalFrame({ theme, modal, fill, onEvent }, ref) {
		const frameRef = useRef<HTMLIFrameElement>(null);
		const [height, setHeight] = useState(INITIAL_HEIGHT);
		// The revision whose page said it is ready. A new revision is a new page.
		const [readyRevision, setReadyRevision] = useState<number | null>(null);
		const interfaceFont = useSettingsStore((s) => s.fontFamily);
		// The resolver hands a fixed-pitch font back unchanged.
		const font = pageFont(interfaceFont, useFixedPitchFont(interfaceFont) === interfaceFont);
		const revision = modal.htmlRevision ?? 0;
		const ready = readyRevision === revision;

		// The page's origin is opaque, so there is no origin to name. The message
		// goes to this one frame's window and holds nothing secret.
		const post = useStableCallback((message: Record<string, unknown>) =>
			frameRef.current?.contentWindow?.postMessage(
				{ channel: AGENT_MODAL_FRAME_CHANNEL, ...message },
				'*'
			)
		);

		const handleMessage = useStableCallback((event: MessageEvent) => {
			const page = frameRef.current?.contentWindow;
			const message = event.data as Record<string, unknown> | null;
			if (!page || event.source !== page) return;
			if (message?.channel !== AGENT_MODAL_FRAME_CHANNEL) return;
			if (message.kind === 'ready') setReadyRevision(revision);
			else if (message.kind === 'height' && typeof message.height === 'number') {
				setHeight(Math.min(MAX_HEIGHT, Math.max(1, message.height)));
			} else {
				const pageEvent = readPageEvent(message);
				if (pageEvent) onEvent(pageEvent);
			}
		});
		useEffect(() => {
			window.addEventListener('message', handleMessage);
			return () => window.removeEventListener('message', handleMessage);
		}, [handleMessage]);

		const vars = useMemo(() => themeVars(theme, font), [theme, font]);
		useEffect(() => {
			if (ready) post({ kind: 'theme', vars, scheme: theme.mode === 'light' ? 'light' : 'dark' });
		}, [ready, vars, theme.mode, post]);
		useEffect(() => {
			if (ready) post({ kind: 'data', data: modal.data ?? null });
		}, [ready, modal.data, post]);

		useImperativeHandle(
			ref,
			() => ({
				requestSubmit: (action, validate) => post({ kind: 'submit', action, validate }),
			}),
			[post]
		);

		return (
			<div style={{ height: fill ? '100%' : height }}>
				<ConcertoHtmlPreview
					surface="agent-modal"
					id={modal.id}
					revision={revision}
					title={modal.title}
					minHeight={0}
					background={theme.colors.bgSidebar}
					frameRef={frameRef}
				/>
			</div>
		);
	}
);
