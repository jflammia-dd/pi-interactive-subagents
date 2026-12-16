import "./isolate-agent-dir.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { __rexTest__ } from "../pi-extension/subagents/rex.ts";
import { readNameRegistry, registerName } from "../pi-extension/subagents/session.ts";
import { makeFakeRex, type FakeBlock } from "./fake-rex.ts";

// The backstop sweep closes a leftover subagent block only when every gate
// holds. These tests drive it through the real mux and rex modules with the
// rex CLI stubbed, so the gates are exercised exactly as the extension uses
// them. The module is imported dynamically so a missing module fails each
// test on its own assertion instead of aborting the file.

const { setRexCli, resetRexCli } = __rexTest__ as any;

const SERVER = "unix:///tmp/fake-rex/server.sock";
const PI_BLOCK = "block:01a28000-0000-7000-8000-00000000self";

const B = {
  stale: "block:01a28000-0000-7000-8000-0000000stale",
  sentinel: "block:01a28000-0000-7000-8000-000sentinel",
  live: "block:01a28000-0000-7000-8000-00000000live",
  busy: "block:01a28000-0000-7000-8000-00000000busy",
  nodeChild: "block:01a28000-0000-7000-8000-00000000node",
  foreign: "block:01a28000-0000-7000-8000-0000foreign",
  otherServer: "block:01a28000-0000-7000-8000-00000server",
  noSession: "block:01a28000-0000-7000-8000-0000nosessn",
  keepOpen: "block:01a28000-0000-7000-8000-0000keepopn",
  gone: "block:01a28000-0000-7000-8000-00000000gone",
};

async function loadSweep(): Promise<any> {
  return import("../pi-extension/subagents/pane-sweep.ts");
}

function withRexEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = { REX_BLOCK: process.env.REX_BLOCK, REX_SERVER: process.env.REX_SERVER };
  process.env.REX_BLOCK = PI_BLOCK;
  process.env.REX_SERVER = SERVER;
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return fn().finally(restore);
}

interface Fixture {
  dir: string;
  fake: ReturnType<typeof makeFakeRex>;
  sessionFile: (name: string) => string;
}

function setup(blocks: FakeBlock[]): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "pane-sweep-"));
  const fake = makeFakeRex(blocks);
  setRexCli(fake.cli);
  (__rexTest__ as any).setCloseTiming?.({ verifyMs: 60, pollMs: 5 });
  return { dir, fake, sessionFile: (name) => join(dir, `${name}.jsonl`) };
}

function teardown(f: Fixture): void {
  resetRexCli();
  (__rexTest__ as any).resetCloseTiming?.();
  rmSync(f.dir, { recursive: true, force: true });
}

function register(
  f: Fixture,
  name: string,
  surface: string,
  opts: { session?: boolean; server?: string; keepOpen?: boolean } = {},
): void {
  const sessionFile = f.sessionFile(name);
  if (opts.session !== false) writeFileSync(sessionFile, "{}\n");
  registerName(f.dir, name, {
    sessionFile,
    sessionId: null,
    surface,
    herdrSession: opts.server ?? SERVER,
    ...(opts.keepOpen ? { keepOpen: true } : {}),
  } as any);
}

const SHELL = { childPid: 500, childName: "zsh" };
const FINISHED_SCREEN = "subagent output\n__SUBAGENT_DONE_run1_0__\n\u279c  Datadog";

it("captures and closes a stale finished idle block from this session's registry", async () => {
  const f = setup([{ id: B.stale, ...SHELL, screen: FINISHED_SCREEN }]);
  try {
    await withRexEnv(async () => {
      register(f, "tb-plans", B.stale);
      const { sweepStalePanes } = await loadSweep();
      const report = await sweepStalePanes({ artifactDir: f.dir, isRunningSurface: () => false });
      assert.equal(f.fake.listed(B.stale), false, "the stale block must be closed");
      assert.deepEqual(f.fake.closeCalls(B.stale)[0], ["block", "close", B.stale]);
      const capture = join(f.dir, "pane-captures", "tb-plans.txt");
      assert.ok(existsSync(capture), "the screen must be saved before closing");
      assert.match(readFileSync(capture, "utf8"), /__SUBAGENT_DONE_run1_0__/);
      assert.deepEqual(report.closed.map((c: any) => c.name), ["tb-plans"]);
      const captureIdx = f.fake.calls.findIndex((c) => c[0] === "capture" && c[2] === B.stale);
      const closeIdx = f.fake.calls.findIndex((c) => c[1] === "close" && c[2] === B.stale);
      assert.ok(captureIdx >= 0 && captureIdx < closeIdx, "capture happens before close");
    });
  } finally {
    teardown(f);
  }
});

it("closes a finished block without a session file when this run's sentinel is on screen", async () => {
  const f = setup([{ id: B.sentinel, ...SHELL, screen: FINISHED_SCREEN }]);
  try {
    await withRexEnv(async () => {
      register(f, "claude-run", B.sentinel, { session: false });
      const { sweepStalePanes } = await loadSweep();
      await sweepStalePanes({
        artifactDir: f.dir,
        isRunningSurface: () => false,
        lastRunIdFor: (s: string) => (s === B.sentinel ? "run1" : undefined),
      });
      assert.equal(f.fake.listed(B.sentinel), false);
    });
  } finally {
    teardown(f);
  }
});

it("leaves running, non-shell, own, foreign, other-server, unfinished and kept-open blocks alone", async () => {
  const f = setup([
    { id: B.live, ...SHELL, screen: FINISHED_SCREEN },
    // pi still running in the block: the foreground is not the shell.
    { id: B.busy, childPid: 600, childName: "zsh", fgPid: 601, fgName: "node" },
    // Idle by pid, but the block's child process is not a shell.
    { id: B.nodeChild, childPid: 700, childName: "node" },
    { id: PI_BLOCK, ...SHELL },
    { id: B.foreign, ...SHELL, screen: FINISHED_SCREEN },
    { id: B.otherServer, ...SHELL, screen: FINISHED_SCREEN },
    { id: B.noSession, ...SHELL, screen: "no sentinel here" },
    { id: B.keepOpen, ...SHELL, screen: FINISHED_SCREEN },
  ]);
  try {
    await withRexEnv(async () => {
      register(f, "live", B.live);
      register(f, "busy", B.busy);
      register(f, "node-child", B.nodeChild);
      register(f, "self", PI_BLOCK);
      register(f, "elsewhere", B.otherServer, { server: "unix:///OTHER/rex/server.sock" });
      register(f, "unfinished", B.noSession, { session: false });
      register(f, "timed-out", B.keepOpen, { keepOpen: true });
      register(f, "gone", B.gone);
      const { sweepStalePanes } = await loadSweep();
      const report = await sweepStalePanes({
        artifactDir: f.dir,
        isRunningSurface: (s: string) => s === B.live,
      });
      for (const id of [B.live, B.busy, B.nodeChild, PI_BLOCK, B.foreign, B.otherServer, B.noSession, B.keepOpen]) {
        assert.equal(f.fake.listed(id), true, `${id} must stay open`);
      }
      assert.deepEqual(f.fake.closeCalls(), [], "no block close may be issued");
      assert.equal(
        f.fake.calls.some((c) => c.includes(B.foreign)),
        false,
        "a block outside this session's registry is never touched",
      );
      assert.equal(
        f.fake.calls.some((c) => c[0] === "capture"),
        false,
        "nothing is captured when nothing is closed",
      );
      assert.deepEqual(report.closed, []);
      const reasons = Object.fromEntries(report.skipped.map((s: any) => [s.name, s.reason]));
      assert.equal(reasons.live, "running");
      assert.equal(reasons.busy, "not-idle-shell");
      assert.equal(reasons["node-child"], "not-idle-shell");
      assert.equal(reasons.self, "own-pane");
      assert.equal(reasons.elsewhere, "other-host-session");
      assert.equal(reasons.unfinished, "not-finished");
      assert.equal(reasons["timed-out"], "kept-open");
      assert.equal(reasons.gone, "not-listed");
    });
  } finally {
    teardown(f);
  }
});

it("closes nothing when the block list cannot be read", async () => {
  const f = setup([{ id: B.stale, ...SHELL, screen: FINISHED_SCREEN }]);
  f.fake.setLsFails(true);
  try {
    await withRexEnv(async () => {
      register(f, "tb-plans", B.stale);
      const { sweepStalePanes } = await loadSweep();
      const report = await sweepStalePanes({ artifactDir: f.dir, isRunningSurface: () => false });
      assert.equal(f.fake.listed(B.stale), true);
      assert.deepEqual(f.fake.closeCalls(), []);
      assert.deepEqual(report.closed, []);
    });
  } finally {
    teardown(f);
  }
});

it("does not close a block whose screen cannot be captured", async () => {
  const f = setup([{ id: B.stale, ...SHELL, screen: FINISHED_SCREEN }]);
  const cli = f.fake.cli;
  setRexCli((args: string[], timeout?: number) => {
    if (args[0] === "capture") throw new Error("capture failed");
    return cli(args, timeout);
  });
  try {
    await withRexEnv(async () => {
      register(f, "tb-plans", B.stale);
      const { sweepStalePanes } = await loadSweep();
      const report = await sweepStalePanes({ artifactDir: f.dir, isRunningSurface: () => false });
      assert.equal(f.fake.listed(B.stale), true);
      assert.equal(report.failed[0]?.name, "tb-plans");
    });
  } finally {
    teardown(f);
  }
});

it("logs one line for an unreadable block list, not one per registry entry", async () => {
  const f = setup([{ id: B.stale, ...SHELL, screen: FINISHED_SCREEN }]);
  f.fake.setLsFails(true);
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    await withRexEnv(async () => {
      register(f, "one", B.stale);
      register(f, "two", B.sentinel);
      register(f, "three", B.live);
      const { schedulePaneSweep } = await loadSweep();
      const report = await schedulePaneSweep({ artifactDir: f.dir, isRunningSurface: () => false });
      assert.equal(report?.failed.length, 1, "one failed record for the whole sweep");
      const sweepLines = errors.filter((l) => l.includes("pane sweep"));
      assert.equal(
        sweepLines.length,
        1,
        `exactly one log line for the unreadable list, got ${sweepLines.length}: ${JSON.stringify(sweepLines)}`,
      );
    });
  } finally {
    console.error = origError;
    teardown(f);
  }
});

it("closes nothing when the block turns busy between the capture and the close", async () => {
  // The capture round trip is the window where a run can claim the surface:
  // the foreground pid diverges from the shell while the screen is read, so
  // the post-capture idle re-check must catch it or the sweep would close a
  // block a live run just took over.
  const f = setup([{
    id: B.stale,
    ...SHELL,
    screen: FINISHED_SCREEN,
    onCapture: (b) => {
      b.fgPid = 901;
      b.fgName = "node";
    },
  }]);
  try {
    await withRexEnv(async () => {
      register(f, "tb-plans", B.stale);
      const { sweepStalePanes } = await loadSweep();
      const report = await sweepStalePanes({ artifactDir: f.dir, isRunningSurface: () => false });
      assert.equal(f.fake.listed(B.stale), true, "the block must stay listed");
      assert.deepEqual(f.fake.closeCalls(), [], "no block close may be issued");
      assert.deepEqual(report.closed, []);
      assert.equal(report.skipped[0]?.reason, "not-idle-shell");
    });
  } finally {
    teardown(f);
  }
});

it("captures with a short timeout so a wedged rex server cannot stall the sweep", async () => {
  const f = setup([{ id: B.stale, ...SHELL, screen: FINISHED_SCREEN }]);
  const cli = f.fake.cli;
  const captureTimeouts: (number | undefined)[] = [];
  setRexCli((args: string[], timeout?: number) => {
    if (args[0] === "capture") captureTimeouts.push(timeout);
    return cli(args, timeout);
  });
  try {
    await withRexEnv(async () => {
      register(f, "tb-plans", B.stale);
      const { sweepStalePanes } = await loadSweep();
      await sweepStalePanes({ artifactDir: f.dir, isRunningSurface: () => false });
      assert.ok(captureTimeouts.length > 0, "the sweep must capture the screen");
      for (const t of captureTimeouts) {
        assert.equal(t, 5000, "sweep captures use the 5 s timeout, not the 30 s default");
      }
    });
  } finally {
    teardown(f);
  }
});

it("keeps an earlier capture when the same name is swept twice", async () => {
  const f = setup([{ id: B.stale, ...SHELL, screen: FINISHED_SCREEN }]);
  try {
    await withRexEnv(async () => {
      register(f, "tb-plans", B.stale);
      const { sweepStalePanes } = await loadSweep();
      const { mkdirSync } = await import("node:fs");
      mkdirSync(join(f.dir, "pane-captures"), { recursive: true });
      writeFileSync(join(f.dir, "pane-captures", "tb-plans.txt"), "earlier capture\n");
      const report = await sweepStalePanes({ artifactDir: f.dir, isRunningSurface: () => false });
      assert.equal(readFileSync(join(f.dir, "pane-captures", "tb-plans.txt"), "utf8"), "earlier capture\n");
      assert.match(readFileSync(report.closed[0].capture, "utf8"), /__SUBAGENT_DONE_run1_0__/);
    });
  } finally {
    teardown(f);
  }
});

it("is a no-op outside rex (herdr has no safe equivalent)", async () => {
  const f = setup([{ id: B.stale, ...SHELL, screen: FINISHED_SCREEN }]);
  const saved = process.env.REX_BLOCK;
  delete process.env.REX_BLOCK;
  try {
    register(f, "tb-plans", B.stale);
    const { sweepStalePanes } = await loadSweep();
    const report = await sweepStalePanes({ artifactDir: f.dir, isRunningSurface: () => false });
    assert.deepEqual(f.fake.calls, [], "no rex call outside a rex host");
    assert.deepEqual(report.closed, []);
  } finally {
    if (saved !== undefined) process.env.REX_BLOCK = saved;
    teardown(f);
  }
});

it("markRegistryKeepOpen marks only the entry still naming the timed-out surface", async () => {
  const f = setup([]);
  try {
    register(f, "slow", B.keepOpen);
    const session = await import("../pi-extension/subagents/session.ts");
    const mark = (session as any).markRegistryKeepOpen;
    assert.equal(typeof mark, "function");
    mark(f.dir, "slow", B.live); // stale surface: no change
    assert.equal(readNameRegistry(f.dir).slow.keepOpen, undefined);
    mark(f.dir, "slow", B.keepOpen);
    assert.equal(readNameRegistry(f.dir).slow.keepOpen, true);
    // A later run re-registering the name clears the mark.
    register(f, "slow", B.stale);
    assert.equal(readNameRegistry(f.dir).slow.keepOpen, undefined);
  } finally {
    teardown(f);
  }
});
