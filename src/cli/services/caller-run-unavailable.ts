// The one "caller run proof is unavailable or rejected" outcome for CLI verbs.
//
// The class lives in the library (`maestro-lib/client/caller-run-unavailable.ts`)
// beside the bridge connection that throws it. It is re-exported here, apart
// from `maestro-client.ts`, so tests that replace `maestro-client` with a
// factory mock still see the real class and `instanceof` keeps working.

export {
	CALLER_RUN_UNAVAILABLE_CLOSE_CODE,
	CALLER_RUN_UNAVAILABLE_CODE,
	CALLER_RUN_UNAVAILABLE_HINT,
	CALLER_RUN_UNAVAILABLE_MESSAGE,
	CallerRunUnavailableError,
	isCallerRunUnavailableClose,
} from '../../shared/maestro-lib/client/caller-run-unavailable';
