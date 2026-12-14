import { expect, test, vi } from "vitest";
import { redactedTail } from "./previews.js";
import { redactAt } from "./redact.js";

// the real `redactAt`, watched, so a test can see how much text it was given
vi.mock(import("./redact.js"), { spy: true });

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

test("a whole service log is redacted only in its window, its secret included", () => {
  // a v2 log read has no line limit: a chatty app's whole log comes back, about 2 MB here, and redaction
  // runs once per known value over what it is given, so only the window may reach it
  const secret = "q7Zr2mK9vX-preview-secret-value";
  const known = [
    ...Array.from({ length: 2_000 }, (_, i) => `unused-value-${i}-zzzz`),
    secret,
  ];
  const lines = Array.from(
    { length: 50_000 },
    (_, i) => `GET /health 200 in ${i % 10}ms req=${i}`,
  );
  lines.splice(-3, 0, `connecting with ${secret}`);
  const log = `${lines.join("\n")}\n`;
  vi.mocked(redactAt).mockClear();
  const tail = redactedTail(log, known);
  const given = vi.mocked(redactAt).mock.calls.map(([text]) => text.length);
  expect(given).toEqual([TAIL + MARGIN]);
  // the window was cut, so the tail never reaches back past the margin: it is the last 1,500 raw
  // characters, redacted, and 21 shorter for the secret in them
  expect(tail).toBe(log.trim().slice(-TAIL).replace(secret, "[redacted]"));
  expect(tail).toContain("connecting with [redacted]");
});

test("a key the window's front cut splits stays out of the tail, and one crossing the margin's end is kept as [redacted]", () => {
  const { window, before } = frontSplitWindow();
  const log = `${"p".repeat(100)}${before}${window}`;
  expect(redactedTail(log, [key])).toBe(`[redacted]${last}`);
});

test("a log cut on the sprite in bytes drops the same fragment", () => {
  // as a build log's tail arrives: cut to the window's length before Sky sees it
  const { window } = frontSplitWindow();
  expect(redactedTail(window, [key], "bytes")).toBe(`[redacted]${last}`);
});

test("a log of three-byte characters cut on the sprite keeps what follows its margin in bytes", () => {
  // 9,693 bytes kept, as the build reads them: 3,231 characters. The margin's 8,192 bytes are 2,731 of them
  // (8,193 bytes, the character that holds the 8,192nd), which leaves 500 to show
  const kept = "日".repeat(3_231);
  expect(Buffer.byteLength(kept)).toBe(TAIL + MARGIN + 1);
  expect(redactedTail(kept, [], "bytes")).toBe("日".repeat(500));
});

test("a value shorter than [redacted] grows the margin, and the tail starts past where it grew to", () => {
  // the margin holds 20 copies of a 3-character value, each 7 characters longer once redacted; the last
  // 1,500 hold a 100-character secret, 90 shorter. A tail starting at the margin's raw end would show
  // 90 characters of the margin
  const short = "ab3";
  const medium = `medium-secret-${"0123456789".repeat(8)}xxxxxx`;
  expect(medium).toHaveLength(100);
  const margin = `${`${short}\n`.repeat(20)}${"m".repeat(MARGIN - 80)}`;
  const after = `${medium}${"t".repeat(TAIL - 100)}`;
  const log = `${"p".repeat(100)}${margin}${after}`;
  expect(redactedTail(log, [short, medium])).toBe(
    `[redacted]${"t".repeat(TAIL - 100)}`,
  );
});

test("a log read by its last lines, cut through a multi-line key, drops the key's lines in its line margin", () => {
  // a 52-line PEM key, as a 4096-bit key prints; the read's 200 lines start 45 lines before the key's end
  const pem = [
    "-----BEGIN PRIVATE KEY-----",
    ...Array.from({ length: 50 }, (_, i) =>
      `L${String(i).padStart(2, "0")}${"Qx7Kp".repeat(13)}`.slice(0, 64),
    ),
    "-----END PRIVATE KEY-----",
  ];
  const read = [...pem.slice(-45), ...Array.from({ length: 155 }, () => "ok")];
  expect(read).toHaveLength(200);
  // the last 1,500 characters reach back into the key's lines, so only the margin keeps them out
  const text = `${read.join("\n")}\n`;
  expect(text.length - TAIL).toBeLessThan(45 * 65);
  expect(redactedTail(text, [pem.join("\n")], "lines")).toBe(
    Array.from({ length: 40 }, () => "ok").join("\n"),
  );
});

test("an astral character across a byte margin's end is kept whole, and the tail starts after it", () => {
  // 8,190 bytes, then a 4-byte 😀 (two UTF-16 units) holding the 8,191st to 8,194th: the margin ends after
  // it, and the 1,000 characters past it show, not a lone half of it
  const kept = `${"x".repeat(8_190)}😀${"y".repeat(1_000)}`;
  expect(redactedTail(kept, [], "bytes")).toBe("y".repeat(1_000));
});

test("invalid UTF-8 past the margin still leaves the split key's fragment out, counted as it decodes", () => {
  // as `execLogged` decodes a kept tail: the split key's last 100 bytes, then 8,300 bytes that aren't
  // UTF-8, each now one 3-byte U+FFFD, then 1,293 `z`. The margin's 8,192 bytes hold the fragment and the
  // first 2,698 replacement characters
  const fragment = key.slice(-100);
  const kept = Buffer.concat([
    Buffer.from(fragment),
    Buffer.alloc(8_300, 0xff),
    Buffer.from("z".repeat(1_293)),
  ]);
  expect(kept).toHaveLength(TAIL + MARGIN + 1);
  const tail = redactedTail(kept.toString("utf8"), [key], "bytes");
  expect(tail).toBe(`${"�".repeat(207)}${"z".repeat(1_293)}`);
});

test("a line margin past the window's own margin starts the tail where the lines end, counted in the window", () => {
  // 160 lines of 100 characters, then 40 short ones: the window (the last 9,692 characters) starts inside
  // the long lines, and the line margin ends 9,462 characters into it, past the window's own 8,192
  const long = Array.from(
    { length: 160 },
    (_, i) => `${"l".repeat(96)}${String(i).padStart(3, "0")}`,
  );
  const short = Array.from({ length: 40 }, (_, i) => `ok ${i}`);
  const text = `${[...long, ...short].join("\n")}\n`;
  expect(text.trim().length - (TAIL + MARGIN)).toBeGreaterThan(0);
  expect(redactedTail(text, [], "lines")).toBe(short.join("\n"));
});

test("output shorter than the window, not cut, keeps its whole redacted tail", () => {
  const secret = "a-known-secret-value";
  expect(redactedTail(`compiling\n${secret} rejected\n`, [secret])).toBe(
    "compiling\n[redacted] rejected",
  );
});
