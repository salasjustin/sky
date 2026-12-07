import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpritesClient } from "@fly/sprites";
import { type Db, migrate, openDb } from "@sky/db";
import { afterEach, beforeEach, expect, test } from "vitest";
import { createApp } from "./app.js";
import { testConfig } from "./testing/sprites.js";

const apiKey = "k".repeat(40);
let db: Db;
beforeEach(() => {
  db = openDb(":memory:");
  migrate(db);
});
afterEach(() => {
  if (db.$client.open) db.$client.close();
});

const appWith = (uiDir: string) =>
  createApp({
    db,
    config: testConfig({ apiKey, uiDir }),
    sprites: new SpritesClient("unused"),
    log: () => {},
    nudgeDeliveries: () => {},
  });

// the bundle sits one level down so a test can plant a sibling file outside it
function bundle() {
  const dir = join(mkdtempSync(join(tmpdir(), "sky-ui-")), "ui");
  mkdirSync(dir);
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Sky</title>");
  writeFileSync(join(dir, "app.js"), "console.log('ui');");
  writeFileSync(join(dir, "style.css"), "body{}");
  writeFileSync(join(dir, "sofia-sans.woff2"), "font-a");
  writeFileSync(join(dir, "jetbrains-mono.woff2"), "font-b");
  writeFileSync(join(dir, "OFL-SofiaSans.txt"), "licence-a");
  writeFileSync(join(dir, "OFL-JetBrainsMono.txt"), "licence-b");
  return dir;
}

function expectDashboardHeaders(res: Response) {
  const csp = res.headers.get("content-security-policy") ?? "";
  const directives = new Map(
    csp.split(";").map((d): [string, string] => {
      const [name = "", ...values] = d.trim().split(/\s+/);
      return [name, values.join(" ")];
    }),
  );
  expect(directives.get("default-src")).toBe("'self'");
  expect(directives.get("connect-src")).toBe("'self'");
  expect(directives.get("script-src")).toBe("'self'");
  expect(directives.get("frame-ancestors")).toBe("'none'");
  expect(directives.get("object-src")).toBe("'none'");
  expect(directives.get("base-uri")).toBe("'none'");
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).not.toContain("unsafe-eval");
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
}

const noSuchFile = {
  error: { code: "not_found", message: "no such dashboard file" },
};

test.each([
  ["/ui", "text/html", "<!doctype html><title>Sky</title>"],
  ["/ui/", "text/html", "<!doctype html><title>Sky</title>"],
  ["/ui/app.js", "text/javascript", "console.log('ui');"],
  ["/ui/style.css", "text/css", "body{}"],
  ["/ui/sofia-sans.woff2", "font/woff2", "font-a"],
  ["/ui/jetbrains-mono.woff2", "font/woff2", "font-b"],
  ["/ui/OFL-SofiaSans.txt", "text/plain", "licence-a"],
  ["/ui/OFL-JetBrainsMono.txt", "text/plain", "licence-b"],
])(
  "GET %s serves the dashboard without a bearer, under the CSP",
  async (path, type, body) => {
    const res = await appWith(bundle()).request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(new RegExp(`^${type}`));
    expect(await res.text()).toBe(body);
    expectDashboardHeaders(res);
    expect(res.headers.get("cache-control")).toBe("no-cache");
  },
);

test.each(["/ui", "/ui/app.js"])(
  "GET %s is a clean 404 when the bundle is missing",
  async (path) => {
    const res = await appWith("/nonexistent/ui").request(path);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({
      error: { code: "not_found", message: expect.any(String) },
    });
    expectDashboardHeaders(res);
  },
);

test.each(["constructor", "__proto__", "toString", "%5F%5Fproto%5F%5F"])(
  "GET /ui/%s is an inherited object key, not a dashboard file, so it is a 404",
  async (name) => {
    const res = await appWith(bundle()).request(`/ui/${name}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(noSuchFile);
  },
);

test.each(["/ui/secret.txt", "/ui/..%2Foutside.txt"])(
  "GET %s serves only the dashboard's own files, even ones on disk",
  async (path) => {
    const dir = bundle();
    writeFileSync(join(dir, "secret.txt"), "inside-secret");
    writeFileSync(join(dir, "..", "outside.txt"), "outside-secret");
    const res = await appWith(dir).request(path);
    expect(res.status).toBe(404);
    const body = await res.text();
    expect(body).not.toContain("secret");
    expect(JSON.parse(body)).toEqual(noSuchFile);
  },
);

test.each([
  ["GET", "/ui/nope"],
  ["GET", "/ui/a/b"],
  ["POST", "/ui"],
])("%s %s is a 404 under the dashboard's headers", async (method, path) => {
  const res = await appWith(bundle()).request(path, { method });
  expect(res.status).toBe(404);
  expectDashboardHeaders(res);
});

test("the dashboard's data stays behind the key: /v1 is still a 401 without one", async () => {
  const res = await appWith(bundle()).request("/v1/agents");
  expect(res.status).toBe(401);
});
