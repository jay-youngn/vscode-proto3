import * as assert from 'assert';
import * as fs from 'fs';
import Module = require('module');
import type * as vscode from 'vscode';

interface Position {
  offset: number;
}

class Range {
  constructor(
    public start: Position,
    public end: Position
  ) {}
}

class TextEdit {
  constructor(
    public range: Range,
    public newText: string
  ) {}
}

function loadCommand(api: unknown): typeof import('../src/proto3Renumber') {
  const filename = require.resolve('../src/proto3Renumber');
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  const fallback = Module.createRequire(filename);
  loaded.require = id => (id === 'vscode' ? api : fallback(id));
  (loaded as Module & { _compile(code: string, name: string): void })._compile(
    fs.readFileSync(filename, 'utf8'),
    filename
  );
  return loaded.exports;
}

suite('Proto3RenumberLogic - command boundary', () => {
  let source: string;
  let offset: number;
  let version: number;
  let languageId: string;
  let acceptEdit: boolean;
  let editorPresent: boolean;
  let editCalls: number;
  let notices: string[];
  let statuses: string[];
  let document: vscode.TextDocument;
  let command: typeof import('../src/proto3Renumber').Proto3RenumberCommand;

  setup(() => {
    source = 'message X { int32 x=7; message Inner { int32 y=8; } }';
    offset = source.indexOf('y=8');
    version = 1;
    languageId = 'proto3';
    acceptEdit = true;
    editorPresent = true;
    editCalls = 0;
    notices = [];
    statuses = [];
    document = {
      get version() {
        return version;
      },
      get languageId() {
        return languageId;
      },
      getText: () => source,
      offsetAt: (position: Position) => position.offset,
      positionAt: (value: number) => ({ offset: value }),
    } as unknown as vscode.TextDocument;
    const editor = {
      document,
      selection: {
        get active() {
          return { offset };
        },
      },
      edit: async (builder: {
        (value: { replace: (range: Range, newText: string) => void }): void;
      }) => {
        editCalls++;
        const edits: TextEdit[] = [];
        builder({ replace: (range, newText) => edits.push(new TextEdit(range, newText)) });
        if (acceptEdit) {
          for (const edit of edits.sort((a, b) => b.range.start.offset - a.range.start.offset)) {
            source =
              source.slice(0, edit.range.start.offset) +
              edit.newText +
              source.slice(edit.range.end.offset);
          }
        }
        return acceptEdit;
      },
    };
    const api = {
      Range,
      TextEdit,
      window: {
        get activeTextEditor() {
          return editorPresent ? editor : undefined;
        },
        showWarningMessage: (message: string) => notices.push(message),
        setStatusBarMessage: (message: string) => statuses.push(message),
      },
    };
    command = loadCommand(api).Proto3RenumberCommand;
  });

  test('manually edits only the innermost selected scope and remains idempotent', async () => {
    await command.run();
    assert.strictEqual(source, 'message X { int32 x=7; message Inner { int32 y=1; } }');
    assert.strictEqual(editCalls, 1);
    await command.run();
    assert.strictEqual(editCalls, 1);
    assert.deepStrictEqual(notices, []);
  });

  test('exposes complete document edits for explicit renumber on save', () => {
    const edits = command.getDocumentTextEdits(document) as unknown as TextEdit[];
    assert.deepStrictEqual(
      edits.map(edit => edit.newText),
      ['1', '1']
    );
    assert.deepStrictEqual(
      edits.map(edit => source.slice(edit.range.start.offset, edit.range.end.offset)),
      ['7', '8']
    );
    assert.strictEqual(editCalls, 0);
  });

  test('cancels manual edits and warns if any scope is malformed', async () => {
    source += ' enum Broken { A = ; }';
    const before = source;
    await command.run();
    assert.strictEqual(source, before);
    assert.strictEqual(editCalls, 0);
    assert.strictEqual(notices.length, 1);
    assert.match(notices[0], /Renumbering cancelled/);
  });

  test('returns no save edits and warns instead of returning a valid prefix', () => {
    source += ' enum Broken { A = ; }';
    assert.deepStrictEqual(command.getDocumentTextEdits(document), []);
    assert.strictEqual(notices.length, 1);
    assert.match(notices[0], /Renumbering cancelled/);
  });

  test('reports a rejected editor operation without a success status', async () => {
    acceptEdit = false;
    const before = source;
    await command.run();
    assert.strictEqual(source, before);
    assert.strictEqual(editCalls, 1);
    assert.strictEqual(statuses.length, 0);
    assert.match(notices[0], /could not apply/);
  });

  test('keeps the cursor and language guards', async () => {
    languageId = 'plaintext';
    await command.run();
    assert.match(notices.pop()!, /only works on proto3/);
    languageId = 'proto3';
    offset = 0;
    await command.run();
    assert.match(notices.pop()!, /Place the cursor/);
    editorPresent = false;
    await command.run();
    assert.strictEqual(notices.length, 0);
    assert.strictEqual(editCalls, 0);
  });
});
