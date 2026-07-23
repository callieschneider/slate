#!/usr/bin/env node
/**
 * Block until the user interacts with a Sketchpad board — the agent-side
 * "await user input" primitive.
 *
 * Usage:
 *   node wait-for-input.mjs [--board conv/board] [--shape id[,id...]]
 *                           [--count n] [--timeout-min m] [--server url]
 *
 *   --board        only events from this board (default: any)
 *   --shape        only presses of these shape ids (default: any button)
 *   --count        how many events to collect before exiting (default 1)
 *   --timeout-min  give up after m minutes (default: wait forever)
 *
 * Prints one line per matching event:  INPUT_RECEIVED {json}
 * Exits 0 when count reached, 2 on timeout.
 */
const args = process.argv.slice(2);
const opt = (name, def) => {
  const i = args.indexOf("--" + name);
  return i >= 0 ? args[i + 1] : def;
};

const SERVER = opt("server", "http://localhost:4747");
const BOARD = opt("board", null);
const SHAPES = opt("shape", null)?.split(",") || null;
const COUNT = Number(opt("count", 1));
const TIMEOUT_MS = Number(opt("timeout-min", 0)) * 60_000;

let since = Date.now();
let got = 0;
const started = Date.now();

console.log(
  `[wait-for-input] watching ${BOARD || "all boards"}` +
    (SHAPES ? ` shapes=${SHAPES.join(",")}` : "") +
    ` count=${COUNT}` +
    (TIMEOUT_MS ? ` timeout=${TIMEOUT_MS / 60000}min` : " (no timeout)")
);

for (;;) {
  try {
    const res = await fetch(`${SERVER}/api/events?since=${since}`);
    const { now, events } = await res.json();
    for (const e of events) {
      if (e.kind !== "button") continue;
      if (BOARD && e.board !== BOARD) continue;
      if (SHAPES && !SHAPES.includes(e.shapeId)) continue;
      console.log("INPUT_RECEIVED " + JSON.stringify(e));
      got++;
      if (got >= COUNT) process.exit(0);
    }
    since = now;
  } catch (err) {
    console.error("[wait-for-input] poll error:", err.message);
  }
  if (TIMEOUT_MS && Date.now() - started > TIMEOUT_MS) {
    console.log("TIMEOUT waiting for input");
    process.exit(2);
  }
  await new Promise((r) => setTimeout(r, 1500));
}
