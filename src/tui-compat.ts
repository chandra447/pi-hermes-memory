/**
 * Local replacements for the text, key, and input helpers the extension used
 * to import from the host terminal UI package. oh-my-pi 19 no longer provides
 * that module, so the extension owns these helpers and keeps the old behavior.
 */

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const zeroWidthCluster = /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Mark}|\p{Surrogate})+$/u;
const combiningMark = /\p{Mark}/u;
const cjkBreak = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}\p{Script_Extensions=Bopomofo}]/u;
const regionalIndicator = /^[\u{1F1E6}-\u{1F1FF}]/u;

export interface RowsView {
  render(width: number): string[];
  invalidate(): void;
}

interface AnsiCode {
  code: string;
  length: number;
}

interface SegmentData {
  segment: string;
}

function extractAnsiCode(text: string, position: number): AnsiCode | null {
  if (position >= text.length || text[position] !== "\x1b") return null;
  const next = text[position + 1];
  if (next === "[") {
    let end = position + 2;
    while (end < text.length && !/[mGKHJ]/.test(text[end])) end++;
    return end < text.length
      ? { code: text.slice(position, end + 1), length: end + 1 - position }
      : null;
  }
  if (next === "]" || next === "_") {
    let end = position + 2;
    while (end < text.length) {
      if (text[end] === "\x07") {
        return { code: text.slice(position, end + 1), length: end + 1 - position };
      }
      if (text[end] === "\x1b" && text[end + 1] === "\\") {
        return { code: text.slice(position, end + 2), length: end + 2 - position };
      }
      end++;
    }
  }
  return null;
}

function isPrintableAscii(text: string): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

function isWideCodePoint(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    code === 0x2329 ||
    code === 0x232a ||
    (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f000 && code <= 0x1faff) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

function graphemeWidth(segment: string): number {
  if (segment === "\t") return 3;
  if (zeroWidthCluster.test(segment)) return 0;
  if (segment.includes("\uFE0F") || segment.includes("\u200D") || regionalIndicator.test(segment)) {
    return 2;
  }
  let width = 0;
  for (const character of segment) {
    const code = character.codePointAt(0);
    if (code === undefined || code === 0xFE0E || combiningMark.test(character)) continue;
    width = Math.max(width, isWideCodePoint(code) ? 2 : 1);
  }
  return width;
}

export function visibleWidth(text: string): number {
  if (text.length === 0) return 0;
  if (isPrintableAscii(text)) return text.length;
  let clean = text.includes("\t") ? text.replace(/\t/g, "   ") : text;
  if (clean.includes("\x1b")) {
    let stripped = "";
    for (let index = 0; index < clean.length;) {
      const ansi = extractAnsiCode(clean, index);
      if (ansi) {
        index += ansi.length;
        continue;
      }
      stripped += clean[index];
      index++;
    }
    clean = stripped;
  }
  let width = 0;
  for (const { segment } of graphemeSegmenter.segment(clean)) width += graphemeWidth(segment);
  return width;
}

function truncateFragmentToWidth(text: string, maxWidth: number): { text: string; width: number } {
  if (maxWidth <= 0 || text.length === 0) return { text: "", width: 0 };
  if (isPrintableAscii(text)) {
    const clipped = text.slice(0, maxWidth);
    return { text: clipped, width: clipped.length };
  }
  let result = "";
  let width = 0;
  let pendingAnsi = "";
  for (let index = 0; index < text.length;) {
    const ansi = extractAnsiCode(text, index);
    if (ansi) {
      pendingAnsi += ansi.code;
      index += ansi.length;
      continue;
    }
    if (text[index] === "\t") {
      if (width + 3 > maxWidth) break;
      result += `${pendingAnsi}\t`;
      pendingAnsi = "";
      width += 3;
      index++;
      continue;
    }
    let end = index;
    while (end < text.length && text[end] !== "\t" && !extractAnsiCode(text, end)) end++;
    for (const { segment } of graphemeSegmenter.segment(text.slice(index, end))) {
      const segmentWidth = graphemeWidth(segment);
      if (width + segmentWidth > maxWidth) return { text: result, width };
      result += pendingAnsi + segment;
      pendingAnsi = "";
      width += segmentWidth;
    }
    index = end;
  }
  return { text: result, width };
}

function finalizeTruncatedResult(
  prefix: string,
  prefixWidth: number,
  ellipsis: string,
  ellipsisWidth: number,
  maxWidth: number,
  pad: boolean,
): string {
  const reset = "\x1b[0m";
  const result = ellipsis.length > 0
    ? `${prefix}${reset}${ellipsis}${reset}`
    : `${prefix}${reset}`;
  return pad ? result + " ".repeat(Math.max(0, maxWidth - prefixWidth - ellipsisWidth)) : result;
}

export function truncateToWidth(text: string, maxWidth: number, ellipsis = "...", pad = false): string {
  if (maxWidth <= 0) return "";
  if (text.length === 0) return pad ? " ".repeat(maxWidth) : "";
  const ellipsisWidth = visibleWidth(ellipsis);
  if (ellipsisWidth >= maxWidth) {
    const textWidth = visibleWidth(text);
    if (textWidth <= maxWidth) return pad ? text + " ".repeat(maxWidth - textWidth) : text;
    const clipped = truncateFragmentToWidth(ellipsis, maxWidth);
    if (clipped.width === 0) return pad ? " ".repeat(maxWidth) : "";
    return finalizeTruncatedResult("", 0, clipped.text, clipped.width, maxWidth, pad);
  }
  if (isPrintableAscii(text)) {
    if (text.length <= maxWidth) return pad ? text + " ".repeat(maxWidth - text.length) : text;
    const targetWidth = maxWidth - ellipsisWidth;
    return finalizeTruncatedResult(text.slice(0, targetWidth), targetWidth, ellipsis, ellipsisWidth, maxWidth, pad);
  }

  const targetWidth = maxWidth - ellipsisWidth;
  let result = "";
  let pendingAnsi = "";
  let visibleSoFar = 0;
  let keptWidth = 0;
  let keepContiguousPrefix = true;
  let overflowed = false;
  let exhaustedInput = false;
  const hasAnsi = text.includes("\x1b");
  const hasTabs = text.includes("\t");

  if (!hasAnsi && !hasTabs) {
    for (const { segment } of graphemeSegmenter.segment(text)) {
      const width = graphemeWidth(segment);
      if (keepContiguousPrefix && keptWidth + width <= targetWidth) {
        result += segment;
        keptWidth += width;
      } else {
        keepContiguousPrefix = false;
      }
      visibleSoFar += width;
      if (visibleSoFar > maxWidth) {
        overflowed = true;
        break;
      }
    }
    exhaustedInput = !overflowed;
  } else {
    let index = 0;
    while (index < text.length) {
      const ansi = extractAnsiCode(text, index);
      if (ansi) {
        pendingAnsi += ansi.code;
        index += ansi.length;
        continue;
      }
      if (text[index] === "\t") {
        if (keepContiguousPrefix && keptWidth + 3 <= targetWidth) {
          if (pendingAnsi) {
            result += pendingAnsi;
            pendingAnsi = "";
          }
          result += "\t";
          keptWidth += 3;
        } else {
          keepContiguousPrefix = false;
          pendingAnsi = "";
        }
        visibleSoFar += 3;
        if (visibleSoFar > maxWidth) {
          overflowed = true;
          break;
        }
        index++;
        continue;
      }
      let end = index;
      while (end < text.length && text[end] !== "\t" && !extractAnsiCode(text, end)) end++;
      for (const { segment } of graphemeSegmenter.segment(text.slice(index, end))) {
        const width = graphemeWidth(segment);
        if (keepContiguousPrefix && keptWidth + width <= targetWidth) {
          if (pendingAnsi) {
            result += pendingAnsi;
            pendingAnsi = "";
          }
          result += segment;
          keptWidth += width;
        } else {
          keepContiguousPrefix = false;
          pendingAnsi = "";
        }
        visibleSoFar += width;
        if (visibleSoFar > maxWidth) {
          overflowed = true;
          break;
        }
      }
      if (overflowed) break;
      index = end;
    }
    exhaustedInput = index >= text.length;
  }

  if (!overflowed && exhaustedInput) {
    return pad ? text + " ".repeat(Math.max(0, maxWidth - visibleSoFar)) : text;
  }
  return finalizeTruncatedResult(result, keptWidth, ellipsis, ellipsisWidth, maxWidth, pad);
}

export function sliceByColumn(line: string, startColumn: number, length: number, strict = false): string {
  if (length <= 0) return "";
  const endColumn = startColumn + length;
  let result = "";
  let currentColumn = 0;
  let index = 0;
  let pendingAnsi = "";
  while (index < line.length) {
    const ansi = extractAnsiCode(line, index);
    if (ansi) {
      if (currentColumn >= startColumn && currentColumn < endColumn) result += ansi.code;
      else if (currentColumn < startColumn) pendingAnsi += ansi.code;
      index += ansi.length;
      continue;
    }
    let textEnd = index;
    while (textEnd < line.length && !extractAnsiCode(line, textEnd)) textEnd++;
    for (const { segment } of graphemeSegmenter.segment(line.slice(index, textEnd))) {
      const width = graphemeWidth(segment);
      const inRange = currentColumn >= startColumn && currentColumn < endColumn;
      const fits = !strict || currentColumn + width <= endColumn;
      if (inRange && fits) {
        if (pendingAnsi) {
          result += pendingAnsi;
          pendingAnsi = "";
        }
        result += segment;
      }
      currentColumn += width;
      if (currentColumn >= endColumn) break;
    }
    index = textEnd;
    if (currentColumn >= endColumn) break;
  }
  return result;
}

class AnsiState {
  private bold = false;
  private dim = false;
  private italic = false;
  private underline = false;
  private blink = false;
  private inverse = false;
  private hidden = false;
  private strikethrough = false;
  private fgColor: string | null = null;
  private bgColor: string | null = null;

  process(code: string): void {
    if (!code.endsWith("m")) return;
    const match = /\x1b\[([\d;]*)m/.exec(code);
    if (!match) return;
    const params = match[1];
    if (params === "" || params === "0") {
      this.reset();
      return;
    }
    const parts = params.split(";");
    for (let index = 0; index < parts.length; index++) {
      const value = Number.parseInt(parts[index], 10);
      if (value === 38 || value === 48) {
        if (parts[index + 1] === "5" && parts[index + 2] !== undefined) {
          const color = `${parts[index]};${parts[index + 1]};${parts[index + 2]}`;
          if (value === 38) this.fgColor = color;
          else this.bgColor = color;
          index += 2;
          continue;
        }
        if (parts[index + 1] === "2" && parts[index + 4] !== undefined) {
          const color = `${parts[index]};${parts[index + 1]};${parts[index + 2]};${parts[index + 3]};${parts[index + 4]}`;
          if (value === 38) this.fgColor = color;
          else this.bgColor = color;
          index += 4;
          continue;
        }
      }
      switch (value) {
        case 0: this.reset(); break;
        case 1: this.bold = true; break;
        case 2: this.dim = true; break;
        case 3: this.italic = true; break;
        case 4: this.underline = true; break;
        case 5: this.blink = true; break;
        case 7: this.inverse = true; break;
        case 8: this.hidden = true; break;
        case 9: this.strikethrough = true; break;
        case 21: this.bold = false; break;
        case 22: this.bold = false; this.dim = false; break;
        case 23: this.italic = false; break;
        case 24: this.underline = false; break;
        case 25: this.blink = false; break;
        case 27: this.inverse = false; break;
        case 28: this.hidden = false; break;
        case 29: this.strikethrough = false; break;
        case 39: this.fgColor = null; break;
        case 49: this.bgColor = null; break;
        default:
          if ((value >= 30 && value <= 37) || (value >= 90 && value <= 97)) this.fgColor = String(value);
          else if ((value >= 40 && value <= 47) || (value >= 100 && value <= 107)) this.bgColor = String(value);
          break;
      }
    }
  }

  reset(): void {
    this.bold = false;
    this.dim = false;
    this.italic = false;
    this.underline = false;
    this.blink = false;
    this.inverse = false;
    this.hidden = false;
    this.strikethrough = false;
    this.fgColor = null;
    this.bgColor = null;
  }

  activeCodes(): string {
    const codes: string[] = [];
    if (this.bold) codes.push("1");
    if (this.dim) codes.push("2");
    if (this.italic) codes.push("3");
    if (this.underline) codes.push("4");
    if (this.blink) codes.push("5");
    if (this.inverse) codes.push("7");
    if (this.hidden) codes.push("8");
    if (this.strikethrough) codes.push("9");
    if (this.fgColor) codes.push(this.fgColor);
    if (this.bgColor) codes.push(this.bgColor);
    return codes.length > 0 ? `\x1b[${codes.join(";")}m` : "";
  }

  lineEndReset(): string {
    return this.underline ? "\x1b[24m" : "";
  }
}

function updateTrackerFromText(text: string, tracker: AnsiState): void {
  for (let index = 0; index < text.length;) {
    const ansi = extractAnsiCode(text, index);
    if (ansi) {
      tracker.process(ansi.code);
      index += ansi.length;
    } else {
      index++;
    }
  }
}

function splitIntoTokensWithAnsi(text: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let pendingAnsi = "";
  let currentKind: "space" | "word" | null = null;
  const flushCurrent = (): void => {
    if (!current) return;
    tokens.push(current);
    current = "";
    currentKind = null;
  };

  for (let index = 0; index < text.length;) {
    const ansi = extractAnsiCode(text, index);
    if (ansi) {
      pendingAnsi += ansi.code;
      index += ansi.length;
      continue;
    }
    let end = index;
    while (end < text.length && !extractAnsiCode(text, end)) end++;
    for (const { segment } of graphemeSegmenter.segment(text.slice(index, end))) {
      const segmentIsSpace = segment === " ";
      if (!segmentIsSpace && cjkBreak.test(segment)) {
        flushCurrent();
        tokens.push(pendingAnsi + segment);
        pendingAnsi = "";
        continue;
      }
      const segmentKind = segmentIsSpace ? "space" : "word";
      if (current && currentKind !== segmentKind) flushCurrent();
      if (pendingAnsi) {
        current += pendingAnsi;
        pendingAnsi = "";
      }
      currentKind = segmentKind;
      current += segment;
    }
    index = end;
  }
  if (pendingAnsi) {
    if (current) current += pendingAnsi;
    else if (tokens.length > 0) tokens[tokens.length - 1] += pendingAnsi;
    else current = pendingAnsi;
  }
  if (current) tokens.push(current);
  return tokens;
}

function breakLongWord(word: string, width: number, tracker: AnsiState): string[] {
  const lines: string[] = [];
  let currentLine = tracker.activeCodes();
  let currentWidth = 0;
  const segments: Array<{ type: "ansi" | "grapheme"; value: string }> = [];
  for (let index = 0; index < word.length;) {
    const ansi = extractAnsiCode(word, index);
    if (ansi) {
      segments.push({ type: "ansi", value: ansi.code });
      index += ansi.length;
      continue;
    }
    let end = index;
    while (end < word.length && !extractAnsiCode(word, end)) end++;
    for (const { segment } of graphemeSegmenter.segment(word.slice(index, end))) {
      segments.push({ type: "grapheme", value: segment });
    }
    index = end;
  }
  for (const segment of segments) {
    if (segment.type === "ansi") {
      currentLine += segment.value;
      tracker.process(segment.value);
      continue;
    }
    if (!segment.value) continue;
    const widthHere = visibleWidth(segment.value);
    if (currentWidth + widthHere > width) {
      const reset = tracker.lineEndReset();
      if (reset) currentLine += reset;
      lines.push(currentLine);
      currentLine = tracker.activeCodes();
      currentWidth = 0;
    }
    currentLine += segment.value;
    currentWidth += widthHere;
  }
  if (currentLine) lines.push(currentLine);
  return lines.length > 0 ? lines : [""];
}

function wrapSingleLine(line: string, width: number): string[] {
  if (!line) return [""];
  if (visibleWidth(line) <= width) return [line];
  const wrapped: string[] = [];
  const tracker = new AnsiState();
  const tokens = splitIntoTokensWithAnsi(line);
  let currentLine = "";
  let currentVisibleLength = 0;
  for (const token of tokens) {
    const tokenVisibleLength = visibleWidth(token);
    const isWhitespace = token.trim() === "";
    if (tokenVisibleLength > width && !isWhitespace) {
      if (currentLine) {
        const reset = tracker.lineEndReset();
        if (reset) currentLine += reset;
        wrapped.push(currentLine);
        currentLine = "";
        currentVisibleLength = 0;
      }
      const broken = breakLongWord(token, width, tracker);
      for (let index = 0; index < broken.length - 1; index++) wrapped.push(broken[index]);
      currentLine = broken[broken.length - 1] ?? "";
      currentVisibleLength = visibleWidth(currentLine);
      continue;
    }
    const totalNeeded = currentVisibleLength + tokenVisibleLength;
    if (totalNeeded > width && currentVisibleLength > 0) {
      let lineToWrap = currentLine.trimEnd();
      const reset = tracker.lineEndReset();
      if (reset) lineToWrap += reset;
      wrapped.push(lineToWrap);
      if (isWhitespace) {
        currentLine = tracker.activeCodes();
        currentVisibleLength = 0;
      } else {
        currentLine = tracker.activeCodes() + token;
        currentVisibleLength = tokenVisibleLength;
      }
    } else {
      currentLine += token;
      currentVisibleLength += tokenVisibleLength;
    }
    updateTrackerFromText(token, tracker);
  }
  if (currentLine) wrapped.push(currentLine);
  return wrapped.length > 0 ? wrapped.map((line) => line.trimEnd()) : [""];
}

export function wrapTextWithAnsi(text: string, width: number): string[] {
  if (!text) return [""];
  const maximum = Math.max(1, Math.floor(width));
  const inputLines = text.split("\n");
  const result: string[] = [];
  const tracker = new AnsiState();
  for (const inputLine of inputLines) {
    const prefix = result.length > 0 ? tracker.activeCodes() : "";
    result.push(...wrapSingleLine(prefix + inputLine, maximum));
    updateTrackerFromText(inputLine, tracker);
  }
  return result.length > 0 ? result : [""];
}

interface FuzzyMatch {
  matches: boolean;
  score: number;
}

export function fuzzyMatch(query: string, text: string): FuzzyMatch {
  const queryLower = query.toLowerCase();
  const textLower = text.toLowerCase();
  const matchQuery = (normalizedQuery: string): FuzzyMatch => {
    if (normalizedQuery.length === 0) return { matches: true, score: 0 };
    if (normalizedQuery.length > textLower.length) return { matches: false, score: 0 };
    let queryIndex = 0;
    let score = 0;
    let lastMatchIndex = -1;
    let consecutiveMatches = 0;
    for (let index = 0; index < textLower.length && queryIndex < normalizedQuery.length; index++) {
      if (textLower[index] !== normalizedQuery[queryIndex]) continue;
      const isWordBoundary = index === 0 || /[\s\-_./:]/.test(textLower[index - 1]);
      if (lastMatchIndex === index - 1) {
        consecutiveMatches++;
        score -= consecutiveMatches * 5;
      } else {
        consecutiveMatches = 0;
        if (lastMatchIndex >= 0) score += (index - lastMatchIndex - 1) * 2;
      }
      if (isWordBoundary) score -= 10;
      score += index * 0.1;
      lastMatchIndex = index;
      queryIndex++;
    }
    if (queryIndex < normalizedQuery.length) return { matches: false, score: 0 };
    if (normalizedQuery === textLower) score -= 100;
    return { matches: true, score };
  };

  const primaryMatch = matchQuery(queryLower);
  if (primaryMatch.matches) return primaryMatch;
  const alphaNumeric = /^([a-z]+)([0-9]+)$/.exec(queryLower);
  const numericAlpha = /^([0-9]+)([a-z]+)$/.exec(queryLower);
  const swappedQuery = alphaNumeric
    ? `${alphaNumeric[2]}${alphaNumeric[1]}`
    : numericAlpha
      ? `${numericAlpha[2]}${numericAlpha[1]}`
      : "";
  if (!swappedQuery) return primaryMatch;
  const swappedMatch = matchQuery(swappedQuery);
  if (!swappedMatch.matches) return primaryMatch;
  return { matches: true, score: swappedMatch.score + 5 };
}

export function fuzzyFilter<T>(items: T[], query: string, getText: (item: T) => string): T[] {
  if (!query.trim()) return items;
  const tokens = query.trim().split(/[\s/]+/).filter((token) => token.length > 0);
  if (tokens.length === 0) return items;
  const results: Array<{ item: T; totalScore: number }> = [];
  for (const item of items) {
    const text = getText(item);
    let totalScore = 0;
    let allMatch = true;
    for (const token of tokens) {
      const match = fuzzyMatch(token, text);
      if (match.matches) totalScore += match.score;
      else {
        allMatch = false;
        break;
      }
    }
    if (allMatch) results.push({ item, totalScore });
  }
  results.sort((left, right) => left.totalScore - right.totalScore);
  return results.map(({ item }) => item);
}

const MODIFIERS = { shift: 1, alt: 2, ctrl: 4, super: 8 } as const;
const LOCK_MASK = 64 + 128;
const CODEPOINTS = {
  escape: 27,
  tab: 9,
  enter: 13,
  space: 32,
  backspace: 127,
  kpEnter: 57414,
} as const;
const ARROW_CODEPOINTS = { up: -1, down: -2, right: -3, left: -4 } as const;
const FUNCTIONAL_CODEPOINTS = {
  delete: -10,
  insert: -11,
  pageUp: -12,
  pageDown: -13,
  home: -14,
  end: -15,
} as const;
const KITTY_FUNCTIONAL_KEY_EQUIVALENTS: Record<number, number> = {
  57399: 48,
  57400: 49,
  57401: 50,
  57402: 51,
  57403: 52,
  57404: 53,
  57405: 54,
  57406: 55,
  57407: 56,
  57408: 57,
  57409: 46,
  57410: 47,
  57411: 42,
  57412: 45,
  57413: 43,
  57415: 61,
  57416: 44,
  57417: ARROW_CODEPOINTS.left,
  57418: ARROW_CODEPOINTS.right,
  57419: ARROW_CODEPOINTS.up,
  57420: ARROW_CODEPOINTS.down,
  57421: FUNCTIONAL_CODEPOINTS.pageUp,
  57422: FUNCTIONAL_CODEPOINTS.pageDown,
  57423: FUNCTIONAL_CODEPOINTS.home,
  57424: FUNCTIONAL_CODEPOINTS.end,
  57425: FUNCTIONAL_CODEPOINTS.insert,
  57426: FUNCTIONAL_CODEPOINTS.delete,
};
const SYMBOL_KEYS: Record<string, true> = {
  "`": true,
  "-": true,
  "=": true,
  "[": true,
  "]": true,
  "\\": true,
  ";": true,
  "'": true,
  ",": true,
  ".": true,
  "/": true,
  "!": true,
  "@": true,
  "#": true,
  "$": true,
  "%": true,
  "^": true,
  "&": true,
  "*": true,
  "(": true,
  ")": true,
  "_": true,
  "+": true,
  "|": true,
  "~": true,
  "{": true,
  "}": true,
  ":": true,
  "<": true,
  ">": true,
  "?": true,
};
const LEGACY_KEY_SEQUENCES: Record<string, readonly string[]> = {
  up: ["\x1b[A", "\x1bOA"],
  down: ["\x1b[B", "\x1bOB"],
  right: ["\x1b[C", "\x1bOC"],
  left: ["\x1b[D", "\x1bOD"],
  home: ["\x1b[H", "\x1bOH", "\x1b[1~", "\x1b[7~"],
  end: ["\x1b[F", "\x1bOF", "\x1b[4~", "\x1b[8~"],
  insert: ["\x1b[2~"],
  delete: ["\x1b[3~"],
  pageUp: ["\x1b[5~", "\x1b[[5~"],
  pageDown: ["\x1b[6~", "\x1b[[6~"],
};
const FUNCTIONAL_KEYS: Record<string, { legacy: string; codepoint: number }> = {
  insert: { legacy: "insert", codepoint: FUNCTIONAL_CODEPOINTS.insert },
  delete: { legacy: "delete", codepoint: FUNCTIONAL_CODEPOINTS.delete },
  home: { legacy: "home", codepoint: FUNCTIONAL_CODEPOINTS.home },
  end: { legacy: "end", codepoint: FUNCTIONAL_CODEPOINTS.end },
  pageup: { legacy: "pageUp", codepoint: FUNCTIONAL_CODEPOINTS.pageUp },
  pagedown: { legacy: "pageDown", codepoint: FUNCTIONAL_CODEPOINTS.pageDown },
};

export const Key = {
  escape: "escape",
  enter: "enter",
  tab: "tab",
  space: "space",
  slash: "/",
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  pageUp: "pageUp",
  pageDown: "pageDown",
  home: "home",
  end: "end",
  backspace: "backspace",
  delete: "delete",
} as const;

interface KittySequence {
  codepoint: number;
  shiftedKey?: number;
  baseLayoutKey?: number;
  modifier: number;
}

function normalizeKittyFunctionalCodepoint(codepoint: number): number {
  return KITTY_FUNCTIONAL_KEY_EQUIVALENTS[codepoint] ?? codepoint;
}

function normalizeShiftedLetterIdentityCodepoint(codepoint: number, modifier: number): number {
  const effectiveModifier = modifier & ~LOCK_MASK;
  return (effectiveModifier & MODIFIERS.shift) !== 0 && codepoint >= 65 && codepoint <= 90
    ? codepoint + 32
    : codepoint;
}

function parseKittySequence(data: string): KittySequence | null {
  const csiUMatch = /^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?u$/.exec(data);
  if (csiUMatch) {
    const codepoint = Number.parseInt(csiUMatch[1], 10);
    const shiftedKey = csiUMatch[2] && csiUMatch[2].length > 0
      ? Number.parseInt(csiUMatch[2], 10)
      : undefined;
    const baseLayoutKey = csiUMatch[3] ? Number.parseInt(csiUMatch[3], 10) : undefined;
    const modValue = csiUMatch[4] ? Number.parseInt(csiUMatch[4], 10) : 1;
    return { codepoint, shiftedKey, baseLayoutKey, modifier: modValue - 1 };
  }
  const arrowMatch = /^\x1b\[1;(\d+)(?::(\d+))?([ABCD])$/.exec(data);
  if (arrowMatch) {
    const arrowCodes: Record<string, number> = {
      A: ARROW_CODEPOINTS.up,
      B: ARROW_CODEPOINTS.down,
      C: ARROW_CODEPOINTS.right,
      D: ARROW_CODEPOINTS.left,
    };
    return {
      codepoint: arrowCodes[arrowMatch[3]],
      modifier: Number.parseInt(arrowMatch[1], 10) - 1,
    };
  }
  const funcMatch = /^\x1b\[(\d+)(?:;(\d+))?(?::(\d+))?~$/.exec(data);
  if (funcMatch) {
    const funcCodes: Record<number, number> = {
      2: FUNCTIONAL_CODEPOINTS.insert,
      3: FUNCTIONAL_CODEPOINTS.delete,
      5: FUNCTIONAL_CODEPOINTS.pageUp,
      6: FUNCTIONAL_CODEPOINTS.pageDown,
      7: FUNCTIONAL_CODEPOINTS.home,
      8: FUNCTIONAL_CODEPOINTS.end,
    };
    const codepoint = funcCodes[Number.parseInt(funcMatch[1], 10)];
    if (codepoint !== undefined) {
      return {
        codepoint,
        modifier: funcMatch[2] ? Number.parseInt(funcMatch[2], 10) - 1 : 0,
      };
    }
  }
  const homeEndMatch = /^\x1b\[1;(\d+)(?::(\d+))?([HF])$/.exec(data);
  if (homeEndMatch) {
    return {
      codepoint: homeEndMatch[3] === "H" ? FUNCTIONAL_CODEPOINTS.home : FUNCTIONAL_CODEPOINTS.end,
      modifier: Number.parseInt(homeEndMatch[1], 10) - 1,
    };
  }
  return null;
}

function matchesKittySequence(data: string, expectedCodepoint: number, expectedModifier: number): boolean {
  const parsed = parseKittySequence(data);
  if (!parsed) return false;
  const actualModifier = parsed.modifier & ~LOCK_MASK;
  const expectedMod = expectedModifier & ~LOCK_MASK;
  if (actualModifier !== expectedMod) return false;
  const normalizedCodepoint = normalizeShiftedLetterIdentityCodepoint(
    normalizeKittyFunctionalCodepoint(parsed.codepoint),
    parsed.modifier,
  );
  const normalizedExpected = normalizeShiftedLetterIdentityCodepoint(
    normalizeKittyFunctionalCodepoint(expectedCodepoint),
    expectedModifier,
  );
  if (normalizedCodepoint === normalizedExpected) return true;
  if (parsed.baseLayoutKey !== undefined && parsed.baseLayoutKey === expectedCodepoint) {
    const isLatinLetter = normalizedCodepoint >= 97 && normalizedCodepoint <= 122;
    const isKnownSymbol = SYMBOL_KEYS[String.fromCharCode(normalizedCodepoint)] === true;
    if (!isLatinLetter && !isKnownSymbol) return true;
  }
  return false;
}

function parseModifyOtherKeys(data: string): { codepoint: number; modifier: number } | null {
  const match = /^\x1b\[27;(\d+);(\d+)~$/.exec(data);
  if (!match) return null;
  return {
    codepoint: Number.parseInt(match[2], 10),
    modifier: Number.parseInt(match[1], 10) - 1,
  };
}

function matchesModifyOtherKeys(data: string, expectedKeycode: number, expectedModifier: number): boolean {
  const parsed = parseModifyOtherKeys(data);
  return parsed !== null && parsed.codepoint === expectedKeycode && parsed.modifier === expectedModifier;
}

function isWindowsTerminalSession(): boolean {
  return Boolean(process.env.WT_SESSION) && !process.env.SSH_CONNECTION && !process.env.SSH_CLIENT && !process.env.SSH_TTY;
}

function matchesRawBackspace(data: string, expectedModifier: number): boolean {
  if (data === "\x7f") return expectedModifier === 0;
  if (data !== "\x08") return false;
  return isWindowsTerminalSession() ? expectedModifier === MODIFIERS.ctrl : expectedModifier === 0;
}

function matchesPrintableModifyOtherKeys(data: string, expectedKeycode: number, expectedModifier: number): boolean {
  if (expectedModifier === 0) return false;
  const parsed = parseModifyOtherKeys(data);
  if (!parsed || parsed.modifier !== expectedModifier) return false;
  return normalizeShiftedLetterIdentityCodepoint(parsed.codepoint, parsed.modifier)
    === normalizeShiftedLetterIdentityCodepoint(expectedKeycode, expectedModifier);
}

function rawCtrlChar(key: string): string | null {
  const character = key.toLowerCase();
  const code = character.charCodeAt(0);
  if ((code >= 97 && code <= 122) || character === "[" || character === "\\" || character === "]" || character === "_") {
    return String.fromCharCode(code & 0x1f);
  }
  if (character === "-") return String.fromCharCode(31);
  return null;
}

interface ParsedKeyId {
  key: string;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  super: boolean;
}

function parseKeyId(keyId: string): ParsedKeyId | null {
  const parts = keyId.toLowerCase().split("+");
  const key = parts[parts.length - 1];
  if (!key) return null;
  return {
    key,
    ctrl: parts.includes("ctrl"),
    shift: parts.includes("shift"),
    alt: parts.includes("alt"),
    super: parts.includes("super"),
  };
}

export function matchesKey(data: string, keyId: string): boolean {
  const parsed = parseKeyId(keyId);
  if (!parsed) return false;
  const { key, ctrl, shift, alt, super: superModifier } = parsed;
  let modifier = 0;
  if (shift) modifier |= MODIFIERS.shift;
  if (alt) modifier |= MODIFIERS.alt;
  if (ctrl) modifier |= MODIFIERS.ctrl;
  if (superModifier) modifier |= MODIFIERS.super;

  switch (key) {
    case "escape":
    case "esc":
      if (modifier !== 0) return false;
      return data === "\x1b"
        || matchesKittySequence(data, CODEPOINTS.escape, 0)
        || matchesModifyOtherKeys(data, CODEPOINTS.escape, 0);
    case "space":
      if (modifier === 0) {
        return data === " "
          || matchesKittySequence(data, CODEPOINTS.space, 0)
          || matchesModifyOtherKeys(data, CODEPOINTS.space, 0);
      }
      if (modifier === MODIFIERS.ctrl && data === "\x00") return true;
      if (modifier === MODIFIERS.alt && data === "\x1b ") return true;
      return matchesKittySequence(data, CODEPOINTS.space, modifier)
        || matchesModifyOtherKeys(data, CODEPOINTS.space, modifier);
    case "tab":
      if (modifier === MODIFIERS.shift) {
        return data === "\x1b[Z"
          || matchesKittySequence(data, CODEPOINTS.tab, MODIFIERS.shift)
          || matchesModifyOtherKeys(data, CODEPOINTS.tab, MODIFIERS.shift);
      }
      if (modifier === 0) return data === "\t" || matchesKittySequence(data, CODEPOINTS.tab, 0);
      return matchesKittySequence(data, CODEPOINTS.tab, modifier)
        || matchesModifyOtherKeys(data, CODEPOINTS.tab, modifier);
    case "enter":
    case "return":
      if (modifier === 0) {
        return data === "\r"
          || data === "\n"
          || data === "\x1bOM"
          || matchesKittySequence(data, CODEPOINTS.enter, 0)
          || matchesKittySequence(data, CODEPOINTS.kpEnter, 0);
      }
      return matchesKittySequence(data, CODEPOINTS.enter, modifier)
        || matchesKittySequence(data, CODEPOINTS.kpEnter, modifier)
        || matchesModifyOtherKeys(data, CODEPOINTS.enter, modifier);
    case "backspace":
      if (modifier === MODIFIERS.alt) {
        return data === "\x1b\x7f"
          || data === "\x1b\b"
          || matchesKittySequence(data, CODEPOINTS.backspace, MODIFIERS.alt)
          || matchesModifyOtherKeys(data, CODEPOINTS.backspace, MODIFIERS.alt);
      }
      if (modifier === MODIFIERS.ctrl) {
        return matchesRawBackspace(data, MODIFIERS.ctrl)
          || matchesKittySequence(data, CODEPOINTS.backspace, MODIFIERS.ctrl)
          || matchesModifyOtherKeys(data, CODEPOINTS.backspace, MODIFIERS.ctrl);
      }
      if (modifier === 0) {
        return matchesRawBackspace(data, 0)
          || matchesKittySequence(data, CODEPOINTS.backspace, 0)
          || matchesModifyOtherKeys(data, CODEPOINTS.backspace, 0);
      }
      return matchesKittySequence(data, CODEPOINTS.backspace, modifier)
        || matchesModifyOtherKeys(data, CODEPOINTS.backspace, modifier);
    case "insert":
    case "delete":
    case "home":
    case "end":
    case "pageup":
    case "pagedown": {
      const functional = FUNCTIONAL_KEYS[key];
      if (modifier === 0) {
        return (LEGACY_KEY_SEQUENCES[functional.legacy]?.includes(data) ?? false)
          || matchesKittySequence(data, functional.codepoint, 0);
      }
      return matchesKittySequence(data, functional.codepoint, modifier);
    }
    case "up":
      if (modifier === MODIFIERS.alt) return data === "\x1bp" || matchesKittySequence(data, ARROW_CODEPOINTS.up, MODIFIERS.alt);
      if (modifier === 0) return (LEGACY_KEY_SEQUENCES.up?.includes(data) ?? false) || matchesKittySequence(data, ARROW_CODEPOINTS.up, 0);
      return matchesKittySequence(data, ARROW_CODEPOINTS.up, modifier);
    case "down":
      if (modifier === MODIFIERS.alt) return data === "\x1bn" || matchesKittySequence(data, ARROW_CODEPOINTS.down, MODIFIERS.alt);
      if (modifier === 0) return (LEGACY_KEY_SEQUENCES.down?.includes(data) ?? false) || matchesKittySequence(data, ARROW_CODEPOINTS.down, 0);
      return matchesKittySequence(data, ARROW_CODEPOINTS.down, modifier);
    case "left":
      if (modifier === MODIFIERS.alt) {
        return data === "\x1b[1;3D" || data === "\x1bb" || matchesKittySequence(data, ARROW_CODEPOINTS.left, MODIFIERS.alt);
      }
      if (modifier === 0) return (LEGACY_KEY_SEQUENCES.left?.includes(data) ?? false) || matchesKittySequence(data, ARROW_CODEPOINTS.left, 0);
      return matchesKittySequence(data, ARROW_CODEPOINTS.left, modifier);
    case "right":
      if (modifier === MODIFIERS.alt) {
        return data === "\x1b[1;3C" || data === "\x1bf" || matchesKittySequence(data, ARROW_CODEPOINTS.right, MODIFIERS.alt);
      }
      if (modifier === 0) return (LEGACY_KEY_SEQUENCES.right?.includes(data) ?? false) || matchesKittySequence(data, ARROW_CODEPOINTS.right, 0);
      return matchesKittySequence(data, ARROW_CODEPOINTS.right, modifier);
  }

  if (key.length === 1 && ((key >= "a" && key <= "z") || (key >= "0" && key <= "9") || SYMBOL_KEYS[key] === true)) {
    const codepoint = key.charCodeAt(0);
    const rawCtrl = rawCtrlChar(key);
    const isLetter = key >= "a" && key <= "z";
    const isDigit = key >= "0" && key <= "9";
    if (modifier === MODIFIERS.ctrl + MODIFIERS.alt && rawCtrl && data === `\x1b${rawCtrl}`) return true;
    if (modifier === MODIFIERS.alt && (isLetter || isDigit) && data === `\x1b${key}`) return true;
    if (modifier === MODIFIERS.ctrl) {
      if (rawCtrl && data === rawCtrl) return true;
      return matchesKittySequence(data, codepoint, MODIFIERS.ctrl)
        || matchesPrintableModifyOtherKeys(data, codepoint, MODIFIERS.ctrl);
    }
    if (modifier === MODIFIERS.shift + MODIFIERS.ctrl) {
      return matchesKittySequence(data, codepoint, MODIFIERS.shift + MODIFIERS.ctrl)
        || matchesPrintableModifyOtherKeys(data, codepoint, MODIFIERS.shift + MODIFIERS.ctrl);
    }
    if (modifier === MODIFIERS.shift) {
      if (isLetter && data === key.toUpperCase()) return true;
      return matchesKittySequence(data, codepoint, MODIFIERS.shift)
        || matchesPrintableModifyOtherKeys(data, codepoint, MODIFIERS.shift);
    }
    if (modifier !== 0) {
      return matchesKittySequence(data, codepoint, modifier)
        || matchesPrintableModifyOtherKeys(data, codepoint, modifier);
    }
    return data === key || matchesKittySequence(data, codepoint, 0);
  }
  return false;
}

const KITTY_CSI_U_REGEX = /^\x1b\[(\d+)(?::(\d*))?(?::(\d+))?(?:;(\d+))?(?::(\d+))?u$/;
const KITTY_PRINTABLE_ALLOWED_MODIFIERS = MODIFIERS.shift | LOCK_MASK;

export function decodeKittyPrintable(data: string): string | undefined {
  const match = KITTY_CSI_U_REGEX.exec(data);
  if (!match) return undefined;
  const codepoint = Number.parseInt(match[1] ?? "", 10);
  if (!Number.isFinite(codepoint)) return undefined;
  const shiftedKey = match[2] && match[2].length > 0 ? Number.parseInt(match[2], 10) : undefined;
  const modValue = match[4] ? Number.parseInt(match[4], 10) : 1;
  const modifier = Number.isFinite(modValue) ? modValue - 1 : 0;
  if ((modifier & ~KITTY_PRINTABLE_ALLOWED_MODIFIERS) !== 0) return undefined;
  let effectiveCodepoint = codepoint;
  if (modifier & MODIFIERS.shift && typeof shiftedKey === "number") effectiveCodepoint = shiftedKey;
  effectiveCodepoint = normalizeKittyFunctionalCodepoint(effectiveCodepoint);
  if (!Number.isFinite(effectiveCodepoint) || effectiveCodepoint < 32) return undefined;
  try {
    return String.fromCodePoint(effectiveCodepoint);
  } catch {
    return undefined;
  }
}

export function keyHint(_action: string, description: string): string {
  return `ctrl+o ${description}`;
}

function previousGraphemeLength(beforeCursor: string): number {
  let length = 0;
  for (const { segment } of graphemeSegmenter.segment(beforeCursor)) length = segment.length;
  return length || 1;
}

function nextGraphemeLength(afterCursor: string): number {
  const first = graphemeSegmenter.segment(afterCursor)[Symbol.iterator]().next();
  return first.done ? 1 : first.value.segment.length;
}

/** Single-line search input with the subset of the old Input API this extension uses. */
export class Input {
  value = "";
  cursor = 0;
  focused = false;
  private pasteBuffer = "";
  private isInPaste = false;

  getValue(): string {
    return this.value;
  }

  setValue(value: string): void {
    this.value = value;
    this.cursor = Math.min(this.cursor, value.length);
  }

  invalidate(): void {}

  handleInput(data: string): void {
    if (data.includes("\x1b[200~")) {
      this.isInPaste = true;
      this.pasteBuffer = "";
      data = data.replace("\x1b[200~", "");
    }
    if (this.isInPaste) {
      this.pasteBuffer += data;
      const endIndex = this.pasteBuffer.indexOf("\x1b[201~");
      if (endIndex !== -1) {
        const pastedText = this.pasteBuffer.slice(0, endIndex);
        this.isInPaste = false;
        const remaining = this.pasteBuffer.slice(endIndex + 6);
        this.pasteBuffer = "";
        this.insertText(pastedText.replace(/\r\n/g, "").replace(/[\r\n]/g, "").replace(/\t/g, "    "));
        if (remaining) this.handleInput(remaining);
      }
      return;
    }

    if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter)) return;
    if (matchesKey(data, Key.backspace)) {
      if (this.cursor > 0) {
        const length = previousGraphemeLength(this.value.slice(0, this.cursor));
        this.value = this.value.slice(0, this.cursor - length) + this.value.slice(this.cursor);
        this.cursor -= length;
      }
      return;
    }
    if (matchesKey(data, Key.delete)) {
      if (this.cursor < this.value.length) {
        const length = nextGraphemeLength(this.value.slice(this.cursor));
        this.value = this.value.slice(0, this.cursor) + this.value.slice(this.cursor + length);
      }
      return;
    }
    if (matchesKey(data, Key.left)) {
      if (this.cursor > 0) this.cursor -= previousGraphemeLength(this.value.slice(0, this.cursor));
      return;
    }
    if (matchesKey(data, Key.right)) {
      if (this.cursor < this.value.length) this.cursor += nextGraphemeLength(this.value.slice(this.cursor));
      return;
    }
    if (matchesKey(data, Key.home) || data === "\x01") {
      this.cursor = 0;
      return;
    }
    if (matchesKey(data, Key.end) || data === "\x05") {
      this.cursor = this.value.length;
      return;
    }

    const kittyPrintable = decodeKittyPrintable(data);
    if (kittyPrintable !== undefined) {
      this.insertText(kittyPrintable);
      return;
    }

    const hasControlChars = [...data].some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f);
    });
    if (!hasControlChars) this.insertText(data);
  }

  private insertText(text: string): void {
    this.value = this.value.slice(0, this.cursor) + text + this.value.slice(this.cursor);
    this.cursor += text.length;
  }

  render(width: number): string[] {
    const prompt = "> ";
    const availableWidth = width - prompt.length;
    if (availableWidth <= 0) return [prompt];
    let visibleText = "";
    let cursorDisplay = this.cursor;
    const totalWidth = visibleWidth(this.value);
    if (totalWidth < availableWidth) {
      visibleText = this.value;
    } else {
      const scrollWidth = this.cursor === this.value.length ? availableWidth - 1 : availableWidth;
      const cursorColumn = visibleWidth(this.value.slice(0, this.cursor));
      if (scrollWidth > 0) {
        const halfWidth = Math.floor(scrollWidth / 2);
        let startColumn: number;
        if (cursorColumn < halfWidth) startColumn = 0;
        else if (cursorColumn > totalWidth - halfWidth) startColumn = Math.max(0, totalWidth - scrollWidth);
        else startColumn = Math.max(0, cursorColumn - halfWidth);
        visibleText = sliceByColumn(this.value, startColumn, scrollWidth, true);
        cursorDisplay = sliceByColumn(this.value, startColumn, Math.max(0, cursorColumn - startColumn), true).length;
      }
    }
    const graphemes = [...graphemeSegmenter.segment(visibleText.slice(cursorDisplay))];
    const atCursor = graphemes[0]?.segment ?? " ";
    const beforeCursor = visibleText.slice(0, cursorDisplay);
    const afterCursor = visibleText.slice(cursorDisplay + atCursor.length);
    const marker = this.focused ? "\x1b_pi:c\x07" : "";
    const cursorChar = `\x1b[7m${atCursor}\x1b[27m`;
    const textWithCursor = beforeCursor + marker + cursorChar + afterCursor;
    const visualLength = visibleWidth(textWithCursor);
    const padding = " ".repeat(Math.max(0, availableWidth - visualLength));
    return [`${prompt}${textWithCursor}${padding}`];
  }
}
