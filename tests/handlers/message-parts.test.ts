import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { collectMessageParts } from "../../src/handlers/message-parts.ts";

describe("collectMessageParts", () => {
  it("excludes toolResult messages so deleted memory output is never fed as assistant text", () => {
    const entries = [
      { type: "message", message: { role: "user", content: [{ type: "text", text: "Clean up stale memories" }] } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Searching and removing stale entries." }] } },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "memory_search",
          content: [{ type: "text", text: "Found deleted entry: secret stale database credential rule" }],
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "memory_remove",
          content: "Removed: another deleted entry text",
        },
      },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "Done cleaning up." }] } },
    ];

    const parts = collectMessageParts(entries);
    assert.deepEqual(parts, [
      "[USER]: Clean up stale memories",
      "[ASSISTANT]: Searching and removing stale entries.",
      "[ASSISTANT]: Done cleaning up.",
    ]);
  });

  it("does not let excluded toolResult messages consume slots in recentMessages", () => {
    const entries = [
      { type: "message", message: { role: "user", content: "First question" } },
      { type: "message", message: { role: "assistant", content: "First answer" } },
      { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "Deleted memory dump 1" }] } },
      { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "Deleted memory dump 2" }] } },
    ];

    const parts = collectMessageParts(entries, 2);
    assert.deepEqual(parts, [
      "[USER]: First question",
      "[ASSISTANT]: First answer",
    ]);
  });

  it("preserves configured custom_message user entries while excluding toolResult", () => {
    const entries = [
      {
        type: "custom_message",
        customType: "team_note",
        content: "Remember this user directive",
        timestamp: "2026-09-10T00:00:00.000Z",
        display: true,
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          content: [{ type: "text", text: "raw tool output should be skipped" }],
        },
      },
      { type: "message", message: { role: "assistant", content: "Noted." } },
    ];

    const parts = collectMessageParts(entries, 0, ["team_note"]);
    assert.deepEqual(parts, [
      "[USER]: Remember this user directive",
      "[ASSISTANT]: Noted.",
    ]);
  });
});
