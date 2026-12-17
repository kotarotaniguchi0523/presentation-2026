// The text of an X oEmbed `<blockquote class="twitter-tweet">`, read with workerd's HTMLRewriter.
// This module imports nothing, so the tests can load it into workerd as it stands.

export interface PostMarkup {
  text: string;
  date: string;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  mdash: "\u2014",
  ndash: "\u2013",
  hellip: "\u2026",
};

/** HTMLRewriter hands text over as it stood in the source, character references and all. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x[\da-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (whole, ref: string) => {
    if (ref.startsWith("#")) {
      const code =
        ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
      return code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)
        ? String.fromCodePoint(code)
        : whole;
    }
    return NAMED_ENTITIES[ref.toLowerCase()] ?? whole;
  });
}

/**
 * The post's own words (`blockquote > p`, with `<br>` kept as line breaks and links as their
 * text) and the date line X puts in the trailing link. Nothing of the markup survives.
 */
export async function readPostMarkup(html: string): Promise<PostMarkup> {
  let text = "";
  let date = "";
  const rewriter = new HTMLRewriter()
    .on("blockquote > p", {
      text(chunk) {
        text += chunk.text;
      },
    })
    .on("blockquote > p br", {
      element() {
        text += "\n";
      },
    })
    .on("blockquote > a", {
      text(chunk) {
        date += chunk.text;
      },
    });
  await rewriter.transform(new Response(html)).arrayBuffer();
  return {
    text: decodeEntities(text)
      .replace(/[^\S\n]+/g, " ")
      .replace(/ *\n */g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim(),
    date: decodeEntities(date).trim(),
  };
}
