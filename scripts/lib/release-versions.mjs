/**
 * Version rules `release.mjs` applies: which line a branch ships, what the next
 * version is after a release, and when a draft asks to start a new line.
 *
 * A version is A.B.C. Normal releases move C (`bump`). Moving B (or A) starts a
 * new line, and the conductor asks for it by writing the new version into a
 * draft release: its tag (`v1.2.0`) or its title (`v1.2.0 | Title`). `preflight`
 * sees the request, `jump` carries it out, and nothing else ever changes the
 * line. From 1.0 on the minor's parity names the channel: main ships X.EVEN.z,
 * rc ships X.ODD.z-RC. rc must always sit on a higher line than main, or the
 * updater offers RC users the stable build instead of the next RC.
 */

/**
 * @param {string} version
 * @returns {{ major: number, minor: number, patch: number, rc: boolean } | null}
 */
export function parseVersion(version) {
	const m = /^v?(\d+)\.(\d+)\.(\d+)(-RC)?$/i.exec(version ?? '');
	if (!m) return null;
	return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), rc: Boolean(m[4]) };
}

export const isRcVersion = (version) => /-rc$/i.test(version);

/** Negative, zero or positive as `a`'s A.B line is below, on, or above `b`'s. */
export function compareLines(a, b) {
	const x = parseVersion(a);
	const y = parseVersion(b);
	return x.major - y.major || x.minor - y.minor;
}

/**
 * Why `version` cannot ship from `branch`, or null when it can. Before 1.0 the
 * parity ran the other way (0.17.x stable, 0.18.x-RC), so the parity rule only
 * applies from major 1 up; the -RC suffix rule applies to every version.
 */
export function channelMismatch(branch, version) {
	const rc = isRcVersion(version);
	if ((branch === 'rc') !== rc) {
		return rc ? 'main must never carry an -RC version' : 'rc versions must end in -RC';
	}
	const v = parseVersion(version);
	if (!v || v.major < 1) return null;
	if ((v.minor % 2 === 1) !== rc) {
		return rc
			? `rc versions need an ODD minor (X.ODD.z-RC), not ${version}`
			: `main versions need an EVEN minor (X.EVEN.z), not ${version}`;
	}
	return null;
}

/** The first rc version on the line just above main's: 1.2.4 -> 1.3.0-RC. */
export function rcLineAbove(mainVersion) {
	const m = parseVersion(mainVersion);
	return `${m.major}.${m.minor + 1}.0-RC`;
}

/** Why rc's `rcVersion` cannot ship next to main's `mainVersion`, or null. */
export function rcBehindMainProblem(rcVersion, mainVersion) {
	if (!mainVersion || parseVersion(mainVersion).major < 1) return null;
	if (compareLines(rcVersion, mainVersion) > 0) return null;
	return (
		`rc ${rcVersion} is not above main's ${mainVersion} line, so the updater would ` +
		`offer RC users the stable build; rc must move to ${rcLineAbove(mainVersion)}`
	);
}

/**
 * The version a branch moves to after `version` ships: the next patch, or for
 * rc, the start of the line above main when main has caught up with rc's line.
 */
export function nextVersion(branch, version, mainVersion) {
	const v = parseVersion(version);
	if (!v) throw new Error(`Cannot bump unrecognized version ${version}`);
	if (branch === 'rc' && rcBehindMainProblem(version, mainVersion)) {
		return rcLineAbove(mainVersion);
	}
	return `${v.major}.${v.minor}.${v.patch + 1}${v.rc ? '-RC' : ''}`;
}

/** Why `branch` cannot jump from `from` to `to`, or null when it can. */
export function jumpProblem(branch, from, to, mainVersion) {
	const v = parseVersion(to);
	if (!v) return `${to} is not a version`;
	const mismatch = channelMismatch(branch, to);
	if (mismatch) return mismatch;
	if (v.patch !== 0) return `a new line starts at patch 0 (${v.major}.${v.minor}.0)`;
	if (compareLines(to, from) <= 0) return `${to} does not start a line above ${from}`;
	if (branch === 'rc') return rcBehindMainProblem(to, mainVersion);
	return null;
}

/** The version a draft title leads with: "v1.2.0 | Title" -> "1.2.0". */
export function versionInTitle(title) {
	const m = /^\s*v?(\d+\.\d+\.\d+(?:-RC)?)\b/i.exec(title ?? '');
	return m ? m[1].replace(/-rc$/i, '-RC') : null;
}

/**
 * The line jumps the drafts ask `branch` to make from `current`.
 *
 * A draft asks for one when its tag, or failing that its title, names a version
 * on a higher line than `current`. Asks that break a rule land in `rejected`
 * with the reason, so the caller can say why instead of ignoring them. A draft
 * on the current line or below asks for nothing. When nothing asks and rc has
 * fallen to or below main's line, rc must follow: that is a `follow` jump to
 * the line above main, carrying rc's current draft along.
 *
 * @param {'main'|'rc'} branch
 * @param {string} current version in the branch's package.json
 * @param {{ id: number, tag_name: string, name?: string, body?: string }[]} drafts
 * @param {string | null} mainVersion main's version (the line rc must stay above)
 */
export function findLineJumps(branch, current, drafts, mainVersion) {
	const candidates = [];
	const rejected = [];
	if (!parseVersion(current)) return { candidates, rejected };
	for (const draft of drafts) {
		const fromTag = parseVersion(draft.tag_name) ? draft.tag_name.replace(/^v/, '') : null;
		let to = null;
		let via = null;
		if (fromTag && fromTag !== current) [to, via] = [fromTag, 'tag'];
		else {
			const fromTitle = versionInTitle(draft.name);
			if (fromTitle && fromTitle !== current) [to, via] = [fromTitle, 'title'];
		}
		if (!to || (branch === 'rc') !== isRcVersion(to)) continue;
		if (compareLines(to, current) <= 0) continue;
		const problem = jumpProblem(branch, current, to, mainVersion);
		if (problem) rejected.push({ to, via, draft, problem });
		else candidates.push({ to, via, draft });
	}
	if (!candidates.length && !rejected.length && branch === 'rc') {
		if (rcBehindMainProblem(current, mainVersion)) {
			const draft = drafts.find((d) => d.tag_name === `v${current}`) ?? null;
			candidates.push({ to: rcLineAbove(mainVersion), via: 'follow', draft });
		}
	}
	return { candidates, rejected };
}
