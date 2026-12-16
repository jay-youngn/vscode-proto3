import * as vscode from 'vscode';
import { Proto3Primitive } from './proto3Primitive';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';
import { escapeMarkdown, HOVER_COMMANDS, renderTypeHover } from './proto3HoverMarkdown';
import { incompleteType, resolveImport } from './proto3Import';

export class Proto3HoverProvider implements vscode.HoverProvider {
  constructor(private readonly types: Proto3TypeWorkspace) {}
  async provideHover(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ) {
    if (token.isCancellationRequested) return;
    const uri = await resolveImport(document, position, this.types, token);
    if (uri) {
      const index = await this.types.getFileIndex(uri.toString(), token);
      const md = new vscode.MarkdownString();
      md.appendText(uri.fsPath);
      if (index) {
        const messages = index.types.filter(t => t.kind === 'message').length;
        md.appendText(
          '\nPackage ' +
            (index.packageName || '(none)') +
            '\n' +
            messages +
            ' message(s), ' +
            (index.types.length - messages) +
            ' enum(s), ' +
            (index.serviceCount ?? 0) +
            ' service(s)'
        );
      }
      return new vscode.Hover(md);
    }
    const range = document.getWordRangeAtPosition(position, /[\w.]+/);
    if (!range) return;
    const word = document.getText(range);
    const index = this.types.getIndex(document);
    const type = index
      ? await this.types.resolveAt(document, position, token)
      : await incompleteType(document, position, this.types, token);
    if (token.isCancellationRequested) return;
    if (type) {
      const md = new vscode.MarkdownString(renderTypeHover(type));
      md.isTrusted = { enabledCommands: HOVER_COMMANDS };
      return new vscode.Hover(md, range);
    }
    if (Proto3Primitive.isTypePrimitive(word)) return this.getPrimitiveTypeHover(word);
    const offset = document.offsetAt(position);
    for (const declaration of index?.types ?? []) {
      const member = declaration.values.find(
        v => v.range && offset >= v.range.start && offset < v.range.end
      );
      if (member) {
        const md = new vscode.MarkdownString(
          '`' + member.name + '` = ' + member.number + '\n\nEnum `' + declaration.name + '`'
        );
        if (member.comment) md.appendMarkdown('\n\n' + escapeMarkdown(member.comment));
        return new vscode.Hover(md, range);
      }
    }
  }
  private getPrimitiveTypeHover(type: string): vscode.Hover {
    const primitiveDocs: { [key: string]: string } = {
      double: '64-bit floating point number',
      float: '32-bit floating point number',
      int32: '32-bit signed integer',
      int64: '64-bit signed integer',
      uint32: '32-bit unsigned integer',
      uint64: '64-bit unsigned integer',
      sint32: '32-bit signed integer (ZigZag encoding)',
      sint64: '64-bit signed integer (ZigZag encoding)',
      fixed32: '32-bit unsigned integer (fixed-length)',
      fixed64: '64-bit unsigned integer (fixed-length)',
      sfixed32: '32-bit signed integer (fixed-length)',
      sfixed64: '64-bit signed integer (fixed-length)',
      bool: 'Boolean value (true/false)',
      string: 'UTF-8 encoded string',
      bytes: 'Arbitrary byte sequence',
    };

    const doc = primitiveDocs[type] || 'Protocol buffer primitive type';
    const md = new vscode.MarkdownString();
    md.appendMarkdown(`**${type}** - ${doc}`);

    return new vscode.Hover(md);
  }
}
