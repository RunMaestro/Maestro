/**
 * An ACP content block as Markdown text. Maestro's transcript is text, so a block that is
 * not text is named: what it is, its type and its size. It is never dropped, and its
 * base64 data is never printed.
 */

import type { ContentBlock } from '@agentclientprotocol/sdk';
import { formatSize } from '../../../formatters';
import { plainText } from './failure';

export function acpContentText(block: ContentBlock): string {
	switch (block.type) {
		case 'text':
			return block.text;
		case 'image':
			return named('Image', undefined, block.uri, [block.mimeType, base64Size(block.data)]);
		case 'audio':
			return named('Audio', undefined, undefined, [block.mimeType, base64Size(block.data)]);
		case 'resource_link': {
			const size = typeof block.size === 'number' ? formatSize(block.size) : undefined;
			const link = named('Resource', block.title ?? block.name, block.uri, [block.mimeType, size]);
			const description = plainText(block.description ?? '');
			return description ? `${link}: ${description}` : link;
		}
		case 'resource': {
			const { resource } = block;
			if ('text' in resource) {
				const name = named('Resource', undefined, resource.uri, [resource.mimeType]);
				return `${name}\n\n${fenced(resource.text)}`;
			}
			return named('Resource', undefined, resource.uri, [
				resource.mimeType,
				base64Size(resource.blob),
			]);
		}
		default:
			return unknownBlock(block);
	}
}

/** The SDK refuses a block type it does not know, so only a newer SDK can bring one here. */
function unknownBlock(block: never): string {
	return named('Content', undefined, undefined, [String((block as { type?: unknown }).type)]);
}

/** `Image: [shot.png](<file:///tmp/shot.png>) (image/png, 12 KB)` */
function named(
	kind: string,
	name: string | null | undefined,
	uri: string | null | undefined,
	details: Array<string | null | undefined>
): string {
	// A `data:` address is the content itself.
	const address = uri && !/^\s*data:/i.test(uri) ? uri : undefined;
	const label = plainText(name || address || '').replace(/[\\[\]`*_<>]/g, '\\$&');
	const target = address?.replace(/[\s<>\\]/g, encodeURIComponent);
	const subject = target ? `[${label}](<${target}>)` : label;
	const facts = details.map((detail) => plainText(detail ?? '', 60)).filter(Boolean);
	return [subject ? `${kind}: ${subject}` : kind, facts.length > 0 ? `(${facts.join(', ')})` : '']
		.filter(Boolean)
		.join(' ');
}

function base64Size(data: string): string {
	const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0;
	return formatSize(Math.max(0, Math.floor((data.length * 3) / 4) - padding));
}

/** A fence longer than any run of backticks inside, so the text cannot close it. */
function fenced(text: string): string {
	const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length));
	const fence = '`'.repeat(longest + 1);
	return `${fence}\n${text.replace(/\n$/, '')}\n${fence}`;
}
