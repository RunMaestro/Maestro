#!/usr/bin/env node
/** Runs the A Cappella speech latency harness. See `acappella-speech-latency.ts` for what it measures. */

import { runHarness } from './acappella-harness.mjs';

await runHarness('speech-latency');
