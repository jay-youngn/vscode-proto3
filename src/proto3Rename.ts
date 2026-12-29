import type * as vscode from 'vscode';
import {
  boundSegments,
  hasSymbol,
  parseProtoDocument,
  resolveOptionExtension,
  ProtoDocumentIndex,
  ProtoSourceRange,
  ProtoTypeIdentity,
  resolveTypeUsage,
} from './proto3TypeIndex';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';

type Callers = Map<ProtoDocumentIndex, ProtoDocumentIndex[]>;

export function renameTarget(
  index: ProtoDocumentIndex,
  visible: ProtoDocumentIndex[],
  offset: number
) {
  const contains = (r: ProtoSourceRange) => r.start <= offset && offset < r.end;
  const declaration = index.types.find(t => contains(t.range));
  if (declaration) return { type: declaration, range: declaration.range };
  const usage = index.usages.find(u => contains(u.range));
  const resolved = usage && resolveTypeUsage(index, usage, visible);
  if (!usage || !resolved) return;
  const selected = boundSegments(usage, resolved).find(s => contains(s.range));
  if (!selected) return;
  const type = visible
    .find(d => d.uri === resolved.uri)
    ?.types.find(t => t.fullName === selected.fullName);
  if (type) return { type, range: selected.range };
}

export function planRename(callers: Callers, target: ProtoTypeIdentity, newName: string) {
  if (!/^[a-zA-Z_]\w*$/.test(newName)) throw new Error('Enter a valid Proto identifier.');
  const changes = new Map<ProtoDocumentIndex, ProtoSourceRange[]>();
  const updated = new Map<string, ProtoDocumentIndex>();
  const name = target.fullName.split('.').pop()!;
  const nextName = target.fullName.slice(0, -name.length) + newName;
  if (name === newName) return changes;
  const owns = (type: ProtoTypeIdentity) =>
    type.uri === target.uri &&
    (type.fullName === target.fullName || type.fullName.startsWith(target.fullName + '.'));
  for (const [index, visible] of callers) {
    if (
      visible.some(
        d =>
          hasSymbol(d, nextName) ||
          d.packageName === nextName ||
          d.packageName.startsWith(nextName + '.')
      )
    )
      throw new Error('Name already in use: ' + nextName);
    const ranges: ProtoSourceRange[] = [];
    if (index.uri === target.uri) {
      const declaration = index.types.find(t => t.fullName === target.fullName);
      if (!declaration) throw new Error('Declaration changed. Try again.');
      if (declaration.group) throw new Error('Renaming a group would also rename its field.');
      ranges.push(declaration.range);
    }
    for (const usage of index.usages) {
      const resolved = resolveTypeUsage(index, usage, visible);
      if (!resolved) {
        if (
          usage.typeName.split('.').includes(name) &&
          (usage.kind !== 'option' || !resolveOptionExtension(index, usage, visible))
        )
          throw new Error(
            `Unresolved reference ${usage.extensionName ?? usage.typeName} in ${index.uri}`
          );
        continue;
      }
      if (!owns(resolved)) continue;
      const segment = boundSegments(usage, resolved).find(
        item => item.fullName === target.fullName
      );
      // An unqualified nested type can refer to the same child without spelling its parent.
      if (segment) ranges.push(segment.range);
    }
    if (!ranges.length) continue;
    let text = index.text;
    for (const r of ranges.sort((a, b) => b.start - a.start)) {
      if (text.slice(r.start, r.end) !== name)
        throw new Error('Unexpected identifier in ' + index.uri);
      text = text.slice(0, r.start) + newName + text.slice(r.end);
    }
    const candidate = parseProtoDocument(index.uri, text);
    if (
      !candidate ||
      candidate.usages.length !== index.usages.length ||
      candidate.types.length !== index.types.length
    )
      throw new Error('Rename would invalidate ' + index.uri);
    changes.set(index, ranges);
    updated.set(index.uri, candidate);
  }
  if (!updated.get(target.uri)?.types.some(t => t.fullName === nextName))
    throw new Error('Cannot safely rename this declaration.');
  // Recheck even unedited usages. A new local name can shadow a previously visible type.
  for (const [index, visible] of callers) {
    const next = updated.get(index.uri) ?? index;
    const scope = visible.map(d => updated.get(d.uri) ?? d);
    for (let i = 0; i < index.usages.length; i++) {
      const usage = index.usages[i];
      if (usage.kind === 'option') {
        const before = resolveOptionExtension(index, usage, visible);
        const after = resolveOptionExtension(next, next.usages[i], scope);
        const expected =
          before && owns({ uri: before.uri, fullName: before.scope })
            ? nextName + before.fullName.slice(target.fullName.length)
            : before?.fullName;
        if (before?.uri !== after?.uri || expected !== after?.fullName)
          throw new Error(`Rename would change option ${usage.extensionName} in ${index.uri}`);
      }
      const before = resolveTypeUsage(index, usage, visible);
      const after = resolveTypeUsage(next, next.usages[i], scope);
      const expected =
        before && owns(before)
          ? nextName + before.fullName.slice(target.fullName.length)
          : before?.fullName;
      if (before?.uri !== after?.uri || expected !== after?.fullName)
        throw new Error('Rename would change a type binding in ' + index.uri);
    }
  }
  return changes;
}

export class Proto3RenameProvider implements vscode.RenameProvider {
  constructor(private readonly types: Proto3TypeWorkspace) {}
  private async target(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ) {
    const api: typeof vscode = require('vscode');
    const index = this.types.getIndex(document);
    const selected =
      index &&
      renameTarget(index, await this.types.visibleFor(index, token), document.offsetAt(position));
    if (!selected || token.isCancellationRequested || index.text !== document.getText())
      throw new Error('Select a resolved message or enum name.');
    if (!api.workspace.getWorkspaceFolder(api.Uri.parse(selected.type.uri)))
      throw new Error('Cannot rename a dependency outside the workspace.');
    return selected;
  }
  async prepareRename(
    doc: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ) {
    const { range } = await this.target(doc, position, token);
    const api: typeof vscode = require('vscode');
    return new api.Range(doc.positionAt(range.start), doc.positionAt(range.end));
  }
  async provideRenameEdits(
    doc: vscode.TextDocument,
    position: vscode.Position,
    newName: string,
    token: vscode.CancellationToken
  ) {
    const version = doc.version;
    const selected = await this.target(doc, position, token);
    const { callers, checkCurrent, location } = await this.types.renameWorkspace(
      selected.type,
      token
    );
    const edits = planRename(callers, selected.type, newName);
    const api: typeof vscode = require('vscode');
    const result = new api.WorkspaceEdit();
    for (const [index, ranges] of edits) {
      for (const r of ranges) {
        const loc = location(index.uri, index.text, r);
        result.replace(loc.uri, loc.range, newName);
      }
    }
    await checkCurrent();
    if (doc.version !== version) throw new Error('Document changed. Try again.');
    return result;
  }
}
