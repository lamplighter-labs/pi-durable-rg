# @lamplighter-labs/pi-durable-rg

A [Pi Durable](https://www.npmjs.com/package/@earendil-works/pi-durable/v/1.12.0) extension that exposes `ripgrep` as a bounded exact-search tool.

This package targets Pi Durable 1.12.0. It does not claim compatibility with the classic Pi coding-agent harness.

## Origin and license

This project ports and adapts [pi-diet-ripgrep 0.1.5](https://github.com/ProbabilityEngineer/pi-diet-ripgrep/tree/e73f0851e0028a120c15b5d3f5e53c606a1c3d3d) by ProbabilityEngineer. Upstream is published under MIT metadata but includes no `LICENSE` file. The [LICENSE](LICENSE) in this package contains the full MIT text and credits ProbabilityEngineer for the upstream portions and Lamplighter Labs for the changes.

## Requirements

- Node.js 24.22.3 (minimum version `>=24.22.3`)
- Pi Durable 1.12.0, `@earendil-works/pi-schema` 1.12.0, and `@earendil-works/chord` 1.12.0
- `rg` on `PATH`; tested with ripgrep 16.0.0

## Installation

Install the package next to Pi Durable:

```bash
npm install @lamplighter-labs/pi-durable-rg
```

Load the compiled ESM module with `registry.install` before opening a Durable `Harness`:

```typescript
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import rgExtension from "@lamplighter-labs/pi-durable-rg";

const registry = createRegistry();
registry.install(rgExtension);

const harness = await Harness.open(
  new MemoryStorage(),
  {
    models,
    registry,
    env: ({ cwd }) => new NodeExecutionEnv({ cwd: cwd ?? process.cwd() }),
  },
  BACKGROUND_CONTEXT,
);
```

`models` is the host's Pi AI `Models` collection. The extension registers one tool, `rg`. It uses the active Durable environment for both the working directory and process execution.

## Tool

`rg` is for exact text and regular-expression search: literals, logs, configuration keys, TODOs, and message lookup. Text matches do not establish symbol identity, code structure, or behavior.

Parameters:

| Parameter | Default | Meaning |
| --- | --- | --- |
| `query` | required | Pattern to search for |
| `paths` | `["."]` | Files or directories; an empty array also means `["."]` |
| `glob` | none | Include or exclude globs passed to `rg --glob` |
| `caseSensitive` | smart case | Force case-sensitive search; omit or set `false` for ripgrep smart case |
| `word` | `false` | Match whole words with `rg -w` |
| `context` | `0` | Surrounding context lines; integer `>= 0` |
| `maxMatches` | `50` | Preview and metadata match cap; integer `1..200` |
| `hidden` | `false` | Search hidden files and directories with `rg --hidden` |
| `fixedStrings` | `false` | Treat `query` as a literal string with `rg --fixed-strings` |

The extension runs:

```text
rg --no-config --json --color=never --line-number --column
  (--case-sensitive | --smart-case) [-w] [--hidden] [--fixed-strings]
  [-C <context>] [--glob <glob>...] -- <query> <paths...>
```

`--no-config` is always passed, so a host `RIPGREP_CONFIG_PATH` or configuration file does not change results. Arguments after `--` stay literal, including patterns and paths that start with `-`. A path of `-` is rejected instead of reading stdin.

Results contain:

- A preview text block with `path:line:column:text` match lines and `path-line- text` context lines. Preview limits count actual newline-delimited lines, including newline characters in paths or text.
- `details.matches` entries with `path`, `line`, `column`, `text`, and a bounded `context` array of `{ line, text }` lines. Context lines attach to same-file matches within the requested `context` line range, including overlapping match windows.
- `details.matchCount`, which counts every match `rg` reported, plus `omittedMatches`, `metadataOmitted`, `contextOmitted`, `shortenedLines`, `invalidRecords`, and `incomplete`.
- `details.truncated` and `details.truncation` when preview, metadata, or file caps omit content.

Exit code `0` is success, exit code `1` is an empty search, and any other exit code is an error. Malformed JSON records are reported as an error while preserving the readable records. A missing `rg`, a missing environment, or a failed execution returns a clear error result.

## Limits and cancellation

| Limit | Value | Behavior |
| --- | --- | --- |
| JSON record | 1 MiB | Oversized record discards the capture, drains stdout, and returns an explicit limit error with narrowing advice |
| Total stdout | 8 MiB | Oversized stdout discards the capture, drains stdout, and returns an explicit limit error with narrowing advice |
| Preview text | 50 KiB and 2000 lines | Preview stops at the cap and reports the truncation |
| Match and context excerpts | 1024 bytes each | Long lines are shortened around match windows without splitting UTF-8 |
| Match metadata | 20,000 bytes of compact JSON | Excess matches or context lines are omitted from `details.matches` and counted |
| Formatted full output | 8 MiB | Additional formatted records are omitted and counted |
| Stderr diagnostics | 4096 bytes | Excess stderr is truncated without mixing it into stdout parsing |
| Execution timeout | 60 seconds | A timeout returns an error with narrowing advice |

There is no automatic spill. When a search is truncated, the extension saves the formatted text (up to its 8 MiB cap) and the raw `rg` JSON capture (up to the 8 MiB stdout cap) in private temporary files only when the Durable environment is a local POSIX `NodeExecutionEnv` whose temporary directory permissions can be verified (`0700`, with files restricted to `0600`). The paths are returned as `details.fullOutputPath` and `details.rawOutputPath`. These files are temporary, not a durable archive. Other environments fall back without creating or writing temporary files and tell the user to narrow the search.

Aborting the Durable `Context` aborts the `rg` process. If cancellation happens while temporary files are being written, partial files are removed with a fresh, uncancelled cleanup context while cancellation remains a rejected tool execution. Cleanup failures are reported in the output and `details.cleanupError`; temporary files may remain if the environment refuses removal. The tool uses Durable's default interruption semantics; it is not marked `replay: "safe"`.

## Differences from upstream

- Built for Durable `defineExtension`, `defineTool`, and `api.env.exec` instead of the classic Pi `ExtensionAPI`, direct `child_process`, and `tmpdir`.
- Always passes `--no-config`, and never invokes a shell.
- Adds explicit 1 MiB record, 8 MiB stdout, 8 MiB formatted file, 50 KiB preview, and 2000 line bounds; oversized captures are discarded instead of being retained.
- Includes surrounding context in structured match details as well as in preview text, associated by same-file line distance and requested range.
- Saves full captures only when an omission is reported and only when private temporary storage is verified.
- Rejects the stdin path `-`.
- Uses compiled ESM and declarations from `dist/` with Node.js `>=24.22.3`.

## Development

The toolchain is pinned to Node.js 24.22.3 in `mise.toml`. Run the full check from the repository root:

```bash
./check
```

`./check` runs `npm ci`, `npm run build`, and `npm test` through `mise exec`. If mise is unavailable or cannot provide the pinned version, it falls back to a system `node` only when that `node` is exactly `v24.22.3`; otherwise it fails with the required version in the message.

To pack and inspect the distributable files:

```bash
npm pack --dry-run
```

The tarball contains only the compiled module and declarations in `dist/`, `package.json`, `README.md`, and `LICENSE`.

## Releases

Run the Release workflow from `main`. It builds and tests one tarball. The workflow summary lists its version and SHA-256 checksum.

Keep `NPM_RELEASE_ENABLED` unset until the repository is public and the `npm-release` environment requires an independent reviewer. Then set it to `true`. With the switch unset, the workflow can build a tarball but cannot stage it or create a release.

For the first release, select `bootstrap`. After approval to create the public npm package, stage the downloaded tarball once with a local, stage-only npm token. Staging creates a public `0.0.0-stage` placeholder. Revoke the token after the attempt and before approving the staged version on npm.

For later releases, select `stage`. The workflow uses npm trusted publishing to stage the tarball without a stored token. Review and approve it on npm with two-factor authentication. Then approve the `npm-release` deployment for the GitHub release job. That job checks that npm published the same tarball before it creates the tag and release.
