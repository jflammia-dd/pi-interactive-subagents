import "./isolate-agent-dir.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { __rexTest__ } from "../pi-extension/subagents/rex.ts";
import { readNameRegistry, registerName } from "../pi-extension/subagents/session.ts";
import { createStatusState } from "../pi-extension/subagents/status.ts";
import subagentsExtension, { __test__ } from "../pi-extension/subagents/index.ts";
import { makeFakeRex, type FakeBlock } from "./fake-rex.ts";

// How the extension uses the verified close and the backstop sweep: a close
// failure is recorded on the result, a delivered result triggers a sweep, a
// timed-out run's pane is marked keep-open and session_shutdown sweeps
// without touching the runs that were live at shutdown.

const testApi = __test__ as any;
const { setRexCli, resetRexCli } = __rexTest__ as any;

const SERVER = "unix:///tmp/fake-rex/server.sock";
const PI_BLOCK = "block:01a28100-0000-7000-8000-00000000self";
const RUN_BLOCK = "block:01a28100-0000-7000-8000-000000000run";
const STALE_BLOCK = "block:01a28100-0000-7000-8000-0000000stale";
const LIVE_BLOCK = "block:01a28100-0000-7000-8000-00000000live";
const SHELL = { childPid: 500, childName: "zsh" };

interface Fx {
  dir: string;
  artifactDir: string;
  fake: ReturnType<typeof makeFakeRex>;
  errors: string[];
  done(): void;
}

function setup(blocks: FakeBlock[]): Fx {
  const dir = mkdtempSync(join(tmpdir(), "pane-wiring-"));
  const artifactDir = join(dir, "artifacts", "parent");
  const fake = makeFakeRex(blocks);
  const saved = { REX_BLOCK: process.env.REX_BLOCK, REX_SERVER: process.env.REX_SERVER };
  process.env.REX_BLOCK = PI_BLOCK;
  process.env.REX_SERVER = SERVER;
  setRexCli(fake.cli);
  (__rexTest__ as any).setCloseTiming?.({ verifyMs: 60, pollMs: 5 });
  const errors: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  return {
    dir,
    artifactDir,
    fake,
    errors,
    done() {
      console.error = origError;
      resetRexCli();
      (__rexTest__ as any).resetCloseTiming?.();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      testApi.runningSubagents.clear();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function runRecord(fx: Fx, id: string, name: string, surface: string, extra: Record<string, unknown> = {}): any {
  return {
    id,
    name,
    task: "probe",
    surface,
    startTime: Date.now(),
    // No session file: the pi result path then needs no transcript fixture.
    sessionFile: join(fx.dir, `${name}-missing.jsonl`),
    statusState: createStatusState({ source: "pi", startTimeMs: Date.now() }),
    interactive: false,
    ...extra,
  };
}

function registerStale(fx: Fx, name: string, surface: string): void {
  const sessionFile = join(fx.dir, `${name}.jsonl`);
  writeFileSync(sessionFile, "{}\n");
  registerName(fx.artifactDir, name, { sessionFile, sessionId: null, surface, herdrSession: SERVER });
}

/** Wait for every queued pane sweep to settle. */
async function drainSweeps(): Promise<void> {
  const { schedulePaneSweep } = await import("../pi-extension/subagents/pane-sweep.ts");
  await schedulePaneSweep({ artifactDir: join(tmpdir(), "pane-wiring-empty"), isRunningSurface: () => true });
}

it("a pane close that cannot be confirmed is recorded on the result", async () => {
  const fx = setup([
    { id: RUN_BLOCK, ...SHELL, ignoreCloses: 99, screen: "out\n__SUBAGENT_DONE_r1_0__\n$" },
  ]);
  try {
    const running = runRecord(fx, "r1", "worker", RUN_BLOCK);
    testApi.runningSubagents.set(running.id, running);
    const result = await testApi.watchSubagent(running, new AbortController().signal);
    assert.match(String(result.paneCloseError), new RegExp(`${RUN_BLOCK} left open: still listed`));
    assert.equal(testApi.runningSubagents.has("r1"), false);
    assert.equal(testApi.finishedRunIds.get(RUN_BLOCK), "r1", "the finished run id is kept for the sweep");
  } finally {
    fx.done();
  }
});

it("a failed close on the error path is recorded on the result", async () => {
  // Abort only the module-wide poll signal, so pollForExit throws while the
  // run's own signal stays live: the watch lands in the catch path's error
  // return, where the close result must still be recorded.
  const fx = setup([
    { id: RUN_BLOCK, ...SHELL, ignoreCloses: 99, screen: "out\n__SUBAGENT_DONE_r4_0__\n$" },
  ]);
  const abortKey = Symbol.for("pi-subagents/poll-abort-controller");
  const savedAbort = (globalThis as any)[abortKey];
  const moduleAbort = new AbortController();
  (globalThis as any)[abortKey] = moduleAbort;
  moduleAbort.abort();
  try {
    const running = runRecord(fx, "r4", "worker", RUN_BLOCK);
    testApi.runningSubagents.set(running.id, running);
    const result = await testApi.watchSubagent(running, new AbortController().signal);
    assert.match(String(result.error), /Aborted/);
    assert.match(
      String(result.paneCloseError),
      new RegExp(`${RUN_BLOCK} left open: still listed`),
    );
  } finally {
    (globalThis as any)[abortKey] = savedAbort ?? new AbortController();
    fx.done();
  }
});

it("a failed close on the cancelled path is recorded on the result", async () => {
  const fx = setup([
    { id: RUN_BLOCK, ...SHELL, ignoreCloses: 99, screen: "out\n__SUBAGENT_DONE_r5_0__\n$" },
  ]);
  try {
    const running = runRecord(fx, "r5", "worker", RUN_BLOCK);
    testApi.runningSubagents.set(running.id, running);
    const watcher = new AbortController();
    watcher.abort();
    const result = await testApi.watchSubagent(running, watcher.signal);
    assert.equal(result.error, "cancelled");
    assert.match(
      String(result.paneCloseError),
      new RegExp(`${RUN_BLOCK} left open: still listed`),
    );
  } finally {
    fx.done();
  }
});

it("a delivered result triggers a sweep that closes this session's stale blocks", async () => {
  const fx = setup([
    { id: RUN_BLOCK, ...SHELL, screen: "out\n__SUBAGENT_DONE_r2_0__\n$" },
    { id: STALE_BLOCK, ...SHELL, screen: "old run\n__SUBAGENT_DONE_old_1__\n$" },
  ]);
  try {
    registerStale(fx, "tb-plans", STALE_BLOCK);
    const running = runRecord(fx, "r2", "worker", RUN_BLOCK);
    testApi.runningSubagents.set(running.id, running);
    const delivered: any[] = [];
    await testApi.watchSubagentResults(
      running,
      new AbortController().signal,
      (r: any) => delivered.push(r),
      undefined,
      fx.artifactDir,
    );
    await drainSweeps();
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].paneCloseError, undefined);
    assert.equal(fx.fake.listed(RUN_BLOCK), false, "the run's own block closes through closeSurface");
    assert.equal(fx.fake.listed(STALE_BLOCK), false, "the sweep closes the stale block");
    assert.ok(existsSync(join(fx.artifactDir, "pane-captures", "tb-plans.txt")));
  } finally {
    fx.done();
  }
});

it("a timed-out run is marked keep-open and the sweep leaves its pane alone", async () => {
  const fx = setup([{ id: RUN_BLOCK, ...SHELL, screen: "still thinking" }]);
  try {
    const running = runRecord(fx, "r3", "slow", RUN_BLOCK, { maxMs: 1000 });
    registerName(fx.artifactDir, "slow", {
      sessionFile: running.sessionFile, sessionId: null, surface: RUN_BLOCK, herdrSession: SERVER,
    });
    testApi.runningSubagents.set(running.id, running);
    const watcher = new AbortController();
    const delivered: any[] = [];
    await testApi.watchSubagentResults(
      running,
      watcher.signal,
      (r: any) => {
        delivered.push(r);
        watcher.abort(); // stop the reconcile watch after the timeout notice
      },
      undefined,
      fx.artifactDir,
    );
    await drainSweeps();
    assert.ok(delivered[0]?.timedOut, "the watch timed out");
    assert.equal(readNameRegistry(fx.artifactDir).slow.keepOpen, true);
    assert.equal(fx.fake.listed(RUN_BLOCK), true, "a timed-out run's pane stays open");
    assert.deepEqual(fx.fake.closeCalls(), []);
  } finally {
    fx.done();
  }
});

it("repointRegistryToRun moves a retried name to the relaunched pane", () => {
  const fx = setup([]);
  try {
    registerName(fx.artifactDir, "worker", {
      sessionFile: join(fx.dir, "a.jsonl"), sessionId: null, surface: STALE_BLOCK, herdrSession: SERVER,
    });
    const ctx = { sessionManager: { getSessionDir: () => fx.dir, getSessionId: () => "parent" } };
    testApi.repointRegistryToRun(ctx, { name: "worker", sessionFile: join(fx.dir, "b.jsonl"), surface: RUN_BLOCK });
    const entry = readNameRegistry(fx.artifactDir).worker;
    assert.equal(entry.surface, RUN_BLOCK);
    assert.equal(entry.sessionFile, join(fx.dir, "b.jsonl"));
    assert.equal(entry.herdrSession, SERVER);
  } finally {
    fx.done();
  }
});

// ── agent_end backstop sweep ──
// The delivery sweep often runs while the subagent's pi is still exiting
// (the foreground is not yet the idle shell), so it skips the pane, and a
// parent that never shuts down leaves it forever. agent_end fires later,
// when this session's own run ends, by which time the pane has settled.

/** Wrap the fake rex so `process` on one surface reports a busy foreground
 * while `busy.on` is set: the exiting pi, not the idle shell. */
function busyForegroundRex(
  fx: Fx,
  surface: string,
  busy: { on: boolean },
): void {
  setRexCli((args: string[], timeout?: number) => {
    if (
      busy.on &&
      args[0] === "block" && args[1] === "call" && args[4] === "process" &&
      args[3] === surface
    ) {
      return JSON.stringify({
        last_exit: null,
        child: { pid: 500, name: "zsh" },
        foreground: { pid: 999, name: "pi" },
      });
    }
    return fx.fake.cli(args, timeout);
  });
}

/** The extension's handlers captured from a stub API, keyed by event name. */
function extensionHandlers(): Map<string, Function> {
  const handlers = new Map<string, Function>();
  subagentsExtension({
    on: (name: string, fn: Function) => handlers.set(name, fn),
    registerTool() {}, registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {},
    sendMessage() {}, getAllTools: () => [],
    events: { on: () => () => {} },
  } as any);
  return handlers;
}

it("agent_end sweeps a pane the delivery sweep skipped because pi was still exiting", async () => {
  // The direct close cannot be confirmed (two ignored attempts) and the
  // delivery sweep skips the pane on the idle-shell gate, so only the
  // agent_end sweep can close it once the child pi has exited.
  const fx = setup([
    { id: RUN_BLOCK, ...SHELL, ignoreCloses: 2, screen: "out\n__SUBAGENT_DONE_r6_0__\n$" },
  ]);
  try {
    const busy = { on: true };
    busyForegroundRex(fx, RUN_BLOCK, busy);
    registerStale(fx, "worker", RUN_BLOCK);
    const running = runRecord(fx, "r6", "worker", RUN_BLOCK);
    testApi.runningSubagents.set(running.id, running);
    // The .exit sidecar makes pollForExit return on its fast path while the
    // child pi is still running, which is exactly the delivery-time shape.
    writeFileSync(
      `${running.sessionFile}.exit`,
      JSON.stringify({ type: "error", errorMessage: "provider overload", stopReason: "error" }),
    );
    const delivered: any[] = [];
    await testApi.watchSubagentResults(
      running,
      new AbortController().signal,
      (r: any) => delivered.push(r),
      undefined,
      fx.artifactDir,
    );
    await drainSweeps();
    assert.equal(delivered.length, 1);
    assert.match(String(delivered[0].paneCloseError), new RegExp(`${RUN_BLOCK} left open`));
    assert.equal(fx.fake.listed(RUN_BLOCK), true, "the delivery sweep skips the not-yet-idle pane");
    assert.equal(
      existsSync(join(fx.artifactDir, "pane-captures", "worker.txt")),
      false,
      "no capture while the pane is not an idle shell",
    );

    const handlers = extensionHandlers();
    const agentEnd = handlers.get("agent_end");
    assert.equal(typeof agentEnd, "function", "agent_end handler must be registered");
    const ctx = { sessionManager: { getSessionDir: () => fx.dir, getSessionId: () => "parent" } };
    // agent_end handlers are awaited by pi, so the handler must queue the
    // sweep on the serialized chain, not return it: undefined, not a promise.
    const ret = agentEnd!({ messages: [] }, ctx);
    assert.equal(ret, undefined, "agent_end must not return the sweep promise");
    await drainSweeps();
    assert.equal(fx.fake.listed(RUN_BLOCK), true, "a busy foreground is never closed");
    assert.equal(fx.fake.closeCalls(RUN_BLOCK).length, 2, "only the direct close attempts ran");

    // The child pi has exited: the foreground is now the idle shell.
    busy.on = false;
    agentEnd!({ messages: [] }, ctx);
    await drainSweeps();
    assert.equal(fx.fake.listed(RUN_BLOCK), false, "the agent_end sweep closes the settled pane");
    assert.ok(existsSync(join(fx.artifactDir, "pane-captures", "worker.txt")));
  } finally {
    fx.done();
  }
});

it("agent_end never closes a pane whose foreground is still busy", async () => {
  const fx = setup([
    { id: RUN_BLOCK, childPid: 500, childName: "zsh", fgPid: 999, fgName: "pi", screen: "busy" },
  ]);
  try {
    registerStale(fx, "worker", RUN_BLOCK);
    const handlers = extensionHandlers();
    const agentEnd = handlers.get("agent_end");
    assert.equal(typeof agentEnd, "function", "agent_end handler must be registered");
    const ctx = { sessionManager: { getSessionDir: () => fx.dir, getSessionId: () => "parent" } };
    agentEnd!({ messages: [] }, ctx);
    await drainSweeps();
    assert.equal(fx.fake.listed(RUN_BLOCK), true, "a busy pane stays open");
    assert.deepEqual(fx.fake.closeCalls(), [], "the agent_end sweep never attempts a close");
    assert.equal(existsSync(join(fx.artifactDir, "pane-captures", "worker.txt")), false);
  } finally {
    fx.done();
  }
});

it("agent_end in an adopting parent closes a pane its predecessor dispatched mid-flight", async () => {
  // Adopt cycle: the parent that dispatched the run is replaced mid-flight
  // (a /reload, or pi resumed in another block, here a leftover subagent
  // block), so the adopting process holds no running record or finished run
  // id for the child's pane. Only the session registry links the two. The
  // agent_end sweep must still close the child's pane once it settles, and
  // must never close the block the adopting parent now lives in.
  const ADOPTED_PI_BLOCK = "block:01a28100-0000-7000-8000-00000adopted";
  const fx = setup([
    { id: RUN_BLOCK, ...SHELL, screen: "child still working" },
    { id: ADOPTED_PI_BLOCK, ...SHELL, screen: "pi --resume" },
  ]);
  try {
    const busy = { on: true };
    busyForegroundRex(fx, RUN_BLOCK, busy);
    // The predecessor registered both: the child it dispatched, and an old
    // finished subagent whose leftover block the parent was resumed into.
    registerStale(fx, "worker", RUN_BLOCK);
    registerStale(fx, "old-scout", ADOPTED_PI_BLOCK);

    // Adoption: a new parent process in a different block, same rex server.
    process.env.REX_BLOCK = ADOPTED_PI_BLOCK;
    testApi.runningSubagents.clear();
    testApi.finishedRunIds.delete(RUN_BLOCK);
    const handlers = extensionHandlers();
    const agentEnd = handlers.get("agent_end")!;
    const ctx = { sessionManager: { getSessionDir: () => fx.dir, getSessionId: () => "parent" } };

    // The adopting parent's first run ends while the child is still busy.
    agentEnd({ messages: [] }, ctx);
    await drainSweeps();
    assert.equal(fx.fake.listed(RUN_BLOCK), true, "a mid-flight child is never closed");
    assert.deepEqual(fx.fake.closeCalls(), [], "nothing is closed while the child runs");

    // The child pi exits; the next agent_end in the adopting parent sweeps it.
    busy.on = false;
    agentEnd({ messages: [] }, ctx);
    await drainSweeps();
    assert.equal(fx.fake.listed(RUN_BLOCK), false, "the adopted child's settled pane is closed");
    assert.ok(existsSync(join(fx.artifactDir, "pane-captures", "worker.txt")));
    assert.equal(fx.fake.listed(ADOPTED_PI_BLOCK), true, "the adopting parent's own block is never closed");
    assert.deepEqual(fx.fake.closeCalls(ADOPTED_PI_BLOCK), []);
  } finally {
    fx.done();
  }
});

// Last: session_shutdown aborts the module-wide poll signal.
it("session_shutdown sweeps stale blocks and never closes a run live at shutdown", async () => {
  const fx = setup([
    { id: STALE_BLOCK, ...SHELL, screen: "old run\n__SUBAGENT_DONE_old_0__\n$" },
    // Idle shell with a session file: only the shutdown snapshot keeps it open.
    { id: LIVE_BLOCK, ...SHELL, screen: "between turns" },
  ]);
  try {
    const handlers = new Map<string, Function>();
    subagentsExtension({
      on: (name: string, fn: Function) => handlers.set(name, fn),
      registerTool() {}, registerCommand() {}, registerMessageRenderer() {}, registerShortcut() {},
      sendMessage() {}, getAllTools: () => [],
      events: { on: () => () => {} },
    } as any);
    registerStale(fx, "tb-plans", STALE_BLOCK);
    registerStale(fx, "live", LIVE_BLOCK);
    const live = runRecord(fx, "l1", "live", LIVE_BLOCK);
    testApi.runningSubagents.set(live.id, live);
    const ctx = { sessionManager: { getSessionDir: () => fx.dir, getSessionId: () => "parent" } };
    await handlers.get("session_shutdown")!({ reason: "quit" }, ctx);
    await drainSweeps();
    assert.equal(fx.fake.listed(STALE_BLOCK), false, "shutdown sweep closes the stale block");
    assert.equal(fx.fake.listed(LIVE_BLOCK), true, "a run live at shutdown is never swept");
    assert.deepEqual(fx.fake.closeCalls(LIVE_BLOCK), []);
    assert.deepEqual(readdirSync(join(fx.artifactDir, "pane-captures")), ["tb-plans.txt"]);
  } finally {
    fx.done();
  }
});
