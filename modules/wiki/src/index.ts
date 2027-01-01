import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { canonical, contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { check, load, localPath, order, RenderError } from "./input.ts";
import type { RenderRequest } from "./input.ts";
import { reconcile, renderPages } from "./markdown.ts";
import type { PageMap } from "./markdown.ts";
import { changes, organize } from "./organize.ts";

export { RenderError };
export type { RenderRequest, PageMap };
export type { Lint, References } from "./organize.ts";

async function fresh(path: string) {
  const item = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  check(!item, "output_not_fresh", 2);
}

function within(parent: string, target: string) {
  const part = relative(parent, target);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

export async function render(input: RenderRequest, output: string, base = process.cwd()) {
  check(localPath(output), "invalid_output", 2);
  const target = resolve(output);
  await fresh(target);
  const request = structuredClone(input);
  const data = await load(request, base);
  check(!request.previous || localPath(request.previous.path), "previous_pin", 2);
  check(
    !within(resolve(base, request.review.directory), target) &&
      (!request.previous ||
        basename(request.previous.path).toLowerCase() !== "page-map.json" ||
        !within(dirname(resolve(base, request.previous.path)), target)),
    "output_inside_input",
    2,
  );
  const budget = request.maxPageBytes ?? 8192;
  check(Number.isSafeInteger(budget) && budget >= 1024, "page_budget", 2);
  const [org, changed] = await Promise.all([organize(data, request, base), changes(data, request, base)]);
  const { map, files } = renderPages(data, org, budget);

  await mkdir(dirname(target), { recursive: true });
  const stage = await mkdtemp(join(dirname(target), ".wiki-"));
  try {
    await mkdir(join(stage, "wiki"));
    const write = (path: string, bytes: string | Buffer) => writeFile(join(stage, path), bytes, { flag: "wx" });
    for (const [path, bytes] of files) await write(path, bytes);
    await write("page-map.json", canonical(map));
    await write("changes.json", canonical(changed));
    const actual = await readdir(join(stage, "wiki"));
    check(actual.length === files.size, "readback_inventory");
    const written = new Map(
      await Promise.all(
        actual.map(async (name) => {
          const path = "wiki/" + name;
          return [path, await readFile(join(stage, path))] as const;
        }),
      ),
    );
    const writtenMap = await readFile(join(stage, "page-map.json"), "utf8");
    check(writtenMap === canonical(map), "readback_inventory");
    const coverage = reconcile(data, org, JSON.parse(writtenMap) as PageMap, written);
    await write("lint.json", canonical(org.lint));
    const paths = [...files.keys(), "page-map.json", "changes.json", "lint.json"].sort(order);
    const entries = await Promise.all(
      paths.map(async (path) => {
        const bytes = await readFile(join(stage, path));
        return { path, bytes: bytes.length, sha256: sha256(bytes) };
      }),
    );
    const body = { version: 1, stage: "wiki", status: "ok", coverage, scopeDigest: data.scopeDigest, files: entries };
    const digest = contentDigest(body);
    const result = {
      status: "ok" as const,
      runId: digest.slice(0, 32),
      manifest: "manifest.json",
      contentDigest: digest,
      coverage,
    };
    await write(result.manifest, canonical({ ...body, runId: result.runId, contentDigest: digest }));
    await fresh(target);
    await rename(stage, target);
    return result;
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}
