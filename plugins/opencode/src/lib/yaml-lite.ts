// The YAML subset that flow files use: block maps and lists, flow lists and
// maps on one line, quoted and plain scalars, literal (|) and folded (>)
// blocks, and comments. No anchors, tags, multi-line plain scalars or
// multiple documents. It is a pure parser kept out of Effect so that loading
// a flow file needs no extra import; the flow command wraps its failures.

import { usageError } from "./errors.ts";

export type Yaml = null | boolean | number | string | ReadonlyArray<Yaml> | { readonly [key: string]: Yaml };

interface Line {
  readonly indent: number;
  readonly text: string;
  readonly no: number;
}

const KEY = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|[^\s"'#[\]{}&*!|>%@`,-][^:#]*?|-[^\s:][^:#]*?)\s*:(?:\s+(.*))?$/;
const NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
const BLOCK = /^([|>])([+-]?)\s*(?:#.*)?$/;

const fail = (no: number, message: string): never => {
  throw usageError(`Flow file, line ${no}: ${message}`);
};

function stripComment(text: string): string {
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\" && quote === '"') i++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      if (i === 0 || /[\s[{,:]/.test(text[i - 1] ?? "")) quote = char;
    } else if (char === "#" && (i === 0 || /\s/.test(text[i - 1] ?? ""))) {
      return text.slice(0, i).trimEnd();
    }
  }
  return text.trimEnd();
}

function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\" && quote === '"') i++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") quote = char;
    else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") depth--;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  const last = text.slice(start);
  if (last.trim()) parts.push(last);
  return parts;
}

function unquote(raw: string, no: number): string {
  if (raw.startsWith("'")) return raw.slice(1, -1).replaceAll("''", "'");
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === "string" ? value : fail(no, `bad string ${raw}`);
  } catch {
    return fail(no, `bad string ${raw}`);
  }
}

function scalar(raw: string, no: number): Yaml {
  const text = raw.trim();
  if (text === "" || text === "~" || text === "null") return null;
  if (text === "true") return true;
  if (text === "false") return false;
  if (NUMBER.test(text)) return Number(text);
  if (text.startsWith('"') || text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith(text[0] ?? "")) return fail(no, `unterminated string ${text}`);
    return unquote(text, no);
  }
  if (text.startsWith("[")) {
    if (!text.endsWith("]")) return fail(no, "unterminated [ list");
    return splitTop(text.slice(1, -1)).map((item) => scalar(item, no));
  }
  if (text.startsWith("{")) {
    if (!text.endsWith("}")) return fail(no, "unterminated { map");
    const entries = splitTop(text.slice(1, -1)).map((item): [string, Yaml] => {
      const match = KEY.exec(item.trim());
      return match?.[1] === undefined ? fail(no, `bad map entry "${item.trim()}"`) : [keyName(match[1], no), scalar(match[2] ?? "", no)];
    });
    return Object.fromEntries(entries);
  }
  return text;
}

const keyName = (raw: string, no: number): string => (raw.startsWith('"') || raw.startsWith("'") ? unquote(raw, no) : raw.trim());

const isDash = (text: string): boolean => text === "-" || text.startsWith("- ");

class Parser {
  private pos = 0;
  private readonly raw: string[];

  constructor(source: string) {
    this.raw = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  }

  parse(): Yaml {
    const first = this.significant();
    if (!first) return null;
    const value = this.node(-1);
    const extra = this.significant();
    if (extra) fail(extra.no, "unexpected content after the document");
    return value;
  }

  private significant(): Line | undefined {
    for (; this.pos < this.raw.length; this.pos++) {
      const source = this.raw[this.pos] ?? "";
      if (/\t/.test(/^\s*/.exec(source)?.[0] ?? "")) fail(this.pos + 1, "indent with spaces, not tabs");
      const text = stripComment(source.trim());
      if (text && text !== "---") return { indent: source.length - source.trimStart().length, text, no: this.pos + 1 };
    }
    return undefined;
  }

  private node(parent: number): Yaml {
    const line = this.significant();
    if (!line || line.indent <= parent) return null;
    if (isDash(line.text)) return this.list(line.indent);
    if (KEY.test(line.text)) return this.map(line.indent);
    this.pos++;
    return scalar(line.text, line.no);
  }

  private list(indent: number): Yaml {
    const items: Yaml[] = [];
    for (let line = this.significant(); line && line.indent === indent && isDash(line.text); line = this.significant()) {
      const rest = line.text.slice(1).trimStart();
      if (!rest) {
        this.pos++;
        items.push(this.node(indent));
      } else if (KEY.test(rest) && !/^["'[{]/.test(rest)) {
        const offset = line.text.length - rest.length;
        this.raw[this.pos] = `${" ".repeat(indent + offset)}${rest}`;
        items.push(this.map(indent + offset));
      } else {
        this.pos++;
        items.push(scalar(rest, line.no));
      }
    }
    return items;
  }

  private map(indent: number): Yaml {
    const entries: Record<string, Yaml> = {};
    for (let line = this.significant(); line && line.indent === indent && !isDash(line.text); line = this.significant()) {
      const match = KEY.exec(line.text);
      if (match?.[1] === undefined) return fail(line.no, `expected "key: value", got "${line.text}"`);
      const key = keyName(match[1], line.no);
      if (Object.hasOwn(entries, key)) fail(line.no, `duplicate key "${key}"`);
      const rest = (match[2] ?? "").trim();
      this.pos++;
      const block = BLOCK.exec(rest);
      if (block) entries[key] = this.block(indent, block[1] === ">", block[2] === "-");
      else if (rest) entries[key] = scalar(rest, line.no);
      else {
        const next = this.significant();
        entries[key] = next && next.indent === indent && isDash(next.text) ? this.list(indent) : this.node(indent);
      }
    }
    return entries;
  }

  private block(parent: number, folded: boolean, strip: boolean): string {
    const lines: string[] = [];
    let blockIndent = -1;
    for (; this.pos < this.raw.length; this.pos++) {
      const source = this.raw[this.pos] ?? "";
      if (!source.trim()) {
        lines.push("");
        continue;
      }
      const indent = source.length - source.trimStart().length;
      if (indent <= parent) break;
      if (blockIndent < 0) blockIndent = indent;
      lines.push(source.slice(Math.min(blockIndent, indent)));
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const body = folded
      ? lines.reduce((text, line, index) => (index === 0 ? line : `${text}${line === "" || lines[index - 1] === "" ? "\n" : " "}${line}`), "")
      : lines.join("\n");
    return strip || body === "" ? body : `${body}\n`;
  }
}

/** Parse the YAML subset; a syntax error is a usage error that names the line. */
export function parseYaml(source: string): Yaml {
  return new Parser(source).parse();
}
