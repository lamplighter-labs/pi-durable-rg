import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import {
  ExecutionError,
  FileError,
  err,
  ok,
  type Result,
  type ShellExecResult,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import {
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_LINES,
  MAX_RECORD_BYTES,
  MAX_STDERR_BYTES,
  type RgDetails,
} from "../src/results.js";
import {
  FakeExecutionEnv,
  beginRecord,
  callRg,
  contextRecord,
  emitText,
  endRecord,
  matchRecord,
  outputText,
  summaryRecord,
  withTempDir,
  writeFixture,
} from "./helpers.js";

const MANY_LINES = Array.from({ length: 60 }, (_, index) => `needle ${index} ${"z".repeat(700)}`).join("\n") + "\n";
const PREVIEW_LINES =
  Array.from({ length: 300 }, (_, index) => {
    const lines = [`needle ${index}`];
    for (let extra = 0; extra < 10; extra += 1) lines.push(`ctx ${index} ${extra}`);
    return lines.join("\n");
  }).join("\n") + "\n";
const LONG_LINE = `${"x".repeat(600)} needle ${"é".repeat(300)}`;

async function createFixture(directory: string): Promise<void> {
  await writeFixture(directory, {
    ".git/HEAD": "ref: refs/heads/main\n",
    ".gitignore": "ignored/\n",
    ".hidden.txt": "foo hidden\n",
    "ignored/secret.txt": "foo ignored\n",
    "src/a.ts": [
      'const alpha = "foo bar";',
      "// TODO: fix",
      "const FOO = 1;",
      "const foobar = 1;",
      'const regex = "a+b";',
    ].join("\n") + "\n",
    "src/b.ts": "nothing\nfoo foo\n",
    "notes.txt": "foo\n",
    "skip.txt": "foo skip\n",
    "-dash.txt": "foo dashfile\n",
    "sub/-dash.txt": "foo dash-path\n",
    "unicode.txt": "é foo\n",
    "context.txt": "before\nTODO target\nafter\n",
    "todo.txt": "TODO upper\ntodo lower\n",
    "literal.txt": "aaab\na+b literal\nfoo.bar\n",
    "dash.txt": "-needle value\n",
    "word.txt": "foo\nfoobar\nfoo_bar\n",
    "long.txt": `${LONG_LINE}\n`,
    "many.txt": MANY_LINES,
    "preview.txt": PREVIEW_LINES,
  });
}

async function removeSavedFiles(details: RgDetails): Promise<void> {
  if (details.fullOutputPath !== undefined) {
    await rm(dirname(details.fullOutputPath), { recursive: true, force: true });
  }
}

test("missing environment and stdin path return explicit errors", async () => {
  const missing = await callRg({ query: "foo" }, undefined);
  assert.equal(missing.isError, true);
  assert.match(outputText(missing), /api\.env/);
  assert.equal(missing.details.errorCode, "no_environment");

  await withTempDir("pi-durable-rg-stdin-", async (directory) => {
    await writeFixture(directory, { "a.txt": "foo\n" });
    const env = new NodeExecutionEnv({ cwd: directory });
    const stdin = await callRg({ query: "foo", paths: ["-"] }, env);
    assert.equal(stdin.isError, true);
    assert.match(outputText(stdin), /stdin/);
    assert.equal(stdin.details.errorCode, "invalid_arguments");
    assert.equal(stdin.details.searchedPaths[0], "-");
  });
});

test("default search uses smart case, respects ignore rules, and skips hidden files", async () => {
  await withTempDir("pi-durable-rg-default-", async (directory) => {
    await createFixture(directory);
    const env = new NodeExecutionEnv({ cwd: directory });
    const result = await callRg({ query: "foo" }, env);
    assert.equal(result.isError, false);
    assert.equal(result.details.truncated, false);
    assert.equal(result.details.matchCount, 13);
    const paths = result.details.matches.map((match) => match.path);
    assert.ok(paths.some((path) => path.endsWith("src/a.ts")));
    assert.ok(paths.some((path) => path.endsWith("src/b.ts")));
    assert.ok(!paths.some((path) => path.includes(".hidden.txt")));
    assert.ok(!paths.some((path) => path.includes("ignored")));
    assert.equal(paths.filter((path) => path.endsWith("word.txt")).length, 3);
    assert.ok(outputText(result).includes("const FOO = 1;"));
  });
});

test("hidden includes dotfiles without unignoring gitignored files", async () => {
  await withTempDir("pi-durable-rg-hidden-", async (directory) => {
    await createFixture(directory);
    const env = new NodeExecutionEnv({ cwd: directory });
    const result = await callRg({ query: "foo", hidden: true }, env);
    assert.equal(result.details.matchCount, 14);
    const paths = result.details.matches.map((match) => match.path);
    assert.ok(paths.some((path) => path.endsWith(".hidden.txt")));
    assert.ok(!paths.some((path) => path.includes("ignored")));
  });
});

test("caseSensitive, fixedStrings, word, and glob options select the intended files", async () => {
  await withTempDir("pi-durable-rg-options-", async (directory) => {
    await createFixture(directory);
    const env = new NodeExecutionEnv({ cwd: directory });

    const smart = await callRg({ query: "todo", paths: ["todo.txt", "context.txt", "src/a.ts"] }, env);
    assert.equal(smart.details.matchCount, 4);
    const sensitive = await callRg(
      { query: "todo", paths: ["todo.txt", "context.txt", "src/a.ts"], caseSensitive: true },
      env,
    );
    assert.equal(sensitive.details.matchCount, 1);
    assert.equal(sensitive.details.matches[0]?.line, 2);

    const regex = await callRg({ query: "a+b", paths: ["literal.txt"] }, env);
    assert.equal(regex.details.matchCount, 1);
    assert.equal(regex.details.matches[0]?.line, 1);
    const fixed = await callRg({ query: "a+b", paths: ["literal.txt"], fixedStrings: true }, env);
    assert.equal(fixed.details.matchCount, 1);
    assert.equal(fixed.details.matches[0]?.line, 2);
    assert.equal(fixed.details.matches[0]?.text, "a+b literal");

    const words = await callRg({ query: "foo", paths: ["word.txt"], word: true }, env);
    assert.equal(words.details.matchCount, 1);
    assert.equal(words.details.matches[0]?.line, 1);

    const globbed = await callRg({ query: "foo", glob: ["*.txt", "!skip.txt"] }, env);
    const globPaths = globbed.details.matches.map((match) => match.path);
    assert.ok(globPaths.some((path) => path.endsWith("notes.txt")));
    assert.ok(!globPaths.some((path) => path.endsWith("skip.txt")));
    assert.ok(!globPaths.some((path) => path.endsWith("src/a.ts")));
  });
});

test("context, coordinates, and leading-dash literals work with -- protection", async () => {
  await withTempDir("pi-durable-rg-context-", async (directory) => {
    await createFixture(directory);
    const env = new NodeExecutionEnv({ cwd: directory });

    const context = await callRg({ query: "TODO", paths: ["context.txt"], context: 1 }, env);
    assert.equal(context.details.matchCount, 1);
    const match = context.details.matches[0];
    assert.ok(match);
    assert.equal(match.line, 2);
    assert.equal(match.column, 1);
    assert.equal(match.text, "TODO target");
    assert.deepEqual(match.context, [
      { line: 1, text: "before" },
      { line: 3, text: "after" },
    ]);
    assert.equal(outputText(context), "context.txt-1- before\ncontext.txt:2:1:TODO target\ncontext.txt-3- after");

    const unicode = await callRg({ query: "foo", paths: ["unicode.txt"] }, env);
    assert.equal(unicode.details.matches[0]?.line, 1);
    assert.equal(unicode.details.matches[0]?.column, 4);

    const dashQuery = await callRg({ query: "-needle", paths: ["dash.txt"], fixedStrings: true }, env);
    assert.equal(dashQuery.details.matchCount, 1);
    assert.equal(dashQuery.details.matches[0]?.text, "-needle value");

    const dashPath = await callRg({ query: "foo", paths: ["-dash.txt"] }, env);
    assert.equal(dashPath.details.matchCount, 1);
    assert.ok(dashPath.details.matches[0]?.path.endsWith("-dash.txt"));
  });
});

test("hostile RIPGREP_CONFIG_PATH cannot alter search behavior", async () => {
  await withTempDir("pi-durable-rg-config-", async (directory) => {
    await writeFixture(directory, {
      "target.txt": "regex needle\n",
      "rg.conf": "--glob=!target.txt\n--fixed-strings\n",
    });
    const env = new NodeExecutionEnv({
      cwd: directory,
      shellEnv: { ...process.env, RIPGREP_CONFIG_PATH: join(directory, "rg.conf") },
    });
    const result = await callRg({ query: "needle.*" }, env);
    assert.equal(result.isError, false);
    assert.equal(result.details.matchCount, 1);
    assert.ok(result.details.matches[0]?.path.endsWith("target.txt"));
  });
});

test("maxMatches caps selected matches, saves full files, and reports omissions", async () => {
  await withTempDir("pi-durable-rg-spill-", async (directory) => {
    await createFixture(directory);
    const env = new NodeExecutionEnv({ cwd: directory });
    const result = await callRg({ query: "needle", paths: ["many.txt"], maxMatches: 5 }, env);
    try {
      assert.equal(result.isError, false);
      assert.equal(result.details.matchCount, 60);
      assert.equal(result.details.matches.length, 5);
      assert.equal(result.details.omittedMatches, 55);
      assert.equal(result.details.truncated, true);
      assert.match(outputText(result), /55 matches omitted by maxMatches cap/);
      const fullPath = result.details.fullOutputPath;
      const rawPath = result.details.rawOutputPath;
      assert.ok(fullPath);
      assert.ok(rawPath);
      assert.equal(dirname(fullPath), dirname(rawPath));
      assert.ok(existsSync(fullPath));
      assert.ok(existsSync(rawPath));
      if (process.platform !== "win32") {
        assert.equal((await stat(dirname(fullPath))).mode & 0o777, 0o700);
        assert.equal((await stat(fullPath)).mode & 0o777, 0o600);
        assert.equal((await stat(rawPath)).mode & 0o777, 0o600);
      }
      const full = await readFile(fullPath, "utf8");
      assert.equal(full.split("\n").length, 60);
      assert.ok(full.includes("needle 59"));
      const raw = await readFile(rawPath, "utf8");
      assert.equal(raw.split("\n").filter((line) => line.includes('"type":"match"')).length, 60);
      assert.match(outputText(result), /Temporary files; not a durable archive/);
    } finally {
      await removeSavedFiles(result.details);
    }
  });
});

test("metadata budget omits excess matches and context while keeping compact JSON bounded", async () => {
  await withTempDir("pi-durable-rg-metadata-", async (directory) => {
    await createFixture(directory);
    const env = new NodeExecutionEnv({ cwd: directory });
    const result = await callRg({ query: "needle", paths: ["many.txt"], maxMatches: 50 }, env);
    try {
      assert.equal(result.details.matchCount, 60);
      assert.equal(result.details.omittedMatches, 10);
      assert.ok(result.details.metadataOmitted > 0);
      assert.ok(result.details.matches.length < 50);
      assert.ok(Buffer.byteLength(JSON.stringify(result.details.matches)) <= 20_000);
      assert.match(outputText(result), /omitted from metadata/);
      assert.ok(result.details.fullOutputPath);
    } finally {
      await removeSavedFiles(result.details);
    }
  });
});

test("preview stops at 2000 lines and reports truncation", async () => {
  await withTempDir("pi-durable-rg-preview-", async (directory) => {
    await createFixture(directory);
    const env = new NodeExecutionEnv({ cwd: directory });
    const result = await callRg(
      { query: "needle", paths: ["preview.txt"], context: 10, maxMatches: 200 },
      env,
    );
    try {
      assert.equal(result.details.truncation?.previewTruncated, true);
      assert.equal(result.details.truncation?.maxPreviewLines, MAX_PREVIEW_LINES);
      assert.equal(result.details.truncation?.maxPreviewBytes, MAX_PREVIEW_BYTES);
      assert.ok((result.details.truncation?.previewLines ?? 0) <= MAX_PREVIEW_LINES);
      const text = outputText(result);
      assert.match(text, /output truncated: preview kept/);
      assert.ok(Buffer.byteLength(text.split("\n\n[")[0] ?? "") <= MAX_PREVIEW_BYTES);
      assert.ok(result.details.fullOutputPath);
    } finally {
      await removeSavedFiles(result.details);
    }
  });
});

test("long lines are excerpted around match windows without splitting UTF-8", async () => {
  await withTempDir("pi-durable-rg-long-", async (directory) => {
    await createFixture(directory);
    const env = new NodeExecutionEnv({ cwd: directory });
    const result = await callRg({ query: "needle", paths: ["long.txt"] }, env);
    try {
      const match = result.details.matches[0];
      assert.ok(match);
      assert.ok(Buffer.byteLength(match.text) <= 1024);
      assert.match(match.text, /needle/);
      assert.match(match.text, /\[match byte column 602\]/);
      assert.doesNotMatch(match.text, /\uFFFD/);
      assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(match.text)), match.text);
      assert.ok(result.details.shortenedLines >= 1);
      assert.equal(result.details.truncated, true);
      assert.match(outputText(result), /long lines shortened/);
      const fullPath = result.details.fullOutputPath;
      assert.ok(fullPath);
      const full = await readFile(fullPath, "utf8");
      assert.ok(full.includes(LONG_LINE));
      assert.ok(Buffer.byteLength(full) > 1024);
    } finally {
      await removeSavedFiles(result.details);
    }
  });
});

test("missing rg and invalid regex return clear errors", async () => {
  await withTempDir("pi-durable-rg-errors-", async (directory) => {
    await writeFixture(directory, { "a.txt": "foo\n" });

    const missingEnv = new NodeExecutionEnv({
      cwd: directory,
      shellEnv: { PATH: join(directory, "empty-bin") },
    });
    const missing = await callRg({ query: "foo" }, missingEnv);
    assert.equal(missing.isError, true);
    assert.equal(missing.details.errorCode, "missing_rg");
    assert.match(outputText(missing), /Failed to start rg/);
    assert.match(outputText(missing), /ripgrep 16\.0\.0/);
    assert.match(outputText(missing), /working directory exists/);

    const env = new NodeExecutionEnv({ cwd: directory });
    const invalid = await callRg({ query: "[" }, env);
    assert.equal(invalid.isError, true);
    assert.equal(invalid.details.errorCode, "exit_code");
    assert.equal(invalid.details.exitCode, 2);
    assert.match(outputText(invalid), /regex/i);
    assert.ok((invalid.details.stderr ?? "").length > 0);
    assert.equal(invalid.details.truncated, false);
  });
});

test("timeout, argument metadata, cancellation, and stderr bounds are enforced", async () => {
  await withTempDir("pi-durable-rg-fake-", async (directory) => {
    await writeFixture(directory, { "a.txt": "foo\n" });
    const timeoutEnv = new FakeExecutionEnv(directory, () => err(new ExecutionError("timeout", "timed out")));
    const timeout = await callRg({ query: "foo" }, timeoutEnv);
    assert.equal(timeout.isError, true);
    assert.equal(timeout.details.errorCode, "timeout");
    assert.match(outputText(timeout), /60 seconds/);
    const call = timeoutEnv.execCalls[0];
    assert.ok(call);
    assert.deepEqual(call.argv, [
      "rg",
      "--no-config",
      "--json",
      "--color=never",
      "--line-number",
      "--column",
      "--smart-case",
      "--",
      "foo",
      ".",
    ]);
    assert.equal(call.options?.cwd, directory);
    assert.equal(call.options?.timeout, 60);
    assert.equal(call.options?.spill, undefined);

    const alreadyCancelled = withCancel(BACKGROUND_CONTEXT);
    alreadyCancelled.cancel(new ExecutionError("aborted", "already cancelled"));
    await assert.rejects(
      callRg({ query: "foo" }, timeoutEnv, alreadyCancelled.context),
      (error: unknown) => error instanceof ExecutionError && error.code === "aborted",
    );
    assert.equal(timeoutEnv.execCalls.length, 1);

    const stderrEnv = new FakeExecutionEnv(directory, (_command, options, context) => {
      emitText(options, context, "e".repeat(MAX_STDERR_BYTES + 1000), "stderr");
      return ok({ exitCode: 2 });
    });
    const stderr = await callRg({ query: "foo" }, stderrEnv);
    assert.equal(stderr.isError, true);
    assert.equal(stderr.details.errorCode, "exit_code");
    assert.equal(stderr.details.stderrTruncated, true);
    assert.equal(Buffer.byteLength(stderr.details.stderr ?? ""), MAX_STDERR_BYTES);
    assert.match(outputText(stderr), /stderr truncated at 4096 bytes/);

    const cancelEnv = new FakeExecutionEnv(directory, (_command, _options, context) => {
      const deferred = Promise.withResolvers<Result<ShellExecResult, ExecutionError>>();
      const signal = context.abortSignal;
      if (signal === undefined || signal.aborted) {
        deferred.resolve(err(new ExecutionError("aborted", "aborted")));
        return deferred.promise;
      }
      signal.addEventListener("abort", () => deferred.resolve(err(new ExecutionError("aborted", "aborted"))), {
        once: true,
      });
      return deferred.promise;
    });
    const { context: cancelContext, cancel } = withCancel(BACKGROUND_CONTEXT);
    const pending = callRg({ query: "foo" }, cancelEnv, cancelContext);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(cancelEnv.execCalls.length, 1);
    assert.equal(cancelEnv.execCalls[0]?.context.abortSignal?.aborted, false);
    cancel(new ExecutionError("aborted", "test abort"));
    await assert.rejects(pending, (error: unknown) => error instanceof ExecutionError && error.code === "aborted");
    assert.equal(cancelEnv.tempDirs.length, 0);
  });
});

test("capture limits discard oversized stdout and never create temporary files", async () => {
  await withTempDir("pi-durable-rg-limits-", async (directory) => {
    await writeFixture(directory, { "a.txt": "foo\n" });

    const recordEnv = new FakeExecutionEnv(directory, (_command, options, context) => {
      emitText(options, context, `{"type":"match","data":{"lines":{"text":"${"x".repeat(MAX_RECORD_BYTES + 10)}"`);
      emitText(options, context, "more output after limit\n");
      return ok({ exitCode: 0 });
    });
    const record = await callRg({ query: "foo" }, recordEnv);
    assert.equal(record.isError, true);
    assert.equal(record.details.errorCode, "capture_limit");
    assert.equal(record.details.limit?.kind, "record");
    assert.equal(record.details.truncated, true);
    assert.equal(record.details.matches.length, 0);
    assert.match(outputText(record), /1 MiB per-JSON-record/);
    assert.match(outputText(record), /Narrow the search/);
    assert.equal(recordEnv.tempDirs.length, 0);
    assert.equal(record.details.fullOutputPath, undefined);

    const recordLine = `${matchRecord({ text: `needle ${"x".repeat(MAX_RECORD_BYTES - 300)}` })}\n`;
    const stdoutEnv = new FakeExecutionEnv(directory, (_command, options, context) => {
      for (let index = 0; index < 9; index += 1) emitText(options, context, recordLine);
      emitText(options, context, "drained after limit\n");
      return ok({ exitCode: 0 });
    });
    const stdout = await callRg({ query: "foo" }, stdoutEnv);
    assert.equal(stdout.isError, true);
    assert.equal(stdout.details.errorCode, "capture_limit");
    assert.equal(stdout.details.limit?.kind, "stdout");
    assert.match(outputText(stdout), /8 MiB total stdout/);
    assert.equal(stdoutEnv.tempDirs.length, 0);
    assert.equal(stdout.details.fullOutputPath, undefined);
  });
});

test("malformed records are reported and temporary storage failure falls back to narrowing advice", async () => {
  await withTempDir("pi-durable-rg-malformed-", async (directory) => {
    await writeFixture(directory, { "a.txt": "foo\n" });
    const source = `${matchRecord({ text: "needle ok" })}\n{not json}\n${JSON.stringify({ type: "match", data: {} })}\n`;

    const savedEnv = new FakeExecutionEnv(directory, (_command, options, context) => {
      emitText(options, context, source);
      return ok({ exitCode: 0 });
    });
    const saved = await callRg({ query: "needle" }, savedEnv);
    try {
      assert.equal(saved.isError, true);
      assert.equal(saved.details.invalidRecords, 2);
      assert.equal(saved.details.incomplete, true);
      assert.equal(saved.details.truncated, true);
      assert.equal(saved.details.matchCount, 1);
      assert.match(outputText(saved), /2 invalid JSON records/);
      assert.match(outputText(saved), /needle ok/);
      assert.ok(saved.details.fullOutputPath);
      assert.ok(saved.details.rawOutputPath);
      assert.equal(await readFile(saved.details.rawOutputPath, "utf8"), source);
      assert.equal(await readFile(saved.details.fullOutputPath, "utf8"), "a.txt:1:1:needle ok");
    } finally {
      await removeSavedFiles(saved.details);
    }

    const unsupportedEnv = new FakeExecutionEnv(directory, (_command, options, context) => {
      emitText(options, context, source);
      return ok({ exitCode: 0 });
    });
    unsupportedEnv.tempStorageError = new FileError("not_supported", "temporary storage unavailable");
    const unsupported = await callRg({ query: "needle" }, unsupportedEnv);
    assert.equal(unsupported.isError, true);
    assert.equal(unsupported.details.fullOutputPath, undefined);
    assert.equal(unsupported.details.rawOutputPath, undefined);
    assert.match(outputText(unsupported), /Temporary files are unavailable/);
    assert.match(outputText(unsupported), /narrow the search/i);
    assert.equal(unsupportedEnv.tempDirs.length, 0);
  });
});

test("cancellation during saved-file writes removes partial files with a fresh context", async () => {
  await withTempDir("pi-durable-rg-cancel-write-", async (directory) => {
    await writeFixture(directory, { "a.txt": "needle one\nneedle two\n" });
    const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
    const env = new FakeExecutionEnv(directory, (_command, options, writableContext) => {
      emitText(options, writableContext, [
        beginRecord("a.txt"),
        matchRecord({ path: "a.txt", lineNumber: 1, text: "needle one" }),
        matchRecord({ path: "a.txt", lineNumber: 2, text: "needle two" }),
        endRecord("a.txt"),
        summaryRecord(),
      ].join("\n") + "\n");
      return ok({ exitCode: 0 });
    });
    env.onWrite = (_path, writeContext) => {
      if (writeContext.abortSignal?.aborted === false) {
        cancel(new ExecutionError("aborted", "cancel during temp writes"));
      }
    };

    await assert.rejects(
      callRg({ query: "needle", paths: ["a.txt"], maxMatches: 1 }, env, context),
      (error: unknown) => error instanceof ExecutionError && error.code === "aborted",
    );
    assert.equal(env.tempDirs.length, 1);
    assert.equal(existsSync(env.tempDirs[0]!), false);
    assert.equal(env.removeContexts.length, 1);
    assert.equal(env.removeContexts[0]?.abortSignal, undefined);
  });
});

test("empty result and empty paths are successful searches", async () => {
  await withTempDir("pi-durable-rg-empty-", async (directory) => {
    await writeFixture(directory, { "a.txt": "foo\n" });
    const env = new NodeExecutionEnv({ cwd: directory });
    const none = await callRg({ query: "NO_SUCH_TEXT" }, env);
    assert.equal(none.isError, false);
    assert.equal(none.details.matchCount, 0);
    assert.equal(none.details.truncated, false);
    assert.equal(outputText(none), "No matches found");

    const emptyPaths = await callRg({ query: "foo", paths: [] }, env);
    assert.equal(emptyPaths.isError, false);
    assert.equal(emptyPaths.details.matchCount, 1);
    assert.deepEqual(emptyPaths.details.searchedPaths, ["."]);
  });
});

test("long query and path metadata are bounded and reported as shortened", async () => {
  await withTempDir("pi-durable-rg-metadata-bounds-", async (directory) => {
    await writeFixture(directory, { "a.txt": "foo\n" });
    const env = new FakeExecutionEnv(directory, () => ok({ exitCode: 1 }));
    env.tempStorageError = new FileError("not_supported", "temporary storage unavailable");
    const longQuery = "q".repeat(600);
    const longPaths = Array.from({ length: 21 }, (_, index) => `${"p".repeat(300)}-${index}`);
    const result = await callRg({ query: longQuery, paths: longPaths }, env);
    try {
      assert.equal(result.isError, false);
      assert.equal(result.details.query.length, 512);
      assert.equal(result.details.searchedPaths.length, 20);
      assert.ok(result.details.searchedPaths.every((path) => path.length === 256));
      assert.equal(result.details.truncated, true);
      assert.match(outputText(result), /query\/path metadata shortened/);
      assert.equal(result.details.fullOutputPath, undefined);
      assert.match(outputText(result), /Temporary files are unavailable/);
    } finally {
      await removeSavedFiles(result.details);
    }
  });
});

test("same-file context stays with the correct match for separated windows", async () => {
  await withTempDir("pi-durable-rg-separated-context-", async (directory) => {
    const separated = Array.from({ length: 25 }, (_, index) => `filler ${index + 1}`).join("\n") + "\n";
    const separatedLines = separated.split("\n");
    separatedLines[1] = "needle two";
    separatedLines[19] = "needle twenty";
    const overlap = Array.from({ length: 12 }, (_, index) => `filler ${index + 1}`).join("\n") + "\n";
    const overlapLines = overlap.split("\n");
    overlapLines[4] = "needle five";
    overlapLines[6] = "needle seven";
    await writeFixture(directory, {
      "separated.txt": separatedLines.join("\n"),
      "overlap.txt": overlapLines.join("\n"),
    });
    const env = new NodeExecutionEnv({ cwd: directory });

    const separatedResult = await callRg(
      { query: "needle", paths: ["separated.txt"], context: 2 },
      env,
    );
    assert.deepEqual(
      separatedResult.details.matches.map((match) => match.line),
      [2, 20],
    );
    assert.deepEqual(
      separatedResult.details.matches.map((match) => ({
        line: match.line,
        context: match.context.map((entry) => entry.line),
      })),
      [
        { line: 2, context: [1, 3, 4] },
        { line: 20, context: [18, 19, 21, 22] },
      ],
    );

    const overlapResult = await callRg(
      { query: "needle", paths: ["overlap.txt"], context: 2 },
      env,
    );
    assert.deepEqual(
      overlapResult.details.matches.map((match) => ({
        line: match.line,
        context: match.context.map((entry) => entry.line),
      })),
      [
        { line: 5, context: [3, 4, 6] },
        { line: 7, context: [6, 8, 9] },
      ],
    );
  });
});

test("repeated input paths keep begin and end visits isolated", async () => {
  await withTempDir("pi-durable-rg-repeated-path-", async (directory) => {
    await writeFixture(directory, { "visit.txt": "before\nneedle one\nafter\n" });
    const env = new NodeExecutionEnv({ cwd: directory });
    const result = await callRg(
      { query: "needle", paths: ["visit.txt", "visit.txt"], context: 1 },
      env,
    );
    assert.equal(result.details.matchCount, 2);
    assert.equal(result.details.contextOmitted, 0);
    assert.equal(result.details.omittedMatches, 0);
    assert.deepEqual(
      result.details.matches.map((match) => ({
        line: match.line,
        context: match.context.map((entry) => ({ line: entry.line, text: entry.text })),
      })),
      [
        {
          line: 2,
          context: [
            { line: 1, text: "before" },
            { line: 3, text: "after" },
          ],
        },
        {
          line: 2,
          context: [
            { line: 1, text: "before" },
            { line: 3, text: "after" },
          ],
        },
      ],
    );
  });
});

test("context omission counts are exact for leading, trailing, and mixed windows", async () => {
  await withTempDir("pi-durable-rg-exact-context-", async (directory) => {
    const makeFile = (lineCount: number, matchLine: number) =>
      Array.from({ length: lineCount }, (_, index) =>
        index + 1 === matchLine ? "needle" : `plain line ${index + 1}`,
      ).join("\n") + "\n";
    await writeFixture(directory, {
      "leading.txt": makeFile(1001, 1001),
      "trailing.txt": makeFile(1001, 1),
      "mixed.txt": makeFile(1201, 601),
    });
    const env = new NodeExecutionEnv({ cwd: directory });
    const cases = [
      { path: "leading.txt", eligibleContextLines: 1000 },
      { path: "trailing.txt", eligibleContextLines: 1000 },
      { path: "mixed.txt", eligibleContextLines: 1200 },
    ];
    for (const item of cases) {
      const result = await callRg(
        { query: "needle", paths: [item.path], context: 1000, maxMatches: 50 },
        env,
      );
      try {
        assert.equal(result.details.matchCount, 1);
        assert.equal(result.details.omittedMatches, 0);
        const match = result.details.matches[0];
        assert.ok(match);
        assert.ok(match.context.length > 0);
        assert.ok(match.context.length < item.eligibleContextLines);
        assert.equal(result.details.contextOmitted, item.eligibleContextLines - match.context.length);
      } finally {
        await removeSavedFiles(result.details);
      }
    }
  });
});

test("newline filenames enforce and report the actual preview line limit", async () => {
  await withTempDir("pi-durable-rg-newline-preview-", async (directory) => {
    const files: Record<string, string> = {};
    for (let index = 0; index < 25; index += 1) {
      files[`newlines/${"a\n".repeat(100)}${index}.txt`] = "needle\n";
    }
    await writeFixture(directory, files);
    const env = new NodeExecutionEnv({ cwd: directory });
    const result = await callRg(
      { query: "needle", paths: ["newlines"], maxMatches: 50 },
      env,
    );
    try {
      assert.equal(result.details.truncation?.previewTruncated, true);
      const previewLines = result.details.truncation?.previewLines;
      assert.ok(previewLines !== undefined && previewLines > 0 && previewLines <= MAX_PREVIEW_LINES);
      assert.ok(previewLines < MAX_PREVIEW_LINES);
      const text = outputText(result);
      const marker = text.lastIndexOf("\n\n[");
      assert.ok(marker > 0);
      const preview = text.slice(0, marker);
      assert.equal(preview.split("\n").length, previewLines);
      assert.ok(preview.split("\n").length <= MAX_PREVIEW_LINES);
      assert.match(text, new RegExp(`preview kept ${previewLines} lines and \\d+ bytes`));
      assert.ok(result.details.fullOutputPath);
    } finally {
      await removeSavedFiles(result.details);
    }
  });
});

test("unknown environments without verified private storage fall back without writing", async () => {
  await withTempDir("pi-durable-rg-unknown-env-", async (directory) => {
    let createCalls = 0;
    let writeCalls = 0;
    let removeCalls = 0;
    const source = [
      beginRecord("a.txt"),
      matchRecord({ path: "a.txt", lineNumber: 1, text: "needle one" }),
      matchRecord({ path: "a.txt", lineNumber: 2, text: "needle two" }),
      endRecord("a.txt"),
      summaryRecord(),
    ].join("\n") + "\n";
    const unknownEnv = {
      cwd: directory,
      async exec(
        _command: string | readonly string[],
        options: Parameters<typeof emitText>[0],
        context: Parameters<typeof emitText>[1],
      ) {
        emitText(options, context, source);
        return ok({ exitCode: 0 });
      },
      async createTempDir() {
        createCalls += 1;
        return ok(join(directory, "unverified-temp"));
      },
      async joinPath() {
        return ok(join(directory, "unverified-file"));
      },
      async writeFile() {
        writeCalls += 1;
        return ok(undefined);
      },
      async remove() {
        removeCalls += 1;
        return ok(undefined);
      },
    } as unknown as NodeExecutionEnv;
    const result = await callRg({ query: "needle", maxMatches: 1 }, unknownEnv);
    assert.equal(result.isError, false);
    assert.equal(createCalls, 0);
    assert.equal(writeCalls, 0);
    assert.equal(removeCalls, 0);
    assert.equal(result.details.fullOutputPath, undefined);
    assert.match(outputText(result), /Temporary files are unavailable/);
    assert.match(outputText(result), /narrow the search/i);
  });
});

test("second-write failure removes partial files and reports cleanup failures", async () => {
  await withTempDir("pi-durable-rg-cleanup-", async (directory) => {
    const source = [
      beginRecord("a.txt"),
      matchRecord({ path: "a.txt", lineNumber: 1, text: "needle one" }),
      matchRecord({ path: "a.txt", lineNumber: 2, text: "needle two" }),
      endRecord("a.txt"),
      summaryRecord(),
    ].join("\n") + "\n";
    const makeEnv = (onSecondWrite: (env: FakeExecutionEnv) => void) => {
      const env = new FakeExecutionEnv(directory, (_command, options, context) => {
        emitText(options, context, source);
        return ok({ exitCode: 0 });
      });
      let writes = 0;
      env.onWrite = () => {
        writes += 1;
        if (writes === 2) onSecondWrite(env);
      };
      return env;
    };

    const removedEnv = makeEnv(() => {
      throw new FileError("unknown", "second write failed");
    });
    const removed = await callRg({ query: "needle", maxMatches: 1 }, removedEnv);
    assert.equal(removed.details.fullOutputPath, undefined);
    assert.equal(removed.details.cleanupError, undefined);
    assert.equal(removed.isError, false);
    assert.match(outputText(removed), /Temporary files could not be saved/);
    assert.equal(removedEnv.removeContexts.length, 1);
    assert.equal(removedEnv.removeContexts[0]?.abortSignal, undefined);
    assert.equal(removedEnv.tempDirs.length, 1);
    assert.equal(existsSync(removedEnv.tempDirs[0]!), false);

    const failedResultEnv = makeEnv((env) => {
      env.removeError = new FileError("unknown", "remove refused");
      throw new FileError("unknown", "second write failed");
    });
    const failedResult = await callRg({ query: "needle", maxMatches: 1 }, failedResultEnv);
    try {
      assert.equal(failedResult.details.fullOutputPath, undefined);
      assert.equal(failedResult.isError, true);
      assert.equal(failedResult.details.errorCode, "temp_cleanup_failed");
      assert.ok(failedResult.details.cleanupError?.includes(failedResultEnv.tempDirs[0]!));
      assert.match(failedResult.details.cleanupError ?? "", /remove refused/);
      assert.match(outputText(failedResult), /Temporary file cleanup failed/);
      assert.equal(failedResultEnv.removeContexts[0]?.abortSignal, undefined);
      assert.equal(existsSync(failedResultEnv.tempDirs[0]!), true);
    } finally {
      if (failedResultEnv.tempDirs[0] !== undefined) {
        await rm(failedResultEnv.tempDirs[0], { recursive: true, force: true });
      }
    }

    const rejectedRemoveEnv = makeEnv((env) => {
      env.onRemove = () => {
        throw new Error("remove rejected");
      };
      throw new FileError("unknown", "second write failed");
    });
    const rejectedRemove = await callRg({ query: "needle", maxMatches: 1 }, rejectedRemoveEnv);
    try {
      assert.equal(rejectedRemove.isError, true);
      assert.equal(rejectedRemove.details.errorCode, "temp_cleanup_failed");
      assert.ok(rejectedRemove.details.cleanupError?.includes(rejectedRemoveEnv.tempDirs[0]!));
      assert.match(rejectedRemove.details.cleanupError ?? "", /remove rejected/);
      assert.match(outputText(rejectedRemove), /Temporary file cleanup failed/);
      assert.equal(rejectedRemoveEnv.removeContexts[0]?.abortSignal, undefined);
      assert.equal(existsSync(rejectedRemoveEnv.tempDirs[0]!), true);
    } finally {
      if (rejectedRemoveEnv.tempDirs[0] !== undefined) {
        await rm(rejectedRemoveEnv.tempDirs[0], { recursive: true, force: true });
      }
    }
  });
});

test("cancellation preserves rejection and surfaces cleanup failures", async () => {
  await withTempDir("pi-durable-rg-cancel-cleanup-", async (directory) => {
    await writeFixture(directory, { "a.txt": "needle one\nneedle two\n" });
    const source = [
      beginRecord("a.txt"),
      matchRecord({ path: "a.txt", lineNumber: 1, text: "needle one" }),
      matchRecord({ path: "a.txt", lineNumber: 2, text: "needle two" }),
      endRecord("a.txt"),
      summaryRecord(),
    ].join("\n") + "\n";
    const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
    const env = new FakeExecutionEnv(directory, (_command, options, writableContext) => {
      emitText(options, writableContext, source);
      return ok({ exitCode: 0 });
    });
    env.onWrite = () => {
      env.onRemove = () => {
        throw new Error("cleanup blocked during cancellation");
      };
      cancel(new ExecutionError("aborted", "cancel during temp write"));
    };
    await assert.rejects(
      callRg({ query: "needle", maxMatches: 1 }, env, context),
      (error: unknown) =>
        error instanceof ExecutionError &&
        error.code === "aborted" &&
        /cleanup blocked during cancellation/.test(error.message),
    );
    assert.equal(env.tempDirs.length, 1);
    try {
      assert.equal(existsSync(env.tempDirs[0]!), true);
      assert.equal(env.removeContexts.length, 1);
      assert.equal(env.removeContexts[0]?.abortSignal, undefined);
    } finally {
      await rm(env.tempDirs[0]!, { recursive: true, force: true });
    }
  });
});

test("cancellation during cleanup after a thrown write rejects with cleanup failure", async () => {
  await withTempDir("pi-durable-rg-cancel-failed-write-", async (directory) => {
    const source = [
      beginRecord("a.txt"),
      matchRecord({ path: "a.txt", lineNumber: 1, text: "needle one" }),
      matchRecord({ path: "a.txt", lineNumber: 2, text: "needle two" }),
      endRecord("a.txt"),
      summaryRecord(),
    ].join("\n") + "\n";
    const makeEnv = (
      onSecondWrite: (env: FakeExecutionEnv, cancel: (error: Error) => void) => void,
    ) => {
      const { context, cancel } = withCancel(BACKGROUND_CONTEXT);
      const env = new FakeExecutionEnv(directory, (_command, options, writableContext) => {
        emitText(options, writableContext, source);
        return ok({ exitCode: 0 });
      });
      let writes = 0;
      env.onWrite = () => {
        writes += 1;
        if (writes === 2) onSecondWrite(env, cancel);
      };
      return { env, context };
    };

    const withCleanupFailure = makeEnv((env, cancel) => {
      env.onRemove = () => {
        cancel(new ExecutionError("aborted", "cancel during failed write cleanup"));
        throw new Error("cleanup failed after failed write");
      };
      throw new FileError("unknown", "second write failed");
    });
    await assert.rejects(
      callRg({ query: "needle", maxMatches: 1 }, withCleanupFailure.env, withCleanupFailure.context),
      (error: unknown) =>
        error instanceof ExecutionError &&
        error.code === "aborted" &&
        /cancel during failed write cleanup/.test(error.message) &&
        /cleanup failed after failed write/.test(error.message) &&
        /Temporary file cleanup failed/.test(error.message),
    );
    assert.equal(withCleanupFailure.env.removeContexts.length, 1);
    assert.equal(withCleanupFailure.env.removeContexts[0]?.abortSignal, undefined);
    assert.equal(withCleanupFailure.env.tempDirs.length, 1);
    try {
      assert.equal(existsSync(withCleanupFailure.env.tempDirs[0]!), true);
    } finally {
      await rm(withCleanupFailure.env.tempDirs[0]!, { recursive: true, force: true });
    }

    const withoutCleanupFailure = makeEnv((env, cancel) => {
      env.onRemove = () => {
        cancel(new ExecutionError("aborted", "cancel during successful failed-write cleanup"));
      };
      throw new FileError("unknown", "second write failed");
    });
    await assert.rejects(
      callRg({ query: "needle", maxMatches: 1 }, withoutCleanupFailure.env, withoutCleanupFailure.context),
      (error: unknown) =>
        error instanceof ExecutionError &&
        error.code === "aborted" &&
        /cancel during successful failed-write cleanup/.test(error.message),
    );
    assert.equal(withoutCleanupFailure.env.removeContexts.length, 1);
    assert.equal(withoutCleanupFailure.env.removeContexts[0]?.abortSignal, undefined);
    assert.equal(withoutCleanupFailure.env.tempDirs.length, 1);
    assert.equal(existsSync(withoutCleanupFailure.env.tempDirs[0]!), false);
  });
});

test("environment error diagnostics are bounded at 4096 bytes", async () => {
  await withTempDir("pi-durable-rg-bounded-errors-", async (directory) => {
    const missingEnv = new FakeExecutionEnv(directory, () =>
      err(new ExecutionError("spawn_error", "missing ".repeat(1000))),
    );
    const missing = await callRg({ query: "foo" }, missingEnv);
    assert.equal(missing.isError, true);
    assert.equal(missing.details.errorCode, "missing_rg");
    assert.match(outputText(missing), /Failed to start rg/);
    assert.ok(Buffer.byteLength(outputText(missing)) <= MAX_STDERR_BYTES);
    assert.match(outputText(missing), /\.\.\.$/);

    const executionEnv = new FakeExecutionEnv(directory, () =>
      err(new ExecutionError("unknown", "failure ".repeat(1000))),
    );
    const execution = await callRg({ query: "foo" }, executionEnv);
    assert.equal(execution.isError, true);
    assert.equal(execution.details.errorCode, "execution_error");
    assert.match(outputText(execution), /rg execution failed/);
    assert.ok(Buffer.byteLength(outputText(execution)) <= MAX_STDERR_BYTES);
    assert.match(outputText(execution), /\.\.\.$/);
  });
});

test("context and maxMatches values outside their bounds are rejected without executing", async () => {
  await withTempDir("pi-durable-rg-bounds-", async (directory) => {
    await writeFixture(directory, { "a.txt": "foo\n" });
    const env = new FakeExecutionEnv(directory);
    const badContext = await callRg({ query: "foo", context: -1 }, env);
    assert.equal(badContext.isError, true);
    assert.equal(badContext.details.errorCode, "invalid_arguments");
    const badMax = await callRg({ query: "foo", maxMatches: 201 }, env);
    assert.equal(badMax.isError, true);
    assert.equal(badMax.details.errorCode, "invalid_arguments");
    assert.equal(env.execCalls.length, 0);
  });
});
