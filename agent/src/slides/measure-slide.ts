import type { SlideLayoutIssue } from "../protocol";

interface RgbColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

export function parseRgbColor(raw: string): RgbColor | null {
  const m = raw
    .trim()
    .match(
      /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/i,
    );
  if (!m) return null;
  const r = Number(m[1]);
  const g = Number(m[2]);
  const b = Number(m[3]);
  const a = m[4] !== undefined ? Number(m[4]) : 1;
  if ([r, g, b, a].some((n) => Number.isNaN(n))) return null;
  return { r, g, b, a };
}

function relativeLuminance(c: RgbColor): number {
  const channel = (v: number) => {
    const s = Math.max(0, Math.min(255, v)) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
}

export function contrastRatio(fg: RgbColor, bg: RgbColor): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function resolveBackground(el: HTMLElement): RgbColor {
  let cur: HTMLElement | null = el;
  while (cur) {
    const parsed = parseRgbColor(getComputedStyle(cur).backgroundColor);
    if (parsed && parsed.a > 0.05) return parsed;
    cur = cur.parentElement;
  }
  return { r: 255, g: 255, b: 255, a: 1 };
}

function hasDirectVisibleText(el: HTMLElement): boolean {
  for (const node of el.childNodes) {
    if (
      node.nodeType === Node.TEXT_NODE &&
      node.textContent &&
      node.textContent.trim().length > 0
    ) {
      return true;
    }
  }
  return false;
}

const MAX_ISSUES = 12;

export function measureCurrentSlide(root: HTMLElement, slideIndex: number): SlideLayoutIssue[] {
  const stage =
    root.querySelector<HTMLElement>(".deck .stage") ?? root.querySelector<HTMLElement>(".stage");
  if (!stage) return [];

  const stageRect = stage.getBoundingClientRect();
  if (stageRect.width <= 0 || stageRect.height <= 0) return [];

  const scaleX = stage.clientWidth > 0 ? stage.clientWidth / stageRect.width : 1;
  const scaleY = stage.clientHeight > 0 ? stage.clientHeight / stageRect.height : 1;

  const issues: SlideLayoutIssue[] = [];
  const seen = new Set<string>();
  const push = (kind: SlideLayoutIssue["kind"], message: string) => {
    if (issues.length >= MAX_ISSUES) return;
    const key = `${kind}:${message}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({ slideIndex, kind, message: message.slice(0, 300) });
  };

  if (stage.scrollHeight > stage.clientHeight + 2) {
    const overflow = Math.round(stage.scrollHeight - stage.clientHeight);
    push("clip_bottom", `Slide content overflows bottom by ${overflow}px (1920x1080 canvas)`);
  }
  if (stage.scrollWidth > stage.clientWidth + 2) {
    const overflow = Math.round(stage.scrollWidth - stage.clientWidth);
    push("clip_right", `Slide content overflows right by ${overflow}px (1920x1080 canvas)`);
  }

  for (const el of stage.querySelectorAll<HTMLElement>("*")) {
    if (issues.length >= MAX_ISSUES) break;
    if (el.closest(".pager, .suraido-pager")) continue;
    const style = getComputedStyle(el);
    if (style.display === "none" || style.visibility === "hidden" || Number(style.opacity) === 0) {
      continue;
    }

    if (el instanceof HTMLImageElement && el.complete && el.naturalWidth === 0) {
      push("broken_image", `Image failed to load: ${el.getAttribute("src") ?? "(no src)"}`);
      continue;
    }

    const rect = el.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const bottomOver = Math.round((rect.bottom - stageRect.bottom) * scaleY);
      if (bottomOver > 2) {
        push(
          "clip_bottom",
          `<${el.tagName.toLowerCase()}> clips past bottom edge by ${bottomOver}px`,
        );
      }
      const rightOver = Math.round((rect.right - stageRect.right) * scaleX);
      if (rightOver > 2) {
        push("clip_right", `<${el.tagName.toLowerCase()}> clips past right edge by ${rightOver}px`);
      }
    }

    if (hasDirectVisibleText(el)) {
      const fontSize = Number.parseFloat(style.fontSize);
      if (!Number.isNaN(fontSize) && fontSize < 30) {
        const snippet = (el.textContent ?? "").trim().slice(0, 28);
        push(
          "small_text",
          `<${el.tagName.toLowerCase()}> font-size ${Math.round(fontSize)}px < 30px ("${snippet}")`,
        );
      }

      const fg = parseRgbColor(style.color);
      if (fg) {
        const bg = resolveBackground(el);
        const ratio = contrastRatio(fg, bg);
        if (ratio < 4.5) {
          const snippet = (el.textContent ?? "").trim().slice(0, 28);
          push(
            "low_contrast",
            `<${el.tagName.toLowerCase()}> contrast ${ratio.toFixed(2)}:1 < 4.5:1 ("${snippet}")`,
          );
        }
      }
    }
  }

  return issues;
}
