/**
 * A stateful stand-in for the rex CLI, installed through
 * __rexTest__.setRexCli so no test ever runs the real binary.
 *
 * Shapes copied from live runs against rex (2026-12-16, Rex Server 2275):
 * - `rex block ls --json` prints {"blocks":[{"block_id","label",...}]}.
 * - `rex block close B` prints nothing and exits 0 when B exists; it exits 3
 *   with `Error: block target "B" not found` on stderr when B is gone.
 *   execFileSync surfaces that as an Error whose `status` is 3 and whose
 *   message carries the stderr text.
 * - `rex block call -b B process` prints {last_exit, child, foreground,...};
 *   an idle shell has foreground.pid === child.pid.
 * - `rex block send` and `send-key` print nothing.
 *
 * Typed input (`block send`, `block send-key`) is recorded and ignored, which
 * models the 2026-12-16 failure: an `exit` typed into the block never reached
 * its shell and the block survived.
 */

export interface FakeBlock {
  id: string;
  label?: string;
  childPid?: number;
  childName?: string;
  fgPid?: number;
  fgName?: string;
  screen?: string;
  /** Number of `block close` calls to accept without removing the block. */
  ignoreCloses?: number;
  /** Called on each `capture` of this block, before the screen is returned. */
  onCapture?: (block: FakeBlock) => void;
}

export interface FakeRex {
  cli: (args: string[], timeout?: number) => string;
  calls: string[][];
  listed(id: string): boolean;
  setLsFails(fails: boolean): void;
  closeCalls(id?: string): string[][];
}

function cliError(args: string[], status: number, stderr: string): Error {
  const err = new Error(`Command failed: rex ${args.join(" ")}\n${stderr}`) as Error & {
    status?: number;
    stderr?: string;
  };
  err.status = status;
  err.stderr = stderr;
  return err;
}

export function makeFakeRex(blocks: FakeBlock[]): FakeRex {
  const live = new Map<string, FakeBlock>(blocks.map((b) => [b.id, { ...b }]));
  const calls: string[][] = [];
  let lsFails = false;

  const cli = (args: string[]): string => {
    calls.push(args);
    const [a0, a1] = args;
    if (a0 === "block" && a1 === "ls") {
      if (lsFails) throw cliError(args, 1, "Error: connection refused");
      return JSON.stringify({
        blocks: [...live.values()].map((b) => ({ block_id: b.id, label: b.label ?? "" })),
      });
    }
    if (a0 === "block" && a1 === "close") {
      for (const id of args.slice(2)) {
        const block = live.get(id);
        if (!block) throw cliError(args, 3, `Error: block target "${id}" not found\n`);
        if ((block.ignoreCloses ?? 0) > 0) {
          block.ignoreCloses = (block.ignoreCloses ?? 0) - 1;
          continue;
        }
        live.delete(id);
      }
      return "";
    }
    if (a0 === "block" && (a1 === "send" || a1 === "send-key")) {
      const id = args[3];
      if (!live.has(id)) throw cliError(args, 3, `Error: block target "${id}" not found\n`);
      return "";
    }
    if (a0 === "block" && a1 === "call" && args[4] === "process") {
      const block = live.get(args[3]);
      if (!block) throw cliError(args, 3, `Error: block target "${args[3]}" not found\n`);
      const childPid = block.childPid ?? 1000;
      return JSON.stringify({
        last_exit: null,
        child: { pid: childPid, name: block.childName ?? "zsh" },
        foreground: { pid: block.fgPid ?? childPid, name: block.fgName ?? block.childName ?? "zsh" },
      });
    }
    if (a0 === "capture") {
      const block = live.get(args[2]);
      if (!block) throw cliError(args, 3, `Error: block target "${args[2]}" not found\n`);
      block.onCapture?.(block);
      return (block.screen ?? "") + "\n";
    }
    throw new Error(`unexpected rex call in test: rex ${args.join(" ")}`);
  };

  return {
    cli,
    calls,
    listed: (id) => live.has(id),
    setLsFails: (fails) => {
      lsFails = fails;
    },
    closeCalls: (id) =>
      calls.filter((c) => c[0] === "block" && c[1] === "close" && (id === undefined || c.includes(id))),
  };
}
