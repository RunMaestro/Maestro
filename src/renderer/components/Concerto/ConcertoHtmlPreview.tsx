/**
 * ConcertoHtmlPreview renders an agent-authored, single-page HTML mockup in an
 * isolated iframe. Main serves the document from a dedicated protocol with a
 * restrictive CSP, so inline CSS and JavaScript work without weakening the
 * parent renderer's policy. In the web-desktop browser bundle the same document
 * arrives over HTTP instead - see `resolveConcertoHtmlSrc`.
 */

import { memo, useLayoutEffect, useRef, type RefObject } from 'react';
import { type ConcertoHtmlSurface } from '../../../shared/concerto-html';
import { resolveConcertoHtmlSrc } from '../../utils/concertoHtmlSrc';
import {
	handleConcertoDesignerMessage,
	registerConcertoDesignerFrame,
	unregisterConcertoDesignerFrame,
} from './concertoDesignerBridge';

interface ConcertoHtmlPreviewProps {
	surface: ConcertoHtmlSurface;
	id: string;
	revision: number;
	title: string;
	minHeight?: number;
	/** Shown behind the page until it paints. Defaults to white. */
	background?: string;
	/** The frame itself, for a host that talks to its page. */
	frameRef?: RefObject<HTMLIFrameElement>;
}

export const ConcertoHtmlPreview = memo(function ConcertoHtmlPreview({
	surface,
	id,
	revision,
	title,
	minHeight = 320,
	background = '#fff',
	frameRef: hostRef,
}: ConcertoHtmlPreviewProps) {
	const ownRef = useRef<HTMLIFrameElement>(null);
	const frameRef = hostRef ?? ownRef;

	useLayoutEffect(() => {
		const frame = frameRef.current;
		if (!frame) return;
		registerConcertoDesignerFrame(surface, id, revision, frame);
		const handleMessage = (event: MessageEvent) =>
			handleConcertoDesignerMessage(surface, id, event);
		window.addEventListener('message', handleMessage);
		return () => {
			window.removeEventListener('message', handleMessage);
			unregisterConcertoDesignerFrame(surface, id, frame);
		};
	}, [frameRef, id, revision, surface]);

	return (
		<iframe
			key={revision}
			ref={frameRef}
			title={title}
			src={resolveConcertoHtmlSrc(surface, id, revision)}
			sandbox="allow-scripts"
			referrerPolicy="no-referrer"
			data-testid="concerto-html-iframe"
			data-concerto-surface={surface}
			data-concerto-id={id}
			style={{
				display: 'block',
				width: '100%',
				height: '100%',
				minHeight,
				border: 'none',
				backgroundColor: background,
			}}
		/>
	);
});
