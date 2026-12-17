// B6 coverage for the subagent_parallel tool: renderCall must be
// result-neutral (a blocked batch renders "dispatching", never "spawned"),
// and a mid-batch launch failure must clean up the panes this batch opened
// and return an error result naming what launched, what failed and what was
// cleaned up, instead of letting the throw abandon the batch silently.

import "./isolate-agent-dir.ts";
import { it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import subagentsExtension, { __test__ } from "../pi-extension/subagents/index.ts";
import { __rexTest__ } from "../pi-extension/subagents/rex.ts";

const SERVER = "unix:///tmp/fake-rex/server.sock";
const PI_BLOCK = "block:01a28100-0000-7000-8000-00000000self";

const testApi = __test__ as any;
const { setRexCli, resetRexCli } = __rexTest__ as any;

// Theme stand-in that keeps text content intact, so assertions can match
// words the real theme would color.
const plainTheme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };

function renderComponent(component: { render(width: number): string[] }): string {
  return component.render(120).join("\n");
}

// A spawn-capable stand-in for the rex CLI. The ls/close/send/call/capture
// shapes mirror fake-rex.ts (probed live 2026-12-16); `rex run` returns the
// JSON reply shape documented from the live probe in rex.ts (window_id plus
// block_ids). failOnNthRun simulates a mid-batch launch failure: the Nth
// surface creation dies the way a rex server hiccup would.
interface SpawnRex {
  cli: (args: string[], timeout?: number) => string;
  listed(id: string): boolean;
  createdIds(): string[];
}

// Options for the spawn-capable stand-in. refuseClose marks blocks whose
// close is ignored by the fake server, so they stay listed through both
// close attempts and the verify poll (the real rex close-failure shape the
// ce97055 sweep exists for). onFail runs right before the simulated Nth-run
// failure throws, so a test can sabotage state mid-batch the way a real
// crash would leave it behind.
interface SpawnRexOpts {
  refuseClose?: (id: string) => boolean;
  onFail?: () => void;
}

function makeSpawnRex(failOnNthRun: number | null, opts?: SpawnRexOpts): SpawnRex {
  const live = new Map<string, { screen: string }>();
  const created: string[] = [];
  let runCount = 0;
  const notFound = (args: string[], id: string): Error => {
    const err = new Error(`Command failed: rex ${args.join(" ")}\nError: block target "${id}" not found`) as Error & {
      status?: number;
      stderr?: string;
    };
    err.status = 3;
    err.stderr = `Error: block target "${id}" not found\n`;
    return err;
  };
  const cli = (args: string[]): string => {
    const [a0, a1] = args;
    if (a0 === "run") {
      runCount += 1;
      if (failOnNthRun !== null && runCount === failOnNthRun) {
        opts?.onFail?.();
        throw new Error(`simulated rex server hiccup on run ${runCount}`);
      }
      const id = `block:01a28100-0000-7000-8000-0000000r${runCount}`;
      live.set(id, { screen: "thinking" });
      created.push(id);
      return JSON.stringify({ window_id: "w1", block_ids: [id] });
    }
    if (a0 === "block" && a1 === "ls") {
      return JSON.stringify({ blocks: [...live.keys()].map((id) => ({ block_id: id, label: "" })) });
    }
    if (a0 === "block" && a1 === "close") {
      for (const id of args.slice(2)) {
        if (!live.has(id)) throw notFound(args, id);
        // A refused close is ignored: the block stays listed, the shape a
        // real rex close failure leaves behind.
        if (opts?.refuseClose?.(id)) continue;
        live.delete(id);
      }
      return "";
    }
    if (a0 === "block" && (a1 === "send" || a1 === "send-key")) {
      const id = args[3];
      if (!live.has(id)) throw notFound(args, id);
      return "";
    }
    if (a0 === "block" && a1 === "call" && args[4] === "process") {
      if (!live.has(args[3])) throw notFound(args, args[3]);
      return JSON.stringify({
        last_exit: null,
        child: { pid: 500, name: "zsh" },
        foreground: { pid: 500, name: "zsh" },
      });
    }
    if (a0 === "block" && a1 === "call" && args[4] === "size") {
      // Unreadable size probe: createSurface falls back to the fixed anchor.
      throw new Error("size probe unavailable in test");
    }
    if (a0 === "capture") {
      const block = live.get(args[2]);
      if (!block) throw notFound(args, args[2]);
      return block.screen + "\n";
    }
    throw new Error(`unexpected rex call in test: rex ${args.join(" ")}`);
  };
  return { cli, listed: (id) => live.has(id), createdIds: () => [...created] };
}

interface Fx {
  dir: string;
  spawnRex: SpawnRex;
  tool: any;
  sentMessages: any[];
  done(): Promise<void>;
}

function setup(failOnNthRun: number | null, opts?: SpawnRexOpts): Fx {
  const dir = mkdtempSync(join(tmpdir(), "parallel-batch-"));
  const spawnRex = makeSpawnRex(failOnNthRun, opts);
  const saved = { REX_BLOCK: process.env.REX_BLOCK, REX_SERVER: process.env.REX_SERVER };
  process.env.REX_BLOCK = PI_BLOCK;
  process.env.REX_SERVER = SERVER;
  setRexCli(spawnRex.cli);
  (__rexTest__ as any).setCloseTiming?.({ verifyMs: 60, pollMs: 5 });
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    origError("[test console.error]", ...args);
  };

  const registeredTools: any[] = [];
  const sentMessages: any[] = [];
  subagentsExtension({
    on() {},
    registerTool(tool: any) {
      registeredTools.push(tool);
    },
    registerCommand() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    sendMessage(message: any, options?: any) {
      sentMessages.push({ message, options });
    },
    getAllTools: () => [],
    events: { on: () => () => {} },
  } as any);
  const tool = registeredTools.find((t) => t.name === "subagent_parallel");
  assert.ok(tool, "expected subagent_parallel to be registered");

  return {
    dir,
    spawnRex,
    tool,
    sentMessages,
    async done() {
      // Abort any watcher the batch left behind (the red path leaves two),
      // then wait for the watch's cancelled path to retire the runs before
      // the fake CLI is uninstalled.
      for (const running of testApi.runningSubagents.values()) {
        running.abortController?.abort();
      }
      const deadline = Date.now() + 10_000;
      while (testApi.runningSubagents.size > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      testApi.runningSubagents.clear();
      // Drain the queued backstop sweep while the fake CLI is still
      // installed, so no pending sweep ever runs against the real binary.
      const { schedulePaneSweep } = await import("../pi-extension/subagents/pane-sweep.ts");
      await schedulePaneSweep({
        artifactDir: join(tmpdir(), "parallel-batch-empty"),
        isRunningSurface: () => true,
      });
      for (const key of [Symbol.for("pi-subagents/widget-interval"), Symbol.for("pi-subagents/status-interval")]) {
        const interval = (globalThis as any)[key];
        if (interval) clearInterval(interval);
        (globalThis as any)[key] = null;
      }
      console.error = origError;
      resetRexCli();
      (__rexTest__ as any).resetCloseTiming?.();
      (__rexTest__ as any).resetOwnedBlocks?.();
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function batchTasks(count: number): Array<{ key: string; agent: string; name: string; task: string }> {
  return Array.from({ length: count }, (_, i) => ({
    key: `t${i + 1}`,
    agent: "scout",
    name: `probe-${i + 1}`,
    task: "Look around.",
  }));
}

// The worktree.test.ts git fixture machinery, replicated here because its
// helper is local to that file: a temp repo with one commit, no signing and
// a stable identity, so createWorktree and finishWorktree behave as they do
// in production.
function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "parallel-batch-repo-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir, stdio: "ignore" });
  writeFileSync(join(dir, "README.md"), "# test\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  // The realized path: git resolves /tmp and /var symlinks, so a repo built
  // on the unrealized path would make later path equality checks fail.
  return realpathSync(dir);
}

it("renderCall for a parallel batch is result-neutral, never spawned", async () => {
  const fx = setup(null);
  try {
    const component = fx.tool.renderCall({ tasks: batchTasks(4) }, plainTheme, {} as any);
    const text = renderComponent(component);
    assert.ok(text.includes("Parallel (4)"), text);
    assert.ok(!text.includes("spawned"), `renderCall must not claim a spawn before any result: ${text}`);
    assert.ok(text.includes("dispatching"), text);
  } finally {
    await fx.done();
  }
});

it("a mid-batch launch failure cleans up the launched panes and reports the batch", async () => {
  const fx = setup(3); // task 3 of 4 dies creating its pane
  try {
    const result = await fx.tool.execute(
      "batch-test",
      { tasks: batchTasks(4), worktree: false },
      undefined,
      undefined,
      {
        cwd: fx.dir,
        hasUI: false,
        sessionManager: {
          getSessionFile: () => join(fx.dir, "parent.jsonl"),
          getSessionDir: () => fx.dir,
          getSessionId: () => "parallel-batch-parent",
        },
      },
    );
    assert.equal(result.details.status, "batch-failed", `details: ${JSON.stringify(result.details)}`);
    // What failed: task 3, with the launch error.
    assert.equal(result.details.failed.key, "t3");
    assert.match(String(result.details.failed.error), /simulated rex server hiccup/);
    // What launched before the failure: tasks 1 and 2.
    assert.deepEqual(
      (result.details.launched as Array<{ key: string }>).map((l) => l.key),
      ["t1", "t2"],
    );
    // What was cleaned up: both panes this batch opened, closed and retired.
    assert.deepEqual(
      (result.details.cleaned as Array<{ key: string; surface: string }>).map((c) => c.key),
      ["t1", "t2"],
    );
    const created = fx.spawnRex.createdIds();
    assert.equal(created.length, 2, `only two panes should exist: ${created.join(", ")}`);
    assert.ok(created.every((id) => !fx.spawnRex.listed(id)), "both panes must be closed");
    assert.equal(testApi.runningSubagents.size, 0, "no run may stay in runningSubagents");
    // The text names the failure, the launches and the cleanup. The wording
    // says "fully launched" because `launched` counts only tasks whose
    // watcher armed, while the cleanup list covers every pane the batch
    // opened; the two can never contradict each other.
    const text = String(result.content[0]?.text);
    assert.match(text, /t3/);
    assert.match(text, /Fully launched before the failure: t1: probe-1, t2: probe-2\./);
    assert.match(text, /probe-1/);
    assert.match(text, /probe-2/);
    assert.ok(created.every((id) => text.includes(id)), `text must name the cleaned panes: ${text}`);
    // Nothing may be delivered as a result: the watchers were aborted, not
    // left to fire later against panes that no longer exist.
    assert.deepEqual(
      fx.sentMessages.filter((m) => m.message?.customType === "subagent_parallel_result"),
      [],
    );
  } finally {
    await fx.done();
  }
});

it("renderResult shows the batch failure instead of a bare launched list", async () => {
  const fx = setup(null);
  try {
    const failure = {
      content: [
        {
          type: "text",
          text: 'Parallel batch failed at task "t3" (scout): simulated rex server hiccup. Fully launched before the failure: t1: probe-1, t2: probe-2.',
        },
      ],
      details: {
        status: "batch-failed",
        error: "task t3: simulated rex server hiccup",
        launched: [
          { key: "t1", name: "probe-1", agent: "scout" },
          { key: "t2", name: "probe-2", agent: "scout" },
        ],
      },
    };
    const component = fx.tool.renderResult(failure, { isError: true } as any, plainTheme, {} as any);
    const text = renderComponent(component);
    assert.match(text, /failed at task "t3"/);
    assert.match(text, /simulated rex server hiccup/);
  } finally {
    await fx.done();
  }
});

it("renderResult still lists the launched names for a started batch", async () => {
  const fx = setup(null);
  try {
    const started = {
      content: [{ type: "text", text: "Spawned 2 subagents in parallel." }],
      details: {
        status: "started",
        launched: [
          { key: "t1", name: "probe-1" },
          { key: "t2", name: "probe-2" },
        ],
      },
    };
    const component = fx.tool.renderResult(started, {} as any, plainTheme, {} as any);
    const text = renderComponent(component);
    assert.ok(text.includes("t1"), text);
    assert.ok(text.includes("probe-2"), text);
  } finally {
    await fx.done();
  }
});

it("a mid-batch failure with worktrees reports each branch and a failed worktree finish", async () => {
  // The batch runs with worktree: true against a real temp git repo, so the
  // cleanup path runs the real finishWorktree on real worktrees. Run 1's
  // worktree is sabotaged the way a just-killed child leaves it: uncommitted
  // work plus a held index.lock, so its finish fails and it must be reported
  // as a cleanup failure, never silently left on disk. Run 2's worktree
  // finishes cleanly, so its branch must reach the text and details.cleaned.
  const repo = makeGitRepo();
  let sabotaged: string | null = null;
  const fx = setup(3, {
    onFail: () => {
      const wtRoot = join(repo, ".pi", "worktrees");
      if (!existsSync(wtRoot)) return;
      for (const entry of readdirSync(wtRoot)) {
        if (!entry.startsWith("probe-1")) continue;
        const wtPath = join(wtRoot, entry);
        writeFileSync(join(wtPath, "partial-work.txt"), "uncommitted work from the killed run\n");
        writeFileSync(join(repo, ".git", "worktrees", entry, "index.lock"), "held by the killed child\n");
        sabotaged = wtPath;
      }
    },
  });
  try {
    const result = await fx.tool.execute(
      "batch-test",
      { tasks: batchTasks(4), worktree: true },
      undefined,
      undefined,
      {
        cwd: repo,
        hasUI: false,
        sessionManager: {
          getSessionFile: () => join(fx.dir, "parent.jsonl"),
          getSessionDir: () => fx.dir,
          getSessionId: () => "parallel-batch-parent",
        },
      },
    );
    assert.equal(result.details.status, "batch-failed", `details: ${JSON.stringify(result.details)}`);
    // t2's worktree finished: its branch travels in details.cleaned and the
    // text, so the orchestrator can find the partial work.
    const cleanedT2 = (result.details.cleaned as Array<{ key: string; worktreeBranch?: string }>).find((c) => c.key === "t2");
    assert.ok(cleanedT2?.worktreeBranch?.startsWith("pi-subagent/"), `details: ${JSON.stringify(result.details)}`);
    const text = String(result.content[0]?.text);
    assert.ok(text.includes(cleanedT2!.worktreeBranch!), `text must name the saved branch: ${text}`);
    // t1's worktree finish failed (index.lock): reported as a cleanup
    // failure naming the path, and the worktree is still on disk.
    const failedT1 = (result.details.cleanupFailed as Array<{ key: string; error: string; worktreePath?: string }>).find(
      (c) => c.key === "t1",
    );
    assert.ok(failedT1, `t1 must land in cleanupFailed: ${JSON.stringify(result.details)}`);
    assert.match(failedT1.error, /worktree cleanup failed/);
    assert.equal(failedT1.worktreePath, sabotaged);
    assert.ok(text.includes("Worktrees that could NOT be finished"), `text: ${text}`);
    assert.ok(text.includes(sabotaged!), `text must name the stranded worktree path: ${text}`);
    assert.ok(existsSync(sabotaged!), "the failed worktree must still be on disk");
    // The failed run's pane was still closed; only its worktree failed.
    assert.ok(!fx.spawnRex.listed(failedT1.surface), "t1's pane must be closed");
    assert.equal(testApi.runningSubagents.size, 0, "no run may stay in runningSubagents");
  } finally {
    await fx.done();
    rmSync(repo, { recursive: true, force: true });
  }
});

it("a pane whose close is refused lands in cleanupFailed and the text names it", async () => {
  // The first pane's close is refused by the fake server, so it stays
  // listed through both close attempts and the verify poll. This is the
  // real rex close-failure shape (the ce97055 backstop sweep exists because
  // closes fail), and the batch failure must report it, not drop it.
  const fx = setup(3, { refuseClose: (id) => id.endsWith("r1") });
  try {
    const result = await fx.tool.execute(
      "batch-test",
      { tasks: batchTasks(4), worktree: false },
      undefined,
      undefined,
      {
        cwd: fx.dir,
        hasUI: false,
        sessionManager: {
          getSessionFile: () => join(fx.dir, "parent.jsonl"),
          getSessionDir: () => fx.dir,
          getSessionId: () => "parallel-batch-parent",
        },
      },
    );
    assert.equal(result.details.status, "batch-failed", `details: ${JSON.stringify(result.details)}`);
    // t2 closed and retired cleanly; t1's close never confirmed.
    assert.deepEqual(
      (result.details.cleaned as Array<{ key: string }>).map((c) => c.key),
      ["t2"],
    );
    const failed = result.details.cleanupFailed as Array<{ key: string; surface: string; error: string }>;
    assert.equal(failed.length, 1, `cleanupFailed: ${JSON.stringify(failed)}`);
    assert.equal(failed[0].key, "t1");
    assert.match(failed[0].error, /still listed after 2 close attempts/);
    // The text carries the failure sentence and names the pane, and says a
    // backstop sweep was queued for it.
    const text = String(result.content[0]?.text);
    assert.ok(text.includes("could NOT be closed"), `text: ${text}`);
    assert.ok(text.includes(failed[0].surface), `text must name the refused pane: ${text}`);
    assert.ok(text.includes("backstop sweep"), `text: ${text}`);
    // The refused pane is still listed: only the report and the queued sweep
    // stand between it and a leak.
    assert.ok(fx.spawnRex.listed(failed[0].surface), "the refused pane must still be listed");
    assert.equal(testApi.runningSubagents.size, 0, "no run may stay in runningSubagents");
    // Nothing may be delivered as a result.
    assert.deepEqual(
      fx.sentMessages.filter((m) => m.message?.customType === "subagent_parallel_result"),
      [],
    );
  } finally {
    await fx.done();
  }
});

it("an already-finished worktree is not misreported as stranded", async () => {
  // The crash-window race: the watcher's inner catch finishes the worktree
  // before the batch cleanup runs, so finishWorktree returns null for a
  // path that is already gone. That null must not be read as a stranded
  // worktree: the run is cleaned, not reported under the failure heading.
  const repo = makeGitRepo();
  let removed: string | null = null;
  const fx = setup(3, {
    onFail: () => {
      const wtRoot = join(repo, ".pi", "worktrees");
      if (!existsSync(wtRoot)) return;
      for (const entry of readdirSync(wtRoot)) {
        if (!entry.startsWith("probe-1")) continue;
        const wtPath = join(wtRoot, entry);
        rmSync(wtPath, { recursive: true, force: true });
        removed = wtPath;
      }
    },
  });
  try {
    const result = await fx.tool.execute(
      "batch-test",
      { tasks: batchTasks(4), worktree: true },
      undefined,
      undefined,
      {
        cwd: repo,
        hasUI: false,
        sessionManager: {
          getSessionFile: () => join(fx.dir, "parent.jsonl"),
          getSessionDir: () => fx.dir,
          getSessionId: () => "parallel-batch-parent",
        },
      },
    );
    assert.equal(result.details.status, "batch-failed", `details: ${JSON.stringify(result.details)}`);
    // t1's worktree was already removed: nothing may be reported stranded.
    const failed = result.details.cleanupFailed as Array<{ key: string; error: string }>;
    assert.deepEqual(failed.map((c) => c.key), [], `nothing may be reported stranded: ${JSON.stringify(failed)}`);
    assert.deepEqual(
      (result.details.cleaned as Array<{ key: string }>).map((c) => c.key),
      ["t1", "t2"],
    );
    const text = String(result.content[0]?.text);
    assert.ok(!text.includes("Worktrees that could NOT be finished"), `text: ${text}`);
    assert.ok(!text.includes("left on disk"), `text: ${text}`);
    assert.ok(!existsSync(removed!), "the worktree is gone");
    assert.equal(testApi.runningSubagents.size, 0, "no run may stay in runningSubagents");
  } finally {
    await fx.done();
    rmSync(repo, { recursive: true, force: true });
  }
});

it("a run with a refused close AND a failed worktree finish is reported under both headings", async () => {
  // One run, two failures: the pane close is refused (stays listed through
  // both attempts and the verify poll) and the worktree finish fails
  // (uncommitted work plus a held index.lock). Both must carry their own
  // flags on the same cleanupFailed entry, so the panes heading (with its
  // backstop sweep) is not hidden under the worktree heading.
  const repo = makeGitRepo();
  let sabotaged: string | null = null;
  const fx = setup(3, {
    refuseClose: (id) => id.endsWith("r1"),
    onFail: () => {
      const wtRoot = join(repo, ".pi", "worktrees");
      if (!existsSync(wtRoot)) return;
      for (const entry of readdirSync(wtRoot)) {
        if (!entry.startsWith("probe-1")) continue;
        const wtPath = join(wtRoot, entry);
        writeFileSync(join(wtPath, "partial-work.txt"), "uncommitted work from the killed run\n");
        writeFileSync(join(repo, ".git", "worktrees", entry, "index.lock"), "held by the killed child\n");
        sabotaged = wtPath;
      }
    },
  });
  try {
    const result = await fx.tool.execute(
      "batch-test",
      { tasks: batchTasks(4), worktree: true },
      undefined,
      undefined,
      {
        cwd: repo,
        hasUI: false,
        sessionManager: {
          getSessionFile: () => join(fx.dir, "parent.jsonl"),
          getSessionDir: () => fx.dir,
          getSessionId: () => "parallel-batch-parent",
        },
      },
    );
    assert.equal(result.details.status, "batch-failed", `details: ${JSON.stringify(result.details)}`);
    const failed = result.details.cleanupFailed as Array<{
      key: string;
      surface: string;
      closeFailed: boolean;
      worktreeFailed: boolean;
      worktreePath?: string;
    }>;
    assert.equal(failed.length, 1, `cleanupFailed: ${JSON.stringify(failed)}`);
    assert.equal(failed[0].key, "t1");
    // Both failures carry their own flags on the same entry.
    assert.equal(failed[0].closeFailed, true, `closeFailed flag: ${JSON.stringify(failed[0])}`);
    assert.equal(failed[0].worktreeFailed, true, `worktreeFailed flag: ${JSON.stringify(failed[0])}`);
    assert.equal(failed[0].worktreePath, sabotaged);
    // Both sentences fire for the same run.
    const text = String(result.content[0]?.text);
    assert.ok(text.includes("Panes that could NOT be closed"), `text: ${text}`);
    assert.ok(text.includes(failed[0].surface), `text must name the refused pane: ${text}`);
    assert.ok(text.includes("backstop sweep"), `text: ${text}`);
    assert.ok(text.includes("Worktrees that could NOT be finished"), `text: ${text}`);
    assert.ok(text.includes(sabotaged!), `text must name the stranded worktree: ${text}`);
    // t2 is unaffected: closed, finished, branch reported.
    const cleanedT2 = (result.details.cleaned as Array<{ key: string; worktreeBranch?: string }>).find((c) => c.key === "t2");
    assert.ok(cleanedT2?.worktreeBranch?.startsWith("pi-subagent/"), `details: ${JSON.stringify(result.details)}`);
    assert.ok(fx.spawnRex.listed(failed[0].surface), "the refused pane must still be listed");
    assert.equal(testApi.runningSubagents.size, 0, "no run may stay in runningSubagents");
  } finally {
    await fx.done();
    rmSync(repo, { recursive: true, force: true });
  }
});
