import type * as vscode from 'vscode';
import * as path from 'path';
import {
  findTypeAtOffset,
  parseProtoDocument,
  ProtoDocumentIndex,
  ProtoSourceRange,
  ProtoTypeDeclaration,
  ProtoTypeIdentity,
  resolveTypeUsage,
} from './proto3TypeIndex';

export interface ProtoDocumentSnapshot {
  uri: string;
  text: string;
}

export interface ProtoTypeWorkspaceHost {
  openDocuments(): readonly ProtoDocumentSnapshot[];
  findProtoFiles(token: vscode.CancellationToken): Promise<readonly string[]>;
  readFile(uri: string): Promise<string | undefined>;
  importCandidates(fromUri: string, importPath: string, sourceUri: string): readonly string[];
  location(uri: string, text: string, range: ProtoSourceRange): vscode.Location;
}

interface CachedDocument {
  text: string;
  index: ProtoDocumentIndex | undefined;
}

interface QuerySession {
  documents: Map<string, ProtoDocumentIndex | undefined>;
  openDocuments: Map<string, string>;
  sourceTexts: Map<string, string | undefined>;
}

/** A query reads each file once and resolves imports without scanning include directories. */
export class Proto3TypeWorkspace {
  private readonly cache = new Map<string, CachedDocument>();
  private disposed = false;

  constructor(private readonly host: ProtoTypeWorkspaceHost = createVSCodeHost()) {}

  public getIndex(document: vscode.TextDocument): ProtoDocumentIndex | undefined {
    return this.indexText(document.uri.toString(), document.getText());
  }

  public async resolveAt(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<ProtoTypeDeclaration | undefined> {
    if (this.cancelled(token)) return undefined;
    const index = this.getIndex(document);
    if (!index) return undefined;
    const offset = document.offsetAt(position);
    const declaration = index.types.find(
      type => offset >= type.range.start && offset < type.range.end
    );
    if (declaration) return declaration;
    const session = this.session();
    session.documents.set(index.uri, index);
    session.sourceTexts.set(index.uri, index.text);
    const visible = await this.visibleDocuments(index, session, token);
    if (
      this.cancelled(token) ||
      document.getText() !== index.text ||
      !this.isSessionCurrent(session)
    )
      return undefined;
    return findTypeAtOffset(index, offset, visible);
  }

  public async locate(
    identity: ProtoTypeIdentity,
    token: vscode.CancellationToken
  ): Promise<vscode.Location | undefined> {
    const session = this.session();
    const index = await this.load(identity.uri, session, token);
    const declaration = index?.types.find(type => type.fullName === identity.fullName);
    if (!index || !declaration || this.cancelled(token) || !this.isSessionCurrent(session))
      return undefined;
    return this.host.location(index.uri, index.text, declaration.range);
  }

  public async findReferences(
    identity: ProtoTypeIdentity,
    includeDeclaration: boolean,
    token: vscode.CancellationToken
  ): Promise<vscode.Location[]> {
    if (this.cancelled(token)) return [];
    const session = this.session();
    const targetIndex = await this.load(identity.uri, session, token);
    const target = targetIndex?.types.find(type => type.fullName === identity.fullName);
    if (!target || !targetIndex || this.cancelled(token)) return [];

    let files: readonly string[] = [];
    try {
      files = await this.host.findProtoFiles(token);
    } catch {
      // Open documents remain searchable when a workspace folder is unavailable.
    }
    const candidates = new Set([...files, ...session.openDocuments.keys()]);
    const matches: { index: ProtoDocumentIndex; range: ProtoSourceRange }[] = [];
    if (includeDeclaration) matches.push({ index: targetIndex, range: target.range });
    for (const uri of candidates) {
      if (this.cancelled(token)) return [];
      const index = await this.load(uri, session, token);
      if (!index) continue;
      const visible = await this.visibleDocuments(index, session, token);
      for (const usage of index.usages) {
        if (this.cancelled(token)) return [];
        const resolved = resolveTypeUsage(index, usage, visible);
        if (resolved?.uri === target.uri && resolved.fullName === target.fullName) {
          matches.push({ index, range: usage.range });
        }
      }
    }

    if (this.cancelled(token) || !this.isSessionCurrent(session)) return [];
    const seen = new Set<string>();
    return matches
      .filter(({ index, range }) => {
        const key = `${index.uri}:${range.start}:${range.end}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .map(({ index, range }) => this.host.location(index.uri, index.text, range));
  }

  public dispose(): void {
    this.disposed = true;
    this.cache.clear();
  }

  private cancelled(token: vscode.CancellationToken): boolean {
    return this.disposed || token.isCancellationRequested;
  }

  private session(): QuerySession {
    return {
      documents: new Map(),
      openDocuments: new Map(
        this.host.openDocuments().map(document => [document.uri, document.text])
      ),
      sourceTexts: new Map(),
    };
  }

  private isSessionCurrent(session: QuerySession): boolean {
    const opened = new Map(
      this.host.openDocuments().map(document => [document.uri, document.text])
    );
    for (const [uri, text] of session.sourceTexts) {
      if (opened.has(uri) && opened.get(uri) !== text) return false;
      if (session.openDocuments.has(uri) && !opened.has(uri)) return false;
    }
    return true;
  }

  private indexText(uri: string, text: string): ProtoDocumentIndex | undefined {
    if (this.disposed) return undefined;
    const cached = this.cache.get(uri);
    if (cached?.text === text) return cached.index;
    const index = parseProtoDocument(uri, text);
    this.cache.delete(uri);
    this.cache.set(uri, { text, index });
    // Bound retained source text even when many workspaces or external imports are visited.
    if (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!);
    return index;
  }

  private async load(
    uri: string,
    session: QuerySession,
    token: vscode.CancellationToken
  ): Promise<ProtoDocumentIndex | undefined> {
    if (this.cancelled(token)) return undefined;
    if (session.documents.has(uri)) return session.documents.get(uri);
    let text = session.openDocuments.get(uri);
    if (text === undefined) {
      try {
        text = await this.host.readFile(uri);
      } catch {
        text = undefined;
      }
    }
    if (this.cancelled(token)) return undefined;
    const index = text === undefined ? undefined : this.indexText(uri, text);
    if (text === undefined) this.cache.delete(uri);
    session.sourceTexts.set(uri, text);
    session.documents.set(uri, index);
    return index;
  }

  private async visibleDocuments(
    index: ProtoDocumentIndex,
    session: QuerySession,
    token: vscode.CancellationToken
  ): Promise<ProtoDocumentIndex[]> {
    const visible = new Map<string, ProtoDocumentIndex>([[index.uri, index]]);
    const queue = [{ index, publicOnly: false }];
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const current = queue[cursor];
      for (const imported of current.index.imports) {
        if (this.cancelled(token)) return [];
        if (current.publicOnly && imported.kind !== 'public') continue;
        const candidates = this.host.importCandidates(current.index.uri, imported.path, index.uri);
        for (const uri of candidates) {
          const dependency = await this.load(uri, session, token);
          if (!dependency) {
            // An existing but invalid file must not fall through to a different include root.
            if (session.sourceTexts.get(uri) !== undefined) break;
            continue;
          }
          if (!visible.has(uri)) {
            visible.set(uri, dependency);
            queue.push({ index: dependency, publicOnly: true });
          }
          break;
        }
      }
    }
    return [...visible.values()];
  }
}

export function protoIncludePaths(options: readonly string[], baseDirectory: string): string[] {
  const paths: string[] = [];
  for (let i = 0; i < options.length; i++) {
    const option = options[i];
    let directory: string | undefined;
    if (option === '-I' || option === '--proto_path') {
      if (options[i + 1] && !options[i + 1].startsWith('-')) directory = options[++i];
    } else if (option.startsWith('--proto_path=')) {
      directory = option.slice('--proto_path='.length);
    } else if (option.startsWith('-I')) {
      directory = option.slice(2);
    }
    if (!directory) continue;
    if (
      directory.length >= 2 &&
      ((directory.startsWith('"') && directory.endsWith('"')) ||
        (directory.startsWith("'") && directory.endsWith("'")))
    ) {
      directory = directory.slice(1, -1);
    }
    if (directory) paths.push(path.resolve(baseDirectory, directory));
  }
  return [...new Set(paths)];
}

export function createVSCodeHost(api: typeof vscode = require('vscode')): ProtoTypeWorkspaceHost {
  return {
    openDocuments: () =>
      api.workspace.textDocuments
        .filter(
          document => document.languageId === 'proto3' || document.uri.path.endsWith('.proto')
        )
        .map(document => ({ uri: document.uri.toString(), text: document.getText() })),
    findProtoFiles: async token =>
      (await api.workspace.findFiles('**/*.proto', null, undefined, token)).map(uri =>
        uri.toString()
      ),
    readFile: async uri =>
      Buffer.from(await api.workspace.fs.readFile(api.Uri.parse(uri))).toString('utf8'),
    importCandidates: (fromUri, importPath, sourceUri) => {
      const from = api.Uri.parse(fromUri);
      const source = api.Uri.parse(sourceUri);
      const folder =
        api.workspace.getWorkspaceFolder(source) ||
        (source.scheme === 'untitled' ? api.workspace.workspaceFolders?.[0] : undefined);
      const base = folder?.uri.fsPath || path.dirname(source.fsPath);
      const scoped = api.workspace.getConfiguration('protoc', folder?.uri);
      const global = api.workspace.getConfiguration('protoc');
      const resolve = (value: string): string =>
        value.replace(/\$\{([^}]+)\}/g, (match, variable: string) => {
          if (variable === 'workspaceFolder' || variable === 'workspaceRoot') return base;
          if (variable.startsWith('workspaceFolder:')) {
            return (
              api.workspace.workspaceFolders?.find(item => item.name === variable.slice(16))?.uri
                .fsPath || match
            );
          }
          if (variable.startsWith('env:') || variable.startsWith('env.')) {
            return process.env[variable.slice(4)] || '';
          }
          if (variable.startsWith('config.') || variable.startsWith('config:')) {
            const setting = api.workspace
              .getConfiguration(undefined, folder?.uri)
              .get<unknown>(variable.slice(7));
            return typeof setting === 'string' ? setting : match;
          }
          return match;
        });
      // Read the original arrays: the legacy merger drops standalone -I tokens.
      const includes = [
        ...protoIncludePaths(scoped.get<string[]>('options', []).map(resolve), base),
        ...protoIncludePaths(global.get<string[]>('options', []).map(resolve), base),
      ];
      // Untitled documents have no filesystem provider; imports belong to the source workspace.
      const filesystemUri = from.scheme === 'untitled' ? folder?.uri || api.Uri.file(base) : from;
      const roots = [
        ...new Set([
          base,
          ...includes,
          ...(from.scheme === 'untitled' ? [] : [path.dirname(from.fsPath)]),
        ]),
      ];
      return roots.map(root => {
        const filePath = path.resolve(root, importPath);
        return filesystemUri.scheme === 'file'
          ? api.Uri.file(filePath).toString()
          : filesystemUri
              .with({ path: filePath.replace(/\\/g, '/'), query: '', fragment: '' })
              .toString();
      });
    },
    location: (uri, text, range) => {
      const position = (offset: number): vscode.Position => {
        const before = text.slice(0, offset);
        const lines = before.split('\n');
        return new api.Position(lines.length - 1, lines[lines.length - 1].length);
      };
      return new api.Location(
        api.Uri.parse(uri),
        new api.Range(position(range.start), position(range.end))
      );
    },
  };
}
