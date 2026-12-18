// Umbrella barrel re-exporting all lazy CLI command domain chunks.
//
// At build time, `scripts/build-cli.mjs` bundles each module under `./chunks/`
// into its own sibling CJS chunk (`dist/cli/maestro-cli-<name>.cjs`) and
// externalizes `./chunks/shared` (`maestro-cli-shared.cjs`) across all domain
// chunks so process-wide singletons (`logger`, `verbosity`, `harnessRulesDir`,
// `storage` caches, `maestro-lib` host hooks, `store/io` write queue) never
// split-brain.
//
// `src/cli/index.ts` imports each domain chunk directly on demand; this
// umbrella module stays available for static import graph ratchets and tests.

export { ExitCode, initCliRuntime, setVerbosity } from './chunks/shared';
export * from './chunks/core';
export {
	dispatch,
	ask,
	queueCmd,
	tabCmd,
	interrupt,
	showAgent,
	updateAgent,
	removeAgent,
} from './chunks/peer';
export * from './chunks/extra';
export * from './chunks/cue';
export * from './chunks/host';
export * from './chunks/dataview';
export * from './chunks/pianola';
export * from './chunks/runners';
export * from './chunks/models';
