import { deferred } from "@rakazo/core/test-async";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LIVE_VOICE_DELEGATION_REPLIES } from "./live-voice.prompt.js";
import { LiveVoiceDelegations } from "./live-voice-delegations.js";

class FakeBot {
  readonly chat: string[] = [];
  readonly answers: { callId: string; text: string; speak: boolean }[] = [];
  hungUp = 0;
  busy = false;

  record = (speaker: "user" | "bot", text: string) => void this.chat.push(`${speaker}: ${text}`);
  send = async (callId: string, words: string, earlier: string) => {
    this.chat.push(`user -> bot (${callId}): ${words}`);
    if (earlier) this.chat.push(`(with: ${earlier})`);
    this.busy = true;
  };
  whenQuiet = (stillTrue: () => boolean, then: () => void) => void (stillTrue() && then());
  /** The lines of each question, and what it is answered with. */
  readonly questions: string[][] = [];
  needed: Promise<boolean> = Promise.resolve(false);
  needsWork = (lines: string[]) => {
    this.questions.push(lines);
    return this.needed;
  };
  underWay = () => this.busy;
  answer = (callId: string, text: string, speak: boolean) =>
    void this.answers.push({ callId, text, speak });
  waiting = () => undefined;
  hangUp = () => {
    this.hungUp += 1;
  };
  /** The model is heard out a second after it said its line. */
  hangUpAfterWords = (stillTrue: () => boolean) =>
    void setTimeout(() => stillTrue() && this.hangUp(), 1_000);
}

let bot: FakeBot;
let call: LiveVoiceDelegations;

beforeEach(() => {
  vi.useFakeTimers();
  bot = new FakeBot();
  call = new LiveVoiceDelegations(bot);
});
afterEach(() => vi.useRealTimers());

it("sends the caller's own words once and leaves out the line that reads the result", async () => {
  call.heard("Cześć.");
  call.said("Hej, w czym pomóc?", false);
  call.heard("Jaki dzień był 11 dni temu?");
  await call.take("d1");
  call.said("Już sprawdzam.", false);
  // The bot has written its answer in the chat itself.
  call.said("To był piątek, czwarty grudnia.", true);

  expect(bot.chat).toEqual([
    "user: Cześć.",
    "bot: Hej, w czym pomóc?",
    "user -> bot (d1): Jaki dzień był 11 dni temu?",
    "bot: Już sprawdzam.",
  ]);
});

it("starts nothing when the model delegates again without new words", async () => {
  call.heard("Wyślij maila do Ani.");
  await call.take("d1");
  await call.take("d2");
  bot.busy = false;
  await call.take("d3");
  expect(bot.chat).toEqual(["user -> bot (d1): Wyślij maila do Ani."]);
  expect(bot.answers).toEqual([
    { callId: "d2", text: LIVE_VOICE_DELEGATION_REPLIES.alreadyWorking, speak: false },
    { callId: "d3", text: LIVE_VOICE_DELEGATION_REPLIES.nothingToHandOver, speak: false },
  ]);
});

it("still hands over words the model began to answer before it delegated them", async () => {
  call.heard("Gdzie wczoraj był prezydent?");
  call.said("Hmm, sprawdzę to.", false);
  await call.take("d1");
  await call.take("d2");
  expect(bot.chat.filter((line) => line.startsWith("user -> bot"))).toEqual([
    "user -> bot (d1): Gdzie wczoraj był prezydent?",
  ]);
});

it("writes words once when the model nods before it delegates them", async () => {
  call.heard("Znajdź mi ekspres do kawy.");
  call.said("Mm-hmm.", false);
  vi.advanceTimersByTime(2_500);
  await call.take("d1");
  expect(bot.chat).toEqual(["user -> bot (d1): Znajdź mi ekspres do kawy.", "bot: Mm-hmm."]);
});

it("writes small talk in order soon after the model answered it", async () => {
  call.heard("Dzień dobry.");
  call.said("Dzień dobry!", false);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(bot.chat).toEqual(["user: Dzień dobry.", "bot: Dzień dobry!"]);

  call.heard("Co słychać?");
  call.said("Wszystko dobrze.", false);
  call.heard("To świetnie.");
  call.end();
  expect(bot.chat.slice(2)).toEqual([
    "user: Co słychać?",
    "bot: Wszystko dobrze.",
    "user: To świetnie.",
  ]);
});

it("hangs up after the goodbye, whether or not the model answers it", async () => {
  call.heard("Goodbye.");
  call.said("Talk soon!", false);
  expect(bot.hungUp).toBe(0);
  vi.advanceTimersByTime(1_000);
  expect(bot.hungUp).toBe(1);
  expect(bot.chat).toEqual(["user: Goodbye.", "bot: Talk soon!"]);

  call.end();
  call = new LiveVoiceDelegations(bot);
  call.heard("Goodbye.");
  await call.take("d1");
  expect(bot.answers).toEqual([
    { callId: "d1", text: LIVE_VOICE_DELEGATION_REPLIES.sayGoodbye, speak: true },
  ]);
  vi.advanceTimersByTime(5_000);
  expect(bot.hungUp).toBe(2);
});

it("stays on the line when the caller goes on after a goodbye", async () => {
  call.heard("To wszystko.");
  call.said("Do usłyszenia!", false);
  vi.advanceTimersByTime(500);
  call.speaking();
  vi.advanceTimersByTime(10_000);
  expect(bot.hungUp).toBe(0);

  call.heard("A nie, jeszcze jedno, sprawdź pogodę.");
  await call.take("d1");
  expect(bot.chat.at(-1)).toBe("user -> bot (d1): A nie, jeszcze jedno, sprawdź pogodę.");

  call.heard("Na razie.");
  vi.advanceTimersByTime(5_000);
  expect(bot.hungUp).toBe(1);
});

it("hangs up when the model only says that it does, but not while the bot works", async () => {
  call.heard("Wystarczy, możemy już skończyć tę rozmowę.");
  await call.take("d1");
  call.said("Jasne, rozłączam się.", false);
  vi.advanceTimersByTime(10_000);
  expect(bot.hungUp).toBe(0);

  bot.busy = false;
  call.heard("No to skończ, wolę.");
  call.said("Jasne, rozłączam się.", false);
  vi.advanceTimersByTime(1_000);
  expect(bot.hungUp).toBe(1);
});

it("keeps the last words when the call ends", async () => {
  call.heard("Sprawdź pogodę.");
  await call.take("d1");
  call.heard("Albo nie, rozłączam się.");
  call.end();
  expect(bot.chat.at(-1)).toBe("user: Albo nie, rozłączam się.");
});

describe("words the model answered and did not delegate", () => {
  /** The caller changes their mind; the model only says that it is on it. */
  const promised = async () => {
    call.heard("Nie Toruń, tylko Bydgoszcz.");
    call.said("Jasne, już sprawdzam.", false);
    await vi.advanceTimersByTimeAsync(5_000);
  };
  const sent = () => bot.chat.filter((line) => line.startsWith("user"));

  it("hands them over once when they need work, however late the model delegates them", async () => {
    bot.needed = Promise.resolve(true);
    await promised();
    expect(bot.questions).toEqual([
      ["User: Nie Toruń, tylko Bydgoszcz.", "Assistant: Jasne, już sprawdzam."],
    ]);
    await call.take("d1");
    expect(bot.chat).toEqual([
      expect.stringMatching(/^user -> bot \(.+\): Nie Toruń, tylko Bydgoszcz\.$/),
      "bot: Jasne, już sprawdzam.",
    ]);
    expect(bot.answers).toEqual([
      { callId: "d1", text: LIVE_VOICE_DELEGATION_REPLIES.alreadyWorking, speak: false },
    ]);
  });

  it("looks at them too when the promise came along with the result of other work", async () => {
    bot.needed = Promise.resolve(true);
    call.heard("Nie Toruń, tylko Bydgoszcz.");
    call.said("Toruń ma dwieście tysięcy mieszkańców. Już sprawdzam Bydgoszcz.", true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sent()).toEqual([expect.stringContaining("-> bot")]);
  });

  it("asks once about words that need no work and leaves them in the chat", async () => {
    await promised();
    call.said("Coś jeszcze?", false);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(bot.questions).toHaveLength(1);
    expect(bot.chat).toEqual([
      "user: Nie Toruń, tylko Bydgoszcz.",
      "bot: Jasne, już sprawdzam.",
      "bot: Coś jeszcze?",
    ]);
  });

  it("leaves them to the model when it delegates them during the question", async () => {
    const answer = deferred<boolean>();
    bot.needed = answer.promise;
    await promised();
    await call.take("d1");
    answer.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(["user -> bot (d1): Nie Toruń, tylko Bydgoszcz."]);
  });

  it("asks again with what the caller adds during the question", async () => {
    const answer = deferred<boolean>();
    bot.needed = answer.promise;
    await promised();
    call.heard("Dzięki.");
    answer.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(["user: Nie Toruń, tylko Bydgoszcz."]);

    call.said("Nie ma za co.", false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(bot.questions[1]).toEqual([
      "User: Nie Toruń, tylko Bydgoszcz.",
      "Assistant: Jasne, już sprawdzam.",
      "User: Dzięki.",
      "Assistant: Nie ma za co.",
    ]);
    expect(bot.chat.slice(2)).toEqual([
      expect.stringMatching(/^user -> bot \(.+\): Dzięki\.$/),
      "(with: Nie Toruń, tylko Bydgoszcz.)",
      "bot: Nie ma za co.",
    ]);
  });

  it("hands nothing over once the call is ending", async () => {
    const answer = deferred<boolean>();
    bot.needed = answer.promise;
    await promised();
    call.end();
    answer.resolve(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(sent()).toEqual(["user: Nie Toruń, tylko Bydgoszcz."]);
  });
});
