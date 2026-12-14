import { expect, test } from "vitest";
import { redactedTail } from "./previews.js";

// a preview keeps the last 1,500 characters of output
const TAIL = 1_500;
// redact.ts's margin, pinned here rather than imported so that shrinking it fails this file: an env secret
// can be a private key (a 4096-bit RSA key in PEM is about 3,272 characters), and a margin shorter than the
// secret a cut splits leaves part of it in the tail
const MARGIN = 8_192;

// a PEM-sized key, its body a run no other text here contains
const key = `-----BEGIN PRIVATE KEY-----${"MIIJQgIBADANBgkqhkiG9w0BAQEFAASC".repeat(101)}-----END PRIVATE KEY-----`;
const last = "\nnpm ERR! build failed";

/**
 * A window of `TAIL + MARGIN` characters that starts inside one copy of the key, a quarter of the way in,
 * then holds two whole copies and a last line. The two whole copies shrink the window by more than the
 * margin leaves past the fragment, and the second crosses the margin's end.
 */
function frontSplitWindow() {
  const split = Math.floor(key.length / 4);
  const fragment = key.slice(split);
  const copies = `\n${key}\n${key}`;
  const filler = "f".repeat(
    TAIL + MARGIN - fragment.length - copies.length - last.length,
  );
  const window = `${fragment}${filler}${copies}${last}`;
  expect(window).toHaveLength(TAIL + MARGIN);
  const second = window.lastIndexOf(key);
  expect(second).toBeLessThan(MARGIN);
  expect(second + key.length).toBeGreaterThan(MARGIN);
  return { window, before: key.slice(0, split) };
}

test("a whole service log is redacted down to its last 1,500 characters", () => {
  // a v2 log read has no line limit: a chatty app's whole log comes back
  const lines = Array.from(
    { length: 50_000 },
    (_, i) => `GET /health 200 in ${i % 10}ms req=${i}`,
  );
  const log = `${lines.join("\n")}\n`;
  const tail = redactedTail(log, ["a-known-secret-value"]);
  expect(tail).toBe(log.trim().slice(-TAIL));
});

test("a key the window's front cut splits stays out of the tail, and one crossing the margin's end is kept as [redacted]", () => {
  const { window, before } = frontSplitWindow();
  const log = `${"p".repeat(100)}${before}${window}`;
  expect(redactedTail(log, [key])).toBe(`[redacted]${last}`);
});

test("a log already cut on the sprite, flagged so, drops the same fragment", () => {
  // as a build log's tail arrives: cut to the window's length before Sky sees it
  const { window } = frontSplitWindow();
  expect(redactedTail(window, [key], true)).toBe(`[redacted]${last}`);
});

test("output shorter than the window, not cut, keeps its whole redacted tail", () => {
  const secret = "a-known-secret-value";
  expect(redactedTail(`compiling\n${secret} rejected\n`, [secret])).toBe(
    "compiling\n[redacted] rejected",
  );
});
