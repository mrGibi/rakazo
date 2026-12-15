import type { MessageBlock } from "@rakazo/contracts";
import { CATALOG_APPROVAL_TOOL, outgoingDraftAnswer } from "@rakazo/contracts";
import { expect, it } from "vitest";
import { buildApprovalAskBlock } from "../../approvals/approval-ask.js";
import { boundDirectApprovalRequest } from "../../approvals/approval-effect.js";
import { composioSessionToolBatch } from "../../providers/integration/composio/composio-batch.js";
import { spokenAction } from "./spoken-action.js";

type CardOptions = Parameters<typeof buildApprovalAskBlock>[4];

/** What is read out for the card this call would post. */
function spoken(
  kind: string,
  args: Record<string, unknown>,
  { options, toolName = kind, secrets = [] as string[], reviewReason = "" } = {} as {
    options?: CardOptions;
    toolName?: string;
    secrets?: string[];
    reviewReason?: string;
  },
) {
  const ask = buildApprovalAskBlock("effect", kind, args, secrets, {
    ...options,
    ...(reviewReason ? { reviewReason } : {}),
  }) as Extract<MessageBlock, { kind: "ask" }>;
  const route = { connectorId: "mcp", resourceId: "server", toolName };
  return spokenAction(ask, {
    id: "effect",
    kind,
    request: boundDirectApprovalRequest(route, args, CATALOG_APPROVAL_TOOL) as never,
    batchActions: null,
    reviewReason: reviewReason || null,
  });
}

const GMAIL_DRAFT: CardOptions = {
  allowOutgoingDraft: true,
  outgoingDraft: {
    kind: "email",
    source: "Gmail",
    keys: { to: "to", subject: "subject", body: "body" },
  },
};

it("reads out the recipient, subject and whole message, and allows exactly those", () => {
  const values = { to: "ania@example.test", subject: "Dziś", body: "Będę o 18.\nPa!" };
  expect(spoken("gmail_send", values, { options: GMAIL_DRAFT })).toEqual({
    text: "Email from Gmail\nTo: ania@example.test\nSubject: Dziś\nMessage: Będę o 18.\nPa!",
    passages: ["Dziś", "Będę o 18.\nPa!"],
    allow: outgoingDraftAnswer({ kind: "email", ...values }),
  });
});

it("reads out every value of another action, without why it was held", () => {
  const action = spoken(
    "calendar_create_event",
    { title: "Dentysta", start: "2026-12-16T18:00", notify: false },
    { reviewReason: "The time — was not given." },
  );
  expect(action).toEqual({
    text: "Allow Calendar create event → Dentysta?\nTitle: Dentysta\nStart: 2026-12-16T18:00\nNotify: No",
    passages: ["Title: Dentysta", "Start: 2026-12-16T18:00", "Notify: No"],
    allow: "allow",
  });
});

it.each<[string, ReturnType<typeof spoken>]>([
  ["a purchase", spoken("shop_checkout", { item: "Buty" })],
  ["a purchase behind another name", spoken("shop_do", { item: "Buty" }, { toolName: "pay_now" })],
  ["a command", spoken("user_computer_shell", { command: "rm -r notes" })],
  ["a change of the bot", spoken("update_bot", { name: "Nowy" })],
  ["a change the user must look at each time", spoken("set_child_instructions", { text: "x" })],
  [
    "a request that is asked about every time",
    spoken("notes_add", { text: "x" }, { options: { onceOnly: true } }),
  ],
  ["a hidden secret", spoken("notes_add", { text: "PIN 4821" }, { secrets: ["4821"] })],
  ["a long text", spoken("notes_add", { text: "słowo ".repeat(150) })],
  ["a link", spoken("notes_add", { text: "https://example.test/a1b2" })],
  ["nested values", spoken("notes_add", { text: "x", meta: { a: { b: 1 } } })],
])("leaves %s for the screen", (_what, action) => expect(action).toBeUndefined());

it("reads out a batch call only while none of its actions is for the screen", () => {
  const batch = composioSessionToolBatch("COMPOSIO_MULTI_EXECUTE_TOOL");
  const call = (slug: string) => {
    const args = { tools: [{ tool_slug: slug, arguments: { title: "Dentysta" } }] };
    const ask = buildApprovalAskBlock("effect", "COMPOSIO_MULTI_EXECUTE_TOOL", args, [], { batch });
    return spokenAction(ask as Extract<MessageBlock, { kind: "ask" }>, {
      id: "effect",
      kind: "COMPOSIO_MULTI_EXECUTE_TOOL",
      request: args,
      batchActions: [slug],
      reviewReason: null,
    });
  };
  expect(call("GOOGLECALENDAR_CREATE_EVENT")?.text).toContain("Dentysta");
  expect(call("STRIPE_CREATE_REFUND")).toBeUndefined();
});
