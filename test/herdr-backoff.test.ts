import "./isolate-agent-dir.ts";
import { it, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { __herdrApiTest__ } from "../pi-extension/subagents/herdr.ts";

/**
 * A herdr server that dies mid-watch must not be forked once per second for
 * the rest of the session (worst on the unbounded reconcile watch, where the
 * re-arm loop has no maxMs exit). These tests drive the real
 * watchForSentinel re-arm chain against a stub herdr binary whose failure
 * mode a mode file controls. node:test mock timers stand in for the retry
 * clock, and a wrapper around the mocked setTimeout records every scheduled
 * re-arm delay, so the schedule is asserted exactly, not by wall-clock
 * timing. The stub is a real child process, so the execFile plumbing (error
 * shaping, callback ordering, abort handling) is exercised for real.
 */

type Mode = "no-contact" | "no-match" | "pane-gone";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "herdr-backoff-"));
  const saved = { PI_SUBAGENTS_HERDR_BIN: process.env.PI_SUBAGENTS_HERDR_BIN };
  const callsFile = join(dir, "calls.jsonl");
  const modeFile = join(dir, "mode.json");
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const setMode = (mode: Mode) => writeFileSync(modeFile, JSON.stringify(mode));
  setMode("no-match");
  writeFileSync(join(bin, "herdr"), `#!${process.execPath} --single-threaded
import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ args: process.argv.slice(2) }) + '\\n');
const mode = JSON.parse(readFileSync(${JSON.stringify(modeFile)}, 'utf8'));
if (mode === 'no-contact') {
  process.stderr.write(JSON.stringify({ error: { code: 'server_not_running', message: 'herdr server is not running' } }));
  process.exitCode = 1;
} else if (mode === 'pane-gone') {
  process.stderr.write(JSON.stringify({ error: { code: 'pane_not_found', message: 'pane w9:p99 not found' } }));
  process.exitCode = 1;
}
// mode 'no-match': exit 0 with no output, the shape of herdr answering
// without a sentinel on screen.
`, { mode: 0o755 });
  process.env.PI_SUBAGENTS_HERDR_BIN = join(bin, "herdr");
  const calls = (): Array<{ args: string[] }> => existsSync(callsFile)
    ? readFileSync(callsFile, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
    : [];
  return {
    dir, setMode, calls,
    close() {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/**
 * Freeze the retry clock and record the delay of every setTimeout the watch
 * schedules while the mock is active, and count how many of those callbacks
 * actually fire. The wrapper delegates to the mock, so
 * mock.timers.tick(recordedDelay) fires exactly the pending re-arm, and the
 * fire count proves whether a timer cleared on abort really never runs.
 */
function recordRetryDelays() {
  const delays: number[] = [];
  let fired = 0;
  const original = globalThis.setTimeout;
  mock.timers.enable({ apis: ["setTimeout"] });
  const mockSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: TimerHandler, delay?: number, ...rest: unknown[]) => {
    delays.push(Number(delay ?? 0));
    const wrapped: TimerHandler = typeof fn === "function"
      ? (...args: unknown[]) => {
          fired++;
          (fn as (...a: unknown[]) => void)(...args);
        }
      : fn;
    return (mockSetTimeout as typeof setTimeout)(wrapped, delay, ...(rest as []));
  }) as typeof setTimeout;
  return {
    delays,
    get fired() { return fired; },
    restore() {
      mock.timers.reset();
      globalThis.setTimeout = original;
    },
  };
}

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Wait for a real condition (stub invocations, recorded delays) without timers. */
async function waitUntil(cond: () => boolean, what: string, timeoutMs = 10_000) {
  const deadline = performance.now() + timeoutMs;
  while (!cond()) {
    if (performance.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await turn();
  }
}

/** Run the watch and drive `steps` re-arms, returning what it observed. */
async function driveWatch(
  f: ReturnType<typeof fixture>,
  steps: number,
  betweenArms?: (arm: number, delays: number[]) => void,
) {
  const controller = new AbortController();
  const recorder = recordRetryDelays();
  let exits = 0;
  let gones = 0;
  try {
    __herdrApiTest__.watchForSentinel(
      "w2:p2", "probe", controller.signal,
      () => { exits++; },
      () => { gones++; },
    );
    for (let arm = 1; arm <= steps; arm++) {
      await waitUntil(() => recorder.delays.length >= arm, `re-arm ${arm} to be scheduled`);
      if (arm < steps) {
        betweenArms?.(arm, recorder.delays);
        mock.timers.tick(recorder.delays[arm - 1]);
      }
    }
    return { delays: recorder.delays, exits, gones };
  } finally {
    controller.abort();
    recorder.restore();
  }
}

it("classifies no-contact failures and exposes the backoff schedule", () => {
  const schedule = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((n) => __herdrApiTest__.sentinelRetryDelayMs(n));
  assert.deepEqual(schedule, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  const noContact = __herdrApiTest__.isNoContactError;
  assert.equal(noContact('{"error":{"code":"server_not_running"}}', null), true);
  assert.equal(noContact("", new Error("spawn /opt/bin/herdr ENOENT")), true);
  assert.equal(noContact("", new Error("connect ECONNREFUSED /tmp/herdr.sock")), true);
  assert.equal(noContact("", new Error("connection refused")), false,
    "the bare phrase is the canonical hiccup string in the abort-listener test, which re-arms it at the flat 1 s");
  assert.equal(noContact('{"error":{"code":"pane_not_found"}}', null), false, "an answering herdr is contact");
  assert.equal(noContact("", null), false, "a clean no-match is contact, not an outage");
  // A down server must never be read as a gone pane: onGone closes the pane
  // and finishes the worktree of a possibly live agent.
  assert.equal(__herdrApiTest__.isPaneGoneError('{"error":{"code":"server_not_running"}}', null), false);
});

it("backs off exponentially while herdr cannot be reached, and never reports the pane gone", async () => {
  const f = fixture();
  try {
    f.setMode("no-contact");
    const { delays, exits, gones } = await driveWatch(f, 8);
    assert.deepEqual(delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]);
    assert.equal(f.calls().length, 8, "every re-arm must actually invoke herdr");
    assert.equal(gones, 0, "a dead herdr server must never be read as a gone pane");
    assert.equal(exits, 0);
  } finally {
    f.close();
  }
});

it("keeps the flat 1 s re-arm when herdr answers with no match", async () => {
  const f = fixture();
  try {
    f.setMode("no-match");
    const { delays, gones } = await driveWatch(f, 4);
    assert.deepEqual(delays, [1000, 1000, 1000, 1000]);
    assert.equal(f.calls().length, 4);
    assert.equal(gones, 0);
  } finally {
    f.close();
  }
});

it("resets the backoff to 1 s after herdr is reachable again", async () => {
  const f = fixture();
  try {
    f.setMode("no-contact");
    const { delays } = await driveWatch(f, 5, (arm) => {
      // After three no-contact failures the server comes back, then dies again.
      if (arm === 3) f.setMode("no-match");
      if (arm === 4) f.setMode("no-contact");
    });
    // Without the reset the fourth and fifth entries would be 8000 and 16000.
    assert.deepEqual(delays, [1000, 2000, 4000, 1000, 1000]);
  } finally {
    f.close();
  }
});

it("still reports a genuinely gone pane immediately, without scheduling a retry", async () => {
  const f = fixture();
  const controller = new AbortController();
  const recorder = recordRetryDelays();
  let gones = 0;
  try {
    f.setMode("pane-gone");
    __herdrApiTest__.watchForSentinel(
      "w2:p2", "probe", controller.signal,
      () => {},
      () => { gones++; },
    );
    await waitUntil(() => gones === 1, "onGone after a pane_not_found failure");
    assert.equal(f.calls().length, 1);
    assert.equal(recorder.delays.length, 0, "a gone pane terminates the watch, it does not re-arm");
  } finally {
    controller.abort();
    recorder.restore();
    f.close();
  }
});

it("clears the pending backoff timer on abort, so no re-arm fires or forks mid-delay", async () => {
  const f = fixture();
  const controller = new AbortController();
  const recorder = recordRetryDelays();
  try {
    f.setMode("no-contact");
    __herdrApiTest__.watchForSentinel(
      "w2:p2", "probe", controller.signal,
      () => {},
      () => {},
    );
    // Walk the schedule to its cap: seven no-contact arms leave the seventh
    // re-arm pending at 60000 ms. Aborting inside that window is the common
    // production case now that backoff widened it from 1 s to 60 s (every
    // pollForExit timeout on a down server hits it).
    for (let arm = 1; arm <= 7; arm++) {
      await waitUntil(() => recorder.delays.length >= arm, `re-arm ${arm} to be scheduled`);
      if (arm < 7) mock.timers.tick(recorder.delays[arm - 1]);
    }
    assert.equal(recorder.delays[6], 60000, "the pending re-arm must sit at the capped delay");
    controller.abort();
    // If abort cleared the timer, advancing the full delay fires nothing.
    mock.timers.tick(60_000);
    assert.equal(f.calls().length, 7, "a cleared re-arm must not fork herdr again");
    assert.equal(recorder.fired, 6, "the pending timer must never fire after abort");
    mock.timers.tick(120_000);
    assert.equal(f.calls().length, 7, "nothing may re-arm later either");
  } finally {
    controller.abort();
    recorder.restore();
    f.close();
  }
});
