import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";

/**
 * Call `onLine` for each LF-terminated record of `input` (a trailing CR is dropped), and for what
 * is left when it ends. Node's readline also splits on U+2028 and U+2029, which JSON.stringify
 * leaves raw inside strings, so a model reply holding one would arrive as two broken records.
 */
export function readJsonLines(input: Readable, onLine: (line: string) => void): void {
  const decoder = new StringDecoder("utf8");
  let buffered = "";
  const emit = (line: string) => {
    const record = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (record.trim()) onLine(record);
  };
  input.on("data", (chunk: Buffer | string) => {
    buffered += typeof chunk === "string" ? chunk : decoder.write(chunk);
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      emit(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf("\n");
    }
  });
  input.on("end", () => {
    emit(buffered + decoder.end());
    buffered = "";
  });
  // A socket's errors also reach its close; without a listener an EPIPE would crash the process.
  input.on("error", () => {});
}
