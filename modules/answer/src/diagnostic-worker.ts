import { readFileSync } from "node:fs";

const parts: Buffer[] = [];
for await (const chunk of process.stdin) parts.push(Buffer.from(chunk));
const input = JSON.parse(Buffer.concat(parts).toString("utf8")) as {
  scopeDigest: string;
  sections: { pageId: string; claimId: string; markdown: string }[];
  probes: string[];
};
if (process.permission.has("fs.read") || process.permission.has("fs.write") || process.permission.has("child"))
  throw new Error("diagnostic_grant");
for (const path of input.probes) {
  try {
    readFileSync(path);
    throw new Error("diagnostic_grant");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ERR_ACCESS_DENIED") throw error;
  }
}
process.stdout.write(
  JSON.stringify({
    version: 1,
    kind: "wiki-only-diagnostic",
    verified: false,
    scopeDigest: input.scopeDigest,
    sections: input.sections,
    deniedProbes: input.probes.length,
  }),
);
