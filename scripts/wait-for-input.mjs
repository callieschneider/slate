#!/usr/bin/env node
/**
 * Block until the user interacts with a Sketchpad board — the agent-side
 * "await user input" primitive.
 *
 * Usage:
 *   node wait-for-input.mjs [--board conv/board] [--shape id[,id...]]
 *                           [--kinds button,slider,field] [--count n]
 *                           [--timeout-min m] [--server url]
 *
 *   --board        only events from this board (default: any)
 *   --shape        only these shape ids (default: any)
 *   --kinds        event kinds to wake on (default: button)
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
const KINDS = (opt("kinds", "button")).split(",");
const COUNT = Number(opt("count", 1));
const TIMEOUT_MS = Number(opt("timeout-min", 0)) * 60_000;

let since = Date.now();
let got = 0;
let polls = 0;
const started = Date.now();

// process.exit() discards buffered pipe writes — flush first, ALWAYS.
function emit(line, code) {
  process.stdout.write(line + "\n", () => process.exit(code));
  setTimeout(() => process.exit(code), 500); // fallback if callback never fires
}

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
      if (!KINDS.includes(e.kind)) continue;
      if (BOARD && e.board !== BOARD) continue;
      if (SHAPES && !SHAPES.includes(e.shapeId)) continue;
      got++;
      if (got >= COUNT) emit("INPUT_RECEIVED " + JSON.stringify(e), 0);
      else console.log("INPUT_RECEIVED " + JSON.stringify(e));
    }
    since = now;
  } catch (err) {
    console.error("[wait-for-input] poll error:", err.message);
  }
  if (TIMEOUT_MS && Date.now() - started > TIMEOUT_MS) {
    emit("TIMEOUT waiting for input", 2);
  }
  polls++;
  if (polls % 40 === 0) {
    console.log(`[wait-for-input] alive, ${Math.round((Date.now() - started) / 60000)}min elapsed`);
  }
  await new Promise((r) => setTimeout(r, 1500));
}
