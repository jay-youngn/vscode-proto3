import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Module = require('module');
import type * as vscode from 'vscode';
import type { ProtoProject } from '../src/proto3Configuration';
import type { ProtocResult } from '../src/proto3Compiler';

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

suite('Asynchronous protoc diagnostics', () => {
  let root: string;
  let project: ProtoProject;
  let document: vscode.TextDocument;
  let values: Map<string, vscode.Diagnostic[]>;
  let requests: { args: string[]; resolve(result: ProtocResult): void }[];
  let close: (document: vscode.TextDocument) => void;
  let provider: import('../src/proto3Diagnostic').Proto3LanguageDiagnosticProvider;
  let listenerDisposed: boolean;
  let collectionDisposed: boolean;
  let trusted: boolean;
  const text = 'message Test {\n\tstring name = 1;\n}';

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'proto3-diagnostic-test-'));
    fs.writeFileSync(path.join(root, 'my-file.v1.proto'), text);
    project = {
      cwd: root,
      executable: 'protoc',
      includes: [root],
      options: [
        '--java_out',
        '/generated',
        '--plugin=custom',
        '--go_out=generated',
        '--descriptor_set_out=do-not-write',
        'another.proto',
        '--experimental_allow_proto3_optional',
      ],
      compileAllPath: root,
      useAbsolutePath: false,
      compileOnSave: false,
      validateOnSave: true,
      buildTask: '',
      renumberOnSave: false,
    };
    const file = path.join(root, 'my-file.v1.proto');
    document = {
      uri: { fsPath: file, toString: () => 'file://' + file },
      fileName: file,
      languageId: 'proto3',
      version: 1,
      isClosed: false,
      isDirty: false,
      isUntitled: false,
      lineCount: 3,
      lineAt: (line: number) => ({ text: text.split('\n')[line] }),
    } as unknown as vscode.TextDocument;
    values = new Map();
    requests = [];
    listenerDisposed = false;
    collectionDisposed = false;
    trusted = true;
    class Range {
      start: { line: number; character: number };
      end: { line: number; character: number };
      constructor(line: number, character: number, endLine: number, endCharacter: number) {
        this.start = { line, character };
        this.end = { line: endLine, character: endCharacter };
      }
    }
    class Diagnostic {
      constructor(
        public range: Range,
        public message: string,
        public severity: number
      ) {}
    }
    const api = {
      Range,
      Diagnostic,
      DiagnosticSeverity: { Error: 0, Warning: 1 },
      workspace: {
        get isTrusted() {
          return trusted;
        },
        onDidCloseTextDocument: (callback: typeof close) => {
          close = callback;
          return {
            dispose: () => {
              listenerDisposed = true;
            },
          };
        },
      },
      languages: {
        createDiagnosticCollection: () => ({
          set: (uri: vscode.Uri, diagnostics: vscode.Diagnostic[]) =>
            values.set(uri.toString(), diagnostics),
          delete: (uri: vscode.Uri) => values.delete(uri.toString()),
          clear: () => values.clear(),
          dispose: () => {
            collectionDisposed = true;
            values.clear();
          },
        }),
      },
    };
    const diagnostics = load<typeof import('../src/proto3Diagnostic')>('proto3Diagnostic', {
      vscode: api,
      './proto3Configuration': { getProject: () => project },
      './proto3Compiler': {
        includeArguments: (config: ProtoProject) => config.includes.map(include => '-I' + include),
        protocFailure: (result: ProtocResult) => result.stderr || result.error?.message,
        runProtoc: (_project: ProtoProject, args: string[]) =>
          new Promise<ProtocResult>(resolve => requests.push({ args, resolve })),
      },
    });
    provider = new diagnostics.Proto3LanguageDiagnosticProvider();
  });

  teardown(() => {
    provider.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function started(count = 1): Promise<void> {
    while (requests.length < count) await new Promise<void>(resolve => setImmediate(resolve));
  }

  function finish(index: number, stderr = '', failed = false): void {
    requests[index].resolve({
      error: failed ? new Error('process failed') : null,
      stdout: '',
      stderr,
    });
  }

  function current(): vscode.Diagnostic[] {
    return values.get(document.uri.toString()) ?? [];
  }

  test('uses a temporary descriptor, filters generators, includes and extra positional files, then cleans up', async () => {
    const pending = provider.validate(document);
    await started();
    const args = requests[0].args;
    assert.strictEqual(args[0], '-I' + root);
    assert.strictEqual(args[args.length - 1], document.fileName);
    assert.ok(args.includes('--experimental_allow_proto3_optional'));
    assert.ok(!args.some(arg => /java|go_out|plugin|another.proto|do-not-write/.test(arg)));
    const descriptor = args.find(arg => arg.startsWith('--descriptor_set_out='))!.split('=')[1];
    assert.ok(fs.existsSync(path.dirname(descriptor)));
    finish(0);
    await pending;
    assert.strictEqual(fs.existsSync(path.dirname(descriptor)), false);
    assert.deepStrictEqual(current(), []);
  });

  test('locates punctuation filenames, first column, tabs, token endings and warnings precisely', async () => {
    const pending = provider.validate(document);
    await started();
    finish(
      0,
      'my-file.v1.proto:1:1: first\nmy-file.v1.proto:2:9: warning: unused field\nmy-file.v1.proto:2:16: name issue',
      true
    );
    await pending;
    const diagnostics = current();
    assert.strictEqual(diagnostics.length, 3);
    assert.deepStrictEqual(diagnostics[0].range.start, { line: 0, character: 0 });
    assert.deepStrictEqual(diagnostics[0].range.end, { line: 0, character: 7 });
    assert.deepStrictEqual(diagnostics[1].range.start, { line: 1, character: 1 });
    assert.deepStrictEqual(diagnostics[1].range.end, { line: 1, character: 7 });
    assert.strictEqual(diagnostics[1].severity, 1);
    assert.strictEqual(diagnostics[1].message, 'unused field');
    assert.deepStrictEqual(diagnostics[2].range.start, { line: 1, character: 8 });
    assert.strictEqual(diagnostics[2].source, 'protoc');
  });

  test('supports line-only output, absolute paths, CRLF and clamps invalid positions', async () => {
    const pending = provider.validate(document);
    await started();
    finish(
      0,
      document.fileName +
        ':1: warning: line only\r\n' +
        document.fileName +
        ':999:999: bad location',
      true
    );
    await pending;
    assert.strictEqual(current()[0].severity, 1);
    assert.deepStrictEqual(current()[0].range.start, { line: 0, character: 0 });
    assert.deepStrictEqual(current()[1].range.start, { line: 2, character: 1 });
  });

  test('does not attach another file or a shadowed include to a precise location', async () => {
    const include = path.join(root, 'first');
    fs.mkdirSync(include);
    fs.writeFileSync(path.join(include, 'my-file.v1.proto'), '');
    project.includes.unshift(include);
    const pending = provider.validate(document);
    await started();
    finish(
      0,
      'my-file.v1.proto:2:3: imported failure\nnot-my-file.v1.proto:1:1: different file',
      true
    );
    await pending;
    assert.strictEqual(current().length, 1);
    assert.deepStrictEqual(current()[0].range.start, { line: 0, character: 0 });
    assert.match(current()[0].message, /imported failure/);
  });

  test('maps UTF-8 protoc columns to UTF-16 document offsets', async () => {
    const unicode = '/*中文😀*/ string name = 1;';
    Object.assign(document, { lineCount: 1, lineAt: () => ({ text: unicode }) });
    const pending = provider.validate(document);
    await started();
    const byteColumn = Buffer.byteLength(unicode.slice(0, unicode.indexOf('string')), 'utf8') + 1;
    finish(0, 'my-file.v1.proto:1:' + byteColumn + ': invalid field', true);
    await pending;
    assert.deepStrictEqual(current()[0].range.start, {
      line: 0,
      character: unicode.indexOf('string'),
    });
    assert.deepStrictEqual(current()[0].range.end, {
      line: 0,
      character: unicode.indexOf('string') + 6,
    });
  });

  test('a failing process remains an error when its located output contains only warnings', async () => {
    const pending = provider.validate(document);
    await started();
    finish(0, 'my-file.v1.proto:1:1: warning: deprecated\nimported.proto:1:1: missing type', true);
    await pending;
    assert.strictEqual(current()[0].severity, 1);
    assert.strictEqual(current()[1].severity, 0);
    assert.match(current()[1].message, /missing type/);
  });

  test('keeps non-located errors visible and reports spawn failures without output', async () => {
    const first = provider.validate(document);
    await started();
    finish(0, 'protoc-gen-custom: plugin not found', true);
    await first;
    assert.match(current()[0].message, /plugin not found/);
    const second = provider.validate(document);
    await started(2);
    finish(1, '', true);
    await second;
    assert.match(current()[0].message, /process failed/);
  });

  test('a later success wins over an earlier slow failure', async () => {
    const first = provider.validate(document);
    await started();
    const second = provider.validate(document);
    await started(2);
    finish(1);
    await second;
    finish(0, 'my-file.v1.proto:1:1: stale', true);
    await first;
    assert.deepStrictEqual(current(), []);
  });

  test('drops results after version changes and dirty edits', async () => {
    const first = provider.validate(document);
    await started();
    Object.assign(document, { version: 2 });
    finish(0, 'my-file.v1.proto:1:1: stale', true);
    await first;
    assert.deepStrictEqual(values.size, 0);
    const second = provider.validate(document);
    await started(2);
    Object.assign(document, { isDirty: true });
    finish(1, 'my-file.v1.proto:1:1: stale', true);
    await second;
    assert.deepStrictEqual(values.size, 0);
  });

  test('clear and close invalidate in-flight results and remove existing diagnostics', async () => {
    const first = provider.validate(document);
    await started();
    provider.clear();
    finish(0, 'my-file.v1.proto:1:1: stale', true);
    await first;
    assert.strictEqual(values.size, 0);
    const second = provider.validate(document);
    await started(2);
    close(document);
    finish(1, 'my-file.v1.proto:1:1: stale', true);
    await second;
    assert.strictEqual(values.size, 0);
  });

  test('dispose invalidates results, unregisters the close listener and disposes the collection', async () => {
    const pending = provider.validate(document);
    await started();
    provider.dispose();
    finish(0, 'my-file.v1.proto:1:1: stale', true);
    await pending;
    assert.strictEqual(values.size, 0);
    assert.ok(listenerDisposed && collectionDisposed);
  });

  test('skips dirty, untitled and untrusted validation', async () => {
    Object.assign(document, { isDirty: true });
    await provider.validate(document);
    Object.assign(document, { isDirty: false, isUntitled: true });
    await provider.validate(document);
    Object.assign(document, { isUntitled: false });
    trusted = false;
    await provider.validate(document);
    assert.strictEqual(requests.length, 0);
  });
});
