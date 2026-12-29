import * as assert from 'assert';
import * as path from 'path';
import * as fs from 'fs';
import Module = require('module');
import type * as vscode from 'vscode';
import { completionContext, completionIndex } from '../src/proto3SyntacticScopeGuesser';
import { parseProtoDocument, resolveTypeUsage } from '../src/proto3TypeIndex';
import { Proto3TypeWorkspace, ProtoTypeWorkspaceHost } from '../src/proto3TypeWorkspace';
import { getProject } from '../src/proto3Configuration';
import { importAt } from '../src/proto3Import';

class Uri {
  constructor(
    public readonly scheme: string,
    public readonly path: string,
    public readonly authority = ''
  ) {}
  get fsPath(): string {
    return this.path;
  }
  static file(file: string): Uri {
    return new Uri('file', path.posix.resolve(file));
  }
  static parse(value: string): Uri {
    const uri = new URL(value);
    return new Uri(uri.protocol.slice(0, -1), decodeURIComponent(uri.pathname), uri.host);
  }
  static joinPath(base: Uri, ...parts: string[]): Uri {
    return base.with({ path: path.posix.join(base.path, ...parts) });
  }
  with(change: { path?: string }): Uri {
    return new Uri(this.scheme, change.path ?? this.path, this.authority);
  }
  toString(): string {
    return `${this.scheme}://${this.authority}${this.path}`;
  }
}

class Position {
  constructor(
    public readonly line: number,
    public readonly character: number
  ) {}
}

class Range {
  constructor(
    public readonly start: Position,
    public readonly end: Position
  ) {}
}

type Listener = (value: unknown) => void;
const listeners = new Map<string, Set<Listener>>();
function event(name: string) {
  return (listener: Listener) => {
    const set = listeners.get(name) || new Set<Listener>();
    set.add(listener);
    listeners.set(name, set);
    return { dispose: () => set.delete(listener) };
  };
}
function fire(name: string, value: unknown): void {
  for (const listener of listeners.get(name) || []) listener(value);
}

let files: Map<string, string>;
let documents: vscode.TextDocument[];
let includes: string[];
let autoImport: boolean;
let searchCount: number;
let readCount: number;
let listed: string[];
let afterRead: (() => void) | undefined;
const cancellation = { isCancellationRequested: false } as vscode.CancellationToken;
const folder = { name: 'workspace', uri: Uri.file('/workspace') };

const api = {
  Uri,
  Position,
  Range,
  CompletionItem: class {
    constructor(
      public label: string,
      public kind?: number
    ) {}
  },
  CompletionItemKind: { Keyword: 14, Value: 11, Struct: 21, Enum: 12, File: 16, Folder: 18 },
  FileType: { File: 1, Directory: 2 },
  TextEdit: {
    insert: (position: Position, newText: string) => ({
      range: new Range(position, position),
      newText,
    }),
  },
  workspace: {
    get textDocuments() {
      return documents;
    },
    workspaceFolders: [folder],
    getWorkspaceFolder: (uri: Uri) => (uri.path.startsWith('/workspace/') ? folder : undefined),
    getConfiguration: (section: string) => ({
      get: (key: string, fallback: unknown) =>
        section === 'protoc' && key === 'options'
          ? includes.map(root => '-I' + root)
          : section === 'proto3' && key === 'completion.autoImport'
            ? autoImport
            : fallback,
    }),
    findFiles: async () => {
      searchCount++;
      return [...files.keys()]
        .filter(uri => Uri.parse(uri).path.startsWith('/workspace/'))
        .map(Uri.parse);
    },
    createFileSystemWatcher: () => ({
      dispose: () => undefined,
      onDidCreate: event('create'),
      onDidChange: event('change'),
      onDidDelete: event('delete'),
    }),
    onDidChangeTextDocument: event('document'),
    onDidCloseTextDocument: event('close'),
    onDidChangeWorkspaceFolders: event('folders'),
    onDidChangeConfiguration: event('configuration'),
    fs: {
      stat: async (uri: Uri) => {
        if (!files.has(uri.toString())) throw new Error('missing');
        return { type: 1 };
      },
      readDirectory: async (uri: Uri) => {
        listed.push(uri.path);
        const children = new Map<string, number>();
        for (const name of files.keys()) {
          const file = Uri.parse(name);
          if (!file.path.startsWith(uri.path.replace(/\/$/, '') + '/')) continue;
          const relative = file.path.slice(uri.path.replace(/\/$/, '').length + 1);
          children.set(relative.split('/')[0], relative.includes('/') ? 2 : 1);
        }
        return [...children];
      },
    },
  },
};

function load<T>(name: string, mocks: Record<string, unknown>): T {
  const filename = require.resolve('../src/' + name);
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  const fallback = Module.createRequire(filename);
  loaded.require = id =>
    Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : fallback(id);
  (loaded as Module & { _compile(code: string, name: string): void })._compile(
    fs.readFileSync(filename, 'utf8'),
    filename
  );
  return loaded.exports as T;
}
const autoImports = load<typeof import('../src/proto3AutoImport')>('proto3AutoImport', {
  vscode: api,
  './proto3Configuration': {
    getProject: (uri: vscode.Uri) => getProject(uri, api as unknown as typeof vscode),
  },
});
const { importInsertion, shortestTypeName } = autoImports;
const { Proto3CompletionItemProvider } = load<typeof import('../src/proto3Suggest')>(
  'proto3Suggest',
  { vscode: api, './proto3AutoImport': autoImports }
);

function document(text: string, file = '/workspace/main.proto'): vscode.TextDocument {
  const positionAt = (offset: number) => {
    const lines = text.slice(0, offset).split('\n');
    return new Position(lines.length - 1, lines[lines.length - 1].length);
  };
  return {
    uri: Uri.file(file),
    languageId: 'proto3',
    version: 1,
    getText: () => text,
    positionAt,
    offsetAt: (position: Position) =>
      text
        .split('\n')
        .slice(0, position.line)
        .reduce((total, line) => total + line.length + 1, 0) + position.character,
  } as unknown as vscode.TextDocument;
}

suite('Proto3 completion', () => {
  let types: Proto3TypeWorkspace;
  let provider: InstanceType<typeof Proto3CompletionItemProvider>;
  const add = (file: string, text: string) => files.set(Uri.file(file).toString(), text);
  const complete = async (marked: string, token = cancellation) => {
    const offset = marked.indexOf('|');
    assert.ok(offset >= 0);
    const doc = document(marked.replace('|', ''));
    documents = [doc];
    return provider.provideCompletionItems(doc, doc.positionAt(offset), token);
  };
  const labels = (items: vscode.CompletionItem[]) => items.map(item => String(item.label));
  setup(() => {
    listeners.clear();
    files = new Map();
    documents = [];
    includes = ['/workspace'];
    autoImport = true;
    searchCount = 0;
    readCount = 0;
    listed = [];
    afterRead = undefined;
    const host: ProtoTypeWorkspaceHost = {
      openDocuments: () => documents.map(doc => ({ uri: doc.uri.toString(), text: doc.getText() })),
      findProtoFiles: async () => [...files.keys()],
      readFile: async uri => {
        readCount++;
        const text = files.get(uri);
        afterRead?.();
        return text;
      },
      importCandidates: (_from, imported) =>
        includes.map(root => Uri.file(path.posix.join(root, imported)).toString()),
      location: () => {
        throw new Error('completion should not create navigation locations');
      },
    };
    types = new Proto3TypeWorkspace(host);
    provider = new Proto3CompletionItemProvider(types);
  });
  teardown(() => {
    provider.dispose();
    types.dispose();
  });

  test('handles unfinished nested messages, comments, same-line braces and exact offsets', async () => {
    const text =
      'syntax="proto3"; package api; message Outer { message Inner {} /* } */ oneof choice { In|';
    const items = await complete(text);
    assert.ok(labels(items).includes('Inner'));
    const context = completionContext(text.replace('|', ''), text.indexOf('|'));
    assert.strictEqual(context.scope, 'oneof');
    assert.strictEqual(context.typeScope, 'api.Outer');
    assert.strictEqual(context.start, text.indexOf('In|'));
  });

  test('shares strict root package parsing in completion contexts and tolerant indexes', () => {
    const valid =
      'option (Opts.package) = { value: "package wrong;" }; package api.v1; message Outer { invalid;';
    assert.strictEqual(completionContext(valid, valid.length).typeScope, 'api.v1.Outer');
    assert.strictEqual(
      completionIndex('file:///workspace/main.proto', valid).packageName,
      'api.v1'
    );
    for (const declaration of [
      'option (Opts.package) = "wrong";',
      "package api '.' bad;",
      'package api..bad;',
    ]) {
      const text = declaration + ' message Outer { invalid;';
      assert.strictEqual(completionContext(text, text.length).typeScope, 'Outer', text);
      assert.strictEqual(
        completionIndex('file:///workspace/main.proto', text).packageName,
        '',
        text
      );
    }
  });

  test('includes local nested types even when the cursor is in an incomplete field', async () => {
    const items = await complete('syntax="proto3"; message Outer { message Child {} Ch| }');
    assert.ok(labels(items).includes('Child'));
    assert.strictEqual(items.find(item => item.label === 'Child')?.additionalTextEdits, undefined);
  });

  test('keeps qualified and absolute namespaces in replacement ranges', async () => {
    add('/workspace/types.proto', 'syntax="proto3"; package a.b; message Request {}');
    for (const prefix of ['a.', '.a.b.']) {
      const items = await complete(
        `syntax="proto3"; import "types.proto"; message Caller { ${prefix}| }`
      );
      const item = items.find(item => item.kind === api.CompletionItemKind.Struct);
      assert.ok(item);
      assert.ok(String(item.insertText).startsWith(prefix));
      const range = item.range as vscode.Range;
      assert.strictEqual(range.end.character - range.start.character, prefix.length);
    }
  });

  test('matches partially entered package names and nested qualifiers', async () => {
    add(
      '/workspace/types.proto',
      'syntax="proto3"; package api; message Request { message Nested {} }'
    );
    for (const prefix of ['ap', 'api.', 'api.Req', '.api.', 'api.Request.']) {
      const items = labels(
        await complete(`syntax="proto3"; import "types.proto"; message Caller { ${prefix}| }`)
      );
      assert.ok(
        items.some(item => item.startsWith(prefix)),
        prefix
      );
    }
    const items = labels(
      await complete('syntax="proto3"; message Outer { message Child {} } message Caller { Out| }')
    );
    assert.ok(items.includes('Outer.Child'));
  });

  test('offers legal map keys and message or enum values', async () => {
    const base = 'syntax="proto3"; message Msg {} enum State { ZERO = 0; } message Caller { ';
    const keys = labels(await complete(base + 'map<| }'));
    assert.ok(keys.includes('string') && keys.includes('bool') && keys.includes('int64'));
    for (const invalid of ['bytes', 'float', 'double', 'Msg', 'State'])
      assert.ok(!keys.includes(invalid));
    const values = labels(await complete(base + 'map<string, | }'));
    assert.ok(values.includes('Msg') && values.includes('State') && values.includes('bytes'));
    assert.ok(!values.includes('map'));
  });

  test('restricts RPC request and response to messages and supports stream on both sides', async () => {
    const base = 'syntax="proto3"; message Request {} enum State { ZERO=0; } service API { ';
    for (const expression of [
      'rpc Call(|',
      'rpc Call(stream |',
      'rpc Call(Request) returns (|',
      'rpc Call(Request) returns (stream |',
    ]) {
      const items = labels(await complete(base + expression));
      assert.ok(items.includes('Request'), expression);
      for (const invalid of ['State', 'string', 'bool', 'map'])
        assert.ok(!items.includes(invalid), expression + invalid);
      assert.strictEqual(items.includes('stream'), !expression.includes('(stream |'));
    }
  });

  test('distinguishes proto2 and proto3 labels and field defaults', async () => {
    for (const syntax of ['proto2', 'proto3']) {
      const prefix = `syntax="${syntax}"; message Caller { `;
      const items = labels(await complete(prefix + '| }'));
      assert.ok(items.includes('optional') && items.includes('repeated'));
      assert.strictEqual(items.includes('required'), syntax === 'proto2');
      assert.strictEqual(items.includes('string'), syntax === 'proto3');
      assert.ok(labels(await complete(prefix + 'optional | }')).includes('string'));
      const options = labels(await complete(prefix + 'optional string value=1 [|]; }'));
      assert.strictEqual(options.includes('default'), syntax === 'proto2');
    }
  });

  test('suppresses types in comments, strings, declaration names, field names and option values', async () => {
    add('/workspace/types.proto', 'syntax="proto3"; message Request {}');
    for (const text of [
      '// message |',
      '/* unfinished |',
      'syntax="pro|',
      'syntax="proto3"; message |',
      'syntax="proto3"; message Caller { string | }',
      'syntax="proto3"; message Caller { reserved | }',
      'syntax="proto3"; option java_package = |',
      'syntax="proto3"; message Caller { option (custom).x = { value: | } }',
    ]) {
      assert.deepStrictEqual(await complete(text), [], text);
    }
    assert.strictEqual(searchCount, 0);
  });

  test('offers the options belonging to each scope', async () => {
    for (const [text, expected] of [
      ['syntax="proto3"; option |', 'java_package'],
      ['syntax="proto3"; message Caller { option |', 'deprecated'],
      ['syntax="proto3"; enum State { option |', 'allow_alias'],
      ['syntax="proto3"; service API { option |', 'deprecated'],
      ['syntax="proto3"; service API { rpc Call(A) returns(B) { option |', 'deprecated'],
    ])
      assert.ok(labels(await complete(text)).includes(expected), text);
  });

  test('resolves visible public imports while auto import is disabled', async () => {
    autoImport = false;
    add('/workspace/public.proto', 'syntax="proto3"; import public "types.proto";');
    add('/workspace/types.proto', 'syntax="proto3"; package api; message Request {}');
    add('/workspace/unrelated.proto', 'syntax="proto3"; message Unrelated {}');
    const items = await complete('syntax="proto3"; import "public.proto"; message Caller { | }');
    assert.ok(labels(items).includes('api.Request'));
    assert.ok(!labels(items).includes('Unrelated'));
    assert.ok(items.every(item => !item.additionalTextEdits));
    assert.strictEqual(searchCount, 0);
  });

  test('attaches an import edit to workspace candidates and chooses the shortest resolving name', async () => {
    add('/workspace/types.proto', 'syntax="proto3"; package api; message Request {}');
    const items = await complete('syntax="proto3";\npackage api;\nmessage Caller { Re| }');
    const item = items.find(item => item.label === 'Request');
    assert.ok(item);
    assert.strictEqual(item.additionalTextEdits?.[0].newText, 'import "types.proto";\n');
    assert.strictEqual(item.additionalTextEdits?.[0].range.start.line, 2);
  });

  test('uses qualification when the nearest name is shadowed', async () => {
    add('/workspace/types.proto', 'syntax="proto3"; package external; message Request {}');
    const items = await complete('syntax="proto3"; message Caller { message Request {} Re| }');
    assert.ok(labels(items).includes('Request'));
    assert.ok(labels(items).includes('external.Request'));
  });

  test('counts only brace symbols and qualifies global completion to preserve its binding', async () => {
    add('/workspace/types.proto', 'syntax="proto3"; message Value {}');
    const source =
      'syntax="proto3"; option java_package="{"; package api; import "types.proto"; message Value {} message Caller { Val| }';
    const context = completionContext(source.replace('|', ''), source.indexOf('|'));
    assert.strictEqual(context.typeScope, 'api.Caller');
    const items = await complete(source);
    const global = items.find(item => item.insertText === '.Value');
    assert.ok(global);
    const dependency = parseProtoDocument(
      'file:///workspace/types.proto',
      'syntax="proto3"; message Value {}'
    );
    const completed = parseProtoDocument(
      'file:///workspace/main.proto',
      source.replace('Val| }', '.Value payload=1; }').replace('|', '')
    );
    assert.ok(dependency && completed);
    assert.strictEqual(completed.usages.length, 1);
    assert.strictEqual(
      resolveTypeUsage(completed, completed.usages[0], [completed, dependency])?.uri,
      dependency.uri
    );
  });

  test('rejects duplicate full names and cycles through ordinary imports', async () => {
    add('/workspace/collision.proto', 'syntax="proto3"; package api; message Request {}');
    let items = await complete(
      'syntax="proto3"; package api; message Request {} message Caller { Re| }'
    );
    assert.strictEqual(items.filter(item => item.additionalTextEdits).length, 0);
    files.clear();
    fire('delete', Uri.file('/workspace/collision.proto'));
    add('/workspace/cycle.proto', 'syntax="proto3"; import "middle.proto"; message Request {}');
    add('/workspace/middle.proto', 'syntax="proto3"; import "main.proto";');
    fire('create', Uri.file('/workspace/cycle.proto'));
    items = await complete('syntax="proto3"; message Caller { Re| }');
    assert.strictEqual(items.filter(item => item.additionalTextEdits).length, 0);
  });

  test('rejects imports that would rebind an existing type usage', async () => {
    add('/workspace/old.proto', 'syntax="proto3"; message Request {}');
    add(
      '/workspace/new.proto',
      'syntax="proto3"; package api; message Request {} message Wanted {}'
    );
    const items = await complete(
      'syntax="proto3"; package api; import "old.proto"; message Caller { Request old = 1; | }'
    );
    assert.ok(!items.some(item => item.additionalTextEdits && item.detail?.includes('Wanted')));
  });

  test('rejects an automatic import that would rebind a top-level custom option', async () => {
    const extension = 'extend google.protobuf.FileOptions { bool flag = 50001; }';
    add('/workspace/old.proto', `syntax="proto3"; ${extension}`);
    add('/workspace/new.proto', `syntax="proto3"; package api; ${extension} message Wanted {}`);
    const items = await complete(
      'syntax="proto3"; package api; import "old.proto"; option (flag) = true; message Caller { Wan| }'
    );
    assert.ok(!items.some(item => item.additionalTextEdits && item.detail?.includes('Wanted')));
  });

  test('rejects conflicting service names and ambiguous workspace declarations', async () => {
    add('/workspace/types.proto', 'syntax="proto3"; package api; message Request {}');
    assert.ok(
      !(
        await complete('syntax="proto3"; package api; service Request {} message Caller { Re| }')
      ).some(item => item.additionalTextEdits)
    );
    add('/workspace/other.proto', 'syntax="proto3"; package api; message Request {}');
    fire('create', Uri.file('/workspace/other.proto'));
    assert.ok(
      !(await complete('syntax="proto3"; message Caller { Re| }')).some(
        item => item.additionalTextEdits
      )
    );
  });

  test('honors include order and avoids using a shadowed path', async () => {
    includes = ['/include', '/workspace'];
    add('/include/types.proto', 'this is invalid');
    add('/workspace/types.proto', 'syntax="proto3"; message Request {}');
    const items = await complete('syntax="proto3"; message Caller { Re| }');
    assert.strictEqual(items.filter(item => item.additionalTextEdits).length, 0);
  });

  test('discovers once, updates changed and created files and removes deleted candidates', async () => {
    add('/workspace/types.proto', 'syntax="proto3"; message Request {}');
    await complete('syntax="proto3"; message Caller { Re| }');
    const reads = readCount;
    await complete('syntax="proto3"; message Caller { Req| }');
    assert.strictEqual(searchCount, 1);
    assert.strictEqual(readCount, reads);
    add('/workspace/types.proto', 'syntax="proto3"; message Replacement {}');
    fire('change', Uri.file('/workspace/types.proto'));
    assert.ok(
      labels(await complete('syntax="proto3"; message Caller { Re| }')).includes('Replacement')
    );
    files.delete(Uri.file('/workspace/types.proto').toString());
    fire('delete', Uri.file('/workspace/types.proto'));
    assert.ok(
      !labels(await complete('syntax="proto3"; message Caller { Re| }')).includes('Replacement')
    );
    add('/workspace/new.proto', 'syntax="proto3"; message NewType {}');
    fire('create', Uri.file('/workspace/new.proto'));
    assert.ok(
      labels(await complete('syntax="proto3"; message Caller { New| }')).includes('NewType')
    );
    assert.strictEqual(searchCount, 1);
  });

  test('invalidates on open document changes and configuration changes', async () => {
    add('/workspace/types.proto', 'syntax="proto3"; message Request {}');
    await complete('syntax="proto3"; message Caller { Re| }');
    const opened = document('syntax="proto3"; message Edited {}', '/workspace/types.proto');
    documents.push(opened);
    fire('document', { document: opened });
    const main = documents[0];
    const items = await provider.provideCompletionItems(
      main,
      main.positionAt(main.getText().indexOf('Re') + 2),
      cancellation
    );
    assert.ok(!labels(items).includes('Request'));
    fire('configuration', { affectsConfiguration: () => true });
    await complete('syntax="proto3"; message Caller { | }');
    assert.strictEqual(searchCount, 2);
  });

  test('lists only the entered external directory and never indexes external include trees', async () => {
    includes = ['/workspace', '/include'];
    add('/include/vendor/types.proto', 'syntax="proto3"; message External {}');
    add('/include/vendor/deep/hidden.proto', 'syntax="proto3"; message Hidden {}');
    const items = await complete('syntax="proto3"; import "vendor/|";');
    assert.ok(labels(items).includes('vendor/types.proto'));
    assert.ok(labels(items).includes('vendor/deep/'));
    assert.ok(!labels(items).includes('vendor/deep/hidden.proto'));
    assert.deepStrictEqual(listed, ['/workspace/vendor/', '/include/vendor/']);
    assert.strictEqual(readCount, 0);
    assert.ok(
      !labels(await complete('syntax="proto3"; message Caller { Ex| }')).includes('External')
    );
  });

  test('completes unfinished imports, single quotes, weak imports and directory prefixes', async () => {
    add('/workspace/folder/types.proto', 'syntax="proto3"; message Request {}');
    for (const statement of [
      'import "fol|',
      "import 'fol|'",
      'import weak "fol|"',
      'import public "fol|"',
    ]) {
      const items = await complete('syntax="proto3"; ' + statement);
      assert.ok(labels(items).includes('folder/types.proto'), statement);
      assert.ok(labels(items).includes('folder/'), statement);
    }
  });

  test('applies import completions in every literal while preserving the other source bytes', async () => {
    add('/workspace/schemas/payload.proto', 'syntax="proto3"; message Payload {}');
    const examples = [
      'import "sch|wrong" "payload.proto";',
      'import public "schemas/" \'pay|wrong\';',
      'import weak "schemas/" /* 😀 "ignored" */ \'pay\' "lo|wrong";',
      'import "schemas/" \'pay|wrong\' "load.proto";',
      String.raw`import "schem\qas/" 'pay|wrong' "load.proto";`,
      'import "schemas/" /* comment */ "pay|',
      'import "schemas/" \'pay\' "load.pr|wrong";',
    ];
    for (const marked of examples) {
      const offset = marked.indexOf('|');
      const original = marked.replace('|', '');
      const context = completionContext(original, offset);
      assert.ok(context.importPath, marked);
      const item = (await complete(marked)).find(item => item.label === 'schemas/payload.proto');
      assert.ok(item, marked);
      const doc = document(original);
      const range = item.range as vscode.Range;
      const start = doc.offsetAt(range.start);
      const end = doc.offsetAt(range.end);
      assert.strictEqual(start, offset, marked);
      assert.strictEqual(end, context.importPath.currentSegmentEnd, marked);
      let result = original.slice(0, start) + String(item.insertText) + original.slice(end);
      assert.strictEqual(result.slice(0, offset), original.slice(0, offset), marked);
      assert.strictEqual(
        result.slice(offset + String(item.insertText).length),
        original.slice(end),
        marked
      );
      if (!/['"];$/.test(result)) result += '";';
      assert.strictEqual(importAt(result, offset), 'schemas/payload.proto', result);
    }
  });

  test('completes directories in later literals and suppresses incompatible fixed suffixes', async () => {
    add('/workspace/schemas/deep/payload.proto', 'syntax="proto3"; message Payload {}');
    const marked = 'import public "schemas/" "de|wrong";';
    const item = (await complete(marked)).find(item => item.label === 'schemas/deep/');
    assert.ok(item);
    assert.strictEqual(item.insertText, 'ep/');
    assert.ok(
      !(await complete('import "schemas/" "de|" ".other";')).some(
        item =>
          item.kind === api.CompletionItemKind.File || item.kind === api.CompletionItemKind.Folder
      )
    );
    assert.ok(
      !(await complete('import "schemas/deep/payload.proto" "|extra" "payload.proto";')).some(
        item => item.kind === api.CompletionItemKind.File
      )
    );
  });

  test('decodes escaped prefixes and keeps escaped text outside the completion edit', async () => {
    add('/workspace/schemas/payload.proto', 'syntax="proto3"; message Payload {}');
    const marked = String.raw`import "schem\0" "pay|wrong";`;
    const context = completionContext(marked.replace('|', ''), marked.indexOf('|'));
    assert.strictEqual(context.importPath?.logicalPrefixBeforeCursor, 'schem\0pay');
    const escaped = String.raw`import "schemas/" "pa\ty|wrong";`;
    assert.strictEqual(
      completionContext(escaped.replace('|', ''), escaped.indexOf('|')).importPath
        ?.logicalPrefixBeforeCursor,
      'schemas/pa\ty'
    );
    const slash = String.raw`import "schemas/" "pa\|y";`;
    assert.strictEqual(
      completionContext(slash.replace('|', ''), slash.indexOf('|')).importPath,
      undefined
    );
    assert.deepStrictEqual(await complete(slash), []);
  });

  test('only offers quoted paths when the preserved literal can encode them faithfully', async () => {
    for (const quote of ['"', "'"])
      add(`/workspace/schemas/pay${quote}load.proto`, 'syntax="proto3"; message Payload {}');
    for (const quote of ['"', "'"]) {
      const otherQuote = quote === '"' ? "'" : '"';
      const marked = `import "schemas/" ${quote}pay|${quote};`;
      const items = await complete(marked);
      assert.ok(!labels(items).includes(`schemas/pay${quote}load.proto`));
      const item = items.find(item => item.label === `schemas/pay${otherQuote}load.proto`);
      assert.ok(item);
      const original = marked.replace('|', '');
      const doc = document(original);
      const range = item.range as vscode.Range;
      const result =
        original.slice(0, doc.offsetAt(range.start)) +
        String(item.insertText) +
        original.slice(doc.offsetAt(range.end));
      assert.strictEqual(importAt(result, marked.indexOf('|')), item.label);
    }
  });

  test('ignores import-shaped strings in comments, options and nested declarations', async () => {
    add('/workspace/schemas/payload.proto', 'syntax="proto3"; message Payload {}');
    for (const marked of [
      '// import "schemas/" "pay|";',
      'option java_package = "schemas/" "pay|";',
      'option (x) = { import "schemas/" "pay|" };',
      'message M { import "schemas/" "pay|"; }',
    ])
      assert.deepStrictEqual(await complete(marked), [], marked);
  });

  test('filters duplicate complete logical imports without hiding a different concatenated path', async () => {
    add('/workspace/schemas/payload.proto', 'syntax="proto3"; message Payload {}');
    assert.ok(
      !labels(
        await complete('import public "schemas/" \'payload.proto\'; import "schemas/" "pay|";')
      ).includes('schemas/payload.proto')
    );
    assert.ok(
      labels(
        await complete('import "schemas/payload.proto" ".suffix.proto"; import "schemas/" "pay|";')
      ).includes('schemas/payload.proto')
    );
  });

  test('auto-import offers a path distinct from an existing concatenated import', async () => {
    add('/workspace/base.proto', 'syntax="proto3"; message Wanted {}');
    add('/workspace/base.proto.suffix.proto', 'syntax="proto3"; message Other {}');
    const items = await complete(
      'syntax="proto3"; import "base.proto" ".suffix.proto"; message M { Wan| }'
    );
    const wanted = items.find(item => item.label === 'Wanted');
    assert.ok(wanted?.additionalTextEdits?.length);
    const doc = documents[0];
    const edit = wanted.additionalTextEdits[0];
    const start = doc.offsetAt(edit.range.start);
    const end = doc.offsetAt(edit.range.end);
    const result = doc.getText().slice(0, start) + edit.newText + doc.getText().slice(end);
    assert.strictEqual(importAt(result, result.indexOf('"base.proto";') + 1), 'base.proto');
    assert.strictEqual(importInsertion(result, 'base.proto'), undefined);
    assert.ok(
      !(await complete('syntax="proto3"; import "base" ".proto"; message M { Wan| }')).some(
        item => item.label === 'Wanted' && item.additionalTextEdits
      )
    );
  });

  test('insertion compares complete paths and ignores nested or option-shaped imports', () => {
    for (const modifier of ['', 'public ', 'weak ']) {
      const text = `syntax='proto3';\r\nimport ${modifier}'base.proto' /* split */ ".suffix.proto"; // keep\r\nmessage M {}`;
      assert.ok(importInsertion(text, 'base.proto'));
      assert.strictEqual(importInsertion(text, 'base.proto.suffix.proto'), undefined);
    }
    for (const text of [
      'option (x) = { import "base.proto" }; message M {}',
      'message M { import "base.proto"; }',
      '// import "base.proto";\nmessage M {}',
    ])
      assert.ok(importInsertion(text, 'base.proto'), text);
  });

  test('insertion escapes the selected quote, backslashes and line endings', () => {
    const insertion = importInsertion("import 'old.proto';", "quote'and\\slash\n.proto");
    assert.ok(insertion);
    assert.strictEqual(insertion.text, "\nimport 'quote\\'and\\\\slash\\n.proto';\n");
  });

  test('import completions reject stale document versions and import generations', async () => {
    add('/workspace/schemas/payload.proto', 'syntax="proto3"; message Payload {}');
    for (const invalidate of [
      (doc: vscode.TextDocument) => {
        Object.defineProperty(doc, 'version', { value: 2 });
      },
      () => fire('change', Uri.file('/workspace/schemas/payload.proto')),
    ]) {
      const text = 'import "schemas/" "pay";';
      const doc = document(text);
      documents = [doc];
      const pending = provider.provideCompletionItems(
        doc,
        doc.positionAt(text.indexOf('pay') + 3),
        cancellation
      );
      invalidate(doc);
      assert.deepStrictEqual(await pending, []);
    }
    const token = { isCancellationRequested: false };
    const text = 'import "schemas/" "pay";';
    const doc = document(text);
    documents = [doc];
    const pending = provider.provideCompletionItems(
      doc,
      doc.positionAt(text.indexOf('pay') + 3),
      token as vscode.CancellationToken
    );
    token.isCancellationRequested = true;
    assert.deepStrictEqual(await pending, []);
  });

  test('rejects cancellation, document changes during reads and use after disposal', async () => {
    add('/workspace/types.proto', 'syntax="proto3"; message Request {}');
    assert.deepStrictEqual(
      await complete('syntax="proto3"; message Caller { Re| }', {
        isCancellationRequested: true,
      } as vscode.CancellationToken),
      []
    );
    assert.strictEqual(searchCount, 0);
    const token = { isCancellationRequested: false };
    afterRead = () => {
      token.isCancellationRequested = true;
    };
    assert.deepStrictEqual(
      await complete('syntax="proto3"; message Caller { Re| }', token as vscode.CancellationToken),
      []
    );
    afterRead = undefined;
    assert.ok(
      labels(await complete('syntax="proto3"; message Caller { Re| }')).includes('Request')
    );
    provider.dispose();
    assert.deepStrictEqual(await complete('syntax="proto3"; message Caller { Re| }'), []);
    assert.strictEqual(
      [...listeners.values()].reduce((total, set) => total + set.size, 0),
      0
    );
  });

  test('preserves source comments, CRLF, import order and existing quote style', () => {
    const original =
      "// header\r\nsyntax='proto3';\r\nimport public 'a.proto'; // trailing\r\n// declaration\r\nmessage Caller {}";
    const edit = importInsertion(original, 'b.proto');
    assert.ok(edit);
    const result = original.slice(0, edit.offset) + edit.text + original.slice(edit.offset);
    assert.strictEqual(
      result,
      original.replace('// declaration', "import 'b.proto';\r\n// declaration")
    );
    assert.strictEqual(importInsertion(original, 'a.proto'), undefined);
    assert.ok(parseProtoDocument('file:///workspace/main.proto', result));
  });

  test('preserves multiline trailing comments and handles an empty file or absent import group', () => {
    for (const text of [
      '',
      '\ufeffmessage Caller {}',
      '// header\n',
      'syntax="proto3";',
      'syntax="proto3"; package api; message Caller {}',
      'syntax="proto3";\nimport "a.proto"; /* first\n second */\nmessage Caller {}',
    ]) {
      const edit = importInsertion(text, 'new.proto');
      assert.ok(edit);
      const result = text.slice(0, edit.offset) + edit.text + text.slice(edit.offset);
      assert.ok(parseProtoDocument('file:///workspace/main.proto', result), result);
      assert.strictEqual(result.replace(edit.text, ''), text);
    }
  });

  test('uses the absolute name when every relative form is shadowed', () => {
    const index = parseProtoDocument(
      'file:///workspace/main.proto',
      'syntax="proto3"; package api; message Caller { message target {} }'
    );
    const external = parseProtoDocument(
      'file:///workspace/target.proto',
      'syntax="proto3"; package target; message Request {}'
    );
    assert.ok(index && external);
    assert.strictEqual(
      shortestTypeName(index, 'api.Caller', external.types[0], [index, external]),
      '.target.Request'
    );
  });

  test('constructs a minimal nested index without mistaking strings or comments for declarations', () => {
    const text =
      'syntax="proto3"; package api; import public "types" ".proto"; import "weak" "types.proto"; invalid; message Outer { message Inner {} // message Fake {}\n optional Inner';
    assert.strictEqual(parseProtoDocument('file:///workspace/main.proto', text), undefined);
    const index = completionIndex('file:///workspace/main.proto', text);
    assert.deepStrictEqual(
      index.types.map(type => type.fullName),
      ['api.Outer', 'api.Outer.Inner']
    );
    assert.deepStrictEqual(
      index.imports.map(imported => [imported.path, imported.kind]),
      [
        ['types.proto', 'public'],
        ['weaktypes.proto', 'normal'],
      ]
    );
  });
});
