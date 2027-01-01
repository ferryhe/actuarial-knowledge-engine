import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { bundle, paths, startPreview, writeDemo } from "./preview.ts";

function options(input: string[], allowed: string[]) {
  const parsed = new Map<string, string>();
  for (let i = 0; i < input.length; i += 2) {
    const key = input[i];
    const value = input[i + 1];
    if (!allowed.includes(key) || !value || value.startsWith("--") || parsed.has(key))
      throw new Error("Invalid option: " + key);
    parsed.set(key, value);
  }
  return parsed;
}

function portOf(value?: string) {
  const port = Number(value ?? 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port.");
  return port;
}

async function main([command, ...args]: string[]) {
  if (command === "serve") {
    const input = options(args, ["--port", "--climate-api"]);
    const preview = await startPreview(portOf(input.get("--port")), input.get("--climate-api"));
    const stop = () => void preview.close();
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
    console.log(
      JSON.stringify({
        status: "listening",
        origin: preview.origin,
        paths,
        climate: input.has("--climate-api") ? "http" : "replay",
      }),
    );
    return;
  }
  if (command === "preview-test") {
    const input = options(args, ["--request", "--out", "--chrome", "--port", "--climate-api"]);
    const request = input.get("--request");
    const out = input.get("--out");
    if (!request || !out) throw new Error("preview-test requires --request and --out.");
    assert.deepEqual(JSON.parse(await readFile(request, "utf8")), { version: 1, scenario: "dual-site" });
    const directory = resolve(out);
    await mkdir(dirname(directory), { recursive: true });
    await mkdir(directory);
    const preview = await startPreview(0);
    try {
      const { checkBrowser } = await import("./browser-check.ts");
      const browser = await checkBrowser(
        preview,
        input.get("--chrome"),
        input.get("--climate-api"),
        portOf(input.get("--port")),
      );
      const report =
        JSON.stringify({ version: 1, status: "passed", paths, bundle: bundle(preview.assets), browser }, null, 2) +
        "\n";
      const digest = createHash("sha256").update(report).digest("hex");
      await writeDemo(preview.assets, join(directory, "sites"));
      await writeFile(join(directory, "browser-report.json"), report, { flag: "wx" });
      await writeFile(join(directory, "browser-report.sha256"), digest + "  browser-report.json\n", { flag: "wx" });
      console.log(JSON.stringify({ status: "passed", cases: browser.matrix.length, digest, output: directory }));
    } finally {
      await preview.close();
    }
    return;
  }
  throw new Error(
    "Usage: serve [--port N] [--climate-api URL] | preview-test --request FILE --out FRESH_DIR [--chrome FILE] [--climate-api URL --port N]",
  );
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.stack : String(error));
  process.exitCode = 1;
}
