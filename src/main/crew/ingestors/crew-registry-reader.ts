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
import { mergeContributions } from '../../../shared/plugins/contribution-registry';
import {
	assertPathContainedInRoot,
	readBoundedFileSync,
	readBoundedJsonSync,
	sanitizeUntrustedText,
} from '../path-safety';
import { resolveCrewConfigDir } from './crew-ledger-reader';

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

const DANGEROUS_SVG_PATTERNS = [
	/<script\b/i,
	/\bon[a-z]+\s*=/i,
	/<foreignObject\b/i,
	/<iframe\b/i,
	/javascript:/i,
	/https?:\/\//i,
];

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

export interface CrewRegistryReadOptions {
	configDirOverride?: string | null;
	pluginPersonaPacks?: readonly CrewPluginPersonaPackEntry[];
	/** Preferred artwork polarity (`'dark'` or `'light'`). Defaults to `'dark'`. */
	polarity?: 'dark' | 'light';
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

/**
 * Resolve a local artwork asset strictly contained within `allowedRoot` via FD-pinned
 * `readBoundedFileSync` (`O_NOFOLLOW`, `<= 512 KB`). Falls back to `null` if unsafe or missing.
 */
export function resolveSafePersonaArtwork(
	candidatePath: string | null | undefined,
	allowedRoot: string
): string | null {
	if (!candidatePath || typeof candidatePath !== 'string') return null;
	const trimmed = candidatePath.trim();
	if (!trimmed) return null;

	// Allow already-encoded raster data URLs only if strictly png/webp
	if (/^data:image\/(png|webp);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
		return trimmed.length <= MAX_ARTWORK_BYTES ? trimmed : null;
	}
	// Reject external URLs or arbitrary schemes
	if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !path.isAbsolute(trimmed)) {
		return null;
	}

	const resolvedCandidate = path.isAbsolute(trimmed) ? trimmed : path.join(allowedRoot, trimmed);
	const ext = path.extname(resolvedCandidate).toLowerCase();
	if (ext !== '.png' && ext !== '.webp' && ext !== '.svg') {
		return null;
	}

	const read = readBoundedFileSync(resolvedCandidate, {
		allowedRoot,
		maxBytes: MAX_ARTWORK_BYTES,
		mode: 'head',
	});
	if (!read.ok || read.truncated || read.byteLength === 0) {
		return null;
	}

	if (ext === '.svg') {
		if (DANGEROUS_SVG_PATTERNS.some((re) => re.test(read.content))) {
			return null;
		}
		return `data:image/svg+xml;base64,${read.buffer.toString('base64')}`;
	}

	const mime = ext === '.png' ? 'image/png' : 'image/webp';
	return `data:${mime};base64,${read.buffer.toString('base64')}`;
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
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const rec = entry as Record<string, unknown>;
		const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : '';
		const name = typeof rec.name === 'string' ? rec.name.trim() : '';
		if (id && name) {
			out.push({
				id: sanitizeUntrustedText(id, { preserveNewlines: false, maxChars: 64 }),
				name: sanitizeUntrustedText(name, { preserveNewlines: false, maxChars: 64 }),
			});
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

			// Floor #8: tampered plugins are fully inert; unsigned/untrusted packs require explicit opt-in
			// whenever trustStatus/optedIn is provided by the plugin registry loader.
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
			if (
				pack.trustStatus !== undefined &&
				pack.trustStatus !== 'trusted' &&
				pack.optedIn !== true
			) {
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
				(pack.avatarDataUrl &&
				/^data:image\/(png|webp);base64,[A-Za-z0-9+/=]+$/i.test(pack.avatarDataUrl)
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

	if (!configDirExists) {
		mergePluginPersonaPacks();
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
			resolveSafePersonaArtwork(artCandidate, configDir) ??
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
			activeAlterEgoId: existing?.activeAlterEgoId ?? alterEgos[0]?.id ?? null,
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
	const personas = Array.from(byId.values());
	return {
		configDirExists: true,
		registryJsonPresent,
		personas,
		installedPersonaIds: personas.filter((p) => p.installed).map((p) => p.id),
		warnings,
	};
}
