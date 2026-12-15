// Pump.fun paper sprint entry: second-wave flow-acceleration bot buying
// pullbacks on young curves while inflow accelerates, with probe round
// trips for the distinct-coins guardrail. Paper only; the house replay
// simulates every fill. Strategy logic lives in strategy.ts; the wire
// shim is the kit SDK vendored unchanged at vendor/makefun-bot.ts.

import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch });
