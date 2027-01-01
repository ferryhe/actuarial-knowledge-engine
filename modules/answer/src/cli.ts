import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { sha256 } from "../../../contracts/v1/src/index.ts";
import type { Scope } from "../../../contracts/v1/src/index.ts";
import type { Metering } from "../../../providers/claude/src/index.ts";
import { index } from "../../search/src/index.ts";
import type { WikiInput } from "../../search/src/index.ts";
import type { Pin, RegistryApproval } from "../../verify/src/index.ts";
import { ask, replay, writeAnswer } from "./index.ts";
import { assertOutputOutside } from "./output.ts";
import type { AskOptions, AskRequest, Recording, Snapshot } from "./types.ts";

type Model = { model: string; metering: Metering; replay: Pin };
type CliInput = {
  request: AskRequest;
  trustedScope: Scope;
  approval: RegistryApproval;
  wiki?: WikiInput;
  candidate?: Snapshot["candidate"];
  calendar?: Snapshot["calendar"];
  provider: Model & { mode: "replay" };
  reviewer?: Model;
  expectedDigest?: string;
};

async function readBank(pin: Pin, base: string) {
  const bytes = await readFile(resolve(base, pin.path));
  if (sha256(bytes) !== pin.sha256) throw new Error("recording_digest");
  const bank: Record<string, Recording> = JSON.parse(bytes.toString("utf8"));
  return ({ requestDigest }: { requestDigest: string }) =>
    Object.hasOwn(bank, requestDigest) ? bank[requestDigest] : undefined;
}

export async function cli(args: string[]) {
  const [command, requestFlag, inputPath, outFlag, outputPath] = args;
  if (
    args.length !== 5 ||
    (command !== "ask" && command !== "replay") ||
    requestFlag !== "--request" ||
    outFlag !== "--out"
  ) {
    throw new Error("usage: ask|replay --request <file> --out <fresh directory>");
  }
  const base = dirname(resolve(inputPath));
  const input: CliInput = JSON.parse(await readFile(inputPath, "utf8"));
  const { request, trustedScope } = input;
  if (input.provider.mode !== "replay") throw new Error("invalid_provider_mode");
  const pin = (value: Pin) => ({ ...value, path: resolve(base, value.path) });
  const approval = {
    sources: pin(input.approval.sources),
    records: pin(input.approval.records),
    reconciliation: pin(input.approval.reconciliation),
  };
  if (input.wiki)
    await assertOutputOutside(resolve(outputPath), [
      dirname(resolve(base, input.wiki.pageMap.path)),
      dirname(resolve(base, input.wiki.fragments.path)),
    ]);
  const work = await mkdtemp(join(tmpdir(), "ake answer cli "));
  try {
    const { kbId, inputRevision, inputRoot } = request.scope;
    const mounted = await index(
      {
        version: 1,
        scope: request.scope,
        trustedScope,
        archive: {
          kbId,
          inputRevision,
          inputRoot,
          sources: approval.sources,
          records: approval.records,
        },
        ...(request.arm === "wiki-assisted" && input.wiki ? { wiki: input.wiki } : {}),
      },
      join(work, "index"),
      base,
    );
    const options: AskOptions = {
      snapshot: {
        approval,
        originals: mounted.originals,
        ...(mounted.wiki ? { wiki: mounted.wiki } : {}),
        ...(input.calendar
          ? {
              calendar: {
                archiveDirectory: resolve(base, input.calendar.archiveDirectory),
                catalogPath: resolve(base, input.calendar.catalogPath),
              },
            }
          : {}),
        ...(input.candidate
          ? {
              candidate: {
                ...input.candidate,
                directory: resolve(base, input.candidate.directory),
                ...(input.candidate.approvedSources ? { approvedSources: pin(input.candidate.approvedSources) } : {}),
              },
            }
          : {}),
      },
      trustedScope,
      currentScope: () => request.scope,
      provider: { ...input.provider, recording: await readBank(input.provider.replay, base) },
      ...(input.reviewer
        ? { reviewer: { ...input.reviewer, recording: await readBank(input.reviewer.replay, base) } }
        : {}),
    };
    const result =
      command === "ask" ? await ask(request, options) : await replay(request, options, input.expectedDigest);
    await writeAnswer(outputPath, result, options);
    return { status: result.answer.status, stop: result.trace.stop, digest: result.digest };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

try {
  const result = await cli(process.argv.slice(2));
  console.log(JSON.stringify(result));
} catch (error) {
  const message = error instanceof Error && /^[a-z_]+$/u.test(error.message) ? error.message : "answer_cli_failed";
  console.error(message);
  process.exitCode = 2;
}
