import * as vscode from 'vscode';
import type { ProtoTypeIdentity } from './proto3TypeIndex';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';
import { FIND_TYPE_REFERENCES, OPEN_TYPE_DEFINITION } from './proto3HoverMarkdown';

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
  return vscode.Disposable.from(
    vscode.commands.registerCommand(OPEN_TYPE_DEFINITION, async (identity: unknown) => {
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
    }),
    vscode.commands.registerCommand(FIND_TYPE_REFERENCES, async (identity: unknown) => {
      if (!isTypeIdentity(identity)) return;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Finding Proto references',
          cancellable: true,
        },
        async (_progress, token) => {
          const locations = await workspace.findReferences(identity, false, token);
          if (token.isCancellationRequested) return;
          // Resolve again after the search, so the anchor follows any intervening edits.
          const anchor = await workspace.locate(identity, token);
          if (token.isCancellationRequested) return;
          if (!anchor) {
            vscode.window.setStatusBarMessage('Type definition is no longer available', 3000);
            return;
          }
          const document = await vscode.workspace.openTextDocument(anchor.uri);
          await vscode.window.showTextDocument(document, { selection: anchor.range });
          await vscode.commands.executeCommand(
            'editor.action.showReferences',
            anchor.uri,
            anchor.range.start,
            locations
          );
        }
      );
    })
  );
}
