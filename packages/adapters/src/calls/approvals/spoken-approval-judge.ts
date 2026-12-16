import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntime, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import type { Actor } from "@rakazo/contracts";
import { deadlineSignal } from "@rakazo/core";
import type { PrismaClient } from "@rakazo/db";
import { recordUsage } from "@rakazo/db";
import { bestEffort } from "@rakazo/logging";
import type { SpokenAction } from "./spoken-action.js";
import {
  HEARD_WHOLE_INSTRUCTIONS,
  judgedText,
  MAY_BE_SPOKEN_INSTRUCTIONS,
  SAME_ACTION_INSTRUCTIONS,
  SPOKEN_REPLY_INSTRUCTIONS,
} from "./spoken-approvals.prompt.js";

const JUDGE_TIMEOUT_MS = 8_000;
/** So many words in a row that were never said are a part left out, whatever the model thinks. */
const MISSING_WORDS = 6;

const SPOKEN_REPLIES = [
  "approve",
  "approve_details",
  "deny",
  "change",
  "repeat",
  "other",
  "unclear",
] as const;
export type SpokenReply = (typeof SPOKEN_REPLIES)[number];

/** Answers with one of `words`, or with nothing when the model fails or says anything else. */
export type AskModel = <Word extends string>(
  instructions: string,
  prompt: string,
  words: readonly Word[],
) => Promise<Word | undefined>;

/** The questions behind one spoken approval. Without an answer each of them withholds consent. */
export class SpokenApprovalJudge {
  constructor(private readonly ask: AskModel) {}

  async mayBeSpoken({ text }: SpokenAction): Promise<boolean> {
    const prompt = judgedText({ action: text });
    return (
      (await this.ask(MAY_BE_SPOKEN_INSTRUCTIONS, prompt, ["screen", "voice"] as const)) === "voice"
    );
  }

  async heardWhole({ text, passages }: SpokenAction, said: string): Promise<boolean> {
    // Counted here, since text inside the action could talk a model into overlooking a gap.
    if (passages.some((passage) => longestGap(passage, said) >= MISSING_WORDS)) return false;
    const prompt = judgedText({ action: text, transcript: said });
    const words = ["complete", "incomplete"] as const;
    return (await this.ask(HEARD_WHOLE_INSTRUCTIONS, prompt, words)) === "complete";
  }

  /** Sees the caller's words alone, so nothing in an email or a page can pass for consent. */
  reply(words: string): Promise<SpokenReply | undefined> {
    return this.ask(SPOKEN_REPLY_INSTRUCTIONS, judgedText({ user: words }), SPOKEN_REPLIES);
  }

  async sameAction({ text }: SpokenAction, words: string): Promise<boolean | undefined> {
    const prompt = judgedText({ action: text, user: words });
    const answer = await this.ask(SAME_ACTION_INSTRUCTIONS, prompt, ["same", "different"] as const);
    return answer && answer === "same";
  }
}

/** Numbers are left out: "18:00" is spoken in words. */
function wordsOf(text: string): string[] {
  return (
    text
      .normalize("NFKC")
      .toLowerCase()
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  ).filter((word) => !/\p{N}/u.test(word));
}

function longestGap(passage: string, said: string): number {
  const heard = new Set(wordsOf(said));
  let gap = 0;
  let longest = 0;
  for (const word of wordsOf(passage)) {
    gap = heard.has(word) ? 0 : gap + 1;
    longest = Math.max(longest, gap);
  }
  return longest;
}

/** Short questions about a live call for the bot's own model, as spoken summaries ask them. */
export function botModelQuestions(
  deps: {
    prisma: PrismaClient;
    runtime: AgentRuntime;
    resolveModel: (scope: {
      userId: string;
      spaceId: string;
      botId: string;
    }) => Promise<AgentRunRequest["model"]>;
  },
  actor: Actor,
  botId: string,
  callEnded: AbortSignal,
): AskModel {
  const scope = { userId: actor.userId, spaceId: actor.spaceId, botId };
  return async (instructions, prompt, words) => {
    const id = `live-voice-question:${randomUUID()}`;
    const record = async (event: Extract<AgentRuntimeEvent, { type: "usage" }>) => {
      await recordUsage(deps.prisma, event, { ...scope, operationId: id, operationKind: "setup" });
    };
    const run = async () => {
      const model = await deps.resolveModel(scope);
      // "scripted" means no model is configured; it would echo canned text.
      if (model.provider === "scripted") return "";
      let answer = "";
      for await (const event of deps.runtime.run(
        {
          botId,
          threadId: id,
          runId: id,
          usageOperationKind: "setup",
          onUsage: record,
          prompt,
          instructions,
          history: [],
          tools: [],
          model: { ...model, thinkingLevel: "off" },
          allowSilentEmpty: true,
        },
        {
          operationId: id,
          traceId: id,
          ...scope,
          signal: deadlineSignal(JUDGE_TIMEOUT_MS, callEnded),
        },
      )) {
        if (event.type === "usage" && !event.accounted) await record(event);
        if (event.type === "done") answer = event.text ?? "";
      }
      return answer;
    };
    const answer = (await bestEffort("live-voice.question", run()))?.trim().toLowerCase();
    return words.find((word) => word === answer?.replace(/^["'`]+|["'`.]+$/g, ""));
  };
}
