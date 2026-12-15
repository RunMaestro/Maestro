/**
 * Source A2 Ingestor: Electron-free Crew Persona Registry & Safe Artwork Reader.
 *
 * Reads `$CREW_CONFIG_DIR/registry.json` and `$CREW_CONFIG_DIR/registry/personas/*.json`
 * strictly via FD-pinned `path-safety.ts` (`512 KB` cap, `O_NOFOLLOW`, realpath containment,
 * prototype-pollution stripping), merges with `CREW_BUILTIN_PERSONA_CATALOG` and optional
 * Tier-0 plugin `crewPersonaPacks`, and resolves safe dual-polarity artwork or a
 * deterministic SVG monogram fallback.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
	CREW_BUILTIN_PERSONA_CATALOG,
	isValidCrewPersonaId,
	MAX_SIDECAR_BYTES,
} from '../../../shared/crew/constants';
import type {
	CrewAlterEgo,
	CrewPersonaKind,
	CrewPersonaPackTrustStatus,
	CrewPersonaProfile,
} from '../../../shared/crew/types';
import {
	CREW_PERSONA_PACK_LIMITS,
	CREW_RESERVED_BUILTIN_PERSONA_SLUGS,
} from '../../../shared/plugins/contributions';
import { mediaSubtype, parseBase64DataUrl } from '../../../shared/dataUrl';
import { mergeContributions } from '../../../shared/plugins/contribution-registry';
import {
	assertPathContainedInRoot,
	readBoundedFileSync,
	readBoundedJsonSync,
	sanitizeUntrustedText,
} from '../path-safety';
import { resolveCrewConfigDir } from '../crew-ledger-types';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const MAX_REGISTRY_PERSONA_FILES = 256;
export const MAX_ARTWORK_BYTES = MAX_SIDECAR_BYTES;

const SQUAD_ACCENT_COLORS: Readonly<Record<string, string>> = {
	governance: '#D97706',
	build: '#2563EB',
	ops: '#059669',
	growth: '#9333EA',
	domaincraft: '#0891B2',
};

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function hasValidRasterMagicBytes(buf: Buffer, mime: 'image/png' | 'image/webp'): boolean {
	if (mime === 'image/png') {
		return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC);
	}
	return (
		buf.length >= 12 &&
		buf[0] === 0x52 /* R */ &&
		buf[1] === 0x49 /* I */ &&
		buf[2] === 0x46 /* F */ &&
		buf[3] === 0x46 /* F */ &&
		buf[8] === 0x57 /* W */ &&
		buf[9] === 0x45 /* E */ &&
		buf[10] === 0x42 /* B */ &&
		buf[11] === 0x50 /* P */
	);
}

function isStrictBase64Chars(payload: string): boolean {
	if (!payload) return false;
	for (let i = 0; i < payload.length; i++) {
		const code = payload.charCodeAt(i);
		const ok =
			(code >= 0x41 && code <= 0x5a) || // A-Z
			(code >= 0x61 && code <= 0x7a) || // a-z
			(code >= 0x30 && code <= 0x39) || // 0-9
			code === 0x2b || // +
			code === 0x2f || // /
			code === 0x3d; // =
		if (!ok) return false;
	}
	return true;
}

function isValidRasterDataUrl(raw: string): boolean {
	if (raw.length > MAX_ARTWORK_BYTES) return false;
	const parsed = parseBase64DataUrl(raw);
	if (!parsed) return false;
	const subtype = mediaSubtype(parsed.mediaType.toLowerCase(), 'image');
	if (subtype !== 'png' && subtype !== 'webp') return false;
	if (!isStrictBase64Chars(parsed.base64)) return false;
	const mime = subtype === 'png' ? 'image/png' : 'image/webp';
	const headerBuf = Buffer.from(parsed.base64.slice(0, 24), 'base64');
	return hasValidRasterMagicBytes(headerBuf, mime);
}

function isEncodedRasterDataUrl(raw: string): boolean {
	if (raw.length > MAX_ARTWORK_BYTES) return false;
	const parsed = parseBase64DataUrl(raw);
	if (!parsed) return false;
	const subtype = mediaSubtype(parsed.mediaType.toLowerCase(), 'image');
	if (subtype !== 'png' && subtype !== 'webp' && subtype !== 'jpeg') return false;
	return isStrictBase64Chars(parsed.base64);
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface CrewPluginPersonaPackEntry {
	id: string;
	handle?: string;
	displayName?: string;
	version?: string;
	kind?: CrewPersonaKind;
	squad?: string;
	roleSummary?: string;
	wireEnvelope?: string | null;
	storeFile?: string | null;
	skills?: string[];
	gates?: string[];
	pushbackDomain?: string;
	alterEgos?: CrewAlterEgo[];
	accentColor?: string;
	avatarDataUrl?: string | null;
	/** Host-owned safe SVG icon data (Floor #8). */
	badgeIcon?: { path: string; viewBox: string };
	/** Owning plugin ID for non-suppressible provenance. */
	pluginId?: string;
	/** Fully-qualified pack ID (`<pluginId>/<packLocalId>`). */
	packId?: string;
	/** Signature trust status of the owning plugin. */
	trustStatus?: CrewPersonaPackTrustStatus;
	/** Explicit per-pack opt-in state from `crew-cache.sqlite` (Floor #8). */
	optedIn?: boolean;
}

export type CrewRasterArtworkEncoder = (
	buffer: Buffer,
	mime: 'image/png' | 'image/webp'
) => string | null;

export interface CrewRegistryReadOptions {
	configDirOverride?: string | null;
	/** Optional local CrewFlashMob repos root (e.g. `~/.local/share/crew-flashmob/repos`) for hero portrait discovery. */
	reposDir?: string | null;
	/** Optional host-provided raster encoder/downscaler (e.g. Electron `nativeImage`), keeping this module Electron-free. */
	encodeRasterArtwork?: CrewRasterArtworkEncoder;
	pluginPersonaPacks?: readonly CrewPluginPersonaPackEntry[];
	/** Preferred artwork polarity (`'dark'` or `'light'`). Defaults to `'dark'`. */
	polarity?: 'dark' | 'light';
	/** Optional persisted active alter-ego overrides keyed by lowercase persona ID. */
	activeAlterEgoByPersona?: Readonly<Record<string, string | null | undefined>>;
}

export interface CrewRegistryReadWarning {
	file: string;
	reason: string;
}

export interface CrewRegistrySnapshot {
	configDirExists: boolean;
	registryJsonPresent: boolean;
	personas: CrewPersonaProfile[];
	installedPersonaIds: string[];
	warnings: CrewRegistryReadWarning[];
}

// ---------------------------------------------------------------------------
// Safe Artwork & Monogram Helpers
// ---------------------------------------------------------------------------

function escapeXml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&#39;');
}

/**
 * Deterministic declarative SVG monogram fallback encoded as a safe `data:image/svg+xml;base64,...` URL.
 * Supports dual polarity (`dark` / `light`) with zero external fetches or scripts.
 */
export function buildDeterministicMonogramDataUrl(
	displayName: string,
	accentColor: string,
	polarity: 'dark' | 'light' = 'dark'
): string {
	const cleaned = sanitizeUntrustedText(displayName, {
		preserveNewlines: false,
		maxChars: 64,
	}).trim();
	const parts = cleaned.split(/[\s_-]+/).filter(Boolean);
	let initials = 'CR';
	if (parts.length >= 2) {
		initials = `${parts[0][0]}${parts[1][0]}`.toUpperCase();
	} else if (cleaned.length >= 2) {
		const caps = cleaned.match(/[A-Z]/g);
		initials =
			caps && caps.length >= 2 ? `${caps[0]}${caps[1]}` : cleaned.slice(0, 2).toUpperCase();
	} else if (cleaned.length === 1) {
		initials = cleaned.toUpperCase();
	}

	const safeColor = /^#[0-9a-fA-F]{6}$/.test(accentColor) ? accentColor : '#2563EB';
	const bg = polarity === 'dark' ? '#18181B' : '#F4F4F5';
	const fg = polarity === 'dark' ? '#FAFAFA' : '#18181B';
	const svg =
		`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64">` +
		`<rect x="2" y="2" width="60" height="60" rx="14" fill="${bg}" stroke="${safeColor}" stroke-width="3"/>` +
		`<text x="32" y="39" text-anchor="middle" font-family="system-ui, sans-serif" font-size="22" font-weight="700" fill="${fg}">${escapeXml(initials)}</text>` +
		`</svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

const MAX_ARTWORK_CACHE_ENTRIES = 128;
const ARTWORK_DATA_URL_CACHE = new Map<string, string>();

function setArtworkCache(key: string, value: string): void {
	if (ARTWORK_DATA_URL_CACHE.size >= MAX_ARTWORK_CACHE_ENTRIES) {
		const oldestKey = ARTWORK_DATA_URL_CACHE.keys().next().value;
		if (oldestKey !== undefined) {
			ARTWORK_DATA_URL_CACHE.delete(oldestKey);
		}
	}
	ARTWORK_DATA_URL_CACHE.set(key, value);
}

/**
 * Resolve a local artwork asset strictly contained within `allowedRoot` via FD-pinned
 * `readBoundedFileSync` (`O_NOFOLLOW`, `<= 512 KB`). Falls back to `null` if unsafe or missing.
 */
export function resolveSafePersonaArtwork(
	candidatePath: string | null | undefined,
	allowedRoot: string,
	encodeRasterArtwork?: CrewRasterArtworkEncoder
): string | null {
	if (!candidatePath || typeof candidatePath !== 'string') return null;
	const trimmed = candidatePath.trim();
	if (!trimmed) return null;

	// Allow already-encoded raster data URLs only if strictly png/webp with valid magic bytes <= MAX_ARTWORK_BYTES
	if (trimmed.startsWith('data:')) {
		return isValidRasterDataUrl(trimmed) ? trimmed : null;
	}
	// Reject external URLs or arbitrary schemes
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !path.isAbsolute(trimmed)) {
		return null;
	}

	const resolvedCandidate = path.isAbsolute(trimmed) ? trimmed : path.join(allowedRoot, trimmed);
	const ext = path.extname(resolvedCandidate).toLowerCase();
	// Only allow raster PNG/WebP artwork files (never load arbitrary external .svg files as raw base64)
	if (ext !== '.png' && ext !== '.webp') {
		return null;
	}

	// Enforce root containment strictly BEFORE any lstatSync or cache lookup (SEC-07)
	const containment = assertPathContainedInRoot(resolvedCandidate, allowedRoot);
	if (!containment.ok) {
		return null;
	}

	let cacheKey: string | null = null;
	try {
		const st = fs.lstatSync(containment.realPath);
		if (st.isSymbolicLink() || !st.isFile() || st.size === 0 || st.size > MAX_ARTWORK_BYTES) {
			return null;
		}
		cacheKey = `${containment.realRoot}|${containment.realPath}|${st.mtimeMs}|${st.size}|${encodeRasterArtwork ? 'enc' : 'raw'}`;
		const cached = ARTWORK_DATA_URL_CACHE.get(cacheKey);
		if (cached) return cached;
	} catch {
		return null;
	}

	const read = readBoundedFileSync(containment.realPath, {
		allowedRoot: containment.realRoot,
		maxBytes: MAX_ARTWORK_BYTES,
		mode: 'head',
	});
	if (!read.ok || read.truncated || read.byteLength === 0) {
		return null;
	}

	const mime = ext === '.png' ? 'image/png' : 'image/webp';
	if (!hasValidRasterMagicBytes(read.buffer, mime)) {
		return null;
	}

	let encoded: string | null = null;
	if (encodeRasterArtwork) {
		try {
			const maybe = encodeRasterArtwork(read.buffer, mime);
			if (typeof maybe === 'string' && isEncodedRasterDataUrl(maybe)) {
				encoded = maybe;
			}
		} catch {
			encoded = null;
		}
		// Fail closed when the host raster encoder rejects or fails to encode the image
		if (!encoded) {
			return null;
		}
	} else {
		encoded = `data:${mime};base64,${read.buffer.toString('base64')}`;
		if (encoded.length > MAX_ARTWORK_BYTES) {
			return null;
		}
	}

	if (cacheKey) setArtworkCache(cacheKey, encoded);
	return encoded;
}

function isRasterAvatarDataUrl(url: string | null | undefined): boolean {
	if (typeof url !== 'string') return false;
	const parsed = parseBase64DataUrl(url);
	if (!parsed) return false;
	const subtype = mediaSubtype(parsed.mediaType.toLowerCase(), 'image');
	return subtype === 'png' || subtype === 'webp' || subtype === 'jpeg';
}

/**
 * Scan top-level non-symlink persona repository directories inside `reposDir`
 * and return a case-insensitive map (`lowercase -> directoryName`).
 */
function indexPersonaRepoDirs(reposDir: string): Map<string, string> {
	const index = new Map<string, string>();
	try {
		const rootStat = fs.lstatSync(reposDir);
		if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return index;
		const entries = fs.readdirSync(reposDir, { withFileTypes: true });
		for (const entry of entries) {
			if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
			const key = entry.name.toLowerCase().replace(/[^a-z0-9]/g, '');
			if (key && !index.has(key)) {
				index.set(key, entry.name);
			}
		}
	} catch {
		// Fail closed if reposDir is absent or unreadable
	}
	return index;
}

/**
 * Verified per-persona portrait candidate filenames keyed by alter-ego slot (`0` = primary/male,
 * `1` = companion/female) plus explicit alter-ego ID aliases covering BOTH canonical repo
 * `crew-persona.json` alter-ego IDs (e.g. `mike`/`michele`, `valentino`/`valentina`, `ron`/`ronica`)
 * AND builtin fallback catalog IDs (e.g. `chief-chad`/`chief-chloe`, `ruckus-ronnie`/`ruckus-ronica`).
 *
 * Checked strictly BEFORE generic `logo.png` so personas whose `logo.png` is female (EdgeLord,
 * MeasureUp) or an emblem (CloutChaser, PaceMaker) always render the exact selected character.
 */
interface PersonaAlterEgoPortraitMap {
	readonly primary: readonly string[];
	readonly companion: readonly string[];
	readonly byAlias: Readonly<Record<string, 'primary' | 'companion'>>;
}

const PERSONA_ALTER_EGO_PORTRAITS: Readonly<Record<string, PersonaAlterEgoPortraitMap>> = {
	headhoncho: {
		primary: ['mike.png', 'mike-sticker.png', 'mike-dark.png', 'logo.png'],
		companion: ['michele.png', 'michele-sticker.png', 'michele-dark.png'],
		byAlias: {
			mike: 'primary',
			chad: 'primary',
			'chief-chad': 'primary',
			michele: 'companion',
			chloe: 'companion',
			'chief-chloe': 'companion',
		},
	},
	rainmaker: {
		primary: ['valentino.png', 'valentino-dark.png', 'logo.png'],
		companion: ['valentina.png', 'valentina-dark.png'],
		byAlias: {
			valentino: 'primary',
			'value-valentino': 'primary',
			valentina: 'companion',
			'value-valentina': 'companion',
			'value-val': 'companion',
		},
	},
	propellerhead: {
		primary: ['logo-danny.png', 'danny.png', 'logo.png', 'logo-dark.png'],
		companion: ['logo-dani.png', 'dani.png', 'logo-dani-dark.png'],
		byAlias: {
			danny: 'primary',
			'decomp-danny': 'primary',
			dani: 'companion',
			'decomp-dani': 'companion',
		},
	},
	neckbeard: {
		primary: ['logo-larry.png', 'larry.png', 'logo.png', 'logo-dark.png'],
		companion: ['logo-lari.png', 'lari.png', 'lari-logo.png', 'logo.png', 'logo-dark.png'],
		byAlias: {
			larry: 'primary',
			'ashy-larry': 'primary',
			lari: 'companion',
			'ashy-lari': 'companion',
		},
	},
	hipster: {
		primary: ['logo-samuel.png', 'hero-samuel.png', 'logo-samuel-dark.png', 'logo.png'],
		companion: ['logo-samantha.png', 'hero-samantha.png', 'logo-samantha-dark.png'],
		byAlias: {
			samuel: 'primary',
			sammy: 'primary',
			'slick-sammy': 'primary',
			samantha: 'companion',
			'slick-samantha': 'companion',
		},
	},
	edgelord: {
		primary: ['ron-logo.png', 'ron-hero.png', 'ron-logo-dark.png'],
		companion: ['ronica-logo.png', 'ronica-hero.png', 'ronica-logo-dark.png', 'logo.png'],
		byAlias: {
			ron: 'primary',
			ronnie: 'primary',
			'ruckus-ron': 'primary',
			'ruckus-ronnie': 'primary',
			ronica: 'companion',
			'ruckus-ronica': 'companion',
		},
	},
	infrasmith: {
		primary: ['zack.png', 'zack-dark.png'],
		companion: ['zoe.png', 'zoe-dark.png'],
		byAlias: {
			zack: 'primary',
			ike: 'primary',
			'iron-ike': 'primary',
			zoe: 'companion',
			iris: 'companion',
			'iron-iris': 'companion',
		},
	},
	userchamp: {
		primary: ['ray.png', 'logo-ray.png', 'ray-dark.png', 'logo.png'],
		companion: ['rae.png', 'logo-rae.png', 'rae-dark.png'],
		byAlias: {
			ray: 'primary',
			charlie: 'primary',
			'champ-charlie': 'primary',
			rae: 'companion',
			charlotte: 'companion',
			'champ-charlotte': 'companion',
		},
	},
	redline: {
		primary: ['julian.png', 'julian-dark.png', 'logo.png'],
		companion: ['julia.png', 'julia-dark.png'],
		byAlias: {
			julian: 'primary',
			carl: 'primary',
			'clause-carl': 'primary',
			julia: 'companion',
			claire: 'companion',
			'clause-claire': 'companion',
		},
	},
	storyteller: {
		primary: ['nate.png', 'nate-dark.png'],
		companion: ['nora.png', 'nora-dark.png'],
		byAlias: {
			nate: 'primary',
			sam: 'primary',
			'scribe-sam': 'primary',
			nora: 'companion',
			sara: 'companion',
			'scribe-sara': 'companion',
		},
	},
	cloutchaser: {
		primary: ['victor.png', 'victor-dark.png', 'logo.png'],
		companion: ['victoria.png', 'victoria-dark.png'],
		byAlias: {
			victor: 'primary',
			hank: 'primary',
			'hype-hank': 'primary',
			victoria: 'companion',
			hannah: 'companion',
			'hype-hannah': 'companion',
		},
	},
	measureup: {
		primary: ['dave.png', 'dave-dark.png'],
		companion: ['dana.png', 'dana-dark.png', 'logo.png'],
		byAlias: {
			dave: 'primary',
			'delta-dave': 'primary',
			dana: 'companion',
			'delta-dana': 'companion',
		},
	},
	dealmaker: {
		primary: ['quincy.png', 'quincy-dark.png', 'logo.png'],
		companion: ['quinn.png', 'quinn-dark.png'],
		byAlias: {
			quincy: 'primary',
			mike: 'primary',
			'closer-mike': 'primary',
			quinn: 'companion',
			michele: 'companion',
			'closer-michele': 'companion',
		},
	},
	pacemaker: {
		primary: ['carl.png', 'carl-dark.png', 'seal-carl-light.png', 'logo-dark.png'],
		companion: ['clara.png', 'clara-dark.png', 'seal-clara-light.png'],
		byAlias: {
			carl: 'primary',
			tom: 'primary',
			'tempo-tom': 'primary',
			clara: 'companion',
			tessa: 'companion',
			'tempo-tessa': 'companion',
		},
	},
	tinfoil: {
		primary: ['pete.png', 'pete-dark.png', 'logo.png'],
		companion: ['petra.png', 'logo-petra.png', 'petra-dark.png'],
		byAlias: {
			pete: 'primary',
			sid: 'primary',
			'cipher-sid': 'primary',
			petra: 'companion',
			sylvia: 'companion',
			'cipher-sylvia': 'companion',
		},
	},
	cipherpunk: {
		primary: ['quint.png', 'logo-quint.png', 'quint-dark.png', 'logo.png'],
		companion: ['quinn.png', 'logo-quinn.png', 'quinn-dark.png'],
		byAlias: {
			quint: 'primary',
			quinn: 'companion',
		},
	},
};

function collectEgoTokens(raw: string): string[] {
	const tokens: string[] = [];
	const norm = raw
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]/g, '');
	if (norm) tokens.push(norm);
	const parts = norm.split(/[-_]+/).filter(Boolean);
	const last = parts[parts.length - 1];
	if (last && last.length >= 3 && !tokens.includes(last)) {
		tokens.push(last);
	}
	return tokens;
}

const MAX_ALTER_EGOS_PER_PERSONA = 16;
const MAX_ARTWORK_CANDIDATES = 128;

function pushUniqueCandidates(
	dest: Set<string>,
	items: readonly string[],
	maxCandidates = MAX_ARTWORK_CANDIDATES
): void {
	for (const item of items) {
		if (dest.size >= maxCandidates) break;
		if (item) {
			dest.add(item);
		}
	}
}

function buildAlterEgoTokenFilenames(token: string, polarity: 'dark' | 'light'): string[] {
	return polarity === 'dark'
		? [
				`${token}.png`,
				`logo-${token}.png`,
				`${token}-logo.png`,
				`hero-${token}.png`,
				`${token}-hero.png`,
				`${token}-dark.png`,
				`logo-${token}-dark.png`,
				`${token}-logo-dark.png`,
				`seal-${token}-light.png`,
				`seal-${token}.png`,
			]
		: [
				`${token}.png`,
				`logo-${token}.png`,
				`${token}-logo.png`,
				`hero-${token}.png`,
				`${token}-hero.png`,
				`seal-${token}-light.png`,
				`seal-${token}.png`,
				`${token}-dark.png`,
				`logo-${token}-dark.png`,
				`${token}-logo-dark.png`,
			];
}

/**
 * Discover a persona's comic-ink hero portrait from its locally installed Crew repo
 * (`<reposDir>/<PersonaRepo>/assets/...`) strictly contained within `reposDir`.
 * Prioritizes the active alter-ego's portrait (e.g. female/companion vs male/primary)
 * before falling back to generic `logo.png` or seals.
 */
function resolveLocalRepoHeroArtwork(
	profile: Pick<CrewPersonaProfile, 'id' | 'handle' | 'alterEgos' | 'activeAlterEgoId'>,
	reposDir: string,
	repoDirIndex: ReadonlyMap<string, string>,
	polarity: 'dark' | 'light',
	encodeRasterArtwork?: CrewRasterArtworkEncoder
): string | null {
	const personaKey = profile.id.toLowerCase().replace(/[^a-z0-9]/g, '');
	const lookupKeys = [personaKey, profile.handle.toLowerCase().replace(/[^a-z0-9]/g, '')];
	let repoFolder: string | undefined;
	for (const k of lookupKeys) {
		if (!k) continue;
		repoFolder = repoDirIndex.get(k);
		if (repoFolder) break;
	}
	if (!repoFolder) return null;

	const candidates = new Set<string>();
	const activeEgoId = profile.activeAlterEgoId?.trim().toLowerCase() || null;
	const activeEgo = activeEgoId
		? (profile.alterEgos.find((e) => e.id.toLowerCase() === activeEgoId) ?? null)
		: (profile.alterEgos[0] ?? null);
	const activeEgoIndex = activeEgoId
		? profile.alterEgos.findIndex((e) => e.id.toLowerCase() === activeEgoId)
		: 0;

	// 1. Active alter-ego explicit curated mapping (verified across all 16 public Crew repos)
	const curated = Object.prototype.hasOwnProperty.call(PERSONA_ALTER_EGO_PORTRAITS, personaKey)
		? PERSONA_ALTER_EGO_PORTRAITS[personaKey]
		: undefined;
	if (curated) {
		const lookupTokens: string[] = [];
		if (activeEgoId) {
			lookupTokens.push(...collectEgoTokens(activeEgoId));
		}
		if (activeEgo?.name) {
			lookupTokens.push(...collectEgoTokens(activeEgo.name.replace(/\s+/g, '-')));
		}
		let matchedSlot: 'primary' | 'companion' | null = null;
		for (const tok of lookupTokens) {
			const slot = Object.prototype.hasOwnProperty.call(curated.byAlias, tok)
				? curated.byAlias[tok]
				: undefined;
			if (slot) {
				matchedSlot = slot;
				break;
			}
		}
		if (!matchedSlot && activeEgoIndex >= 1) {
			matchedSlot = 'companion';
		} else if (!matchedSlot) {
			matchedSlot = 'primary';
		}
		pushUniqueCandidates(
			candidates,
			matchedSlot === 'companion' ? curated.companion : curated.primary
		);
	}

	// 2. Active alter-ego dynamic filename patterns (supports any drop-in or DomainCraft persona)
	const activeTokens: string[] = [];
	if (activeEgoId) {
		for (const t of collectEgoTokens(activeEgoId)) {
			if (!activeTokens.includes(t)) activeTokens.push(t);
		}
	}
	if (activeEgo?.name) {
		for (const t of collectEgoTokens(activeEgo.name.replace(/\s+/g, '-'))) {
			if (!activeTokens.includes(t)) activeTokens.push(t);
		}
	}
	for (const tok of activeTokens) {
		pushUniqueCandidates(candidates, buildAlterEgoTokenFilenames(tok, polarity));
	}

	// 3. Generic persona logo / hero fallback (only if active alter-ego has no dedicated portrait)
	pushUniqueCandidates(
		candidates,
		polarity === 'dark'
			? ['logo.png', 'logo-dark.png', 'hero-character.png']
			: ['logo.png', 'hero-character.png', 'logo-dark.png']
	);

	// 4. Other alter-egos as last-resort named portrait fallback (bounded)
	let otherEgosChecked = 0;
	for (const ego of profile.alterEgos) {
		if (
			otherEgosChecked >= MAX_ALTER_EGOS_PER_PERSONA ||
			candidates.size >= MAX_ARTWORK_CANDIDATES
		) {
			break;
		}
		otherEgosChecked += 1;
		for (const tok of collectEgoTokens(ego.id)) {
			pushUniqueCandidates(candidates, buildAlterEgoTokenFilenames(tok, polarity));
			if (candidates.size >= MAX_ARTWORK_CANDIDATES) break;
		}
	}

	for (const fileName of candidates) {
		const relPath = path.join(repoFolder, 'assets', fileName);
		const resolved = resolveSafePersonaArtwork(relPath, reposDir, encodeRasterArtwork);
		if (resolved) return resolved;
	}

	// Fallback 1: discover a single-character bust PNG in `<repo>/assets/` (e.g. `zack.png`, `nate.png`)
	const assetsDir = path.join(reposDir, repoFolder, 'assets');
	const assetsCheck = assertPathContainedInRoot(assetsDir, reposDir);
	if (assetsCheck.ok) {
		try {
			const entries = fs
				.readdirSync(assetsCheck.realPath, { withFileTypes: true })
				.filter((e) => !e.isSymbolicLink() && e.isFile() && /\.png$/i.test(e.name))
				.map((e) => e.name)
				.sort((a, b) => a.localeCompare(b));
			const portraitMatch = entries.find(
				(name) =>
					!/^(?:hero-dual|duo-|banner|icon-|apple-touch|favicon|seal[-.]|og[-.]|social[-.])/i.test(
						name
					) && !/(?:-sticker|-banner|-badge|-dark)\.png$/i.test(name)
			);
			if (portraitMatch) {
				const resolved = resolveSafePersonaArtwork(
					path.join(repoFolder, 'assets', portraitMatch),
					reposDir,
					encodeRasterArtwork
				);
				if (resolved) return resolved;
			}
		} catch {
			// Fall through to seal fallback
		}
	}

	// Fallback 2: persona seal badges
	for (const sealName of ['seal-light.png', 'seal-dark.png', 'seal.png']) {
		const resolved = resolveSafePersonaArtwork(
			path.join(repoFolder, 'assets', sealName),
			reposDir,
			encodeRasterArtwork
		);
		if (resolved) return resolved;
	}
	return null;
}

/**
 * Resolve alter-ego-aware hero portrait artwork from a local Crew repos directory
 * (`<reposDir>/<PersonaRepo>/assets/...`) onto already-merged roster profiles.
 *
 * Called after `CrewRosterService.mergeRosterProfiles()` so user-selected female/male
 * alter-egos always resolve their matching character portrait consistently across every
 * Maestro surface. Respects explicit non-monogram artwork from `$CREW_CONFIG_DIR` or
 * plugin packs unless `overrideExistingRaster` is true.
 */
export function applyLocalRepoAlterEgoArtwork(
	profiles: readonly CrewPersonaProfile[],
	options: {
		reposDir?: string | null;
		polarity?: 'dark' | 'light';
		encodeRasterArtwork?: CrewRasterArtworkEncoder;
		overrideExistingRaster?: boolean;
	} = {}
): CrewPersonaProfile[] {
	const reposDir =
		typeof options.reposDir === 'string' && options.reposDir.trim().length > 0
			? path.resolve(options.reposDir.trim())
			: null;
	if (!reposDir) return [...profiles];

	const repoDirIndex = indexPersonaRepoDirs(reposDir);
	if (repoDirIndex.size === 0) return [...profiles];

	const polarity = options.polarity ?? 'dark';
	return profiles.map((profile) => {
		if (profile.source === 'plugin_pack') return profile;
		if (!options.overrideExistingRaster && isRasterAvatarDataUrl(profile.avatarDataUrl)) {
			return profile;
		}
		const repoArt = resolveLocalRepoHeroArtwork(
			profile,
			reposDir,
			repoDirIndex,
			polarity,
			options.encodeRasterArtwork
		);
		return repoArt ? { ...profile, avatarDataUrl: repoArt } : profile;
	});
}

// ---------------------------------------------------------------------------
// Parsing Helpers
// ---------------------------------------------------------------------------

function normalizeStringArray(raw: unknown, maxItems = 32, maxLen = 80): string[] {
	if (!Array.isArray(raw)) return [];
	const out: string[] = [];
	for (const item of raw) {
		if (out.length >= maxItems) break;
		if (typeof item === 'string' && item.trim().length > 0) {
			out.push(sanitizeUntrustedText(item.trim(), { preserveNewlines: false, maxChars: maxLen }));
		}
	}
	return out;
}

function normalizeAlterEgos(raw: unknown): CrewAlterEgo[] {
	if (!Array.isArray(raw)) return [];
	const out: CrewAlterEgo[] = [];
	const seenIds = new Set<string>();
	for (const entry of raw) {
		if (out.length >= MAX_ALTER_EGOS_PER_PERSONA) break;
		if (!entry || typeof entry !== 'object') continue;
		const rec = entry as Record<string, unknown>;
		const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
		const name = typeof rec.name === 'string' ? rec.name.trim() : '';
		if (id && name) {
			const cleanId = sanitizeUntrustedText(id, { preserveNewlines: false, maxChars: 64 });
			const cleanName = sanitizeUntrustedText(name, { preserveNewlines: false, maxChars: 64 });
			if (cleanId && cleanName && !seenIds.has(cleanId)) {
				seenIds.add(cleanId);
				out.push({
					id: cleanId,
					name: cleanName,
				});
			}
		}
	}
	return out;
}

function pickArtworkPath(
	descriptor: Record<string, unknown>,
	polarity: 'dark' | 'light'
): string | null {
	const artwork = descriptor.artwork;
	if (artwork && typeof artwork === 'object') {
		const artObj = artwork as Record<string, unknown>;
		const preferred =
			polarity === 'dark' ? (artObj.dark ?? artObj.light) : (artObj.light ?? artObj.dark);
		if (typeof preferred === 'string' && preferred.trim()) return preferred.trim();
	}
	const fallback = descriptor.avatarPath ?? descriptor.avatar ?? descriptor.icon;
	return typeof fallback === 'string' && fallback.trim() ? fallback.trim() : null;
}

function normalizePersonaKind(raw: unknown, fallback: CrewPersonaKind): CrewPersonaKind {
	if (
		raw === 'core' ||
		raw === 'specialist' ||
		raw === 'domaincraft' ||
		raw === 'session_ephemeral' ||
		raw === 'plugin_pack'
	) {
		return raw;
	}
	return fallback;
}

function buildBuiltinProfile(
	entry: (typeof CREW_BUILTIN_PERSONA_CATALOG)[number],
	polarity: 'dark' | 'light'
): CrewPersonaProfile {
	const accentColor = SQUAD_ACCENT_COLORS[entry.squad] ?? '#2563EB';
	return {
		id: entry.id,
		handle: entry.handle,
		displayName: entry.displayName,
		version: 'builtin',
		kind: entry.kind,
		squad: entry.squad,
		roleSummary: entry.roleSummary,
		wireEnvelope: entry.wireEnvelope,
		storeFile: entry.storeFile,
		skills: [entry.id],
		gates: [...entry.gates],
		pushbackDomain: entry.pushbackDomain,
		alterEgos: entry.alterEgos.map((a) => ({ ...a })),
		activeAlterEgoId: entry.alterEgos[0]?.id ?? null,
		avatarDataUrl: buildDeterministicMonogramDataUrl(entry.displayName, accentColor, polarity),
		accentColor,
		installed: false,
		hired: false,
		engagementStatus: 'idle',
		rigorLevel: 'full',
		banterLevel: 'playful',
		nickname: null,
		source: 'builtin_fallback',
	};
}

// ---------------------------------------------------------------------------
// Main Registry Reader
// ---------------------------------------------------------------------------

const RESERVED_BUILTIN_SLUG_SET: ReadonlySet<string> = new Set<string>(
	CREW_RESERVED_BUILTIN_PERSONA_SLUGS
);
const SAFE_PACK_SVG_PATH_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9 ,.+\-eE]+$/;
const SAFE_PACK_VIEWBOX_NUM_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function buildSafePackBadgeDataUrl(
	badgeIcon: { path: string; viewBox: string } | undefined,
	accentColor: string,
	polarity: 'dark' | 'light'
): string | null {
	if (!badgeIcon || typeof badgeIcon.path !== 'string' || typeof badgeIcon.viewBox !== 'string') {
		return null;
	}
	const pathData = badgeIcon.path.trim();
	if (
		!pathData ||
		Buffer.byteLength(pathData, 'utf8') > CREW_PERSONA_PACK_LIMITS.maxSvgPathBytes ||
		!SAFE_PACK_SVG_PATH_RE.test(pathData)
	) {
		return null;
	}
	const vbParts = badgeIcon.viewBox.trim().split(/[ ,]+/);
	if (vbParts.length !== 4 || vbParts.some((p) => !SAFE_PACK_VIEWBOX_NUM_RE.test(p))) {
		return null;
	}
	const nums = vbParts.map((p) => Number(p));
	if (
		nums.some((n) => !Number.isFinite(n) || Math.abs(n) > CREW_PERSONA_PACK_LIMITS.maxViewBoxAbs) ||
		nums[2] <= 0 ||
		nums[3] <= 0
	) {
		return null;
	}
	const safeColor = /^#[0-9a-fA-F]{6}$/.test(accentColor) ? accentColor : '#0891B2';
	const bg = polarity === 'dark' ? '#18181B' : '#F4F4F5';
	const vb = `${nums[0]} ${nums[1]} ${nums[2]} ${nums[3]}`;
	const svg =
		`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="${vb}">` +
		`<rect x="${nums[0]}" y="${nums[1]}" width="${nums[2]}" height="${nums[3]}" fill="${bg}"/>` +
		`<path d="${pathData}" fill="${safeColor}"/>` +
		`</svg>`;
	return `data:image/svg+xml;base64,${Buffer.from(svg, 'utf8').toString('base64')}`;
}

/**
 * Read `$CREW_CONFIG_DIR/registry.json` and `$CREW_CONFIG_DIR/registry/personas/*.json`
 * safely via `path-safety.ts` and merge with the canonical fallback catalog and any
 * Tier-0 plugin `crewPersonaPacks` under strict Floor #8 built-in-wins precedence.
 */
export function readCrewRegistry(options: CrewRegistryReadOptions = {}): CrewRegistrySnapshot {
	const polarity = options.polarity ?? 'dark';
	const configDir = resolveCrewConfigDir(options.configDirOverride);
	const warnings: CrewRegistryReadWarning[] = [];

	// 1. Seed with canonical fallback catalog (15 public personas)
	const byId = new Map<string, CrewPersonaProfile>();
	for (const entry of CREW_BUILTIN_PERSONA_CATALOG) {
		byId.set(entry.id, buildBuiltinProfile(entry, polarity));
	}

	// Helper merging optional Tier-0 community plugin persona packs AFTER built-ins and
	// `$CREW_CONFIG_DIR` registry personas so built-in/registry entries ALWAYS win (Floor #8).
	const mergePluginPersonaPacks = (): void => {
		if (!options.pluginPersonaPacks || options.pluginPersonaPacks.length === 0) return;

		const grouped = new Map<string, CrewPersonaProfile[]>();
		for (const pack of options.pluginPersonaPacks) {
			const id = pack.id?.trim().toLowerCase();
			if (!isValidCrewPersonaId(id)) continue;

			const pluginId = pack.pluginId?.trim() || 'community-plugin';
			const packId = pack.packId?.trim() || `${pluginId}/pack`;
			const trustStatus: CrewPersonaPackTrustStatus = pack.trustStatus ?? 'unsigned';

			// Floor #8: tampered plugins are fully inert; all unsigned/untrusted persona packs
			// require explicit user opt-in (`optedIn === true`) enforced strictly inside Crew,
			// keeping PluginManager Tier-0 discovery uniform across plugin types.
			if (trustStatus === 'invalid') {
				warnings.push({
					file: packId,
					reason: `Rejected persona "${id}" from tampered plugin "${pluginId}"`,
				});
				continue;
			}
			if (pack.optedIn === false) {
				continue;
			}
			if (trustStatus !== 'trusted' && pack.optedIn !== true) {
				warnings.push({
					file: packId,
					reason: `Skipped unsigned/untrusted persona "${id}" from "${packId}" (explicit opt-in required)`,
				});
				continue;
			}

			// Floor #8: Strictly reserve all 15 built-in Crew slugs (NO "Flavor Overlay on Built-In").
			if (RESERVED_BUILTIN_SLUG_SET.has(id)) {
				warnings.push({
					file: packId,
					reason: `Rejected persona "${id}" from "${packId}": reserved built-in Crew slug cannot be shadowed`,
				});
				continue;
			}

			const squad = sanitizeUntrustedText(pack.squad ?? 'domaincraft', {
				preserveNewlines: false,
				maxChars: 48,
			});
			const accentColor =
				pack.accentColor && /^#[0-9a-fA-F]{6}$/.test(pack.accentColor)
					? pack.accentColor
					: (SQUAD_ACCENT_COLORS[squad] ?? '#0891B2');
			const displayName = sanitizeUntrustedText(pack.displayName ?? pack.handle ?? id, {
				preserveNewlines: false,
				maxChars: 64,
			});
			const safeAvatar =
				buildSafePackBadgeDataUrl(pack.badgeIcon, accentColor, polarity) ??
				(pack.avatarDataUrl && isValidRasterDataUrl(pack.avatarDataUrl)
					? pack.avatarDataUrl
					: buildDeterministicMonogramDataUrl(displayName, accentColor, polarity));

			const profile: CrewPersonaProfile = {
				id,
				handle: sanitizeUntrustedText(pack.handle ?? displayName, {
					preserveNewlines: false,
					maxChars: 64,
				}),
				displayName,
				version: sanitizeUntrustedText(pack.version ?? '1.0.0', {
					preserveNewlines: false,
					maxChars: 32,
				}),
				kind: normalizePersonaKind(pack.kind, 'plugin_pack'),
				squad,
				roleSummary: sanitizeUntrustedText(pack.roleSummary ?? '', {
					preserveNewlines: false,
					maxChars: 240,
				}),
				wireEnvelope: null,
				storeFile: null,
				skills: [],
				gates: [],
				pushbackDomain: 'custom',
				alterEgos: pack.alterEgos ? normalizeAlterEgos(pack.alterEgos) : [],
				activeAlterEgoId: pack.alterEgos?.[0]?.id ?? null,
				avatarDataUrl: safeAvatar,
				accentColor,
				installed: true,
				hired: false,
				engagementStatus: 'idle',
				rigorLevel: 'full',
				banterLevel: 'playful',
				nickname: null,
				source: 'plugin_pack',
				packProvenance: {
					pluginId,
					packId,
					trustStatus,
					badge: trustStatus === 'trusted' ? 'Verified Plugin' : 'Community / Unverified',
				},
			};

			const bucket = grouped.get(pluginId) ?? [];
			bucket.push(profile);
			grouped.set(pluginId, bucket);
		}

		const merged = mergeContributions(
			Array.from(byId.values()),
			Array.from(grouped.entries()).map(([pluginId, items]) => ({ pluginId, items })),
			{ reservedIds: RESERVED_BUILTIN_SLUG_SET }
		);
		for (const err of merged.errors) {
			warnings.push({ file: 'crewPersonaPacks', reason: err });
		}
		byId.clear();
		for (const entry of merged.items) {
			byId.set(entry.item.id, entry.item);
		}
	};

	// 2. Check `$CREW_CONFIG_DIR` existence cleanly
	let configDirExists = false;
	try {
		const st = fs.lstatSync(configDir);
		configDirExists = st.isDirectory() && !st.isSymbolicLink();
	} catch {
		configDirExists = false;
	}

	const reposDir =
		typeof options.reposDir === 'string' && options.reposDir.trim().length > 0
			? path.resolve(options.reposDir.trim())
			: null;
	const repoDirIndex = reposDir ? indexPersonaRepoDirs(reposDir) : null;
	const applyRequestedAlterEgos = (): void => {
		const overrides = options.activeAlterEgoByPersona;
		if (!overrides) return;
		for (const [id, profile] of byId.entries()) {
			const requested = overrides[id]?.trim().toLowerCase();
			if (!requested) continue;
			const matched = profile.alterEgos.find(
				(e) => e.id.toLowerCase() === requested || e.name.toLowerCase() === requested
			);
			if (matched) {
				byId.set(id, { ...profile, activeAlterEgoId: matched.id });
			}
		}
	};
	const enrichWithLocalRepoArtwork = (): void => {
		applyRequestedAlterEgos();
		if (!reposDir || !repoDirIndex || repoDirIndex.size === 0) return;
		for (const [id, profile] of byId.entries()) {
			if (isRasterAvatarDataUrl(profile.avatarDataUrl)) continue;
			const repoArt = resolveLocalRepoHeroArtwork(
				profile,
				reposDir,
				repoDirIndex,
				polarity,
				options.encodeRasterArtwork
			);
			if (repoArt) {
				byId.set(id, { ...profile, avatarDataUrl: repoArt });
			}
		}
	};

	if (!configDirExists) {
		mergePluginPersonaPacks();
		enrichWithLocalRepoArtwork();
		const personas = Array.from(byId.values());
		return {
			configDirExists: false,
			registryJsonPresent: false,
			personas,
			installedPersonaIds: personas.filter((p) => p.installed).map((p) => p.id),
			warnings,
		};
	}

	const mergeDescriptor = (raw: Record<string, unknown>, expectedStemId?: string): void => {
		const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
		if (!isValidCrewPersonaId(id)) {
			warnings.push({
				file: expectedStemId ?? 'registry.json',
				reason: `Invalid persona id: ${id}`,
			});
			return;
		}
		if (expectedStemId && expectedStemId !== id) {
			warnings.push({
				file: `${expectedStemId}.json`,
				reason: `Descriptor id "${id}" does not match filename stem "${expectedStemId}"`,
			});
			return;
		}

		const existing = byId.get(id);
		const squad = sanitizeUntrustedText(
			typeof raw.squad === 'string' ? raw.squad : (existing?.squad ?? 'domaincraft'),
			{ preserveNewlines: false, maxChars: 48 }
		);
		const rawAccent = typeof raw.accentColor === 'string' ? raw.accentColor.trim() : '';
		const accentColor = /^#[0-9a-fA-F]{6}$/.test(rawAccent)
			? rawAccent
			: (existing?.accentColor ?? SQUAD_ACCENT_COLORS[squad] ?? '#0891B2');
		const handle = sanitizeUntrustedText(
			typeof raw.handle === 'string' && raw.handle.trim()
				? raw.handle.trim()
				: (existing?.handle ?? id),
			{ preserveNewlines: false, maxChars: 64 }
		);
		const displayName = sanitizeUntrustedText(
			typeof raw.displayName === 'string' && raw.displayName.trim()
				? raw.displayName.trim()
				: typeof raw.name === 'string' && raw.name.trim()
					? raw.name.trim()
					: (existing?.displayName ?? handle),
			{ preserveNewlines: false, maxChars: 64 }
		);

		const artCandidate = pickArtworkPath(raw, polarity);
		const resolvedArtwork =
			resolveSafePersonaArtwork(artCandidate, configDir, options.encodeRasterArtwork) ??
			existing?.avatarDataUrl ??
			buildDeterministicMonogramDataUrl(displayName, accentColor, polarity);

		const alterEgos = Array.isArray(raw.alterEgos)
			? normalizeAlterEgos(raw.alterEgos)
			: (existing?.alterEgos ?? []);

		byId.set(id, {
			id,
			handle,
			displayName,
			version: sanitizeUntrustedText(
				typeof raw.version === 'string' ? raw.version : (existing?.version ?? '1.0.0'),
				{ preserveNewlines: false, maxChars: 32 }
			),
			kind: normalizePersonaKind(raw.kind, existing?.kind ?? 'domaincraft'),
			squad,
			roleSummary: sanitizeUntrustedText(
				typeof raw.roleSummary === 'string'
					? raw.roleSummary
					: typeof raw.role === 'string'
						? raw.role
						: (existing?.roleSummary ?? ''),
				{ preserveNewlines: false, maxChars: 240 }
			),
			wireEnvelope:
				typeof raw.wireEnvelope === 'string' && raw.wireEnvelope.trim()
					? sanitizeUntrustedText(raw.wireEnvelope.trim(), {
							preserveNewlines: false,
							maxChars: 64,
						})
					: (existing?.wireEnvelope ?? null),
			storeFile:
				typeof raw.storeFile === 'string' && raw.storeFile.trim()
					? sanitizeUntrustedText(raw.storeFile.trim(), { preserveNewlines: false, maxChars: 64 })
					: (existing?.storeFile ?? `.${id}.json`),
			skills: Array.isArray(raw.skills)
				? normalizeStringArray(raw.skills)
				: (existing?.skills ?? [id]),
			gates: Array.isArray(raw.gates) ? normalizeStringArray(raw.gates) : (existing?.gates ?? []),
			pushbackDomain: sanitizeUntrustedText(
				typeof raw.pushbackDomain === 'string'
					? raw.pushbackDomain
					: (existing?.pushbackDomain ?? 'custom'),
				{ preserveNewlines: false, maxChars: 64 }
			),
			alterEgos,
			activeAlterEgoId:
				existing?.activeAlterEgoId && alterEgos.some((a) => a.id === existing.activeAlterEgoId)
					? existing.activeAlterEgoId
					: (alterEgos[0]?.id ?? null),
			avatarDataUrl: resolvedArtwork,
			accentColor,
			installed: true,
			hired: existing?.hired ?? false,
			engagementStatus: existing?.engagementStatus ?? 'idle',
			rigorLevel: existing?.rigorLevel ?? 'full',
			banterLevel: existing?.banterLevel ?? 'playful',
			nickname: existing?.nickname ?? null,
			source: 'crew_registry',
		});
	};

	// 4. Read `$CREW_CONFIG_DIR/registry.json` (512 KB cap, O_NOFOLLOW)
	let registryJsonPresent = false;
	const registryJsonPath = path.join(configDir, 'registry.json');
	const registryRead = readBoundedJsonSync<Record<string, unknown>>(registryJsonPath, {
		allowedRoot: configDir,
		maxBytes: MAX_SIDECAR_BYTES,
	});
	if (registryRead.ok) {
		registryJsonPresent = true;
		const root = registryRead.value;
		const list = Array.isArray(root?.personas)
			? root.personas
			: root?.personas && typeof root.personas === 'object'
				? Object.values(root.personas as Record<string, unknown>)
				: [];
		for (const item of list) {
			if (item && typeof item === 'object') {
				mergeDescriptor(item as Record<string, unknown>);
			}
		}
	} else if (registryRead.reason !== 'missing') {
		warnings.push({
			file: 'registry.json',
			reason: `${registryRead.reason}: ${registryRead.detail}`,
		});
	}

	// 5. Read `$CREW_CONFIG_DIR/registry/personas/*.json` (reject symlinks, cap 256 files)
	const personasDir = path.join(configDir, 'registry', 'personas');
	const dirCheck = assertPathContainedInRoot(personasDir, configDir);
	if (dirCheck.ok) {
		let entries: fs.Dirent[] = [];
		try {
			entries = fs.readdirSync(dirCheck.realPath, { withFileTypes: true });
		} catch (err) {
			warnings.push({
				file: 'registry/personas',
				reason: `Failed to list directory: ${err instanceof Error ? err.message : String(err)}`,
			});
		}

		const jsonEntries = entries
			.filter((e) => e.name.endsWith('.json'))
			.sort((a, b) => a.name.localeCompare(b.name))
			.slice(0, MAX_REGISTRY_PERSONA_FILES);

		for (const entry of jsonEntries) {
			const fullPath = path.join(dirCheck.realPath, entry.name);
			if (entry.isSymbolicLink()) {
				warnings.push({
					file: entry.name,
					reason: 'symlink: Refused symlink in registry/personas/',
				});
				continue;
			}
			const stem = entry.name.slice(0, -'.json'.length).toLowerCase();
			const read = readBoundedJsonSync<Record<string, unknown>>(fullPath, {
				allowedRoot: configDir,
				maxBytes: MAX_SIDECAR_BYTES,
			});
			if (!read.ok) {
				warnings.push({ file: entry.name, reason: `${read.reason}: ${read.detail}` });
				continue;
			}
			if (read.value && typeof read.value === 'object') {
				mergeDescriptor(read.value, stem);
			}
		}
	} else if (dirCheck.reason !== 'missing') {
		warnings.push({
			file: 'registry/personas',
			reason: `${dirCheck.reason}: ${dirCheck.detail}`,
		});
	}

	mergePluginPersonaPacks();
	enrichWithLocalRepoArtwork();
	const personas = Array.from(byId.values());
	return {
		configDirExists: true,
		registryJsonPresent,
		personas,
		installedPersonaIds: personas.filter((p) => p.installed).map((p) => p.id),
		warnings,
	};
}
