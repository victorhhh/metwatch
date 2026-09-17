// ---------------------------------------------------------------------------
// Terminal prompts for secrets (passwords): input is not echoed.
// Without a TTY (scripts), the first line of stdin is used instead.
// ---------------------------------------------------------------------------

/** Read one line from piped stdin. */
export async function readStdinLine(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.from(chunk as Uint8Array));
    if (Buffer.concat(chunks).includes(10)) break;
  }
  return Buffer.concat(chunks).toString('utf-8').split(/\r?\n/)[0] ?? '';
}

/** Ask for a visible answer (e.g. a username). */
export async function promptLine(label: string): Promise<string> {
  process.stderr.write(label);
  if (!process.stdin.isTTY) return readStdinLine();
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    process.stdin.once('data', (chunk: string) => {
      process.stdin.pause();
      resolve(chunk.split(/\r?\n/)[0]!.trim());
    });
  });
}

/** Ask for a secret without echoing it. */
export function promptHidden(label: string): Promise<string> {
  if (!process.stdin.isTTY) return readStdinLine();
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let value = '';
    process.stderr.write(label);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    const done = (err?: Error): void => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
      if (err) reject(err); else resolve(value);
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return done();
        if (ch === '') return done(new Error('Cancelled.'));
        if (ch === '' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

/** Ask for a new password twice. */
export async function promptNewPassword(): Promise<string> {
  const first = await promptHidden('New password: ');
  if (!process.stdin.isTTY) return first;
  const second = await promptHidden('Repeat password: ');
  if (first !== second) throw new Error('The passwords do not match.');
  return first;
}
