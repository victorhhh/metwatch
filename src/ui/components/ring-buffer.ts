// ---------------------------------------------------------------------------
// RingBuffer — fixed-size numeric history for charts.
//
// Mutated in place (no allocation per sample). `count` tracks how many samples
// were actually pushed, so charts don't draw the zero-filled tail of an
// unfilled buffer as real data.
// ---------------------------------------------------------------------------

export class RingBuffer {
  private readonly buf: Float64Array;
  private head = 0;
  /** Number of real samples stored (≤ capacity). */
  count = 0;

  constructor(readonly capacity: number) {
    this.buf = new Float64Array(capacity);
  }

  push(value: number): void {
    this.buf[this.head] = value;
    this.head = (this.head + 1) % this.capacity;
    if (this.count < this.capacity) this.count++;
  }

  /** The most recent `n` samples, oldest first. */
  last(n: number): number[] {
    const len = Math.min(n, this.count);
    const out = new Array<number>(len);
    for (let i = 0; i < len; i++) {
      out[i] = this.buf[(this.head - len + i + this.capacity) % this.capacity]!;
    }
    return out;
  }

  /** Max of the most recent `n` samples (0 if empty). */
  maxOfLast(n: number): number {
    let m = 0;
    for (const v of this.last(n)) if (v > m) m = v;
    return m;
  }
}
