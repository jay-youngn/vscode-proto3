import type * as vscode from 'vscode';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';

export class Proto3ReferenceProvider implements vscode.ReferenceProvider {
  constructor(private readonly workspace: Proto3TypeWorkspace) {}

  public async provideReferences(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.ReferenceContext,
    token: vscode.CancellationToken
  ): Promise<vscode.Location[]> {
    const identity = await this.workspace.resolveAt(document, position, token);
    return identity
      ? this.workspace.findReferences(identity, context.includeDeclaration, token)
      : [];
  }
}
