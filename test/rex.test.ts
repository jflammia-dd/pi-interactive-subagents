import "./isolate-agent-dir.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { __rexTest__, blockExists, createSurface, closeSurface, pollForExit } from "../pi-extension/subagents/rex.ts";
import { __muxTest__ } from "../pi-extension/subagents/mux.ts";
import { makeFakeRex } from "./fake-rex.ts";
import { isValidMuxPaneId, readHumanWait, writeHumanWaitOwner, readHumanWaitOwner } from "../pi-extension/subagents/human-wait.ts";

const { isBusyRexProcess, matchSentinel, parseRunOutput } = __rexTest__;
const { muxHostKind, muxPaneId, muxSessionId } = __muxTest__;

// ── rex run output parsing ──

it("parses a rex run creation result into the block id", () => {
  const out = JSON.stringify({
    window_id: "window:01a27513-41d3-71f4-8109-69b06b5fe7ce",
    block_ids: ["block:01a27513-41b1-7ad1-af5f-6262e381cb3b"],
    revision: 74,
  });
  assert.equal(parseRunOutput(out), "block:01a27513-41b1-7ad1-af5f-6262e381cb3b");
});

it("rejects rex run output without a usable block id", () => {
  assert.throws(() => parseRunOutput(JSON.stringify({ block_ids: [] })), /Unexpected rex run output/);
  assert.throws(() => parseRunOutput(JSON.stringify({ block_ids: [""] })), /Unexpected rex run output/);
  assert.throws(() => parseRunOutput(JSON.stringify({})), /Unexpected rex run output/);
  assert.throws(() => parseRunOutput("not json"), /Unexpected rex run output/);
});

// ── busy predicate (ground truth from live probes, 2026-12-14) ──

it("an idle shell block is not busy: foreground pid equals child pid", () => {
  const idle = { last_exit: null, child: { pid: 33388 }, foreground: { pid: 33388 } };
  assert.equal(isBusyRexProcess(idle), false);
});

it("a running command is busy: foreground pid differs from child pid", () => {
  const busy = { last_exit: null, child: { pid: 33388 }, foreground: { pid: 34149, name: "sleep" } };
  assert.equal(isBusyRexProcess(busy), true);
});

it("an unreadable process reply fails open (not busy)", () => {
  assert.equal(isBusyRexProcess(null), false);
  assert.equal(isBusyRexProcess({}), false);
  assert.equal(isBusyRexProcess({ child: { pid: 1 } }), false);
  assert.equal(isBusyRexProcess({ foreground: { pid: 2 } }), false);
  assert.equal(isBusyRexProcess({ child: { pid: "x" }, foreground: { pid: "y" } }), false);
});

// ── sentinel matching over captured screen text ──

it("finds the exit code in the last sentinel on screen", () => {
  const screen = [
    "➜  Datadog pi --session /tmp/s.json",
    "… subagent output …",
    "__SUBAGENT_DONE_abc123_0__",
    "➜  Datadog",
  ].join("\n");
  assert.deepEqual(matchSentinel(screen, "abc123"), { exitCode: 0 });
});

it("takes the LAST sentinel when a pane was reused", () => {
  const screen = "__SUBAGENT_DONE_abc123_1__\n__SUBAGENT_DONE_abc123_0__";
  assert.deepEqual(matchSentinel(screen, "abc123"), { exitCode: 0 });
});

it("no sentinel on screen answers null", () => {
  assert.equal(matchSentinel("plain output\nno sentinel", "abc123"), null);
  // A different run's sentinel must not match: the id keys the pattern.
  assert.equal(matchSentinel("__SUBAGENT_DONE_other_0__", "abc123"), null);
});

// ── pane id validation across hosts ──

it("accepts herdr and rex pane ids, rejects everything else", () => {
  assert.equal(isValidMuxPaneId("w3:p2"), true);
  assert.equal(isValidMuxPaneId("block:01a27513-41b1-7ad1-af5f-6262e381cb3b"), true);
  assert.equal(isValidMuxPaneId("block:short"), false);
  assert.equal(isValidMuxPaneId("w3"), false);
  assert.equal(isValidMuxPaneId(""), false);
  assert.equal(isValidMuxPaneId("window:01a27513-41d3"), false);
});

// ── mux dispatcher host detection and env helpers ──

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) saved[key] = process.env[key];
  for (const key of Object.keys(vars)) {
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    fn();
  } finally {
    for (const key of Object.keys(saved)) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

it("a rex-hosted process (REX_BLOCK, no HERDR_ENV) dispatches to rex", () => {
  withEnv({ REX_BLOCK: "block:01a27513-41b1-7ad1-af5f-6262e381cb3b", HERDR_ENV: undefined }, () => {
    assert.equal(muxHostKind(), "rex");
    assert.equal(muxPaneId(), "block:01a27513-41b1-7ad1-af5f-6262e381cb3b");
  });
});

it("a herdr-hosted process keeps herdr priority even if REX_BLOCK leaks in", () => {
  withEnv(
    {
      HERDR_ENV: "1",
      HERDR_PANE_ID: "w1:p1",
      REX_BLOCK: "block:01a27513-41b1-7ad1-af5f-6262e381cb3b",
    },
    () => {
      assert.equal(muxHostKind(), "herdr");
      assert.equal(muxPaneId(), "w1:p1");
    },
  );
});

it("muxSessionId falls back through HERDR_SESSION to REX_SERVER", () => {
  withEnv({ HERDR_SESSION: undefined, REX_SERVER: "unix:///x/rex/server.sock" }, () => {
    assert.equal(muxSessionId(), "unix:///x/rex/server.sock");
  });
  withEnv({ HERDR_SESSION: "s1", REX_SERVER: "unix:///x/rex/server.sock" }, () => {
    assert.equal(muxSessionId(), "s1");
  });
  withEnv({ HERDR_SESSION: undefined, REX_SERVER: undefined }, () => {
    assert.equal(muxSessionId(), "");
  });
});

// ── best-fit split placement (injectable CLI; never runs the real binary) ──

const {
  parseBlockSize,
  chooseRexSplit,
  setRexCli,
  resetRexCli,
  resetOwnedBlocks,
} = __rexTest__ as any;

it("exposes an injectable rex CLI and pure best-fit helpers for tests", () => {
  assert.equal(typeof setRexCli, "function", "rexCli must be injectable so tests never run the real binary");
  assert.equal(typeof resetRexCli, "function");
  assert.equal(typeof resetOwnedBlocks, "function");
  assert.equal(typeof parseBlockSize, "function");
  assert.equal(typeof chooseRexSplit, "function");
});

/** Install a recording stub for the rex CLI. `size` may throw or return
 * malformed output to simulate a closed or unreadable block; `run` may
 * throw to simulate a failed spawn (runIndex counts run calls from 1). */
function installRexStub(opts: {
  size?: (block: string) => string;
  run?: (args: string[], runIndex: number) => string;
}): { calls: string[][]; timeouts: (number | undefined)[]; runCalls: string[][] } {
  const calls: string[][] = [];
  const timeouts: (number | undefined)[] = [];
  let runCount = 0;
  setRexCli((args: string[], timeout?: number) => {
    calls.push(args);
    timeouts.push(timeout);
    if (args[0] === "block" && args[1] === "call" && args[4] === "size") {
      return opts.size
        ? opts.size(args[3])
        : JSON.stringify({ columns: 100, rows: 50, cell_width_px: 10, cell_height_px: 20 });
    }
    if (args[0] === "block" && args[1] === "close") return "";
    if (args[0] === "block" && args[1] === "ls") return JSON.stringify({ blocks: [] });
    if (args[0] === "run") {
      runCount += 1;
      if (opts.run) return opts.run(args, runCount);
      return JSON.stringify({ window_id: "window:w1", block_ids: [`block:new${runCount}`] });
    }
    throw new Error(`unexpected rex call in test: rex ${args.join(" ")}`);
  });
  return {
    calls,
    timeouts,
    get runCalls() {
      return calls.filter((c) => c[0] === "run");
    },
  };
}

/** The `rex block call -b B size` calls a stub recorded, args only. */
function sizeProbeCalls(stub: { calls: string[][] }): string[][] {
  return stub.calls.filter((c) => c[0] === "block" && c[1] === "call" && c[4] === "size");
}

function flagValue(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

/** Value of a `--flag=value` token (rex spellings like `--split=right`). */
function flagEqualsValue(args: string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  const token = args.find((a) => a.startsWith(prefix));
  return token ? token.slice(prefix.length) : undefined;
}

const MY_BLOCK = "block:01a27f73-65db-7e34-807f-6008ad8518a3";

function sizeJson(columns: number, rows: number, cellWidthPx = 10, cellHeightPx = 10): string {
  // Extra fields mirror the real reply (live probe 2026-12-16: owner, desired).
  return JSON.stringify({
    columns,
    rows,
    cell_width_px: cellWidthPx,
    cell_height_px: cellHeightPx,
    owner: "client:probe",
    desired: [],
  });
}

it("parseBlockSize reads the real size reply shape into pixel dimensions", () => {
  // Ground truth from `rex block call -b $REX_BLOCK size` (2026-12-16).
  const live = '{"columns":199,"rows":53,"cell_width_px":22,"cell_height_px":48,"owner":"c","desired":[]}';
  assert.deepEqual(parseBlockSize(live), { widthPx: 199 * 22, heightPx: 53 * 48 });
  assert.deepEqual(parseBlockSize(sizeJson(40, 100, 10, 10)), { widthPx: 400, heightPx: 1000 });
});

it("parseBlockSize rejects malformed size replies", () => {
  assert.equal(parseBlockSize("not json"), null);
  assert.equal(parseBlockSize("{}"), null);
  assert.equal(parseBlockSize(JSON.stringify({ columns: 10, rows: 5 })), null);
  assert.equal(parseBlockSize(JSON.stringify({ columns: "x", rows: 5, cell_width_px: 1, cell_height_px: 1 })), null);
});

it("chooseRexSplit anchors on the largest pixel area and cuts across the long axis", () => {
  const small = { block: "block:small", widthPx: 100, heightPx: 50 };
  const large = { block: "block:large", widthPx: 400, heightPx: 800 };
  assert.deepEqual(chooseRexSplit([small, large]), { anchor: "block:large", direction: "below" });
  assert.deepEqual(chooseRexSplit([large, small]), { anchor: "block:large", direction: "below" });
  // Wide (width >= height) cuts right; tall cuts below.
  assert.deepEqual(chooseRexSplit([{ block: "b", widthPx: 800, heightPx: 400 }]), {
    anchor: "b",
    direction: "right",
  });
  assert.deepEqual(chooseRexSplit([{ block: "b", widthPx: 400, heightPx: 400 }]), {
    anchor: "b",
    direction: "right",
  });
  assert.equal(chooseRexSplit([]), null);
});

it("a wide anchor splits right beside the pi block", () => {
  resetOwnedBlocks();
  const stub = installRexStub({ size: () => sizeJson(199, 53, 22, 48) } as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1");
    });
    assert.equal(stub.runCalls.length, 1);
    const args = stub.runCalls[0];
    assert.equal(flagEqualsValue(args, "--split"), "right", `run args: ${args.join(" ")}`);
    assert.equal(flagValue(args, "-b"), MY_BLOCK);
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("a tall anchor splits below the pi block", () => {
  resetOwnedBlocks();
  const stub = installRexStub({ size: () => sizeJson(40, 100, 10, 10) } as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1");
    });
    assert.equal(flagEqualsValue(stub.runCalls[0], "--split"), "below", `run args: ${stub.runCalls[0].join(" ")}`);
    assert.equal(flagValue(stub.runCalls[0], "-b"), MY_BLOCK);
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("anchors on the largest of several candidates, including blocks this process created", () => {
  resetOwnedBlocks();
  const sizes = new Map<string, string>([
    [MY_BLOCK, sizeJson(100, 50, 10, 10)], // 1000 x 500 px
    ["block:new1", sizeJson(199, 53, 22, 48)], // 4378 x 2544 px: the largest
  ]);
  const stub = installRexStub({ size: (b) => sizes.get(b) ?? sizeJson(10, 10) } as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1"); // creates block:new1, tracked as owned
      createSurface("scout-2"); // must anchor on block:new1
    });
    assert.equal(stub.runCalls.length, 2);
    assert.equal(flagValue(stub.runCalls[0], "-b"), MY_BLOCK, "first spawn anchors on the pi block");
    assert.equal(flagValue(stub.runCalls[1], "-b"), "block:new1", "second spawn anchors on the larger owned block");
    assert.equal(flagEqualsValue(stub.runCalls[1], "--split"), "right", "the large block is wide");
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("skips a candidate whose size call fails and uses the readable one", () => {
  resetOwnedBlocks();
  const stub = installRexStub({
    size: (b) => {
      if (b === MY_BLOCK) throw new Error("block closed");
      return sizeJson(199, 53, 22, 48);
    },
  } as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1"); // creates block:new1
      createSurface("scout-2"); // pi block unreadable: must anchor on block:new1
    });
    assert.equal(flagValue(stub.runCalls[1], "-b"), "block:new1");
    assert.equal(flagEqualsValue(stub.runCalls[1], "--split"), "right");
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("falls back to today's behavior when no candidate size can be read", () => {
  resetOwnedBlocks();
  const stub = installRexStub({
    size: () => {
      throw new Error("rex block call size failed");
    },
  } as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1");
      createSurface("scout-2");
    });
    // Both spawns: exactly the old fixed command line.
    for (const args of stub.runCalls) {
      assert.equal(flagEqualsValue(args, "--split"), "right", `run args: ${args.join(" ")}`);
      assert.equal(flagValue(args, "-b"), MY_BLOCK);
    }
    assert.equal(stub.runCalls.length, 2);
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("tab placement is unchanged: new window, no split flag, no anchor, no size probes", () => {
  resetOwnedBlocks();
  const stub = installRexStub({} as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1", "tab");
    });
    assert.equal(stub.runCalls.length, 1);
    const args = stub.runCalls[0];
    assert.equal(args.some((a) => a.startsWith("--split")), false, `run args: ${args.join(" ")}`);
    assert.equal(args.some((_, i) => args[i] === "-b"), false, `run args: ${args.join(" ")}`);
    assert.equal(
      stub.calls.some((c) => c[0] === "block" && c[1] === "call" && c[4] === "size"),
      false,
      "tab placement must not probe block sizes",
    );
    assert.deepEqual(args.slice(0, 5), ["run", "--label", "scout-1", "--focus=false", "--json"]);
    assert.equal(args[args.length - 2], "--");
    assert.equal(args[args.length - 1], "zsh");
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("closeSurface stops tracking the block, so later spawns do not probe it", async () => {
  resetOwnedBlocks();
  const stub = installRexStub({} as any);
  const saved = process.env.REX_BLOCK;
  process.env.REX_BLOCK = MY_BLOCK;
  try {
    const created = createSurface("scout-1"); // block:new1
    await closeSurface(created);
    createSurface("scout-2");
    const probed = stub.calls.filter((c) => c[0] === "block" && c[1] === "call" && c[4] === "size");
    assert.equal(
      probed.some((c) => c[3] === "block:new1"),
      false,
      "a closed block must not be probed again",
    );
    assert.equal(flagValue(stub.runCalls[1], "-b"), MY_BLOCK);
  } finally {
    if (saved === undefined) delete process.env.REX_BLOCK;
    else process.env.REX_BLOCK = saved;
    resetRexCli();
    resetOwnedBlocks();
  }
});

// ── closeSurface: explicit `rex block close` with verification ──
//
// 2026-12-16: a finished subagent's block survived because closeSurface only
// TYPED `exit` into it and never checked the result. The fake below ignores
// typed input, so only an explicit `block close` removes a block.

const CLOSE_BLOCK = "block:01a28000-0000-7000-8000-000000000001";

/** Run fn with the fake installed, fast close timing and console.error captured. */
async function withFakeClose(
  fake: ReturnType<typeof makeFakeRex>,
  fn: (errors: string[]) => Promise<void>,
): Promise<void> {
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  setRexCli(fake.cli);
  // Optional so the red run on the pre-fix module fails on the assertions,
  // not on a missing test hook.
  (__rexTest__ as any).setCloseTiming?.({ verifyMs: 60, pollMs: 5 });
  try {
    await fn(errors);
  } finally {
    console.error = origError;
    resetRexCli();
    (__rexTest__ as any).resetCloseTiming?.();
  }
}

it("closeSurface issues `rex block close` and verifies the block is gone", async () => {
  const fake = makeFakeRex([{ id: CLOSE_BLOCK }]);
  await withFakeClose(fake, async (errors) => {
    const result: any = await closeSurface(CLOSE_BLOCK);
    assert.equal(fake.listed(CLOSE_BLOCK), false, "block must not be listed after closeSurface");
    assert.deepEqual(fake.closeCalls(CLOSE_BLOCK)[0], ["block", "close", CLOSE_BLOCK]);
    assert.ok(
      fake.calls.some((c) => c[0] === "block" && c[1] === "ls"),
      "closeSurface must poll `rex block ls` to verify the close",
    );
    assert.equal(result?.closed, true);
    assert.equal(result?.attempts, 1);
    assert.deepEqual(errors, []);
    assert.equal(
      fake.calls.some((c) => c[1] === "send" && c.includes("exit")),
      false,
      "typing `exit` would land as a prompt in a pane still running pi",
    );
  });
});

// Root cause regression (2026-12-16): on an error run the child pi writes
// `${sessionFile}.exit` (subagent-done.ts) before it shuts down, and
// pollForExit's fast path returns on that sidecar immediately, so the close
// raced a still-running pi. The block below models that moment: its
// foreground is pi (busy) and the fake consumes typed input with no effect.
// HEAD's closeSurface only typed ctrl+c and `exit`, so the block stayed
// listed; only an explicit `block close` removes it.

it("closeSurface closes a block whose foreground is still busy pi, where typed input is consumed", async () => {
  const fake = makeFakeRex([
    { id: CLOSE_BLOCK, childPid: 500, childName: "zsh", fgPid: 501, fgName: "pi" },
  ]);
  await withFakeClose(fake, async (errors) => {
    const result: any = await closeSurface(CLOSE_BLOCK);
    assert.equal(
      fake.listed(CLOSE_BLOCK),
      false,
      "the block must be closed even while pi is still its foreground",
    );
    assert.deepEqual(fake.closeCalls(CLOSE_BLOCK)[0], ["block", "close", CLOSE_BLOCK]);
    assert.ok(
      fake.calls.some((c) => c[0] === "block" && c[1] === "ls"),
      "the close must be verified against `rex block ls`",
    );
    assert.equal(result?.closed, true);
    assert.equal(result?.attempts, 1);
    assert.deepEqual(errors, []);
  });
});

it("closeSurface retries once when the first close leaves the block listed", async () => {
  const fake = makeFakeRex([{ id: CLOSE_BLOCK, ignoreCloses: 1 }]);
  await withFakeClose(fake, async (errors) => {
    const result: any = await closeSurface(CLOSE_BLOCK);
    assert.equal(fake.closeCalls(CLOSE_BLOCK).length, 2, "exactly one retry");
    assert.equal(fake.listed(CLOSE_BLOCK), false);
    assert.equal(result?.closed, true);
    assert.equal(result?.attempts, 2);
    assert.deepEqual(errors, []);
  });
});

it("closeSurface logs one error and returns a failure when both closes leave the block", async () => {
  const fake = makeFakeRex([{ id: CLOSE_BLOCK, ignoreCloses: 99 }]);
  await withFakeClose(fake, async (errors) => {
    const result: any = await closeSurface(CLOSE_BLOCK);
    assert.equal(fake.closeCalls(CLOSE_BLOCK).length, 2, "one close plus one retry, no more");
    assert.equal(fake.listed(CLOSE_BLOCK), true);
    assert.equal(result?.closed, false);
    assert.equal(result?.attempts, 2);
    assert.match(String(result?.error), /still listed/);
    assert.equal(errors.length, 1, `expected one console.error line, got: ${JSON.stringify(errors)}`);
    assert.ok(errors[0].includes(CLOSE_BLOCK), "the error line names the block");
  });
});

it("closeSurface on an already-gone block succeeds without logging", async () => {
  const fake = makeFakeRex([]);
  await withFakeClose(fake, async (errors) => {
    const result: any = await closeSurface(CLOSE_BLOCK);
    assert.equal(result?.closed, true);
    assert.equal(result?.attempts, 1);
    assert.deepEqual(errors, []);
  });
});

it("closeSurface reports an unverifiable close as unconfirmed, not as still listed", async () => {
  const fake = makeFakeRex([{ id: CLOSE_BLOCK, ignoreCloses: 99 }]);
  fake.setLsFails(true);
  await withFakeClose(fake, async (errors) => {
    const result: any = await closeSurface(CLOSE_BLOCK);
    assert.equal(result?.closed, false);
    assert.match(String(result?.error), /could not confirm/);
    assert.doesNotMatch(String(result?.error), /still listed/);
    assert.equal(errors.length, 1);
    assert.ok(errors[0].includes(CLOSE_BLOCK));
  });
});

it("blockExists keeps failing toward gone when `rex block ls` errors", () => {
  const fake = makeFakeRex([{ id: CLOSE_BLOCK }]);
  setRexCli(fake.cli);
  try {
    assert.equal(blockExists(CLOSE_BLOCK), true);
    fake.setLsFails(true);
    assert.equal(blockExists(CLOSE_BLOCK), false);
  } finally {
    resetRexCli();
  }
});

it("size probes carry a short 2s timeout so a hung rex server cannot freeze spawns", () => {
  resetOwnedBlocks();
  const stub = installRexStub({} as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1");
      createSurface("scout-2"); // two candidates probed
    });
    const probes = stub.calls
      .map((c, i) => (c[0] === "block" && c[1] === "call" && c[4] === "size" ? i : -1))
      .filter((i) => i >= 0);
    assert.ok(probes.length >= 2, "each spawn must probe every candidate");
    for (const i of probes) {
      assert.equal(
        stub.timeouts[i],
        2_000,
        `size probe must carry the 2s timeout: rex ${stub.calls[i].join(" ")}`,
      );
    }
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("an area tie anchors on an owned block so the pi pane is split last", () => {
  resetOwnedBlocks();
  const sizes = new Map<string, string>([
    [MY_BLOCK, sizeJson(100, 50, 10, 10)], // 1000 x 500 px
    ["block:new1", sizeJson(100, 50, 10, 10)], // same area: the tie
  ]);
  const stub = installRexStub({ size: (b) => sizes.get(b) ?? sizeJson(10, 10) } as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1"); // creates block:new1 with the same area
      createSurface("scout-2"); // tie: must split the owned block
    });
    assert.equal(
      flagValue(stub.runCalls[1], "-b"),
      "block:new1",
      "a tie must anchor on the owned block, not the pane the user types in",
    );
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("a dead owned block is probed once, not again on later spawns", () => {
  resetOwnedBlocks();
  const stub = installRexStub({
    size: (b) => {
      if (b === "block:new1") throw new Error("block closed");
      return sizeJson(199, 53, 22, 48);
    },
  } as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1"); // creates block:new1
      createSurface("scout-2"); // probes block:new1 once: it throws
      createSurface("scout-3"); // must not probe block:new1 again
    });
    assert.equal(
      sizeProbeCalls(stub).filter((c) => c[3] === "block:new1").length,
      1,
      "a dead block must be probed exactly once, then pruned from tracking",
    );
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("retries once with the fixed fallback command line when the best-fit run fails", () => {
  resetOwnedBlocks();
  const sizes = new Map<string, string>([
    [MY_BLOCK, sizeJson(100, 50, 10, 10)], // 1000 x 500 px
    ["block:new1", sizeJson(199, 53, 22, 48)], // 4378 x 2544 px: the largest
  ]);
  const stub = installRexStub({
    size: (b) => sizes.get(b) ?? sizeJson(10, 10),
    run: (_args, runIndex) => {
      if (runIndex === 2) throw new Error("anchor closed between probe and run");
      return JSON.stringify({ window_id: "window:w1", block_ids: [`block:new${runIndex}`] });
    },
  } as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1"); // best-fit on MY_BLOCK: creates block:new1
      const block = createSurface("scout-2"); // best-fit on block:new1 fails
      assert.equal(block, "block:new3", "the retry run must supply the block");
    });
    assert.equal(stub.runCalls.length, 3, "two spawns plus exactly one retry");
    assert.equal(flagValue(stub.runCalls[1], "-b"), "block:new1", "the failed run was the best-fit one");
    assert.deepEqual(
      stub.runCalls[2],
      ["run", "--label", "scout-2", "--focus=false", "--json", "--split=right", "-b", MY_BLOCK, "--", "zsh"],
      "the retry must be the exact fixed fallback command line",
    );
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("propagates the error when the fallback run also fails", () => {
  resetOwnedBlocks();
  const stub = installRexStub({
    size: () => sizeJson(199, 53, 22, 48),
    run: () => {
      throw new Error("rex run failed");
    },
  } as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      assert.throws(() => createSurface("scout-1"), /rex run failed/);
    });
    assert.equal(
      stub.runCalls.length,
      2,
      "one best-fit attempt plus one fallback retry, then the error propagates",
    );
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

it("skips a candidate whose size output is malformed and anchors on the readable one", () => {
  resetOwnedBlocks();
  const sizes = new Map<string, string>([
    [MY_BLOCK, sizeJson(199, 53, 22, 48)], // readable: must anchor here
    ["block:new1", "not json"], // malformed: skipped, never re-probed
  ]);
  const stub = installRexStub({ size: (b) => sizes.get(b) ?? sizeJson(10, 10) } as any);
  try {
    withEnv({ REX_BLOCK: MY_BLOCK }, () => {
      createSurface("scout-1"); // creates block:new1
      createSurface("scout-2"); // block:new1 malformed: anchor on MY_BLOCK
      createSurface("scout-3"); // block:new1 pruned: not probed again
    });
    assert.equal(flagValue(stub.runCalls[1], "-b"), MY_BLOCK, "the malformed candidate must be skipped");
    assert.equal(
      sizeProbeCalls(stub).filter((c) => c[3] === "block:new1").length,
      1,
      "a malformed owned block must be probed once, then pruned",
    );
  } finally {
    resetRexCli();
    resetOwnedBlocks();
  }
});

// ── human-wait sidecars under a rex host ──

it("a rex child's wait sidecar validates in a rex-hosted parent", () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-wait-"));
  const activityFile = join(dir, "abc123.json");
  const session = "unix:///Users/x/rex/server.sock";
  const pane = "block:01a27513-41b1-7ad1-af5f-6262e381cb3b";
  const startedAt = Date.now() - 1000;
  try {
    withEnv({ HERDR_SESSION: undefined, HERDR_ENV: undefined, REX_SERVER: session }, () => {
      writeHumanWaitOwner(activityFile, {
        version: 1, runningChildId: "abc123", startedAt,
        pane, name: "scout-1", herdrSession: session,
      });
      const owner = readHumanWaitOwner(activityFile, "abc123");
      assert.ok(owner);
      assert.equal(owner.pane, pane);

      writeFileSync(`${activityFile}.wait`, JSON.stringify({
        version: 1, runningChildId: "abc123", startedAt,
        pid: process.pid, pane, name: "scout-1",
        herdrSession: session, count: 1, updatedAt: Date.now(),
      }) + "\n");
      const wait = readHumanWait(activityFile, "abc123", startedAt, Date.now());
      assert.ok(wait, "the rex sidecar must validate in the rex parent");
      assert.equal(wait.pane, pane);
      assert.equal(wait.count, 1);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it("a sidecar from a different host session does not validate", () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-wait-"));
  const activityFile = join(dir, "abc123.json");
  const startedAt = Date.now() - 1000;
  try {
    withEnv({ HERDR_SESSION: undefined, REX_SERVER: "unix:///x/rex/server.sock" }, () => {
      writeFileSync(`${activityFile}.wait`, JSON.stringify({
        version: 1, runningChildId: "abc123", startedAt,
        pid: process.pid, pane: "block:01a27513-41b1-7ad1-af5f-6262e381cb3b",
        name: "scout-1", herdrSession: "unix:///OTHER/rex/server.sock",
        count: 1, updatedAt: Date.now(),
      }) + "\n");
      assert.equal(readHumanWait(activityFile, "abc123", startedAt, Date.now()), null);
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── pollForExit liveness watchdog ──
// A subagent whose pi is gone (the pane is back at an idle shell), whose
// session file has stopped changing and that left no exit sentinel, .exit
// sidecar or result file would otherwise hold its wait open until maxMs
// (6 hours by default, forever on the reconcile watch). The watchdog ends
// that wait with a synthetic error once the pane has been an idle shell for
// the grace period and the session file is at least as old.

const WD_BLOCK = "block:01a28100-0000-7000-8000-0000watchdog";

/** A fake rex whose `process` reply for WD_BLOCK follows `state.busy`. */
function watchdogRex(state: { busy: boolean; processCalls: number; reply?: () => string }) {
  const fake = makeFakeRex([{ id: WD_BLOCK, childPid: 500, childName: "zsh", screen: "pi output\n$" }]);
  setRexCli((args: string[], timeout?: number) => {
    if (args[0] === "block" && args[1] === "call" && args[4] === "process" && args[3] === WD_BLOCK) {
      state.processCalls++;
      if (state.reply) return state.reply();
      return JSON.stringify({
        last_exit: null,
        child: { pid: 500, name: "zsh" },
        foreground: state.busy ? { pid: 999, name: "pi" } : { pid: 500, name: "zsh" },
      });
    }
    return fake.cli(args, timeout);
  });
  return fake;
}

function oldSessionFile(dir: string, ageMs: number): string {
  const sessionFile = join(dir, "child.jsonl");
  writeFileSync(sessionFile, "{}\n");
  const t = (Date.now() - ageMs) / 1000;
  utimesSync(sessionFile, t, t);
  return sessionFile;
}

it("the watchdog grace period defaults to 10 minutes", () => {
  assert.equal(__rexTest__.DEFAULT_IDLE_GRACE_MS, 10 * 60 * 1000);
});

it("the watchdog message names durations in seconds under a minute and minutes above", () => {
  const { durationText } = __rexTest__ as any;
  assert.equal(durationText(40), "0 seconds");
  assert.equal(durationText(1_000), "1 second");
  assert.equal(durationText(45_000), "45 seconds");
  assert.equal(durationText(60_000), "1 minute");
  assert.equal(durationText(10 * 60_000 + 20_000), "10 minutes");
});

it("a pane busy at first and idle past the grace period ends the wait with a synthetic error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-watchdog-"));
  const state = { busy: true, processCalls: 0 };
  watchdogRex(state);
  try {
    const sessionFile = oldSessionFile(dir, 60 * 60 * 1000);
    let ticks = 0;
    const started = Date.now();
    const result = await pollForExit(WD_BLOCK, new AbortController().signal, {
      interval: 5,
      doneId: "wd1",
      sessionFile,
      maxMs: 20_000,
      idleGraceMs: 60,
      onTick() {
        // pi runs for a few ticks, then exits without echoing the sentinel.
        if (++ticks === 4) state.busy = false;
      },
    });
    assert.equal(result.reason, "error");
    assert.equal(result.exitCode, 1);
    assert.match(String(result.errorMessage), /Subagent finished without persisting a result/);
    assert.ok(ticks >= 4, "the pane was busy before it went idle");
    assert.ok(Date.now() - started < 5_000, "the wait ended long before maxMs");
  } finally {
    resetRexCli();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("a missing session file and an idle pane past the grace period also end the wait", async () => {
  // The launch command never ran: pi never started, so no session file.
  const dir = mkdtempSync(join(tmpdir(), "rex-watchdog-"));
  const state = { busy: false, processCalls: 0 };
  watchdogRex(state);
  try {
    const result = await pollForExit(WD_BLOCK, new AbortController().signal, {
      interval: 5, doneId: "wd2", sessionFile: join(dir, "never.jsonl"), maxMs: 20_000, idleGraceMs: 40,
    });
    assert.equal(result.reason, "error");
    assert.match(String(result.errorMessage), /without persisting a result/);
    assert.match(String(result.errorMessage), /no session file/);
  } finally {
    resetRexCli();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("an idle pane whose session file is still changing is not cut short", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-watchdog-"));
  const state = { busy: false, processCalls: 0 };
  watchdogRex(state);
  try {
    const sessionFile = oldSessionFile(dir, 60 * 60 * 1000);
    const result = await pollForExit(WD_BLOCK, new AbortController().signal, {
      interval: 5, doneId: "wd3", sessionFile, maxMs: 250, idleGraceMs: 40,
      onTick() {
        const now = Date.now() / 1000;
        utimesSync(sessionFile, now, now);
      },
    });
    assert.equal(result.reason, "timeout", "a fresh session file keeps the wait open");
  } finally {
    resetRexCli();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("an old session file and a pane idle for less than the grace period is not cut short", async () => {
  // A resumed run: the session file is hours old and the shell is briefly
  // idle before the typed pi command takes the foreground.
  const dir = mkdtempSync(join(tmpdir(), "rex-watchdog-"));
  const state = { busy: false, processCalls: 0 };
  watchdogRex(state);
  try {
    const sessionFile = oldSessionFile(dir, 60 * 60 * 1000);
    let ticks = 0;
    const result = await pollForExit(WD_BLOCK, new AbortController().signal, {
      interval: 5, doneId: "wd4", sessionFile, maxMs: 300, idleGraceMs: 150,
      onTick() {
        if (++ticks === 2) state.busy = true;
      },
    });
    assert.equal(result.reason, "timeout", "a brief idle shell before pi starts is not a finished run");
  } finally {
    resetRexCli();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("the idle clock restarts when the pane goes busy again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-watchdog-"));
  const state = { busy: false, processCalls: 0 };
  watchdogRex(state);
  try {
    const sessionFile = oldSessionFile(dir, 60 * 60 * 1000);
    let ticks = 0;
    // Idle, busy, idle, busy...: no single idle stretch reaches the grace.
    const result = await pollForExit(WD_BLOCK, new AbortController().signal, {
      interval: 5, doneId: "wd5", sessionFile, maxMs: 300, idleGraceMs: 100,
      onTick() {
        state.busy = ++ticks % 4 === 0;
      },
    });
    assert.equal(result.reason, "timeout");
  } finally {
    resetRexCli();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("a pane that stays busy is never cut short by the watchdog", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-watchdog-"));
  const state = { busy: true, processCalls: 0 };
  watchdogRex(state);
  try {
    const sessionFile = oldSessionFile(dir, 60 * 60 * 1000);
    const result = await pollForExit(WD_BLOCK, new AbortController().signal, {
      interval: 5, doneId: "wd6", sessionFile, maxMs: 200, idleGraceMs: 20,
    });
    assert.equal(result.reason, "timeout");
  } finally {
    resetRexCli();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("an unreadable or partial process reply never trips the watchdog (fails closed)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-watchdog-"));
  // No child name: isBusyRexProcess calls it idle, but the watchdog needs a
  // confirmed idle shell before it ends a wait.
  const state = {
    busy: false,
    processCalls: 0,
    reply: () => JSON.stringify({ last_exit: null, child: { pid: 500 }, foreground: { pid: 500 } }),
  };
  watchdogRex(state);
  try {
    const sessionFile = oldSessionFile(dir, 60 * 60 * 1000);
    const result = await pollForExit(WD_BLOCK, new AbortController().signal, {
      interval: 5, doneId: "wd7", sessionFile, maxMs: 200, idleGraceMs: 20,
    });
    assert.equal(result.reason, "timeout");
  } finally {
    resetRexCli();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("an exit sentinel on screen still wins over the watchdog", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-watchdog-"));
  const fake = makeFakeRex([
    { id: WD_BLOCK, childPid: 500, childName: "zsh", screen: "done\n__SUBAGENT_DONE_wd8_0__\n$" },
  ]);
  setRexCli(fake.cli);
  try {
    const sessionFile = oldSessionFile(dir, 60 * 60 * 1000);
    const result = await pollForExit(WD_BLOCK, new AbortController().signal, {
      interval: 5, doneId: "wd8", sessionFile, maxMs: 2_000, idleGraceMs: 0,
    });
    assert.deepEqual(result, { reason: "sentinel", exitCode: 0 });
  } finally {
    resetRexCli();
    rmSync(dir, { recursive: true, force: true });
  }
});

it("a result file that lands during the idle stretch wins over the watchdog", async () => {
  const dir = mkdtempSync(join(tmpdir(), "rex-watchdog-"));
  const state = { busy: false, processCalls: 0 };
  watchdogRex(state);
  try {
    const sessionFile = oldSessionFile(dir, 60 * 60 * 1000);
    const sentinelFile = join(dir, "claude.sentinel");
    let ticks = 0;
    const result = await pollForExit(WD_BLOCK, new AbortController().signal, {
      interval: 5, doneId: "wd9", sessionFile, sentinelFile, maxMs: 2_000, idleGraceMs: 40,
      onTick() {
        if (++ticks === 3) writeFileSync(sentinelFile, "final message");
      },
    });
    assert.deepEqual(result, { reason: "sentinel", exitCode: 0 });
  } finally {
    resetRexCli();
    rmSync(dir, { recursive: true, force: true });
  }
});
