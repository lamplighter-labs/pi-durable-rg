import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_EXCERPT_BYTES,
  MAX_FORMATTED_BYTES,
  MAX_METADATA_BYTES,
  MAX_PREVIEW_BYTES,
  MAX_PREVIEW_LINES,
  MAX_RECORD_BYTES,
  MAX_STDOUT_BYTES,
  RgResultCollector,
  linePreview,
  shortText,
} from "../src/results.js";
import {
  beginRecord,
  contextRecord,
  endRecord,
  matchRecord,
  summaryRecord,
} from "./helpers.js";

function collector(maxMatches = 50): RgResultCollector {
  return new RgResultCollector({ query: "needle", searchPaths: ["."], maxMatches });
}

test("linePreview and shortText keep UTF-8 valid and at most 1024 bytes", () => {
  const prefix = "é".repeat(400);
  const suffix = "😀".repeat(400);
  const line = `${prefix}needle${suffix}`;
  const start = Buffer.byteLength(prefix);
  const preview = linePreview(line, [{ start }]);
  assert.ok(Buffer.byteLength(preview) <= MAX_EXCERPT_BYTES);
  assert.match(preview, /needle/);
  assert.doesNotMatch(preview, /\uFFFD/);
  assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(preview)), preview);

  const short = shortText(line, 50);
  assert.ok(Buffer.byteLength(short) <= 50);
  assert.doesNotMatch(short, /\uFFFD/);
  assert.equal(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(short)), short);
});

test("collector keeps match coordinates, context, preview, formatted text, and raw text", () => {
  const c = collector();
  const input = [
    beginRecord("a.txt"),
    contextRecord({ path: "a.txt", line: 1, text: "before" }),
    matchRecord({ path: "a.txt", lineNumber: 2, text: "alpha needle beta" }),
    contextRecord({ path: "a.txt", line: 3, text: "after" }),
    endRecord("a.txt"),
    summaryRecord(),
  ].join("\n") + "\n";

  c.pushStdout(input);
  const parsed = c.finish();
  assert.equal(parsed.limit, undefined);
  assert.equal(parsed.matchCount, 1);
  assert.deepEqual(parsed.matches, [
    {
      path: "a.txt",
      line: 2,
      column: 7,
      text: "alpha needle beta",
      context: [
        { line: 1, text: "before" },
        { line: 3, text: "after" },
      ],
    },
  ]);
  assert.equal(parsed.rawText, input);
  assert.equal(parsed.formattedText, "a.txt-1- before\na.txt:2:7:alpha needle beta\na.txt-3- after");
  assert.equal(parsed.previewText, "a.txt-1- before\na.txt:2:7:alpha needle beta\na.txt-3- after");
  assert.equal(parsed.invalidRecords, 0);
  assert.equal(parsed.omittedMatches, 0);
  assert.equal(parsed.shortenedLines, 0);
});

test("collector preserves Unicode split across byte chunks and surrogate chunks", () => {
  const match = matchRecord({
    path: "dir/😀.txt",
    lineNumber: 4,
    text: "é😀 needle",
    submatches: [{ start: Buffer.byteLength("é😀 "), end: Buffer.byteLength("é😀 needle"), text: "needle" }],
  });
  const source = `${match}\n`;

  const byBytes = collector();
  const bytes = Buffer.from(source, "utf8");
  const decoder = new TextDecoder("utf-8");
  for (let offset = 0; offset < bytes.length; offset += 3) {
    byBytes.pushStdout(decoder.decode(bytes.subarray(offset, offset + 3), { stream: true }));
  }
  byBytes.pushStdout(decoder.decode());
  const parsedBytes = byBytes.finish();
  assert.equal(parsedBytes.rawText, source);
  assert.equal(parsedBytes.matches[0]?.path, "dir/😀.txt");
  assert.equal(parsedBytes.matches[0]?.text, "é😀 needle");
  assert.equal(parsedBytes.matches[0]?.column, 8);

  const bySurrogate = collector();
  const split = source.indexOf("😀") + 1;
  bySurrogate.pushStdout(source.slice(0, split));
  bySurrogate.pushStdout(source.slice(split));
  const parsedSurrogate = bySurrogate.finish();
  assert.equal(parsedSurrogate.rawText, source);
  assert.equal(parsedSurrogate.matches[0]?.path, "dir/😀.txt");
  assert.equal(parsedSurrogate.matches[0]?.text, "é😀 needle");
});

test("collector counts split-surrogate record bytes exactly at the 1 MiB limit", () => {
  const sample = matchRecord({ text: `${"a".repeat(1000)}😀` });
  const padding = MAX_RECORD_BYTES - Buffer.byteLength(sample);
  assert.ok(padding > 0);
  const exact = matchRecord({ text: `${"a".repeat(1000 + padding)}😀` });
  assert.equal(Buffer.byteLength(exact), MAX_RECORD_BYTES);
  const split = exact.indexOf("😀") + 1;

  const accepted = collector();
  accepted.pushStdout(exact.slice(0, split));
  accepted.pushStdout(`${exact.slice(split)}\n`);
  const parsedAccepted = accepted.finish();
  assert.equal(parsedAccepted.limit, undefined);
  assert.equal(parsedAccepted.matchCount, 1);

  const overflow = matchRecord({ text: `${"a".repeat(1001 + padding)}😀` });
  assert.equal(Buffer.byteLength(overflow), MAX_RECORD_BYTES + 1);
  const splitOverflow = overflow.indexOf("😀") + 1;
  const rejected = collector();
  rejected.pushStdout(overflow.slice(0, splitOverflow));
  rejected.pushStdout(`${overflow.slice(splitOverflow)}\n`);
  const parsedRejected = rejected.finish();
  assert.equal(parsedRejected.limit?.kind, "record");
});

test("collector reports a record over 1 MiB and discards the capture", () => {
  const c = collector();
  c.pushStdout(`{"type":"match","data":{"lines":{"text":"${"x".repeat(MAX_RECORD_BYTES)}"`);
  c.pushStdout("ignored after the limit\n");
  const parsed = c.finish();
  assert.equal(parsed.limit?.kind, "record");
  assert.equal(parsed.limit?.limitBytes, MAX_RECORD_BYTES);
  assert.equal(parsed.matchCount, 0);
  assert.deepEqual(parsed.matches, []);
  assert.equal(parsed.rawText, "");
  assert.equal(parsed.previewText, "");
  assert.equal(parsed.formattedText, "");
});

test("collector reports stdout over 8 MiB, drains, and discards the capture", () => {
  const c = collector();
  const record = `${matchRecord({ text: `needle ${"x".repeat(MAX_RECORD_BYTES - 300)}` })}\n`;
  assert.ok(Buffer.byteLength(record) <= MAX_RECORD_BYTES);
  for (let index = 0; index < 9; index += 1) c.pushStdout(record);
  c.pushStdout(`${"more output after the limit".repeat(1000)}\n`);
  const parsed = c.finish();
  assert.equal(parsed.limit?.kind, "stdout");
  assert.equal(parsed.limit?.limitBytes, MAX_STDOUT_BYTES);
  assert.equal(parsed.matchCount, 0);
  assert.deepEqual(parsed.matches, []);
  assert.equal(parsed.rawText, "");
  assert.equal(parsed.formattedText, "");
});

test("collector keeps metadata at or below 20,000 bytes and counts omitted matches", () => {
  const c = collector(200);
  for (let line = 1; line <= 100; line += 1) {
    c.pushStdout(`${matchRecord({ path: "a.txt", lineNumber: line, text: `needle ${"x".repeat(800)}` })}\n`);
  }
  const parsed = c.finish();
  assert.equal(parsed.matchCount, 100);
  assert.equal(parsed.omittedMatches, 0);
  assert.ok(parsed.metadataOmitted > 0);
  assert.ok(parsed.matches.length < 100);
  assert.ok(Buffer.byteLength(JSON.stringify(parsed.matches)) <= MAX_METADATA_BYTES);
  assert.ok(parsed.previewBytes <= MAX_PREVIEW_BYTES);
});

test("collector keeps context metadata under the budget and reports omitted context", () => {
  const c = collector(200);
  c.pushStdout(`${contextRecord({ line: 1, text: "before ".repeat(120) })}\n`);
  c.pushStdout(`${matchRecord({ lineNumber: 2, text: `needle ${"x".repeat(900)}` })}\n`);
  for (let line = 3; line < 30; line += 1) {
    c.pushStdout(`${contextRecord({ line, text: `after ${"y".repeat(900)}` })}\n`);
  }
  const parsed = c.finish();
  assert.ok(Buffer.byteLength(JSON.stringify(parsed.matches)) <= MAX_METADATA_BYTES);
  const first = parsed.matches[0];
  assert.ok(first);
  assert.ok(first.context.length > 0);
  assert.ok(parsed.contextOmitted > 0);
  assert.equal(first.context[0]?.text.startsWith("before"), true);
});

test("collector bounds preview to 2000 lines and 50 KiB while retaining full formatted records", () => {
  const lines = collector(200);
  for (let line = 1; line <= 200; line += 1) {
    lines.pushStdout(`${matchRecord({ path: "a.txt", lineNumber: line, text: "needle" })}\n`);
    for (let extra = 1; extra <= 10; extra += 1) {
      lines.pushStdout(`${contextRecord({ path: "a.txt", line: line * 11 + extra, text: "x" })}\n`);
    }
  }
  const byLines = lines.finish();
  assert.equal(byLines.previewOverflow, true);
  assert.equal(byLines.previewLines, MAX_PREVIEW_LINES);
  assert.ok(byLines.previewBytes <= MAX_PREVIEW_BYTES);
  assert.equal(byLines.previewText.split("\n").length, MAX_PREVIEW_LINES);
  assert.ok(byLines.formattedLines > MAX_PREVIEW_LINES);
  assert.ok(byLines.formattedBytes <= MAX_FORMATTED_BYTES);
  assert.ok(byLines.rawText.length > 0);

  const bytes = collector(200);
  for (let line = 1; line <= 200; line += 1) {
    bytes.pushStdout(`${matchRecord({ path: "a.txt", lineNumber: line, text: `needle ${"z".repeat(200)}` })}\n`);
    bytes.pushStdout(`${contextRecord({ path: "a.txt", line: line + 1000, text: "c".repeat(200) })}\n`);
    bytes.pushStdout(`${contextRecord({ path: "a.txt", line: line + 2000, text: "c".repeat(200) })}\n`);
  }
  const byBytes = bytes.finish();
  assert.equal(byBytes.previewOverflow, true);
  assert.ok(byBytes.previewLines < MAX_PREVIEW_LINES);
  assert.ok(byBytes.previewBytes <= MAX_PREVIEW_BYTES);
  assert.ok(byBytes.formattedLines > byBytes.previewLines);
});

test("collector marks malformed JSON and unsupported records as invalid", () => {
  const c = collector();
  c.pushStdout("{not json}\n");
  c.pushStdout(`${JSON.stringify({ type: "unknown", data: {} })}\n`);
  c.pushStdout(`${JSON.stringify({ type: "match", data: { path: { text: "a" }, lines: { text: "x\\n" }, line_number: "bad" } })}\n`);
  c.pushStdout(`${matchRecord({ text: "needle" })}\n`);
  const parsed = c.finish();
  assert.equal(parsed.invalidRecords, 3);
  assert.equal(parsed.matchCount, 1);
  assert.equal(parsed.matches[0]?.text, "needle");
});

test("collector validates line numbers and submatch ranges against original line bytes", () => {
  const c = collector(50);
  const record = (data: Record<string, unknown>) =>
    `${JSON.stringify({ type: "match", data })}\n`;
  const base64 = Buffer.from("é needle\n", "utf8").toString("base64");
  const invalid = [
    record({
      path: { text: "a.txt" },
      lines: { text: "needle\n" },
      line_number: 0,
      submatches: [{ start: 0, end: 6 }],
    }),
    record({
      path: { text: "a.txt" },
      lines: { text: "needle\n" },
      line_number: 1,
      submatches: [{ start: 0 }],
    }),
    record({
      path: { text: "a.txt" },
      lines: { text: "needle\n" },
      line_number: 1,
      submatches: [{ start: 5, end: 4 }],
    }),
    record({
      path: { text: "a.txt" },
      lines: { text: "needle\n" },
      line_number: 1,
      submatches: [{ start: 0, end: 8 }],
    }),
    record({
      path: { text: "a.txt" },
      lines: { text: "é needle\n" },
      line_number: 1,
      submatches: [{ start: 3, end: 11 }],
    }),
    record({
      path: { text: "a.txt" },
      lines: { bytes: base64 },
      line_number: 1,
      submatches: [{ start: 3, end: 11 }],
    }),
    record({
      path: { text: "a.txt" },
      lines: { text: "abc\n" },
      line_number: 1,
      submatches: [{ start: 4, end: 5 }],
    }),
    record({
      path: { text: "a.txt" },
      lines: { text: "abc\n" },
      line_number: 1,
      submatches: [{ start: 3, end: 2 }],
    }),
  ];
  for (const line of invalid) c.pushStdout(line);
  c.pushStdout(record({
    path: { text: "a.txt" },
    lines: { bytes: base64 },
    line_number: 1,
    submatches: [{ start: 3, end: 9 }],
  }));
  c.pushStdout(record({
    path: { text: "a.txt" },
    lines: { text: "abc\n" },
    line_number: 1,
    submatches: [{ start: 0, end: 0 }, { start: 4, end: 4 }],
  }));
  const parsed = c.finish();
  assert.equal(parsed.invalidRecords, invalid.length);
  assert.equal(parsed.matchCount, 2);
  assert.equal(parsed.matches[0]?.text, "é needle");
  assert.equal(parsed.matches[0]?.column, 4);
  assert.equal(parsed.matches[1]?.text, "abc");
  assert.equal(parsed.matches[1]?.column, 1);
});

test("collector rejects malformed begin, end, and summary payloads", () => {
  const c = collector();
  const malformed = [
    JSON.stringify({ type: "begin", data: {} }),
    JSON.stringify({ type: "begin", data: { path: { text: 42 } } }),
    JSON.stringify({ type: "end", data: { path: { text: "a.txt" } } }),
    JSON.stringify({ type: "end", data: { path: { text: "a.txt" }, stats: {} } }),
    JSON.stringify({ type: "end", data: { path: { text: "a.txt" }, stats: { ...JSON.parse(summaryRecord()).data.stats, elapsed: "bad" } } }),
    JSON.stringify({ type: "summary", data: {} }),
    JSON.stringify({ type: "summary", data: { elapsed_total: {}, stats: {} } }),
  ];
  for (const record of malformed) c.pushStdout(`${record}\n`);
  c.pushStdout(`${beginRecord()}\n${endRecord()}\n${summaryRecord()}\n`);
  const parsed = c.finish();
  assert.equal(parsed.invalidRecords, malformed.length);
});

test("collector associates same-file context by line distance and requested range", () => {
  const c = new RgResultCollector({ query: "needle", searchPaths: ["."], maxMatches: 50, context: 2 });
  c.pushStdout(`${beginRecord("a.txt")}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 1, text: "before first" })}\n`);
  c.pushStdout(`${matchRecord({ path: "a.txt", lineNumber: 2, text: "needle one" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 3, text: "after first" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 4, text: "after first two" })}\n`);
  c.pushStdout(`${contextRecord({ path: "b.txt", line: 1, text: "other file" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 18, text: "before second far" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 19, text: "before second near" })}\n`);
  c.pushStdout(`${matchRecord({ path: "a.txt", lineNumber: 20, text: "needle two" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 21, text: "after second" })}\n`);
  c.pushStdout(`${endRecord("a.txt")}\n`);
  const parsed = c.finish();
  assert.deepEqual(
    parsed.matches.map((match) => ({ line: match.line, context: match.context.map((entry) => entry.line) })),
    [
      { line: 2, context: [1, 3, 4] },
      { line: 20, context: [18, 19, 21] },
    ],
  );
});

test("collector associates overlapping context windows with both matches", () => {
  const c = new RgResultCollector({ query: "needle", searchPaths: ["."], maxMatches: 50, context: 2 });
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 3, text: "before five" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 4, text: "before four" })}\n`);
  c.pushStdout(`${matchRecord({ path: "a.txt", lineNumber: 5, text: "needle five" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 6, text: "shared six" })}\n`);
  c.pushStdout(`${matchRecord({ path: "a.txt", lineNumber: 7, text: "needle seven" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 8, text: "after eight" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 9, text: "after nine" })}\n`);
  const parsed = c.finish();
  assert.deepEqual(
    parsed.matches.map((match) => ({
      line: match.line,
      context: match.context.map((entry) => ({ line: entry.line, text: entry.text })),
    })),
    [
      {
        line: 5,
        context: [
          { line: 3, text: "before five" },
          { line: 4, text: "before four" },
          { line: 6, text: "shared six" },
        ],
      },
      {
        line: 7,
        context: [
          { line: 6, text: "shared six" },
          { line: 8, text: "after eight" },
          { line: 9, text: "after nine" },
        ],
      },
    ],
  );
});

test("collector bounds pending context work and explicitly accounts for evictions", () => {
  const c = new RgResultCollector({
    query: "needle",
    searchPaths: ["."],
    maxMatches: 1,
    context: 1_000_000,
  });
  const contextLines = 50_000;
  const parts: string[] = [];
  for (let line = 1; line <= contextLines; line += 1) {
    parts.push(contextRecord({ path: "a.txt", line, text: `context ${line} ${"x".repeat(20)}` }));
  }
  parts.push(matchRecord({ path: "a.txt", lineNumber: contextLines + 1, text: "needle" }));
  const started = performance.now();
  c.pushStdout(`${parts.join("\n")}\n`);
  const parsed = c.finish();
  const elapsed = performance.now() - started;
  assert.equal(parsed.matchCount, 1);
  const context = parsed.matches[0]?.context.length ?? 0;
  assert.ok(context > 0);
  assert.equal(parsed.contextOmitted, contextLines - context);
  assert.ok(Buffer.byteLength(JSON.stringify(parsed.matches)) <= MAX_METADATA_BYTES);
  assert.ok(elapsed < 2_000, `pending context took ${Math.round(elapsed)}ms`);
});

test("collector isolates repeated begin and end visits for the same path", () => {
  const c = new RgResultCollector({ query: "needle", searchPaths: ["."], maxMatches: 50, context: 1 });
  c.pushStdout(`${beginRecord("a.txt")}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 1, text: "before" })}\n`);
  c.pushStdout(`${matchRecord({ path: "a.txt", lineNumber: 2, text: "needle" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 3, text: "after" })}\n`);
  c.pushStdout(`${endRecord("a.txt")}\n`);
  c.pushStdout(`${beginRecord("a.txt")}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 1, text: "before" })}\n`);
  c.pushStdout(`${matchRecord({ path: "a.txt", lineNumber: 2, text: "needle" })}\n`);
  c.pushStdout(`${contextRecord({ path: "a.txt", line: 3, text: "after" })}\n`);
  c.pushStdout(`${endRecord("a.txt")}\n`);
  const parsed = c.finish();
  assert.equal(parsed.matchCount, 2);
  assert.equal(parsed.contextOmitted, 0);
  assert.deepEqual(
    parsed.matches.map((match) => ({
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

test("collector counts actual preview lines for paths or text containing newlines", () => {
  const c = collector(50);
  for (let line = 1; line <= 5; line += 1) {
    c.pushStdout(`${matchRecord({ path: `a\nb-${line}.txt`, lineNumber: 1, text: "needle" })}\n`);
  }
  c.pushStdout(`${matchRecord({ path: "content.txt", lineNumber: 1, text: "needle\nsecond" })}\n`);
  const parsed = c.finish();
  assert.equal(parsed.previewOverflow, false);
  assert.equal(parsed.previewLines, 12);
  assert.equal(parsed.previewText.split("\n").length, 12);
});

test("collector truncates formatted output at its cap and counts omitted records", () => {
  const c = new RgResultCollector({
    query: "needle",
    searchPaths: ["."],
    maxMatches: 200,
    maxFormattedBytes: 120,
  });
  for (let line = 1; line <= 20; line += 1) {
    c.pushStdout(`${matchRecord({ lineNumber: line, text: `needle ${"x".repeat(20)}` })}\n`);
  }
  const parsed = c.finish();
  assert.equal(parsed.formattedTruncated, true);
  assert.ok(parsed.formattedBytes <= 120);
  assert.ok(parsed.formattedLines > 0);
  assert.ok(parsed.formattedLines < 20);
  assert.equal(parsed.formattedOmittedRecords, 20 - parsed.formattedLines);
  assert.ok(parsed.rawText.length > parsed.formattedBytes);
});
