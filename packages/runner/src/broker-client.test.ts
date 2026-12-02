import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import {
  BROKER_SOCKET_ENV,
  BROKER_TOKEN_ENV,
  BROKER_TOKEN_FILE_ENV,
} from "./broker.js";
import { askBroker } from "./broker-client.js";

let dir: string;
let server: net.Server;
let requests: { token?: string }[];

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "broker-client-"));
  requests = [];
  server = net.createServer((socket) => {
    socket.setEncoding("utf8");
    socket.on("data", (line: string) => {
      requests.push(JSON.parse(line));
      socket.end(`${JSON.stringify({ t: "exit", code: 0 })}\n`);
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(join(dir, "broker.sock"), resolve),
  );
});
afterEach(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const io = () => ({ cwd: dir, stdout: () => {}, stderr: () => {} });
const socket = () => join(dir, "broker.sock");

test("sends the token in its env", async () => {
  const code = await askBroker(
    "sky publish",
    { op: "publish" },
    { [BROKER_SOCKET_ENV]: socket(), [BROKER_TOKEN_ENV]: "from-env" },
    io(),
  );
  expect(code).toBe(0);
  expect(requests[0]?.token).toBe("from-env");
});

test("with no token in its env, sends the one in the token file the runner wrote", async () => {
  const file = join(dir, "token");
  writeFileSync(file, "from-file\n");
  await askBroker(
    "sky publish",
    { op: "publish" },
    { [BROKER_SOCKET_ENV]: socket(), [BROKER_TOKEN_FILE_ENV]: file },
    io(),
  );
  expect(requests[0]?.token).toBe("from-file");
});

test("the env's token wins over the file's", async () => {
  const file = join(dir, "token");
  writeFileSync(file, "from-file");
  await askBroker(
    "sky publish",
    { op: "publish" },
    {
      [BROKER_SOCKET_ENV]: socket(),
      [BROKER_TOKEN_ENV]: "from-env",
      [BROKER_TOKEN_FILE_ENV]: file,
    },
    io(),
  );
  expect(requests[0]?.token).toBe("from-env");
});

test("a token file that is gone or empty sends no token, which the runner refuses", async () => {
  await askBroker(
    "sky publish",
    { op: "publish" },
    {
      [BROKER_SOCKET_ENV]: socket(),
      [BROKER_TOKEN_FILE_ENV]: join(dir, "missing"),
    },
    io(),
  );
  const empty = join(dir, "empty");
  writeFileSync(empty, "\n");
  await askBroker(
    "sky publish",
    { op: "publish" },
    { [BROKER_SOCKET_ENV]: socket(), [BROKER_TOKEN_FILE_ENV]: empty },
    io(),
  );
  expect(requests.map((r) => r.token)).toEqual([undefined, undefined]);
});
