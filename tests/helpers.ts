import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ToolExecutionApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import {
  ExecutionError,
  FileError,
  err,
  ok,
  type ExecutionEnv,
  type Result,
  type ShellExecOptions,
  type ShellExecResult,
} from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { rg } from "../src/index.js";
import type { RgDetails } from "../src/results.js";

export type ExecHandler = (
  command: string | readonly string[],
  options: ShellExecOptions | undefined,
  context: Context,
) => Result<ShellExecResult, ExecutionError> | Promise<Result<ShellExecResult, ExecutionError>>;

export type ExecCall = {
  argv: string[] | string;
  options: ShellExecOptions | undefined;
  context: Context;
};

export class FakeExecutionEnv extends NodeExecutionEnv {
  readonly execCalls: ExecCall[] = [];
  readonly tempDirs: string[] = [];
  readonly removeContexts: Context[] = [];
  handler: ExecHandler;
  tempStorageError: FileError | undefined;
  removeError: FileError | undefined;
  onCreateTempDir: (() => void) | undefined;
  onWrite: ((path: string, context: Context) => void | Promise<void>) | undefined;
  onRemove: (() => void | Promise<void>) | undefined;

  constructor(cwd: string, handler: ExecHandler = () => ok({ exitCode: 1 })) {
    super({ cwd });
    this.handler = handler;
  }

  override async exec(
    command: string | readonly string[],
    options: ShellExecOptions | undefined,
    context: Context,
  ): Promise<Result<ShellExecResult, ExecutionError>> {
    this.execCalls.push({
      argv: typeof command === "string" ? command : [...command],
      options,
      context,
    });
    return await this.handler(command, options, context);
  }

  override async createTempDir(prefix: string | undefined, context: Context) {
    if (this.tempStorageError !== undefined) return err<string, FileError>(this.tempStorageError);
    const result = await super.createTempDir(prefix, context);
    if (result.ok) {
      this.tempDirs.push(result.value);
      this.onCreateTempDir?.();
    }
    return result;
  }

  override async writeFile(path: string, content: string | Uint8Array, context: Context) {
    const result = await super.writeFile(path, content, context);
    await this.onWrite?.(path, context);
    return result;
  }

  override async remove(
    path: string,
    options: { recursive?: boolean; force?: boolean } | undefined,
    context: Context,
  ): Promise<Result<void, FileError>> {
    this.removeContexts.push(context);
    if (this.removeError !== undefined) return err<void, FileError>(this.removeError);
    await this.onRemove?.();
    return await super.remove(path, options, context);
  }
}

export function toolApi(env: ExecutionEnv | undefined): ToolExecutionApi {
  return { env } as unknown as ToolExecutionApi;
}

export type RgToolResult = ToolExecutionResult<RgDetails> & { details: RgDetails };

export async function callRg(
  args: Parameters<typeof rg.execute>[0],
  env: ExecutionEnv | undefined,
  context: Context = BACKGROUND_CONTEXT,
): Promise<RgToolResult> {
  const result = await rg.execute(args, toolApi(env), context);
  if ("kind" in result) throw new Error("rg unexpectedly parked");
  const details = result.details;
  if (details === undefined) throw new Error("rg result did not include details");
  return { ...result, details };
}

export function outputText(result: ToolExecutionResult<RgDetails>): string {
  const content = result.output ?? [];
  const first = content[0];
  return first !== undefined && first.type === "text" ? first.text : "";
}

export async function withTempDir(prefix: string, fn: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), prefix));
  try {
    await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

export async function writeFixture(directory: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const path = join(directory, relative);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, content, "utf8");
  }
}

export async function readFixture(path: string): Promise<string> {
  return await readFile(path, "utf8");
}

export function matchRecord(options: {
  path?: string;
  line?: number;
  text: string;
  lineNumber?: number;
  submatches?: { start: number; end: number; text: string }[];
}): string {
  const path = options.path ?? "a.txt";
  const text = options.text;
  const line = options.lineNumber ?? 1;
  const submatches =
    options.submatches ??
    (() => {
      const index = text.indexOf("needle");
      if (index === -1) return [];
      const start = Buffer.byteLength(text.slice(0, index), "utf8");
      return [{ start, end: start + Buffer.byteLength("needle", "utf8"), text: "needle" }];
    })();
  return JSON.stringify({
    type: "match",
    data: {
      path: { text: path },
      lines: { text: `${text}\n` },
      line_number: line,
      absolute_offset: options.line ?? 0,
      submatches: submatches.map((submatch) => ({
        match: { text: submatch.text },
        start: submatch.start,
        end: submatch.end,
      })),
    },
  });
}

export function contextRecord(options: {
  path?: string;
  line: number;
  text: string;
  offset?: number;
}): string {
  return JSON.stringify({
    type: "context",
    data: {
      path: { text: options.path ?? "a.txt" },
      lines: { text: `${options.text}\n` },
      line_number: options.line,
      absolute_offset: options.offset ?? 0,
      submatches: [],
    },
  });
}

export function elapsedRecord() {
  return { secs: 0, nanos: 1000, human: "0.000001s" };
}

export function statsRecord() {
  return {
    elapsed: elapsedRecord(),
    searches: 1,
    searches_with_match: 1,
    bytes_searched: 10,
    bytes_printed: 10,
    matched_lines: 1,
    matches: 1,
  };
}

export function beginRecord(path = "a.txt"): string {
  return JSON.stringify({ type: "begin", data: { path: { text: path } } });
}

export function endRecord(path = "a.txt"): string {
  return JSON.stringify({
    type: "end",
    data: { path: { text: path }, binary_offset: null, stats: statsRecord() },
  });
}

export function summaryRecord(): string {
  return JSON.stringify({
    type: "summary",
    data: { elapsed_total: elapsedRecord(), stats: statsRecord() },
  });
}

export function emitText(
  options: ShellExecOptions | undefined,
  context: Context,
  text: string,
  stream: "stdout" | "stderr" = "stdout",
): void {
  options?.onOutput?.(text, context, { stream });
}

