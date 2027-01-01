# Actuarial Knowledge Engine

Use Node.js 26 LTS for development and npm from the repository root. Node.js 24 LTS remains supported. CI tests both versions on Windows and Ubuntu.

```sh
npm ci
npm run check
npm run lint
npm run format:check
npm test
npm run verify -- tools/workspace
```

`check` type-checks the checkout. `test` uses the Node test runner across the checkout. `verify` type-checks and tests one module, then runs its standalone example with an isolated environment. See the [module template](tools/workspace/README.md) and the [runtime decision](docs/adr/0001-runtime.md).

`lint` checks JavaScript and TypeScript with ESLint. Run `npm run lint -- --fix` to apply available fixes. `format:check` checks source formatting with Prettier. Run `npm run format` to apply it. Prettier skips fixtures and the widget entry point because the preview derives its versioned JavaScript asset directly from that source.

An empty GitHub repository needs a default branch before it can accept a pull request. Create `main` with one minimal README commit, then review the workspace and CI files in the first PR against that seed.

Keep real inputs, credentials, transcripts and private reports outside the checkout. Commit only synthetic fixtures or sanitized recordings. Conventional local data, output and secret paths are ignored.
