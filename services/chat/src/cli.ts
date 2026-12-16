import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonical } from "../../../contracts/v1/src/index.ts";
import { listen, smoke } from "./demo.ts";
import { createChat } from "./index.ts";
import type { Deployment } from "./types.ts";

async function main(args: string[]) {
  if (args[0] === "smoke" && args[1] === "--request" && args[3] === "--out" && args.length === 5) {
    const report = await smoke(JSON.parse(await readFile(args[2], "utf8")));
    const directory = resolve(args[4]);
    await mkdir(dirname(directory), { recursive: true });
    await mkdir(directory);
    await writeFile(resolve(directory, "smoke-report.json"), canonical(report), { flag: "wx" });
    return;
  }
  if (args[0] === "serve" && args[1] === "--config" && args.length === 3) {
    const deployment: Deployment = await (await import(pathToFileURL(resolve(args[2])).href)).default();
    const { server } = createChat(deployment.config);
    const host = deployment.host ?? "127.0.0.1";
    const port = deployment.port ?? 8787;
    try {
      const url = await listen(server, port, host);
      console.log(JSON.stringify({ status: "listening", url }));
      const stopped = () => server.close();
      process.once("SIGTERM", stopped);
      process.once("SIGINT", stopped);
      await new Promise<void>((done) => server.once("close", done));
      process.off("SIGTERM", stopped);
      process.off("SIGINT", stopped);
    } finally {
      await deployment.close?.();
    }
    return;
  }
  process.exitCode = 2;
  console.error("Usage: smoke --request <json> --out <fresh-directory> | serve --config <trusted-module>");
}

try {
  await main(process.argv.slice(2));
} catch {
  process.exitCode = 1;
  console.error("Chat command failed.");
}
