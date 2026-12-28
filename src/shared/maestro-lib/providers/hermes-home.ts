import path from 'path';
import { expandTilde } from '../../pathUtils';

/**
 * Which Hermes home an agent's Hermes process uses, following Hermes v1.0.0's
 * own rules (`hermes_constants.py`, and `_apply_profile_override()` in
 * `hermes_cli/main.py`, which the `hermes` launcher runs before anything else):
 *
 *   1. `-p <name>` / `--profile <name>` on the command line:
 *      `<root>/profiles/<name>` (`default` names the root itself).
 *   2. Otherwise, `HERMES_HOME` pointing at a folder inside `profiles/`: that folder.
 *   3. Otherwise, `<root>/active_profile` naming a profile other than `default`
 *      (written by `hermes profile use <name>`): `<root>/profiles/<name>`.
 *   4. Otherwise `HERMES_HOME`, or the platform default when it is unset.
 *
 * The root is the platform default (`~/.hermes`, or `%LOCALAPPDATA%\hermes` on
 * Windows, with `HERMES_DATA_DIR_SUFFIX` appended to the folder name) unless
 * `HERMES_HOME` lives outside it, in which case it is `HERMES_HOME` itself, or
 * the folder holding `profiles/` when `HERMES_HOME` is a profile there.
 *
 * Hermes keeps everything per home (config, sessions, `memories/`), so this is
 * the store the Memory Viewer reads. It is deliberately not a provider profile
 * (`PROVIDER_PROFILE_CONFIGS`): those make every `~/<subdir>-*` folder an
 * account in the account switcher and plan usage.
 */
export interface HermesHomeInput {
	/** `HERMES_HOME` as the agent's Hermes process sees it; undefined when unset. */
	hermesHome?: string;
	/** `HERMES_DATA_DIR_SUFFIX`, appended to the default folder name. */
	dataDirSuffix?: string;
	/** `LOCALAPPDATA`, the Windows default's parent. */
	localAppData?: string;
	/** The arguments the agent launches Hermes with (custom args). */
	args?: readonly string[];
	homeDir: string;
	platform: NodeJS.Platform;
	/** The contents of `<root>/active_profile`, or undefined when it cannot be read. */
	readActiveProfile: (root: string) => string | undefined;
}

/** Hermes' `PROFILE_ID_RE`: a name it accepts for `-p` after folding case. */
const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function profileName(raw: string | undefined): string | undefined {
	const name = raw?.trim().toLowerCase();
	return name && PROFILE_ID_RE.test(name) ? name : undefined;
}

/**
 * The profile a `-p` / `--profile` / `--profile=` flag names, folded to lower
 * case, or undefined. Scanning stops at `--`, and a value Hermes would reject
 * counts as no flag.
 */
export function scanHermesProfileFlag(args: readonly string[]): string | undefined {
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === '--') return undefined;
		if (arg === '-p' || arg === '--profile') return profileName(args[i + 1]);
		if (arg.startsWith('--profile=')) return profileName(arg.slice('--profile='.length));
	}
	return undefined;
}

export function resolveHermesHome(input: HermesHomeInput): string {
	const p = input.platform === 'win32' ? path.win32 : path.posix;
	const suffix = input.dataDirSuffix ?? '';
	const nativeHome =
		input.platform === 'win32'
			? p.join(
					input.localAppData?.trim() || p.join(input.homeDir, 'AppData', 'Local'),
					`hermes${suffix}`
				)
			: p.join(input.homeDir, `.hermes${suffix}`);

	const rawHome = input.hermesHome?.trim();
	let envHome: string | undefined;
	if (rawHome) {
		envHome = expandTilde(rawHome, input.homeDir);
		if (!p.isAbsolute(envHome)) {
			throw new Error(
				`HERMES_HOME must be an absolute path to show Hermes memory (it is "${rawHome}")`
			);
		}
	}

	const flagProfile = scanHermesProfileFlag(input.args ?? []);
	const isProfileFolder = !!envHome && p.basename(p.dirname(envHome)) === 'profiles';
	if (!flagProfile && envHome && isProfileFolder) return envHome;

	const relative = envHome ? p.relative(nativeHome, envHome) : '';
	const underNative = !envHome || !(relative.startsWith('..') || p.isAbsolute(relative));
	const root = underNative
		? nativeHome
		: isProfileFolder
			? p.dirname(p.dirname(envHome!))
			: envHome!;

	// `-p default` names the root; a sticky `default` means no profile at all.
	if (flagProfile === 'default') return root;
	const profile = flagProfile ?? profileName(input.readActiveProfile(root));
	if (profile && profile !== 'default') return p.join(root, 'profiles', profile);
	return envHome ?? nativeHome;
}
