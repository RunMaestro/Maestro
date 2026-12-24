/**
 * Cue's bounds on live process output. The buffer itself is shared with a host that runs a shell
 * command for another machine (`src/shared/boundedRingBuffer.ts`).
 */

import { LIVE_OUTPUT_TAIL_MAX_BYTES, LIVE_STREAM_MAX_BYTES } from '../../shared/boundedRingBuffer';

export { BoundedRingBuffer, sliceLiveOutputTail } from '../../shared/boundedRingBuffer';

/** Per-stream hard memory cap for live stdout/stderr capture (512 KB UTF-8). */
export const CUE_LIVE_STREAM_MAX_BYTES = LIVE_STREAM_MAX_BYTES;

/** Bounded raw parser fallback tail for CueRunStreamCapture (64 KB UTF-8). */
export const CUE_PARSER_FALLBACK_MAX_BYTES = 64 * 1024;

/** Maximum tail bytes returned per stream over `cue:getRunLiveOutput` IPC (64 KB UTF-8). */
export const CUE_LIVE_OUTPUT_IPC_MAX_BYTES = LIVE_OUTPUT_TAIL_MAX_BYTES;
