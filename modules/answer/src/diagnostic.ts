import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonical, contentDigest, scopeDigest } from "../../../contracts/v1/src/index.ts";
import type { Scope } from "../../../contracts/v1/src/index.ts";
import { createQuery, readSection, searchWiki } from "../../search/src/index.ts";
import type { WikiHandle } from "../../search/src/index.ts";
import { assertOutputOutside } from "./output.ts";

type Section = { pageId: string; claimId: string; markdown: string };
type Draft = {
  version: 1;
  kind: "wiki-only-diagnostic";
  verified: false;
  scopeDigest: string;
  sections: Section[];
  deniedProbes: number;
};

export async function diagnostic(
  input: { scope: Scope; trustedScope: Scope; wiki: WikiHandle; terms: string },
  outputDirectory: string,
  probes: readonly string[] = [],
) {
  const mounted = dirname(resolve(input.wiki.map.path));
  const target = resolve(outputDirectory, "diagnostic-draft.json");
  await assertOutputOutside(target, [mounted]);
  const query = createQuery({
    scope: input.scope,
    trustedScope: input.trustedScope,
    limits: { bytes: 256 * 1024, hits: 2, sourceReads: 0, pages: 2 },
  });
  const search = await searchWiki(query, input.wiki, { text: input.terms, limit: 2 });
  if (search.status !== "ok" && search.status !== "end") throw new Error("diagnostic_wiki_unavailable");
  const sections: Section[] = [];
  for (const { section } of search.status === "ok" ? search.value.hits : []) {
    const read = await readSection(query, input.wiki, section);
    if (read.status !== "ok") throw new Error("diagnostic_wiki_unavailable");
    sections.push({ pageId: section.slug, claimId: section.claimId, markdown: read.value.markdown });
  }
  const scope = scopeDigest(input.scope);
  const worker = fileURLToPath(new URL("./diagnostic-worker.ts", import.meta.url));
  const child = spawnSync(process.execPath, ["--permission", "--allow-fs-read=" + worker, worker], {
    env: { SystemRoot: process.env.SystemRoot },
    input: canonical({ scopeDigest: scope, sections, probes: probes.map((path) => resolve(path)) }),
    encoding: "utf8",
    timeout: 5000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  if (child.status !== 0) throw new Error("diagnostic_process_failed");
  const draft: Draft = JSON.parse(child.stdout);
  if (
    draft.kind !== "wiki-only-diagnostic" ||
    draft.verified !== false ||
    draft.scopeDigest !== scope ||
    draft.deniedProbes !== probes.length ||
    canonical(draft.sections) !== canonical(sections)
  ) {
    throw new Error("diagnostic_output_invalid");
  }
  const sealed = { ...draft, contentDigest: contentDigest(draft) };
  await writeFile(target, canonical(sealed), { flag: "wx" });
  return sealed;
}
