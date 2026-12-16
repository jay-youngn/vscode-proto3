import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { getProject, ProtoProject } from './proto3Configuration';
import { executeBuildTask } from './proto3BuildTask';

export interface ProtocResult {
  error: Error | null;
  stdout: string;
  stderr: string;
}

/** Execute directly so paths and option values never pass through a shell. */
export function runProtoc(project: ProtoProject, args: string[]): Promise<ProtocResult> {
  return new Promise(resolve => {
    cp.execFile(
      project.executable,
      args,
      { cwd: project.cwd, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 },
      (error, stdout, stderr) => resolve({ error, stdout, stderr })
    );
  });
}

export function protocFailure(result: ProtocResult): string {
  return result.stderr.trim() || result.stdout.trim() || result.error?.message || 'protoc failed.';
}

export function includeArguments(project: ProtoProject): string[] {
  return project.includes.map(include => `-I${path.resolve(project.cwd, include)}`);
}

/** Positional proto inputs must not make a document compilation compile other files. */
export function compilerOptions(options: string[]): string[] {
  const result: string[] = [];
  let expectsValue = false;
  for (const option of options) {
    if (expectsValue) {
      result.push(option);
      expectsValue = false;
    } else if (option.startsWith('-')) {
      result.push(option);
      expectsValue =
        !option.includes('=') &&
        /^(?:--[\w-]+_(?:out|opt)|--plugin|--descriptor_set_in|--error_format|--direct_dependencies|--direct_dependencies_violation_msg|-o)$/.test(
          option
        );
    }
  }
  return result;
}

function trusted(): boolean {
  if (vscode.workspace.isTrusted !== false) return true;
  void vscode.window.showErrorMessage('Trust this workspace before running protoc.');
  return false;
}

export async function compileDocument(document: vscode.TextDocument): Promise<void> {
  if (document.isUntitled || document.isClosed || document.languageId !== 'proto3') return;
  if (!trusted()) return;
  try {
    const project = getProject(document.uri);
    const result = await runProtoc(project, [
      ...includeArguments(project),
      ...compilerOptions(project.options),
      path.resolve(document.fileName),
    ]);
    if (result.error) void vscode.window.showErrorMessage(protocFailure(result));
  } catch (error) {
    void vscode.window.showErrorMessage(`Unable to compile proto. ${String(error)}`);
  }
}

async function findProtos(directory: string): Promise<string[]> {
  const entries = await fs.promises.readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await findProtos(file)));
    else if (entry.isFile() && entry.name.endsWith('.proto')) files.push(file);
  }
  return files;
}

export async function compileAll(uri: vscode.Uri): Promise<void> {
  try {
    const project = getProject(uri);
    if (project.buildTask.trim()) {
      await executeBuildTask(project);
      return;
    }
    if (!trusted()) return;
    const files = await findProtos(project.compileAllPath);
    // protoc compares include roots and input names as literal prefixes.
    const roots = project.useAbsolutePath
      ? includeArguments(project)
      : project.includes.map(root => '-I' + (path.relative(project.cwd, root) || '.'));
    const args = [...roots, ...compilerOptions(project.options)];
    const failures: string[] = [];
    let next = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, files.length) }, async () => {
        while (next < files.length) {
          const file = files[next++];
          // Relative inputs remain relative to protoc's cwd, including custom source roots.
          const input = project.useAbsolutePath ? file : path.relative(project.cwd, file);
          try {
            const result = await runProtoc(project, [...args, input]);
            if (result.error) failures.push(`${file}\n${protocFailure(result)}`);
          } catch (error) {
            failures.push(`${file}\n${String(error)}`);
          }
        }
      })
    );
    if (failures.length) {
      void vscode.window.showErrorMessage(
        `Failed to compile ${failures.length} of ${files.length} proto files.\n${failures.join('\n\n')}`
      );
    }
  } catch (error) {
    void vscode.window.showErrorMessage(`Unable to compile proto project. ${String(error)}`);
  }
}
