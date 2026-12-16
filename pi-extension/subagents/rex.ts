// Rex backend for the subagent extension.
//
// Pi runs either inside herdr (HERDR_ENV=1) or inside a rex block
// (REX_BLOCK set). herdr.ts remains the herdr backend; this module
// implements the same surface against rex's CLI so subagents dispatch
// in rex-hosted sessions too (user directive 2026-12-14: rex sessions
// use rex blocks instead of herdr panes).
//
// Ground-truth probes (2026-12-14, rex 1.0.1):
// - `rex run --label N --focus=false [--split=right -b ANCHOR] --cwd D --json -- zsh`
//   creates a shell block and returns {window_id, block_ids:[...]}.
//   Without --split the block lands in a new window (herdr "tab" placement);
//   with --split=right it lands beside the anchor in the anchor's window
//   (herdr "split" placement).
// - `rex run --split=below -b ANCHOR --focus=false --json` (live probe
//   2026-12-16, main session): on an anchor of 24 cols x 34 rows
//   (528 x 1632 px) it produced two blocks of 24 x 16 (528 x 768 px) each,
//   both in the anchor's window; width unchanged, height halved minus the
//   divider. The JSON reply carries anchor_id, block_ids, split_ids and
//   revision. So both split directions halve the anchor within its window,
//   which the best-fit placement depends on.
// - A block created with --focus=false in a NEW window reports a default
//   80 x 24 size because no client renders that window, so best-fit only
//   measures meaningfully for blocks in a displayed window.
// - `rex block call -b B process` answers {last_exit, child, foreground}:
//   an idle shell has foreground.pid === child.pid; a running command has
//   foreground.pid !== child.pid. last_exit stays null for commands typed
//   into the shell, so exit detection uses the screen sentinel.
// - `rex block send -b B TEXT` + `rex block send-key -b B enter` types and
//   submits a command; `rex capture -b B --trim --unwrap` reads the screen.
// - Sending `exit` + Enter closes the block, and the window too when the
//   block owned it (probe-verified).
//
// Rex has no agent-status sidebar API, so the reportAgentState family is a
// no-op here; the dispatcher (mux.ts) routes those to herdr only.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { interpretExitSidecar, sentinelEcho, sentinelPattern, shellEscape, type AgentReportState, type SurfacePlacement } from "./herdr.ts";

const REX_TIMEOUT_MS = 15_000;
const CAPTURE_TIMEOUT_MS = 30_000;
// Size probes are tiny JSON replies; a short timeout keeps a hung rex
// server from freezing the batch, since every spawn probes every candidate.
const SIZE_PROBE_TIMEOUT_MS = 2_000;

/** The rex CLI entry point, so tests can stub it and never run the real binary. */
type RexCli = (args: string[], timeout?: number) => string;

const defaultRexCli: RexCli = (args, timeout = REX_TIMEOUT_MS) =>
  execFileSync("rex", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout,
  });

// Injectable for tests: swapped via __rexTest__.setRexCli and restored with
// resetRexCli. Every rex call in this module goes through this binding.
let rexCli: RexCli = defaultRexCli;

/** True when this pi process runs inside a rex block. */
export function isRexAvailable(): boolean {
  return typeof process.env.REX_BLOCK === "string" && process.env.REX_BLOCK !== "";
}

export function isMuxAvailable(): boolean {
  return isRexAvailable();
}

export function muxSetupHint(): string {
  return "Start pi inside rex (`rex run -- pi`).";
}

// ── Surface creation ──

/** Parse `rex run --json` output into the new block id. Testable pure part. */
export function parseRunOutput(output: string): string {
  let parsed: any;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new Error(`Unexpected rex run output: ${output}`);
  }
  const id = parsed?.block_ids?.[0];
  if (typeof id !== "string" || id === "") {
    throw new Error(`Unexpected rex run output: ${output}`);
  }
  return id;
}

/**
 * Blocks this process created for `split`-placement subagents, so best-fit
 * placement can split the largest block we own instead of always halving
 * the pi block (measured 2026-12-16: repeated right-splits squeezed a live
 * block to 2 columns x 53 rows). Cleared by closeSurface; entries whose
 * size probe fails (closed by hand, malformed reply) are pruned so later
 * spawns do not re-probe them.
 */
const ownedBlocks = new Set<string>();

/** Parse `rex block call -b B size` output into pixel dimensions, or null.
 *
 * Ground truth (live probe 2026-12-16): the reply carries columns, rows,
 * cell_width_px and cell_height_px (plus owner/desired we do not need).
 * Pixel width is columns * cell_width_px, height rows * cell_height_px.
 * Testable pure part of the best-fit placement. */
export function parseBlockSize(
  output: string,
): { widthPx: number; heightPx: number } | null {
  let parsed: any;
  try {
    parsed = JSON.parse(output);
  } catch {
    return null;
  }
  const columns = parsed?.columns;
  const rows = parsed?.rows;
  const cellWidth = parsed?.cell_width_px;
  const cellHeight = parsed?.cell_height_px;
  if (
    typeof columns !== "number" ||
    typeof rows !== "number" ||
    typeof cellWidth !== "number" ||
    typeof cellHeight !== "number"
  ) {
    return null;
  }
  return { widthPx: columns * cellWidth, heightPx: rows * cellHeight };
}

export interface RexSplit {
  anchor: string;
  direction: "right" | "below";
}

/**
 * Pick the anchor and split direction for a new subagent block.
 *
 * The anchor is the candidate with the largest pixel area, and the cut goes
 * across the anchor's long axis: `right` when it is at least as wide as it
 * is tall, `below` otherwise (`rex run --split` accepts right, left, above,
 * below; verified via `rex run --help`). Splitting the largest block keeps
 * every block within 2x of every other instead of halving the pi block on
 * every spawn. Testable pure part; returns null when no candidate is usable.
 */
export function chooseRexSplit(
  candidates: { block: string; widthPx: number; heightPx: number }[],
): RexSplit | null {
  const target = [...candidates].sort(
    (a, b) => b.widthPx * b.heightPx - a.widthPx * a.heightPx,
  )[0];
  if (!target) return null;
  return {
    anchor: target.block,
    direction: target.widthPx >= target.heightPx ? "right" : "below",
  };
}

/**
 * Best-fit target for a split placement: the largest readable candidate
 * among the blocks this process created and this pi's own block (REX_BLOCK).
 * Owned blocks come first in the candidate list so an area tie splits a
 * subagent block instead of the pi block, the pane the user is typing in.
 *
 * Each candidate costs one read-only `rex block call -b B size` with a
 * short timeout, so a hung rex server cannot freeze the batch. A candidate
 * whose probe fails (closed block, malformed reply) is skipped and, when
 * owned, dropped from tracking so later spawns do not re-probe it.
 * REX_BLOCK is never in ownedBlocks, so pruning only affects blocks this
 * process created. A block in a window no client renders reports a default
 * 80 x 24 size (probe-verified), so best-fit only measures meaningfully for
 * blocks in a displayed window; a default-sized candidate simply loses to a
 * larger displayed one. Null means no candidate could be measured and the
 * caller must fall back to the fixed anchor. Cost: a spawn probes every
 * owned block, so a parallel batch of n costs O(n^2) size calls overall,
 * accepted, same shape as herdr's tiling, and each call is a small JSON
 * reply measured in milliseconds.
 */
function pickSplitTarget(): RexSplit | null {
  const candidates = [...ownedBlocks, process.env.REX_BLOCK].filter(
    (b): b is string => typeof b === "string" && b !== "",
  );
  const sized: { block: string; widthPx: number; heightPx: number }[] = [];
  for (const block of candidates) {
    let size: { widthPx: number; heightPx: number } | null = null;
    try {
      size = parseBlockSize(
        rexCli(["block", "call", "-b", block, "size"], SIZE_PROBE_TIMEOUT_MS),
      );
    } catch {
      // Closed, hung or unreadable block: fall through to prune it below.
    }
    if (size) {
      sized.push({ block, ...size });
    } else {
      // Unmeasured (probe threw or reply unparseable): stop tracking it so
      // later spawns skip it. No-op for REX_BLOCK, which is never owned.
      ownedBlocks.delete(block);
    }
  }
  return chooseRexSplit(sized);
}

/**
 * Create a new rex block for a subagent. Never steals focus (--focus=false),
 * matching herdr's createSurface contract.
 *
 * `split` (the default) places the block beside the best-fit anchor, the
 * largest of the subagent blocks this process created and this pi's own
 * block (REX_BLOCK), cut across its long axis (right when wide, below when
 * tall), in the anchor's window. Area ties go to a subagent block so the pi
 * pane is split last. When no candidate's size can be read it falls back to
 * the original fixed behavior: `--split=right` beside REX_BLOCK. If the
 * best-fit run fails (the anchor was closed by hand between the probe and
 * the run), it retries once with that same fixed fallback command line; a
 * second failure propagates. `tab` places it in a new window, unchanged.
 *
 * The block runs a zsh; the launch command is typed into it afterwards via
 * sendCommand/sendLongCommand, exactly like the herdr flow.
 */
export function createSurface(
  name: string,
  placement: SurfacePlacement = "split",
  cwd?: string,
): string {
  if (!isRexAvailable()) {
    throw new Error(`rex is required for subagents. ${muxSetupHint()}`);
  }
  const args = ["run", "--label", name, "--focus=false", "--json"];
  let bestFit = false;
  if (placement === "split") {
    const target = pickSplitTarget();
    if (target) {
      args.push(`--split=${target.direction}`, "-b", target.anchor);
      bestFit = true;
    } else {
      // No candidate size readable: exactly the pre-best-fit command line.
      args.push("--split=right");
      const anchor = process.env.REX_BLOCK;
      if (anchor) args.push("-b", anchor);
    }
  }
  if (cwd) args.push("--cwd", cwd);
  args.push("--", "zsh");
  let output: string;
  try {
    output = rexCli(args);
  } catch (err) {
    if (!bestFit) throw err;
    // The anchor can be closed by hand between the size probe and the run.
    // Retry once with the fixed fallback anchor: the pi block cannot be
    // closed while pi lives in it. A second failure propagates.
    const anchor = process.env.REX_BLOCK;
    if (!anchor) throw err;
    const fallback = [
      "run", "--label", name, "--focus=false", "--json",
      "--split=right", "-b", anchor,
    ];
    if (cwd) fallback.push("--cwd", cwd);
    fallback.push("--", "zsh");
    output = rexCli(fallback);
  }
  const block = parseRunOutput(output);
  if (placement === "split") ownedBlocks.add(block);
  return block;
}

// ── Command input ──

/**
 * Type a command into a block's shell and submit it.
 * `rex block send` types without a newline; `send-key enter` submits.
 */
export function sendCommand(surface: string, command: string): void {
  rexCli(["block", "send", "-b", surface, command]);
  rexCli(["block", "send-key", "-b", surface, "enter"]);
}

/**
 * Send a long command by writing it to a script file first, avoiding
 * terminal line-wrapping issues (same contract as herdr's sendLongCommand).
 * Returns the script path.
 */
export function sendLongCommand(
  surface: string,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  const scriptPath =
    options?.scriptPath ??
    join(
      tmpdir(),
      "pi-subagent-scripts",
      `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`,
    );
  mkdirSync(dirname(scriptPath), { recursive: true });

  const scriptParts = ["#!/bin/bash"];
  if (options?.scriptPreamble) {
    scriptParts.push(options.scriptPreamble.trimEnd());
  }
  scriptParts.push(command);

  writeFileSync(scriptPath, scriptParts.join("\n") + "\n", {
    mode: 0o755,
  });
  sendCommand(surface, `bash ${shellEscape(scriptPath)}`);
  return scriptPath;
}

// ── Screen reading ──

/**
 * Read a block's screen. `--unwrap` joins soft-wrapped rows so a narrow
 * block cannot split a sentinel across lines. The tail is kept (callers
 * regex over recent output), matching herdr readScreen's --lines bound.
 */
export function readScreen(surface: string, lines = 50): string {
  const out = rexCli(["capture", "-b", surface, "--trim", "--unwrap"], CAPTURE_TIMEOUT_MS);
  return out.trimEnd().split("\n").slice(-Math.max(1, lines)).join("\n");
}

// ── Busy detection ──

/**
 * The busy predicate, split out so it can be tested without a live block.
 * Idle ground truth: foreground.pid === child.pid (both the shell).
 * A reply missing either pid fails open — this gates a refusal.
 */
export function isBusyRexProcess(info: any): boolean {
  if (!info) return false;
  const foreground = info.foreground?.pid;
  const child = info.child?.pid;
  if (typeof foreground !== "number" || typeof child !== "number") return false;
  return foreground !== child;
}

/** True when a command is still running in this block. Fails open. */
export function paneBusy(surface: string): boolean {
  try {
    return isBusyRexProcess(JSON.parse(rexCli(["block", "call", "-b", surface, "process"])));
  } catch {
    return false;
  }
}

// ── Closing ──

/**
 * Close a block. Idempotent: closing a block that is already gone succeeds.
 *
 * Rex has no block-close CLI (only `rex window close`, which would take the
 * anchor's window with it for split placement), so the close is `exit` +
 * Enter: the shell exits and rex reaps the block, and the window too when
 * the block owned it (probe-verified). A ctrl+c first interrupts whatever
 * foreground process is still running, mirroring herdr's pane close killing
 * the pane's process. Best-effort, like herdr's closeSurface.
 */
export function closeSurface(surface: string): void {
  ownedBlocks.delete(surface);
  try {
    rexCli(["block", "send-key", "-b", surface, "ctrl+c"]);
  } catch {}
  try {
    rexCli(["block", "send", "-b", surface, "exit"]);
    rexCli(["block", "send-key", "-b", surface, "enter"]);
  } catch {
    // Already gone — the user closed it, or rex reaped it. Idempotent.
  }
}

// ── Exit polling ──

/** Does `rex block ls` still list this block? */
export function blockExists(surface: string): boolean {
  try {
    const blocks = JSON.parse(rexCli(["block", "ls", "--json"]));
    return Array.isArray(blocks?.blocks) &&
      blocks.blocks.some((b: any) => b?.block_id === surface);
  } catch {
    return false;
  }
}

/** The last sentinel match in captured text, or null. Capture group 1 is the exit code. */
export function matchSentinel(text: string, id: string): { exitCode: number } | null {
  const pattern = new RegExp(sentinelPattern(id), "g");
  const matches = [...text.matchAll(pattern)];
  const match = matches[matches.length - 1];
  return match ? { exitCode: parseInt(match[1], 10) } : null;
}

export interface PollResult {
  reason: "done" | "sentinel" | "error" | "timeout";
  exitCode: number;
  errorMessage?: string;
}

/**
 * Poll until the subagent exits. Same contract as herdr's pollForExit:
 * `.exit` sidecar first (error path), then the terminal sentinel for
 * clean-completion and crash detection.
 *
 * Rex has no server-side wait-output, so the sentinel is read from the
 * screen — but only after `rex block call process` says the shell is idle
 * (foreground === child), which keeps the per-tick cost one small JSON
 * call while the subagent runs instead of a full-screen capture.
 */
export async function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: {
    interval: number;
    doneId: string;
    sessionFile?: string;
    sentinelFile?: string;
    maxMs?: number;
    onTick?: (elapsed: number) => void;
  },
): Promise<PollResult> {
  let lastTick = Date.now();
  let elapsedMs = 0;
  const maxMs = options.maxMs ?? 6 * 60 * 60 * 1000;
  const maxTickGap = Math.max(30_000, 2 * options.interval);
  let goneAt: number | null = null;

  for (;;) {
    if (signal.aborted) {
      throw new Error("Aborted while waiting for subagent to finish");
    }

    const now = Date.now();
    const gap = now - lastTick;
    if (gap > 0 && gap <= maxTickGap) elapsedMs += gap;
    lastTick = now;

    // Fast path: .exit sidecar (written by the error path in subagent-done.ts)
    if (options.sessionFile) {
      try {
        const exitFile = `${options.sessionFile}.exit`;
        if (existsSync(exitFile)) {
          const data = JSON.parse(readFileSync(exitFile, "utf-8"));
          rmSync(exitFile, { force: true });
          return interpretExitSidecar(data);
        }
      } catch {}
    }

    // Claude sentinel file (written by plugin Stop hook)
    if (options.sentinelFile) {
      try {
        if (existsSync(options.sentinelFile)) {
          return { reason: "sentinel", exitCode: 0 };
        }
      } catch {}
    }

    // Terminal sentinel: only worth reading the screen once the shell is idle.
    let idle: boolean | null = null;
    try {
      idle = !isBusyRexProcess(JSON.parse(rexCli(["block", "call", "-b", surface, "process"])));
    } catch {
      idle = null;
    }
    if (idle === true) {
      const hit = matchSentinel(readScreen(surface, 200), options.doneId);
      if (hit) return { reason: "sentinel", exitCode: hit.exitCode };
    }

    // The block is gone: the user closed it, or rex reaped it. Not
    // necessarily a crash — only conclude after the sidecar checks above
    // have also come up empty for a full grace period.
    if (idle === null) {
      if (goneAt === null && !blockExists(surface)) goneAt = Date.now();
      if (goneAt !== null && Date.now() - goneAt > 2 * options.interval) {
        return {
          reason: "error",
          exitCode: 1,
          errorMessage: "Subagent block disappeared before it reported a result.",
        };
      }
    } else {
      goneAt = null;
    }

    if (elapsedMs > maxMs) {
      return {
        reason: "timeout",
        exitCode: 1,
        errorMessage: `Subagent still running after ${Math.round(maxMs / 60000)} minutes; giving up watching it.`,
      };
    }

    // Observation must never be able to terminate the thing it observes.
    try {
      options.onTick?.(Math.floor(elapsedMs / 1000));
    } catch {}

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("Aborted"));
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, options.interval);
      function onAbort() {
        clearTimeout(timer);
        reject(new Error("Aborted"));
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}

// ── Status reporting (no rex sidebar API; no-ops) ──

export function reportAgentState(
  _surface: string,
  _name: string,
  _state: AgentReportState,
  _message?: string,
): boolean {
  return true;
}

export function releaseAgentState(_surface: string, _name: string): boolean {
  return true;
}

export function reportAgentStateInBackground(
  _surface: string,
  _name: string,
  _state: AgentReportState,
  _message?: string,
  _scope = "",
  onResult?: (reported: boolean) => void,
): boolean {
  onResult?.(true);
  return true;
}

export function releaseAgentStateInBackground(
  _surface: string,
  _name: string,
  _scope = "",
  onResult?: (reported: boolean) => void,
): boolean {
  onResult?.(true);
  return true;
}

export function settleAgentStateInBackground(
  _surface: string,
  _name: string,
  _scope = "",
  onResult?: (reported: boolean) => void,
): boolean {
  onResult?.(true);
  return true;
}

export function cancelBackgroundAgentStates(): void {}

export const __rexTest__ = {
  isBusyRexProcess,
  matchSentinel,
  parseRunOutput,
  parseBlockSize,
  chooseRexSplit,
  setRexCli: (fn: RexCli) => {
    rexCli = fn;
  },
  resetRexCli: () => {
    rexCli = defaultRexCli;
  },
  resetOwnedBlocks: () => {
    ownedBlocks.clear();
  },
};
