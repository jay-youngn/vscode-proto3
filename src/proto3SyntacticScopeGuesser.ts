import type * as vscode from 'vscode';
import { sourceTokens, SourceToken } from './proto3SourceTokens';
import { parseProtoDocument, ProtoDocumentIndex, ProtoTypeDeclaration } from './proto3TypeIndex';

export type CompletionScope =
  | 'root'
  | 'message'
  | 'oneof'
  | 'enum'
  | 'service'
  | 'rpcbody'
  | 'other';

interface Frame {
  name: CompletionScope;
  typeName?: string;
  start: number;
}

export interface ProtoCompletionContext {
  scope: CompletionScope;
  typeScope: string;
  syntax: 2 | 3;
  statement: string;
  prefix: string;
  start: number;
  end: number;
  ignored: boolean;
  importPath?: string;
  importQuote?: string;
}

/** Strings and comments can be unfinished while the user is typing. */
function lexicalState(text: string): { kind: 'code' | 'comment' | 'string'; start: number } {
  let kind: 'code' | 'line' | 'block' | 'string' = 'code';
  let start = 0;
  let quote = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    const next = text[i + 1];
    if (kind === 'line') {
      if (c === '\n' || c === '\r') kind = 'code';
    } else if (kind === 'block') {
      if (c === '*' && next === '/') {
        kind = 'code';
        i++;
      }
    } else if (kind === 'string') {
      if (c === '\\') i++;
      else if (c === quote) kind = 'code';
    } else if (c === '/' && (next === '/' || next === '*')) {
      kind = next === '/' ? 'line' : 'block';
      start = i++;
    } else if (c === '"' || c === "'") {
      kind = 'string';
      quote = c;
      start = i;
    }
  }
  return { kind: kind === 'line' || kind === 'block' ? 'comment' : kind, start };
}

function packageName(tokens: SourceToken[]): string {
  let depth = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i].kind === 'symbol' && tokens[i].value === '{') depth++;
    if (tokens[i].kind === 'symbol' && tokens[i].value === '}') depth--;
    if (depth === 0 && tokens[i].kind === 'identifier' && tokens[i].value === 'package') {
      const parts: string[] = [];
      for (let j = i + 1; j < tokens.length && tokens[j].value !== ';'; j++) {
        if (tokens[j].kind !== 'identifier' && tokens[j].value !== '.') break;
        parts.push(tokens[j].value);
      }
      return parts.join('');
    }
  }
  return '';
}

function frameFor(statement: SourceToken[], start: number): Frame {
  const keyword = statement[0]?.value;
  if (keyword === 'message' || keyword === 'enum' || keyword === 'service' || keyword === 'oneof') {
    return { name: keyword, typeName: statement[1]?.value, start };
  }
  return { name: keyword === 'rpc' ? 'rpcbody' : 'other', start };
}

export function completionContext(text: string, offset: number): ProtoCompletionContext {
  const before = text.slice(0, offset);
  const state = lexicalState(before);
  const tokens = sourceTokens(state.kind === 'code' ? before : before.slice(0, state.start));
  const stack: Frame[] = [];
  let statement: SourceToken[] = [];
  let syntax: 2 | 3 = 2;
  for (const token of tokens) {
    if (token.value === '{' && token.kind === 'symbol') {
      stack.push(frameFor(statement, token.start));
      statement = [];
    } else if (token.value === '}' && token.kind === 'symbol') {
      stack.pop();
      statement = [];
    } else if (token.value === ';' && token.kind === 'symbol') {
      if (statement[0]?.value === 'syntax' && statement[2]?.value === 'proto3') syntax = 3;
      statement = [];
    } else {
      statement.push(token);
    }
  }
  const prefix = before.match(/[A-Za-z_0-9.]*$/)?.[0] || '';
  const suffix = text.slice(offset).match(/^[A-Za-z_0-9.]*/)?.[0] || '';
  const context: ProtoCompletionContext = {
    scope: stack[stack.length - 1]?.name || 'root',
    typeScope: [
      packageName(sourceTokens(text)),
      ...stack.filter(f => f.name === 'message' || f.name === 'service').map(f => f.typeName),
    ]
      .filter(Boolean)
      .join('.'),
    syntax,
    statement: statement
      .map(t => (t.kind === 'string' ? JSON.stringify(t.value) : t.value))
      .join(' '),
    prefix,
    start: offset - prefix.length,
    end: offset + suffix.length,
    ignored: state.kind !== 'code',
  };
  if (state.kind === 'string' && /^import(?:\s+(?:public|weak))?$/.test(context.statement)) {
    context.ignored = false;
    context.importPath = before.slice(state.start + 1);
    context.importQuote = text[state.start];
    context.start = state.start + 1;
    let end = offset;
    while (end < text.length && text[end] !== context.importQuote && !/[\r\n]/.test(text[end]))
      end++;
    context.end = end;
  }
  return context;
}

/** Preserve complete declarations and imports even when the active field is incomplete. */
export function completionIndex(
  uri: string,
  text: string,
  offset = text.length
): ProtoDocumentIndex {
  // Remove the statement being edited and close open scopes before parsing. This
  // preserves complete field symbols/usages in an otherwise incomplete document.
  const state = lexicalState(text);
  const original = sourceTokens(state.kind === 'code' ? text : text.slice(0, state.start));
  let boundary = 0;
  for (const token of original) {
    if (token.start >= offset) break;
    if (token.kind === 'symbol' && [';', '{', '}'].includes(token.value)) boundary = token.end;
  }
  let end = offset;
  while (end < text.length && !/[;{}\r\n]/.test(text[end])) end++;
  if (text[end] === ';') end++;
  let repaired =
    text.slice(0, boundary) + text.slice(boundary, end).replace(/[^\r\n]/g, ' ') + text.slice(end);
  const repairedTokens = sourceTokens(repaired);
  const braces = repairedTokens.reduce(
    (depth, token) =>
      token.kind === 'symbol'
        ? depth + (token.value === '{' ? 1 : token.value === '}' ? -1 : 0)
        : depth,
    0
  );
  repaired += '}'.repeat(Math.max(0, braces));
  const parsed = parseProtoDocument(uri, repaired);
  if (parsed) parsed.text = text;
  if (parsed) return parsed;
  const tokens = original;
  const index: ProtoDocumentIndex = {
    uri,
    text,
    packageName: packageName(tokens),
    types: [],
    imports: [],
    usages: [],
  };
  const stack: { name: string; declaration?: ProtoTypeDeclaration }[] = [];
  let statement: SourceToken[] = [];
  for (const token of tokens) {
    if (token.value === '{' && token.kind === 'symbol') {
      const kind = statement[0]?.value;
      const name = statement[1];
      let declaration: ProtoTypeDeclaration | undefined;
      const parent = [...stack].reverse().find(f => f.declaration)?.declaration;
      if (
        (kind === 'message' || kind === 'enum') &&
        name?.kind === 'identifier' &&
        stack.every(f => f.name === 'message')
      ) {
        declaration = {
          uri,
          fullName: [parent?.fullName || index.packageName, name.value].filter(Boolean).join('.'),
          name: name.value,
          kind,
          range: { start: name.start, end: name.end },
          fields: [],
          values: [],
          nestedTypes: [],
        };
        index.types.push(declaration);
        parent?.nestedTypes.push(declaration);
      }
      stack.push({ name: kind || '', declaration });
      statement = [];
    } else if (token.value === '}' && token.kind === 'symbol') {
      stack.pop();
      statement = [];
    } else if (token.value === ';' && token.kind === 'symbol') {
      if (!stack.length && statement[0]?.value === 'import') {
        const imported = statement.filter(t => t.kind === 'string');
        const modifier =
          statement[1]?.kind === 'identifier' &&
          (statement[1].value === 'public' || statement[1].value === 'weak')
            ? statement[1].value
            : undefined;
        if (imported.length)
          index.imports.push({
            path: imported.map(part => part.value).join(''),
            kind: modifier ?? 'normal',
            range: { start: imported[0].start, end: imported[0].end },
            ranges: imported.map(part => ({ start: part.start, end: part.end })),
          });
      }
      statement = [];
    } else statement.push(token);
  }
  return index;
}

/** Kept for callers using the original scope helper. */
export function SyntacticGuessScope(
  document: vscode.TextDocument,
  position: vscode.Position
): { name: string } | null {
  const context = completionContext(document.getText(), document.offsetAt(position));
  if (context.scope === 'root') return null;
  if (/^rpc\s+\w+\s*\([^)]*$/.test(context.statement)) return { name: 'rpc' };
  if (/^rpc\s+\w+\s*\([^)]*\)\s*returns\s*\([^)]*$/.test(context.statement))
    return { name: 'returns' };
  return { name: context.scope };
}
