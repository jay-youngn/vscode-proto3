import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as path from 'path';
import { getProject } from './proto3Configuration';

export const formatter: vscode.DocumentFormattingEditProvider = {
  async provideDocumentFormattingEdits(document, _options, token): Promise<vscode.TextEdit[]> {
    if (token.isCancellationRequested || vscode.workspace.isTrusted === false) return [];
    const version = document.version;
    const input = document.getText();
    const configuration = vscode.workspace.getConfiguration('clang-format', document.uri);
    const executable =
      configuration.get<string>('executable', 'clang-format').trim() || 'clang-format';
    const style = configuration.get<string>('style', 'file').trim();
    const project = getProject(document.uri);
    const args = [
      `--assume-filename=${document.isUntitled ? path.join(project.cwd, 'untitled.proto') : document.fileName}`,
    ];
    if (style) args.push(`-style=${style}`);
    const cwd = document.isUntitled ? project.cwd : path.dirname(document.fileName);
    try {
      const output = await new Promise<string>((resolve, reject) => {
        const child = cp.execFile(
          executable,
          args,
          { cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
          (error, stdout, stderr) => {
            if (error) reject(new Error(stderr.trim() || error.message));
            else resolve(stdout);
          }
        );
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(input);
      });
      if (token.isCancellationRequested || document.isClosed || document.version !== version)
        return [];
      if (output === input) return [];
      return [
        vscode.TextEdit.replace(
          new vscode.Range(document.positionAt(0), document.positionAt(input.length)),
          output
        ),
      ];
    } catch (error) {
      if (!token.isCancellationRequested) {
        void vscode.window.showErrorMessage(`Unable to format proto. ${String(error)}`);
      }
      return [];
    }
  },
};
