import type * as vscode from 'vscode';
import * as path from 'path';
import { expandVariables, splitOptions } from './proto3PathResolver';

export interface ProtoProject {
  folder?: vscode.WorkspaceFolder;
  cwd: string;
  executable: string;
  includes: string[];
  options: string[];
  compileAllPath: string;
  useAbsolutePath: boolean;
  compileOnSave: boolean;
  validateOnSave: boolean;
  buildTask: string;
  renumberOnSave: boolean;
}

export function getProject(uri: vscode.Uri, api: typeof vscode = require('vscode')): ProtoProject {
  const ws = api.workspace;
  const folder =
    ws.getWorkspaceFolder(uri) ??
    (uri.scheme === 'untitled' ? ws.workspaceFolders?.[0] : undefined);
  const cwd = folder?.uri.fsPath || path.dirname(uri.fsPath);
  const config = ws.getConfiguration('protoc', folder?.uri ?? null);
  const resolve = (s: string) =>
    expandVariables(
      s,
      cwd,
      name => ws.workspaceFolders?.find(f => f.name === name)?.uri.fsPath,
      key => ws.getConfiguration(undefined, folder?.uri ?? null).get(key)
    );
  const effective = config.get<string[]>('options', []);
  const { includes, options } = splitOptions(effective.map(resolve), cwd);
  // VS Code overlays arrays. Only include roots accumulate across configuration layers.
  const levels = config.inspect?.<string[]>('options');
  const extra = levels
    ? [levels.workspaceFolderValue, levels.workspaceValue, levels.globalValue]
    : [ws.getConfiguration('protoc', null).get<string[]>('options', [])];
  for (const args of extra) {
    if (args) includes.push(...splitOptions(args.map(resolve), cwd).includes);
  }
  return {
    folder,
    cwd,
    includes: includes.length ? [...new Set(includes)] : [cwd],
    options,
    executable: resolve(config.get<string>('path', 'protoc')) || 'protoc',
    compileAllPath: path.resolve(cwd, resolve(config.get<string>('compile_all_path', ''))),
    useAbsolutePath: config.get('use_absolute_path', false),
    compileOnSave: config.get('compile_on_save', false),
    validateOnSave: config.get('validate_on_save', true),
    buildTask: config.get<string>('build_task', '').trim(),
    renumberOnSave: config.get('renumber_on_save', false),
  };
}

export function importCandidates(
  source: vscode.Uri,
  imported: string,
  api: typeof vscode = require('vscode')
): vscode.Uri[] {
  const { folder, includes, cwd } = getProject(source, api);
  const base = source.scheme === 'untitled' ? (folder?.uri ?? api.Uri.file(cwd)) : source;
  return includes.map(root => {
    const file = path.resolve(root, imported);
    return base.scheme === 'file'
      ? api.Uri.file(file)
      : base.with({ path: file.replace(/\\/g, '/'), query: '', fragment: '' });
  });
}
