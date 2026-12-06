import { mkdtempSync, writeFileSync } from "node:fs";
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

function bundle() {
  const dir = mkdtempSync(join(tmpdir(), "sky-ui-"));
  writeFileSync(join(dir, "index.html"), "<!doctype html><title>Sky</title>");
  writeFileSync(join(dir, "app.js"), "console.log('ui');");
  writeFileSync(join(dir, "style.css"), "body{}");
  return dir;
}

test.each([
  ["/ui", "text/html", "<!doctype html><title>Sky</title>"],
  ["/ui/", "text/html", "<!doctype html><title>Sky</title>"],
  ["/ui/app.js", "text/javascript", "console.log('ui');"],
  ["/ui/style.css", "text/css", "body{}"],
])(
  "GET %s serves the dashboard without a bearer, under the CSP",
  async (path, type, body) => {
    const res = await appWith(bundle()).request(path);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(new RegExp(`^${type}`));
    expect(await res.text()).toBe(body);
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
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
    expect(res.headers.get("content-security-policy")).toContain(
      "default-src 'self'",
    );
  },
);

test.each(["/ui/secret.txt", "/ui/..%2Fpackage.json", "/ui/%2e%2e/x"])(
  "GET %s names no dashboard file, so it is a 404",
  async (path) => {
    const res = await appWith(bundle()).request(path);
    expect(res.status).toBe(404);
  },
);

test("the dashboard's data stays behind the key: /v1 is still a 401 without one", async () => {
  const res = await appWith(bundle()).request("/v1/agents");
  expect(res.status).toBe(401);
});
