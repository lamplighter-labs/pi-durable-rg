import { chmod, lstat } from "node:fs/promises";
import { dirname } from "node:path";
import { withoutAbortSignal, type Context } from "@earendil-works/chord/context";
import {
  defineExtension,
  defineTool,
  type ToolExecutionApi,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { ExecutionError, FileError, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { arr, bool, int, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import {
  MAX_FORMATTED_BYTES,
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_LINES,
  MAX_QUERY_BYTES,
  MAX_SEARCH_PATH_BYTES,
  MAX_SEARCH_PATHS,
  MAX_STDERR_BYTES,
  RgResultCollector,
  shortText,
  type ParsedCapture,
  type RgDetails,
  type RgLimit,
} from "./results.js";

const RG_DESCRIPTION =
  "Exact text/regex search with ripgrep. Use for literal verification, logs, config keys, TODOs, and message lookup. Text matches alone do not establish symbol identity, code structure, or behavior.";

const rgParameters = obj({
  query: str({ description: "Pattern" }),
  paths: opt(arr(str({ description: "Path" }))),
  glob: opt(arr(str({ description: "Glob" }))),
  caseSensitive: opt(bool({ description: "Case-sensitive" })),
  word: opt(bool({ description: "Word match" })),
  context: opt(int({ minimum: 0, description: "Context lines" })),
  maxMatches: opt(int({ minimum: 1, maximum: 200, description: "Match cap" })),
  hidden: opt(bool({ description: "Search hidden files" })),
  fixedStrings: opt(bool({ description: "Literal strings" })),
});

type RgArguments = Static<typeof rgParameters>;

type CleanupFailure = { directory: string; message: string };

type SaveResult =
  | { kind: "saved"; fullOutputPath: string; rawOutputPath: string }
  | { kind: "unavailable"; notice: string; cleanupFailure?: CleanupFailure };

const UNAVAILABLE_NOTICE = "Temporary files are unavailable in this environment; narrow the search";

export const rg = defineTool({
  name: "rg",
  description: RG_DESCRIPTION,
  parameters: rgParameters,
  async execute(args, api, context): Promise<ToolExecutionResult<RgDetails>> {
    return await executeRg(args, api, context);
  },
});

export default defineExtension({ name: "pi-durable-rg", tools: [rg] });

function buildRgArgs(params: RgArguments): string[] {
  const args = ["--no-config", "--json", "--color=never", "--line-number", "--column"];
  args.push(params.caseSensitive ? "--case-sensitive" : "--smart-case");
  if (params.word) args.push("-w");
  if (params.hidden) args.push("--hidden");
  if (params.fixedStrings) args.push("--fixed-strings");
  if (typeof params.context === "number") args.push("-C", String(params.context));
  for (const glob of params.glob ?? []) args.push("--glob", glob);
  return args;
}

function baseDetails(query: string, searchPaths: readonly string[]): RgDetails {
  return {
    query: shortText(query, MAX_QUERY_BYTES),
    searchedPaths: searchPaths.slice(0, MAX_SEARCH_PATHS).map((path) => shortText(path, MAX_SEARCH_PATH_BYTES)),
    matchCount: 0,
    truncated: false,
    matches: [],
    omittedMatches: 0,
    metadataOmitted: 0,
    contextOmitted: 0,
    shortenedLines: 0,
    invalidRecords: 0,
    incomplete: false,
  };
}

function limitMessage(limit: RgLimit): string {
  if (limit.kind === "record") {
    const record = limit.recordNumber === undefined ? "" : ` on record ${limit.recordNumber}`;
    return `rg output exceeded the 1 MiB per-JSON-record capture limit${record}. The capture was discarded. Narrow the search with paths, glob, a more specific query, or fixedStrings, or exclude the large file with glob.`;
  }
  return "rg output exceeded the 8 MiB total stdout capture limit. The capture was discarded. Narrow the search with paths, glob, a more specific query, fixedStrings, or lower context.";
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : String(error);
}

function diagnostic(value: string): string {
  return shortText(value, MAX_STDERR_BYTES);
}

function isAborted(error: unknown, context: Context): boolean {
  return (
    context.abortSignal?.aborted === true ||
    (typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "aborted")
  );
}

function abortReason(context: Context): unknown {
  let reason: unknown;
  try {
    context.abortSignal?.throwIfAborted();
  } catch (error) {
    reason = error;
  }
  return reason === undefined ? new ExecutionError("aborted", "Operation aborted") : reason;
}

function cleanupFailureNotice(failure: CleanupFailure): string {
  return diagnostic(
    `Temporary file cleanup failed; files may remain at ${failure.directory}: ${failure.message}`,
  );
}

function withCleanupFailure(error: unknown, failure: CleanupFailure | undefined): unknown {
  if (failure === undefined) return error;
  const suffix = cleanupFailureNotice(failure);
  if (error instanceof ExecutionError) {
    return new ExecutionError(error.code, diagnostic(`${error.message}; ${suffix}`), error);
  }
  if (error instanceof FileError) {
    return new FileError(error.code, diagnostic(`${error.message}; ${suffix}`), error.path, error);
  }
  if (error instanceof Error) {
    return new Error(diagnostic(`${error.message}; ${suffix}`), { cause: error });
  }
  return new ExecutionError("aborted", diagnostic(`${String(error)}; ${suffix}`));
}

function supportsVerifiedPrivateTempStorage(env: ExecutionEnv): boolean {
  return (
    env instanceof NodeExecutionEnv &&
    process.platform !== "win32" &&
    typeof env.createTempDir === "function" &&
    typeof env.joinPath === "function" &&
    typeof env.writeFile === "function" &&
    typeof env.remove === "function"
  );
}

function permissionBits(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, "0");
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

async function verifyPrivateDirectory(directory: string): Promise<string | undefined> {
  if (process.platform === "win32") {
    return "private temporary storage verification is unavailable on Windows";
  }
  try {
    const info = await lstat(directory);
    if (!info.isDirectory()) return "temporary path is not a directory";
    if ((info.mode & 0o777) !== 0o700) {
      return `temporary directory permissions are ${permissionBits(info.mode)}, expected 700`;
    }
    const uid = currentUid();
    if (uid !== undefined && info.uid !== uid) {
      return "temporary directory is not owned by the current user";
    }
    return undefined;
  } catch (error) {
    return `temporary directory could not be inspected: ${errorMessage(error)}`;
  }
}

async function secureLocalFile(path: string, directory: string): Promise<string | undefined> {
  if (dirname(path) !== directory) return "temporary file path is outside its directory";
  try {
    await chmod(path, 0o600);
    const info = await lstat(path);
    if (!info.isFile()) return "temporary path is not a regular file";
    if ((info.mode & 0o777) !== 0o600) {
      return `temporary file permissions are ${permissionBits(info.mode)}, expected 600`;
    }
    const uid = currentUid();
    if (uid !== undefined && info.uid !== uid) {
      return "temporary file is not owned by the current user";
    }
    return undefined;
  } catch (error) {
    return `temporary file could not be secured: ${errorMessage(error)}`;
  }
}

async function cleanupTempDir(
  env: ExecutionEnv,
  directory: string,
  context: Context,
): Promise<CleanupFailure | undefined> {
  const freshContext = withoutAbortSignal(context);
  try {
    const removed = await env.remove(directory, { recursive: true, force: true }, freshContext);
    if (!removed.ok) {
      return { directory, message: diagnostic(errorMessage(removed.error)) };
    }
    return undefined;
  } catch (error) {
    return { directory, message: diagnostic(errorMessage(error)) };
  }
}

async function saveCaptureFiles(
  env: ExecutionEnv,
  capture: ParsedCapture,
  context: Context,
): Promise<SaveResult> {
  if (!supportsVerifiedPrivateTempStorage(env)) {
    return { kind: "unavailable", notice: UNAVAILABLE_NOTICE };
  }

  let directory: string | undefined;
  let cleanupAttempted = false;
  let cleanupResult: CleanupFailure | undefined;
  const cleanup = async (): Promise<CleanupFailure | undefined> => {
    if (directory === undefined) return undefined;
    if (cleanupAttempted) return cleanupResult;
    cleanupAttempted = true;
    cleanupResult = await cleanupTempDir(env, directory, context);
    return cleanupResult;
  };
  const unavailable = async (notice: string): Promise<SaveResult> => {
    const cleanupFailure = await cleanup();
    if (context.abortSignal?.aborted) throw abortReason(context);
    return { kind: "unavailable", notice: diagnostic(notice), cleanupFailure };
  };

  try {
    context.abortSignal?.throwIfAborted();
    const created = await env.createTempDir("pi-durable-rg-", context);
    if (!created.ok) {
      if (isAborted(created.error, context)) throw created.error;
      return { kind: "unavailable", notice: UNAVAILABLE_NOTICE };
    }
    directory = created.value;
    context.abortSignal?.throwIfAborted();

    const directoryIssue = await verifyPrivateDirectory(directory);
    context.abortSignal?.throwIfAborted();
    if (directoryIssue !== undefined) {
      return await unavailable(
        `Temporary files are unavailable: private temporary storage could not be verified (${directoryIssue}); narrow the search`,
      );
    }

    const fullPath = await env.joinPath([directory, "output.txt"], context);
    if (!fullPath.ok) {
      if (isAborted(fullPath.error, context)) throw fullPath.error;
      return await unavailable(
        `Temporary files could not be saved (${errorMessage(fullPath.error)}); narrow the search`,
      );
    }
    const rawPath = await env.joinPath([directory, "rg.jsonl"], context);
    if (!rawPath.ok) {
      if (isAborted(rawPath.error, context)) throw rawPath.error;
      return await unavailable(
        `Temporary files could not be saved (${errorMessage(rawPath.error)}); narrow the search`,
      );
    }
    if (
      dirname(fullPath.value) !== directory ||
      dirname(rawPath.value) !== directory ||
      fullPath.value === rawPath.value
    ) {
      return await unavailable("Temporary files could not be saved; narrow the search");
    }
    context.abortSignal?.throwIfAborted();

    const fullWritten = await env.writeFile(fullPath.value, capture.formattedText, context);
    if (!fullWritten.ok) {
      if (isAborted(fullWritten.error, context)) throw fullWritten.error;
      return await unavailable(
        `Temporary files could not be saved (${errorMessage(fullWritten.error)}); narrow the search`,
      );
    }
    context.abortSignal?.throwIfAborted();
    const fullSecurityIssue = await secureLocalFile(fullPath.value, directory);
    context.abortSignal?.throwIfAborted();
    if (fullSecurityIssue !== undefined) {
      return await unavailable(
        `Temporary files are unavailable: private temporary storage could not be verified (${fullSecurityIssue}); narrow the search`,
      );
    }

    const rawWritten = await env.writeFile(rawPath.value, capture.rawText, context);
    if (!rawWritten.ok) {
      if (isAborted(rawWritten.error, context)) throw rawWritten.error;
      return await unavailable(
        `Temporary files could not be saved (${errorMessage(rawWritten.error)}); narrow the search`,
      );
    }
    context.abortSignal?.throwIfAborted();
    const rawSecurityIssue = await secureLocalFile(rawPath.value, directory);
    context.abortSignal?.throwIfAborted();
    if (rawSecurityIssue !== undefined) {
      return await unavailable(
        `Temporary files are unavailable: private temporary storage could not be verified (${rawSecurityIssue}); narrow the search`,
      );
    }

    return { kind: "saved", fullOutputPath: fullPath.value, rawOutputPath: rawPath.value };
  } catch (error) {
    if (isAborted(error, context)) {
      const cleanupFailure = await cleanup();
      throw withCleanupFailure(error, cleanupFailure);
    }
    const cleanupFailure = await cleanup();
    if (context.abortSignal?.aborted) {
      throw withCleanupFailure(abortReason(context), cleanupFailure);
    }
    return {
      kind: "unavailable",
      notice: diagnostic(`Temporary files could not be saved (${errorMessage(error)}); narrow the search`),
      cleanupFailure,
    };
  }
}

async function executeRg(
  args: RgArguments,
  api: ToolExecutionApi,
  context: Context,
): Promise<ToolExecutionResult<RgDetails>> {
  context.abortSignal?.throwIfAborted();
  const searchPaths = args.paths !== undefined && args.paths.length > 0 ? args.paths : ["."];
  const maxMatches = args.maxMatches ?? 50;
  const details = baseDetails(args.query, searchPaths);

  if (api.env === undefined) {
    details.errorCode = "no_environment";
    details.incomplete = true;
    return {
      output: [
        {
          type: "text",
          text: 'rg requires a Durable execution environment, but api.env is undefined. Configure HarnessOptions.env for the conversation.',
        },
      ],
      details,
      isError: true,
    };
  }

  if (searchPaths.includes("-")) {
    details.errorCode = "invalid_arguments";
    details.incomplete = true;
    return {
      output: [
        {
          type: "text",
          text: 'Path "-" means stdin and is not supported. Pass file or directory paths instead.',
        },
      ],
      details,
      isError: true,
    };
  }

  if (
    (args.context !== undefined && (!Number.isInteger(args.context) || args.context < 0)) ||
    !Number.isInteger(maxMatches) ||
    maxMatches < 1 ||
    maxMatches > 200
  ) {
    details.errorCode = "invalid_arguments";
    details.incomplete = true;
    return {
      output: [
        {
          type: "text",
          text: "Invalid rg arguments: context must be an integer >= 0 and maxMatches must be an integer from 1 to 200.",
        },
      ],
      details,
      isError: true,
    };
  }

  const env = api.env;
  const collector = new RgResultCollector({
    query: args.query,
    searchPaths,
    maxMatches,
    context: args.context ?? 0,
  });
  const argv = ["rg", ...buildRgArgs(args), "--", args.query, ...searchPaths];
  const result = await env.exec(
    argv,
    {
      cwd: env.cwd,
      timeout: 60,
      onOutput: (text, _outputContext, info) => {
        if (info.stream === "stdout") collector.pushStdout(text);
        else collector.pushStderr(text);
      },
    },
    context,
  );

  if (!result.ok) {
    const error = result.error;
    if (error.code === "aborted" || context.abortSignal?.aborted) throw error;
    if (error.code === "timeout") {
      details.errorCode = "timeout";
      details.incomplete = true;
      return {
        output: [
          {
            type: "text",
            text: "rg timed out after 60 seconds. Narrow the search with paths, glob, a more specific query, or fixedStrings.",
          },
        ],
        details,
        isError: true,
      };
    }
    if (error.code === "spawn_error" || error.code === "shell_unavailable") {
      details.errorCode = "missing_rg";
      details.incomplete = true;
      return {
        output: [
          {
            type: "text",
            text: diagnostic(
              `Failed to start rg: ${errorMessage(error)}. Check that ripgrep 16.0.0 is installed, "rg" is on PATH, and the working directory exists.`,
            ),
          },
        ],
        details,
        isError: true,
      };
    }
    if (error.code === "callback_error") throw error;
    details.errorCode = "execution_error";
    details.incomplete = true;
    return {
      output: [{ type: "text", text: diagnostic(`rg execution failed: ${errorMessage(error)}`) }],
      details,
      isError: true,
    };
  }

  context.abortSignal?.throwIfAborted();
  const capture = collector.finish();
  const stderr = collector.stderr;

  if (capture.limit !== undefined) {
    details.truncated = true;
    details.incomplete = true;
    details.errorCode = "capture_limit";
    details.limit = capture.limit;
    return {
      output: [{ type: "text", text: limitMessage(capture.limit) }],
      details,
      isError: true,
    };
  }

  const exitCode = result.value.exitCode;
  if (exitCode !== 0 && exitCode !== 1) {
    const stderrText = stderr.text.length > 0 ? `: ${stderr.text}${stderr.truncated ? "\n[stderr truncated at 4096 bytes]" : ""}` : "";
    details.errorCode = "exit_code";
    details.exitCode = exitCode;
    details.incomplete = true;
    if (stderr.text.length > 0) {
      details.stderr = stderr.text;
      if (stderr.truncated) details.stderrTruncated = true;
    }
    return {
      output: [{ type: "text", text: `rg exited with code ${exitCode}${stderrText}` }],
      details,
      isError: true,
    };
  }

  details.matchCount = capture.matchCount;
  details.matches = capture.matches;
  details.omittedMatches = capture.omittedMatches;
  details.metadataOmitted = capture.metadataOmitted;
  details.contextOmitted = capture.contextOmitted;
  details.shortenedLines = capture.shortenedLines;
  details.invalidRecords = capture.invalidRecords;
  details.incomplete = capture.invalidRecords > 0;

  const queryShortened = details.query !== args.query;
  const pathsShortened =
    searchPaths.length > MAX_SEARCH_PATHS ||
    searchPaths.some((path) => Buffer.byteLength(path) > MAX_SEARCH_PATH_BYTES);
  const truncated =
    capture.omittedMatches > 0 ||
    capture.metadataOmitted > 0 ||
    capture.contextOmitted > 0 ||
    capture.shortenedLines > 0 ||
    capture.previewOverflow ||
    capture.formattedTruncated ||
    capture.invalidRecords > 0 ||
    queryShortened ||
    pathsShortened;
  details.truncated = truncated;
  if (truncated) {
    details.truncation = {
      previewLines: capture.previewLines,
      previewBytes: capture.previewBytes,
      maxPreviewLines: MAX_PREVIEW_LINES,
      maxPreviewBytes: MAX_PREVIEW_BYTES,
      previewTruncated: capture.previewOverflow,
      formattedLines: capture.formattedLines,
      formattedBytes: capture.formattedBytes,
      maxFormattedBytes: MAX_FORMATTED_BYTES,
      formattedTruncated: capture.formattedTruncated,
    };
  }

  let text = capture.previewText || (capture.invalidRecords > 0 ? "No complete matching records parsed." : "No matches found");
  if (truncated) {
    const notices: string[] = [];
    if (capture.omittedMatches > 0) notices.push(`${capture.omittedMatches} matches omitted by maxMatches cap`);
    if (capture.metadataOmitted > 0) {
      notices.push(`${capture.metadataOmitted} selected matches omitted from metadata by its byte budget`);
    }
    if (capture.contextOmitted > 0) {
      notices.push(`${capture.contextOmitted} context lines omitted from metadata by its byte budget`);
    }
    if (capture.shortenedLines > 0) {
      notices.push(`${capture.shortenedLines} long lines shortened; match windows may omit other occurrences`);
    }
    if (capture.formattedTruncated) {
      notices.push(`formatted output truncated at 8 MiB; ${capture.formattedOmittedRecords} records omitted`);
    }
    if (capture.invalidRecords > 0) {
      notices.push(`${capture.invalidRecords} invalid JSON records; search evidence is incomplete`);
    }
    if (capture.previewOverflow) {
      notices.push(
        `output truncated: preview kept ${capture.previewLines} lines and ${capture.previewBytes} bytes (limits: ${MAX_PREVIEW_LINES} lines, ${MAX_PREVIEW_BYTES} bytes)`,
      );
    }
    if (queryShortened || pathsShortened) notices.push("query/path metadata shortened");
    if (notices.length === 0) notices.push("output truncated");

    const saved = await saveCaptureFiles(env, capture, context);
    context.abortSignal?.throwIfAborted();
    let cleanupError: string | undefined;
    if (saved.kind === "saved") {
      details.fullOutputPath = saved.fullOutputPath;
      details.rawOutputPath = saved.rawOutputPath;
      notices.push(
        `Full output: ${saved.fullOutputPath}; raw rg JSON: ${saved.rawOutputPath}. Temporary files; not a durable archive.`,
      );
    } else {
      notices.push(saved.notice);
      if (saved.cleanupFailure !== undefined) {
        cleanupError = cleanupFailureNotice(saved.cleanupFailure);
        details.cleanupError = cleanupError;
        notices.push(cleanupError);
      }
    }
    if (cleanupError !== undefined) details.errorCode = "temp_cleanup_failed";
    text += `\n\n[${notices.join("; ")}]`;
    return {
      output: [{ type: "text", text }],
      details,
      isError: capture.invalidRecords > 0 || cleanupError !== undefined,
    };
  }

  return {
    output: [{ type: "text", text }],
    details,
    isError: capture.invalidRecords > 0,
  };
}
