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
// - `rex block close B` (positional id; live probe 2026-12-16, Rex Server
//   2275) removes the block, and the window too when the block owned it. A
//   `sleep 600` in the block's foreground was gone after the close, so the
//   close tears down the foreground process as well. On a block that is
//   already gone it exits 3 with `Error: block target "B" not found`.
// - Typed input is not a close: on 2026-12-16 a finished subagent's block
//   survived with an idle zsh after `exit` was typed into it.
//
// Rex has no agent-status sidebar API, so the reportAgentState family is a
// no-op here; the dispatcher (mux.ts) routes those to herdr only.

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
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
 * timeoutMs defaults to the 30 s poll budget; callers that run on the
 * extension host's event loop (the pane sweep) pass a shorter one.
 */
export function readScreen(surface: string, lines = 50, timeoutMs = CAPTURE_TIMEOUT_MS): string {
  const out = rexCli(["capture", "-b", surface, "--trim", "--unwrap"], timeoutMs);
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

// ── Block listing ──

/**
 * The ids `rex block ls --json` lists, or null when the list cannot be read
 * (rex server down, malformed reply). Null is not "no blocks": callers that
 * gate a close on it must treat null as unknown.
 */
export function listBlocks(): Set<string> | null {
  try {
    const parsed = JSON.parse(rexCli(["block", "ls", "--json"]));
    if (!Array.isArray(parsed?.blocks)) return null;
    const ids = new Set<string>();
    for (const b of parsed.blocks) {
      if (typeof b?.block_id === "string") ids.add(b.block_id);
    }
    return ids;
  } catch {
    return null;
  }
}

/** Tri-state listing check: true listed, false not listed, null unknown. */
export function blockListed(surface: string): boolean | null {
  const ids = listBlocks();
  return ids === null ? null : ids.has(surface);
}

/**
 * Does `rex block ls` still list this block? An unreadable list counts as
 * gone, which is what pollForExit's disappearance grace period wants. The
 * close verification uses blockListed instead, so an unreadable list there
 * is reported as unconfirmed rather than as a successful close.
 */
export function blockExists(surface: string): boolean {
  return blockListed(surface) === true;
}

// ── Closing ──

/** Outcome of closeSurface, so the caller can record a block left open. */
export interface SurfaceCloseResult {
  surface: string;
  /** True once the block is confirmed absent from `rex block ls`. */
  closed: boolean;
  /** `rex block close` calls issued (1, or 2 after a retry). */
  attempts: number;
  /** Why the close is not confirmed, when closed is false. */
  error?: string;
}

// Each close attempt polls `rex block ls` for up to verifyMs, so the whole
// close is bounded at about 2 s (two attempts). The live probe saw the block
// gone on the first listing after the close, so the window is slack for a
// loaded server, not an expected wait. Injectable for tests.
const DEFAULT_CLOSE_TIMING = { verifyMs: 1_000, pollMs: 100 };
let closeTiming = { ...DEFAULT_CLOSE_TIMING };

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** True when a failed `rex block close` says the block is already gone. */
function isNotFoundError(err: any): boolean {
  if (err?.status === 3) return true;
  const text = `${err?.message ?? ""}\n${err?.stderr ?? ""}`;
  return /not found/i.test(text);
}

/** Poll until the block is unlisted or the window ends. */
async function waitUntilUnlisted(surface: string): Promise<boolean | null> {
  const deadline = Date.now() + closeTiming.verifyMs;
  let state = blockListed(surface);
  while (state !== false && Date.now() < deadline) {
    await sleep(closeTiming.pollMs);
    state = blockListed(surface);
  }
  return state;
}

/**
 * Close a block with the explicit `rex block close <id>` call, verify it is
 * gone and report the outcome. Idempotent: a block that is already gone
 * counts as closed. Never throws, because a close failure must not drop a
 * finished subagent's result.
 *
 * No ctrl+c first, and no typed `exit`. The live probe showed `block close`
 * removes a block whose foreground is still running (the process was gone
 * afterwards), so an interrupt adds nothing. Root cause of the 2026-12-16
 * leak: on an error run the child pi writes `${sessionFile}.exit`
 * (subagent-done.ts) before it shuts down, and pollForExit's fast path
 * returns on that sidecar immediately, so the old typed close landed in a
 * still-running pi. pi consumed the ctrl+c and `exit` as prompt input, exited
 * on its own and left an idle zsh, so the block stayed listed.
 *
 * Each attempt polls `rex block ls` for about 1 s. A block still listed after
 * the first attempt gets one retry. If it is still listed after the retry,
 * or the list cannot be read, one console.error line names the block and the
 * result carries the reason. The backstop sweep will try again later.
 */
export async function closeSurface(surface: string): Promise<SurfaceCloseResult> {
  ownedBlocks.delete(surface);
  let lastError: string | undefined;
  let lastState: boolean | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      rexCli(["block", "close", surface]);
    } catch (err: any) {
      if (!isNotFoundError(err)) {
        lastError = String(err?.message ?? err).trim().split("\n").slice(0, 2).join(" ");
      }
    }
    lastState = await waitUntilUnlisted(surface);
    if (lastState === false) return { surface, closed: true, attempts: attempt };
  }
  const error =
    lastState === null
      ? `could not confirm the close: rex block ls was unreadable${lastError ? ` (close: ${lastError})` : ""}`
      : `still listed after 2 close attempts${lastError ? ` (close: ${lastError})` : ""}`;
  console.error(`[subagents] rex block ${surface} left open: ${error}`);
  return { surface, closed: false, attempts: 2, error };
}

// ── Idle-shell gate for the backstop sweep ──

const SHELL_NAMES = new Set(["zsh", "bash", "sh", "dash", "fish", "ksh", "tcsh", "csh"]);

/** Process name without a login-shell dash or a directory. */
function baseProcessName(name: unknown): string {
  if (typeof name !== "string") return "";
  return name.replace(/^-/, "").split("/").pop() ?? "";
}

/**
 * True only when the block's foreground process is its own shell and that
 * shell is a known shell binary. Fails CLOSED: an unreadable or partial
 * reply is not idle. isBusyRexProcess fails open because it gates a refusal
 * (resume), so this adds the strict field checks a close gate needs and then
 * reuses it for the pid comparison.
 */
export function isIdleShellProcess(info: any): boolean {
  if (!info) return false;
  if (typeof info.foreground?.pid !== "number" || typeof info.child?.pid !== "number") return false;
  if (isBusyRexProcess(info)) return false;
  return SHELL_NAMES.has(baseProcessName(info.child?.name));
}

/** Live probe of isIdleShellProcess for one block. False on any error. */
export function paneIdleShell(surface: string): boolean {
  try {
    return isIdleShellProcess(JSON.parse(rexCli(["block", "call", "-b", surface, "process"])));
  } catch {
    return false;
  }
}

// ── Exit polling ──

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
 * How long a subagent's pane must sit at an idle shell, with its session file
 * unchanged for at least as long, before pollForExit stops waiting for a
 * result that is never coming. Long enough to cover a shell that has not yet
 * handed the foreground to the typed pi command and a provider retry backoff
 * (pi is the foreground during those, so the pane is busy anyway).
 */
const DEFAULT_IDLE_GRACE_MS = 10 * 60 * 1000;

/** A short human duration: seconds under a minute, whole minutes above. */
function durationText(ms: number): string {
  if (ms < 60_000) {
    const s = Math.max(0, Math.round(ms / 1000));
    return `${s} second${s === 1 ? "" : "s"}`;
  }
  const m = Math.round(ms / 60_000);
  return `${m} minute${m === 1 ? "" : "s"}`;
}

/**
 * Age of the session file in ms, Infinity when it does not exist (pi never
 * started, so nothing will ever write it) and null when it cannot be read for
 * another reason. Null fails closed: the watchdog never fires on it.
 */
function sessionFileAgeMs(sessionFile: string | undefined, now: number): number | null {
  if (!sessionFile) return Infinity;
  try {
    return now - statSync(sessionFile).mtimeMs;
  } catch (err: any) {
    return err?.code === "ENOENT" ? Infinity : null;
  }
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
 *
 * Liveness watchdog: a pi that died without echoing the sentinel (the screen
 * was cleared, the launch command never ran, the shell lost the trailing
 * `; echo`) leaves the pane at an idle shell with no result, and the wait
 * would otherwise run to maxMs (6 hours, and forever on the reconcile
 * watch). The wait ends with a synthetic error when ALL of these hold:
 *   - the pane has been a confirmed idle shell (isIdleShellProcess, which
 *     fails closed) on every tick for at least idleGraceMs of counted time;
 *   - the session file is missing or its mtime is at least idleGraceMs old;
 *   - no exit sentinel is on screen and no `.exit` sidecar or result
 *     (sentinelFile) exists, all checked earlier on the same tick.
 * The continuous idle stretch matters: a resumed run has an hours-old session
 * file, and its shell is idle for a moment before the typed pi command takes
 * the foreground. Idle time is counted with the same gap rule as elapsedMs,
 * so a laptop sleep does not count toward the grace period.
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
    /** Watchdog grace period; defaults to DEFAULT_IDLE_GRACE_MS. */
    idleGraceMs?: number;
    onTick?: (elapsed: number) => void;
  },
): Promise<PollResult> {
  let lastTick = Date.now();
  let elapsedMs = 0;
  const maxMs = options.maxMs ?? 6 * 60 * 60 * 1000;
  const maxTickGap = Math.max(30_000, 2 * options.interval);
  const idleGraceMs =
    typeof options.idleGraceMs === "number" && Number.isFinite(options.idleGraceMs) && options.idleGraceMs >= 0
      ? options.idleGraceMs
      : DEFAULT_IDLE_GRACE_MS;
  let goneAt: number | null = null;
  // Counted time the pane has been a confirmed idle shell on every tick;
  // null while it is not (busy, unreadable or gone).
  let idleShellMs: number | null = null;

  for (;;) {
    if (signal.aborted) {
      throw new Error("Aborted while waiting for subagent to finish");
    }

    const now = Date.now();
    const gap = now - lastTick;
    const countedGap = gap > 0 && gap <= maxTickGap ? gap : 0;
    elapsedMs += countedGap;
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
    let processInfo: any = undefined;
    try {
      processInfo = JSON.parse(rexCli(["block", "call", "-b", surface, "process"]));
      idle = !isBusyRexProcess(processInfo);
    } catch {
      idle = null;
    }
    if (idle === true) {
      const hit = matchSentinel(readScreen(surface, 200), options.doneId);
      if (hit) return { reason: "sentinel", exitCode: hit.exitCode };
    }

    // Liveness watchdog (see the function comment). Every result source was
    // checked above on this tick, so reaching here means none exists.
    if (idle === true && isIdleShellProcess(processInfo)) {
      idleShellMs = idleShellMs === null ? 0 : idleShellMs + countedGap;
      if (idleShellMs >= idleGraceMs) {
        const age = sessionFileAgeMs(options.sessionFile, Date.now());
        if (age !== null && age >= idleGraceMs) {
          const sessionNote = age === Infinity
            ? "there is no session file"
            : `its session file has not changed for ${durationText(age)}`;
          return {
            reason: "error",
            exitCode: 1,
            errorMessage:
              `Subagent finished without persisting a result: its pane has been an idle shell for ` +
              `${durationText(idleShellMs)} with no exit sentinel, .exit sidecar or result file, and ${sessionNote}.`,
          };
        }
      }
    } else {
      idleShellMs = null;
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
  DEFAULT_IDLE_GRACE_MS,
  durationText,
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
  isIdleShellProcess,
  setCloseTiming: (timing: { verifyMs: number; pollMs: number }) => {
    closeTiming = { ...timing };
  },
  resetCloseTiming: () => {
    closeTiming = { ...DEFAULT_CLOSE_TIMING };
  },
};
