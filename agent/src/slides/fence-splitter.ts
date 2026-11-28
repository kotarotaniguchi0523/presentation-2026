/**
 * Chunk-boundary-safe incremental Markdown / `ui+jsx` fence splitter.
 *
 * Mirrors ingenui's `ui+jsx` convention (Spec §7.2):
 * - Opens a UI stream on a CommonMark backtick fence whose info string is `ui+jsx`.
 * - Ignores `ui+jsx` appearing inside ordinary Markdown fenced code blocks (e.g. ```tsx).
 * - Streams JSX characters eagerly inside `ui+jsx` once a partial line cannot be a closing fence.
 * - Handles fence markers split arbitrarily across chunks (including 1-byte chunks).
 */

export interface UiJsxSplitHandlers {
  onText(text: string): void;
  onUiOpen(blockIndex: number): void;
  onUiDelta(text: string): void;
  onUiClose(terminated: boolean): void;
}

export interface UiJsxSplitter {
  write(chunk: string): void;
  end(): void;
}

const UI_OPEN_RE = /^ {0,3}(`{3,})[ \t]*ui\+jsx[ \t]*$/;
const REGULAR_FENCE_OPEN_RE = /^ {0,3}(`{3,})([^`]*)$/;

function isFenceClose(line: string, minSize: number): boolean {
  let i = 0;
  while (i < line.length && line[i] === " ") i++;
  if (i > 3) return false;
  const start = i;
  while (i < line.length && line[i] === "`") i++;
  if (i - start < minSize) return false;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  return i === line.length;
}

function isFencePrefix(
  line: string,
  minSize: number,
  isRestPrefix: (rest: string) => boolean,
): boolean {
  let i = 0;
  while (i < line.length && line[i] === " ") i++;
  if (i > 3) return false;
  const backtickStart = i;
  while (i < line.length && line[i] === "`") i++;
  if (i === line.length) return true;
  if (i - backtickStart < minSize) return false;
  while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
  return isRestPrefix(line.slice(i));
}

function isFenceClosePrefix(line: string, size: number): boolean {
  return isFencePrefix(line, size, (rest) => rest === "");
}

type Mode =
  | { kind: "markdown" }
  | { kind: "markdown-fence"; size: number }
  | { kind: "ui"; size: number };

export function createUiJsxSplitter(handlers: UiJsxSplitHandlers): UiJsxSplitter {
  let mode: Mode = { kind: "markdown" };
  let line = "";
  let lineFlushed = false;
  let blockCount = 0;
  let ended = false;

  const appendPartial = (text: string): void => {
    if (!text) return;
    if (mode.kind === "ui") {
      if (lineFlushed) {
        handlers.onUiDelta(text);
        return;
      }
      line += text;
      if (!isFenceClosePrefix(line, mode.size)) {
        handlers.onUiDelta(line);
        lineFlushed = true;
        line = "";
      }
      return;
    }

    if (mode.kind === "markdown") {
      if (lineFlushed) {
        handlers.onText(text);
        return;
      }
      line += text;
      // Hold back only while this partial line could still become ```ui+jsx or a regular fence
      if (!isFencePrefix(line, 3, () => true)) {
        handlers.onText(line);
        lineFlushed = true;
        line = "";
      }
      return;
    }

    // markdown-fence: emit eagerly once we know it can't be a closing fence
    if (lineFlushed) {
      handlers.onText(text);
      return;
    }
    line += text;
    if (!isFenceClosePrefix(line, mode.size)) {
      handlers.onText(line);
      lineFlushed = true;
      line = "";
    }
  };

  const completeLine = (eof: boolean): void => {
    const full = line;
    const flushed = lineFlushed;
    line = "";
    lineFlushed = false;
    const nl = eof ? "" : "\n";

    if (mode.kind === "ui") {
      if (!flushed && isFenceClose(full, mode.size)) {
        mode = { kind: "markdown" };
        handlers.onUiClose(true);
        return;
      }
      const chunk = flushed ? nl : full + nl;
      if (chunk) handlers.onUiDelta(chunk);
      return;
    }

    if (mode.kind === "markdown-fence") {
      if (!flushed && isFenceClose(full, mode.size)) {
        mode = { kind: "markdown" };
      }
      const chunk = flushed ? nl : full + nl;
      if (chunk) handlers.onText(chunk);
      return;
    }

    if (!flushed) {
      const uiMatch = UI_OPEN_RE.exec(full);
      if (uiMatch?.[1]) {
        mode = { kind: "ui", size: uiMatch[1].length };
        handlers.onUiOpen(blockCount++);
        return;
      }
      const fenceMatch = REGULAR_FENCE_OPEN_RE.exec(full);
      if (fenceMatch?.[1]) {
        mode = { kind: "markdown-fence", size: fenceMatch[1].length };
      }
    }

    const chunk = flushed ? nl : full + nl;
    if (chunk) handlers.onText(chunk);
  };

  return {
    write(chunk: string): void {
      if (ended || !chunk) return;
      let rest = chunk;
      for (;;) {
        const nl = rest.indexOf("\n");
        if (nl === -1) {
          appendPartial(rest);
          break;
        }
        appendPartial(rest.slice(0, nl));
        completeLine(false);
        rest = rest.slice(nl + 1);
      }
    },
    end(): void {
      if (ended) return;
      ended = true;
      if (line !== "" || lineFlushed) {
        completeLine(true);
      }
      if (mode.kind === "ui") {
        mode = { kind: "markdown" };
        handlers.onUiClose(false);
      }
    },
  };
}
