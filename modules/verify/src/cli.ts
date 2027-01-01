import { dirname, resolve } from "node:path";
import { openAnswerTurn, verify, VerifyError } from "./index.ts";
import type { AnswerTurn, Location, Pin, Reviewer, TurnConfig, VerifyRequest } from "./index.ts";
import { localPath, object, pinned, readPin, requireCheck } from "./evidence.ts";

type Replay = Awaited<ReturnType<Reviewer["recording"]>>;
type OfflineTurn = Omit<TurnConfig, "currentScope"> & {
  reads: Location[];
  counts: Parameters<AnswerTurn["count"]>[0][];
};
type Config = { request: VerifyRequest; offline?: Omit<Reviewer, "recording"> & { replay: Pin }; turn?: OfflineTurn };

async function main() {
  const [verb, requestFlag, requestPath, outFlag, output] = process.argv.slice(2);
  requireCheck(
    process.argv.length === 7 &&
      verb === "verify" &&
      requestFlag === "--request" &&
      outFlag === "--out" &&
      localPath(requestPath) &&
      localPath(output),
    "usage",
    2,
  );
  const input = resolve(requestPath);
  const base = dirname(input);
  const config: Config = JSON.parse(await pinned(input));
  requireCheck(object(config) && object(config.request), "verify_config", 2);
  let reviewer: Reviewer | undefined;
  let turn: AnswerTurn | undefined;
  if (config.offline) {
    const { replay, model, budget, metering } = config.offline;
    const bank: Record<string, Replay> = JSON.parse(await readPin(base, replay));
    requireCheck(object(bank), "invalid_replay_file", 2);
    reviewer = {
      model,
      budget,
      metering,
      recording: ({ requestDigest }) => (Object.hasOwn(bank, requestDigest) ? bank[requestDigest] : undefined),
    };
  }
  if (config.request.mode === "answer" && config.turn) {
    const { reads, counts, ...approved } = config.turn;
    requireCheck(Array.isArray(reads) && Array.isArray(counts), "offline_turn", 2);
    turn = await openAnswerTurn({ ...approved, currentScope: () => approved.scope }, base);
    for (const read of reads) turn.read(read);
    for (const query of counts) await turn.count(query);
  }
  const result = await verify(config.request, output, base, { reviewer, turn });
  console.log(JSON.stringify(result));
  if (result.status === "failed") process.exitCode = 3;
}

try {
  await main();
} catch (error) {
  const code =
    error instanceof VerifyError ? error.code : error instanceof SyntaxError ? "invalid_json" : "unexpected_error";
  console.error(code);
  process.exitCode = error instanceof VerifyError ? error.exitCode : error instanceof SyntaxError ? 2 : 1;
}
