import type * as vscode from 'vscode';
import { importCandidates } from './proto3Configuration';
import { sourceTokens } from './proto3SourceTokens';
import { ProtoDocumentIndex, parseProtoDocument, findTypeAtOffset } from './proto3TypeIndex';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';

export function importAt(text: string, offset: number, index?: ProtoDocumentIndex) {
  if (index)
    return index.imports.find(
      item => item.range && offset >= item.range.start && offset < item.range.end
    )?.path;
  const tokens = sourceTokens(text);
  const i = tokens.findIndex(t => t.kind === 'string' && offset >= t.start && offset < t.end);
  if (i < 1) return;
  const previous = tokens[i - 1].value;
  if (
    previous === 'import' ||
    (['public', 'weak'].includes(previous) && tokens[i - 2]?.value === 'import')
  )
    return tokens[i].value;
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
