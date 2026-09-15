import * as assert from 'assert';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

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
