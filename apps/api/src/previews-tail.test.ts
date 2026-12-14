import { expect, test, vi } from "vitest";
import { REDACTION_MARGIN } from "./redact.js";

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

test("a whole service log is cut to its tail and the redaction margin before it is redacted", () => {
  // a v2 log read has no line limit: a chatty app's whole log comes back
  const log = "GET /health 200 in 3ms\n".repeat(50_000);
  seen.length = 0;
  const tail = redactedTail(log, ["a-known-secret-value"]);
  expect(tail).toHaveLength(1500);
  expect(seen).toEqual([1500 + REDACTION_MARGIN]);
});
