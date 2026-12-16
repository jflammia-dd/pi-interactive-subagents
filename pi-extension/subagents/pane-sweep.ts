// Backstop sweep for subagent panes left open after their run finished.
//
// closeSurface (rex.ts) is the primary close and verifies its own result.
// This sweep catches what still slips through: a close whose verification
// failed, a block reopened by a crash path or a block from an earlier run of
// this same session (after /reload or a resume). It runs after every
// delivered subagent result and on session_shutdown.
//
// A block is closed only when ALL of these hold, checked cheapest first:
//   1. it is named by an entry in THIS session's subagent-registry.json;
//   2. the entry is not marked keepOpen (a timed-out run handed to the user);
//   3. it is not this pi's own pane (REX_BLOCK);
//   4. the entry was recorded under this host session (REX_SERVER);
//   5. no run in this process occupies it (the caller's isRunningSurface);
//   6. `rex block ls` lists it (an unreadable list closes nothing);
//   7. its foreground process is an idle shell (fails closed);
//   8. the run finished: its session file exists, or the run id last seen on
//      this surface has its exit sentinel on screen;
//   9. the screen was saved to pane-captures/<label>.txt.
// Gates 5 and 7 are re-checked right before the close.
//
// Gate 5 deliberately tightens "sentinel seen OR not running": a run still in
// runningSubagents is never swept even with its sentinel on screen, because
// its own watcher is about to read that screen (the Claude path scrapes it
// for the result) and close it through closeSurface.
//
// Rex only. See mux.ts for why herdr has no safe equivalent; there the sweep
// returns an empty report without calling the multiplexer.

import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  closeSurface,
  listSurfaces,
  muxPaneId,
  muxSessionId,
  paneIdleShell,
  readScreen,
  sentinelPattern,
  supportsPaneSweep,
} from "./mux.ts";
import { readNameRegistry } from "./session.ts";

export interface SweepOptions {
  /** This spawner session's artifact dir (hosts subagent-registry.json). */
  artifactDir: string;
  /** True when a run in this process still occupies the surface. */
  isRunningSurface: (surface: string) => boolean;
  /** Run id of the last run this process finished on the surface, if known. */
  lastRunIdFor?: (surface: string) => string | undefined;
}

export type SweepSkipReason =
  | "no-surface"
  | "kept-open"
  | "own-pane"
  | "other-host-session"
  | "running"
  | "not-listed"
  | "not-idle-shell"
  | "not-finished";

export interface SweepReport {
  supported: boolean;
  closed: { name: string; surface: string; capture: string }[];
  skipped: { name: string; surface?: string; reason: SweepSkipReason }[];
  failed: { name: string; surface: string; error: string }[];
}

/** Lines of scrollback kept in a capture. readScreen keeps the tail. */
const CAPTURE_LINES = 2000;

/**
 * Capture timeout for the sweep. Much shorter than readScreen's 30 s poll
 * default: the sweep runs on the extension host's event loop during result
 * delivery, so a rex server that answers ls and process but wedges on
 * capture must not stall the UI for 30 s per stale block.
 */
const SWEEP_CAPTURE_TIMEOUT_MS = 5_000;

/** A filesystem-safe capture label. Registry names are canonical already. */
function captureLabel(name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return safe || "subagent";
}

/** pane-captures/<label>.txt, or a timestamped sibling when that exists. */
function capturePath(artifactDir: string, name: string): string {
  const dir = join(artifactDir, "pane-captures");
  mkdirSync(dir, { recursive: true });
  const label = captureLabel(name);
  const plain = join(dir, `${label}.txt`);
  return existsSync(plain) ? join(dir, `${label}-${Date.now()}.txt`) : plain;
}

function hasSentinel(screen: string, runId: string): boolean {
  return new RegExp(sentinelPattern(runId)).test(screen);
}

/**
 * One sweep over this session's registry. Never throws: every failure lands
 * in the report, and the caller only logs it.
 */
export async function sweepStalePanes(opts: SweepOptions): Promise<SweepReport> {
  const report: SweepReport = { supported: supportsPaneSweep(), closed: [], skipped: [], failed: [] };
  if (!report.supported) return report;

  const registry = readNameRegistry(opts.artifactDir);
  const names = Object.keys(registry);
  if (names.length === 0) return report;

  const ownPane = muxPaneId();
  const hostSession = muxSessionId();
  let listed: Set<string> | null | undefined;
  const seen = new Set<string>();

  for (const name of names) {
    const entry = registry[name];
    const surface = typeof entry?.surface === "string" && entry.surface !== "" ? entry.surface : undefined;
    const skip = (reason: SweepSkipReason) => report.skipped.push({ name, surface, reason });
    if (!surface) { skip("no-surface"); continue; }
    if (seen.has(surface)) continue;
    seen.add(surface);
    if (entry.keepOpen) { skip("kept-open"); continue; }
    if (ownPane && surface === ownPane) { skip("own-pane"); continue; }
    if ((entry.herdrSession ?? "") !== hostSession) { skip("other-host-session"); continue; }
    if (opts.isRunningSurface(surface)) { skip("running"); continue; }

    // One listing per sweep. Unreadable means nothing can be confirmed, so
    // nothing is closed. The failure is recorded once for the whole sweep,
    // not once per entry: with rex down every remaining entry fails on the
    // same unreadable list, and a session-long registry at shutdown would
    // otherwise log one identical line per finished subagent.
    if (listed === undefined) listed = listSurfaces();
    if (listed === null) {
      report.failed.push({ name, surface, error: "block list unreadable; nothing closed" });
      return report;
    }
    if (!listed.has(surface)) { skip("not-listed"); continue; }
    if (!paneIdleShell(surface)) { skip("not-idle-shell"); continue; }

    const sessionDone = typeof entry.sessionFile === "string" && existsSync(entry.sessionFile);
    const runId = sessionDone ? undefined : opts.lastRunIdFor?.(surface);
    if (!sessionDone && !runId) { skip("not-finished"); continue; }

    let screen: string;
    try {
      screen = readScreen(surface, CAPTURE_LINES, SWEEP_CAPTURE_TIMEOUT_MS);
    } catch (err: any) {
      report.failed.push({ name, surface, error: `screen capture failed: ${err?.message ?? err}` });
      continue;
    }
    if (!sessionDone && !hasSentinel(screen, runId!)) { skip("not-finished"); continue; }

    // The capture took a CLI round trip: confirm nothing started in between.
    if (opts.isRunningSurface(surface)) { skip("running"); continue; }
    if (!paneIdleShell(surface)) { skip("not-idle-shell"); continue; }

    let capture: string;
    try {
      capture = capturePath(opts.artifactDir, name);
      writeFileSync(capture, screen.endsWith("\n") ? screen : `${screen}\n`, "utf8");
    } catch (err: any) {
      report.failed.push({ name, surface, error: `could not save the screen: ${err?.message ?? err}` });
      continue;
    }

    const result = await closeSurface(surface);
    if (result.closed) report.closed.push({ name, surface, capture });
    else report.failed.push({ name, surface, error: result.error ?? "close not confirmed" });
  }
  return report;
}

// Sweeps are serialized: a result delivered while a sweep runs queues one
// more sweep behind it instead of racing it over the same blocks.
let chain: Promise<unknown> = Promise.resolve();

/**
 * Queue a sweep behind any in flight. Logs one line when it closed or failed
 * to close something. Never rejects.
 */
export function schedulePaneSweep(opts: SweepOptions): Promise<SweepReport | null> {
  const run = chain.then(async () => {
    try {
      const report = await sweepStalePanes(opts);
      if (report.closed.length > 0) {
        console.error(
          `[subagents] pane sweep closed ${report.closed.length} leftover block(s): ` +
            report.closed.map((c) => `${c.name} (${c.surface}, screen saved to ${c.capture})`).join(", "),
        );
      }
      for (const f of report.failed) {
        console.error(`[subagents] pane sweep left ${f.name} (${f.surface}) open: ${f.error}`);
      }
      return report;
    } catch (err: any) {
      console.error(`[subagents] pane sweep failed: ${err?.message ?? err}`);
      return null;
    }
  });
  chain = run;
  return run;
}
