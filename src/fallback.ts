/** 0.4.0 非 PTC preset 兼容：把 dshbridge_run_code 的程序内容回退为单个 DSH 原生工具调用。 */
import type { ToolWhitelist } from './wrapper.js';

export interface FallbackToolSchema {
  name: string;
  description?: string;
  parameters?: Record<string, unknown>;
}

export type FallbackParseResult =
  | { kind: 'tool'; name: string; args: Record<string, unknown> }
  | { kind: 'error'; message: string };

interface RawCall { name: string; argsText: string }

function isIdentStart(ch: string): boolean { return /[A-Za-z_$]/.test(ch); }
function isIdentPart(ch: string): boolean { return /[A-Za-z0-9_$]/.test(ch); }

function skipQuoted(code: string, start: number): number {
  const quote = code[start];
  let i = start + 1;
  while (i < code.length) {
    const ch = code[i];
    if (ch === '\\') { i += 2; continue; }
    if (ch === quote) return i + 1;
    i++;
  }
  return code.length;
}

function skipSpaceAndComments(code: string, i: number): number {
  while (i < code.length) {
    const ch = code[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') { i++; continue; }
    if (ch === '/' && code[i + 1] === '/') { const e = code.indexOf('\n', i + 2); i = e < 0 ? code.length : e + 1; continue; }
    if (ch === '/' && code[i + 1] === '*') { const e = code.indexOf('*/', i + 2); i = e < 0 ? code.length : e + 2; continue; }
    break;
  }
  return i;
}

function readBalancedArgs(code: string, open: number): { text: string; end: number } | undefined {
  let depth = 0;
  let i = open;
  while (i < code.length) {
    const ch = code[i];
    if (ch === "'" || ch === '"' || ch === '`') { i = skipQuoted(code, i); continue; }
    if (ch === '/' && (code[i + 1] === '/' || code[i + 1] === '*')) { i = skipSpaceAndComments(code, i); continue; }
    if (ch === '(') { depth++; i++; continue; }
    if (ch === ')') { depth--; if (depth === 0) return { text: code.slice(open + 1, i), end: i + 1 }; i++; continue; }
    i++;
  }
  return undefined;
}

/** 扫描代码中所有 `tools.<name>(...)` 调用（跳过字符串与注释）。 */
export function scanToolCalls(code: string): RawCall[] {
  const calls: RawCall[] = [];
  let i = 0;
  while (i < code.length) {
    const ch = code[i]!;
    if (ch === "'" || ch === '"' || ch === '`') { i = skipQuoted(code, i); continue; }
    if (ch === '/' && (code[i + 1] === '/' || code[i + 1] === '*')) { i = skipSpaceAndComments(code, i); continue; }
    if (isIdentStart(ch)) {
      let j = i;
      while (j < code.length && isIdentPart(code[j]!)) j++;
      const word = code.slice(i, j);
      if (word === 'tools') {
        let k = skipSpaceAndComments(code, j);
        if (code[k] === '?') k = skipSpaceAndComments(code, k + 1);
        if (code[k] === '.') {
          k = skipSpaceAndComments(code, k + 1);
          if (k < code.length && isIdentStart(code[k]!)) {
            let n = k;
            while (n < code.length && isIdentPart(code[n]!)) n++;
            const name = code.slice(k, n);
            let p = skipSpaceAndComments(code, n);
            if (code[p] === '?') { p = skipSpaceAndComments(code, p + 1); if (code[p] === '.') p = skipSpaceAndComments(code, p + 1); }
            if (code[p] === '(') {
              const args = readBalancedArgs(code, p);
              if (args !== undefined) { calls.push({ name, argsText: args.text }); i = args.end; continue; }
            }
          }
        }
      }
      i = j;
      continue;
    }
    i++;
  }
  return calls;
}

/** 解析 JS 字面量（JSON 超集：单引号、模板字符串、未加引号的 key、尾逗号、注释）。 */
class LiteralParser {
  private i = 0;
  constructor(private readonly s: string) {}
  private skip(): void { this.i = skipSpaceAndComments(this.s, this.i); }
  parse(): unknown {
    this.skip();
    const value = this.value();
    this.skip();
    if (this.i !== this.s.length) throw new Error('unexpected trailing input at offset ' + this.i);
    return value;
  }
  private value(): unknown {
    this.skip();
    const ch = this.s[this.i];
    if (ch === '{') return this.object();
    if (ch === '[') return this.array();
    if (ch === "'" || ch === '"' || ch === '`') return this.string(ch);
    if (ch === '-' || ch === '.' || (ch >= '0' && ch <= '9')) return this.number();
    if (ch !== undefined && isIdentStart(ch)) {
      const word = this.ident();
      if (word === 'true') return true;
      if (word === 'false') return false;
      if (word === 'null') return null;
      if (word === 'undefined') return undefined;
      throw new Error('unsupported identifier ' + word);
    }
    throw new Error('unexpected token ' + JSON.stringify(ch ?? 'end'));
  }
  private ident(): string {
    const start = this.i;
    while (this.i < this.s.length && isIdentPart(this.s[this.i]!)) this.i++;
    return this.s.slice(start, this.i);
  }
  private string(quote: string): string {
    this.i++;
    let out = '';
    while (this.i < this.s.length) {
      const ch = this.s[this.i]!;
      if (ch === quote) { this.i++; return out; }
      if (ch === '\\') {
        this.i++;
        const esc = this.s[this.i];
        if (esc === undefined) break;
        this.i++;
        if (esc === 'n') out += '\n';
        else if (esc === 'r') out += '\r';
        else if (esc === 't') out += '\t';
        else if (esc === 'b') out += '\b';
        else if (esc === 'f') out += '\f';
        else if (esc === 'v') out += '\u000b';
        else if (esc === '0') out += '\u0000';
        else if (esc === 'u') { const hex = this.s.slice(this.i, this.i + 4); if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new Error('bad \\u escape'); out += String.fromCharCode(parseInt(hex, 16)); this.i += 4; }
        else if (esc === 'x') { const hex = this.s.slice(this.i, this.i + 2); if (!/^[0-9a-fA-F]{2}$/.test(hex)) throw new Error('bad \\x escape'); out += String.fromCharCode(parseInt(hex, 16)); this.i += 2; }
        else if (esc === '\n') { /* line continuation */ }
        else if (esc === '\r') { if (this.s[this.i] === '\n') this.i++; }
        else out += esc;
        continue;
      }
      if (quote === '`' && ch === '$' && this.s[this.i + 1] === '{') throw new Error('template interpolation is not supported; pass a JSON literal');
      out += ch;
      this.i++;
    }
    throw new Error('unterminated string');
  }
  private number(): number {
    const m = /^-?(?:0[xX][0-9a-fA-F]+|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)/.exec(this.s.slice(this.i));
    if (m === null) throw new Error('invalid number');
    this.i += m[0].length;
    return Number(m[0]);
  }
  private object(): Record<string, unknown> {
    this.i++;
    const out: Record<string, unknown> = {};
    this.skip();
    if (this.s[this.i] === '}') { this.i++; return out; }
    while (true) {
      this.skip();
      const ch = this.s[this.i];
      let key: string;
      if (ch === "'" || ch === '"' || ch === '`') key = this.string(ch);
      else if (ch !== undefined && (isIdentStart(ch) || (ch >= '0' && ch <= '9'))) {
        if (ch >= '0' && ch <= '9') key = String(this.number());
        else key = this.ident();
      } else throw new Error('invalid object key');
      this.skip();
      if (this.s[this.i] !== ':') throw new Error('expected : after object key ' + key);
      this.i++;
      out[key] = this.value();
      this.skip();
      const sep = this.s[this.i];
      if (sep === ',') { this.i++; this.skip(); if (this.s[this.i] === '}') { this.i++; return out; } continue; }
      if (sep === '}') { this.i++; return out; }
      throw new Error('expected , or } in object');
    }
  }
  private array(): unknown[] {
    this.i++;
    const out: unknown[] = [];
    this.skip();
    if (this.s[this.i] === ']') { this.i++; return out; }
    while (true) {
      out.push(this.value());
      this.skip();
      const sep = this.s[this.i];
      if (sep === ',') { this.i++; this.skip(); if (this.s[this.i] === ']') { this.i++; return out; } continue; }
      if (sep === ']') { this.i++; return out; }
      throw new Error('expected , or ] in array');
    }
  }
}

/** 把 dshbridge_run_code 的程序内容解析为单个 DSH 原生工具调用；不支持/无对应工具时返回错误。 */
export function parseFallbackProgram(code: string, available: readonly string[]): FallbackParseResult {
  let calls: RawCall[];
  try { calls = scanToolCalls(code); } catch (error) { return { kind: 'error', message: 'DSH run_code compatibility: failed to scan program: ' + String(error instanceof Error ? error.message : error) }; }
  if (calls.length === 0) {
    return { kind: 'error', message: 'DSH run_code compatibility: no tools.<name>(...) call found in the program. This session has no run_code tool, so call exactly one available DSH tool as `await tools.<name>({ ... })`.' };
  }
  if (calls.length > 1) {
    return { kind: 'error', message: 'DSH run_code compatibility: the program calls ' + calls.length + ' DSH tools (' + calls.map((c) => c.name).join(', ') + '). This session has no run_code tool; only a single tools.<name>({...}) call per dshbridge_run_code is supported. Split it into separate dshbridge_run_code calls.' };
  }
  const call = calls[0]!;
  if (!available.includes(call.name)) {
    return { kind: 'error', message: 'DSH run_code compatibility: DSH tool `' + call.name + '` is not available in the current DSH session/preset. Available tools: ' + (available.length > 0 ? available.join(', ') : '(none)') + '.' };
  }
  let args: unknown;
  try { args = call.argsText.trim() === '' ? {} : new LiteralParser(call.argsText).parse(); }
  catch (error) { return { kind: 'error', message: 'DSH run_code compatibility: could not parse arguments of tools.' + call.name + '(...): ' + String(error instanceof Error ? error.message : error) + '. Pass a single JSON object literal, e.g. await tools.' + call.name + '({ "key": "value" }).' }; }
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    return { kind: 'error', message: 'DSH run_code compatibility: arguments to tools.' + call.name + ' must be a single JSON object literal.' };
  }
  return { kind: 'tool', name: call.name, args: args as Record<string, unknown> };
}

/** 按变体白名单过滤当前 DSH 会话声明的原生工具。 */
export function filterFallbackTools(tools: readonly FallbackToolSchema[], whitelist: ToolWhitelist): FallbackToolSchema[] {
  return tools.filter((tool) => whitelist.kind === 'all' ? !(whitelist.deny ?? []).includes(tool.name) : whitelist.allow.includes(tool.name));
}

/** 兼容模式下的基础说明（与标准 SDK 一起组成 dshbridge_run_code 的工具描述）。 */
export function buildFallbackBaseDescription(preset?: string): string {
  return [
    '## DSH run_code compatibility mode',
    'The current DSH session does not provide the `run_code` root tool' + (preset !== undefined ? ' (DSH preset: ' + preset + ')' : '') + '. This bridge parses the program content and forwards the single `tools.<name>(args)` call to DSH as a native DSH tool call.',
    'Write exactly one DSH tool call per `dshbridge_run_code` invocation, using one of the tools declared in the SDK below: `await tools.<name>({ ...JSON arguments object... });`.',
    'Variables, loops, conditionals, multiple tool calls and result post-processing are not supported; unsupported programs return an error. If the requested tool is not available in this DSH session, the call returns an error listing the available tools.',
    'The result returned by this tool is the DSH native tool result (text and images), not program output.',
  ].join('\n');
}

/** 把 JSON Schema 渲染成简洁的 TS 类型（用于标准 SDK 签名）。 */
function schemaToTs(schema: unknown, indent = 0): string {
  if (schema === null || typeof schema !== 'object') return 'unknown';
  const node = schema as Record<string, any>;
  if (Array.isArray(node.enum) && node.enum.length > 0) return node.enum.map((v: unknown) => JSON.stringify(v)).join(' | ');
  if (Array.isArray(node.anyOf) || Array.isArray(node.oneOf)) return (node.anyOf ?? node.oneOf).map((x: unknown) => schemaToTs(x, indent)).join(' | ');
  if (Array.isArray(node.type)) return node.type.map((t: unknown) => schemaToTs({ ...node, type: t }, indent)).join(' | ');
  const type = typeof node.type === 'string' ? node.type : undefined;
  if (type === 'string') return 'string';
  if (type === 'number' || type === 'integer') return 'number';
  if (type === 'boolean') return 'boolean';
  if (type === 'null') return 'null';
  if (type === 'array') return 'Array<' + (node.items !== undefined ? schemaToTs(node.items, indent) : 'unknown') + '>';
  if (type === 'object' || (node.properties !== undefined && typeof node.properties === 'object')) {
    const props = (node.properties ?? {}) as Record<string, unknown>;
    const required = new Set(Array.isArray(node.required) ? node.required as string[] : []);
    const keys = Object.keys(props);
    if (keys.length === 0) return 'Record<string, unknown>';
    const pad = '  '.repeat(indent + 1);
    const close = '  '.repeat(indent);
    const lines = keys.map((k) => {
      const optional = required.has(k) ? '' : '?';
      const key = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
      return pad + key + optional + ': ' + schemaToTs(props[k], indent + 1) + ';';
    });
    return '{\n' + lines.join('\n') + '\n' + close + '}';
  }
  return 'unknown';
}

/** 生成 DSH 标准 tools:sdk 片段格式的可用工具声明（`Available run_code tool name:` + TS 签名）。 */
export function buildFallbackSdk(tools: readonly FallbackToolSchema[]): string {
  const sorted = [...tools].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  const preamble = [
    'type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue }',
    'declare class Image { private constructor(); readonly attachmentId: string; readonly path: string; readonly width: number; readonly height: number; }',
    'declare function inspect(...values: unknown[]): void;',
  ].join('\n');
  const sections = sorted.map((tool) => {
    const params = schemaToTs(tool.parameters);
    const desc = (tool.description ?? '').replace(/\s+/g, ' ').trim();
    const heading = 'Available `run_code` tool `' + tool.name.replace(/`/g, '\\`') + '`:';
    const binding = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(tool.name) ? 'tools.' + tool.name : 'tools[' + JSON.stringify(tool.name) + ']';
    const signature = '```ts\n' + binding + ': (args: ' + params + ') => Promise<unknown>\n```';
    return (desc.length > 0 ? heading + '\n\n' + desc.slice(0, 1200) + '\n' + signature : heading + '\n' + signature);
  });
  const lines: string[] = ['## Writing code for run_code', '', 'Program-only SDK bindings:', '', '```ts\n' + preamble + '\n```'];
  if (sections.length === 0) lines.push('No DSH tools are available in the current DSH preset.');
  else lines.push(...sections);
  return lines.join('\n\n');
}
