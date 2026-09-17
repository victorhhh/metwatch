// ---------------------------------------------------------------------------
// Line splitter
//
// Turns a stream of text chunks into complete lines. A chunk boundary can fall
// in the middle of a line, so the trailing partial line is held back until the
// next chunk (or `flush()`) completes it. Blank lines are dropped.
// ---------------------------------------------------------------------------

export interface LineSplitter {
  push:  (chunk: string) => void;
  /** Emit any buffered partial line (call when the stream ends). */
  flush: () => void;
}

export function createLineSplitter(onLine: (line: string) => void): LineSplitter {
  let partial = '';
  return {
    push(chunk: string): void {
      const parts = (partial + chunk).split(/\r?\n/);
      partial = parts.pop() ?? '';
      for (const line of parts) {
        if (line.trim()) onLine(line);
      }
    },
    flush(): void {
      if (partial.trim()) onLine(partial);
      partial = '';
    },
  };
}
