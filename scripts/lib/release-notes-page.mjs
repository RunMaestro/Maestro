import { isRcVersion } from './release-versions.mjs';

/**
 * The text of docs/releases.md, generated from the GitHub releases. Free of git
 * and GitHub calls so it can be tested. `release.mjs` commits it to main.
 */

/** The page `bump` and `jump` keep in step with the stable releases. */
export const RELEASE_NOTES_PAGE = 'docs/releases.md';

function formatDate(isoDate) {
	const date = new Date(isoDate);
	return date.toLocaleDateString('en-US', {
		year: 'numeric',
		month: 'long',
		day: 'numeric',
		// The page must not depend on where it is generated.
		timeZone: 'UTC',
	});
}

function getMinorVersion(tagName) {
	// v0.12.3 -> v0.12
	const match = tagName.match(/^v?(\d+)\.(\d+)/);
	if (match) {
		return `v${match[1]}.${match[2]}`;
	}
	return tagName;
}

function groupReleasesByMinor(releases) {
	const groups = new Map();

	for (const release of releases) {
		// An admin login also lists drafts, whose notes are not public yet.
		if (release.draft || release.prerelease || isRcVersion(release.tag_name)) continue;

		const minor = getMinorVersion(release.tag_name);
		if (!groups.has(minor)) {
			groups.set(minor, []);
		}
		groups.get(minor).push(release);
	}

	// Sort each group by version descending
	for (const [, releases] of groups) {
		releases.sort((a, b) => {
			const aVer = a.tag_name.replace(/^v/, '').split('.').map(Number);
			const bVer = b.tag_name.replace(/^v/, '').split('.').map(Number);
			for (let i = 0; i < 3; i++) {
				if ((bVer[i] || 0) !== (aVer[i] || 0)) {
					return (bVer[i] || 0) - (aVer[i] || 0);
				}
			}
			return 0;
		});
	}

	return groups;
}

function extractTitle(releaseName) {
	// "v0.12.3 | Thinking, Spec-Kits, Context Management" -> "Thinking, Spec-Kits, Context Management"
	const match = (releaseName ?? '').match(/\|\s*(.+)$/);
	return match ? match[1].trim() : '';
}

/** @param {object[]} releases Every release, as GitHub's REST API returns it */
export function releaseNotesPage(releases) {
	const grouped = groupReleasesByMinor(releases);

	// Sort groups by version descending
	const sortedGroups = Array.from(grouped.entries()).sort((a, b) => {
		const aVer = a[0].replace(/^v/, '').split('.').map(Number);
		const bVer = b[0].replace(/^v/, '').split('.').map(Number);
		for (let i = 0; i < 2; i++) {
			if ((bVer[i] || 0) !== (aVer[i] || 0)) {
				return (bVer[i] || 0) - (aVer[i] || 0);
			}
		}
		return 0;
	});

	let md = `---
title: Release Notes
description: Version history and changelog for Maestro releases
icon: tag
---

# Release Notes

This page documents the version history of Maestro, including new features, improvements, and bug fixes for each release.

<Tip>
Maestro can update itself automatically! This feature was introduced in **v0.8.7** (December 16, 2025). Enable auto-updates in Settings to stay current.
</Tip>

---

`;

	for (const [minor, minorReleases] of sortedGroups) {
		const latest = minorReleases[0];
		const title = extractTitle(latest.name);
		const titleSuffix = title ? ` - ${title}` : '';

		md += `## ${minor}.x${titleSuffix}\n\n`;
		md += `**Latest: ${latest.tag_name}** | Released ${formatDate(latest.published_at)}\n\n`;

		const body = (latest.body ?? '').trim();
		if (body) {
			// Clean up the body - remove "Full Changelog" links as they're redundant
			let cleanBody = body
				.replace(/\*\*Full Changelog\*\*:.*$/gm, '')
				.replace(/## What's Changed[\s\S]*?(?=##|$)/g, '') // Remove "What's Changed" sections
				.replace(/## New Contributors[\s\S]*?(?=##|$)/g, '') // Remove "New Contributors" sections
				.trim();

			// If body starts with a list, add context
			if (cleanBody.startsWith('-') || cleanBody.startsWith('*')) {
				md += '### Changes\n\n';
			}

			md += cleanBody + '\n\n';
		}

		// If there are patch releases, list them briefly
		if (minorReleases.length > 1) {
			md += '### Previous Releases in this Series\n\n';
			for (let i = 1; i < minorReleases.length; i++) {
				const rel = minorReleases[i];
				const relTitle = extractTitle(rel.name);
				md += `- **${rel.tag_name}** (${formatDate(rel.published_at)})`;
				if (relTitle) {
					md += ` - ${relTitle}`;
				}
				md += '\n';
			}
			md += '\n';
		}

		md += '---\n\n';
	}

	md += `## Downloading Releases

All releases are available on the [GitHub Releases page](https://github.com/RunMaestro/Maestro/releases).

Maestro is available for:
- **macOS** - Apple Silicon (arm64) and Intel (x64)
- **Windows** - x64
- **Linux** - x64 and arm64, AppImage, deb, and rpm packages
`;

	return md;
}
