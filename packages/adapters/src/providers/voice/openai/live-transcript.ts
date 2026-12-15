type Speaker = "agent" | "party";

interface Line {
  speaker: Speaker;
  words: { text: string; at: number }[];
  relayed: boolean;
  /** The other side has spoken since, or the turn is over: a short pause finishes this line. */
  yielded: boolean;
  /** For the far end: how far the model's line went before they spoke over the rest of it. */
  talkedOver?: string;
  timer?: ReturnType<typeof setTimeout>;
}

/** How long a silent speaker may still be in the middle of a line. People pause to think. */
const IDLE_MS = { agent: 1_200, party: 3_000 };
/** Transcription trails the audio, so late words still belong to a line the other side answered. */
const YIELDED_MS = 500;
/** An interrupted model is quiet for at least this long before it starts over. */
const START_OVER_MS = 1_000;
/** The model can begin its answer this long before the caller's words are transcribed. */
const EARLY_ANSWER_MS = 600;
/** The first words of a result can be dated this long before the model is said to have read it. */
const EARLY_RESULT_MS = 400;
/** The model falls silent this soon after it is interrupted; more than that is talking on. */
const TALKING_ON_MS = 600;
const SENTENCE_END = /[.!?…。！？]\s*$/u;
/** Sounds such as "[chuckle]" between the words; a line can end in the middle of one. */
const CUES = /\s*\[[\p{Ll} ]+(?:\]|$)/gu;
const ENDS_IN_CUE = /\[[\p{Ll} ]*\]?\s*$/u;

/**
 * Cuts GPT Live's two continuous transcripts into finished lines. The API sends only text
 * fragments, with no event that ends a turn; where one does end the caller's turns,
 * `partyTurnsEnd` is set and an answer alone does not cut their line short.
 */
export class LiveTranscript {
  /** In the order they were said; at most one per speaker. */
  private lines: Line[] = [];
  private relaying = false;

  constructor(
    private readonly emit: (line: {
      speaker: Speaker;
      text: string;
      relayed: boolean;
      talkedOver?: string;
    }) => void,
    private readonly partyTurnsEnd = false,
  ) {}

  /** `at` is the fragment's place on the session's clock. */
  add(speaker: Speaker, text: string, at: number): void {
    if (speaker === "agent" && this.endsBefore(text, at)) this.finish(speaker);
    const line = this.open(speaker) ?? this.begin(speaker, at);
    line.words.push({ text, at });
    this.arm(line);
  }

  /** Whether the last fragment of the open line is a sound rather than words. */
  endsInCue(speaker: Speaker): boolean {
    const words = this.open(speaker)?.words ?? [];
    return ENDS_IN_CUE.test(words.map(({ text }) => text).join(""));
  }

  /** The model is audible, so its line goes on even while no words arrive, as in long numbers. */
  agentAudible(): void {
    const line = this.open("agent");
    if (line) this.arm(line);
  }

  /**
   * The model read a handed-over result at this moment: what it says next is that result, once
   * it has finished its sentence. The first words can arrive, and be dated, just before this.
   */
  relayFrom(at: number): void {
    this.relaying = true;
    const words = this.open("agent")?.words ?? [];
    const first = words.findLastIndex(
      (word, index) =>
        word.at >= at - EARLY_RESULT_MS &&
        (index === 0 || SENTENCE_END.test(words[index - 1]!.text)),
    );
    if (first < 0) return;
    const result = words.splice(first);
    this.finish("agent");
    for (const word of result) this.add("agent", word.text, word.at);
  }

  /** Finishes the speaker's open line, after any line that began before it. */
  finish(speaker: Speaker): void {
    const index = this.lines.findIndex((line) => line.speaker === speaker);
    if (index >= 0) this.emitFirst(index + 1);
  }

  /** One sentence can be cut into several turns, so the line still waits for a pause. */
  partyTurnEnded(): void {
    const line = this.open("party");
    if (line) this.yield(line);
  }

  finishAll(): void {
    this.emitFirst(this.lines.length);
  }

  /** Whether the model's open line is over and this fragment begins another. */
  private endsBefore(text: string, at: number): boolean {
    const line = this.open("agent");
    const last = line?.words.at(-1);
    if (!line || !last) return false;
    if (this.relaying && !line.relayed && SENTENCE_END.test(last.text)) return true;
    // After a pause it can go on with its line, or drop it and begin another sentence.
    return at - last.at >= START_OVER_MS && /^\s+\p{Lu}/u.test(text);
  }

  private open(speaker: Speaker): Line | undefined {
    return this.lines.find((line) => line.speaker === speaker);
  }

  private begin(speaker: Speaker, at: number): Line {
    for (const other of this.lines) {
      if (other.speaker === "agent" || !this.partyTurnsEnd) this.yield(other);
    }
    if (speaker === "party") this.relaying = false;
    const relayed = speaker === "agent" && this.relaying;
    const line: Line = { speaker, words: [], relayed, yielded: false };
    const answered =
      speaker === "party" && at - (this.lines[0]?.words[0]?.at ?? 0) < EARLY_ANSWER_MS;
    if (answered) this.lines.unshift(line);
    else this.lines.push(line);
    return line;
  }

  private yield(line: Line): void {
    line.yielded = true;
    this.arm(line);
  }

  private arm(line: Line): void {
    clearTimeout(line.timer);
    line.timer = setTimeout(
      () => this.finish(line.speaker),
      line.yielded ? YIELDED_MS : IDLE_MS[line.speaker],
    );
  }

  /** The far end spoke while the model went on with the line before theirs. */
  private markTalkedOver(): void {
    const [agent, party] = this.lines;
    const from = party?.words[0]?.at;
    if (agent?.speaker !== "agent" || from === undefined) return;
    if (agent.words.at(-1)!.at - from <= TALKING_ON_MS) return;
    party!.talkedOver = lineText(agent.words.filter((word) => word.at <= from));
  }

  private emitFirst(count: number): void {
    this.markTalkedOver();
    for (const line of this.lines.splice(0, count)) {
      clearTimeout(line.timer);
      const text = lineText(line.words);
      const { speaker, relayed, talkedOver } = line;
      if (hasWords(text)) this.emit({ speaker, text, relayed, talkedOver });
    }
  }
}

function lineText(words: Line["words"]): string {
  return words
    .map((word) => word.text)
    .join("")
    .replace(CUES, "")
    .replace(/\s+/gu, " ")
    .trim();
}

/** Whether a fragment says something; background noise is transcribed as lone punctuation. */
export function hasWords(text: string): boolean {
  return /[\p{L}\p{N}]/u.test(text);
}
