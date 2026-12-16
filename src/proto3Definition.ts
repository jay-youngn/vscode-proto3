import * as vscode from 'vscode';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';
import { incompleteType, resolveImport } from './proto3Import';

export class Proto3DefinitionProvider implements vscode.DefinitionProvider {
  constructor(private readonly types: Proto3TypeWorkspace) {}
  async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ) {
    if (token.isCancellationRequested) return;
    const uri = await resolveImport(document, position, this.types, token);
    if (uri) return new vscode.Location(uri, new vscode.Position(0, 0));
    const parsed = this.types.getIndex(document);
    const type = parsed
      ? await this.types.resolveAt(document, position, token)
      : await incompleteType(document, position, this.types, token);
    if (!type || token.isCancellationRequested) return;
    if (!parsed && type.uri === document.uri.toString())
      return new vscode.Location(
        document.uri,
        new vscode.Range(document.positionAt(type.range.start), document.positionAt(type.range.end))
      );
    return this.types.locate(type, token);
  }
}
