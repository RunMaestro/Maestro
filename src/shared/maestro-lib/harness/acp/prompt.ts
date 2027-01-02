/** The content blocks of one ACP prompt, built the same way by the desktop and `maestro-cli`. */

import type { ContentBlock } from '@agentclientprotocol/sdk';
import { parseBase64DataUrl } from '../../../dataUrl';
import { AcpSetupError } from './client';

/**
 * The images of a message (base64 data URLs) as ACP image blocks, all of them or none: an
 * answer that never saw an image looks like one that did.
 *
 * An `acp` turn calls this before it opens a session. A session that was announced and then
 * refused its first prompt would count as a resume, and never get Maestro's system prompt.
 */
export function acpImageBlocks(
	images: readonly string[] | undefined,
	imagePrompts: boolean
): ContentBlock[] {
	if (!images?.length) return [];
	if (!imagePrompts) {
		throw new AcpSetupError(
			'images-unsupported',
			'ACP agent does not advertise image prompt support'
		);
	}
	return images.map((image) => {
		const parsed = parseBase64DataUrl(image);
		if (!parsed) {
			throw new AcpSetupError('image-unreadable', 'an attached image could not be read');
		}
		return { type: 'image', data: parsed.base64, mimeType: parsed.mediaType };
	});
}
