import { hasUrlRoutingHint } from '../../shared/urlRoutingHint';

const SAFE_PROTOCOL = /^(https?|ircs?|mailto|xmpp)$/i;

/**
 * Local equivalent of `react-markdown`'s `defaultUrlTransform` so callers of
 * `urlTransformAllowingMaestro` never pull the full `react-markdown` /
 * `unified` / `micromark` graph into eager boot chunks.
 */
function defaultUrlTransform(value: string): string {
	const colon = value.indexOf(':');
	const questionMark = value.indexOf('?');
	const numberSign = value.indexOf('#');
	const slash = value.indexOf('/');

	if (
		// If there is no protocol, it is relative.
		colon === -1 ||
		// If the first colon is after a `?`, `#`, or `/`, it is not a protocol.
		(slash !== -1 && colon > slash) ||
		(questionMark !== -1 && colon > questionMark) ||
		(numberSign !== -1 && colon > numberSign) ||
		// It is a protocol, it should be allowed.
		SAFE_PROTOCOL.test(value.slice(0, colon))
	) {
		return value;
	}

	return '';
}

/**
 * react-markdown's default urlTransform strips href schemes outside of
 * https/http/ircs/mailto/xmpp. Allow our internal protocols through so the
 * click handler receives them - without this, `maestro://`, `maestro-file://`,
 * `tel:`, and `file:` hrefs would arrive as empty strings.
 *
 * A routing-hinted http(s) URL (`maestro+https://`, `system+https://`) passes
 * too; a hint in front of any other scheme does not, so `maestro+javascript:`
 * is still blanked here.
 */
export function urlTransformAllowingMaestro(value: string): string {
	if (
		value.startsWith('maestro://') ||
		value.startsWith('maestro-file://') ||
		value.startsWith('file://') ||
		value.startsWith('tel:') ||
		hasUrlRoutingHint(value)
	) {
		return value;
	}
	return defaultUrlTransform(value);
}
