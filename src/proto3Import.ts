import type * as vscode from 'vscode';
import { importCandidates } from './proto3Configuration';
import { readStringSequence, sourceTokens, topLevelStatements } from './proto3SourceTokens';
import { ProtoDocumentIndex, parseProtoDocument, findTypeAtOffset } from './proto3TypeIndex';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';

export function importAt(text: string, offset: number, index?: ProtoDocumentIndex) {
  if (index)
    return index.imports.find(
      item =>
        item.ranges?.some(range => offset >= range.start && offset < range.end) ||
        (item.range && offset >= item.range.start && offset < item.range.end)
    )?.path;
  const tokens = sourceTokens(text);
  for (const statement of topLevelStatements(tokens)) {
    const keyword = tokens[statement.startToken];
    if (keyword.kind !== 'identifier' || keyword.value !== 'import') continue;
    let start = statement.startToken + 1;
    if (tokens[start]?.kind === 'identifier' && ['public', 'weak'].includes(tokens[start].value))
      start++;
    const sequence = readStringSequence(tokens, start);
    if (sequence?.ranges.some(range => offset >= range.start && offset < range.end))
      return sequence.value;
  }
}

export async function resolveImport(
  document: vscode.TextDocument,
  position: vscode.Position,
  types: Proto3TypeWorkspace,
  token: vscode.CancellationToken
) {
  const imported = importAt(
    document.getText(),
    document.offsetAt(position),
    types.getIndex(document)
  );
  if (!imported) return;
  const api: typeof vscode = require('vscode');
  for (const uri of importCandidates(document.uri, imported)) {
    if (token.isCancellationRequested) return;
    if (api.workspace.textDocuments.some(d => d.uri.toString() === uri.toString())) return uri;
    try {
      const stat = await api.workspace.fs.stat(uri);
      if (stat.type & api.FileType.File) return uri;
    } catch {
      continue;
    }
  }
}

// Recover only missing closing braces for read-only navigation. Never use a repaired
// document for reference search or editing.
export async function incompleteType(
  document: vscode.TextDocument,
  position: vscode.Position,
  types: Proto3TypeWorkspace,
  token: vscode.CancellationToken
) {
  const text = document.getText();
  let depth = 0;
  for (const t of sourceTokens(text)) {
    if (t.kind === 'string') continue;
    if (t.value === '{') depth++;
    if (t.value === '}' && --depth < 0) return;
  }
  if (!depth) return;
  const partial = parseProtoDocument(document.uri.toString(), text + '\n' + '}'.repeat(depth));
  if (!partial) return;
  const visible = await types.visibleFor(partial, token);
  if (!token.isCancellationRequested && document.getText() === text)
    return findTypeAtOffset(partial, document.offsetAt(position), visible);
}
