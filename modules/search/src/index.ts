import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { canonical, contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";
import { check, effectiveView, local, object, pin, within } from "./core.ts";
import type { Pin, ViewRequest } from "./core.ts";
import { loadRegistry, originalCatalog } from "./originals.ts";
import type { ArchiveInput, OriginalHandle } from "./originals.ts";
import { wikiCatalog } from "./wiki.ts";
import type { WikiHandle, WikiInput } from "./wiki.ts";

export { createQuery, ReaderError } from "./core.ts";
export type { Pin, Address, Query, QueryLedger, QueryOptions, ReadLimits, Result } from "./core.ts";
export { readEvidence, searchRecords } from "./originals.ts";
export type {
  ArchiveInput,
  ByteRange,
  EvidenceLocation,
  EvidenceReceipt,
  EvidenceRequest,
  OriginalHandle,
  RecordHit,
  Results,
  SourceSelector,
  Terms,
} from "./originals.ts";
export { readSection, searchWiki } from "./wiki.ts";
export type {
  Citation,
  SectionKey,
  WikiHandle,
  WikiHit,
  WikiInput,
  WikiPage,
  WikiSearch,
  WikiSection,
} from "./wiki.ts";

export type IndexRequest = ViewRequest & { version: 1; archive: ArchiveInput; wiki?: WikiInput };

async function fresh(path: string) {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  check(!entry, "invalid", "output_exists");
}

export async function publish(output: string, files: Map<string, string>) {
  await fresh(output);
  await mkdir(dirname(output), { recursive: true });
  const stage = await mkdtemp(join(dirname(output), ".search-"));
  try {
    for (const [path, text] of files) {
      const full = join(stage, path);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, text, { flag: "wx" });
    }
    await fresh(output);
    await rename(stage, output);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

export function safeOutput(output: string, paths: string[]) {
  check(local(output), "invalid", "output_path");
  const target = resolve(output);
  for (const path of paths) {
    check(!within(dirname(resolve(path)), target), "invalid", "output_inside_input");
  }
  return target;
}

export async function index(request: IndexRequest, output: string, base = process.cwd()) {
  check(object(request) && request.version === 1 && object(request.archive), "invalid", "index_request");
  const { scope, view } = effectiveView(request);
  const inputs: Pin[] = [request.archive.records, request.archive.sources];
  if (request.wiki) inputs.push(request.wiki.pageMap, request.wiki.fragments);
  for (const input of inputs) pin(input);
  const target = safeOutput(
    output,
    inputs.map(({ path }) => resolve(base, path)),
  );
  await fresh(target);
  const registry = await loadRegistry(request.archive, scope, base);
  const catalog = originalCatalog(registry, scope, view);
  const originalPath = "index/originals/record-index.json";
  const originalText = canonical(catalog);
  const originals: OriginalHandle = {
    view,
    index: { path: join(target, originalPath), sha256: sha256(originalText) },
    sources: resolve(base, request.archive.sources.path),
  };
  const files = new Map([[originalPath, originalText]]);
  let wiki: WikiHandle | undefined;
  let stats = { pages: 0, sections: 0 };
  if (request.wiki) {
    const projected = await wikiCatalog(request.wiki, registry, scope, view, base);
    const wikiPath = "index/wiki/scoped-map.json";
    const text = canonical(projected.map);
    wiki = { view, map: { path: join(target, wikiPath), sha256: sha256(text) } };
    files.set(wikiPath, text);
    for (const [slug, text] of projected.files) files.set("index/wiki/sections/" + slug + ".md", text);
    stats = {
      pages: projected.map.pages.length,
      sections: projected.map.pages.reduce((count, page) => count + page.sections.length, 0),
    };
  }
  const manifest = "index-report.json";
  const report = {
    version: 1,
    stage: "search",
    status: "ok",
    view,
    counts: { ...stats, records: catalog.rows.length },
    inputs: {
      records: request.archive.records.sha256,
      sources: request.archive.sources.sha256,
      ...(request.wiki ? { pageMap: request.wiki.pageMap.sha256, fragments: request.wiki.fragments.sha256 } : {}),
    },
    files: [...files].map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), sha256: sha256(text) })),
  };
  const digest = contentDigest(report);
  const runId = digest.slice(0, 32);
  files.set(manifest, canonical({ ...report, contentDigest: digest, runId }));
  await publish(target, files);
  return { status: "ok" as const, runId, manifest, contentDigest: digest, originals, ...(wiki ? { wiki } : {}) };
}
