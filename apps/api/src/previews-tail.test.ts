import { expect, test, vi } from "vitest";
import { logRead, redactedTail, redactedV2Tail } from "./previews.js";
import { redact, redactAt } from "./redact.js";

// the real `redact` and `redactAt`, watched, so a test can see what each was given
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
  vi.mocked(redact).mockClear();
  const tail = redactedTail(log, known);
  // one redaction, of the window alone, and none of anything else
  const given = vi.mocked(redactAt).mock.calls.map(([text]) => text.length);
  expect(given).toEqual([TAIL + MARGIN]);
  expect(vi.mocked(redact)).not.toHaveBeenCalled();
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

test("a log read the sprite cut through a multi-line key drops the key's lines in the read's entry margin", () => {
  // a 52-line PEM key, as a 4096-bit key prints; the read's 200 entries start 45 lines before the key's
  // end, and the read measured where its first 160 entries end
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
  // the 161st entry starts after the first 160 and the newline that joins them to it
  const marginEnd = read.slice(0, 160).join("\n").length + 1;
  expect(redactedTail(text, [pem.join("\n")], { marginEnd })).toBe(
    Array.from({ length: 40 }, () => "ok").join("\n"),
  );
});

test("a byte margin counts astral characters by their bytes, not their UTF-16 units or code points", () => {
  // 2,000 😀 (U+1F600: 4 bytes, 2 UTF-16 units, 1 code point) are 8,000 bytes, so the margin's 8,192 bytes
  // end 192 characters into the `x` run: 4,192 UTF-16 units in. Counting units or code points as bytes,
  // the margin would hold all 5,300 units and show nothing
  const kept = `${"😀".repeat(2_000)}${"x".repeat(300)}${"y".repeat(1_000)}`;
  expect(redactedTail(kept, [], "bytes")).toBe(
    `${"x".repeat(108)}${"y".repeat(1_000)}`,
  );
});

test("invalid UTF-8 in a byte margin leaves the split key's fragment out, the margin counted as it decodes", () => {
  // as `execLogged` decodes a kept tail of 9,693 bytes: the split key's last 100, then 501 that aren't
  // UTF-8, each now one 3-byte U+FFFD, then 4,546 two-byte é. That is 5,147 characters, under the window,
  // so the byte margin alone sets the tail's start: 100 + 1,503 + 6,590 bytes, which end after 3,295 é,
  // leaving 1,251 to show
  const fragment = key.slice(-100);
  const kept = Buffer.concat([
    Buffer.from(fragment),
    Buffer.alloc(501, 0xff),
    Buffer.from("é".repeat(4_546)),
  ]);
  expect(kept).toHaveLength(TAIL + MARGIN + 1);
  const text = kept.toString("utf8");
  expect(text.length).toBeLessThan(TAIL + MARGIN);
  expect(redactedTail(text, [key], "bytes")).toBe("é".repeat(1_251));
});

test("a read's entry margin past the window's own margin starts the tail where the entries end, counted in the window", () => {
  // 160 lines of 100 characters, then 40 short ones: the window (the last 9,692 characters) starts inside
  // the long lines, and the entry margin ends 9,463 characters into it, past the window's own 8,192
  const long = Array.from(
    { length: 160 },
    (_, i) => `${"l".repeat(96)}${String(i).padStart(3, "0")}`,
  );
  const short = Array.from({ length: 40 }, (_, i) => `ok ${i}`);
  const text = `${[...long, ...short].join("\n")}\n`;
  expect(text.trim().length - (TAIL + MARGIN)).toBeGreaterThan(0);
  const marginEnd = 160 * 100;
  expect(redactedTail(text, [], { marginEnd })).toBe(short.join("\n"));
});

test("a read's entry margin is measured in the output as read, before its leading whitespace is trimmed", () => {
  // 3 blank lines lead the read, and the margin it measured ends after `secret-tail`: trimmed, the text starts
  // 3 characters later, and so does the margin's end in it
  const text = "\n\n\nsecret-tail\nshown 1\nshown 2";
  const marginEnd = "\n\n\nsecret-tail\n".length;
  expect(redactedTail(text, [], { marginEnd })).toBe("shown 1\nshown 2");
});

test("output shorter than the window, not cut, keeps its whole redacted tail", () => {
  const secret = "a-known-secret-value";
  expect(redactedTail(`compiling\n${secret} rejected\n`, [secret])).toBe(
    "compiling\n[redacted] rejected",
  );
});

test("a cut Sprites 1 read's margin counts the entries that aren't output, and a read that wasn't cut has none", () => {
  // as Sprites 1 sends them: output carrying its own newlines, and entries such as `started` or `exit`
  const entries = [
    ...Array.from({ length: 150 }, (_, i) => `o${i}\n`),
    ...Array.from({ length: 10 }, () => undefined),
    ...Array.from({ length: 5 }, (_, i) => `p${i}\n`),
  ];
  const read = logRead(entries, true);
  expect(read.text).toBe(
    [...entries.slice(0, 150), ...entries.slice(160)].join(""),
  );
  expect(read.priorCut).toEqual({ marginEnd: read.text.indexOf("p0") });
  expect(logRead(entries, false).priorCut).toBeUndefined();
});

test("a byte margin that ends inside a three-byte character takes the character whole", () => {
  // 8,190 bytes, then a 日 holding the 8,191st to 8,193rd: the margin's 8,192nd byte is its second, so the
  // margin ends after it, and the 1,000 `y` past it show. A 日 counted short would show a `y` fewer
  const kept = `${"x".repeat(8_190)}日${"y".repeat(1_000)}`;
  expect(redactedTail(kept, [], "bytes")).toBe("y".repeat(1_000));
});

test("a cut Sprites 1 read with fewer entries than its margin is all margin, and shows nothing", () => {
  // the sprite cut it, so a split secret may sit in any of it
  const read = logRead(["first\n", "second\n"], true);
  expect(read.priorCut).toEqual({ marginEnd: "first\nsecond\n".length });
  expect(redactedTail(read.text, [], read.priorCut)).toBe("");
});

test("a byte margin is counted after the output's leading whitespace", () => {
  // a blank line and 3 ideographic spaces (3 bytes each), then 8,192 bytes of `x` and 500 of `y`: the margin
  // holds the `x`, counted from the first of them. Counted from the whitespace, its 10 bytes are 4
  // characters, and the margin would end 6 `x` early
  const kept = `\n　　　${"x".repeat(8_192)}${"y".repeat(500)}`;
  expect(redactedTail(kept, [], "bytes")).toBe("y".repeat(500));
});

test("a byte margin counts a two-byte character as two", () => {
  // 8,189 bytes of `x`, then two é: the first ends at 8,191 bytes, the second holds the 8,192nd, so the
  // margin ends after both. A two-byte character counted as one, or as three, ends it a character away
  const kept = `${"x".repeat(8_189)}éé${"y".repeat(1_000)}`;
  expect(redactedTail(kept, [], "bytes")).toBe("y".repeat(1_000));
});

// Sprites 2: its entries joined for showing, and redacted whichever way they join
const v2Tail = (entries: string[], known: string[] = [], cut = false) =>
  redactedV2Tail({ entries, cut }, known);

test("a secret a chunk boundary splits, in a read with no newline at all, is redacted whole", () => {
  // as reproduced: a service that wrote no newline, its output arriving as two chunks
  const secret = "s3cr3t-value-1234567890";
  expect(
    v2Tail(
      ["boot failed: token=s3cr3t-val", "ue-1234567890 rejected"],
      [secret],
    ),
  ).toBe("boot failed: token=[redacted] rejected");
});

test("a secret a chunk cut at 8,192 characters splits, in a cut read, is kept as [redacted] where the margin ends inside it", () => {
  // as reproduced: an 8,192-character chunk ending `DB_PASS=S3cr`, the rest of the value starting the next.
  // The read is cut, so its margin ends at character 8,192: inside the secret, at the chunk boundary. The
  // tail starts at the secret's `[redacted]`, as `redactAt` puts an offset a match covers
  const secret = "S3cr3tV@lue-0123456789";
  const first = `${"x".repeat(8_192 - "DB_PASS=S3cr".length)}DB_PASS=S3cr`;
  expect(first).toHaveLength(8_192);
  expect(v2Tail([first, "3tV@lue-0123456789 connecting"], [secret], true)).toBe(
    "[redacted] connecting",
  );
});

test("a secret split across two chunks of a read that carries newlines is redacted, the line read whole", () => {
  const secret = "q7Zr2mK9vX-preview-secret-value";
  expect(
    v2Tail(
      [
        "booting\n",
        `connecting with ${secret.slice(0, 6)}`,
        `${secret.slice(6)} ok\n`,
      ],
      [secret],
    ),
  ).toBe("booting\nconnecting with [redacted] ok");
});

test("a multi-line value sent a line at a time, its newlines taken off, is redacted whole", () => {
  // a PEM key in an env secret, its lines arriving as entries without their newline: only the newline join
  // holds the value as it was set
  const lines = [
    "-----BEGIN KEY-----",
    "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj",
    "AgEAAoIBAQC7vbqajDw4o6gJy8UtmIbkcpnkO3Kw",
    "-----END KEY-----",
  ];
  expect(v2Tail(["before", ...lines, "after"], [lines.join("\n")])).toBe(
    "before\n[redacted]\nafter",
  );
});

test("a token that starts an entry is redacted, in a read with no newline and in one with them", () => {
  const token = `ghp_${"A".repeat(36)}`;
  // joined with nothing, `mintedghp_…` has no word boundary before the token; the newline join has
  expect(v2Tail(["minted", token])).toBe("minted\n[redacted]");
  expect(v2Tail(["start\n", "minted", token])).toBe("start\nminted[redacted]");
});

test("entries that are whole lines with no newline get one between them", () => {
  expect(v2Tail(["first", "second", "third"])).toBe("first\nsecond\nthird");
});

test("an entry holding several lines keeps them, with no blank line after an entry that ended with one", () => {
  expect(v2Tail(["a\nb\n", "c\n", "d\ne\n"])).toBe("a\nb\nc\nd\ne");
});

test("an entry that ends mid-line is followed by nothing, so the line reads whole", () => {
  // a paused write, as it arrives: three entries for one line
  expect(v2Tail(["B-part1-", "part2-", "part3-END\n"])).toBe(
    "B-part1-part2-part3-END",
  );
});

test("an entry with a newline only in its middle marks the read as carrying its own", () => {
  // `a\nb` holds a newline but doesn't end with one: nothing goes after it
  expect(v2Tail(["a\nb", "c"])).toBe("a\nbc");
});

test("empty entries put no blank line between their neighbours, and a newline-only entry is its own blank line", () => {
  // the display rule, what an operator sees: an empty entry has no part of the window, so it is no piece and
  // shows as nothing, though it may have stood for a blank line
  expect(v2Tail(["a", "", "b"])).toBe("a\nb");
  expect(v2Tail(["a\n", "\n", "b\n"])).toBe("a\n\nb");
});

test("a Sprites 2 read whose head may be missing drops its first 8,192 characters, counted after leading whitespace", () => {
  // 3 blank lines, then 9,000 characters: the margin holds the first 8,192 of them, which leaves 808
  const text = `\n\n\n${"h".repeat(8_192)}${"t".repeat(808)}`;
  expect(v2Tail([text], [], true)).toBe("t".repeat(808));
  expect(v2Tail([text], [], false)).toBe(text.slice(-1_500));
});

test("a Sprites 2 margin is counted in characters, not bytes", () => {
  // 9,000 three-byte characters, cut: the margin holds 8,192 of them, not the 2,731 that hold 8,192 bytes
  expect(v2Tail(["日".repeat(9_000)], [], true)).toBe("日".repeat(808));
});

// a secret with a blank line in it, the margin's end mapped through redaction, and the merge of spans from
// different joins
test("a secret with a blank line in it, sent as lines with an empty entry for the blank, is redacted whole", () => {
  // the empty entry is no piece, so the newline join holds `LINEONE1\nLINETWO2`, not the value; `lineless`
  // holds `LINEONE1LINETWO2`, the value with its newlines taken off
  const secret = "LINEONE1\n\nLINETWO2";
  const shown = v2Tail(["x", "LINEONE1", "", "LINETWO2", "y"], [secret]);
  expect(shown).toBe("x\n[redacted]\ny");
  expect(shown).not.toContain("LINEONE1");
  expect(shown).not.toContain("LINETWO2");
});

test("a margin ending past a secret that shrank starts the tail where the margin's end moved to", () => {
  // a 30-character secret before character 8,192 shrinks to `[redacted]`, 20 shorter: the margin ends 20
  // characters earlier in what is shown, right where the 800 `t` start. Counted at the secret's own width,
  // it would end 20 characters late
  const secret = "q7Zr2mK9vX-preview-secret-valu";
  expect(secret).toHaveLength(30);
  const text = `${"h".repeat(100)}${secret}${"h".repeat(8_062)}${"t".repeat(800)}`;
  expect(text.indexOf("t".repeat(800))).toBe(8_192);
  expect(v2Tail([text], [secret], true)).toBe("t".repeat(800));
});

test("a margin's end, in a read with no newlines of its own, counts the newlines shown before it", () => {
  // 82 entries of 100 `h`, then 800 `t`: the margin's 8,192 characters end 92 into the 82nd entry, with 81
  // newlines shown before it
  const entries = [
    ...Array.from({ length: 82 }, () => "h".repeat(100)),
    "t".repeat(800),
  ];
  expect(v2Tail(entries, [], true)).toBe(
    `${"h".repeat(8)}\n${"t".repeat(800)}`,
  );
});

test("a margin ending exactly at a secret's end starts the tail after its [redacted]", () => {
  const secret = "q7Zr2mK9vX-preview-secret-valu";
  const text = `${"h".repeat(8_162)}${secret}${"t".repeat(800)}`;
  expect(text.indexOf("t".repeat(800))).toBe(8_192);
  expect(v2Tail([text], [secret], true)).toBe("t".repeat(800));
});

test("two secrets in one read are both redacted, each matched by both joins", () => {
  // each secret is in a line of its own, so both joins match it: the same span twice, which the union
  // makes one, or the second secret would never be reached
  const first = "q7Zr2mK9vX-first-secret";
  const second = "W3xY8pL0tR-second-secret";
  expect(
    v2Tail([`one ${first} here\n`, `two ${second} here\n`], [first, second]),
  ).toBe("one [redacted] here\ntwo [redacted] here");
});

test("touching spans from the two joins are one [redacted], with no newline between them", () => {
  // a two-line value sent as lines without their newline, which only the newline join matches, then a
  // secret split across two entries, which only the join with nothing matches. Their spans touch, and the
  // union makes them one, which covers the boundary between them; left apart, a newline goes between
  const pem = "LINEONE1\nLINETWO2";
  const secret = "S3cr3tV@lue-0123456789";
  expect(
    v2Tail(
      ["LINEONE1", "LINETWO2", "S3cr3tV@lue", "-0123456789 ok"],
      [pem, secret],
    ),
  ).toBe("[redacted] ok");
});

test("a value inside a longer one's span, from the other join, is covered by the longer span", () => {
  // the long value matches only in the newline join (its lines are entries without their newline), and the
  // short one inside it only in the join with nothing: the union keeps the long span's end
  const long = "LINEONE1\nLINETWO2";
  expect(v2Tail(["x", "LINEONE1", "LINETWO2", "y"], [long, "INEONE1LIN"])).toBe(
    "x\n[redacted]\ny",
  );
});

test("an uncut read longer than the window keeps the window's own margin", () => {
  // 300 characters before the window, which then holds 8,192 `h`, a secret 20 shorter once redacted, and
  // 1,470 `t`. The window's cut gives it a margin; without it, the tail would reach back 20 `h` into it
  const secret = "q7Zr2mK9vX-preview-secret-valu";
  const text = `${"p".repeat(300)}${"h".repeat(8_192)}${secret}${"t".repeat(1_470)}`;
  expect(text.length).toBeGreaterThan(9_692);
  expect(text.length).toBeLessThan(16_384);
  expect(v2Tail([text], [secret], false)).toBe(
    `[redacted]${"t".repeat(1_470)}`,
  );
});

test("a newline-only entry at the read's edge still marks the read as carrying its own newlines", () => {
  // the leading `\n` is trimmed out of the window, but the read carries newlines, so nothing is put between
  expect(v2Tail(["\n", "a", "b"])).toBe("ab");
});

test("a byte margin counts a four-byte character as four", () => {
  // 8,188 bytes and a 😀 end at 8,192: counted short, the margin ends a `y` or more later
  expect(
    redactedTail(`${"x".repeat(8_188)}😀${"y".repeat(1_000)}`, [], "bytes"),
  ).toBe("y".repeat(1_000));
  // 8,187 bytes and two 😀: the first ends at 8,191, the second holds the 8,192nd. Counted long, the margin
  // ends after the first, and the second shows
  expect(
    redactedTail(`${"x".repeat(8_187)}😀😀${"y".repeat(1_000)}`, [], "bytes"),
  ).toBe("y".repeat(1_000));
});

// a multi-line value whose lines don't arrive one to an entry, then a partial span overlap, a trailing empty
// entry and a margin ending on a boundary. These assert `redactedV2Tail`'s output, since a value it missed
// but showed whole would still be caught by the outer `redact` downstream
const twoLines = "LINEONE1\nLINETWO2";

test("a multi-line value with an empty entry between its lines, not a blank line of its own, is redacted whole", () => {
  // the newline join holds `LINEONE1\n\nLINETWO2` and `flat` `LINEONE1LINETWO2`, neither of them the
  // value: only `lineless`, searched for the value with its newline taken off, matches
  expect(v2Tail(["x", "LINEONE1", "", "LINETWO2", "y"], [twoLines])).toBe(
    "x\n[redacted]\ny",
  );
});

test("a multi-line value with one of its lines in two entries is redacted whole", () => {
  // the newline join holds `LINE\nONE1\nLINETWO2`, a break inside the first line, and `flat` no newline:
  // only `lineless` matches
  expect(v2Tail(["x", "LINE", "ONE1", "LINETWO2", "y"], [twoLines])).toBe(
    "x\n[redacted]\ny",
  );
});

test.each([
  ["an empty entry between its lines", ["LINEONE1", "", "LINETWO2"]],
  ["one of its lines in two entries", ["LINE", "ONE1", "LINETWO2"]],
])(
  "a multi-line value with %s, which the margin's end falls inside, starts the tail at its [redacted]",
  (_, lines) => {
    // 8,180 `h`, then the value's 16 characters without their newline: the cut read's margin ends at 8,192,
    // inside `LINETWO2`. Without `lineless`, the only way that matches it, the tail would start at `TWO2`,
    // which no later `redact` can tell from output
    expect(
      v2Tail(["h".repeat(8_180), ...lines, "t".repeat(800)], [twoLines], true),
    ).toBe(`[redacted]\n${"t".repeat(800)}`);
  },
);

test("spans from two joins that overlap partway merge into one [redacted] running to the later end", () => {
  // the two-line value matches in the newline join and `lineless`, from `L` to `2`; the secret starts at
  // `TWO2` and runs into the next entry, which only `flat` holds whole. The merged span ends where the
  // secret does, or its `-S3cr3tV@lue` would show
  const secret = "TWO2-S3cr3tV@lue";
  const shown = v2Tail(
    ["x", "LINEONE1", "LINETWO2", "-S3cr3tV@lue ok"],
    [twoLines, secret],
  );
  expect(shown).toBe("x\n[redacted] ok");
});

test("a trailing empty entry shows no newline after the last line", () => {
  // an entry becomes a piece only when it holds part of the window, which an empty one never does: as a
  // piece at the window's end it would put a newline after `b`
  expect(v2Tail(["a", "b", ""])).toBe("a\nb");
});

test("a margin ending exactly on a boundary starts the tail on the next entry, not on the newline before it", () => {
  // 8,192 `h` as one entry, cut: the margin ends at the boundary, where a newline is shown
  expect(v2Tail(["h".repeat(8_192), "t".repeat(800)], [], true)).toBe(
    "t".repeat(800),
  );
});

// each join's own mapping back to `flat`, in a shape only that join matches

test("a multi-line value in a read that carries its own newlines is redacted from its first character to its last", () => {
  // `flat` holds `LINEONE1\n\nLINETWO2` and the newline join the same, neither of them the value; `lineless`
  // holds `LINEONE1LINETWO2`. Its newlines are taken out of the middle of the read, so `kept` is not the
  // identity, and its span reaches `flat` only through it: mapped wrong, part of the value shows
  expect(
    v2Tail(["x\n", "LINEONE1\n\n", "LINETWO2 ok"], ["LINEONE1\nLINETWO2"]),
  ).toBe("x\n[redacted] ok");
});

test("a token that starts an entry with another after it is redacted to its last character", () => {
  // `flat` holds `mintedghp_…`, with no boundary before the token, and `lineless` is searched for multi-line
  // values only: just the newline join matches it, and its span's end, past one inserted newline, reaches
  // `flat` through `toFlat`. With an entry after it, an end mapped one short shows the token's last `A`
  expect(v2Tail(["minted", `ghp_${"A".repeat(36)}`, "-done"])).toBe(
    "minted\n[redacted]\n-done",
  );
});

test("a known value made only of newlines redacts nothing and ends", () => {
  // eight newlines pass the eight-character floor on known values. With its newlines taken off, it is empty,
  // which `lineless` would find at every offset and past its end forever; `flat` and the newline join have
  // no eight newlines to match
  expect(v2Tail(["a", "b"], ["\n".repeat(8)])).toBe("a\nb");
});
