import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { execFileSync } from 'child_process';

const definitionCommand = 'proto3.openTypeDefinition';
const modelSource = `syntax = "proto3";
package integration;

// [unsafe](command:proto3.integrationUnsafe)
message Request {
  // Nested request data.
  message Data { string value = 1; }
  message Summary {
    message Child { string value = 1; }
    enum Kind { NONE = 0; }
    map<string, string> entries = 1;
    oneof content {
      string label = 2;
      int32 count = 3;
    }
    Child child = 4;
  }
  enum Choice { UNKNOWN = 0; FIRST = 1; }
  Data data = 1;
  map<string, Data> values = 2;
  oneof selected {
    Data alternate = 3;
    string label = 4;
  }
}

message Reply {
  message Data { string value = 1; }
  Data data = 1;
}

message Envelope {
  Request request = 1;
  Reply reply = 2;
}
`;

const serviceSource = `syntax = "proto3";
package integration;
import "model.proto";

service Endpoint {
  rpc Duplex (
    stream Request
  ) returns (
    stream Request
  );
  rpc Fetch(Request) returns (Reply);
}
`;

interface CommandLink {
  command: string;
  args: [{ uri: string; fullName: string }];
}

function positionOf(document: vscode.TextDocument, text: string): vscode.Position {
  const offset = document.getText().indexOf(text);
  assert.ok(offset >= 0, `Missing fixture token: ${text}`);
  return document.positionAt(offset);
}

async function references(document: vscode.TextDocument, text: string): Promise<vscode.Location[]> {
  const locations = await vscode.commands.executeCommand<vscode.Location[]>(
    'vscode.executeReferenceProvider',
    document.uri,
    positionOf(document, text)
  );
  assert.ok(locations, `Reference provider did not return locations for ${text}`);
  return locations;
}

function referenceKeys(locations: vscode.Location[]): string[] {
  return locations
    .map(
      location =>
        `${location.uri.toString()}:${location.range.start.line}:${location.range.start.character}`
    )
    .sort();
}

async function hover(document: vscode.TextDocument, text: string): Promise<vscode.MarkdownString> {
  const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
    'vscode.executeHoverProvider',
    document.uri,
    positionOf(document, text)
  );
  assert.ok(hovers && hovers.length > 0, `No hover for ${text}`);
  const markdown = hovers
    .flatMap(result => result.contents)
    .find(
      content =>
        typeof content === 'object' &&
        'value' in content &&
        content.value.includes('**message integration\\.Request**')
    );
  assert.ok(markdown && typeof markdown === 'object' && 'value' in markdown);
  return markdown as vscode.MarkdownString;
}

function links(markdown: vscode.MarkdownString): CommandLink[] {
  return Array.from(markdown.value.matchAll(/\]\((command:[^)]+)\)/g), match => {
    const uri = vscode.Uri.parse(match[1]);
    return { command: uri.path, args: JSON.parse(decodeURIComponent(uri.query)) };
  });
}

async function executeLink(link: CommandLink): Promise<void> {
  await vscode.commands.executeCommand(link.command, ...link.args);
}

async function assertDefinition(
  source: vscode.TextDocument,
  token: string,
  target: vscode.TextDocument,
  declaration: string
): Promise<void> {
  const definitions = await vscode.commands.executeCommand<
    Array<vscode.Location | vscode.LocationLink>
  >('vscode.executeDefinitionProvider', source.uri, positionOf(source, token));
  assert.ok(definitions);
  assert.strictEqual(definitions.length, 1, `Expected one real definition for ${token}`);
  const result = definitions[0];
  const uri = 'targetUri' in result ? result.targetUri : result.uri;
  const range =
    'targetUri' in result ? (result.targetSelectionRange ?? result.targetRange) : result.range;
  assert.strictEqual(uri.toString(), target.uri.toString());
  assert.ok(range.start.isEqual(positionOf(target, declaration)));
  assert.strictEqual(target.getText(range), declaration.split(' ')[0]);
}

async function waitFor(check: () => boolean, failure: string): Promise<void> {
  const deadline = Date.now() + 5000;
  while (!check()) {
    assert.ok(Date.now() < deadline, failure);
    await new Promise<void>(resolve => setTimeout(resolve, 20));
  }
}

async function assertNativeDeclarationReferences(
  document: vscode.TextDocument,
  declaration: string,
  singleReference?: string
): Promise<void> {
  const position = positionOf(document, declaration);
  const editor = await vscode.window.showTextDocument(document);
  editor.selection = new vscode.Selection(position, position);
  let referenceContext: vscode.ReferenceContext | undefined;
  // This provider observes the native request and contributes no reference locations.
  const observer = vscode.languages.registerReferenceProvider('proto3', {
    provideReferences(source, at, context) {
      if (source.uri.toString() === document.uri.toString() && at.isEqual(position)) {
        referenceContext = context;
      }
      return [];
    },
  });
  try {
    await vscode.commands.executeCommand('editor.action.revealDefinition');
    await waitFor(
      () => referenceContext !== undefined,
      `Native Go to Definition did not request references for ${declaration}`
    );
    assert.strictEqual(referenceContext?.includeDeclaration, true);
    if (singleReference) {
      await waitFor(
        () =>
          vscode.window.activeTextEditor?.document.uri.toString() === document.uri.toString() &&
          !!vscode.window.activeTextEditor.selection.active.isEqual(
            positionOf(document, singleReference)
          ),
        'The native single-reference action must navigate to its only usage'
      );
    } else {
      // VS Code starts its alternative action without awaiting its reference widget.
      await new Promise<void>(resolve => setTimeout(resolve, 150));
    }
  } finally {
    observer.dispose();
  }
}

async function assertNativeUsageDefinition(
  source: vscode.TextDocument,
  usage: string,
  target: vscode.TextDocument,
  declaration: string
): Promise<void> {
  await assertDefinition(source, usage, target, declaration);
  const editor = await vscode.window.showTextDocument(source);
  const position = positionOf(source, usage);
  editor.selection = new vscode.Selection(position, position);
  let referenceCalls = 0;
  const observer = vscode.languages.registerReferenceProvider('proto3', {
    provideReferences() {
      referenceCalls++;
      return [];
    },
  });
  try {
    await vscode.commands.executeCommand('editor.action.revealDefinition');
    await waitFor(
      () =>
        vscode.window.activeTextEditor?.document.uri.toString() === target.uri.toString() &&
        !!vscode.window.activeTextEditor.selection.active.isEqual(positionOf(target, declaration)),
      `Usage ${usage} did not navigate to its declaration`
    );
    assert.strictEqual(referenceCalls, 0, 'Usage navigation must not invoke reference search');
  } finally {
    observer.dispose();
  }
}

async function assertUntitledSemanticProviders(): Promise<void> {
  const source =
    'syntax="proto3"; package integration; message Value {} message Caller { Value value=1; }';
  const document = await vscode.workspace.openTextDocument({
    language: 'proto3',
    content: source,
  });
  const usage = source.lastIndexOf('Value');
  const definitions = await vscode.commands.executeCommand<vscode.Location[]>(
    'vscode.executeDefinitionProvider',
    document.uri,
    document.positionAt(usage + 2)
  );
  assert.ok(definitions?.length, 'Untitled type usage must resolve its definition');
  assert.ok(definitions[0].range.start.isEqual(document.positionAt(source.indexOf('Value'))));
  const references = await vscode.commands.executeCommand<vscode.Location[]>(
    'vscode.executeReferenceProvider',
    document.uri,
    document.positionAt(usage + 2)
  );
  assert.ok(references?.some(location => location.uri.toString() === document.uri.toString()));
  const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
    'vscode.executeHoverProvider',
    document.uri,
    document.positionAt(usage + 2)
  );
  assert.ok(hovers?.length, 'Untitled type usage must provide hover');

  const partialSource =
    'syntax="proto3"; package integration; message Value {} message Caller { Val';
  const partial = await vscode.workspace.openTextDocument({
    language: 'proto3',
    content: partialSource,
  });
  const completions = await vscode.commands.executeCommand<vscode.CompletionList>(
    'vscode.executeCompletionItemProvider',
    partial.uri,
    partial.positionAt(partialSource.length)
  );
  assert.ok(completions?.items.some(item => item.label === 'Value'));

  let rename: vscode.WorkspaceEdit | undefined;
  try {
    rename = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      'vscode.executeDocumentRenameProvider',
      document.uri,
      document.positionAt(source.indexOf('Value')),
      'Renamed'
    );
  } catch {
    // No rename provider should match an untitled document.
  }
  assert.ok(!rename || rename.entries().length === 0, 'F2 must remain limited to saved files');
}

async function assertExtensionRename(
  folder: vscode.WorkspaceFolder,
  protoc: string
): Promise<void> {
  const verify = async (
    name: string,
    source: string,
    renames: Array<{ from: string; to: string }>,
    before: { typeName: string; extendee: string },
    after: { typeName: string; extendee: string },
    typeCount = 1
  ) => {
    const uri = vscode.Uri.joinPath(folder.uri, name);
    await fs.writeFile(uri.fsPath, source);
    const document = await vscode.workspace.openTextDocument(uri);
    const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'proto3-extension-'));
    try {
      const descriptor = path.join(temporary, 'descriptor.pb');
      const checkBindings = async ({ typeName, extendee }: typeof before) => {
        execFileSync(protoc, [
          '-I',
          folder.uri.fsPath,
          `--descriptor_set_out=${descriptor}`,
          uri.fsPath,
        ]);
        const raw = execFileSync(protoc, ['--decode_raw'], {
          input: await fs.readFile(descriptor),
          encoding: 'utf8',
        });
        assert.ok(raw.includes(`2: "${extendee}"`), raw);
        assert.strictEqual(raw.split(`6: "${typeName}"`).length - 1, typeCount, raw);
      };
      await checkBindings(before);
      for (const rename of renames) {
        const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
          'vscode.executeDocumentRenameProvider',
          document.uri,
          positionOf(document, rename.from),
          rename.to
        );
        assert.ok(edit?.get(document.uri).length, `Expected F2 to rename ${rename.from}`);
        assert.ok(await vscode.workspace.applyEdit(edit));
        assert.ok(await document.save());
      }
      await checkBindings(after);
    } finally {
      await fs.rm(temporary, { recursive: true, force: true });
    }
  };

  await verify(
    'proto2-extension.proto',
    `syntax="proto2"; package integration;
message Target { extensions 100 to max; }
message Payload {}
extend Target {
  optional string label=100;
  optional Payload item=101;
  repeated .integration.Payload items=102;
}`,
    [
      { from: 'Target {', to: 'Container' },
      { from: 'Payload {', to: 'Data' },
    ],
    { typeName: '.integration.Payload', extendee: '.integration.Target' },
    { typeName: '.integration.Data', extendee: '.integration.Container' },
    2
  );
  await verify(
    'proto3-option-extension.proto',
    `syntax="proto3"; import "google/protobuf/descriptor.proto"; package integration;
message Payload {}
extend google.protobuf.FileOptions { Payload payload=50001; }`,
    [{ from: 'Payload {', to: 'Data' }],
    { typeName: '.integration.Payload', extendee: '.google.protobuf.FileOptions' },
    { typeName: '.integration.Data', extendee: '.google.protobuf.FileOptions' }
  );
  console.log(
    'PROTO3_EXTENSION_RENAME_SUCCESS: protoc descriptors preserved extendee and type_name'
  );
}

async function assertReleaseRenameSafety(folder: vscode.WorkspaceFolder, protoc: string) {
  const root = folder.uri.fsPath;
  const set = path.join(root, 'release-rename.pb');
  const open = async (name: string, text: string) => {
    const file = path.join(root, name);
    await fs.writeFile(file, text);
    return vscode.workspace.openTextDocument(file);
  };
  const descriptor = async (name: string) => {
    execFileSync(protoc, ['-I', root, `--descriptor_set_out=${set}`, name]);
    return execFileSync(protoc, ['--decode_raw'], {
      input: await fs.readFile(set),
      encoding: 'utf8',
    });
  };
  const rename = (document: vscode.TextDocument, name: string, replacement: string) =>
    vscode.commands.executeCommand<vscode.WorkspaceEdit>(
      'vscode.executeDocumentRenameProvider',
      document.uri,
      positionOf(document, `${name} {`),
      replacement
    );
  const options = await open(
    'release-options.proto',
    `syntax="proto2"; package review;
import "google/protobuf/descriptor.proto";
message Bag { extensions 100 to max; }
message Choice { optional bool yes=1; }
message Opts {
  extend google.protobuf.FileOptions { optional bool flag=50001; }
  extend Bag { optional Choice nested=100; }
}
extend google.protobuf.FileOptions { optional Bag bag=50002; }
option (Opts.flag) = true;
option (bag) = { [review.Opts.nested] < yes: true > };`
  );
  const caller = await open(
    'release-caller.proto',
    `syntax="proto2"; import "release-options.proto"; option (.review.Opts.flag) = true;`
  );
  const group = await open(
    'release-group.proto',
    `syntax="proto2"; package review;
message Old {}
message Record { optional group Entry = 1 [deprecated=true] { optional Old payload = 2; } }`
  );
  try {
    assert.match(await descriptor('release-options.proto'), /50001: 1/);
    assert.match(await descriptor('release-options.proto'), /50002\s*{\s*100\s*{\s*1: 1/);
    assert.match(await descriptor('release-caller.proto'), /50001: 1/);
    assert.match(await descriptor('release-group.proto'), /6: "\.review\.Old"/);
    const refs = await vscode.commands.executeCommand<vscode.Location[]>(
      'vscode.executeReferenceProvider',
      options.uri,
      positionOf(options, 'Opts {')
    );
    assert.ok(refs?.some(location => location.uri.toString() === caller.uri.toString()));
    const invalid = path.join(root, 'release-unresolved.proto');
    await fs.writeFile(
      invalid,
      'syntax="proto2"; package review; import "release-options.proto"; option (Opts.missing) = true;'
    );
    const original = options.getText();
    try {
      const rejected = await rename(options, 'Opts', 'Renamed').then(
        result => !result || !result.entries().length,
        () => true
      );
      assert.ok(rejected, 'Unresolved option must not return partial rename edits');
      assert.strictEqual(options.getText(), original);
      assert.strictEqual(await fs.readFile(options.uri.fsPath, 'utf8'), original);
    } finally {
      await fs.unlink(invalid);
    }
    const optionEdit = await rename(options, 'Opts', 'Renamed');
    assert.strictEqual(optionEdit?.get(options.uri).length, 3);
    assert.strictEqual(optionEdit?.get(caller.uri).length, 1);
    assert.ok(optionEdit && (await vscode.workspace.applyEdit(optionEdit)));
    assert.ok(await options.save());
    assert.ok(await caller.save());
    assert.match(options.getText(), /\(Renamed\.flag\).*\n.*\[review\.Renamed\.nested\]/);
    assert.match(caller.getText(), /\(\.review\.Renamed\.flag\)/);
    assert.match(await descriptor('release-options.proto'), /50001: 1/);
    assert.match(await descriptor('release-options.proto'), /50002\s*{\s*100\s*{\s*1: 1/);
    assert.match(await descriptor('release-caller.proto'), /50001: 1/);
    const groupEdit = await rename(group, 'Old', 'RenamedGroupPayload');
    assert.strictEqual(groupEdit?.get(group.uri).length, 2);
    assert.ok(groupEdit && (await vscode.workspace.applyEdit(groupEdit)));
    assert.ok(await group.save());
    assert.match(await descriptor('release-group.proto'), /6: "\.review\.RenamedGroupPayload"/);
  } finally {
    await fs.unlink(set);
  }
  console.log('PROTO3_RELEASE_RENAME_SUCCESS: option and group bindings, and refusal are verified');
}

async function assertSplitImportCompletion(folder: vscode.WorkspaceFolder) {
  const root = folder.uri.fsPath;
  await fs.mkdir(path.join(root, 'release-schemas'));
  await fs.writeFile(
    path.join(root, 'release-schemas', 'payload.proto'),
    'syntax="proto3"; message ReviewPayload {}'
  );
  const start = 'syntax="proto3"; import "release-schemas/" /* preserved */ \'pay';
  const file = path.join(root, 'release-import.proto');
  await fs.writeFile(file, `${start}wrong' ".proto";`);
  const document = await vscode.workspace.openTextDocument(file);
  const list = await vscode.commands.executeCommand<vscode.CompletionList>(
    'vscode.executeCompletionItemProvider',
    document.uri,
    document.positionAt(start.length)
  );
  const candidate = list?.items.find(item => item.label === 'release-schemas/payload.proto');
  assert.ok(
    candidate?.range && typeof candidate.insertText === 'string',
    JSON.stringify({ candidate, labels: list?.items.map(item => item.label) })
  );
  const range = 'replacing' in candidate.range ? candidate.range.replacing : candidate.range;
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, range, candidate.insertText);
  assert.ok(await vscode.workspace.applyEdit(edit));
  assert.strictEqual(document.getText(), `${start}load' ".proto";`);
  console.log('PROTO3_SPLIT_COMPLETION_SUCCESS: actual edit preserves neighboring segments');
}

async function assertLatePackageCompatibility(folder: vscode.WorkspaceFolder, protoc: string) {
  const root = folder.uri.fsPath;
  const file = path.join(root, 'review-late-package.proto');
  const set = path.join(root, 'review-late-package.pb');
  const source = `syntax="proto3";
import "google/protobuf/descriptor.proto";
message Owner { extend google.protobuf.FileOptions { bool package = 50003; } }
option (Owner.package) = true;
message Thing {}
message Holder { Thing value = 1; }
package late.review;`;
  try {
    await fs.writeFile(file, source);
    execFileSync(protoc, ['-I', root, `--descriptor_set_out=${set}`, file]);
    const raw = execFileSync(protoc, ['--decode_raw'], {
      input: await fs.readFile(set),
      encoding: 'utf8',
    });
    assert.match(raw, /6: "\.late\.review\.Thing"/);
    const doc = await vscode.workspace.openTextDocument(file);
    await assertDefinition(doc, 'Thing value', doc, 'Thing {');
  } finally {
    await fs.rm(set, { force: true });
  }
  console.log('PROTO3_LATE_PACKAGE_SUCCESS: host definition agrees with the protoc descriptor');
}

async function assertEditing(folder: vscode.WorkspaceFolder) {
  const w = vscode.workspace;
  const config = async (options: Record<string, unknown>) =>
    w
      .getConfiguration(undefined, folder.uri)
      .update(
        'protoc',
        { validate_on_save: false, ...options },
        vscode.ConfigurationTarget.WorkspaceFolder
      );
  const write = async (name: string, source: string) => {
    const uri = vscode.Uri.joinPath(folder.uri, name);
    await fs.mkdir(path.dirname(uri.fsPath), { recursive: true });
    await fs.writeFile(uri.fsPath, 'syntax="proto3";\n' + source + '\n');
    return uri;
  };
  const save = async (doc: vscode.TextDocument) => {
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 0), '// edit\n');
    assert.ok(await w.applyEdit(edit));
    assert.ok(await doc.save());
  };
  const execute = vscode.commands.executeCommand;
  const a = await w.openTextDocument(await write('a.proto', 'package a; message User {}'));
  const b = await write(
    'b.proto',
    'package b; import "a.proto"; message User {} message Pair { .a.User remote=1; User local=2; }'
  );
  const rename = async () => {
    const result = await execute<vscode.WorkspaceEdit>(
      'vscode.executeDocumentRenameProvider',
      a.uri,
      positionOf(a, 'User'),
      'Person'
    );
    assert.strictEqual(result.get(a.uri).length, 1);
    assert.strictEqual(result.get(b).length, 1);
    const change = result.get(b)[0];
    const text = await fs.readFile(b.fsPath, 'utf8');
    assert.strictEqual(change.range.start.character, text.split('\n')[1].indexOf('User remote'));
    assert.strictEqual(change.newText, 'Person');
  };
  assert.ok(!w.textDocuments.some(d => d.uri.toString() === b.toString()));
  await rename();
  await w.openTextDocument(b);
  await rename();
  await config({});
  const doc = await w.openTextDocument(
    await write(
      'numbers.proto',
      'message Numbers { int32 x = 2; reserved 3; string s = 7; }\nenum Id { NONE = 0; OK_7 = 7; }'
    )
  );
  const editor = await vscode.window.showTextDocument(doc);
  await save(doc);
  assert.ok(doc.getText().includes('int32 x = 2;'));
  const at = positionOf(doc, 'int32');
  editor.selection = new vscode.Selection(at, at);
  await execute('proto3.renumber.scope');
  assert.ok(doc.getText().includes('int32 x = 1; reserved 3; string s = 2;'));
  assert.ok(doc.getText().includes('OK_7 = 7'));
  await config({ renumber_on_save: true });
  await save(doc);
  assert.ok(doc.getText().includes('OK_7 = 1'));
  const symbols = await execute<vscode.DocumentSymbol[]>(
    'vscode.executeDocumentSymbolProvider',
    doc.uri
  );
  for (const symbol of symbols.flatMap(s => [s, ...s.children]))
    assert.strictEqual(doc.getText(symbol.selectionRange), symbol.name);
  await write('profile.proto', 'package models; message Person { string wrong=1; }');
  const chosen = await w.openTextDocument(
    await write('schemas/profile.proto', 'package models; message Person { int32 chosen=1; }')
  );
  const caller = await w.openTextDocument(
    await write(
      'schemas/use.proto',
      'package models;\nimport "profile.proto";\nmessage Holder { Person target=1; }'
    )
  );
  await config({ options: ['-I', 'schemas'] });
  await assertDefinition(caller, 'Person', chosen, 'Person {');
  const locations = await execute<vscode.Location[]>(
    'vscode.executeDefinitionProvider',
    caller.uri,
    positionOf(caller, 'profile.proto')
  );
  assert.strictEqual(locations[0].uri.toString(), chosen.uri.toString());
  await write('schemas/shared.proto', 'package models; message SharedPayload {}');
  const partial = await w.openTextDocument(
    await write('schemas/input.proto', 'package models;\nmessage Example {\n  SharedP\n}')
  );
  const list = await execute<vscode.CompletionList>(
    'vscode.executeCompletionItemProvider',
    partial.uri,
    new vscode.Position(3, 9)
  );
  const completion = list.items.find(i => i.label === 'SharedPayload');
  assert.ok(
    completion?.additionalTextEdits?.some(edit => edit.newText.includes('import "shared.proto";')),
    'Expected automatic workspace import'
  );
  const formatter = process.env.PROTO3_TEST_FORMATTER;
  if (formatter) {
    await w
      .getConfiguration('clang-format', folder.uri)
      .update('executable', formatter, vscode.ConfigurationTarget.WorkspaceFolder);
    const edits = await execute<vscode.TextEdit[]>('vscode.executeFormatDocumentProvider', a.uri, {
      tabSize: 2,
      insertSpaces: true,
    });
    assert.ok(edits?.length, 'Configured formatter must return edits');
  }
  const protoc = process.env.PROTO3_TEST_PROTOC;
  await config({});
  await assertSplitImportCompletion(folder);
  if (!protoc) return;
  await assertExtensionRename(folder, protoc);
  await assertReleaseRenameSafety(folder, protoc);
  await assertLatePackageCompatibility(folder, protoc);
  const output = path.join(folder.uri.fsPath, 'out');
  await fs.mkdir(output);
  const background = await w.openTextDocument(
    await write('schemas/background.proto', 'message Background { string id=1; }')
  );
  await vscode.window.showTextDocument(caller);
  await config({
    path: protoc,
    validate_on_save: true,
    compile_on_save: true,
    build_task: 'Do not run on save',
    options: ['-I', 'schemas', '--python_out=' + output],
  });
  await save(background);
  await waitFor(
    () => require('fs').existsSync(path.join(output, 'background_pb2.py')),
    'Saved document was not compiled'
  );
  assert.deepStrictEqual(await fs.readdir(output), ['background_pb2.py']);
  await config({ path: protoc, validate_on_save: true, options: ['--proto_path=schemas'] });
  const bad = await w.openTextDocument(
    await write('schemas/bad.proto', 'message Invalid { Missing value=1; }')
  );
  await save(bad);
  await waitFor(
    () =>
      vscode.languages
        .getDiagnostics(bad.uri)
        .some(d => d.message.includes('Missing') && d.range.start.line === 2),
    'Missing validation error'
  );
  const unused = await w.openTextDocument(
    await write('schemas/unused.proto', 'import "profile.proto";\nmessage Unused {}')
  );
  await save(unused);
  await waitFor(
    () =>
      vscode.languages
        .getDiagnostics(unused.uri)
        .some(d => d.severity === vscode.DiagnosticSeverity.Warning),
    'Missing unused import warning'
  );
  await config({});
  await waitFor(
    () => vscode.languages.getDiagnostics(bad.uri).length === 0,
    'Validation was not cleared'
  );
  await write('batch/input.proto', 'message Batch {}');
  await write('batch/memo.txt', 'message Memo {}');
  await config({
    path: protoc,
    options: ['--proto_path=batch', '--python_out=' + output],
    compile_all_path: 'batch',
    use_absolute_path: true,
  });
  await execute('proto3.compile.all');
  assert.deepStrictEqual((await fs.readdir(output)).sort(), ['background_pb2.py', 'input_pb2.py']);
  await write('batch/relative.proto', 'message Relative {}');
  await config({
    path: protoc,
    options: ['-I', 'batch', '--python_out=' + output],
    compile_all_path: 'batch',
  });
  await execute('proto3.compile.all');
  await fs.access(path.join(output, 'relative_pb2.py'));
  const taskName = 'Test Proto Task';
  const taskFile = path.join(folder.uri.fsPath, '.vscode', 'tasks.json');
  await fs.writeFile(
    taskFile,
    JSON.stringify({
      version: '2.0.0',
      tasks: [
        {
          label: taskName,
          type: 'process',
          command: protoc,
          args: ['--version'],
          problemMatcher: [],
        },
      ],
    })
  );
  await config({ build_task: taskName });
  let launched = 0;
  const observer = vscode.tasks.onDidStartTask(event => {
    if (event.execution.task.name === taskName) launched++;
  });
  try {
    await save(background);
    await execute('proto3.compile.all');
    await waitFor(() => launched > 0, 'Manual Compile All did not start configured Task');
    assert.strictEqual(launched, 1);
  } finally {
    observer.dispose();
  }
  console.log('PROTO3_TOOLCHAIN_SUCCESS');
}

// Invoked only by --extensionTestsPath, so ordinary Mocha tests never require vscode.
export async function run(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  assert.ok(folder, 'Start the integration host with a temporary workspace folder');
  assert.ok(
    path.basename(folder.uri.fsPath).startsWith('vscode-proto3-integration-'),
    'Integration fixtures must run in a vscode-proto3-integration-* temporary workspace'
  );
  const temporaryPath = await fs.realpath(folder.uri.fsPath);
  const temporaryRoot = await fs.realpath(os.tmpdir());
  const relativePath = path.relative(temporaryRoot, temporaryPath);
  assert.ok(
    relativePath.length > 0 && !relativePath.startsWith('..') && !path.isAbsolute(relativePath),
    'Integration fixtures must remain outside the repository'
  );
  await vscode.workspace
    .getConfiguration(undefined, folder.uri)
    .update(
      'protoc',
      { compile_on_save: false, renumber_on_save: false },
      vscode.ConfigurationTarget.WorkspaceFolder
    );
  const editorConfiguration = vscode.workspace.getConfiguration('editor', folder.uri);
  await editorConfiguration.update(
    'gotoLocation.alternativeDefinitionCommand',
    'editor.action.goToReferences',
    vscode.ConfigurationTarget.WorkspaceFolder
  );
  await editorConfiguration.update(
    'gotoLocation.multipleReferences',
    'peek',
    vscode.ConfigurationTarget.WorkspaceFolder
  );

  const modelUri = vscode.Uri.joinPath(folder.uri, 'model.proto');
  const serviceUri = vscode.Uri.joinPath(folder.uri, 'service.proto');
  await fs.writeFile(modelUri.fsPath, modelSource);
  await fs.writeFile(serviceUri.fsPath, serviceSource);
  const extension = vscode.extensions.getExtension('jay-youngn.vscode-proto3-next');
  assert.ok(extension, 'Development extension was not loaded');
  if (process.env.PROTO3_PACKAGED_TEST === '1') {
    const expectedExtensionPath = process.env.PROTO3_PACKAGED_EXTENSION_PATH;
    assert.ok(expectedExtensionPath, 'Packaged tests must declare their isolated extension path');
    const extensionPath = await fs.realpath(extension.extensionPath);
    assert.strictEqual(extensionPath, await fs.realpath(expectedExtensionPath));
    assert.notStrictEqual(extensionPath, temporaryPath);
    assert.ok(!temporaryPath.startsWith(`${extensionPath}${path.sep}`));
    assert.strictEqual(extension.packageJSON.main, './dist/extension.js');
    for (const absent of ['src', 'out', 'node_modules']) {
      await assert.rejects(fs.access(path.join(extensionPath, absent)), { code: 'ENOENT' });
    }
    assert.deepStrictEqual(await fs.readdir(__dirname), ['index.js']);
    await assert.rejects(fs.access(path.join(__dirname, 'node_modules')), { code: 'ENOENT' });
  }
  await extension.activate();
  assert.ok(extension.isActive, 'The extension must activate from its declared entry point');
  const model = await vscode.workspace.openTextDocument(modelUri);
  await vscode.window.showTextDocument(model);
  assert.strictEqual(model.languageId, 'proto3');
  assert.ok(
    !vscode.workspace.textDocuments.some(
      document => document.uri.toString() === serviceUri.toString()
    ),
    'The RPC caller should initially be unopened'
  );

  const requestReferences = await references(model, 'Request {');
  const directRequestReferences = requestReferences.filter(
    location =>
      !(
        location.uri.toString() === modelUri.toString() &&
        location.range.contains(positionOf(model, 'Request {'))
      )
  );
  assert.strictEqual(
    directRequestReferences.length,
    4,
    'Request must include three RPC positions and one field'
  );
  assert.strictEqual(
    directRequestReferences.filter(location => location.uri.toString() === serviceUri.toString())
      .length,
    3,
    'Both request and response positions of the streaming RPC must be retained'
  );
  assert.strictEqual(new Set(referenceKeys(requestReferences)).size, requestReferences.length);
  for (const location of directRequestReferences) {
    const document =
      location.uri.toString() === modelUri.toString()
        ? model
        : await vscode.workspace.openTextDocument(location.uri);
    assert.strictEqual(
      document.getText(location.range),
      'Request',
      'References must select only the type name'
    );
  }

  const requestDataReferences = await references(model, 'Data {');
  const requestDataDeclaration = positionOf(model, 'Data {');
  const directDataReferences = requestDataReferences.filter(
    location =>
      !(
        location.uri.toString() === modelUri.toString() &&
        location.range.contains(requestDataDeclaration)
      )
  );
  assert.strictEqual(
    directDataReferences.length,
    3,
    'Data must include its field, map value, and oneof member'
  );
  assert.ok(
    directDataReferences.every(location => location.uri.toString() === modelUri.toString())
  );
  assert.ok(
    directDataReferences.every(
      location => location.range.start.line < positionOf(model, 'message Reply').line
    )
  );

  const requestHover = await hover(model, 'Request {');
  assert.ok(requestHover.value.includes('Nested Messages:'));
  assert.ok(requestHover.value.includes('Nested Enums:'));
  assert.match(requestHover.value, /1 field/);
  assert.match(requestHover.value, /4 fields/);
  assert.match(requestHover.value, /1 (nested )?message/);
  assert.match(requestHover.value, /1 (nested )?enum/);
  assert.match(requestHover.value, /2 values/);
  assert.ok(!requestHover.value.includes('[unsafe](command:proto3.integrationUnsafe)'));
  assert.ok(!requestHover.value.includes('Find References'));
  assert.ok(!requestHover.value.includes('proto3.findTypeReferences'));
  assert.deepStrictEqual(
    requestHover.isTrusted,
    { enabledCommands: [definitionCommand] },
    'Hover trust must be restricted to its own navigation commands'
  );
  const requestLinks = links(requestHover);
  const dataLink = requestLinks.find(
    link =>
      link.command === definitionCommand && link.args[0].fullName === 'integration.Request.Data'
  );
  const choiceLink = requestLinks.find(
    link =>
      link.command === definitionCommand && link.args[0].fullName === 'integration.Request.Choice'
  );
  assert.ok(dataLink && choiceLink, 'Hover must expose nested type links');
  assert.strictEqual(dataLink.args[0].uri, modelUri.toString());

  await executeLink(choiceLink);
  assert.strictEqual(
    vscode.window.activeTextEditor?.document.getText(vscode.window.activeTextEditor.selection),
    'Choice'
  );
  await executeLink(dataLink);
  assert.strictEqual(
    vscode.window.activeTextEditor?.document.getText(vscode.window.activeTextEditor.selection),
    'Data'
  );

  const edit = new vscode.WorkspaceEdit();
  edit.insert(modelUri, new vscode.Position(0, 0), '// Unsaved leading lines.\n\n');
  edit.insert(
    modelUri,
    model.positionAt(model.getText().length),
    '\nmessage Unsaved { Request value = 1; }\n'
  );
  assert.ok(await vscode.workspace.applyEdit(edit));
  assert.ok(model.isDirty, 'The fixture must exercise unsaved document content');
  await executeLink(dataLink);
  const editor = vscode.window.activeTextEditor;
  assert.ok(editor);
  assert.strictEqual(editor.document.uri.toString(), modelUri.toString());
  assert.strictEqual(editor.document.getText(editor.selection), 'Data');
  assert.ok(
    editor.selection.start.isEqual(positionOf(model, 'Data {')),
    'Saved hover links must resolve current source positions'
  );
  const updatedReferences = await references(model, 'Request {');
  assert.strictEqual(
    updatedReferences.length,
    requestReferences.length + 1,
    'References must include unsaved fields'
  );

  const service = await vscode.workspace.openTextDocument(serviceUri);
  await vscode.window.showTextDocument(service);
  const importDefinitions = await vscode.commands.executeCommand<vscode.Location[]>(
    'vscode.executeDefinitionProvider',
    serviceUri,
    positionOf(service, 'model.proto')
  );
  assert.ok(importDefinitions?.length, 'Import navigation must resolve through bundled fast-glob');
  assert.strictEqual(importDefinitions[0].uri.toString(), modelUri.toString());
  const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
    'vscode.executeDocumentSymbolProvider',
    modelUri
  );
  const requestSymbol = symbols?.find(symbol => symbol.name === 'Request');
  assert.ok(requestSymbol, 'Bundled protobufjs tokenizer must provide message symbols');
  assert.ok(requestSymbol.children.some(symbol => symbol.name === 'Data'));
  assert.ok(requestSymbol.children.some(symbol => symbol.name === 'Choice'));
  assert.deepStrictEqual(
    referenceKeys(await references(service, 'Request')),
    referenceKeys(updatedReferences),
    'Querying the RPC occurrence must resolve the same message identity'
  );
  await assertDefinition(model, 'Request {', model, 'Request {');
  await assertDefinition(model, 'Data {', model, 'Data {');
  await assertNativeUsageDefinition(service, 'Request', model, 'Request {');
  await assertNativeUsageDefinition(service, 'Reply', model, 'Reply {');
  await assertNativeUsageDefinition(model, 'Data data = 1;', model, 'Data {');
  await assertNativeDeclarationReferences(model, 'Child {', 'Child child = 4;');
  await assertNativeDeclarationReferences(model, 'Data {');
  await vscode.commands.executeCommand('closeReferenceSearch');
  await assertNativeDeclarationReferences(model, 'Request {');
  await vscode.commands.executeCommand('closeReferenceSearch');
  await assertNativeDeclarationReferences(model, 'Envelope {');
  await assertUntitledSemanticProviders();
  await assertEditing(folder);
  const commands = await vscode.commands.getCommands(true);
  assert.ok(!commands.includes('proto3.findTypeReferences'));
  if (process.env.PROTO3_PACKAGED_TEST === '1') {
    const entry = require(path.join(extension.extensionPath, extension.packageJSON.main));
    assert.strictEqual(typeof entry.activate, 'function');
    assert.strictEqual(typeof entry.deactivate, 'function');
    await entry.deactivate();
    const resultPath = process.env.PROTO3_VSIX_RESULT;
    assert.ok(resultPath, 'The packaged test runner must request a result marker');
    await fs.writeFile(
      resultPath,
      JSON.stringify({
        success: true,
        extensionPath: extension.extensionPath,
        vscodeVersion: vscode.version,
      })
    );
  }
  console.log(
    'PROTO3_INTEGRATION_SUCCESS: native declaration references, usage definitions, nested hover links, and unsaved edits passed'
  );
}
