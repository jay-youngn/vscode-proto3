import type * as vscode from 'vscode';
import { sourceTokens, SourceToken } from './proto3SourceTokens';

type OutlineKind = 'message' | 'enum' | 'enumValue' | 'oneof' | 'field' | 'rpc' | 'service';
type Scope = 'file' | 'message' | 'enum' | 'oneof' | 'service';

export interface ProtoDocumentSymbol {
  name: string;
  detail: string;
  kind: OutlineKind;
  range: { start: number; end: number };
  selectionRange: { start: number; end: number };
  children: ProtoDocumentSymbol[];
}

/** Parse the current source, retaining offsets even while declarations are incomplete. */
export function parseProtoDocumentSymbols(text: string): ProtoDocumentSymbol[] {
  const tokens = sourceTokens(text);
  let cursor = 0;

  function value(index = cursor): string | undefined {
    const token = tokens[index];
    return token?.kind === 'string' ? undefined : token?.value;
  }

  function identifier(index: number): SourceToken | undefined {
    const token = tokens[index];
    return token?.kind === 'identifier' ? token : undefined;
  }

  function typeEnd(index: number): number {
    if (value(index) === '.') index++;
    if (!identifier(index)) return -1;
    index++;
    while (value(index) === '.' && identifier(index + 1)) index += 2;
    return index;
  }

  function fieldHead(index: number): { name: number; detail: string } | undefined {
    if (['optional', 'required', 'repeated'].includes(value(index) || '')) index++;
    const start = index;
    let end: number;
    if (value(index) === 'map' && value(index + 1) === '<') {
      const keyEnd = typeEnd(index + 2);
      if (keyEnd < 0 || value(keyEnd) !== ',') return undefined;
      const mappedEnd = typeEnd(keyEnd + 1);
      if (mappedEnd < 0 || value(mappedEnd) !== '>') return undefined;
      end = mappedEnd + 1;
    } else {
      end = typeEnd(index);
    }
    if (end < 0 || !identifier(end)) return undefined;
    return {
      name: end,
      detail: tokens
        .slice(start, end)
        .map(token => token.value)
        .join(''),
    };
  }

  function blockKind(scope: Scope, index: number): Exclude<Scope, 'file'> | undefined {
    const keyword = value(index);
    if (
      ((scope === 'file' || scope === 'message') &&
        (keyword === 'message' || keyword === 'enum')) ||
      (scope === 'file' && keyword === 'service') ||
      (scope === 'message' && keyword === 'oneof')
    ) {
      return keyword as Exclude<Scope, 'file'>;
    }
    return undefined;
  }

  function startsMember(scope: Scope, index: number): boolean {
    if (blockKind(scope, index) && identifier(index + 1)) return true;
    if (scope === 'service') return value(index) === 'rpc' && !!identifier(index + 1);
    if (scope === 'enum') return !!identifier(index) && value(index + 1) === '=';
    if (scope === 'message' || scope === 'oneof') {
      const head = fieldHead(index);
      return !!head && value(head.name + 1) === '=';
    }
    return false;
  }

  // Balanced option bodies and field options cannot introduce outline declarations.
  // A new member on a later line also recovers from a missing semicolon.
  function statementEnd(scope: Scope, recover = true, blockStatement = false): number {
    const stack: string[] = [];
    let end = tokens[cursor - 1]?.end ?? 0;
    while (cursor < tokens.length) {
      const token = tokens[cursor];
      const current = value();
      // An unfinished bracket or RPC parameter list must not swallow its parent's brace.
      if (current === '}' && !stack.includes('}')) break;
      if (stack.length === 0) {
        if (recover && startsMember(scope, cursor) && /[\r\n]/.test(text.slice(end, token.start))) {
          break;
        }
      }
      cursor++;
      end = token.end;
      if (current === '{' || current === '[' || current === '(') {
        stack.push(current === '{' ? '}' : current === '[' ? ']' : ')');
      } else if (stack.length > 0 && current === stack[stack.length - 1]) {
        stack.pop();
        if (blockStatement && current === '}' && stack.length === 0) break;
      } else if (current === ';' && stack.length === 0) {
        break;
      }
    }
    return end;
  }

  function symbol(
    kind: OutlineKind,
    start: SourceToken,
    name: SourceToken,
    end: number,
    detail = '',
    children: ProtoDocumentSymbol[] = []
  ): ProtoDocumentSymbol {
    return {
      name: name.value,
      detail,
      kind,
      range: { start: start.start, end },
      selectionRange: { start: name.start, end: name.end },
      children,
    };
  }

  function parseScope(scope: Scope): ProtoDocumentSymbol[] {
    const result: ProtoDocumentSymbol[] = [];
    while (cursor < tokens.length && (scope === 'file' || value() !== '}')) {
      const start = tokens[cursor];
      const keyword = value();
      const kind = blockKind(scope, cursor);
      if (kind && identifier(cursor + 1)) {
        const name = tokens[cursor + 1];
        cursor += 2;
        let children: ProtoDocumentSymbol[] = [];
        let end = name.end;
        if (value() === '{') {
          cursor++;
          children = parseScope(kind);
          end = value() === '}' ? tokens[cursor++].end : text.length;
        } else if (cursor === tokens.length) {
          end = text.length;
        }
        result.push(symbol(kind, start, name, end, '', children));
        continue;
      }
      if (keyword === ';' || keyword === '}') {
        cursor++;
        continue;
      }
      if (
        [
          'option',
          'reserved',
          'extensions',
          'extend',
          'syntax',
          'edition',
          'package',
          'import',
        ].includes(keyword || '')
      ) {
        cursor++;
        statementEnd(scope, false, keyword === 'extend');
        continue;
      }
      if (scope === 'service' && keyword === 'rpc' && identifier(cursor + 1)) {
        const name = tokens[cursor + 1];
        cursor += 2;
        result.push(symbol('rpc', start, name, statementEnd(scope, true, true)));
        continue;
      }
      if (scope === 'enum' && identifier(cursor) && value(cursor + 1) === '=') {
        cursor++;
        result.push(symbol('enumValue', start, start, statementEnd(scope)));
        continue;
      }
      const head = scope === 'message' || scope === 'oneof' ? fieldHead(cursor) : undefined;
      if (head && ['=', ';', '}', undefined].includes(value(head.name + 1))) {
        const name = tokens[head.name];
        cursor = head.name + 1;
        result.push(symbol('field', start, name, statementEnd(scope), head.detail));
        continue;
      }
      cursor++;
      statementEnd(scope);
    }
    return result;
  }

  return parseScope('file');
}

export class Proto3DocumentSymbolProvider implements vscode.DocumentSymbolProvider {
  provideDocumentSymbols(
    doc: vscode.TextDocument,
    token: vscode.CancellationToken
  ): vscode.DocumentSymbol[] {
    if (token.isCancellationRequested) return [];
    const { DocumentSymbol, Range, SymbolKind } = require('vscode') as typeof vscode;
    const kinds = {
      message: SymbolKind.Struct,
      enum: SymbolKind.Enum,
      enumValue: SymbolKind.EnumMember,
      oneof: SymbolKind.Struct,
      field: SymbolKind.Field,
      rpc: SymbolKind.Method,
      service: SymbolKind.Class,
    };
    const convert = (entry: ProtoDocumentSymbol): vscode.DocumentSymbol => {
      const range = new Range(doc.positionAt(entry.range.start), doc.positionAt(entry.range.end));
      const selection = new Range(
        doc.positionAt(entry.selectionRange.start),
        doc.positionAt(entry.selectionRange.end)
      );
      const result = new DocumentSymbol(
        entry.name,
        entry.detail,
        kinds[entry.kind],
        range,
        selection
      );
      result.children = entry.children.map(convert);
      return result;
    };
    // Parse each snapshot directly, so reopened documents and skipped versions stay current.
    return parseProtoDocumentSymbols(doc.getText()).map(convert);
  }
}
