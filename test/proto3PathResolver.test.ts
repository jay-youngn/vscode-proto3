import * as assert from 'assert';
import * as path from 'path';
import type * as vscode from 'vscode';
import { getProject } from '../src/proto3Configuration';
import { expandVariables, splitOptions } from '../src/proto3PathResolver';

suite('Project settings', () => {
  test('keeps split non-include options and ordered includes', () => {
    const cwd = path.resolve('root');
    assert.deepStrictEqual(
      splitOptions(
        [
          '-I',
          'a',
          '--proto_path',
          'b',
          '-Ia',
          '--proto_path=c',
          '--go_out',
          'out',
          '--go_opt',
          'paths=source_relative',
        ],
        cwd
      ),
      {
        includes: ['a', 'b', 'c'].map(d => path.join(cwd, d)),
        options: ['--go_out', 'out', '--go_opt', 'paths=source_relative'],
      }
    );
  });
  test('resolves scoped variables, environment and cycles', () => {
    const expand = (text: string) =>
      expandVariables(
        text,
        '/main',
        x => (x === 'api' ? '/api' : undefined),
        k => (k === 'path' ? '${workspaceRoot}/proto' : '${config:loop}')
      );
    assert.strictEqual(
      expand('${workspaceFolder}/${workspaceFolder:api} ${config.path} ${config:loop}'),
      '/main//api /main/proto ${config:loop}'
    );
    assert.strictEqual(expand('${env.PATH}'), expand('${env:PATH}'));
  });
  test('merges only search roots across settings layers', () => {
    const folder = { uri: { fsPath: path.resolve('workspace') } };
    const options = ['-Ilocal', '--java_out=local'];
    const api = {
      workspace: {
        getWorkspaceFolder: () => folder,
        getConfiguration: () => ({
          get: (key: string, fallback: unknown) => (key === 'options' ? options : fallback),
          inspect: () => ({
            workspaceFolderValue: options,
            workspaceValue: ['-Ishared', '--java_out=other'],
            globalValue: ['-Ishared', '-Iglobal'],
          }),
        }),
      },
    } as unknown as typeof vscode;
    const project = getProject(folder.uri as vscode.Uri, api);
    assert.deepStrictEqual(
      project.includes,
      ['local', 'shared', 'global'].map(d => path.resolve('workspace', d))
    );
    assert.deepStrictEqual(project.options, ['--java_out=local']);
    assert.ok(!project.renumberOnSave && !project.compileOnSave && project.validateOnSave);
  });
});
