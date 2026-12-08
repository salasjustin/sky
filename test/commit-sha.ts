import { execFileSync } from "node:child_process";

type Person = { name: string; email: string; date: string };

/** What `POST /git/commits` is sent. */
export type CommitBody = {
  message: string;
  tree: string;
  parents: string[];
  author: Person;
  committer: Person;
};

/**
 * The sha GitHub gives the commit it is asked to create: git's hash of the stored object, whose
 * dates are the request's ISO UTC ones, so `+0000`. A fake gateway answers with this so a publish
 * that checks the sha it is answered with finds the one it built.
 */
export function hashedCommit(body: CommitBody): string {
  const who = (p: Person) =>
    `${p.name} <${p.email}> ${Date.parse(p.date) / 1000} +0000`;
  return execFileSync(
    "git",
    ["hash-object", "-t", "commit", "--stdin", "--literally"],
    {
      input: [
        `tree ${body.tree}`,
        ...body.parents.map((p) => `parent ${p}`),
        `author ${who(body.author)}`,
        `committer ${who(body.committer)}`,
        "",
        body.message,
      ].join("\n"),
      encoding: "utf8",
    },
  ).trim();
}

/** The sha a fake answered the last of `sent` with. */
export const landedSha = (sent: unknown[]) =>
  hashedCommit(sent[sent.length - 1] as CommitBody);
