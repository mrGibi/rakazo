import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WebSocket } from "ws";
import { LiveVoiceDevice } from "../live-voice-device.js";
import { LiveVoiceFloor } from "../live-voice-floor.js";
import type { SpokenAction } from "./spoken-action.js";
import type { AskModel } from "./spoken-approval-judge.js";
import { SpokenApprovalJudge } from "./spoken-approval-judge.js";
import { SpokenApprovals } from "./spoken-approvals.js";
import {
  HEARD_WHOLE_INSTRUCTIONS,
  MAY_BE_SPOKEN_INSTRUCTIONS,
  SPOKEN_REPLY_INSTRUCTIONS,
} from "./spoken-approvals.prompt.js";

const BODY = "Będę o osiemnastej, zaczekajcie na mnie przy wejściu.";
const MAIL: SpokenAction = {
  runId: "run",
  messageId: "message",
  effectId: "effect",
  text: `Email\nMessage: ${BODY}`,
  passages: [BODY],
  allow: "allow",
};
const READING = `Potrzebuję zgody na mail: ${BODY} Wysłać?`;

/** The model takes this long to say what the caller meant. */
const UNDERSTAND_MS = 1_200;

const tone = (ms: number, hz: number) => {
  const wave = (_: unknown, i: number) => 8_000 * Math.sin((2 * Math.PI * hz * i) / 24_000);
  return Buffer.from(Int16Array.from({ length: ms * 24 }, wave).buffer).toString("base64");
};
const speech = (ms: number) => tone(ms, 800);

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  received = 0;
  send(data: string) {
    this.received = JSON.parse(data).seq ?? this.received;
  }
  close(code: number) {
    this.readyState = 3;
    this.emit("close", code);
  }
  terminate() {
    this.close(1006);
  }
  say(message: Record<string, unknown>) {
    if (this.readyState === 1) this.emit("message", Buffer.from(JSON.stringify(message)), false);
  }
}

let floor: LiveVoiceFloor;
let device: LiveVoiceDevice;
let socket: FakeSocket;
let approvals: SpokenApprovals;
let readOuts: number;
let decided: boolean[];
let changes: string[];
let chunks: number;
/** Whether words of the caller were kept from the bot as an answer to an approval. */
let taken: unknown[];
let alive: ReturnType<typeof setInterval>;

/** A device that sends silence and confirms what it got, as a real one does all the time. */
function connect() {
  socket = new FakeSocket();
  alive = setInterval(() => {
    socket.say({ type: "audio", seq: ++chunks, payload: tone(100, 0) });
    socket.say({ type: "alive", received: socket.received });
  }, 100);
}
function lose() {
  clearInterval(alive);
  socket.terminate();
}
/** The connection comes back with what the caller said meanwhile; the model hears no words in noise. */
async function comeBack(recorded?: string) {
  const { received } = socket;
  connect();
  device.takeBack(socket as unknown as WebSocket, received);
  if (recorded) socket.say({ type: "audio", seq: ++chunks, payload: speech(600) });
  socket.say({ type: "alive", received });
  if (!recorded || recorded === "noise") return;
  await vi.advanceTimersByTimeAsync(800);
  hear(recorded);
  await vi.advanceTimersByTimeAsync(1_900);
}
function hear(text: string) {
  approvals.speaking(false);
  floor.callerSpoke();
  approvals.heard(text);
  void Promise.resolve(approvals.take("reply")).then((kept) => taken.push(kept));
}
function say(text: string) {
  const audio = speech(400);
  floor.modelSpoke(audio);
  device.send({ type: "audio", payload: audio });
  device.send({ type: "transcript", speaker: "bot", text });
  approvals.said(text);
}
const later = (ms = 2_000) => vi.advanceTimersByTimeAsync(ms);

beforeEach(async () => {
  vi.useFakeTimers();
  floor = new LiveVoiceFloor();
  readOuts = 0;
  decided = [];
  changes = [];
  taken = [];
  chunks = 0;
  connect();
  device = new LiveVoiceDevice(socket as unknown as WebSocket, true, {
    audio: () => undefined,
    away: () => {
      floor.hold();
      approvals.away();
    },
    back: (missed) => {
      floor.release(missed);
      approvals.back();
    },
    hungUp: () => approvals.end(),
  });
  device.start("call", "fake");
  const ask = (async (instructions: string, prompt: string) => {
    if (instructions === MAY_BE_SPOKEN_INSTRUCTIONS) return "voice";
    if (instructions === HEARD_WHOLE_INSTRUCTIONS)
      return prompt.split("</action>")[1]!.includes(BODY) ? "complete" : "incomplete";
    expect(instructions).toBe(SPOKEN_REPLY_INSTRUCTIONS);
    await new Promise((resolve) => setTimeout(resolve, UNDERSTAND_MS));
    return prompt.includes("ale") ? "change" : prompt.includes("Tak") ? "approve" : "unclear";
  }) as AskModel;
  approvals = new SpokenApprovals({
    judge: new SpokenApprovalJudge(ask),
    floor,
    device,
    load: async () => MAIL,
    decide: async (_action, allow) => {
      decided.push(allow);
      return "done";
    },
    tell: (_callId, text) => {
      if (text.includes("<action>")) readOuts += 1;
    },
    settleWords: () => undefined,
    change: async (_callId, _action, words) => void changes.push(words),
    unanswered: () => false,
  });
  approvals.ask("call", "run", () => undefined);
  await later(1_500);
  expect(readOuts).toBe(1);
});
afterEach(() => {
  clearInterval(alive);
  approvals.end();
  floor.end();
  device.close({});
  vi.useRealTimers();
});

/** After the second reading, and only then, a yes counts. */
async function approveNewReading() {
  expect(decided).toEqual([]);
  expect(readOuts).toBe(2);
  say(READING);
  await later();
  hear("Tak, wyślij.");
  await later();
  expect(decided).toEqual([true]);
}

it.each([
  ["before the first words", async () => undefined, () => say(READING)],
  [
    "between two sentences",
    async () => {
      say("Potrzebuję zgody na mail.");
      await later(500);
    },
    () => say(`${BODY} Wysłać?`),
  ],
  ["before the device confirmed the end", async () => say(READING), () => undefined],
])("reads the action again when the connection broke off %s", async (_when, before, meanwhile) => {
  await before();
  lose();
  meanwhile();
  await later(3_000);
  await comeBack();
  await later(4_000);
  await approveNewReading();
});

it("does not count the end of a reading that only came after the connection was back", async () => {
  say("Potrzebuję zgody na mail.");
  await later(500);
  lose();
  await later(3_000);
  await comeBack();
  say(`${BODY} Wysłać?`);
  await later(4_000);
  await approveNewReading();
});

it("takes a yes from the break when the caller had heard everything before", async () => {
  say(READING);
  await later(1_000);
  lose();
  // Longer than a caller in reach may stay silent.
  await later(20_000);
  expect(decided).toEqual([]);
  await comeBack("Tak, wyślij.");
  expect(decided).toEqual([true]);
  expect(readOuts).toBe(1);
});

it.each([
  ["had not begun", undefined],
  ["was not over", "Potrzebuję zgody na mail."],
])("does not take a yes from the break when the reading %s", async (_how, beginning) => {
  if (beginning) say(beginning);
  await later(500);
  lose();
  say(READING);
  await later(3_000);
  await comeBack("Tak, wyślij.");
  expect(taken).toEqual([true]);
  await later();
  await approveNewReading();
});

it("takes noise in the break neither for a yes nor for having heard the reading", async () => {
  say("Potrzebuję zgody na mail.");
  await later(500);
  lose();
  say(`${BODY} Wysłać?`);
  await later(3_000);
  await comeBack("noise");
  await later(6_000);
  expect(readOuts).toBe(2);
  say(READING);
  await later(1_000);
  lose();
  await later(3_000);
  await comeBack("noise");
  await later(6_000);
  expect(decided).toEqual([]);
  hear("Tak, wyślij.");
  await later();
  expect(decided).toEqual([true]);
  expect(readOuts).toBe(2);
});

it("does not count a break as one of the times an action may be read", async () => {
  lose();
  await later(3_000);
  await comeBack();
  await later(4_000);
  expect(readOuts).toBe(2);
  say("Potrzebuję zgody na mail.");
  await later();
  hear("Tak, wyślij.");
  await later(4_000);
  expect(decided).toEqual([]);
  expect(readOuts).toBe(3);
});

it("waits for what the caller said after a yes that came just before the break", async () => {
  say(READING);
  await later(1_000);
  lose();
  hear("Tak,");
  await later(5_000);
  expect(decided).toEqual([]);
  await comeBack("ale napisz, że o siódmej.");
  await later();
  expect(decided).toEqual([false]);
  expect(changes).toEqual(["Tak, ale napisz, że o siódmej."]);
});

it("waits for the rest of what the caller said in the break", async () => {
  say(READING);
  await later(1_000);
  lose();
  await later(3_000);
  await comeBack();
  socket.say({ type: "audio", seq: ++chunks, payload: speech(600) });
  hear("Tak,");
  await later(1_700);
  expect(decided).toEqual([]);
  hear("ale napisz, że o siódmej.");
  await later(3_000);
  expect(decided).toEqual([false]);
});

it("approves nothing when the device stays away until the call ends", async () => {
  say(READING);
  await later(1_000);
  lose();
  hear("Tak, wyślij.");
  await later(35_000);
  expect(decided).toEqual([]);
  expect(readOuts).toBe(1);
});

it("reads again in another session of the live model, and takes no yes to the old one", async () => {
  say(READING);
  await later(1_000);
  approvals.heard("Tak, wyślij.");
  approvals.renewed();
  await later();
  await approveNewReading();
});

it("reads again what a slow device was not sent in full", async () => {
  socket.bufferedAmount = 1024 * 1024;
  say(READING);
  socket.bufferedAmount = 0;
  await later();
  hear("Tak, wyślij.");
  await later();
  await approveNewReading();
});
