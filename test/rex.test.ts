import "./isolate-agent-dir.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { __rexTest__ } from "../pi-extension/subagents/rex.ts";
import { __muxTest__ } from "../pi-extension/subagents/mux.ts";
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
