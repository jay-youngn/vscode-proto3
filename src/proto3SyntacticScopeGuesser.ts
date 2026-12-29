import type * as vscode from 'vscode';
import { tokenize } from 'protobufjs';
import {
  ProtoStringSequence,
  readStringSequence,
  sourceTokens,
  SourceToken,
  topLevelStatements,
} from './proto3SourceTokens';
import {
  parseProtoDocument,
  ProtoDocumentIndex,
  ProtoTypeDeclaration,
  sourcePackageDeclaration,
} from './proto3TypeIndex';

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

export interface ProtoImportPathContext {
  sequence: ProtoStringSequence;
  logicalPrefixBeforeCursor: string;
  currentSegmentEnd: number;
  currentSegmentRange: { start: number; end: number };
  quote: string;
  literalSuffix: string;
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
  importPath?: ProtoImportPathContext;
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

function frameFor(statement: SourceToken[], start: number): Frame {
  const keyword = statement[0]?.value;
  if (keyword === 'message' || keyword === 'enum' || keyword === 'service' || keyword === 'oneof') {
    return { name: keyword, typeName: statement[1]?.value, start };
  }
  return { name: keyword === 'rpc' ? 'rpcbody' : 'other', start };
}

function importPathContext(
  text: string,
  offset: number,
  start: number,
  statement: SourceToken[]
): ProtoImportPathContext | undefined {
  if (statement[0]?.kind !== 'identifier' || statement[0].value !== 'import') return;
  let first = 1;
  if (
    statement[first]?.kind === 'identifier' &&
    ['public', 'weak'].includes(statement[first].value)
  )
    first++;
  if (statement.slice(first).some(token => token.kind !== 'string')) return;
  const rawPrefix = text.slice(start + 1, offset);
  // Replacing from inside an escape would change the decoded, preserved prefix.
  if (/[\r\n]/.test(rawPrefix) || (rawPrefix.match(/\\*$/)?.[0].length ?? 0) % 2) return;
  const quote = text[start];
  let end = start + 1;
  while (end < text.length && text[end] !== quote && !/[\r\n]/.test(text[end])) {
    if (text[end] === '\\') end++;
    end++;
  }
  if (offset > end) return;
  const closed = text[end] === quote;
  const active: SourceToken = {
    kind: 'string',
    start,
    end: end + (closed ? 1 : 0),
    value: tokenize.unescape(text.slice(start + 1, end)),
  };
  const tail = closed
    ? sourceTokens(text.slice(end + 1)).map(token => ({
        ...token,
        start: token.start + end + 1,
        end: token.end + end + 1,
      }))
    : [];
  const tokens = [...statement, active, ...tail];
  const sequence = readStringSequence(tokens, first);
  if (!sequence) return;
  const previous = readStringSequence(statement, first)?.value || '';
  return {
    sequence,
    logicalPrefixBeforeCursor: previous + tokenize.unescape(rawPrefix),
    currentSegmentEnd: end,
    currentSegmentRange: { start: active.start, end: active.end },
    quote,
    literalSuffix: readStringSequence(tail, 0)?.value || '',
  };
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
      sourcePackageDeclaration(sourceTokens(text))?.name ?? '',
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
  if (state.kind === 'string' && stack.length === 0) {
    const imported = importPathContext(text, offset, state.start, statement);
    if (imported) {
      context.ignored = false;
      context.importPath = imported;
      context.start = offset;
      context.end = imported.currentSegmentEnd;
    }
  }
  return context;
}

function completeImports(tokens: SourceToken[]): ProtoDocumentIndex['imports'] {
  const imports: ProtoDocumentIndex['imports'] = [];
  for (const statement of topLevelStatements(tokens)) {
    const keyword = tokens[statement.startToken];
    if (!statement.complete || keyword.kind !== 'identifier' || keyword.value !== 'import')
      continue;
    let start = statement.startToken + 1;
    const modifier = tokens[start];
    const kind =
      modifier?.kind === 'identifier' && (modifier.value === 'public' || modifier.value === 'weak')
        ? modifier.value
        : 'normal';
    if (kind !== 'normal') start++;
    const sequence = readStringSequence(tokens, start);
    const end = tokens[sequence?.nextToken ?? -1];
    if (
      !sequence ||
      sequence.nextToken !== statement.nextToken - 1 ||
      end?.kind !== 'symbol' ||
      end.value !== ';'
    )
      continue;
    imports.push({
      path: sequence.value,
      kind,
      range: sequence.ranges[0],
      ranges: sequence.ranges,
    });
  }
  return imports;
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
  if (parsed) {
    parsed.text = text;
    parsed.imports = completeImports(repairedTokens);
    return parsed;
  }
  const tokens = original;
  const index: ProtoDocumentIndex = {
    uri,
    text,
    packageName: sourcePackageDeclaration(tokens)?.name ?? '',
    types: [],
    imports: completeImports(tokens),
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
