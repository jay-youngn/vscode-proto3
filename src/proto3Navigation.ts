import * as vscode from 'vscode';
import type { ProtoTypeIdentity } from './proto3TypeIndex';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';
import { OPEN_TYPE_DEFINITION } from './proto3HoverMarkdown';

function isTypeIdentity(value: unknown): value is ProtoTypeIdentity {
  if (!value || typeof value !== 'object') return false;
  const identity = value as Partial<ProtoTypeIdentity>;
  return (
    typeof identity.uri === 'string' &&
    /^(file|untitled|vscode-remote):/.test(identity.uri) &&
    typeof identity.fullName === 'string' &&
    /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(identity.fullName)
  );
}

export function registerTypeNavigation(workspace: Proto3TypeWorkspace): vscode.Disposable {
  return vscode.commands.registerCommand(OPEN_TYPE_DEFINITION, async (identity: unknown) => {
    if (!isTypeIdentity(identity)) return;
    const cancellation = new vscode.CancellationTokenSource();
    try {
      const location = await workspace.locate(identity, cancellation.token);
      if (!location) {
        vscode.window.setStatusBarMessage('Type definition is no longer available', 3000);
        return;
      }
      const document = await vscode.workspace.openTextDocument(location.uri);
      const editor = await vscode.window.showTextDocument(document, {
        selection: location.range,
      });
      editor.revealRange(location.range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    } finally {
      cancellation.dispose();
    }
  });
}
