# Workspace module template

From this directory, run the offline example with a fresh output path.

```sh
node src/cli.ts inspect --request fixtures/inspect.json --out ./out/demo
```

The request has a nonblank `workspace` string. A successful run writes `workspace-report.json` under the requested output directory and prints one JSON object with `status` and the report filename. The filename is relative to `--out`. The bootstrap CLI exits 0 on success, 2 for invalid arguments or request data or a used output path, and 1 for unexpected failures. A failed request writes no report. Diagnostics go to stderr. Artifact manifests, run IDs and the policy and dependency exit codes belong to the subsequent command contract.

Import `inspect` and its `InspectRequest` and `WorkspaceReport` types from `src/index.ts`. The public function takes a typed request and returns a report without reading or writing files. The CLI validates JSON and owns file I/O. Consumers can call the public function in-process or invoke the CLI in a separate process.

## Add a module

- Create a directory with `src/index.ts`, `src/cli.ts`, `README.md`, `fixtures/` and `tests/`. Use strict TypeScript ESM, explicit `.ts` extensions for local imports, and `import type` for type-only imports.
- Put the one successful example at `fixtures/<verb>.json` using a lowercase verb, with hyphens allowed. The verifier derives the command verb from this filename. Keep additional examples and negative fixtures in subdirectories such as `fixtures/invalid/`. Keep fixtures self-contained and free of credentials.
- Put built-in Node test runner tests in `tests/` with filenames ending in `.test.ts`. When a test needs a fixture, use a path within its module and write test output to a temporary directory.
- Put private implementation files in your module. Other modules can import your `src/index.ts` only. Use ordinary TypeScript imports so the verifier can check resolved dependencies, including dependencies reached through a public entry point. CLI files, fixtures, tests and implementation files are private to sibling modules.
- Run `npm run verify -- <directory>` from the repository root. No registration or change to root scripts is required.

The verifier copies the selected module's source, tests and fixtures, the local TypeScript files its program resolves, the root package and compiler settings, and installed dependencies to a new temporary directory. It runs the compiler from the temporary project root and the tests and CLI from the module's directory inside that copy. Child processes receive system and temporary-directory settings from an allowlist, with home paths pointed at the temporary directory. The example output stays in that directory and is removed with the copy. Use the standalone command to retain a report. Verification exits 1 if validation or a child command fails.
