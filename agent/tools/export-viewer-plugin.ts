import { resolve } from "node:path";
import { build, type Plugin, type Rolldown } from "vite";

const AGENT_ROOT = resolve(import.meta.dirname, "..");
const ENTRY = resolve(AGENT_ROOT, "src/slides/export-viewer.ts");
/** Must match EXPORT_VIEWER_PATH in src/worker/export-viewer.ts. */
const FILE_NAME = "export-viewer.json";

/**
 * Builds src/slides/export-viewer.ts on its own, as one classic script and one stylesheet with
 * no imports left, so the Worker can inline both into an exported HTML file. It cannot be a
 * third input of the client build: that would share chunks with the app and the preview.
 */
async function buildExportViewer(): Promise<{ js: string; css: string }> {
  const result = await build({
    configFile: false,
    root: AGENT_ROOT,
    publicDir: false,
    logLevel: "warn",
    build: {
      write: false,
      minify: true,
      cssCodeSplit: false,
      modulePreload: false,
      reportCompressedSize: false,
      rollupOptions: {
        input: ENTRY,
        output: { format: "iife", inlineDynamicImports: true },
      },
    },
  });
  const outputs = (Array.isArray(result) ? result : [result]) as Rolldown.RolldownOutput[];
  const files = outputs.flatMap((o) => o.output);
  const chunks = files.filter((f): f is Rolldown.OutputChunk => f.type === "chunk");
  const styles = files.filter(
    (f): f is Rolldown.OutputAsset => f.type === "asset" && f.fileName.endsWith(".css"),
  );
  if (chunks.length !== 1 || styles.length !== 1) {
    throw new Error(
      `export viewer must build to one script and one stylesheet, got ${files.map((f) => f.fileName).join(", ")}`,
    );
  }
  const js = chunks[0]!.code;
  // The HTML parser turns CR and CRLF into LF, which would change the hash the CSP pins.
  if (js.includes("\r")) throw new Error("export viewer script must not contain a CR");
  return { js, css: String(styles[0]!.source) };
}

/** Emits the viewer bundle as /export-viewer.json next to the app (and serves it in dev). */
export function exportViewerPlugin(): Plugin {
  return {
    name: "agent:export-viewer",
    applyToEnvironment: (environment) => environment.name === "client",
    async generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: FILE_NAME,
        source: JSON.stringify(await buildExportViewer()),
      });
    },
    configureServer(server) {
      server.middlewares.use(`/${FILE_NAME}`, (_req, res, next) => {
        buildExportViewer().then((viewer) => {
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(viewer));
        }, next);
      });
    },
  };
}
