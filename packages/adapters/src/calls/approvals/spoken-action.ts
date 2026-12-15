import { isDeepStrictEqual } from "node:util";
import type { JobPublisher } from "@rakazo/adapter-kit";
import type { Actor, MessageBlock } from "@rakazo/contracts";
import { CATALOG_APPROVAL_TOOL, isBuiltinToolName, outgoingDraftAnswer } from "@rakazo/contracts";
import {
  isApprovalAskBlock,
  REDACTED_MARKER,
  resolveActionApprovalDetail,
  toolAllowsStandingApproval,
} from "@rakazo/core";
import type { Prisma, PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  findAutoReviewPreference,
  PENDING_ASK_SCAN,
  pendingAskIn,
  storedBatchActions,
} from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import { approvalRequestRoute } from "../../approvals/approval-effect.js";
import { wakeRun } from "../../runs/wakeups/wake-run.js";

type AskBlock = Extract<MessageBlock, { kind: "ask" }>;

/** One action that waits for approval, in the only words it can be approved in by voice. */
export interface SpokenAction {
  runId: string;
  messageId: string;
  effectId: string;
  /** What the caller has to hear, built here from the stored card and never by a model. */
  text: string;
  /** The parts of `text` that have to be heard word for word. */
  passages: string[];
  /** The answer that allows the action exactly as read. */
  allow: string;
}

/** What became of a decision: `changed` is another card by now, `refused` may not be decided here. */
export type SpokenDecision = "done" | "changed" | "gone" | "refused";

/** A longer text is not heard attentively to its end, and the model may not read all of it. */
const MAX_SPOKEN_ACTION_CHARS = 600;
/** Built-ins act on the bot, its settings and the user's computer; only these are everyday ones. */
const SPOKEN_BUILTIN_TOOLS = new Set(["send_email", "create_calendar_event", "create_reminder"]);
/** Nested values, links and markup cannot be read out faithfully. */
const UNSPEAKABLE = /: (?:\{|\[\{)|https?:\/\/|<\/[a-z]+>|<br/i;

/** Whether the user lets actions be approved by voice, in the settings that apply in this Space. */
export async function spokenApprovalsAllowed(prisma: PrismaClient, actor: Actor): Promise<boolean> {
  return (await findAutoReviewPreference(prisma, actor))?.spokenApprovals ?? false;
}

/** Answers the card the way a tap on it does, if it still asks for exactly what was read out. */
export async function decideSpokenAction(
  deps: { prisma: PrismaClient; events: ThreadEvents; jobs: JobPublisher },
  actor: Actor,
  threadId: string,
  action: SpokenAction,
  allow: boolean,
): Promise<SpokenDecision> {
  const { prisma, events, jobs } = deps;
  const { spaceId, userId } = actor;
  const { runId } = action;
  if (!(await spokenApprovalsAllowed(prisma, actor))) return "refused";
  const current = await loadSpokenAction(prisma, { spaceId, threadId, runId });
  if (!current) return "gone";
  if (!isDeepStrictEqual(current, action)) return "changed";
  const answered = await events.answerRunInput({
    spaceId,
    threadId,
    runId,
    messageId: action.messageId,
    answeredByUserId: userId,
    answer: allow ? action.allow : "deny",
    spoken: true,
  });
  if (!answered) return "gone";
  await bestEffort("live-voice.wake-decided-run", wakeRun(jobs, runId));
  return "done";
}

/** The card this run waits on, when its action can be approved by voice at all. */
export async function loadSpokenAction(
  prisma: PrismaClient,
  input: { spaceId: string; threadId: string; runId: string },
): Promise<SpokenAction | undefined> {
  const messages = await prisma.message.findMany({
    where: { threadId: input.threadId, runId: input.runId, role: "bot" },
    orderBy: { seq: "desc" },
    take: PENDING_ASK_SCAN,
    select: { id: true, blocks: true },
  });
  for (const message of messages) {
    const ask = pendingAskIn(message)?.ask;
    if (!ask) continue;
    if (!isApprovalAskBlock(ask)) return undefined;
    const effect = await prisma.externalEffect.findFirst({
      where: {
        id: ask.approvalEffectId,
        spaceId: input.spaceId,
        runId: input.runId,
        status: "intended",
      },
    });
    const spoken = effect ? spokenAction(ask, effect) : undefined;
    return spoken && { ...spoken, runId: input.runId, messageId: message.id, effectId: effect!.id };
  }
  return undefined;
}

/** What is read out for a card, or nothing when it has to be approved on the screen. */
export function spokenAction(
  ask: AskBlock,
  effect: {
    id: string;
    kind: string;
    request: Prisma.JsonValue;
    batchActions: Prisma.JsonValue;
    reviewReason: string | null;
  },
): Pick<SpokenAction, "text" | "passages" | "allow"> | undefined {
  if (!mayApproveByVoice(ask, effect)) return undefined;
  const spoken = ask.outgoingDraft ? spokenDraft(ask.outgoingDraft) : spokenCard(ask, effect);
  const unfaithful =
    spoken.text.length > MAX_SPOKEN_ACTION_CHARS ||
    spoken.text.includes("…") ||
    spoken.text.includes(REDACTED_MARKER) ||
    UNSPEAKABLE.test(spoken.text);
  return unfaithful ? undefined : spoken;
}

function mayApproveByVoice(
  ask: AskBlock,
  effect: Pick<Prisma.ExternalEffectGetPayload<object>, "id" | "kind" | "request" | "batchActions">,
): boolean {
  // Payments, settings and commands have cards of their own.
  if (ask.receipt || ask.instructionUpdate || ask.routineUpdate || ask.detailFormat === "code")
    return false;
  // A card that never offers a standing rule asks about something that needs a look every time.
  if (!ask.outgoingDraft && !ask.actions?.some(({ id }) => id === "always")) return false;
  const batch = storedBatchActions(effect.batchActions, effect.id);
  const tools = [
    effect.kind,
    approvalRequestRoute(effect.request, CATALOG_APPROVAL_TOOL)?.toolName ?? effect.kind,
    ...(batch ?? []).map((action) => (typeof action === "string" ? action : action.path)),
  ];
  return tools.every(
    (tool) =>
      toolAllowsStandingApproval(tool) &&
      (!isBuiltinToolName(tool) || SPOKEN_BUILTIN_TOOLS.has(tool)) &&
      !isPurchase(tool),
  );
}

function isPurchase(toolName: string): boolean {
  const { decision } = resolveActionApprovalDetail({
    toolName,
    rules: [{ effect: "deny", matchKind: "category", matchValue: "purchase" }],
  });
  return decision === "deny";
}

function spokenDraft({ source, values }: NonNullable<AskBlock["outgoingDraft"]>) {
  const subject = values.kind === "email" ? values.subject : "";
  const text = [
    {
      email: `Email from ${source}`,
      message: `${source} message`,
      post: `Public post on ${source}`,
    }[values.kind],
    ...(values.kind === "post" ? [] : [`To: ${values.to}`]),
    ...(values.kind === "post" && values.replyTo ? [`Reply to the post ${values.replyTo}`] : []),
    ...(values.kind === "email" ? [`Subject: ${subject || "none"}`] : []),
    `Message: ${values.body || "none"}`,
  ].join("\n");
  return { text, passages: [subject, values.body], allow: outgoingDraftAnswer(values) };
}

function spokenCard(ask: AskBlock, effect: { reviewReason: string | null }) {
  // Why it was held is for the screen; it says nothing about what will be done.
  const reason = effect.reviewReason?.trim().replace(/—|–/g, "-");
  const detail = ask.detail ?? "";
  const values = reason && detail.startsWith(reason) ? detail.slice(reason.length).trim() : detail;
  return {
    text: [ask.text, values].filter(Boolean).join("\n"),
    passages: values.split("\n"),
    allow: "allow",
  };
}
