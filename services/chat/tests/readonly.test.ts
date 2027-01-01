import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { prepareMounts } from "../src/demo.ts";
import { sampleQuote } from "../src/replay.ts";

test("the standalone server can answer under read-only Node permissions", { timeout: 10000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ake chat read-only "));
  const module = fileURLToPath(new URL("..", import.meta.url));
  const project = fileURLToPath(new URL("../../..", import.meta.url));
  await prepareMounts(root);
  const pointer = join(root, "climate", "active.json");
  const before = await readFile(pointer, "utf8");
  const allowNet = process.allowedNodeEnvironmentFlags.has("--allow-net") ? ["--allow-net"] : [];
  const child = spawn(
    process.execPath,
    [
      "--permission",
      ...allowNet,
      "--allow-fs-read=" + project,
      "--allow-fs-read=" + root,
      "--input-type=module",
      "--eval",
      `
      import assert from "node:assert/strict";
      import { writeFile } from "node:fs/promises";
      const pointer = process.env.AKE_CHAT_POINTER;
      assert.equal(process.permission.has("fs.write", pointer), false);
      await assert.rejects(writeFile(pointer, "denied"), { code: "ERR_ACCESS_DENIED" });
      process.argv.splice(1, 0, "src/cli.ts");
      await import("./src/cli.ts");
    `,
      "--",
      "serve",
      "--config",
      "fixtures/offline.ts",
    ],
    {
      cwd: module,
      env: {
        SystemRoot: process.env.SystemRoot,
        AKE_CHAT_MOUNT_ROOT: root,
        AKE_CHAT_POINTER: pointer,
        AKE_CHAT_PORT: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const closed = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null) child.kill();
    await closed;
    await rm(root, { recursive: true, force: true });
  });
  let error = "";
  child.stderr.setEncoding("utf8").on("data", (text: string) => {
    error += text;
  });
  const output = createInterface({ input: child.stdout });
  const startup = await Promise.race([
    once(output, "line").then(([line]) => line as string),
    closed.then(() => assert.fail(error || "Read-only process stopped before listening.")),
  ]);
  const { url } = JSON.parse(startup);
  const question = await fetch(url + "/v1/sites/climate/questions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: "published" }),
  });
  assert.equal(question.status, 200);
  assert.equal((await question.json()).answers[0].text, sampleQuote);
  assert.equal(await readFile(pointer, "utf8"), before);
});
