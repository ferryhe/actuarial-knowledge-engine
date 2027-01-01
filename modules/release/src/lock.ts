import { createServer } from "node:net";
import { sha256 } from "../../../contracts/v1/src/index.ts";
import { ReleaseError } from "./files.ts";

export async function locked<T>(directory: string, work: () => Promise<T> | T): Promise<T> {
  // shortcut: local single-host store, use a storage-native conditional write for a multi-host store.
  const windows = process.platform === "win32";
  const identity = sha256(windows ? directory.toLowerCase() : directory);
  const name = "ake-release-" + identity;
  const address = windows
    ? { path: "\\\\.\\pipe\\" + name }
    : process.platform === "linux"
      ? { path: "\0" + name }
      : { host: "127.0.0.1", port: 10000 + (Number.parseInt(identity.slice(0, 8), 16) % 20000) };
  const server = createServer((connection) => connection.destroy());
  await new Promise<void>((ready, fail) => {
    server.once("error", fail);
    server.listen({ ...address, exclusive: true }, ready);
  }).catch(() => {
    throw new ReleaseError("release_busy", 4);
  });
  try {
    return await work();
  } finally {
    await new Promise<void>((done) => server.close(() => done()));
  }
}
