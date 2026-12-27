import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { parseBase64DataUrl } from '../../shared/dataUrl';
import { resolveCliPath } from '../utils/parse';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * Write a screenshot the desktop returned as a data URL to `output`, creating
 * its folder. Returns the absolute path. Throws when the bytes are not a PNG or
 * the file cannot be written.
 */
export function savePngDataUrl(dataUrl: string, output: string): string {
	const parsed = parseBase64DataUrl(dataUrl);
	const png = parsed?.mediaType === 'image/png' ? Buffer.from(parsed.base64, 'base64') : null;
	if (!png?.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
		throw new Error('Maestro returned an invalid designer screenshot');
	}
	const target = resolveCliPath(output);
	mkdirSync(path.dirname(target), { recursive: true });
	writeFileSync(target, png);
	return target;
}
