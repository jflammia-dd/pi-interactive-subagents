// Multiplexer dispatcher: routes the subagent extension's pane operations to
// herdr or rex, whichever hosts this pi process. herdr keeps priority (it is
// the host when HERDR_ENV=1); rex backs sessions running inside a rex block
// (REX_BLOCK set). Pure helpers (shellEscape, sentinelEcho/Pattern,
// canonicalSubagentName) are multiplexer-agnostic and stay in herdr.ts,
// re-exported here unchanged.

import * as herdrBackend from "./herdr.ts";
import * as rexBackend from "./rex.ts";
import type { AgentReportState, SurfacePlacement } from "./herdr.ts";

export type MuxHost = "herdr" | "rex" | null;

/** Which multiplexer hosts this pi process, if any. */
export function muxHostKind(): MuxHost {
  if (herdrBackend.isHerdrAvailable()) return "herdr";
  if (rexBackend.isRexAvailable()) return "rex";
  return null;
}

const isRex = (): boolean => muxHostKind() === "rex";

export function isMuxAvailable(): boolean {
  return isRex() ? rexBackend.isMuxAvailable() : herdrBackend.isMuxAvailable();
}

export function muxSetupHint(): string {
  return isRex() ? rexBackend.muxSetupHint() : herdrBackend.muxSetupHint();
}

export function createSurface(
  name: string,
  placement: SurfacePlacement = "split",
  cwd?: string,
): string {
  return isRex()
    ? rexBackend.createSurface(name, placement, cwd)
    : herdrBackend.createSurface(name, placement, cwd);
}

export function sendCommand(surface: string, command: string): void {
  if (isRex()) rexBackend.sendCommand(surface, command);
  else herdrBackend.sendCommand(surface, command);
}

export function sendLongCommand(
  surface: string,
  command: string,
  options?: { scriptPath?: string; scriptPreamble?: string },
): string {
  return isRex()
    ? rexBackend.sendLongCommand(surface, command, options)
    : herdrBackend.sendLongCommand(surface, command, options);
}

export function readScreen(surface: string, lines = 50, timeoutMs?: number): string {
  return isRex()
    ? rexBackend.readScreen(surface, lines, timeoutMs)
    : herdrBackend.readScreen(surface, lines);
}

export function paneBusy(surface: string): boolean {
  return isRex() ? rexBackend.paneBusy(surface) : herdrBackend.paneBusy(surface);
}

export type SurfaceCloseResult = rexBackend.SurfaceCloseResult;

/**
 * Close a pane and report the outcome. Never throws past a backend failure
 * it can name: rex verifies the block is gone (see rex.ts closeSurface).
 * herdr's close is one explicit `pane close` that treats every failure as
 * already gone, so its result is closed: true by that same contract.
 */
export async function closeSurface(surface: string): Promise<SurfaceCloseResult> {
  if (isRex()) return rexBackend.closeSurface(surface);
  herdrBackend.closeSurface(surface);
  return { surface, closed: true, attempts: 1 };
}

// ── Backstop pane sweep primitives ──
//
// The sweep (pane-sweep.ts) runs only on rex. herdr's closeSurface is already
// an explicit `pane close`, not typed input, so the 2026-12-16 leak does not
// occur there. herdr pane ids also restart at w1 in every herdr session, so a
// recorded id can name an unrelated live pane. Without a globally unique id
// and a process-name probe the gate cannot be made safe, so on herdr these
// report "unsupported" and the sweep does nothing.

/** True when this host supports the backstop sweep (rex only). */
export function supportsPaneSweep(): boolean {
  return isRex();
}

/** Pane ids the host lists, or null when unknown or unsupported. */
export function listSurfaces(): Set<string> | null {
  return isRex() ? rexBackend.listBlocks() : null;
}

/** True only when the pane's foreground is an idle shell. False on herdr. */
export function paneIdleShell(surface: string): boolean {
  return isRex() ? rexBackend.paneIdleShell(surface) : false;
}

export async function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: Parameters<typeof herdrBackend.pollForExit>[2],
): Promise<herdrBackend.PollResult> {
  return isRex()
    ? rexBackend.pollForExit(surface, signal, options)
    : herdrBackend.pollForExit(surface, signal, options);
}

// Status reporting: herdr's sidebar API. Rex has none, so the rex backend's
// implementations are no-ops and the dispatcher routes by host either way.

export function reportAgentState(
  surface: string,
  name: string,
  state: AgentReportState,
  message?: string,
): boolean {
  return isRex()
    ? rexBackend.reportAgentState(surface, name, state, message)
    : herdrBackend.reportAgentState(surface, name, state, message);
}

export function releaseAgentState(surface: string, name: string): boolean {
  return isRex()
    ? rexBackend.releaseAgentState(surface, name)
    : herdrBackend.releaseAgentState(surface, name);
}

export function reportAgentStateInBackground(
  surface: string,
  name: string,
  state: AgentReportState,
  message?: string,
  scope?: string,
  onResult?: (reported: boolean) => void,
): boolean {
  return isRex()
    ? rexBackend.reportAgentStateInBackground(surface, name, state, message, scope, onResult)
    : herdrBackend.reportAgentStateInBackground(surface, name, state, message, scope, onResult);
}

export function releaseAgentStateInBackground(
  surface: string,
  name: string,
  scope?: string,
  onResult?: (reported: boolean) => void,
): boolean {
  return isRex()
    ? rexBackend.releaseAgentStateInBackground(surface, name, scope, onResult)
    : herdrBackend.releaseAgentStateInBackground(surface, name, scope, onResult);
}

export function settleAgentStateInBackground(
  surface: string,
  name: string,
  scope?: string,
  onResult?: (reported: boolean) => void,
): boolean {
  return isRex()
    ? rexBackend.settleAgentStateInBackground(surface, name, scope, onResult)
    : herdrBackend.settleAgentStateInBackground(surface, name, scope, onResult);
}

export function cancelBackgroundAgentStates(): void {
  if (isRex()) rexBackend.cancelBackgroundAgentStates();
  else herdrBackend.cancelBackgroundAgentStates();
}

// ── Host-agnostic environment helpers ──

/**
 * This pi process's own pane id: herdr's HERDR_PANE_ID, or the rex block
 * id from REX_BLOCK. Used for "is this pane mine" ownership checks.
 */
export function muxPaneId(): string | undefined {
  return process.env.HERDR_PANE_ID ?? process.env.REX_BLOCK;
}

/**
 * A stable per-host-session identifier for launch-identity scoping:
 * herdr's HERDR_SESSION, or rex's REX_SERVER socket path. Rex block ids
 * are globally unique, so this only needs to separate host sessions.
 */
export function muxSessionId(): string {
  return process.env.HERDR_SESSION ?? process.env.REX_SERVER ?? "";
}

export { shellEscape, sentinelEcho, sentinelPattern, canonicalSubagentName } from "./herdr.ts";
export type { AgentReportState, SurfacePlacement } from "./herdr.ts";

export const __muxTest__ = { muxHostKind, muxPaneId, muxSessionId };
