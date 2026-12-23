import type { Transport } from "./transport";

/** What the decks and the picture are doing; moves write it, the page reads it. */
export interface Booth {
  t: Transport;
  /** Level per deck: [A, B]. */
  deck: [number, number];
  /** Per stem, for each deck (drums, bass, music, vocals). */
  stems: [number[], number[]];
  /** The deck that's playing: 0 = A, 1 = B. */
  lead: 0 | 1;
  /** Flash of a hit: set to 1, the picture lets it fall. */
  punch: number;
  /** 0..1, how molten the record is. */
  melt: number;
  /** The crate a switch-up lands in: how much faster it turns than this one, and the hand that puts it on. */
  next?: { ratio: number; put: () => void } | undefined;
}

export interface Move {
  name: string;
  what: string;
  /** Length in beats, then [beat, action] steps. */
  beats: number;
  steps: (b: Booth) => [number, () => void][];
  /** Only at the booth: not one of the page's ten pads. */
  desk?: boolean;
}

const ALL = [1, 1, 1, 1];
const solo = (b: Booth, d: 0 | 1) => {
  b.deck = d ? [0, 1] : [1, 0];
  b.stems = [[...ALL], [...ALL]];
};
/** The other deck takes over, from the top. */
const land = (b: Booth, from: number) => () => {
  b.lead = b.lead ? 0 : 1;
  solo(b, b.lead);
  b.t.endLoop();
  b.t.setFx(20000, 0);
  b.t.setRate(1, 0.05);
  b.t.jump(from);
  b.punch = 1;
};
const beatOf = (b: Booth) => Math.floor(b.t.pos * 4 + 0.05) / 4;

/** Ten of the app's twenty, performed on the page's two songs. */
export const MOVES: Move[] = [
  {
    name: "Double drop",
    what: "Both drops hit together, one bassline.",
    beats: 4,
    steps: (b) => {
      const at = beatOf(b);
      return [
        [0, () => b.t.setLoop(at, 1 / 8)],
        [2, () => b.t.setLoop(at, 1 / 16)],
        [3, () => b.t.setLoop(at, 1 / 32)],
        [3.5, () => (b.deck = [0, 0])],
        [4, () => {
          b.t.endLoop();
          b.t.jump(4);
          b.deck = [1, 1];
          b.stems = [[1, 0, 1, 1], [0.8, 1, 0.8, 0]];
          b.punch = 1.6;
        }],
      ];
    },
  },
  {
    name: "Trade",
    what: "Two drops swapped back and forth, beat by beat.",
    beats: 8,
    steps: (b) => {
      const other = b.lead ? 0 : 1;
      const s: [number, () => void][] = [0, 2, 4, 5, 6, 6.5, 7, 7.5].map((at, i) => [at, () => {
        solo(b, i % 2 ? b.lead : other);
        b.punch = 0.7;
      }]);
      return [...s, [8, land(b, 4)]];
    },
  },
  {
    name: "Rewind",
    what: "The crowd wants it again. Spin it back.",
    beats: 5,
    steps: (b) => [
      [0, () => b.t.setRate(-7, 0.0004)],
      [3, () => b.t.setRate(0, 0.002)],
      [5, () => {
        b.t.jump(0);
        b.t.setRate(1, 0.05);
        b.punch = 1.3;
      }],
    ],
  },
  {
    name: "Tape stop",
    what: "The deck dies, the next song walks in.",
    beats: 4,
    steps: (b) => [
      [0, () => b.t.setRate(0, 0.00007)],
      [4, land(b, 0)],
    ],
  },
  {
    name: "Loop roll",
    what: "A beat, half, quarter, eighth. Then let go.",
    beats: 8,
    steps: (b) => {
      const at = beatOf(b);
      const len: [number, number][] = [[0, 1 / 4], [4, 1 / 8], [6, 1 / 16], [7, 1 / 32]];
      return [...len.map(([when, l]): [number, () => void] => [when, () => b.t.setLoop(at, l)]), [8, () => {
        b.t.endLoop();
        b.t.jump(at + 2);
        b.punch = 1;
      }]];
    },
  },
  {
    name: "Echo out",
    what: "Cut the song, leave its ghost.",
    beats: 5,
    steps: (b) => [
      [0, () => b.t.setFx(20000, 0.9)],
      [1, () => (b.deck = [0, 0])],
      [1.2, () => b.t.setFx(20000, 0)],
      [5, land(b, 0)],
    ],
  },
  {
    name: "Chop in",
    what: "The next song's voice, chopped over this one.",
    beats: 8,
    steps: (b) => {
      const next = b.lead ? 0 : 1;
      const say = (v: number) => () => {
        b.deck = [1, 1];
        b.stems = [[...ALL], [...ALL]];
        b.stems[next] = [0, 0, 0, v];
        b.stems[b.lead] = [1, 1, 0.6, 0];
      };
      const s: [number, () => void][] = [[0, () => b.t.jump(next ? 2 : 4)]];
      for (const at of [0, 1, 2, 3, 4, 4.5, 5, 5.5, 6, 6.25, 6.5, 6.75, 7]) s.push([at, say(1.2)], [at + (at < 4 ? 0.6 : at < 6 ? 0.3 : 0.15), say(0)]);
      return [...s.sort((x, y) => x[0] - y[0]), [8, land(b, 0)]];
    },
  },
  {
    name: "Melt",
    what: "Everything goes under water, and comes up as another song.",
    beats: 8,
    steps: (b) => [
      [0, () => {
        b.melt = 1;
        b.t.setFx(240, 0.25, 0.7);
      }],
      [4, () => {
        b.lead = b.lead ? 0 : 1;
        solo(b, b.lead);
        b.t.setFx(20000, 0, 0.8);
      }],
      [6, () => (b.melt = 0)],
    ],
  },
  {
    name: "Drum swap",
    what: "The next song's drums slide in under this one's tune.",
    beats: 8,
    steps: (b) => {
      const [out, inn] = [b.lead, b.lead ? 0 : 1] as const;
      const set = (o: number[], i: number[]) => () => {
        b.deck = [1, 1];
        b.stems[out] = o;
        b.stems[inn] = i;
        b.punch = 0.7;
      };
      return [[0, set([0, 1, 1, 1], [1, 0, 0, 0])], [4, set([0, 0, 1, 1], [1, 1, 0, 0])], [6, set([0, 0, 0, 1], [1, 1, 1, 0])], [8, () => {
        b.lead = inn;
        solo(b, inn);
        b.punch = 1;
      }]];
    },
  },
  {
    name: "Switch up",
    what: "The build speeds up until it's another tempo, and another style drops.",
    beats: 8,
    steps: (b) => {
      const at = beatOf(b);
      return [
        [0, () => {
          b.t.setLoop(at, 1 / 4);
          b.t.setRate(b.next?.ratio ?? 1.35, 0.00002);
        }],
        [4, () => b.t.setLoop(at, 1 / 8)],
        [6, () => b.t.setLoop(at, 1 / 16)],
        [7, () => b.t.setLoop(at, 1 / 32)],
        [7.5, () => (b.deck = [0, 0])],
        [8, () => {
          b.next?.put();
          land(b, 4)();
          b.punch = 1.6;
        }],
      ];
    },
  },
  {
    name: "Spin",
    what: "A flick back, and on where it would have been.",
    beats: 2,
    desk: true,
    steps: (b) => {
      const at = beatOf(b);
      return [
        [0, () => b.t.setRate(-6, 0.0012)],
        [1.6, () => b.t.setRate(0.3, 0.002)],
        [2, () => {
          b.t.jump(at + 0.5);
          b.t.setRate(1, 0.05);
          b.punch = 0.8;
        }],
      ];
    },
  },
];

/** Runs one move at a time against the wall clock, starting on the next beat. */
export class Performer {
  private queue: [number, () => void][] = [];
  private clock = 0;
  private end = 0;
  active = -1;

  play(b: Booth, i: number) {
    this.stop(b);
    const wait = (1 - ((b.t.pos * 4) % 1)) % 1;
    this.active = i;
    this.clock = -wait;
    this.end = MOVES[i]!.beats;
    this.queue = [];
    // Built when the beat arrives: steps look at where the record is then.
    this.queue.push([0, () => this.queue.push(...MOVES[i]!.steps(b))]);
  }
  /** Leaves the decks playing normally, whatever a move was half-way through. */
  stop(b: Booth) {
    if (this.active < 0) return;
    this.active = -1;
    this.queue = [];
    b.melt = 0;
    b.t.endLoop();
    b.t.setRate(1, 0.02);
    b.t.setFx(20000, 0);
    solo(b, b.lead);
  }
  advance(dt: number, speed = 1) {
    if (this.active < 0) return;
    this.clock += (dt / 0.45) * speed;
    while (this.queue[0] && this.queue[0][0] <= this.clock) this.queue.shift()![1]();
    if (!this.queue.length && this.clock >= this.end) this.active = -1;
  }
}
