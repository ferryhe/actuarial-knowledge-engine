import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rmdir, rm } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { canonical, contentDigest, sha256 } from "../../../contracts/v1/src/index.ts";

export class PipelineError extends Error {
  readonly code: string;
  readonly exitCode: 1 | 2 | 3 | 4;
  constructor(code: string, exitCode: 1 | 2 | 3 | 4 = 3) {
    super(code);
    this.code = code;
    this.exitCode = exitCode;
  }
}

export function check(condition: unknown, code: string, exitCode: 1 | 2 | 3 | 4 = 3): asserts condition {
  if (!condition) throw new PipelineError(code, exitCode);
}

export type Pin = { path: string; sha256: string };
export type File = Pin & { bytes: number };
export const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
export const natural = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
export const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
export const word = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && value.isWellFormed() && !value.includes("\0");
export const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
export const same = (left: unknown, right: unknown) => canonical(left) === canonical(right);
export const codeOf = (error: unknown): string => {
  const known = error && typeof error === "object" && "code" in error && error.code;
  if (known === "ENOSPC" || known === "EDQUOT") return "disk_full";
  const typed = error && typeof error === "object" && "exitCode" in error;
  return typed && typeof known === "string" && /^[a-zA-Z0-9_-]{1,100}$/u.test(known) ? known : "unexpected_error";
};

export function isPin(pin: unknown): pin is Pin {
  return object(pin) && word(pin.path) && digest(pin.sha256);
}

export function localFile(path: string) {
  return (
    /^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/u.test(path) &&
    !path.split("/").some((part) => part === ".." || part === ".")
  );
}

export function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

export async function exists(path: string) {
  return lstat(path).catch((error) => {
    if (!missing(error)) throw error;
  });
}

export async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

export async function readPin(base: string, pin: Pin) {
  check(isPin(pin), "invalid_pin", 2);
  const path = resolve(base, pin.path);
  check((await exists(path))?.isFile(), "missing_input");
  const bytes = await readFile(path);
  check(sha256(bytes) === pin.sha256, "input_digest");
  return bytes;
}

export async function rows<T>(path: string): Promise<T[]> {
  const raw = await readFile(path, "utf8");
  check(!raw || raw.endsWith("\n"), "row_encoding");
  return raw
    .split("\n")
    .slice(0, -1)
    .map((line) => {
      const row: T = JSON.parse(line);
      check(canonical(row) === line + "\n", "row_encoding");
      return row;
    });
}

export async function inventory(root: string): Promise<File[]> {
  const files: File[] = [];
  check((await exists(root))?.isDirectory(), "artifact_directory");
  async function visit(dir: string, prefix: string) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = prefix + entry.name;
      const full = join(dir, entry.name);
      check(localFile(path), "artifact_path");
      if (entry.isDirectory()) {
        await visit(full, path + "/");
      } else {
        check(entry.isFile(), "artifact_file");
        const data = await readFile(full);
        files.push({ path, bytes: data.length, sha256: sha256(data) });
      }
    }
  }
  await visit(root, "");
  return files.sort((a, b) => order(a.path, b.path));
}

export async function durable(path: string, body: string | Buffer) {
  const stream = await open(path, "wx");
  try {
    await stream.writeFile(body);
    await stream.sync();
  } finally {
    await stream.close();
  }
}

export async function atomic(path: string, value: unknown) {
  const temp = join(dirname(path), ".write-" + randomUUID());
  try {
    await durable(temp, canonical(value));
    await rename(temp, path);
  } finally {
    await rm(temp, { force: true });
  }
}

type Event = {
  stage: string;
  status: "attempted" | "failed" | "ok" | "reused";
  digest?: string;
  reason?: string;
  artifact?: string;
};

export class Run {
  readonly root: string;
  readonly recovering: boolean;
  constructor(root: string, recovering: boolean) {
    this.root = root;
    this.recovering = recovering;
  }

  async lock(fresh: boolean) {
    if (fresh) {
      await mkdir(dirname(this.root), { recursive: true });
      try {
        await mkdir(this.root);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PipelineError("output_exists", 2);
        throw error;
      }
    }
    check((await exists(this.root))?.isDirectory(), "run_directory", 2);
    const locks = join(this.root, "writers");
    await mkdir(locks, { recursive: true });
    check((await lstat(locks)).isDirectory(), "writer_directory");
    const marker = join(locks, String(process.pid));
    try {
      await mkdir(marker);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") throw new PipelineError("writer_busy", 4);
      throw error;
    }
    try {
      // Register before looking for another writer. Dead process markers remain harmless.
      for (const name of await readdir(locks)) {
        if (name === String(process.pid)) continue;
        check(/^[1-9][0-9]*$/u.test(name), "writer_directory");
        try {
          process.kill(Number(name), 0);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
          if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
        }
        throw new PipelineError("writer_busy", 4);
      }
      for (const subdir of ["stages", "events", "failures", "live"]) {
        const path = join(this.root, subdir);
        await mkdir(path, { recursive: true });
        check((await lstat(path)).isDirectory(), "run_directory");
      }
    } catch (error) {
      await rmdir(marker);
      throw error;
    }
    return () => rmdir(marker);
  }

  async cleanAbandoned() {
    for (const [root, name] of [
      [this.root, /^\.candidate-[a-zA-Z0-9]{6}$/u],
      [join(this.root, "stages"), /^\.stage-[a-z]+-[a-zA-Z0-9]{6}$/u],
    ] as const) {
      for (const entry of await readdir(root, { withFileTypes: true })) {
        if (entry.isDirectory() && name.test(entry.name)) await rm(join(root, entry.name), { recursive: true });
      }
    }
  }
  async events() {
    const dir = join(this.root, "events");
    return Promise.all(
      (await readdir(dir))
        .sort(order)
        .filter((name) => /^[0-9]{8}\.json$/u.test(name))
        .map((name) => readJson<Event>(join(dir, name))),
    );
  }

  async event(event: Event) {
    const index = (await this.events()).length;
    await atomic(join(this.root, "events", String(index).padStart(8, "0") + ".json"), event);
  }

  async stage(
    name: string,
    identity: unknown,
    work: (artifact: string) => Promise<string>,
    audit?: (artifact: string, digest: string) => Promise<void>,
  ) {
    const stages = join(this.root, "stages");
    const completed = join(stages, name);
    const artifact = join(completed, "artifact");
    const key = contentDigest(identity);
    const previous = await exists(completed);
    if (previous) {
      let verified: string | undefined;
      try {
        check(previous.isDirectory(), "stage_directory");
        const receipt = await readJson<{ key: string; digest: string; files: File[] }>(join(completed, "receipt.json"));
        check(
          receipt.key === key && digest(receipt.digest) && same(await inventory(artifact), receipt.files),
          "stage_integrity",
        );
        await audit?.(artifact, receipt.digest);
        verified = receipt.digest;
      } catch (error) {
        const reason = codeOf(error);
        if (!this.recovering || (await exists(join(this.root, "candidate")))) {
          await this.event({ stage: name, status: "failed", reason });
          throw error;
        }
        const quarantine = "failures/" + name + "-checkpoint-" + randomUUID();
        await rename(completed, join(this.root, quarantine));
        await this.event({ stage: name, status: "failed", reason, artifact: quarantine + "/artifact" });
      }
      if (verified) {
        await this.event({ stage: name, status: "reused", digest: verified, artifact: "stages/" + name + "/artifact" });
        return { directory: artifact, contentDigest: verified };
      }
    }

    await this.event({ stage: name, status: "attempted" });
    const stage = await mkdtemp(join(stages, ".stage-" + name + "-"));
    const path = join(stage, "artifact");
    try {
      const output = await work(path);
      check(digest(output), "stage_report");
      const files = await inventory(path);
      await audit?.(path, output);
      await durable(join(stage, "receipt.json"), canonical({ key, digest: output, files }));
      // The bytes seen by the checker must still match before committing the checkpoint.
      check(same(await inventory(path), files), "stage_integrity");
      check(!(await exists(completed)), "stage_exists");
      await rename(stage, completed);
      await this.event({ stage: name, status: "ok", digest: output, artifact: "stages/" + name + "/artifact" });
      return { directory: artifact, contentDigest: output };
    } catch (error) {
      const failure = "failures/" + name + "-" + randomUUID();
      const artifact = await rename(stage, join(this.root, failure)).then(
        () => failure + "/artifact",
        () => undefined,
      );
      await this.event({
        stage: name,
        status: "failed",
        reason: codeOf(error),
        ...(artifact ? { artifact } : {}),
      }).catch(() => {});
      throw error;
    }
  }
}
