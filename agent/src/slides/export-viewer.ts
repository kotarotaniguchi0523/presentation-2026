// The viewer inlined into every exported HTML file (see export-html.ts): the live preview's own
// renderer, fed the whole deck at once instead of a stream, with no host to talk to.
import "./deck-styles";
import * as v from "valibot";
import { EXPORT_DATA_ID } from "./export-html";
import { mountStreamingDeck } from "./live-deck";
import { PostCardListSchema } from "./post";

const ExportDataSchema = v.object({
  jsx: v.string(),
  allowedImageHosts: v.optional(v.array(v.string())),
  posts: v.optional(PostCardListSchema),
});

const root = document.getElementById("root");
const data = v.safeParse(
  ExportDataSchema,
  JSON.parse(document.getElementById(EXPORT_DATA_ID)?.textContent ?? "null"),
);

if (root && data.success) {
  // The Deck reads the position from the URL before it knows the slides' paths, and then writes
  // its own; keep the one the file was opened with and go there once the slides exist.
  const opened = location.hash;
  const deck = mountStreamingDeck(root, {
    allowedImageHosts: data.output.allowedImageHosts,
    posts: new Map((data.output.posts ?? []).map((post) => [post.id, post])),
  });
  deck.loadSnapshot(0, data.output.jsx, true);
  if (opened && opened !== location.hash) {
    history.replaceState(null, "", opened);
    dispatchEvent(new HashChangeEvent("hashchange"));
  }
}
