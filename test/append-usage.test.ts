import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectUsageRecords, type SessionEntry } from "../pi-extension/subagents/session.ts";

describe("collectUsageRecords", () => {
  it("aggregates multiple turns for the same provider and model", () => {
    const entries: SessionEntry[] = [
      {
        type: "model_change",
        id: "m1",
        parentId: null,
        timestamp: "2026-12-03T00:00:00Z",
        provider: "ai-gw-anthropic",
        modelId: "claude-sonnet-4-6",
      } as unknown as SessionEntry,
      {
        type: "message",
        id: "a1",
        parentId: "m1",
        timestamp: "2026-12-03T00:00:01Z",
        message: {
          role: "assistant",
          provider: "ai-gw-anthropic",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "step 1" }],
          usage: {
            input: 100,
            output: 20,
            cacheRead: 50,
            cacheWrite: 10,
            totalTokens: 180,
            cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0.002, total: 0.033 },
          },
        },
      } as unknown as SessionEntry,
      {
        type: "message",
        id: "a2",
        parentId: "a1",
        timestamp: "2026-12-03T00:00:02Z",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "step 2" }],
          usage: {
            input: 200,
            output: 30,
            cacheRead: 100,
            cacheWrite: 0,
            totalTokens: 330,
            cost: { input: 0.02, output: 0.03, cacheRead: 0.002, cacheWrite: 0, total: 0.052 },
          },
        },
      } as unknown as SessionEntry,
    ];

    const records = collectUsageRecords(entries, "scout-1");
    assert.equal(records.length, 1);
    assert.equal(records[0].kind, "subagent");
    assert.equal(records[0].provider, "ai-gw-anthropic");
    assert.equal(records[0].model, "claude-sonnet-4-6");
    assert.equal(records[0].note, "scout-1");
    assert.equal(records[0].usage.input, 300);
    assert.equal(records[0].usage.output, 50);
    assert.equal(records[0].usage.cacheRead, 150);
    assert.equal(records[0].usage.cacheWrite, 10);
    assert.equal(records[0].usage.totalTokens, 510);
    assert.ok(Math.abs(records[0].usage.cost.total - 0.085) < 1e-9);
  });

  it("splits records by provider/model and skips zero-usage entries", () => {
    const entries: SessionEntry[] = [
      {
        type: "message",
        id: "a1",
        parentId: null,
        timestamp: "2026-12-03T00:00:01Z",
        message: {
          role: "assistant",
          provider: "ai-gw-openai",
          model: "gpt-5.4-mini",
          content: [{ type: "text", text: "hi" }],
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
        },
      } as unknown as SessionEntry,
      {
        type: "message",
        id: "a2",
        parentId: "a1",
        timestamp: "2026-12-03T00:00:02Z",
        message: {
          role: "assistant",
          provider: "ai-gw-openai",
          model: "gpt-5.4-mini",
          content: [{ type: "text", text: "ok" }],
          usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { total: 0.001 } },
        },
      } as unknown as SessionEntry,
      {
        type: "message",
        id: "a3",
        parentId: "a2",
        timestamp: "2026-12-03T00:00:03Z",
        message: {
          role: "assistant",
          provider: "ai-gw-anthropic",
          model: "claude-opus-4-7",
          content: [{ type: "text", text: "done" }],
          usage: { input: 50, output: 25, cacheRead: 0, cacheWrite: 0, totalTokens: 75, cost: { total: 0.01 } },
        },
      } as unknown as SessionEntry,
    ];

    const records = collectUsageRecords(entries);
    assert.equal(records.length, 2);
    assert.equal(records[0].model, "gpt-5.4-mini");
    assert.equal(records[1].model, "claude-opus-4-7");
    assert.equal(records[0].note, undefined);
  });
});
