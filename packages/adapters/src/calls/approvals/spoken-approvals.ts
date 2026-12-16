import { isFarewell } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import type { LiveVoiceDevice } from "../live-voice-device.js";
import type { LiveVoiceFloor } from "../live-voice-floor.js";
import type { SpokenAction, SpokenDecision } from "./spoken-action.js";
import type { SpokenApprovalJudge, SpokenReply } from "./spoken-approval-judge.js";
import { SPOKEN_APPROVAL_REPLIES } from "./spoken-approvals.prompt.js";

/** Both sides are quiet this long after a question before it is left on the screen. */
const SILENCE_MS = 15_000;
/** Words the provider heard are transcribed within this time. */
const LATE_WORDS_MS = 4_000;
/** After the caller changed the subject, an approval comes back at the earliest after this. */
const COME_BACK_MS = 15_000;
/** The model was still talking for this long when the caller spoke, so its line was not heard out. */
const TALKED_OVER_MS = 500;
/** An action is read again at most this often, and an unclear answer asked about again once. */
const MAX_READINGS = 2;

interface SpokenApprovalHost {
  judge: SpokenApprovalJudge;
  floor: Pick<LiveVoiceFloor, "speak" | "quietMs" | "modelLeftMs">;
  device: Pick<LiveVoiceDevice, "lastSent" | "got" | "whenCaughtUp">;
  load(runId: string): Promise<SpokenAction | undefined>;
  decide(action: SpokenAction, allow: boolean): Promise<SpokenDecision>;
  /** Gives the live model a text under a delegation; with `speak` it says something to it. */
  tell(callId: string, text: string, speak: boolean): void;
  /** The caller's last words answered an approval, so they are no request for the bot. */
  settleWords(): void;
  /** Hands a correction to the bot after its first version was turned down. */
  change(callId: string, action: SpokenAction, words: string): Promise<void>;
  /** Whether the caller waits for a first word about something they asked for. */
  unanswered(): boolean;
}

interface Approval {
  callId: string;
  runId: string;
  /** Says that the approval is on the screen, as without spoken approvals. */
  announce: () => void;
  action?: SpokenAction;
  stage: "waiting" | "queued" | "reading";
  readings: number;
  asks: number;
  returned: boolean;
  /** What the model said since it began to read. */
  lines: string[];
  /** The same as far as it went when the caller began to speak over it. */
  heardUntil?: string;
  cutShort: boolean;
  /** The last message to the device before these lines, and the last one that belongs to them. */
  sentAfter: number;
  sentUpTo: number;
  /** The connection broke off since, so nothing said after that belongs to the reading. */
  sealed: boolean;
  /** The caller may not have heard all of it, so it has to be read again. */
  lost: boolean;
  heardWhole: boolean;
  checks: Map<string, Promise<boolean>>;
  /** What the caller said to it. */
  words: string[];
  deciding: boolean;
}

type Verdict = Exclude<SpokenReply, "approve_details"> | "unheard" | "missed" | "failed";

/**
 * Approvals by voice on one call, one action at a time: the model reads out the text the server
 * built, and only words the caller says after hearing all of it can approve exactly that action.
 * Everything else leaves the card waiting on the screen, where it can be answered at any moment.
 *
 * A reading counts only if the device had all of it before its connection broke off, and only in
 * the session of the live model it was read in.
 */
export class SpokenApprovals {
  private queue: Approval[] = [];
  private current: Approval | undefined;
  private held: (() => void)[] = [];
  private paused = false;
  private outOfReach = false;
  private ended = false;
  private talking = false;
  private talkingTimer: ReturnType<typeof setTimeout> | undefined;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private comeBackTimer: ReturnType<typeof setTimeout> | undefined;
  private transcribed: ((heard: boolean) => void)[] = [];
  private understanding: Promise<boolean> | undefined;
  /** Delegations of the words that are being understood, which wait for the outcome. */
  private replyCallIds: string[] = [];

  constructor(private readonly host: SpokenApprovalHost) {}

  /** Whether an action is being read out or waits for its answer, or an answer is understood. */
  get active(): boolean {
    return this.current !== undefined || this.understanding !== undefined;
  }

  ask(callId: string, runId: string, announce: () => void): void {
    this.queue.push({
      callId,
      runId,
      announce,
      stage: "waiting",
      readings: 0,
      asks: 0,
      returned: false,
      lines: [],
      cutShort: false,
      sentAfter: 0,
      sentUpTo: 0,
      sealed: false,
      lost: false,
      heardWhole: false,
      checks: new Map(),
      words: [],
      deciding: false,
    });
    this.next();
  }

  /** The run no longer waits, so its card was settled somewhere else. */
  settled(runId: string): void {
    this.queue = this.queue.filter((approval) => approval.runId !== runId);
    const { current } = this;
    if (current?.runId !== runId || current.deciding) return;
    if (current.stage === "reading")
      this.host.tell(current.callId, SPOKEN_APPROVAL_REPLIES.settledElsewhere, false);
    this.close(current);
  }

  /** Passes on other news, but not between reading an action out and its answer. */
  news(reply: boolean, tell: () => void): void {
    const stage = this.current?.stage;
    if (stage === "reading" || (stage === "queued" && !reply)) {
      this.held.push(tell);
      return;
    }
    tell();
    if (reply) this.resume();
  }

  said(text: string): void {
    const { current } = this;
    // What the model says to an answer is no part of the reading.
    if (current?.stage !== "reading" || current.words.length || current.sealed) return;
    current.lines.push(text);
    current.sentUpTo = this.host.device.lastSent;
    if (!current.heardWhole) void this.readWhole(current, current.lines.join(" "));
    this.watchSilence(current);
  }

  /** The device is out of reach, so the caller hears nothing more of a reading. */
  away(): void {
    this.outOfReach = true;
    const { current } = this;
    if (current?.stage !== "reading") return;
    current.sealed = true;
    if (!current.lines.length || !this.reached(current)) this.lose(current);
  }

  /** Whether an action was being read out or waits for its answer. */
  back(): boolean {
    this.outOfReach = false;
    const { current } = this;
    if (current?.stage !== "reading") return false;
    this.watchSilence(current);
    if (current.lost) {
      this.readLost(current);
      return true;
    }
    const { lines } = current;
    void this.readWhole(current, lines.join(" ")).then((whole) => {
      if (whole || this.current !== current || current.lines !== lines) return;
      this.lose(current);
      this.readLost(current);
    });
    return true;
  }

  /** Another session of the live model took over: it read nothing out, so nothing counts. */
  renewed(): void {
    const { current } = this;
    if (current?.stage !== "reading") return;
    this.lose(current);
    this.readLost(current);
  }

  /** With `cutsOff`, what the model has sent but not yet played is dropped. */
  speaking(cutsOff: boolean): void {
    const { current } = this;
    if (
      cutsOff &&
      !this.talking &&
      current?.stage === "reading" &&
      this.host.floor.modelLeftMs > TALKED_OVER_MS
    )
      current.cutShort = true;
    this.talking = true;
    clearTimeout(this.talkingTimer);
    this.talkingTimer = setTimeout(() => this.transcriptDone(false), LATE_WORDS_MS);
  }

  /** `talkedOver` is how far the model's last line went before the caller spoke over it. */
  heard(text: string, talkedOver?: string): void {
    this.transcriptDone(true);
    const { current } = this;
    if (!current || !this.answerable(current)) return;
    if (!current.words.length)
      current.heardUntil =
        talkedOver === undefined
          ? undefined
          : [...current.lines.slice(0, -1), talkedOver].join(" ");
    current.words.push(text);
    this.understanding ??= this.startUnderstanding(this.understand(current));
  }

  /**
   * Whether the words behind this delegation answer an approval. If so, they are dealt with and
   * the delegation is answered here. Says no at once while no approval is being answered.
   */
  take(callId: string): false | Promise<boolean> {
    const { current } = this;
    if (!current || !this.answerable(current)) {
      if (!this.understanding) return false;
    } else if (!this.understanding && !this.talking) return false;
    return this.takeReply(callId, current);
  }

  /** Words to a lost reading are still an answer to it, though they cannot approve it. */
  private answerable({ stage, lines, lost }: Approval): boolean {
    return stage === "reading" && (lines.length > 0 || lost);
  }

  private async takeReply(callId: string, current: Approval | undefined): Promise<boolean> {
    // A model that calls tools can do so before the words it heard are transcribed.
    const heard = this.understanding || (await this.callerDone());
    if (!this.understanding && (heard || !current || this.current !== current)) return false;
    this.replyCallIds.push(callId);
    this.understanding ??= this.startUnderstanding(this.act(current!, "unclear", ""));
    return this.understanding;
  }

  end(): void {
    this.ended = true;
    this.current = undefined;
    this.queue = [];
    this.held = [];
    this.transcriptDone(false);
    clearTimeout(this.silenceTimer);
    clearTimeout(this.comeBackTimer);
  }

  private next(): void {
    if (this.current || this.paused || this.ended) return;
    const approval = this.queue.shift();
    if (!approval) return;
    this.current = approval;
    void this.prepare(approval);
  }

  private async prepare(approval: Approval): Promise<void> {
    const action = await bestEffort("live-voice.load-approval", this.host.load(approval.runId));
    const speakable = action && (await this.host.judge.mayBeSpoken(action));
    if (this.current !== approval) return;
    if (!speakable) {
      approval.announce();
      this.close(approval);
      return;
    }
    approval.action = action;
    approval.stage = "queued";
    this.read(approval, true);
  }

  /** With `goesOn`, what was read before still counts. */
  private read(approval: Approval, unprompted: boolean, goesOn = false): void {
    this.host.floor.speak({
      unprompted,
      stillTrue: () => this.current === approval,
      say: () => this.startReading(approval, goesOn),
    });
  }

  /** Words of the caller that are being understood decide first what happens to it. */
  private readLost(approval: Approval): void {
    this.host.floor.speak({
      unprompted: true,
      stillTrue: () => this.current === approval && approval.lost && !this.understanding,
      say: () => this.startReading(approval, false),
    });
  }

  private reached({ sentAfter, sentUpTo }: Approval): boolean {
    return this.host.device.got(sentAfter, sentUpTo);
  }

  private lose(approval: Approval): void {
    // It is not the caller's doing, so it does not use up a reading.
    if (!approval.lost) approval.readings -= 1;
    approval.sealed = true;
    approval.lost = true;
  }

  private startReading(approval: Approval, goesOn: boolean): void {
    approval.stage = "reading";
    approval.readings += 1;
    if (!goesOn) {
      approval.lines = [];
      approval.sentAfter = this.host.device.lastSent;
    }
    approval.heardUntil = undefined;
    approval.cutShort = false;
    approval.sealed = false;
    approval.lost = false;
    approval.heardWhole = false;
    this.tell(approval, SPOKEN_APPROVAL_REPLIES.readOut(approval.action!.text), true);
    this.watchSilence(approval);
  }

  private tell(approval: Approval, text: string, speak: boolean): void {
    const [latest = approval.callId, ...earlier] = this.replyCallIds.splice(0).reverse();
    for (const callId of earlier) this.host.tell(callId, text, false);
    this.host.tell(latest, text, speak);
  }

  /** Asked as soon as a line is there, so the answer is ready when the caller replies. */
  private async readWhole(approval: Approval, said: string): Promise<boolean> {
    const { action, checks } = approval;
    if (!checks.has(said)) checks.set(said, this.host.judge.heardWhole(action!, said));
    return checks.get(said)!;
  }

  private startUnderstanding(work: Promise<boolean>): Promise<boolean> {
    const understanding = bestEffort("live-voice.understand-reply", work).then(
      (handled) => handled ?? true,
    );
    void understanding.then((handled) => {
      this.understanding = undefined;
      if (!handled) this.replyCallIds = [];
    });
    return understanding;
  }

  private async understand(approval: Approval): Promise<boolean> {
    for (;;) {
      const words = approval.words.join(" ");
      const verdict = await this.judge(approval, words);
      // A yes may go on with a "but" that the connection still holds back.
      await new Promise<void>((resolve) => this.host.device.whenCaughtUp(resolve));
      const quiet = await this.callerDone();
      if (approval.words.join(" ") !== words) continue;
      approval.words = [];
      return this.act(approval, quiet ? verdict : "unclear", words);
    }
  }

  private async judge(approval: Approval, words: string): Promise<Verdict> {
    // "Okay, bye" ends the call and is no yes, so no model gets to take it for one.
    if (isFarewell(words)) return "other";
    const { judge } = this.host;
    const reply = await judge.reply(words);
    if (!reply) return "failed";
    if (reply !== "approve" && reply !== "approve_details") return reply;
    if (!approval.heardWhole) {
      const said = approval.lines.join(" ");
      if (approval.cutShort) return "missed";
      if (!(await this.readWhole(approval, approval.heardUntil ?? said)))
        // Said in the middle of the reading, which then went on to the end.
        return approval.heardUntil && (await this.readWhole(approval, said)) ? "unheard" : "missed";
      approval.heardWhole = true;
    }
    if (reply === "approve") return "approve";
    const same = await judge.sameAction(approval.action!, words);
    return same === undefined ? "failed" : same ? "approve" : "change";
  }

  /** Does what the caller's words mean. False when they are not about the approval at all. */
  private async act(approval: Approval, verdict: Verdict, words: string): Promise<boolean> {
    if (this.ended) return true;
    if (verdict === "other") {
      if (this.current === approval) this.putAside(approval);
      return false;
    }
    if (verdict !== "change" || this.current !== approval) this.host.settleWords();
    if (this.current !== approval) {
      this.tell(approval, SPOKEN_APPROVAL_REPLIES.settledElsewhere, this.replyCallIds.length > 0);
      return true;
    }
    if (verdict === "approve" && !this.reached(approval)) this.lose(approval);
    if (approval.lost && !["deny", "change", "failed"].includes(verdict)) {
      this.read(approval, false);
      return true;
    }
    switch (verdict) {
      case "approve":
      case "deny":
      case "change":
        await this.decide(approval, verdict, words);
        break;
      case "repeat":
        this.read(approval, false);
        break;
      case "missed":
        // A model that was not cut off often reads on to the end instead of starting again.
        if (approval.readings < MAX_READINGS) this.read(approval, false, !approval.cutShort);
        else this.leaveOnScreen(approval);
        break;
      case "unheard":
      case "unclear":
        if (approval.asks++ === 0) this.askAgain(approval);
        else this.leaveOnScreen(approval);
        break;
      case "failed":
        this.leaveOnScreen(approval);
        break;
    }
    return true;
  }

  private async decide(
    approval: Approval,
    verdict: "approve" | "deny" | "change",
    words: string,
  ): Promise<void> {
    const action = approval.action!;
    approval.deciding = true;
    const decision = await bestEffort(
      "live-voice.decide-approval",
      this.host.decide(action, verdict === "approve"),
    );
    approval.deciding = false;
    if (verdict === "change" && decision !== "done") this.host.settleWords();
    if (this.current !== approval) return;
    if (decision === "changed") {
      // Another card took its place, so the caller has not heard what it would do.
      approval.stage = "waiting";
      void this.prepare(approval);
      return;
    }
    if (decision !== "done") {
      if (decision === "gone") {
        this.tell(approval, SPOKEN_APPROVAL_REPLIES.settledElsewhere, false);
        this.close(approval);
      } else this.leaveOnScreen(approval);
      return;
    }
    if (verdict !== "change") {
      const { approved, denied } = SPOKEN_APPROVAL_REPLIES;
      this.tell(approval, verdict === "approve" ? approved : denied, false);
      this.close(approval);
      return;
    }
    const callId = this.replyCallIds.at(-1) ?? approval.callId;
    this.tell(approval, SPOKEN_APPROVAL_REPLIES.changing, true);
    this.close(approval);
    await this.host.change(callId, action, words);
  }

  private askAgain(approval: Approval): void {
    // Answering the new question does not depend on how far an earlier word let the reading go.
    const { cutShort, lines } = approval;
    if (!cutShort)
      void this.readWhole(approval, lines.join(" ")).then((whole) => {
        approval.heardWhole ||= whole && approval.lines === lines;
      });
    this.host.floor.speak({
      unprompted: false,
      stillTrue: () => this.current === approval,
      say: () => {
        this.tell(approval, SPOKEN_APPROVAL_REPLIES.askAgain, true);
        this.watchSilence(approval);
      },
    });
  }

  private leaveOnScreen(approval: Approval): void {
    this.tell(approval, SPOKEN_APPROVAL_REPLIES.onScreen, true);
    this.close(approval);
  }

  /** The caller went on to something else: that comes first, and the approval returns once. */
  private putAside(approval: Approval): void {
    if (!approval.returned) {
      approval.returned = true;
      approval.stage = "waiting";
      approval.words = [];
      this.queue.unshift(approval);
    }
    this.paused = true;
    this.close(approval);
    const wait = () => {
      this.comeBackTimer = setTimeout(() => {
        if (this.host.unanswered()) wait();
        else this.resume();
      }, COME_BACK_MS);
    };
    clearTimeout(this.comeBackTimer);
    wait();
  }

  private resume(): void {
    if (!this.paused) return;
    clearTimeout(this.comeBackTimer);
    this.paused = false;
    this.next();
  }

  private close(approval: Approval): void {
    if (this.current !== approval) return;
    this.current = undefined;
    clearTimeout(this.silenceTimer);
    for (const tell of this.held.splice(0)) tell();
    this.next();
  }

  private watchSilence(approval: Approval): void {
    clearTimeout(this.silenceTimer);
    this.silenceTimer = setTimeout(
      () => {
        if (this.current !== approval) return;
        if (
          this.outOfReach ||
          this.understanding ||
          this.talking ||
          this.host.floor.quietMs < SILENCE_MS
        )
          this.watchSilence(approval);
        else if (!approval.lines.length && approval.readings < MAX_READINGS)
          this.read(approval, false);
        else this.leaveOnScreen(approval);
      },
      Math.max(1_000, SILENCE_MS - this.host.floor.quietMs),
    );
  }

  /** False when what the caller said is not transcribed in time. */
  private callerDone(): Promise<boolean> {
    if (!this.talking) return Promise.resolve(true);
    return new Promise((resolve) => this.transcribed.push(resolve));
  }

  private transcriptDone(heard: boolean): void {
    this.talking = false;
    clearTimeout(this.talkingTimer);
    for (const resolve of this.transcribed.splice(0)) resolve(heard);
  }
}
