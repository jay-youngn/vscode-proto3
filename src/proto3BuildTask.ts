import * as vscode from 'vscode';
import { ProtoProject } from './proto3Configuration';

/** Only the explicit compile-all command delegates to a configured task. */
export async function executeBuildTask(project: ProtoProject): Promise<void> {
  const name = project.buildTask.trim();
  if (vscode.workspace.isTrusted === false) {
    void vscode.window.showErrorMessage(
      `Trust this workspace before running build task "${name}".`
    );
    return;
  }
  try {
    const matches = (await vscode.tasks.fetchTasks()).filter(task => task.name === name);
    const local = project.folder
      ? matches.filter(
          task =>
            typeof task.scope === 'object' &&
            task.scope.uri.toString() === project.folder!.uri.toString()
        )
      : [];
    const candidates = local.length
      ? local
      : matches.filter(task => task.scope === vscode.TaskScope.Workspace);
    if (candidates.length !== 1) {
      void vscode.window.showErrorMessage(
        candidates.length
          ? `Build task "${name}" is ambiguous in this project. Give it a unique name.`
          : `Build task "${name}" was not found in this project or workspace.`
      );
      return;
    }
    await vscode.tasks.executeTask(candidates[0]);
  } catch (error) {
    void vscode.window.showErrorMessage(`Unable to run build task "${name}". ${String(error)}`);
  }
}
