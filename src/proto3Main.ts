'use strict';

import { formatter } from './proto3Formatter';

import vscode = require('vscode');

import { Proto3CompletionItemProvider } from './proto3Suggest';
import { Proto3LanguageDiagnosticProvider } from './proto3Diagnostic';
import { compileAll, compileDocument } from './proto3Compiler';
import { PROTO3_MODE, PROTO3_SEMANTIC_MODE } from './proto3Mode';
import { Proto3DefinitionProvider } from './proto3Definition';
import { getProject } from './proto3Configuration';
import { Proto3DocumentSymbolProvider } from './proto3SymbolProvider';
import { Proto3RenameProvider } from './proto3Rename';
import { Proto3RenumberCommand } from './proto3Renumber';
import { Proto3HoverProvider } from './proto3Hover';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';
import { Proto3ReferenceProvider } from './proto3Reference';
import { registerTypeNavigation } from './proto3Navigation';

export function activate(ctx: vscode.ExtensionContext): void {
  const typeWorkspace = new Proto3TypeWorkspace();
  const completion = new Proto3CompletionItemProvider(typeWorkspace);
  ctx.subscriptions.push(typeWorkspace, completion, registerTypeNavigation(typeWorkspace));
  ctx.subscriptions.push(
    vscode.languages.registerCompletionItemProvider(
      PROTO3_SEMANTIC_MODE,
      completion,
      '.',
      '"',
      "'",
      '/'
    )
  );
  ctx.subscriptions.push(
    vscode.languages.registerDefinitionProvider(
      PROTO3_SEMANTIC_MODE,
      new Proto3DefinitionProvider(typeWorkspace)
    )
  );
  ctx.subscriptions.push(
    vscode.languages.registerHoverProvider(
      PROTO3_SEMANTIC_MODE,
      new Proto3HoverProvider(typeWorkspace)
    )
  );
  ctx.subscriptions.push(
    vscode.languages.registerReferenceProvider(
      PROTO3_SEMANTIC_MODE,
      new Proto3ReferenceProvider(typeWorkspace)
    )
  );
  ctx.subscriptions.push(
    vscode.languages.registerRenameProvider(PROTO3_MODE, new Proto3RenameProvider(typeWorkspace))
  );

  const diagnosticProvider = new Proto3LanguageDiagnosticProvider();

  ctx.subscriptions.push(
    diagnosticProvider,
    vscode.languages.registerDocumentSymbolProvider('proto3', new Proto3DocumentSymbolProvider()),
    vscode.languages.registerDocumentFormattingEditProvider('proto3', formatter),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('protoc')) diagnosticProvider.clear();
    })
  );

  ctx.subscriptions.push(
    vscode.workspace.onWillSaveTextDocument(event => {
      if (event.document.languageId !== 'proto3') {
        return;
      }

      if (!getProject(event.document.uri).renumberOnSave) {
        return;
      }

      const edits = Proto3RenumberCommand.getDocumentTextEdits(event.document);
      if (edits.length === 0) {
        return;
      }

      event.waitUntil(Promise.resolve(edits));
    })
  );

  ctx.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument(async doc => {
      if (doc.languageId !== 'proto3' || doc.uri.scheme !== 'file') return;
      const project = getProject(doc.uri);
      await Promise.all([
        project.validateOnSave && diagnosticProvider.validate(doc),
        project.compileOnSave && compileDocument(doc),
      ]);
    }),
    vscode.commands.registerCommand('proto3.compile.one', () => {
      const doc = vscode.window.activeTextEditor?.document;
      if (doc?.languageId === 'proto3') return compileDocument(doc);
      return vscode.window.showWarningMessage('Open a Proto file to compile.');
    }),
    vscode.commands.registerCommand('proto3.compile.all', async () => {
      const current = vscode.window.activeTextEditor?.document.uri;
      const folders = vscode.workspace.workspaceFolders;
      const folder =
        (current && vscode.workspace.getWorkspaceFolder(current)) ??
        (folders?.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick());
      if (folder) await compileAll(folder.uri);
    }),
    vscode.commands.registerCommand('proto3.renumber.scope', () => Proto3RenumberCommand.run())
  );

  if (PROTO3_MODE.language) {
    ctx.subscriptions.push(
      vscode.languages.setLanguageConfiguration(PROTO3_MODE.language, {
        indentationRules: {
          // ^(.*\*/)?\s*\}.*$
          decreaseIndentPattern: /^(.*\*\/)?\s*\}.*$/,
          // ^.*\{[^}'']*$
          increaseIndentPattern: /^.*\{[^}'']*$/,
        },
        wordPattern:
          /(-?\d*\.\d\w*)|([^\`\~\!\@\#\%\^\&\*\(\)\-\=\+\[\{\]\}\\\|\;\:\'\"\,\.\<\>\/\?\s]+)(\.proto){0,1}/g,
        comments: {
          lineComment: '//',
          blockComment: ['/*', '*/'],
        },
        brackets: [
          ['{', '}'],
          ['[', ']'],
          ['(', ')'],
          ['<', '>'],
        ],
      })
    );
  }
}

export function deactivate() {
  //
}
