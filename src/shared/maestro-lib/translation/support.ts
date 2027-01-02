import semver from 'semver';
import type {
	TranslationDirection,
	TranslationLimitation,
	TranslationVersionSupport,
} from './types';

/** Renderer-safe declarations shared by the native adapters and provider picker. */
export const TRANSLATION_PROVIDER_VERSIONS = {
	'claude-code': {
		minVersion: '2.1.296',
		testedVersions: ['2.1.296', '2.1.302', '2.1.351', '2.1.358'],
	},
	codex: { minVersion: '0.162.1', testedVersions: ['0.162.1', '0.163.0', '0.178.0', '0.180.0'] },
	/** Schema pinned at public source 2bdd1d6: an unqualified version has no mapping. */
	grok: { minVersion: '1.0.70', testedVersions: ['1.0.70'], exactVersionsOnly: true },
	/** The v2 `session export` / `session import` JSON. OpenCode 1.x wrote another shape. */
	opencode: { minVersion: '2.5.1', testedVersions: ['2.5.1'] },
	antigravity: { minVersion: '1.6.0', testedVersions: ['1.6.5'] },
} as const satisfies Record<string, TranslationVersionSupport>;

/** Share strict schema compatibility and test coverage rules across every entry point. */
export function translationVersionLimitation(
	provider: string,
	version: string,
	support: TranslationVersionSupport
): TranslationLimitation | undefined {
	// A pinned provider's rule holds on every check, including a direction's own range.
	const exactOnly =
		support.exactVersionsOnly ||
		(TRANSLATION_PROVIDER_VERSIONS as Record<string, TranslationVersionSupport>)[provider]
			?.exactVersionsOnly === true;
	if (exactOnly && !support.testedVersions.includes(version))
		return {
			code: 'unknown-version',
			severity: 'block',
			message: `${provider} ${version || 'unknown'} has no declared schema mapping; only ${support.testedVersions.join(', ')} ${support.testedVersions.length === 1 ? 'is' : 'are'} qualified.`,
		};
	if (!semver.valid(version) || !semver.gte(version, support.minVersion))
		return {
			code: 'unknown-version',
			severity: 'block',
			message: `${provider} ${version || 'unknown'} has no declared schema mapping; requires a valid version at or above ${support.minVersion}.`,
		};
	if (!support.testedVersions.includes(version))
		return {
			code: 'untested-version',
			severity: 'warning',
			message: `${provider} ${version} is untested; tested versions: ${support.testedVersions.join(', ')}.`,
		};
	return undefined;
}

type TranslationProvider = keyof typeof TRANSLATION_PROVIDER_VERSIONS;

function declaredDirection(
	source: TranslationProvider,
	destination: TranslationProvider
): TranslationDirection {
	const from = TRANSLATION_PROVIDER_VERSIONS[source];
	const to = TRANSLATION_PROVIDER_VERSIONS[destination];
	return {
		source,
		destination,
		sourceMinVersion: from.minVersion,
		destinationMinVersion: to.minVersion,
		sourceTestedVersions: from.testedVersions,
		destinationTestedVersions: to.testedVersions,
		verification: 'unverified',
	};
}

/**
 * Antigravity has no way in: its conversation store is an unpublished protobuf database with no
 * import, so it is a source only. A tab that moves to it carries its transcript as text instead.
 */
const TRANSLATION_DESTINATIONS = ['claude-code', 'codex', 'grok', 'opencode'] as const;

/** Grok is fixture-tested only. Every pair stays unverified until it has recorded evidence. */
export const TRANSLATION_DIRECTIONS: readonly TranslationDirection[] = (
	Object.keys(TRANSLATION_PROVIDER_VERSIONS) as TranslationProvider[]
).flatMap((source) =>
	TRANSLATION_DESTINATIONS.filter((destination) => destination !== source).map((destination) =>
		declaredDirection(source, destination)
	)
);

/** A discovery hint only; native preflight still checks versions, scope and payload. */
export function getDeclaredTranslationDirection(
	source: string,
	destination: string
): TranslationDirection | undefined {
	return TRANSLATION_DIRECTIONS.find(
		(direction) => direction.source === source && direction.destination === destination
	);
}
