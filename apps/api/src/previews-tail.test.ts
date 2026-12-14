import { expect, test, vi } from "vitest";

// the length of every text `redact` is given
const seen = vi.hoisted(() => [] as number[]);
vi.mock("./redact.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./redact.js")>();
  return {
    ...actual,
    redact: (text: string, known: readonly string[]) => {
      seen.push(text.length);
      return actual.redact(text, known);
    },
  };
});

const { redactedTail } = await import("./previews.js");

// a preview keeps the last 1,500 characters of output
const TAIL = 1_500;
// redact.ts's margin, pinned here rather than imported so that shrinking it fails this file: an env secret
// can be a private key (a 4096-bit RSA key in PEM is about 3,272 characters), and a margin shorter than the
// secret a cut splits leaves part of it in the tail
const MARGIN = 8_192;

test("a whole service log is cut to its tail and the redaction margin before it is redacted", () => {
  // a v2 log read has no line limit: a chatty app's whole log comes back
  const log = "GET /health 200 in 3ms\n".repeat(50_000);
  seen.length = 0;
  const tail = redactedTail(log, ["a-known-secret-value"]);
  expect(tail).toHaveLength(TAIL);
  // the window, then the margin alone, to measure where it ends once redacted
  expect(seen).toEqual([TAIL + MARGIN, MARGIN]);
});

test("a secret the window's front cut splits stays out of the tail, however much redaction shortens the rest", () => {
  // a PEM-sized key, printed once across the window's front cut and twice whole near the end
  const key = `-----BEGIN PRIVATE KEY-----${"MIIJQgIBADANBgkqhkiG9w0BAQEFAASC".repeat(101)}-----END PRIVATE KEY-----`;
  const split = Math.floor(key.length / 4);
  const copies = `\n${key}`.repeat(2);
  const filler = "f".repeat(
    TAIL + MARGIN - (key.length - split) - copies.length,
  );
  const log = `${"p".repeat(100)}${key}${filler}${copies}`;
  // the window starts inside the first key, and the two whole keys shrink the window by more than the margin
  // leaves past the fragment: a tail taken from the end alone would reach back into the fragment
  expect(log.length - (TAIL + MARGIN)).toBe(100 + split);
  expect(2 * (key.length - "[redacted]".length)).toBeGreaterThan(
    MARGIN - (key.length - split),
  );

  const tail = redactedTail(log, [key]);
  expect(tail).not.toContain("MIIJQgIBADAN");
  expect(tail).not.toContain("END PRIVATE KEY");
});

test("output shorter than the window has no margin to drop", () => {
  const key = "a-known-secret-value";
  expect(redactedTail(`${key} then ${"x".repeat(TAIL - 20)}`, [key])).toBe(
    `[redacted] then ${"x".repeat(TAIL - 20)}`.slice(-TAIL),
  );
});
