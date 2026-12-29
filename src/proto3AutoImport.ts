import * as path from 'path';
import * as vscode from 'vscode';
import { getProject } from './proto3Configuration';
import { readStringSequence, sourceTokens, topLevelStatements } from './proto3SourceTokens';
import {
  ProtoDocumentIndex,
  ProtoTypeDeclaration,
  ProtoTypeUsage,
  resolveOptionExtension,
  resolveTypeUsage,
} from './proto3TypeIndex';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';

export function shortestTypeName(
  index: ProtoDocumentIndex,
  scope: string,
  target: ProtoTypeDeclaration,
  visible: readonly ProtoDocumentIndex[],
  kind: ProtoTypeUsage['kind'] = 'field',
  prefix = ''
): string | undefined {
  const parts = target.fullName.split('.');
  const names = parts.map((_, i) => parts.slice(i).join('.')).reverse();
  names.push(`.${target.fullName}`);
  for (const typeName of names) {
    // A qualified prefix must keep its namespace when the completion replaces it.
    if ((prefix.includes('.') || !target.name.startsWith(prefix)) && !typeName.startsWith(prefix))
      continue;
    const resolved = resolveTypeUsage(
      index,
      { typeName, scope, kind, owner: '', range: { start: 0, end: 0 } },
      visible
    );
    if (resolved?.uri === target.uri && resolved.fullName === target.fullName) return typeName;
  }
  return undefined;
}

/** Insert after the existing import group without sorting or rewriting source text. */
export function importInsertion(
  text: string,
  importPath: string
): { offset: number; text: string } | undefined {
  const tokens = sourceTokens(text);
  let anchor = 0;
  let imports = false;
  let quote = '"';
  for (const sourceStatement of topLevelStatements(tokens)) {
    const i = sourceStatement.startToken;
    const keyword = tokens[i];
    if (!['syntax', 'package', 'import'].includes(keyword.value) || keyword.kind !== 'identifier')
      continue;
    const isImport = keyword.value === 'import';
    const end = sourceStatement.nextToken - 1;
    if (!sourceStatement.complete || tokens[end].kind !== 'symbol' || tokens[end].value !== ';')
      continue;
    if (isImport) {
      let start = i + 1;
      if (tokens[start]?.kind === 'identifier' && ['public', 'weak'].includes(tokens[start].value))
        start++;
      const imported = readStringSequence(tokens, start);
      if (!imported || imported.nextToken !== end) continue;
      if (imported.value === importPath) return undefined;
      quote = text[imported.ranges[0].start];
      anchor = tokens[end].end;
      imports = true;
    } else if (!imports) anchor = tokens[end].end;
  }
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const escaped = importPath
    .replace(/\\/g, '\\\\')
    .replace(new RegExp(quote, 'g'), `\\${quote}`)
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/\0/g, '\\0');
  const statement = `import ${quote}${escaped}${quote};`;
  if (!anchor) {
    const first = tokens[0]?.start ?? text.length;
    const lineStart = Math.max(
      text.charCodeAt(0) === 0xfeff ? 1 : 0,
      text.lastIndexOf('\n', Math.max(0, first - 1)) + 1
    );
    const offset = text.slice(lineStart, first).trim() ? first : lineStart;
    return {
      offset,
      text: `${offset > 0 && !/[\r\n]$/.test(text.slice(0, offset)) ? eol : ''}${statement}${eol}`,
    };
  }
  // Consume only whitespace and comments on the anchor line. A declaration on that
  // same line is left intact and receives a separating newline.
  let cursor = anchor;
  while (cursor < text.length) {
    if (text[cursor] === '\n') return { offset: cursor + 1, text: `${statement}${eol}` };
    if (/[ \t\r]/.test(text[cursor])) {
      cursor++;
      continue;
    }
    if (text.slice(cursor, cursor + 2) === '//') {
      const end = text.indexOf('\n', cursor);
      return end < 0
        ? { offset: text.length, text: `${eol}${statement}${eol}` }
        : { offset: end + 1, text: `${statement}${eol}` };
    }
    if (text.slice(cursor, cursor + 2) === '/*') {
      const end = text.indexOf('*/', cursor + 2);
      if (end < 0) return undefined;
      cursor = end + 2;
      continue;
    }
    break;
  }
  return { offset: cursor, text: `${eol}${statement}${eol}` };
}

export interface AutoImportPlan {
  path: string;
  visible: ProtoDocumentIndex[];
}

function declaredNames(index: ProtoDocumentIndex): Set<string> {
  const names = new Set<string>();
  for (const type of index.types) {
    names.add(type.fullName);
    for (const field of type.fields) names.add(`${type.fullName}.${field.name}`);
    const parent = type.fullName.slice(0, Math.max(0, type.fullName.lastIndexOf('.')));
    for (const value of type.values) names.add([parent, value.name].filter(Boolean).join('.'));
  }
  const tokens = sourceTokens(index.text);
  for (let i = 0; i < tokens.length - 2; i++) {
    if (
      tokens[i].kind === 'identifier' &&
      tokens[i].value === 'service' &&
      tokens[i + 1].kind === 'identifier' &&
      tokens[i + 2].value === '{'
    )
      names.add([index.packageName, tokens[i + 1].value].filter(Boolean).join('.'));
  }
  return names;
}

/** Workspace discovery is lazy. File and document events invalidate individual entries. */
export class Proto3AutoImport implements vscode.Disposable {
  private files = new Map<string, vscode.Uri>();
  private indexes = new Map<string, ProtoDocumentIndex | undefined>();
  private discovered = false;
  private generation = 0;
  private disposed = false;
  private subscriptions: vscode.Disposable[] = [];

  constructor(private readonly types: Proto3TypeWorkspace) {
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.proto');
    const change = (uri: vscode.Uri) => {
      this.indexes.delete(uri.toString());
      if (vscode.workspace.getWorkspaceFolder(uri)) this.files.set(uri.toString(), uri);
      this.generation++;
    };
    this.subscriptions.push(
      watcher,
      watcher.onDidCreate(change),
      watcher.onDidChange(change),
      watcher.onDidDelete(uri => {
        this.files.delete(uri.toString());
        this.indexes.delete(uri.toString());
        this.generation++;
      }),
      vscode.workspace.onDidChangeTextDocument(event => {
        if (event.document.languageId === 'proto3' || event.document.uri.path.endsWith('.proto'))
          change(event.document.uri);
      }),
      vscode.workspace.onDidCloseTextDocument(document => {
        this.indexes.delete(document.uri.toString());
        this.generation++;
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.reset()),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('protoc') || event.affectsConfiguration('proto3'))
          this.reset();
      })
    );
  }

  public get revision(): number {
    return this.generation;
  }

  public dispose(): void {
    this.disposed = true;
    this.reset();
    for (const subscription of this.subscriptions) subscription.dispose();
    this.subscriptions = [];
  }

  private reset(): void {
    this.generation++;
    this.discovered = false;
    this.files.clear();
    this.indexes.clear();
  }

  private cancelled(token: vscode.CancellationToken): boolean {
    return this.disposed || token.isCancellationRequested;
  }

  private async discover(token: vscode.CancellationToken): Promise<void> {
    if (this.discovered || this.cancelled(token)) return;
    const generation = this.generation;
    try {
      const files = await vscode.workspace.findFiles('**/*.proto', null, undefined, token);
      if (this.cancelled(token) || generation !== this.generation) return;
      for (const uri of files) this.files.set(uri.toString(), uri);
      this.discovered = true;
    } catch {
      // A later completion retries discovery when the workspace becomes available.
    }
  }

  public async workspaceIndexes(token: vscode.CancellationToken): Promise<ProtoDocumentIndex[]> {
    await this.discover(token);
    if (this.cancelled(token)) return [];
    const generation = this.generation;
    const files = new Map(this.files);
    for (const document of vscode.workspace.textDocuments) {
      if (
        vscode.workspace.getWorkspaceFolder(document.uri) &&
        (document.uri.path.endsWith('.proto') || document.languageId === 'proto3')
      )
        files.set(document.uri.toString(), document.uri);
    }
    const result: ProtoDocumentIndex[] = [];
    for (const [key] of files) {
      if (this.cancelled(token) || generation !== this.generation) return [];
      let index = this.indexes.get(key);
      if (!this.indexes.has(key)) {
        index = await this.types.getFileIndex(key, token);
        if (this.cancelled(token) || generation !== this.generation) return [];
        this.indexes.set(key, index);
      }
      if (index) result.push(index);
    }
    return result;
  }

  private roots(source: vscode.Uri): vscode.Uri[] {
    const folder =
      vscode.workspace.getWorkspaceFolder(source) ||
      (source.scheme === 'untitled' ? vscode.workspace.workspaceFolders?.[0] : undefined);
    const scheme =
      source.scheme === 'untitled'
        ? folder?.uri || vscode.Uri.file(path.dirname(source.fsPath))
        : source;
    const paths = getProject(source).includes;
    return [...new Set(paths)].map(directory =>
      scheme.scheme === 'file'
        ? vscode.Uri.file(directory)
        : scheme.with({ path: directory.replace(/\\/g, '/'), query: '', fragment: '' })
    );
  }

  private async resolveImport(
    _from: vscode.Uri,
    imported: string,
    source: vscode.Uri,
    token: vscode.CancellationToken
  ): Promise<vscode.Uri | undefined> {
    if (path.posix.isAbsolute(imported) || imported.includes('\\')) return undefined;
    const roots = this.roots(source);
    for (const root of roots) {
      if (this.cancelled(token)) return undefined;
      const uri = vscode.Uri.joinPath(root, imported);
      if (
        vscode.workspace.textDocuments.some(document => document.uri.toString() === uri.toString())
      )
        return uri;
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (stat.type & vscode.FileType.File) return uri;
      } catch {
        /* Continue through the ordered include paths. */
      }
    }
    return undefined;
  }

  private async pathFor(
    source: vscode.Uri,
    target: vscode.Uri,
    token: vscode.CancellationToken
  ): Promise<string | undefined> {
    for (const root of this.roots(source)) {
      if (root.scheme !== target.scheme || root.authority !== target.authority) continue;
      const relative = path.posix.relative(root.path, target.path);
      if (!relative || relative.startsWith('../') || path.posix.isAbsolute(relative)) continue;
      const resolved = await this.resolveImport(source, relative, source, token);
      if (resolved?.toString() === target.toString()) return relative;
    }
    return undefined;
  }

  public async plan(
    index: ProtoDocumentIndex,
    target: ProtoDocumentIndex,
    visible: readonly ProtoDocumentIndex[],
    token: vscode.CancellationToken
  ): Promise<AutoImportPlan | undefined> {
    if (
      this.cancelled(token) ||
      index.uri === target.uri ||
      visible.some(document => document.uri === target.uri)
    )
      return undefined;
    const source = vscode.Uri.parse(index.uri);
    const importPath = await this.pathFor(source, vscode.Uri.parse(target.uri), token);
    if (!importPath || index.imports.some(imported => imported.path === importPath))
      return undefined;
    // Follow every import edge for cycle detection, including ordinary and weak imports.
    const visited = new Set<string>();
    const active = new Set<string>();
    const safe = async (document: ProtoDocumentIndex): Promise<boolean> => {
      if (this.cancelled(token) || document.uri === index.uri || active.has(document.uri))
        return false;
      if (visited.has(document.uri)) return true;
      active.add(document.uri);
      for (const imported of document.imports) {
        const uri = await this.resolveImport(
          vscode.Uri.parse(document.uri),
          imported.path,
          source,
          token
        );
        if (!uri) continue;
        if (uri.toString() === index.uri) return false;
        const dependency = await this.types.getFileIndex(uri.toString(), token);
        if (dependency && !(await safe(dependency))) return false;
      }
      active.delete(document.uri);
      visited.add(document.uri);
      return true;
    };
    if (!(await safe(target))) return undefined;
    // visibleFor(target) includes its private direct imports. Only target and its
    // public exports become visible when source imports target.
    const added = new Map<string, ProtoDocumentIndex>([[target.uri, target]]);
    const queue = [target];
    for (let i = 0; i < queue.length; i++) {
      for (const imported of queue[i].imports) {
        if (this.cancelled(token)) return undefined;
        if (imported.kind !== 'public') continue;
        const uri = await this.resolveImport(
          vscode.Uri.parse(queue[i].uri),
          imported.path,
          source,
          token
        );
        const dependency = uri && (await this.types.getFileIndex(uri.toString(), token));
        if (dependency && !added.has(dependency.uri)) {
          added.set(dependency.uri, dependency);
          queue.push(dependency);
        }
      }
    }
    const merged = [
      ...new Map(
        [...visible, ...added.values()].map(document => [document.uri, document])
      ).values(),
    ];
    const names = new Map<string, string>();
    for (const document of merged) {
      for (const name of declaredNames(document)) {
        const previous = names.get(name);
        if (previous && previous !== document.uri) return undefined;
        names.set(name, document.uri);
      }
    }
    for (const usage of index.usages) {
      const resolve = usage.kind === 'option' ? resolveOptionExtension : resolveTypeUsage;
      const before = resolve(index, usage, visible);
      const after = resolve(index, usage, merged);
      if (before && (before.uri !== after?.uri || before.fullName !== after.fullName))
        return undefined;
    }
    return this.cancelled(token) ? undefined : { path: importPath, visible: merged };
  }

  public async importPaths(
    source: vscode.Uri,
    prefix: string,
    token: vscode.CancellationToken
  ): Promise<{ path: string; directory: boolean }[]> {
    if (
      this.cancelled(token) ||
      prefix.includes('\\') ||
      path.posix.isAbsolute(prefix) ||
      prefix.split('/').includes('..')
    )
      return [];
    await this.discover(token);
    const result = new Map<string, boolean>();
    for (const uri of this.files.values()) {
      if (this.cancelled(token)) return [];
      if (uri.toString() === source.toString()) continue;
      const imported = await this.pathFor(source, uri, token);
      if (imported?.startsWith(prefix)) result.set(imported, false);
    }
    // External include roots are only listed at the directory the user entered.
    const directory = prefix.slice(0, prefix.lastIndexOf('/') + 1);
    for (const root of this.roots(source)) {
      if (this.cancelled(token)) return [];
      try {
        const entries = await vscode.workspace.fs.readDirectory(
          vscode.Uri.joinPath(root, directory)
        );
        for (const [name, type] of entries) {
          const isDirectory = Boolean(type & vscode.FileType.Directory);
          if (!isDirectory && !(type & vscode.FileType.File && name.endsWith('.proto'))) continue;
          const imported = directory + name + (isDirectory ? '/' : '');
          if (imported.startsWith(prefix)) result.set(imported, isDirectory);
        }
      } catch {
        /* Unavailable include directories do not suppress other candidates. */
      }
    }
    return this.cancelled(token)
      ? []
      : [...result]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([path, directory]) => ({ path, directory }));
  }
}
