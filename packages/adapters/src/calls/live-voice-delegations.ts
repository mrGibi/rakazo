import { announcesHangUp, isFarewell, newClientId } from "@rakazo/core";
import { LIVE_VOICE_DELEGATION_REPLIES } from "./live-voice.prompt.js";

/** After a goodbye the model has this long to answer it before the call ends. */
const GOODBYE_TIMEOUT_MS = 5_000;
/** The model may still delegate the caller's words this long after it began to answer them. */
const DELEGATION_WAIT_MS = 5_000;
/** How much of the conversation is looked at to tell whether words still have to be handed over. */
const MAX_OPEN_LINES = 8;

interface LiveVoiceDelegationHost {
  /** Adds a line to the chat. Lines and sent words land in the order they were given. */
  record(speaker: "user" | "bot", text: string): void;
  /**
   * Sends the caller's words to the bot and follows its work on them. `earlier` ones are in the
   * chat already and belong to the same request.
   */
  send(callId: string, words: string, earlier: string): Promise<void>;
  /** Calls back once nobody speaks, if `stillTrue` then. */
  whenQuiet(stillTrue: () => boolean, then: () => void): void;
  /** Whether these lines of the call ask for work that nobody is doing. */
  needsWork(lines: string[]): Promise<boolean>;
  /** Whether any of the bot's work for this call is still under way. */
  underWay(): boolean;
  /** Answers a delegation; without `speak` the model takes it in silently. */
  answer(callId: string, text: string, speak: boolean): void;
  /** The caller waits for the bot while nobody speaks. */
  waiting(): void;
  hangUp(): void;
  /** Hangs up once the model has been heard out, if `stillTrue` then. */
  hangUpAfterWords(stillTrue: () => boolean): void;
}

/**
 * Turns the delegations of a live voice model into the bot's work. The model only says that it
 * hands something over, so the work is whatever the caller said last, and each thing they say
 * is handed over at most once, however often the model asks. A model can also promise work and
 * never delegate it, so words it only answered are looked at once, and handed over if need be.
 */
export class LiveVoiceDelegations {
  /** What the caller said since the model last spoke, not yet in the chat. */
  private unrecorded: string[] = [];
  /** What the model answered to those words, held back with them until it is clear who answers. */
  private reply: string[] = [];
  private held: ReturnType<typeof setTimeout> | undefined;
  /** The caller's last turn, while it is in the chat and the bot was not asked about it. */
  private unasked = "";
  /** What was said since the bot last got the caller's words or they were found to need no work. */
  private open: { user: boolean; line: string }[] = [];
  /** Whether the model said something of its own since the bot last got the caller's words. */
  acknowledged = false;
  private goodbye: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly host: LiveVoiceDelegationHost) {}

  /** The caller goes on talking, so an earlier goodbye no longer ends the call. */
  speaking(): void {
    clearTimeout(this.goodbye);
    this.goodbye = undefined;
  }

  heard(text: string): void {
    if (this.held) this.flush();
    this.unrecorded.push(text);
    this.note(true, text);
    if (isFarewell(text)) this.sayingGoodbye();
  }

  /** `relayed` lines read out an answer the bot has already written in the chat. */
  said(text: string, relayed: boolean): void {
    if (!relayed) this.acknowledged = true;
    // The model often says this without handing it over. Work under way ends the call itself.
    if (!relayed && announcesHangUp(text) && !this.host.underWay()) this.sayingGoodbye();
    const { goodbye } = this;
    if (!relayed || goodbye) this.reply.push(text);
    this.note(false, relayed ? `(reading a result) ${text}` : text);
    if (goodbye || !this.unrecorded.length) this.flush();
    else this.held ??= setTimeout(() => this.review(), DELEGATION_WAIT_MS);
    if (goodbye) this.host.hangUpAfterWords(() => this.goodbye === goodbye);
    else this.host.waiting();
  }

  private sayingGoodbye(): void {
    this.goodbye ??= setTimeout(() => this.host.hangUp(), GOODBYE_TIMEOUT_MS);
  }

  private note(user: boolean, line: string): void {
    this.open = [...this.open, { user, line }].slice(-MAX_OPEN_LINES);
  }

  /** The model answered these words and did not delegate them, though it may have promised to. */
  private review(): void {
    const { unrecorded } = this;
    if (!unrecorded.length) {
      this.flush();
      return;
    }
    // New words, a delegation and the end of the call all replace them.
    const stillTrue = () => this.unrecorded === unrecorded && !this.goodbye;
    this.host.whenQuiet(stillTrue, () => {
      const lines = this.open.map(({ user, line }) => `${user ? "User" : "Assistant"}: ${line}`);
      void this.host.needsWork(lines).then((needed) => {
        if (!stillTrue()) return;
        if (needed) {
          const said = this.open.flatMap(({ user, line }) => (user ? [line] : []));
          const earlier = said.slice(0, -unrecorded.length).join(" ");
          void this.handOver(newClientId(), unrecorded.join(" "), earlier);
        } else {
          this.open = [];
          this.flush();
        }
      });
    });
  }

  /** Records what is still held back. */
  flush(): void {
    clearTimeout(this.held);
    this.held = undefined;
    for (const line of this.unrecorded) this.host.record("user", line);
    if (this.unrecorded.length) this.unasked = this.unrecorded.join(" ");
    this.unrecorded = [];
    for (const line of this.reply) this.host.record("bot", line);
    this.reply = [];
  }

  /** The caller's last words are dealt with, so a delegation does not hand them over again. */
  settle(): void {
    this.flush();
    this.unasked = "";
    this.open = [];
  }

  /** Forgets them, since they reach the chat another way. */
  drop(): void {
    this.unrecorded = [];
    this.unasked = "";
    this.open = [];
  }

  end(): void {
    clearTimeout(this.goodbye);
    this.flush();
  }

  async take(callId: string): Promise<void> {
    if (this.goodbye) {
      this.host.answer(callId, LIVE_VOICE_DELEGATION_REPLIES.sayGoodbye, true);
      return;
    }
    const words = this.unrecorded.join(" ") || this.unasked;
    if (!words) {
      const { alreadyWorking, nothingToHandOver } = LIVE_VOICE_DELEGATION_REPLIES;
      this.host.answer(callId, this.host.underWay() ? alreadyWorking : nothingToHandOver, false);
      return;
    }
    this.acknowledged = false;
    await this.handOver(callId, words);
  }

  private async handOver(callId: string, words: string, earlier = ""): Promise<void> {
    this.drop();
    const sent = this.host.send(callId, words, earlier);
    this.flush();
    await sent;
  }
}
