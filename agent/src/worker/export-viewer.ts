import * as v from "valibot";
import {
  buildStaticSlideHtml,
  type BuiltHtmlArtifact,
  type ExportViewer,
} from "../slides/export-html";
import { findPostRefs } from "../slides/post";
import { resolvePostCards } from "./x-posts";
import type { WorkerEnv } from "./orpc";

/** Where the client build puts the viewer bundle (tools/export-viewer-plugin.ts). */
const EXPORT_VIEWER_PATH = "/export-viewer.json";

const ExportViewerSchema = v.object({ js: v.string(), css: v.string() });

/**
 * The viewer bundle from the Worker's static assets. A missing file is answered with the SPA's
 * index.html (status 200), so the body is checked, not just the status.
 */
async function loadExportViewer(env: WorkerEnv, requestUrl: string): Promise<ExportViewer> {
  if (!env.ASSETS) throw new Error("No static assets bound; the HTML export needs its viewer");
  const res = await env.ASSETS.fetch(new Request(new URL(EXPORT_VIEWER_PATH, requestUrl)));
  const parsed = v.safeParse(ExportViewerSchema, await res.json().catch(() => null));
  if (!parsed.success) {
    throw new Error(`The HTML export viewer is missing from the build (${res.status})`);
  }
  return parsed.output;
}

/**
 * The deck as one self-contained HTML file, rendered by the bundled suraido.js viewer. X posts are
 * read now and carried as text, so the file shows them offline and never loads X.
 */
export async function buildHtmlExport(
  env: WorkerEnv,
  requestUrl: string,
  jsx: string,
): Promise<BuiltHtmlArtifact> {
  const [viewer, posts] = await Promise.all([
    loadExportViewer(env, requestUrl),
    resolvePostCards(findPostRefs(jsx)),
  ]);
  return buildStaticSlideHtml(jsx, viewer, { posts });
}
