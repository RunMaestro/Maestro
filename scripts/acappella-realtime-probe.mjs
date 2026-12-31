#!/usr/bin/env node
/** Runs the A Cappella Realtime (phase 0) harness. See `acappella-realtime-probe.ts` for what it measures. */

import { runHarness } from './acappella-harness.mjs';

await runHarness('realtime-probe');
