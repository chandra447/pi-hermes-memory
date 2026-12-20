import fs from 'node:fs';
import { createRequire } from 'node:module';
import { DEFAULT_MAX_MESSAGE_CONTENT_LENGTH } from '../constants.ts';

/**
 * Streaming session JSONL reader.
 *
 * The chunked reader, bounded two-ended text retention and token projection
 * adapt the design from contributor branch `contrib228` (JY Zhao) to the
 * current parser. `stream-json` is loaded lazily on the first parse so module
 * import and lazy startup stay I/O-free.
 */

class BoundedText {
  length = 0;
  overflowed = false;
  private head = '';
  private tail = '';
  constructor(private limit = DEFAULT_MAX_MESSAGE_CONTENT_LENGTH) {}

  append(value: string): void {
    this.length += value.length;
    if (this.length > this.limit) this.overflowed = true;
    if (this.head.length < this.limit) this.head += value.slice(0, this.limit - this.head.length);
    this.tail = (this.tail + value).slice(-this.limit);
  }

  value(): string {
    if (this.length <= this.limit) return this.head;
    const notice = `\n... (truncated, ${this.length} chars total)\n`;
    const available = Math.max(0, this.limit - notice.length);
    return this.head.slice(0, Math.ceil(available / 2)) + notice + this.tail.slice(-Math.floor(available / 2));
  }
}

interface ParserToken {
  name: string;
  value?: string;
}

interface ParserInstance {
  on(event: 'data', listener: (token: ParserToken) => void): unknown;
  on(event: 'error', listener: (error: unknown) => void): unknown;
  write(chunk: Buffer | string): unknown;
  destroy(): void;
  destroyed?: boolean;
}

interface ParserConstructor {
  new (options?: Record<string, unknown>): ParserInstance;
}

type ParserModule = ParserConstructor | { default?: ParserConstructor };

let Parser: ParserConstructor | undefined;
let nodeRequire: NodeRequire | undefined;

/** Load the maintained tokenizer on first use, never at module import. */
function parserConstructor(): ParserConstructor {
  if (!Parser) {
    nodeRequire ??= createRequire(import.meta.url);
    const loaded = nodeRequire('stream-json/Parser.js') as ParserModule;
    const ctor = typeof loaded === 'function' ? loaded : loaded.default;
    if (!ctor) throw new Error('stream-json Parser is unavailable');
    Parser = ctor;
  }
  return Parser;
}

export interface SearchEntry {
  type?: string;
  id?: string;
  cwd?: string;
  timestamp?: string;
  customType?: string;
  role?: string;
  content: string;
  toolCalls?: string[];
}

type Frame = { path: string; array: boolean; key: string };

interface EntryParserHandle {
  write(chunk: Buffer): void;
  finish(): SearchEntry | null;
  destroy(): void;
}

const CONTENT_ROOTS = new Set(['/message/content', '/content']);
const CONTENT_BLOCK_PATHS = new Set(['/message/content/*', '/content/*']);
const IDENTITY_STRINGS = new Set(['/type', '/id', '/cwd', '/timestamp', '/message/role']);
const SELECTED_STRING = /^\/(type|id|cwd|timestamp|customType|message\/role|message\/content|content|message\/content\/\*\/(type|text|name)|content\/\*\/(type|text|name))$/;

function entryParser(types?: readonly string[]): EntryParserHandle {
  const parser = new (parserConstructor())({ packValues: false, packKeys: false });
  const maxCustomTypeLength = types?.length ? Math.max(...types.map(type => type.length)) : 0;
  let contentFromString = false;
  const frames: Frame[] = [];
  const fields: Record<string, string> = {};
  const text = new BoundedText();
  const tools: string[] = [];
  let block: Record<string, string> = {};
  let key = false;
  let value = new BoundedText(256);
  let selected = '';
  let complete = false;
  let invalid = false;

  const valuePath = (): string => {
    const parent = frames.at(-1);
    if (!parent) return '';
    if (parent.path === '') return `/${parent.key}`;
    return `${parent.path}/${parent.array ? '*' : parent.key}`;
  };

  parser.on('error', () => { invalid = true; });
  parser.on('data', (token) => {
    switch (token.name) {
      case 'startObject':
      case 'startArray': {
        const path = valuePath();
        if (CONTENT_BLOCK_PATHS.has(path)) block = {};
        frames.push({ path, array: token.name === 'startArray', key: '' });
        break;
      }
      case 'endObject':
      case 'endArray': {
        const frame = frames.pop();
        if (frame && CONTENT_BLOCK_PATHS.has(frame.path)) {
          if (block.type === 'text' && block.text) {
            if (text.length) text.append('\n');
            text.append(block.text);
          }
          if ((block.type === 'toolCall' || block.type === 'tool_use') && block.name && tools.length < 1024) {
            tools.push(block.name);
          }
          block = {};
        }
        if (!frames.length) complete = true;
        break;
      }
      case 'startKey':
        key = true;
        value = new BoundedText(256);
        break;
      case 'endKey':
        if (frames.length) frames[frames.length - 1].key = value.value();
        key = false;
        break;
      case 'startString': {
        selected = valuePath();
        if (!SELECTED_STRING.test(selected)) selected = '';
        let limit = 4096;
        if (selected === '/customType') limit = Math.max(1, maxCustomTypeLength);
        else if (selected === '/id' || selected === '/timestamp' || selected === '/cwd') limit = 64 * 1024;
        else if (selected.endsWith('/text') || CONTENT_ROOTS.has(selected)) limit = DEFAULT_MAX_MESSAGE_CONTENT_LENGTH;
        value = new BoundedText(limit);
        break;
      }
      case 'stringChunk':
        if (key || selected) value.append(token.value ?? '');
        break;
      case 'endString':
        if (selected.startsWith('/message/content/*/') || selected.startsWith('/content/*/')) {
          const field = selected.slice(selected.lastIndexOf('/') + 1);
          if (field === 'type') {
            if (value.overflowed) invalid = true;
            else block[field] = value.value();
          } else if (field === 'text') {
            block[field] = value.value();
          } else if (field === 'name' && !value.overflowed) {
            block[field] = value.value();
          }
        } else if (CONTENT_ROOTS.has(selected)) {
          contentFromString = true;
          text.append(value.value());
        } else if (selected === '/customType') {
          const customType = value.overflowed ? '' : value.value();
          if (customType && types?.includes(customType)) fields[selected] = customType;
        } else if (selected) {
          if (value.overflowed && IDENTITY_STRINGS.has(selected)) invalid = true;
          else fields[selected] = value.value();
        }
        selected = '';
        break;
    }
  });

  return {
    write(chunk: Buffer) {
      if (invalid || parser.destroyed) return;
      try { parser.write(chunk); } catch { invalid = true; }
    },
    finish(): SearchEntry | null {
      if (!complete || invalid || parser.destroyed) return null;
      const rawContent = text.value();
      return {
        type: fields['/type'],
        id: fields['/id'],
        cwd: fields['/cwd'],
        timestamp: fields['/timestamp'],
        customType: fields['/customType'],
        role: fields['/message/role'],
        content: contentFromString ? rawContent : rawContent.trim(),
        toolCalls: tools.length ? tools : undefined,
      };
    },
    destroy() {
      if (!parser.destroyed) parser.destroy();
    },
  };
}

export interface SessionRecord {
  entry: SearchEntry | null;
  offset: number;
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    const reason = signal.reason;
    if (reason instanceof Error) throw reason;
    const error = new Error('The operation was aborted');
    error.name = 'AbortError';
    throw error;
  }
}

/** Progress yields let asynchronous callers relinquish the event loop even
 * inside a multi-gigabyte line. Memory does not depend on line size. */
export function* readSessionRecords(
  filePath: string,
  start = 0,
  endOffset?: number,
  signal?: AbortSignal,
  types?: readonly string[],
): Generator<SessionRecord | undefined> {
  throwIfAborted(signal);
  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.allocUnsafe(64 * 1024);
  let position = start;
  let record: EntryParserHandle | undefined;
  const newParser = () => entryParser(types);
  try {
    const fileSize = fs.fstatSync(fd).size;
    const end = Math.min(endOffset ?? Infinity, fileSize);
    if (start === 0 && end >= 3) {
      const bom = Buffer.alloc(3);
      const read = fs.readSync(fd, bom, 0, 3, 0);
      if (read === 3 && bom[0] === 0xef && bom[1] === 0xbb && bom[2] === 0xbf) position = 3;
    }
    record = newParser();
    while (position < end) {
      throwIfAborted(signal);
      const size = fs.readSync(fd, buffer, 0, Math.min(buffer.length, end - position), position);
      if (!size) break;
      let from = 0;
      for (let i = 0; i < size; i++) {
        if (buffer[i] !== 10) continue;
        record.write(buffer.subarray(from, i + 1));
        const entry = record.finish();
        yield { entry, offset: position + i + 1 };
        record.destroy();
        record = newParser();
        from = i + 1;
        throwIfAborted(signal);
      }
      if (from < size) record.write(buffer.subarray(from, size));
      position += size;
      yield undefined;
    }
    // A complete object without a trailing newline is valid; an incomplete
    // object is not checkpointed and will be retried on the next pass.
    throwIfAborted(signal);
    const entry = record.finish();
    if (entry) yield { entry, offset: position };
  } finally {
    record?.destroy();
    fs.closeSync(fd);
  }
}
