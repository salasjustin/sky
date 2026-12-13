import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Hono, type MiddlewareHandler } from "hono";
import { apiError } from "./errors.js";

/**
 * The dashboard's CSP: scripts and styles from this origin only, requests to this origin only, no
 * inline script, and no framing.
 */
export const UI_CSP =
  "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

// the files the build puts in the dashboard directory; any other name is a 404
// a Map, not an object literal: a name like "constructor" must miss, not find Object.prototype
const FILES = new Map([
  ["app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["style.css", { file: "style.css", type: "text/css; charset=utf-8" }],
  ["index.html", { file: "index.html", type: "text/html; charset=utf-8" }],
  ["inter.woff2", { file: "inter.woff2", type: "font/woff2" }],
  [
    "OFL-Inter.txt",
    { file: "OFL-Inter.txt", type: "text/plain; charset=utf-8" },
  ],
  ["sky-light.svg", { file: "sky-light.svg", type: "image/svg+xml" }],
  ["sky-dark.svg", { file: "sky-dark.svg", type: "image/svg+xml" }],
  // the providers' own marks, in their own colours
  ["claude.svg", { file: "claude.svg", type: "image/svg+xml" }],
  ["gemini.svg", { file: "gemini.svg", type: "image/svg+xml" }],
  ["openai.svg", { file: "openai.svg", type: "image/svg+xml" }],
]);

/**
 * The dashboard at `/ui`, public like the CLI bundle: the files hold no data or
 * credentials, and the page reads everything from `/v1` with the key the person types in.
 */
export function uiRoutes(dir: string) {
  const serve = async (c: import("hono").Context, name: string) => {
    const entry = FILES.get(name);
    if (!entry) return apiError(c, 404, "not_found", "no such dashboard file");
    try {
      const bytes = await readFile(join(dir, entry.file));
      return c.body(bytes, 200, { "content-type": entry.type });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      return apiError(
        c,
        404,
        "not_found",
        "this server has no dashboard bundle",
      );
    }
  };
  // before next(), so the app's notFound and onError responses under /ui carry them too
  const headers: MiddlewareHandler = async (c, next) => {
    c.header("content-security-policy", UI_CSP);
    c.header("cache-control", "no-cache");
    c.header("x-content-type-options", "nosniff");
    await next();
  };
  // mounted at the root: a sub-app's "/" under a prefix answers /ui but not /ui/
  return new Hono()
    .use("/ui", headers)
    .use("/ui/*", headers)
    .get("/ui", (c) => serve(c, "index.html"))
    .get("/ui/", (c) => serve(c, "index.html"))
    .get("/ui/:name", (c) => serve(c, c.req.param("name")));
}
