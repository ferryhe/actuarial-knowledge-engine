import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));
const dependencies = join(root, "node_modules");

function isWithin(directory: string, path: string): boolean {
  const part = relative(directory, path);
  return part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part);
}

function isModule(directory: string): boolean {
  return ["src/index.ts", "src/cli.ts"].every((entry) =>
    statSync(join(directory, entry), { throwIfNoEntry: false })?.isFile(),
  );
}

function owner(path: string): string | undefined {
  let directory = dirname(path);
  while (isWithin(root, directory)) {
    if (isModule(directory)) return directory;
    if (directory === root) break;
    directory = dirname(directory);
  }
}

function checkDependency(from: string, to: string): void {
  if (isWithin(dependencies, from) || !isWithin(root, from)) return;

  const target = realpathSync(to);
  if (isWithin(dependencies, target)) return;
  const targetOwner = owner(target);
  if (targetOwner && (targetOwner === owner(realpathSync(from)) || target === join(targetOwner, "src", "index.ts")))
    return;

  throw new Error(
    `Private dependency: ${relative(root, from)} imports ${relative(root, target)}. ` +
      "Use the sibling module's src/index.ts.",
  );
}

function moduleFiles(entries: string[]): string[] {
  const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
  if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
  const { options, errors } = ts.convertCompilerOptionsFromJson(config.config.compilerOptions, root);
  if (errors.length) throw new Error(ts.flattenDiagnosticMessageText(errors[0].messageText, "\n"));

  const host = ts.createCompilerHost(options);
  const cache = ts.createModuleResolutionCache(root, host.getCanonicalFileName, options);
  host.resolveModuleNameLiterals = (literals, from, redirected, _, source) =>
    literals.map((literal) => {
      const mode = ts.getModeForUsageLocation(source, literal, options);
      const result = ts.resolveModuleName(literal.text, from, options, host, cache, redirected, mode);
      if (result.resolvedModule) checkDependency(from, result.resolvedModule.resolvedFileName);
      return result;
    });
  const program = ts.createProgram(entries, options, host);
  const files = program
    .getSourceFiles()
    .filter((file) => isWithin(root, file.fileName) && !isWithin(dependencies, file.fileName));
  for (const file of files) {
    if (!isWithin(root, realpathSync(file.fileName))) {
      throw new Error("Module source must stay inside the project.");
    }
    for (const reference of file.referencedFiles) {
      const path = resolve(dirname(file.fileName), reference.fileName);
      if (existsSync(path)) checkDependency(file.fileName, path);
    }
  }
  return files.map((file) => file.fileName);
}

function verify(input: string | undefined): void {
  if (!input || process.argv.length !== 3) throw new Error("Usage: npm run verify -- <directory>");
  const requested = resolve(root, input);
  if (!isWithin(root, requested)) throw new Error("Module directory is outside the project.");
  if (!existsSync(requested)) throw new Error("Unknown module: " + input);
  const module = realpathSync(requested);
  if (!isWithin(root, module)) throw new Error("Module directory is outside the project.");
  if (!isModule(module)) throw new Error("Unknown module: " + input);

  const fixtures = join(module, "fixtures");
  const examples = readdirSync(fixtures, { withFileTypes: true }).filter(
    (entry) => entry.isFile() && /^[a-z][a-z0-9-]*\.json$/.test(entry.name),
  );
  if (examples.length !== 1) {
    throw new Error("Expected one fixtures/<verb>.json example.");
  }
  const example = examples[0].name;
  const tests = ts.sys.readDirectory(join(module, "tests"), [".ts"]).filter((file) => file.endsWith(".test.ts"));
  if (!tests.length) throw new Error("Expected at least one tests/**/*.test.ts file.");

  const entries = [...ts.sys.readDirectory(join(module, "src"), [".ts"]), ...tests];
  const files = moduleFiles(entries);
  const scratch = mkdtempSync(join(tmpdir(), "workspace verify "));
  try {
    for (const file of [...files, join(root, "package.json"), join(root, "tsconfig.json")]) {
      const destination = join(scratch, relative(root, file));
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(file, destination);
    }
    const freshModule = join(scratch, relative(root, module));
    const siblingSchemas = [...new Set(files.map((file) => owner(realpathSync(file))))]
      .filter((directory): directory is string => directory !== undefined && directory !== module)
      .map((directory) => join(directory, "fixtures", "schema"))
      .filter(existsSync);
    for (const directory of [fixtures, ...siblingSchemas]) {
      cpSync(directory, join(scratch, relative(root, directory)), {
        recursive: true,
        filter: (path) => {
          if (lstatSync(path).isSymbolicLink()) throw new Error("Fixtures must be self-contained files.");
          return true;
        },
      });
    }
    cpSync(dependencies, join(scratch, "node_modules"), { recursive: true, verbatimSymlinks: true });

    const env = {
      SystemRoot: process.env.SystemRoot,
      HOME: scratch,
      USERPROFILE: scratch,
      TMPDIR: scratch,
      TEMP: scratch,
      TMP: scratch,
    };
    const run = (args: string[], cwd: string, step: string) => {
      const result = spawnSync(process.execPath, args, { cwd, env, stdio: "inherit" });
      if (result.error) throw result.error;
      if (result.status !== 0) {
        throw new Error(`${step} failed (${result.signal ?? "exit " + result.status}).`);
      }
    };

    writeFileSync(
      join(scratch, "tsconfig.verify.json"),
      JSON.stringify({
        extends: "./tsconfig.json",
        include: [],
        files: entries.map((file) => relative(root, file)),
      }),
    );
    run([join(scratch, "node_modules/typescript/lib/tsc.js"), "-p", "tsconfig.verify.json"], scratch, "Type check");
    run(["--test", ...tests.map((file) => join(scratch, relative(root, file)))], freshModule, "Tests");
    run(
      [
        "src/cli.ts",
        example.slice(0, -5),
        "--request",
        join("fixtures", example),
        "--out",
        join(scratch, "example output"),
      ],
      freshModule,
      "CLI example",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

try {
  verify(process.argv[2]);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
