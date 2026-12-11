import { Step, type VNode } from "suraido.js";

/** Cloudflare のドキュメントにある製品アイコン（CC BY 4.0。出どころは icons/cloudflare/README.md）。 */
const ICONS = import.meta.glob<string>("./icons/cloudflare/*.svg", {
  query: "?raw",
  import: "default",
  eager: true,
});

/**
 * draw.io（diagrams.net）のファイルを、スライドの SVG にする。
 *
 * ファイルは draw.io でそのまま開いて直せる（.drawio の中身の mxGraphModel）。読むのは、ここで使う分だけ:
 * - 箱（vertex）: 位置と大きさ、文字、fillColor / strokeColor / fontColor / fontSize / fontStyle / rounded / dashed、
 *   align / verticalAlign（枠の名札を左上に置くため）
 * - 線（edge）: source / target、exitX / exitY / entryX / entryY、折れ点（points）、文字、dashed、
 *   strokeColor / strokeWidth / fontColor（矢印の先も線の色になる）、
 *   startArrow / endArrow（none で矢印を描かない）
 * - 線の文字の位置: mxGeometry の中の `<mxPoint as="offset">`（線の真ん中からのずれ。draw.io と同じ）
 * - 独自のキー。draw.io は知らないキーを残すので、開いても消えない
 *   - `step=N`: N 段目で出す（suraido.js の `<Step n={N}>` で包む）
 *   - `icon=名前`: Cloudflare の構成図と同じ形の札にする。上に icons/cloudflare/名前.svg、下に太字の名前
 *   - `subColor` / `subSize`: 2行目からの文字（状態の説明）の色と大きさ。1行目だけが名前の太字になる
 *
 * 図は縮めずに 1:1 で置く（viewBox と幅が同じ）。だから fontSize が、そのまま 1920x1080 のキャンバスでの文字の大きさになる。
 */
export function Drawio({ xml, label }: { xml: string; label: string }) {
  const cells = parse(xml);
  const byId = new Map(cells.map((cell) => [cell.id, cell]));
  const boxes = cells.filter((cell) => cell.kind === "vertex");
  const lines = cells.filter((cell) => cell.kind === "edge");

  const drawn = boxes.map((box) => ({ box, rect: absolute(box, byId) }));
  const placed = new Map(drawn.map(({ box, rect }) => [box.id, rect]));
  const width = Math.max(...[...placed.values()].map((r) => r.x + r.w));
  const height = Math.max(...[...placed.values()].map((r) => r.y + r.h));

  return (
    <svg
      class="drawio"
      viewBox={`0 0 ${width} ${height}`}
      width={String(width)}
      height={String(height)}
      role="img"
      aria-label={label}
    >
      <defs>
        {[...new Set(lines.map((line) => lineColor(line.style)))].map((stroke) => (
          <marker
            id={arrowId(stroke)}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerUnits="userSpaceOnUse"
            markerWidth="20"
            markerHeight="20"
            orient="auto-start-reverse"
          >
            <path d="M1 1 L9 5 L1 9" fill="none" stroke={stroke} stroke-width="1.6" />
          </marker>
        ))}
      </defs>
      {drawn.map(({ box, rect }) => staged(box.style.step, drawBox(box, rect)))}
      {lines.map((line) => staged(line.style.step, drawLine(line, placed)))}
    </svg>
  );
}

type Style = Record<string, string>;
type Cell = {
  id: string;
  kind: "vertex" | "edge" | "other";
  parent?: string;
  value: string;
  style: Style;
  source?: string;
  target?: string;
  geometry: { x: number; y: number; w: number; h: number; points: Point[]; offset?: Point };
};
type Rect = { x: number; y: number; w: number; h: number };
type Point = { x: number; y: number };

function parse(xml: string): Cell[] {
  const doc = new DOMParser().parseFromString(xml, "application/xml");
  return [...doc.querySelectorAll("mxCell")].map((el) => {
    const geo = el.querySelector("mxGeometry");
    const num = (name: string) => Number(geo?.getAttribute(name) ?? 0);
    const points = [...(geo?.querySelectorAll("Array[as='points'] > mxPoint") ?? [])].map((p) => ({
      x: Number(p.getAttribute("x") ?? 0),
      y: Number(p.getAttribute("y") ?? 0),
    }));
    const offset = geo?.querySelector("mxPoint[as='offset']");
    return {
      id: el.getAttribute("id") ?? "",
      kind:
        el.getAttribute("vertex") === "1"
          ? "vertex"
          : el.getAttribute("edge") === "1"
            ? "edge"
            : "other",
      parent: el.getAttribute("parent") ?? undefined,
      value: el.getAttribute("value") ?? "",
      style: parseStyle(el.getAttribute("style") ?? ""),
      source: el.getAttribute("source") ?? undefined,
      target: el.getAttribute("target") ?? undefined,
      geometry: {
        x: num("x"),
        y: num("y"),
        w: num("width"),
        h: num("height"),
        points,
        offset: offset
          ? { x: Number(offset.getAttribute("x") ?? 0), y: Number(offset.getAttribute("y") ?? 0) }
          : undefined,
      },
    };
  });
}

function parseStyle(style: string): Style {
  const out: Style = {};
  for (const part of style.split(";")) {
    if (!part) continue;
    const [key, value = "1"] = part.split("=");
    out[key] = value;
  }
  return out;
}

/** 枠の中の箱は、枠からの相対位置で書かれている。キャンバスの上の位置に直す。 */
function absolute(cell: Cell, byId: Map<string, Cell>): Rect {
  const { x, y, w, h } = cell.geometry;
  const parent = cell.parent ? byId.get(cell.parent) : undefined;
  if (!parent || parent.kind !== "vertex") return { x, y, w, h };
  const base = absolute(parent, byId);
  return { x: base.x + x, y: base.y + y, w, h };
}

/** `step=N` があれば、N 段目で出す。 */
function staged(step: string | undefined, element: VNode) {
  return step ? <Step n={Number(step)}>{element}</Step> : element;
}

function drawBox(box: Cell, r: Rect) {
  const s = box.style;
  if (s.icon) return drawTile(box, r);
  const size = Number(s.fontSize ?? 32);
  const lines = textLines(box.value);
  const left = s.align === "left";
  const top = s.verticalAlign === "top";
  const tx = left ? r.x + 24 : r.x + r.w / 2;
  const ty = top ? r.y + 16 + size / 2 : r.y + r.h / 2 - ((lines.length - 1) * size * 1.25) / 2;
  const fill = color(s.fontColor, "#2f2c2a");
  return (
    <g data-cell={box.id}>
      <rect
        x={String(r.x)}
        y={String(r.y)}
        width={String(r.w)}
        height={String(r.h)}
        rx={s.rounded === "1" ? "14" : "0"}
        fill={color(s.fillColor, "none")}
        stroke={color(s.strokeColor, "#2f2c2a")}
        stroke-width={s.strokeWidth ?? "2"}
        stroke-dasharray={s.dashed === "1" ? "12 8" : undefined}
      />
      {text(lines, tx, ty, size, {
        anchor: left ? "start" : "middle",
        fill,
        bold: (Number(s.fontStyle ?? 0) & 1) === 1,
        sub: s.subColor ? { fill: s.subColor, size: Number(s.subSize ?? size) } : undefined,
      })}
    </g>
  );
}

/**
 * Cloudflare の構成図の札: 枠なしの淡いオレンジの面に、上にオレンジのアイコン、下に太字の名前。
 * 名前は文字で書いてあるので、アイコンは読み上げない（aria-hidden）。
 */
function drawTile(box: Cell, r: Rect) {
  const s = box.style;
  const size = Number(s.fontSize ?? 30);
  const lines = textLines(box.value);
  const icon = iconOf(s.icon);
  const iconSize = Number(s.iconSize ?? 72);
  const gap = 16;
  const block = iconSize + gap + lines.length * size * 1.25;
  const top = r.y + (r.h - block) / 2;
  const textTop = top + iconSize + gap + (size * 1.25) / 2;
  return (
    <g data-cell={box.id}>
      <rect
        x={String(r.x)}
        y={String(r.y)}
        width={String(r.w)}
        height={String(r.h)}
        rx="6"
        fill={color(s.fillColor, "#fef4e6")}
        stroke={color(s.strokeColor, "none")}
        stroke-width={s.strokeWidth ?? "3"}
      />
      {icon && (
        <svg
          x={String(r.x + (r.w - iconSize) / 2)}
          y={String(top)}
          width={String(iconSize)}
          height={String(iconSize)}
          viewBox={icon.viewBox}
          fill={color(s.iconColor, "#f6821f")}
          aria-hidden="true"
        >
          {icon.paths.map((p) => (
            <path d={p.d} fill-rule={p.rule} clip-rule={p.rule} />
          ))}
        </svg>
      )}
      {text(lines, r.x + r.w / 2, textTop, size, {
        anchor: "middle",
        fill: color(s.fontColor, "#222222"),
        bold: true,
      })}
    </g>
  );
}

type Icon = { viewBox: string; paths: { d: string; rule?: string }[] };

/** icons/cloudflare/名前.svg を読んで、描くのに要る viewBox と path だけを取り出す。 */
function iconOf(name: string): Icon | undefined {
  const raw = ICONS[`./icons/cloudflare/${name}.svg`];
  if (!raw) return undefined;
  const doc = new DOMParser().parseFromString(raw, "image/svg+xml");
  const root = doc.documentElement;
  return {
    viewBox: root.getAttribute("viewBox") ?? "0 0 48 48",
    paths: [...root.querySelectorAll("path")].map((p) => ({
      d: p.getAttribute("d") ?? "",
      rule: p.getAttribute("fill-rule") ?? undefined,
    })),
  };
}

function drawLine(line: Cell, placed: Map<string, Rect>) {
  const s = line.style;
  const from = line.source ? placed.get(line.source) : undefined;
  const to = line.target ? placed.get(line.target) : undefined;
  if (!from || !to) return <g />;
  const start = anchor(from, s.exitX, s.exitY);
  const end = anchor(to, s.entryX, s.entryY);
  const path = [start, ...line.geometry.points, end];
  const stroke = lineColor(s);
  const size = Number(s.fontSize ?? 32);
  const lines = textLines(line.value);
  // 文字は線の上に重ねない（線が文字で切れて見える）。横の線は線の上、ほかの線は線の右に置く
  const flat = path.length === 2 && Math.abs(start.y - end.y) < 2;
  const center = midpoint(path);
  const labelWidth = Math.max(0, ...lines.map((l) => measure(l, size)));
  const offset = line.geometry.offset;
  const mid = offset
    ? { x: center.x + offset.x, y: center.y + offset.y }
    : flat
      ? { x: center.x, y: center.y - size * 0.8 }
      : { x: center.x + labelWidth / 2 + 16, y: center.y };
  return (
    <g data-cell={line.id}>
      <polyline
        points={path.map((p) => `${p.x},${p.y}`).join(" ")}
        fill="none"
        stroke={stroke}
        stroke-width={s.strokeWidth ?? "3"}
        stroke-dasharray={s.dashed === "1" ? "12 8" : undefined}
        marker-end={s.endArrow === "none" ? undefined : `url(#${arrowId(stroke)})`}
        marker-start={
          s.startArrow && s.startArrow !== "none" ? `url(#${arrowId(stroke)})` : undefined
        }
      />
      {lines.length > 0 &&
        text(lines, mid.x, mid.y - ((lines.length - 1) * size * 1.25) / 2, size, {
          anchor: "middle",
          fill: color(s.fontColor, "#2f2c2a"),
          bold: false,
        })}
    </g>
  );
}

/** 箱の上の点。draw.io と同じく 0〜1 の割合（なければ箱の真ん中）。 */
function anchor(r: Rect, x?: string, y?: string): Point {
  return { x: r.x + r.w * Number(x ?? 0.5), y: r.y + r.h * Number(y ?? 0.5) };
}

/** 折れ線の、長さで測った真ん中。線の文字はここに置く。 */
function midpoint(path: Point[]): Point {
  const segments = path
    .slice(1)
    .map((p, i) => ({ a: path[i], b: p, len: Math.hypot(p.x - path[i].x, p.y - path[i].y) }));
  let rest = segments.reduce((sum, seg) => sum + seg.len, 0) / 2;
  for (const { a, b, len } of segments) {
    if (rest <= len) {
      const t = len === 0 ? 0 : rest / len;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t };
    }
    rest -= len;
  }
  return path[0];
}

/** 文字の幅のおおよそ。ASCII の文字は0.6文字ぶん、ほかは1文字ぶん。線の文字の下地の幅に使う。 */
function measure(line: string, size: number): number {
  const wide = line.match(/[^\x20-\x7e]/g)?.length ?? 0;
  return (wide + (line.length - wide) * 0.6) * size;
}

/** draw.io の文字は HTML のことがある（<br> で改行）。改行だけ読み、ほかのタグは捨てる。 */
function textLines(value: string): string[] {
  if (!value) return [];
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .split("\n");
}

function text(
  lines: string[],
  x: number,
  y: number,
  size: number,
  o: {
    anchor: string;
    fill: string;
    bold: boolean;
    /** 2行目からを細い字にするとき、その色と大きさ */
    sub?: { fill: string; size: number };
  },
) {
  return (
    <text
      x={String(x)}
      y={String(y)}
      font-size={String(size)}
      text-anchor={o.anchor}
      dominant-baseline="central"
      fill={o.fill}
      font-weight={o.bold ? "700" : "400"}
    >
      {lines.map((line, i) => {
        const sub = i > 0 ? o.sub : undefined;
        return (
          <tspan
            x={String(x)}
            dy={i === 0 ? "0" : String(size * 1.25)}
            fill={sub?.fill}
            font-size={sub ? String(sub.size) : undefined}
            font-weight={sub ? "400" : undefined}
          >
            {line}
          </tspan>
        );
      })}
    </text>
  );
}

/** 線の色。矢印の先も同じ色にする。 */
function lineColor(s: Style): string {
  return color(s.strokeColor, "#2f2c2a");
}

/** 線の色ごとの矢印の先の id（#2f2c2a → drawio-arrow-2f2c2a）。 */
function arrowId(stroke: string): string {
  return `drawio-arrow-${stroke.replace(/[^0-9a-z]/gi, "")}`;
}

function color(value: string | undefined, fallback: string): string {
  if (!value || value === "default") return fallback;
  return value;
}
