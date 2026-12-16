import * as assert from 'assert';
import type * as vscode from 'vscode';
import { parseProtoDocument, ProtoDocumentIndex } from '../src/proto3TypeIndex';
import { Proto3TypeWorkspace, ProtoTypeWorkspaceHost } from '../src/proto3TypeWorkspace';
import { planRename, renameTarget } from '../src/proto3Rename';

const token = { isCancellationRequested: false } as vscode.CancellationToken;
const model = 'syntax="proto3";package a; message User { message Inner {} Inner item=1; }';
const caller =
  'syntax="proto3";package b; import "a.proto"; message User {} message Box { .a.User other=1; User own=2; map<string, a.User.Inner> meta=3; } service Api {rpc Get(stream a.User) returns (.a.User);} // User';
const target = { uri: 'a.proto', fullName: 'a.User' };
function fixture(open: boolean) {
  const files = new Map([
    ['a.proto', model],
    ['b.proto', caller],
  ]);
  const host: ProtoTypeWorkspaceHost = {
    openDocuments: () => (open ? [{ uri: 'b.proto', text: caller }] : []),
    readFile: async uri => files.get(uri),
    importCandidates: (_, name) => [name],
    findProtoFiles: async () => [...files.keys()],
    location: () => {
      throw new Error('unexpected');
    },
  };
  return { files, workspace: new Proto3TypeWorkspace(host) };
}

suite('Semantic rename', () => {
  for (const opened of [false, true])
    test('rewrites only bound tokens with caller open=' + opened, async () => {
      const { workspace } = fixture(opened);
      const { callers, checkCurrent } = await workspace.renameWorkspace(target, token);
      const edits = planRename(callers, target, 'Person');
      const files = new Map<string, string>();
      for (const [doc, ranges] of edits) {
        let text = doc.text;
        for (const range of ranges)
          text = text.slice(0, range.start) + 'Person' + text.slice(range.end);
        files.set(doc.uri, text);
      }
      assert.strictEqual(files.get('a.proto'), model.replace('User', 'Person'));
      assert.strictEqual(files.get('b.proto'), caller.replace(/a\.User/g, 'a.Person'));
      await checkCurrent();
    });
  test('uses the selected segment, not the package or field', () => {
    const index = parseProtoDocument('b.proto', caller)!;
    const docs = [index, parseProtoDocument('a.proto', model)!];
    for (const [word, expected] of [
      ['User.Inner', 'a.User'],
      ['Inner', 'a.User.Inner'],
      ['a.User.Inner', undefined],
      ['other', undefined],
    ] as const) {
      assert.strictEqual(renameTarget(index, docs, caller.indexOf(word))?.type.fullName, expected);
    }
  });
  test('rejects invalid identifiers, conflicting types and shadowing', () => {
    const input = parseProtoDocument(
      'model',
      'syntax="proto3"; message A{} message B{} message Box {message Foo {} A field=1;}'
    )!;
    const docs = new Map<ProtoDocumentIndex, ProtoDocumentIndex[]>([[input, [input]]]);
    for (const name of ['123', 'X.Y', 'B', 'Foo', 'string'])
      assert.throws(() => planRename(docs, input.types[0], name));
  });
  test('does not return partial edits for broken callers or concurrent changes', async () => {
    const { workspace, files } = fixture(false);
    const { checkCurrent } = await workspace.renameWorkspace(target, token);
    files.set('b.proto', caller + '\nmessage Partial {');
    await assert.rejects(checkCurrent);
    await assert.rejects(workspace.renameWorkspace(target, token));
  });
  test('refuses declarations outside the searched workspace', async () => {
    const { workspace } = fixture(false);
    await assert.rejects(workspace.renameWorkspace({ ...target, uri: 'external.proto' }, token));
  });
});
