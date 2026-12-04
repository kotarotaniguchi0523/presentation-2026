import * as v from "valibot";

const MobileTabSchema = v.picklist(["chat", "preview"]);
const OptionalPositiveIntSchema = v.pipe(
  v.union([v.number(), v.string()]),
  v.transform((val) => (typeof val === "number" ? val : Number.parseInt(val, 10))),
  v.number(),
  v.integer(),
  v.minValue(1),
);
const NonNegSlideIndexSchema = v.pipe(
  v.union([v.number(), v.string()]),
  v.transform((val) => (typeof val === "number" ? val : Number.parseInt(val, 10))),
  v.number(),
  v.integer(),
  v.minValue(0),
);

export interface ConversationSearch {
  tab: "chat" | "preview";
  slide: number;
}

export interface CompareSearch {
  left: number | undefined;
  right: number | undefined;
}

export function parseConversationSearch(raw: Record<string, unknown>): ConversationSearch {
  const tabParsed = v.safeParse(MobileTabSchema, raw.tab);
  const slideParsed = v.safeParse(NonNegSlideIndexSchema, raw.slide);
  return {
    tab: tabParsed.success ? tabParsed.output : "chat",
    slide: slideParsed.success ? slideParsed.output : 0,
  };
}

export function parseCompareSearch(raw: Record<string, unknown>): CompareSearch {
  const leftParsed = v.safeParse(OptionalPositiveIntSchema, raw.left);
  const rightParsed = v.safeParse(OptionalPositiveIntSchema, raw.right);
  return {
    left: leftParsed.success ? leftParsed.output : undefined,
    right: rightParsed.success ? rightParsed.output : undefined,
  };
}
