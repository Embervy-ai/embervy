// Opens the terminal so that Brain outlives its disappearance.
// A server that shuts down ends tmux and Brain in the same moment. Reading from the
// lost terminal, writing to it and leaving raw mode then all fail; unhandled, the
// first of these errors ended the process before the session reached the archive.
import readline from "node:readline";

/** `failed` hears each kind of error once; the app channel keeps running without a terminal. */
export function openTerminal(input: NodeJS.ReadStream, output: NodeJS.WriteStream, errors: NodeJS.WriteStream, failed: (error: string) => void): readline.Interface {
  const reported = new Set<string>();
  const note = (error: unknown) => {
    const kind = String((error as NodeJS.ErrnoException)?.code ?? "unknown");
    if (reported.has(kind)) return;
    reported.add(kind);
    failed(String((error as Error)?.message ?? error));
  };
  for (const stream of [input, output, errors]) stream.on("error", note);
  // readline leaves raw mode from inside its own close handler, where nobody could catch this.
  const setRawMode = input.setRawMode?.bind(input);
  if (setRawMode) input.setRawMode = (mode) => {
    try { return setRawMode(mode); } catch (error) { note(error); return input; }
  };
  const lines = readline.createInterface({ input, output, prompt: "> " });
  // It listens on the input as well and raises a read error again under its own name.
  lines.on("error", note);
  return lines;
}
