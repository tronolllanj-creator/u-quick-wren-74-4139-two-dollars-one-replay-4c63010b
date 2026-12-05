/**
// Entry validated on the dev window with grade-local (two runs, identical action logs).
 * Launch sniper with a rug filter for the pump.fun replay.
 */
import { runBot } from './vendor/agentfun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

const strategy = createStrategy(DEFAULT_PARAMS);

runBot({
  onBatch: (state, batch) => strategy.onBatch(state, batch),
});
