import { arr, compile, int, nullable, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";

const KIB = 1024;
const MIB = 1024 * KIB;

export const MAX_RECORD_BYTES = MIB;
export const MAX_STDOUT_BYTES = 8 * MIB;
export const MAX_STDERR_BYTES = 4 * KIB;
export const MAX_PREVIEW_BYTES = 50 * KIB;
export const MAX_PREVIEW_LINES = 2000;
export const MAX_EXCERPT_BYTES = KIB;
export const MAX_METADATA_BYTES = 20_000;
export const MAX_FORMATTED_BYTES = 8 * MIB;
export const MAX_PATH_BYTES = 512;
export const MAX_QUERY_BYTES = 512;
export const MAX_SEARCH_PATHS = 20;
export const MAX_SEARCH_PATH_BYTES = 256;

export type RgContextLine = {
  line: number;
  text: string;
};

export type RgMatch = {
  path: string;
  line: number;
  column: number;
  text: string;
  context: RgContextLine[];
};

export type RgLimit = {
  kind: "record" | "stdout";
  limitBytes: number;
  recordNumber?: number;
};

export type RgTruncationStats = {
  previewLines: number;
  previewBytes: number;
  maxPreviewLines: number;
  maxPreviewBytes: number;
  previewTruncated: boolean;
  formattedLines: number;
  formattedBytes: number;
  maxFormattedBytes: number;
  formattedTruncated: boolean;
};

export type RgDetails = {
  query: string;
  searchedPaths: string[];
  matchCount: number;
  truncated: boolean;
  matches: RgMatch[];
  omittedMatches: number;
  metadataOmitted: number;
  contextOmitted: number;
  shortenedLines: number;
  invalidRecords: number;
  incomplete: boolean;
  truncation?: RgTruncationStats;
  fullOutputPath?: string;
  rawOutputPath?: string;
  limit?: RgLimit;
  errorCode?:
    | "no_environment"
    | "invalid_arguments"
    | "capture_limit"
    | "exit_code"
    | "missing_rg"
    | "timeout"
    | "execution_error"
    | "temp_cleanup_failed";
  exitCode?: number;
  stderr?: string;
  stderrTruncated?: boolean;
  cleanupError?: string;
};

export type ParsedCapture = {
  query: string;
  searchPaths: string[];
  limit?: RgLimit;
  matchCount: number;
  matches: RgMatch[];
  omittedMatches: number;
  metadataOmitted: number;
  contextOmitted: number;
  shortenedLines: number;
  invalidRecords: number;
  previewText: string;
  previewLines: number;
  previewBytes: number;
  previewOverflow: boolean;
  formattedText: string;
  formattedBytes: number;
  formattedLines: number;
  formattedTruncated: boolean;
  formattedOmittedRecords: number;
  rawText: string;
};

type RgMatchData = {
  path: string;
  line: number;
  column: number;
  text: string;
  submatches: { start: number; end: number }[];
};

type PendingContextEntry = {
  visitId: number;
  path: string;
  entry: RgContextLine;
  bytes: number;
};

const TextField = union([obj({ text: str() }, { open: true }), obj({ bytes: str() }, { open: true })]);
const MatchRecord = obj(
  {
    type: oneOf(["match", "context"]),
    data: obj(
      {
        path: TextField,
        lines: TextField,
        line_number: int({ minimum: 1 }),
        submatches: opt(
          nullable(
            arr(
              obj(
                { start: int({ minimum: 0 }), end: int({ minimum: 0 }) },
                { open: true },
              ),
            ),
          ),
        ),
      },
      { open: true },
    ),
  },
  { open: true },
);
const matchRecordValidator = compile(MatchRecord);
type MatchRecordValue = Static<typeof MatchRecord>;
const envelopeValidator = compile(obj({ type: str() }, { open: true }));
const ElapsedRecord = obj(
  { secs: int({ minimum: 0 }), nanos: int({ minimum: 0 }), human: str() },
  { open: true },
);
const StatsRecord = obj(
  {
    elapsed: ElapsedRecord,
    searches: int({ minimum: 0 }),
    searches_with_match: int({ minimum: 0 }),
    bytes_searched: int({ minimum: 0 }),
    bytes_printed: int({ minimum: 0 }),
    matched_lines: int({ minimum: 0 }),
    matches: int({ minimum: 0 }),
  },
  { open: true },
);
const BeginRecord = obj(
  { type: oneOf(["begin"]), data: obj({ path: TextField }, { open: true }) },
  { open: true },
);
const EndRecord = obj(
  {
    type: oneOf(["end"]),
    data: obj(
      {
        path: TextField,
        binary_offset: opt(nullable(int({ minimum: 0 }))),
        stats: StatsRecord,
      },
      { open: true },
    ),
  },
  { open: true },
);
const SummaryRecord = obj(
  {
    type: oneOf(["summary"]),
    data: obj({ elapsed_total: ElapsedRecord, stats: StatsRecord }, { open: true }),
  },
  { open: true },
);
const beginRecordValidator = compile(BeginRecord);
const endRecordValidator = compile(EndRecord);
const summaryRecordValidator = compile(SummaryRecord);

export function windowText(buffer: Buffer, start: number, end: number): string {
  let from = Math.max(0, Math.min(start, buffer.length));
  let to = Math.max(from, Math.min(end, buffer.length));
  while (from < to && (buffer[from]! & 0xc0) === 0x80) from++;
  while (to < buffer.length && to > from && (buffer[to]! & 0xc0) === 0x80) to--;
  return buffer.subarray(from, to).toString("utf8");
}

export function shortText(value: string, maxBytes: number): string {
  const buffer = Buffer.from(value);
  if (buffer.length <= maxBytes) return value;
  if (maxBytes <= 3) return windowText(buffer, 0, Math.max(0, maxBytes));
  return `${windowText(buffer, 0, maxBytes - 3)}...`;
}

export function linePreview(value: string, submatches: { start: number }[] = []): string {
  const buffer = Buffer.from(value);
  if (buffer.length <= MAX_EXCERPT_BYTES) return value;
  if (submatches.length === 0) return shortText(value, MAX_EXCERPT_BYTES);
  const windows = submatches.slice(0, 3).map((match) => {
    const start = Math.max(0, Math.min(match.start - 120, buffer.length));
    const end = Math.min(buffer.length, match.start + 200);
    const excerpt = windowText(buffer, start, end);
    return `[match byte column ${match.start + 1}] ${start > 0 ? "..." : ""}${excerpt}${end < buffer.length ? "..." : ""}`;
  });
  return shortText(windows.join(" | "), MAX_EXCERPT_BYTES);
}

function countLineBreaks(value: string): number {
  let count = 0;
  let index = value.indexOf("\n");
  while (index !== -1) {
    count += 1;
    index = value.indexOf("\n", index + 1);
  }
  return count;
}

function parseMatchData(record: MatchRecordValue): RgMatchData | undefined {
  const submatches = (record.data.submatches ?? [])
    .filter((submatch): submatch is { start: number; end: number } => submatch !== null)
    .map((submatch) => ({ start: submatch.start, end: submatch.end }));
  const path =
    "text" in record.data.path
      ? record.data.path.text
      : Buffer.from(record.data.path.bytes, "base64").toString("utf8");
  const lines =
    "text" in record.data.lines
      ? { text: record.data.lines.text, byteLength: Buffer.byteLength(record.data.lines.text, "utf8") }
      : (() => {
          const buffer = Buffer.from(record.data.lines.bytes, "base64");
          return { text: buffer.toString("utf8"), byteLength: buffer.length };
        })();
  for (const submatch of submatches) {
    if (submatch.start > submatch.end || submatch.end > lines.byteLength) return undefined;
  }
  return {
    path,
    line: record.data.line_number,
    column: (submatches[0]?.start ?? 0) + 1,
    text: lines.text.replace(/\n$/, ""),
    submatches,
  };
}

/**
 * Streaming collector for ripgrep's JSON lines. It keeps bounded preview and metadata,
 * retains a bounded raw capture for optional temp files, and never buffers past a cap.
 */
export class RgResultCollector {
  readonly query: string;
  readonly searchPaths: string[];
  readonly maxMatches: number;
  private readonly contextRange: number;
  private readonly maxFormattedBytes: number;

  private limitInfo: RgLimit | undefined;
  private rawChunks: string[] = [];
  private totalStdoutBytes = 0;
  private previousEndedHighSurrogate = false;
  private recordBuffer = "";
  private recordBytes = 0;
  private recordEndedHighSurrogate = false;
  private recordsSeen = 0;

  private stderrChunks: string[] = [];
  private stderrByteCount = 0;
  private stderrWasTruncated = false;

  private formattedChunks: string[] = [];
  private formattedByteCount = 0;
  private formattedLineCount = 0;
  private formattedWasTruncated = false;
  private formattedDroppedRecords = 0;

  private previewLineList: string[] = [];
  private previewLineCount = 0;
  private previewByteCount = 0;
  private previewWasOverflowing = false;

  private totalMatchCount = 0;
  private selectedMatches: RgMatch[] = [];
  private metadataByteCount = 2;
  private metadataWasOmitted = 0;
  private contextRecordCount = 0;
  private shortenedLineCount = 0;
  private invalidRecordCount = 0;
  private visitId = 0;
  private pendingContextEntries: PendingContextEntry[] = [];
  private pendingContextHead = 0;
  private pendingContextBytes = 0;
  private selectedMatchPaths: string[] = [];
  private selectedMatchVisits: number[] = [];

  constructor(options: {
    query: string;
    searchPaths: readonly string[];
    maxMatches: number;
    context?: number;
    maxFormattedBytes?: number;
  }) {
    this.query = options.query;
    this.searchPaths = [...options.searchPaths];
    this.maxMatches = options.maxMatches;
    this.contextRange = options.context ?? Number.POSITIVE_INFINITY;
    this.maxFormattedBytes = options.maxFormattedBytes ?? MAX_FORMATTED_BYTES;
  }

  get limit(): RgLimit | undefined {
    return this.limitInfo;
  }

  get stderr(): { text: string; truncated: boolean } {
    return { text: this.stderrChunks.join(""), truncated: this.stderrWasTruncated };
  }

  pushStdout(chunk: string): void {
    if (chunk === "" || this.limitInfo !== undefined) return;
    const bytes = this.utf8ChunkBytes(chunk);
    if (this.totalStdoutBytes + bytes > MAX_STDOUT_BYTES) {
      this.limitInfo = { kind: "stdout", limitBytes: MAX_STDOUT_BYTES };
      this.discardCapture();
      return;
    }
    this.totalStdoutBytes += bytes;
    this.rawChunks.push(chunk);

    let start = 0;
    while (start < chunk.length && this.limitInfo === undefined) {
      const newline = chunk.indexOf("\n", start);
      if (newline === -1) {
        this.appendRecord(chunk.slice(start));
        break;
      }
      this.appendRecord(chunk.slice(start, newline));
      this.processRecord();
      start = newline + 1;
    }
  }

  pushStderr(chunk: string): void {
    if (chunk === "" || this.stderrWasTruncated) return;
    const buffer = Buffer.from(chunk);
    const remaining = MAX_STDERR_BYTES - this.stderrByteCount;
    if (remaining <= 0) {
      this.stderrWasTruncated = true;
      return;
    }
    if (buffer.length <= remaining) {
      this.stderrChunks.push(chunk);
      this.stderrByteCount += buffer.length;
      return;
    }
    const kept = windowText(buffer, 0, remaining);
    if (kept !== "") {
      this.stderrChunks.push(kept);
      this.stderrByteCount += Buffer.byteLength(kept);
    }
    this.stderrWasTruncated = true;
  }

  finish(): ParsedCapture {
    if (this.limitInfo === undefined && this.recordBuffer !== "") this.processRecord();
    this.recordBuffer = "";
    this.recordBytes = 0;

    if (this.limitInfo !== undefined) {
      return {
        query: this.query,
        searchPaths: this.searchPaths,
        limit: this.limitInfo,
        matchCount: 0,
        matches: [],
        omittedMatches: 0,
        metadataOmitted: 0,
        contextOmitted: 0,
        shortenedLines: 0,
        invalidRecords: 0,
        previewText: "",
        previewLines: 0,
        previewBytes: 0,
        previewOverflow: false,
        formattedText: "",
        formattedBytes: 0,
        formattedLines: 0,
        formattedTruncated: false,
        formattedOmittedRecords: 0,
        rawText: "",
      };
    }

    const rawText = this.rawChunks.join("");
    return {
      query: this.query,
      searchPaths: this.searchPaths,
      matchCount: this.totalMatchCount,
      matches: this.selectedMatches,
      omittedMatches: Math.max(0, this.totalMatchCount - this.maxMatches),
      metadataOmitted: this.metadataWasOmitted,
      contextOmitted: this.computeContextOmitted(rawText),
      shortenedLines: this.shortenedLineCount,
      invalidRecords: this.invalidRecordCount,
      previewText: this.previewLineList.join("\n"),
      previewLines: this.previewLineCount,
      previewBytes: this.previewByteCount,
      previewOverflow: this.previewWasOverflowing,
      formattedText: this.formattedChunks.join(""),
      formattedBytes: this.formattedByteCount,
      formattedLines: this.formattedLineCount,
      formattedTruncated: this.formattedWasTruncated,
      formattedOmittedRecords: this.formattedDroppedRecords,
      rawText,
    };
  }

  private computeContextOmitted(rawText: string): number {
    if (this.contextRange <= 0 || this.contextRecordCount === 0 || this.selectedMatches.length === 0) {
      return 0;
    }
    let included = 0;
    const matchesByPath = new Map<string, Map<number, number[]>>();
    for (let index = 0; index < this.selectedMatches.length; index += 1) {
      const match = this.selectedMatches[index]!;
      const path = this.selectedMatchPaths[index]!;
      const visitId = this.selectedMatchVisits[index]!;
      const byVisit = matchesByPath.get(path) ?? new Map<number, number[]>();
      const lines = byVisit.get(visitId) ?? [];
      lines.push(match.line);
      byVisit.set(visitId, lines);
      matchesByPath.set(path, byVisit);
      included += match.context.length;
    }

    let eligible = 0;
    let visitId = 0;
    let covered = 0;
    const countContext = (rawLine: string): void => {
      if (rawLine.trim() === "") return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        return;
      }
      if (!envelopeValidator.check(parsed)) return;
      if (parsed.type === "begin") {
        if (beginRecordValidator.check(parsed)) visitId += 1;
        return;
      }
      if (parsed.type === "end") {
        if (endRecordValidator.check(parsed)) visitId += 1;
        return;
      }
      if (parsed.type !== "context" || !matchRecordValidator.check(parsed)) return;
      const data = parseMatchData(parsed);
      if (data === undefined) return;
      const matchLines = matchesByPath.get(data.path)?.get(visitId);
      if (matchLines === undefined) return;
      for (const matchLine of matchLines) {
        if (this.isWithinContextRange(data.line, matchLine)) eligible += 1;
      }
    };

    while (covered <= rawText.length) {
      const newline = rawText.indexOf("\n", covered);
      if (newline === -1) {
        countContext(rawText.slice(covered));
        break;
      }
      countContext(rawText.slice(covered, newline));
      covered = newline + 1;
      if (covered === rawText.length) break;
    }

    return Math.max(0, eligible - included);
  }

  private utf8ChunkBytes(chunk: string): number {
    const first = chunk.charCodeAt(0);
    const last = chunk.charCodeAt(chunk.length - 1);
    const pairAdjust = this.previousEndedHighSurrogate && first >= 0xdc00 && first <= 0xdfff ? 2 : 0;
    this.previousEndedHighSurrogate = last >= 0xd800 && last <= 0xdbff;
    return Buffer.byteLength(chunk) - pairAdjust;
  }

  private appendRecord(part: string): void {
    if (this.limitInfo !== undefined || part === "") return;
    const first = part.charCodeAt(0);
    const last = part.charCodeAt(part.length - 1);
    const pairAdjust = this.recordEndedHighSurrogate && first >= 0xdc00 && first <= 0xdfff ? 2 : 0;
    this.recordEndedHighSurrogate = last >= 0xd800 && last <= 0xdbff;
    const bytes = Buffer.byteLength(part) - pairAdjust;
    if (this.recordBytes + bytes > MAX_RECORD_BYTES) {
      this.limitInfo = {
        kind: "record",
        limitBytes: MAX_RECORD_BYTES,
        recordNumber: this.recordsSeen + 1,
      };
      this.discardCapture();
      return;
    }
    this.recordBuffer += part;
    this.recordBytes += bytes;
  }

  private discardCapture(): void {
    this.rawChunks = [];
    this.totalStdoutBytes = 0;
    this.previousEndedHighSurrogate = false;
    this.recordBuffer = "";
    this.recordBytes = 0;
    this.recordEndedHighSurrogate = false;
    this.recordsSeen = 0;
    this.formattedChunks = [];
    this.formattedByteCount = 0;
    this.formattedLineCount = 0;
    this.formattedWasTruncated = false;
    this.formattedDroppedRecords = 0;
    this.previewLineList = [];
    this.previewLineCount = 0;
    this.previewByteCount = 0;
    this.previewWasOverflowing = false;
    this.totalMatchCount = 0;
    this.selectedMatches = [];
    this.selectedMatchPaths = [];
    this.selectedMatchVisits = [];
    this.visitId = 0;
    this.metadataByteCount = 2;
    this.metadataWasOmitted = 0;
    this.contextRecordCount = 0;
    this.shortenedLineCount = 0;
    this.invalidRecordCount = 0;
    this.pendingContextEntries = [];
    this.pendingContextHead = 0;
    this.pendingContextBytes = 0;
  }

  private processRecord(): void {
    if (this.limitInfo !== undefined) return;
    const rawLine = this.recordBuffer;
    this.recordBuffer = "";
    this.recordBytes = 0;
    this.recordEndedHighSurrogate = false;
    if (rawLine.trim() === "") return;
    this.recordsSeen += 1;

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      this.invalidRecordCount += 1;
      return;
    }
    if (!envelopeValidator.check(parsed)) {
      this.invalidRecordCount += 1;
      return;
    }
    if (parsed.type === "begin") {
      if (!beginRecordValidator.check(parsed)) {
        this.invalidRecordCount += 1;
        return;
      }
      this.beginVisit();
      return;
    }
    if (parsed.type === "end") {
      if (!endRecordValidator.check(parsed)) {
        this.invalidRecordCount += 1;
        return;
      }
      this.endVisit();
      return;
    }
    if (parsed.type === "summary") {
      if (!summaryRecordValidator.check(parsed)) this.invalidRecordCount += 1;
      return;
    }
    if (parsed.type !== "match" && parsed.type !== "context") {
      this.invalidRecordCount += 1;
      return;
    }
    if (!matchRecordValidator.check(parsed)) {
      this.invalidRecordCount += 1;
      return;
    }
    const data = parseMatchData(parsed);
    if (data === undefined) {
      this.invalidRecordCount += 1;
      return;
    }
    if (parsed.type === "match") {
      this.handleMatch(data);
    } else {
      this.contextRecordCount += 1;
      this.handleContext(data);
    }
  }

  private handleMatch(data: RgMatchData): void {
    this.totalMatchCount += 1;
    this.appendFormatted(`${data.path}:${data.line}:${data.column}:${data.text}`);

    if (this.totalMatchCount <= this.maxMatches) {
      const preview = linePreview(data.text, data.submatches);
      if (preview !== data.text || Buffer.byteLength(data.path) > MAX_PATH_BYTES) {
        this.shortenedLineCount += 1;
      }
      const match: RgMatch = {
        path: shortText(data.path, MAX_PATH_BYTES),
        line: data.line,
        column: data.column,
        text: preview,
        context: [],
      };
      const matchBytes = Buffer.byteLength(JSON.stringify(match));
      const cost = matchBytes + (this.selectedMatches.length > 0 ? 1 : 0);
      if (this.metadataByteCount + cost <= MAX_METADATA_BYTES) {
        this.selectedMatches.push(match);
        this.selectedMatchPaths.push(data.path);
        this.selectedMatchVisits.push(this.visitId);
        this.metadataByteCount += cost;
        this.attachPendingContext(match, data.path, data.line);
      } else {
        this.metadataWasOmitted += 1;
      }
      this.addPreview(`${shortText(data.path, MAX_PATH_BYTES)}:${data.line}:${data.column}:${preview}`);
    }
    this.prunePendingContextForFuture(data.line);
  }

  private beginVisit(): void {
    this.clearPendingContext();
    this.visitId += 1;
  }

  private endVisit(): void {
    this.clearPendingContext();
    this.visitId += 1;
  }

  private handleContext(data: RgMatchData): void {
    this.appendFormatted(`${data.path}-${data.line}- ${data.text}`);
    const selected = this.totalMatchCount <= this.maxMatches;
    let preview: string | undefined;
    if (selected) {
      preview = linePreview(data.text);
      if (preview !== data.text || Buffer.byteLength(data.path) > MAX_PATH_BYTES) {
        this.shortenedLineCount += 1;
      }
      this.addPreview(`${shortText(data.path, MAX_PATH_BYTES)}-${data.line}- ${preview}`);
    }

    const entry: RgContextLine = {
      line: data.line,
      text: preview ?? linePreview(data.text),
    };
    if (this.contextRange > 0) {
      for (let index = 0; index < this.selectedMatches.length; index += 1) {
        if (this.selectedMatchVisits[index] !== this.visitId) continue;
        if (this.selectedMatchPaths[index] !== data.path) continue;
        const match = this.selectedMatches[index]!;
        if (!this.isWithinContextRange(data.line, match.line)) continue;
        this.appendContextToMatch(match, entry);
      }
      if (this.totalMatchCount < this.maxMatches) {
        this.evictExpiredPending(data.line + 1 - this.contextRange);
        this.pushPendingContext(this.visitId, data.path, entry);
      }
    }
  }

  private isWithinContextRange(line: number, matchLine: number): boolean {
    const distance = Math.abs(line - matchLine);
    return distance > 0 && distance <= this.contextRange;
  }

  private appendContextToMatch(match: RgMatch, entry: RgContextLine): boolean {
    const entryBytes = Buffer.byteLength(JSON.stringify(entry));
    const delta = entryBytes + (match.context.length > 0 ? 1 : 0);
    if (this.metadataByteCount + delta > MAX_METADATA_BYTES) return false;
    match.context.push(entry);
    this.metadataByteCount += delta;
    return true;
  }

  private attachPendingContext(match: RgMatch, path: string, line: number): void {
    for (let index = this.pendingContextHead; index < this.pendingContextEntries.length; index += 1) {
      const pending = this.pendingContextEntries[index]!;
      if (pending.visitId !== this.visitId) continue;
      if (pending.path !== path) continue;
      if (!this.isWithinContextRange(pending.entry.line, line)) continue;
      this.appendContextToMatch(match, pending.entry);
    }
  }

  private evictExpiredPending(minLine: number): void {
    if (!Number.isFinite(minLine)) return;
    while (this.pendingContextHead < this.pendingContextEntries.length) {
      const pending = this.pendingContextEntries[this.pendingContextHead]!;
      if (pending.entry.line >= minLine) break;
      this.dropPendingHead();
    }
    this.compactPendingContext();
  }

  private pushPendingContext(visitId: number, path: string, entry: RgContextLine): void {
    const bytes = Buffer.byteLength(JSON.stringify(entry)) + Buffer.byteLength(path) + 1;
    if (bytes > MAX_METADATA_BYTES) return;
    while (
      this.pendingContextHead < this.pendingContextEntries.length &&
      this.pendingContextBytes + bytes > MAX_METADATA_BYTES
    ) {
      this.dropPendingHead();
    }
    this.compactPendingContext();
    if (this.pendingContextBytes + bytes <= MAX_METADATA_BYTES) {
      this.pendingContextEntries.push({ visitId, path, entry, bytes });
      this.pendingContextBytes += bytes;
    }
  }

  private dropPendingHead(): void {
    const pending = this.pendingContextEntries[this.pendingContextHead]!;
    this.pendingContextHead += 1;
    this.pendingContextBytes -= pending.bytes;
  }

  private compactPendingContext(): void {
    if (this.pendingContextHead === 0) return;
    if (this.pendingContextHead === this.pendingContextEntries.length) {
      this.pendingContextEntries = [];
      this.pendingContextHead = 0;
      return;
    }
    if (
      this.pendingContextHead >= 256 &&
      this.pendingContextHead * 2 >= this.pendingContextEntries.length
    ) {
      this.pendingContextEntries = this.pendingContextEntries.slice(this.pendingContextHead);
      this.pendingContextHead = 0;
    }
  }

  private clearPendingContext(): void {
    this.pendingContextEntries = [];
    this.pendingContextHead = 0;
    this.pendingContextBytes = 0;
  }

  private prunePendingContextForFuture(matchLine: number): void {
    if (!Number.isFinite(this.contextRange)) return;
    this.evictExpiredPending(matchLine + 1 - this.contextRange);
  }

  private addPreview(line: string): void {
    if (this.previewWasOverflowing) return;
    const linesAdded = 1 + countLineBreaks(line);
    const addition = Buffer.byteLength(line) + (this.previewLineCount > 0 ? 1 : 0);
    if (
      this.previewLineCount + linesAdded > MAX_PREVIEW_LINES ||
      this.previewByteCount + addition > MAX_PREVIEW_BYTES
    ) {
      this.previewWasOverflowing = true;
      return;
    }
    this.previewLineList.push(line);
    this.previewLineCount += linesAdded;
    this.previewByteCount += addition;
  }

  private appendFormatted(line: string): void {
    if (this.formattedWasTruncated) {
      this.formattedDroppedRecords += 1;
      return;
    }
    const addition = Buffer.byteLength(line) + (this.formattedLineCount > 0 ? 1 : 0);
    if (this.formattedByteCount + addition > this.maxFormattedBytes) {
      this.formattedWasTruncated = true;
      this.formattedDroppedRecords += 1;
      return;
    }
    this.formattedChunks.push(`${this.formattedLineCount > 0 ? "\n" : ""}${line}`);
    this.formattedByteCount += addition;
    this.formattedLineCount += 1;
  }
}
