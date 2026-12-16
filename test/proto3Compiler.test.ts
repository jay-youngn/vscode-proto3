import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import Module = require('module');
import type * as vscode from 'vscode';
import type { ProtoProject } from '../src/proto3Configuration';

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

suite('Document compilation, project tasks and formatting', () => {
  let root: string;
  let project: ProtoProject;
  let notices: string[];
  let calls: { executable: string; args: string[]; cwd: string; input?: string }[];
  let fetched: number;
  let taskList: unknown[];
  let executed: unknown[];
  let trusted: boolean;
  let active: number;
  let peak: number;
  let fail: (args: string[]) => string;
  let output: string;
  let afterExec: (() => void) | undefined;
  let configuration: Record<string, string>;
  let api: typeof vscode;
  let compiler: typeof import('../src/proto3Compiler');
  let formatter: typeof import('../src/proto3Formatter');
  const uri = (file: string) => ({ fsPath: file, toString: () => 'file://' + file });

  setup(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'proto3-compiler-test-'));
    project = {
      cwd: root,
      executable: '/tools/custom protoc',
      includes: [root, path.join(root, 'include with spaces')],
      options: ['--java_out=generated'],
      compileAllPath: path.join(root, 'schemas'),
      useAbsolutePath: false,
      compileOnSave: false,
      validateOnSave: true,
      buildTask: '',
      renumberOnSave: false,
    };
    notices = [];
    calls = [];
    fetched = 0;
    taskList = [];
    executed = [];
    trusted = true;
    active = 0;
    peak = 0;
    fail = () => '';
    output = '';
    afterExec = undefined;
    configuration = { executable: '/tools/clang format', style: 'Google' };
    api = {
      TaskScope: { Workspace: 2, Global: 1 },
      workspace: {
        get isTrusted() {
          return trusted;
        },
        getConfiguration: () => ({
          get: (key: string, fallback: string) => configuration[key] ?? fallback,
        }),
      },
      window: { showErrorMessage: (message: string) => notices.push(message) },
      tasks: {
        fetchTasks: async () => {
          fetched++;
          return taskList;
        },
        executeTask: async (task: unknown) => {
          executed.push(task);
        },
      },
      Range: class {
        constructor(
          public start: unknown,
          public end: unknown
        ) {}
      },
      TextEdit: { replace: (range: unknown, newText: string) => ({ range, newText }) },
    } as unknown as typeof vscode;
    const mocks = {
      vscode: api,
      './proto3Configuration': { getProject: () => project },
      child_process: {
        execFile: (
          executable: string,
          args: string[],
          options: { cwd: string },
          callback: (error: Error | null, stdout: string, stderr: string) => void
        ) => {
          const call = {
            executable,
            args,
            cwd: options.cwd,
            input: undefined as string | undefined,
          };
          calls.push(call);
          active++;
          peak = Math.max(peak, active);
          setImmediate(() => {
            active--;
            afterExec?.();
            const failure = fail(args);
            callback(failure ? new Error(failure) : null, output, failure || 'warning: harmless');
          });
          return {
            stdin: {
              on: () => undefined,
              end: (input: string) => {
                call.input = input;
              },
            },
          };
        },
      },
    };
    const tasks = load<typeof import('../src/proto3BuildTask')>('proto3BuildTask', mocks);
    compiler = load('proto3Compiler', { ...mocks, './proto3BuildTask': tasks });
    formatter = load('proto3Formatter', mocks);
  });

  teardown(() => fs.rmSync(root, { recursive: true, force: true }));

  function document(file = path.join(root, 'saved.proto')): vscode.TextDocument {
    return {
      uri: uri(file),
      fileName: file,
      languageId: 'proto3',
      version: 1,
      isUntitled: false,
      isClosed: false,
      getText: () => 'message Original {}',
      positionAt: (character: number) => ({ line: 0, character }),
    } as unknown as vscode.TextDocument;
  }

  test('compiles the supplied saved document with absolute includes and no task lookup', async () => {
    project.buildTask = 'build';
    project.options = [
      '--java_out',
      'generated with spaces',
      'other.proto',
      '--experimental_allow_proto3_optional',
    ];
    await compiler.compileDocument(document());
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].executable, project.executable);
    assert.strictEqual(calls[0].cwd, root);
    assert.deepStrictEqual(calls[0].args, [
      '-I' + root,
      '-I' + project.includes[1],
      '--java_out',
      'generated with spaces',
      '--experimental_allow_proto3_optional',
      path.join(root, 'saved.proto'),
    ]);
    assert.strictEqual(fetched, 0);
    assert.deepStrictEqual(notices, []);
  });

  test('reports a process failure even without stderr', async () => {
    fail = () => 'spawn protoc ENOENT';
    await compiler.compileDocument(document());
    assert.match(notices[0], /ENOENT/);
  });

  test('scans only proto files, resolves a custom root and bounds concurrent processes', async () => {
    fs.mkdirSync(path.join(project.compileAllPath, 'nested'), { recursive: true });
    for (let i = 0; i < 9; i++)
      fs.writeFileSync(path.join(project.compileAllPath, i + '.proto'), '');
    fs.writeFileSync(path.join(project.compileAllPath, 'nested', 'child.proto'), '');
    fs.writeFileSync(path.join(project.compileAllPath, 'ignored.txt'), '');
    await compiler.compileAll(uri(root) as vscode.Uri);
    assert.strictEqual(calls.length, 10);
    assert.strictEqual(peak, 4);
    assert.ok(calls.every(call => call.args.at(-1)?.startsWith('schemas' + path.sep)));
    assert.deepStrictEqual(notices, []);
    project.useAbsolutePath = true;
    calls.length = 0;
    fail = args => (args.at(-1)?.endsWith('0.proto') ? 'invalid input' : '');
    await compiler.compileAll(uri(root) as vscode.Uri);
    assert.ok(calls.every(call => path.isAbsolute(call.args.at(-1)!)));
    assert.strictEqual(notices.length, 1);
    assert.match(notices[0], /1 of 10/);
  });

  test('prefers an exact current-folder task over workspace and other folders', async () => {
    project.buildTask = 'build';
    project.folder = { uri: uri(root) } as vscode.WorkspaceFolder;
    const local = { name: 'build', scope: project.folder };
    taskList = [
      { name: 'build', scope: { uri: uri('/other') } },
      { name: 'build', scope: 2 },
      { name: 'build:extra', scope: project.folder },
      local,
    ];
    await compiler.compileAll(uri(root) as vscode.Uri);
    assert.deepStrictEqual(executed, [local]);
    assert.deepStrictEqual(calls, []);
  });

  test('falls back to an exact workspace task only when no local task matches', async () => {
    project.buildTask = 'build';
    const workspaceTask = { name: 'build', scope: 2 };
    taskList = [{ name: 'build', scope: { uri: uri('/other') } }, workspaceTask];
    await compiler.compileAll(uri(root) as vscode.Uri);
    assert.deepStrictEqual(executed, [workspaceTask]);
  });

  test('ambiguous, missing and untrusted tasks never invoke protoc', async () => {
    project.buildTask = 'build';
    project.folder = { uri: uri(root) } as vscode.WorkspaceFolder;
    taskList = [
      { name: 'build', scope: project.folder },
      { name: 'build', scope: project.folder },
      { name: 'build', scope: 2 },
    ];
    await compiler.compileAll(uri(root) as vscode.Uri);
    assert.match(notices.pop()!, /ambiguous/);
    taskList = [];
    await compiler.compileAll(uri(root) as vscode.Uri);
    assert.match(notices.pop()!, /not found/);
    trusted = false;
    const count = fetched;
    await compiler.compileAll(uri(root) as vscode.Uri);
    assert.strictEqual(fetched, count);
    assert.match(notices.pop()!, /Trust/);
    assert.deepStrictEqual(executed, []);
    assert.deepStrictEqual(calls, []);
  });

  test('formats asynchronously using scoped executable and style with stdin', async () => {
    output = 'message Formatted {}';
    const edits = await formatter.formatter.provideDocumentFormattingEdits(
      document(),
      {} as vscode.FormattingOptions,
      { isCancellationRequested: false } as vscode.CancellationToken
    );
    assert.strictEqual(calls[0].executable, '/tools/clang format');
    assert.strictEqual(calls[0].input, 'message Original {}');
    assert.strictEqual(calls[0].cwd, root);
    assert.deepStrictEqual(calls[0].args, [
      '--assume-filename=' + path.join(root, 'saved.proto'),
      '-style=Google',
    ]);
    assert.strictEqual(edits?.[0].newText, output);
  });

  test('format failures, cancellation and changed documents preserve content', async () => {
    const token = { isCancellationRequested: false };
    const doc = document();
    fail = () => 'formatter unavailable';
    assert.deepStrictEqual(
      await formatter.formatter.provideDocumentFormattingEdits(
        doc,
        {} as vscode.FormattingOptions,
        token as vscode.CancellationToken
      ),
      []
    );
    assert.match(notices[0], /formatter unavailable/);
    fail = () => '';
    output = 'changed';
    afterExec = () => Object.assign(doc, { version: 2 });
    assert.deepStrictEqual(
      await formatter.formatter.provideDocumentFormattingEdits(
        doc,
        {} as vscode.FormattingOptions,
        token as vscode.CancellationToken
      ),
      []
    );
    token.isCancellationRequested = true;
    const count = calls.length;
    assert.deepStrictEqual(
      await formatter.formatter.provideDocumentFormattingEdits(
        doc,
        {} as vscode.FormattingOptions,
        token as vscode.CancellationToken
      ),
      []
    );
    assert.strictEqual(calls.length, count);
  });
});
