import * as assert from 'assert';
import * as path from 'path';
import type * as vscode from 'vscode';
import { Proto3ReferenceProvider } from '../src/proto3Reference';
import { ProtoSourceRange, ProtoTypeIdentity } from '../src/proto3TypeIndex';
import {
  Proto3TypeWorkspace,
  ProtoDocumentSnapshot,
  createVSCodeHost,
  protoIncludePaths,
  ProtoTypeWorkspaceHost,
} from '../src/proto3TypeWorkspace';

const token = { isCancellationRequested: false } as vscode.CancellationToken;

interface TestLocation extends vscode.Location {
  sourceText: string;
  offsets: ProtoSourceRange;
}

class MemoryHost implements ProtoTypeWorkspaceHost {
  public files = new Map<string, string>();
  public opened = new Map<string, string>();
  public roots = ['/workspace'];
  public includes = new Map<string, string[]>();
  public readCount = 0;
  public searchCount = 0;
  public afterRead?: (uri: string) => void;
  public failedUris = new Set<string>();

  public openDocuments(): readonly ProtoDocumentSnapshot[] {
    return [...this.opened].map(([uri, text]) => ({ uri, text }));
  }

  public async findProtoFiles(): Promise<string[]> {
    this.searchCount++;
    return [...this.files.keys()].filter(uri =>
      this.roots.some(root => uri.startsWith(root + '/'))
    );
  }

  public async readFile(uri: string): Promise<string | undefined> {
    this.readCount++;
    if (this.failedUris.has(uri)) throw new Error('unavailable file');
    const text = this.files.get(uri);
    this.afterRead?.(uri);
    return text;
  }

  public importCandidates(fromUri: string, imported: string, sourceUri: string): string[] {
    const root = this.roots.find(candidate => sourceUri.startsWith(candidate + '/'));
    const base = root || path.dirname(sourceUri);
    return [...new Set([base, ...(this.includes.get(base) || []), path.dirname(fromUri)])].map(
      dir => path.resolve(dir, imported)
    );
  }

  public location(uri: string, text: string, range: ProtoSourceRange): TestLocation {
    const position = (offset: number) => {
      const lines = text.slice(0, offset).split('\n');
      return { line: lines.length - 1, character: lines[lines.length - 1].length };
    };
    return {
      uri: { toString: () => uri },
      range: { start: position(range.start), end: position(range.end) },
      sourceText: text,
      offsets: range,
    } as TestLocation;
  }

  public document(uri: string): vscode.TextDocument {
    return {
      uri: { toString: () => uri },
      getText: () => this.opened.get(uri) ?? this.files.get(uri) ?? '',
      offsetAt: (position: vscode.Position) => {
        const text = this.opened.get(uri) ?? this.files.get(uri) ?? '';
        const lines = text.split('\n');
        return (
          lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) +
          position.character
        );
      },
    } as vscode.TextDocument;
  }
}

function texts(locations: vscode.Location[]): string[] {
  return (locations as TestLocation[]).map(location =>
    location.sourceText.slice(location.offsets.start, location.offsets.end)
  );
}

function target(uri = '/workspace/types.proto', fullName = 'api.Reply'): ProtoTypeIdentity {
  return { uri, fullName };
}

suite('Proto3TypeWorkspace', () => {
  let host: MemoryHost;
  let workspace: Proto3TypeWorkspace;

  setup(() => {
    host = new MemoryHost();
    workspace = new Proto3TypeWorkspace(host);
    host.files.set('/workspace/types.proto', 'syntax = "proto3"; package api; message Reply {}');
  });

  teardown(() => workspace.dispose());

  test('finds unopened reverse import callers and preserves both streaming RPC locations', async () => {
    host.files.set(
      '/workspace/service.proto',
      `syntax = "proto3";
import "types.proto";
service Gateway {
  rpc Echo (
    stream api.Reply
  ) returns (
    stream .api.Reply
  );
}`
    );
    const results = await workspace.findReferences(target(), false, token);
    assert.deepStrictEqual(texts(results), ['api.Reply', '.api.Reply']);
    assert.ok(results.every(location => location.uri.toString() === '/workspace/service.proto'));
    assert.notDeepStrictEqual(results[0].range.start, results[1].range.start);
    const withDeclaration = await workspace.findReferences(target(), true, token);
    assert.deepStrictEqual(texts(withDeclaration), ['Reply', 'api.Reply', '.api.Reply']);
  });

  test('finds fields, optional, repeated, map values and oneof without indirect RPC matches', async () => {
    host.files.set(
      '/workspace/caller.proto',
      `syntax = "proto3"; package api;
import "types.proto";
message Wrapper {
  Reply plain = 1;
  repeated Reply repeated_replies = 2;
  optional Reply optional_reply = 3;
  map<string, Reply> reply_map = 4;
  oneof choice { Reply selected = 5; }
}
service Indirect { rpc Fetch(Wrapper) returns(Wrapper); }`
    );
    assert.deepStrictEqual(
      texts(await workspace.findReferences(target(), false, token)),
      Array(5).fill('Reply')
    );
  });

  test('finds extend targets and extension field types across imported documents', async () => {
    host.files.set(
      '/workspace/extension.proto',
      'syntax="proto2"; package api; import "types.proto"; extend Reply { optional api.Reply item=100; }'
    );
    assert.deepStrictEqual(texts(await workspace.findReferences(target(), false, token)), [
      'Reply',
      'api.Reply',
    ]);
  });

  test('uses the document identity and import visibility to avoid same-name types', async () => {
    host.files.set('/workspace/other.proto', 'syntax="proto3"; package other; message Reply {}');
    host.files.set(
      '/workspace/caller.proto',
      `syntax="proto3";
import "types.proto"; import "other.proto";
message Caller { api.Reply correct = 1; other.Reply other = 2; }
message Nested { message Reply {} Reply local = 1; }`
    );
    host.files.set(
      '/workspace/not-imported.proto',
      'syntax="proto3"; message Hidden { api.Reply inaccessible = 1; }'
    );
    assert.deepStrictEqual(texts(await workspace.findReferences(target(), false, token)), [
      'api.Reply',
    ]);
  });

  test('traverses public imports and cycles but excludes non-public transitive imports', async () => {
    host.files.set(
      '/workspace/public.proto',
      'syntax="proto3"; import public "types.proto"; import public "cycle.proto";'
    );
    host.files.set('/workspace/cycle.proto', 'syntax="proto3"; import public "public.proto";');
    host.files.set('/workspace/private.proto', 'syntax="proto3"; import "types.proto";');
    host.files.set(
      '/workspace/caller.proto',
      `syntax="proto3";
import "public.proto"; import weak "missing.proto";
message Caller { api.Reply exposed = 1; }`
    );
    host.files.set(
      '/workspace/hidden.proto',
      'syntax="proto3"; import "private.proto"; message Hidden { api.Reply hidden = 1; }'
    );
    assert.deepStrictEqual(texts(await workspace.findReferences(target(), false, token)), [
      'api.Reply',
    ]);
  });

  test('searches every root and uses each caller root for relative imports', async () => {
    host.roots.push('/second');
    host.includes.set('/second', ['/workspace']);
    host.files.set(
      '/second/service.proto',
      'syntax="proto3"; import "types.proto"; service OtherRoot { rpc Fetch(api.Reply) returns(api.Reply); }'
    );
    host.files.set(
      '/workspace/caller.proto',
      'syntax="proto3"; import "types.proto"; message Caller { api.Reply reply = 1; }'
    );
    const locations = await workspace.findReferences(target(), false, token);
    assert.deepStrictEqual(
      new Set(locations.map(location => location.uri.toString())),
      new Set(['/second/service.proto', '/workspace/caller.proto'])
    );
    assert.strictEqual(locations.length, 3);
  });

  test('resolves external include types without searching external callers', async () => {
    host.includes.set('/workspace', ['/external']);
    host.files.set('/external/external.proto', 'syntax="proto3"; package ext; message Payload {}');
    host.files.set(
      '/external/hidden.proto',
      'syntax="proto3"; import "external.proto"; message Hidden { ext.Payload value = 1; }'
    );
    host.files.set(
      '/workspace/caller.proto',
      'syntax="proto3"; import "external.proto"; service Caller { rpc Fetch(ext.Payload) returns(ext.Payload); }'
    );
    const external = target('/external/external.proto', 'ext.Payload');
    const locations = await workspace.findReferences(external, false, token);
    assert.strictEqual(locations.length, 2);
    assert.ok(locations.every(location => location.uri.toString() === '/workspace/caller.proto'));
    host.opened.set('/external/hidden.proto', host.files.get('/external/hidden.proto')!);
    assert.strictEqual((await workspace.findReferences(external, false, token)).length, 3);
  });

  test('prefers unsaved source, includes files outside the workspace, and deduplicates opened files', async () => {
    const uri = '/workspace/caller.proto';
    host.files.set(uri, 'syntax="proto3"; import "types.proto"; message Caller {}');
    host.opened.set(
      uri,
      'syntax="proto3"; import "types.proto"; message Caller { api.Reply unsaved = 1; }'
    );
    host.opened.set(
      '/outside/open.proto',
      'syntax="proto3"; import "/workspace/types.proto"; message Open { api.Reply value = 1; }'
    );
    assert.strictEqual((await workspace.findReferences(target(), false, token)).length, 2);
    host.opened.set(uri, 'syntax="proto3"; import "types.proto"; message Caller {}');
    assert.strictEqual((await workspace.findReferences(target(), false, token)).length, 1);
  });

  test('resolveAt does not enumerate the workspace and provider uses the same reference query', async () => {
    const text = 'syntax="proto3"; import "types.proto"; message Caller { api.Reply value = 1; }';
    const uri = '/workspace/caller.proto';
    host.opened.set(uri, text);
    const document = host.document(uri);
    const position = { line: 0, character: text.indexOf('api.Reply') + 5 } as vscode.Position;
    assert.strictEqual(
      (await workspace.resolveAt(document, position, token))?.fullName,
      'api.Reply'
    );
    assert.strictEqual(host.searchCount, 0);
    const expected = await workspace.findReferences(target(), true, token);
    const provider = new Proto3ReferenceProvider(workspace);
    const actual = await provider.provideReferences(
      document,
      position,
      { includeDeclaration: true },
      token
    );
    const normalize = (locations: vscode.Location[]) =>
      locations.map(location => ({
        uri: location.uri.toString(),
        range: location.range,
      }));
    assert.deepStrictEqual(normalize(actual), normalize(expected));
  });

  test('hovering a declaration avoids loading its imports', async () => {
    const uri = '/workspace/declaration.proto';
    const text = 'syntax="proto3"; import "types.proto"; message Caller {}';
    host.opened.set(uri, text);
    const declaration = await workspace.resolveAt(
      host.document(uri),
      {
        line: 0,
        character: text.indexOf('Caller'),
      } as vscode.Position,
      token
    );
    assert.strictEqual(declaration?.name, 'Caller');
    assert.strictEqual(host.readCount, 0);
    assert.strictEqual(host.searchCount, 0);
  });

  test('reuses unchanged parse objects and invalidates after edits, deletion and syntax recovery', async () => {
    const uri = '/workspace/types.proto';
    const document = host.document(uri);
    const first = workspace.getIndex(document);
    assert.strictEqual(workspace.getIndex(document), first);
    const before = await workspace.locate(target(), token);
    host.opened.set(uri, '// leading comment\n' + host.files.get(uri));
    const after = await workspace.locate(target(), token);
    assert.strictEqual(before?.range.start.line, 0);
    assert.strictEqual(after?.range.start.line, 1);
    assert.notStrictEqual(workspace.getIndex(document), first);
    host.opened.set(uri, 'syntax="proto3"; message Reply {');
    assert.strictEqual(await workspace.locate(target(), token), undefined);
    assert.deepStrictEqual(await workspace.findReferences(target(), true, token), []);
    host.opened.delete(uri);
    assert.ok(await workspace.locate(target(), token));
    host.files.delete(uri);
    assert.strictEqual(await workspace.locate(target(), token), undefined);
  });

  test('isolates unreadable and invalid callers and recovers on a later query', async () => {
    host.files.set(
      '/workspace/good.proto',
      'syntax="proto3"; import "types.proto"; message Good { api.Reply value = 1; }'
    );
    host.files.set('/workspace/bad.proto', 'syntax="proto3"; message Bad {');
    host.files.set(
      '/workspace/unreadable.proto',
      'syntax="proto3"; import "types.proto"; message Later { api.Reply value = 1; }'
    );
    host.failedUris.add('/workspace/unreadable.proto');
    assert.strictEqual((await workspace.findReferences(target(), false, token)).length, 1);
    host.failedUris.clear();
    assert.strictEqual((await workspace.findReferences(target(), false, token)).length, 2);
  });

  test('does not fall through an invalid import to a same-named include file', async () => {
    host.includes.set('/workspace', ['/external']);
    host.files.set('/workspace/types.proto', 'syntax="proto3"; message Broken {');
    host.files.set('/external/types.proto', 'syntax="proto3"; package api; message Reply {}');
    host.files.set(
      '/workspace/caller.proto',
      'syntax="proto3"; import "types.proto"; message Caller { api.Reply value = 1; }'
    );
    assert.deepStrictEqual(
      await workspace.findReferences(target('/external/types.proto'), false, token),
      []
    );
  });

  test('supports no-folder documents and imports relative to their directory', async () => {
    host.roots = [];
    host.files.set('/loose/types.proto', 'syntax="proto3"; package api; message Reply {}');
    host.opened.set(
      '/loose/caller.proto',
      'syntax="proto3"; import "types.proto"; message Caller { api.Reply value = 1; }'
    );
    assert.deepStrictEqual(
      texts(await workspace.findReferences(target('/loose/types.proto'), false, token)),
      ['api.Reply']
    );
  });

  test('honors cancellation before and during IO without returning partial results', async () => {
    const cancelled = { isCancellationRequested: true } as vscode.CancellationToken;
    assert.deepStrictEqual(await workspace.findReferences(target(), true, cancelled), []);
    assert.strictEqual(host.readCount, 0);
    const mutable = { isCancellationRequested: false } as vscode.CancellationToken;
    host.afterRead = () => Object.assign(mutable, { isCancellationRequested: true });
    assert.deepStrictEqual(await workspace.findReferences(target(), true, mutable), []);
    assert.strictEqual(host.searchCount, 0);
  });

  test('drops stale results when a document changes during a query', async () => {
    const uri = '/workspace/types.proto';
    host.opened.set(uri, host.files.get(uri)!);
    host.files.set(
      '/workspace/caller.proto',
      'syntax="proto3"; import "types.proto"; message Caller { api.Reply value = 1; }'
    );
    host.afterRead = () => host.opened.set(uri, 'syntax="proto3"; package api; message Changed {}');
    assert.deepStrictEqual(await workspace.findReferences(target(), true, token), []);
  });

  test('discards a query if an invalid document becomes valid while other callers load', async () => {
    host.files.set('/workspace/invalid.proto', 'syntax="proto3"; message Invalid {');
    host.opened.set('/workspace/invalid.proto', host.files.get('/workspace/invalid.proto')!);
    host.files.set(
      '/workspace/caller.proto',
      'syntax="proto3"; import "types.proto"; message Caller { api.Reply value = 1; }'
    );
    host.afterRead = uri => {
      if (uri === '/workspace/caller.proto') {
        host.opened.set(
          '/workspace/invalid.proto',
          'syntax="proto3"; import "types.proto"; message Repaired { api.Reply value = 1; }'
        );
      }
    };
    assert.deepStrictEqual(await workspace.findReferences(target(), true, token), []);
    host.afterRead = undefined;
    assert.strictEqual((await workspace.findReferences(target(), false, token)).length, 2);
  });

  test('discards results if a public import changes or an unsaved document closes', async () => {
    host.files.set('/workspace/bridge.proto', 'syntax="proto3"; import public "types.proto";');
    host.opened.set('/workspace/bridge.proto', host.files.get('/workspace/bridge.proto')!);
    host.files.set(
      '/workspace/caller.proto',
      'syntax="proto3"; import "bridge.proto"; message Caller { api.Reply value = 1; }'
    );
    host.afterRead = uri => {
      if (uri === '/workspace/caller.proto')
        host.opened.set('/workspace/bridge.proto', 'syntax="proto3";');
    };
    assert.deepStrictEqual(await workspace.findReferences(target(), true, token), []);
    host.opened.set('/workspace/bridge.proto', host.files.get('/workspace/bridge.proto')!);
    host.afterRead = uri => {
      if (uri === '/workspace/caller.proto') host.opened.delete('/workspace/bridge.proto');
    };
    assert.deepStrictEqual(await workspace.findReferences(target(), true, token), []);
  });

  test('dispose invalidates cached declarations and future queries', async () => {
    const document = host.document('/workspace/types.proto');
    assert.ok(workspace.getIndex(document));
    workspace.dispose();
    assert.strictEqual(workspace.getIndex(document), undefined);
    assert.strictEqual(await workspace.locate(target(), token), undefined);
  });
});

suite('Proto include path parsing', () => {
  test('supports split and compact options, quoted paths, per-folder relatives and deduplication', () => {
    assert.deepStrictEqual(
      protoIncludePaths(
        [
          '-I',
          'relative',
          '--proto_path',
          '../shared',
          '-I/absolute',
          '--proto_path="with spaces"',
          '--java_out=out',
          '--proto_path=relative',
          '-I',
          '-Ilast',
        ],
        '/second'
      ),
      ['/second/relative', '/shared', '/absolute', '/second/with spaces', '/second/last']
    );
  });

  test('VS Code adapter scopes configuration to the caller root and uses workspace enumeration', async () => {
    class Uri {
      public readonly scheme = 'file';
      constructor(public readonly fsPath: string) {}
      public get path() {
        return this.fsPath;
      }
      public toString() {
        return `file://${this.fsPath}`;
      }
      static parse(value: string) {
        return new Uri(value.replace(/^file:\/\//, ''));
      }
      static file(value: string) {
        return new Uri(value);
      }
    }
    const folders = [
      { name: 'first', uri: new Uri('/first') },
      { name: 'second', uri: new Uri('/second') },
    ];
    const files = ['/first/types.proto', '/second/caller.proto'];
    let enumeration: unknown[] = [];
    const api = {
      Uri,
      workspace: {
        workspaceFolders: folders,
        textDocuments: [
          { languageId: 'proto3', uri: new Uri('/second/open.proto'), getText: () => 'unsaved' },
        ],
        getWorkspaceFolder: (uri: Uri) =>
          folders.find(folder => uri.fsPath.startsWith(folder.uri.fsPath + '/')),
        getConfiguration: (section: string, uri?: Uri) => ({
          get: (key: string, fallback: unknown) => {
            if (section === undefined && key === 'project.includes') return '/configured';
            if (key !== 'options') return fallback;
            return uri?.fsPath === '/second'
              ? [
                  '-I',
                  'schema',
                  '--proto_path=${workspaceFolder}/includes',
                  '-I${workspaceFolder:first}',
                  '--proto_path=${config:project.includes}',
                ]
              : ['--proto_path=shared'];
          },
        }),
        findFiles: async (...args: unknown[]) => {
          enumeration = args;
          return files.map(Uri.file);
        },
        fs: { readFile: async () => Buffer.from('disk source') },
      },
    } as unknown as typeof vscode;
    const adapter = createVSCodeHost(api);
    assert.deepStrictEqual(
      adapter.importCandidates(
        'file:///external/dependency.proto',
        'target.proto',
        'file:///second/caller.proto'
      ),
      [
        'file:///second/schema/target.proto',
        'file:///second/includes/target.proto',
        'file:///first/target.proto',
        'file:///configured/target.proto',
        'file:///second/shared/target.proto',
      ]
    );
    assert.deepStrictEqual(
      await adapter.findProtoFiles(token),
      files.map(file => `file://${file}`)
    );
    assert.deepStrictEqual(enumeration, ['**/*.proto', null, undefined, token]);
    assert.deepStrictEqual(adapter.openDocuments(), [
      { uri: 'file:///second/open.proto', text: 'unsaved' },
    ]);
    assert.strictEqual(await adapter.readFile('file:///second/open.proto'), 'disk source');
  });

  test('untitled imports use a filesystem URI and preserve a remote workspace authority', () => {
    class Uri {
      private readonly value: URL;
      constructor(value: string) {
        this.value = new URL(value);
      }
      public get scheme() {
        return this.value.protocol.slice(0, -1);
      }
      public get fsPath() {
        return this.value.pathname;
      }
      public with(change: { path: string }) {
        const updated = new URL(this.value);
        updated.pathname = change.path;
        return new Uri(updated.toString());
      }
      public toString() {
        return this.value.toString();
      }
      static parse(value: string) {
        return new Uri(value);
      }
      static file(value: string) {
        return new Uri(`file://${value}`);
      }
    }
    let folders = [{ name: 'local', uri: Uri.file('/workspace') }];
    const api = {
      Uri,
      workspace: {
        get workspaceFolders() {
          return folders;
        },
        getWorkspaceFolder: (uri: Uri) =>
          folders.find(folder => uri.toString().startsWith(folder.uri.toString() + '/')),
        getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
      },
    } as unknown as typeof vscode;
    const adapter = createVSCodeHost(api);
    assert.deepStrictEqual(
      adapter.importCandidates('untitled:Untitled-1', 'types.proto', 'untitled:Untitled-1'),
      ['file:///workspace/types.proto']
    );
    folders = [];
    assert.deepStrictEqual(
      adapter.importCandidates(
        'untitled:/loose/Untitled-1',
        'types.proto',
        'untitled:/loose/Untitled-1'
      ),
      ['file:///loose/types.proto']
    );
    folders = [{ name: 'remote', uri: Uri.parse('vscode-remote://ssh-remote+example/workspace') }];
    assert.deepStrictEqual(
      adapter.importCandidates('untitled:Untitled-1', 'types.proto', 'untitled:Untitled-1'),
      ['vscode-remote://ssh-remote+example/workspace/types.proto']
    );
    assert.deepStrictEqual(
      adapter.importCandidates(
        'vscode-remote://ssh-remote+example/workspace/sub/caller.proto',
        'types.proto',
        'vscode-remote://ssh-remote+example/workspace/sub/caller.proto'
      ),
      ['vscode-remote://ssh-remote+example/workspace/types.proto']
    );
  });
});
