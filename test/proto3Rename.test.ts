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
  test('rewrites custom option owners across imports without editing the extension field', () => {
    const declaration = parseProtoDocument(
      'options.proto',
      'syntax="proto3"; package demo; import "google/protobuf/descriptor.proto"; message Opts { extend google.protobuf.FileOptions { bool flag = 50001; } } option (Opts.flag) = true;'
    )!;
    const caller = parseProtoDocument(
      'caller.proto',
      'syntax="proto3"; package client; import "options.proto"; option (.demo.Opts.flag) = true;'
    )!;
    const edits = planRename(
      new Map([
        [declaration, [declaration]],
        [caller, [caller, declaration]],
      ]),
      { uri: declaration.uri, fullName: 'demo.Opts' },
      'Renamed'
    );
    assert.deepStrictEqual(
      edits.get(declaration)?.map(range => declaration.text.slice(range.start, range.end)),
      ['Opts', 'Opts']
    );
    assert.deepStrictEqual(
      edits.get(caller)?.map(range => caller.text.slice(range.start, range.end)),
      ['Opts']
    );
  });

  test('rewrites bound field types inside recursively nested proto2 groups', () => {
    const index = parseProtoDocument(
      'group.proto',
      'syntax="proto2"; message Old {} message Record { optional group Entry = 1 { repeated group Inner = 2 { required Old payload = 3; } } }'
    )!;
    const edits = planRename(
      new Map([[index, [index]]]),
      { uri: index.uri, fullName: 'Old' },
      'Renamed'
    );
    assert.deepStrictEqual(
      edits.get(index)?.map(range => index.text.slice(range.start, range.end)),
      ['Old', 'Old']
    );
  });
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

  test('refuses unresolved options that spell the target owner but not unrelated options', () => {
    const declaration = parseProtoDocument(
      'model.proto',
      'syntax="proto3"; package model; message Opts {}'
    )!;
    const target = { uri: declaration.uri, fullName: 'model.Opts' };
    const caller = (option: string) =>
      parseProtoDocument(
        'caller.proto',
        `syntax="proto3"; import "model.proto"; option (${option}) = true;`
      )!;
    const unrelated = caller('other.missing');
    assert.strictEqual(
      planRename(
        new Map([
          [declaration, [declaration]],
          [unrelated, [unrelated, declaration]],
        ]),
        target,
        'New'
      ).size,
      1
    );
    const unresolved = caller('model.Opts.missing');
    assert.throws(
      () =>
        planRename(
          new Map([
            [declaration, [declaration]],
            [unresolved, [unresolved, declaration]],
          ]),
          target,
          'New'
        ),
      /Unresolved reference model\.Opts\.missing in caller\.proto/
    );
  });

  test('does not touch a same-named owner bound to a different option extension', () => {
    const make = (pkg: string) =>
      parseProtoDocument(
        `${pkg}.proto`,
        `syntax="proto2"; package ${pkg}; import "google/protobuf/descriptor.proto";
message Opts { extend google.protobuf.FileOptions { optional bool flag = 50001; } }`
      )!;
    const target = make('model');
    const other = make('caller');
    const consumer = parseProtoDocument(
      'uses.proto',
      'syntax="proto2"; package caller; import "model.proto"; import "caller.proto"; option (Opts.flag)=true; option (.model.Opts.flag)=true;'
    )!;
    const visible = [consumer, target, other];
    const edits = planRename(
      new Map([
        [target, [target]],
        [consumer, visible],
      ]),
      { uri: target.uri, fullName: 'model.Opts' },
      'New'
    );
    assert.deepStrictEqual(
      edits.get(consumer)?.map(range => range.start),
      [consumer.text.lastIndexOf('Opts')]
    );
  });

  test('refuses a relevant unresolved field type inside a group', () => {
    const index = parseProtoDocument(
      'opaque.proto',
      'syntax="proto2"; message Old {} message Record { optional group Entry = 1 { optional broken.Old payload = 2; } }'
    )!;
    assert.throws(
      () => planRename(new Map([[index, [index]]]), { uri: index.uri, fullName: 'Old' }, 'New'),
      /Unresolved reference broken\.Old in opaque\.proto/
    );
  });

  test('binds aggregate extensions relative to the payload rather than a same-named caller owner', () => {
    const model = parseProtoDocument(
      'model.proto',
      `syntax="proto2"; package demo; import "google/protobuf/descriptor.proto";
message Bag { extensions 100 to max; }
message Opts { extend Bag { optional bool flag=100; } }
extend google.protobuf.FileOptions { optional Bag bag=50001; }`
    )!;
    const caller = parseProtoDocument(
      'caller.proto',
      `syntax="proto2"; package client; import "model.proto";
message Opts { extend demo.Bag { optional bool flag=101; } }
option (demo.bag) = { [Opts.flag]: true [client.Opts.flag]: false };`
    )!;
    const edits = planRename(
      new Map([
        [model, [model]],
        [caller, [caller, model]],
      ]),
      { uri: model.uri, fullName: 'demo.Opts' },
      'New'
    );
    assert.deepStrictEqual(
      edits.get(caller)?.map(range => range.start),
      [caller.text.indexOf('[Opts.flag]') + 1]
    );
  });

  test('renames extend targets and field types while preserving unrelated unresolved targets', async () => {
    const source = `syntax="proto2"; package api;
message Target { extensions 100 to max; }
message Payload {}`;
    const extension =
      'syntax="proto2"; package api; import "a.proto"; extend Missing { optional string label=100; optional Payload item=101; }';
    const files = new Map([
      ['a.proto', source],
      ['b.proto', extension],
    ]);
    const host: ProtoTypeWorkspaceHost = {
      openDocuments: () => [],
      readFile: async uri => files.get(uri),
      importCandidates: (_, name) => [name],
      findProtoFiles: async () => [...files.keys()],
      location: () => {
        throw new Error('unexpected');
      },
    };
    const workspace = new Proto3TypeWorkspace(host);
    try {
      const { callers } = await workspace.renameWorkspace(
        { uri: 'a.proto', fullName: 'api.Payload' },
        token
      );
      const edits = planRename(callers, { uri: 'a.proto', fullName: 'api.Payload' }, 'Data');
      const rewritten = new Map<string, string>();
      for (const [index, ranges] of edits) {
        let text = index.text;
        for (const range of ranges)
          text = text.slice(0, range.start) + 'Data' + text.slice(range.end);
        rewritten.set(index.uri, text);
      }
      assert.strictEqual(rewritten.get('a.proto'), source.replace('Payload', 'Data'));
      assert.strictEqual(rewritten.get('b.proto'), extension.replace('Payload', 'Data'));
      assert.ok(rewritten.get('b.proto')?.includes('extend Missing'));
    } finally {
      workspace.dispose();
    }
  });

  test('renames proto2 extended declarations and refuses unresolved target-related extensions', async () => {
    const source = `syntax="proto2"; package api;
message Target { extensions 100 to max; }
message Payload {}`;
    const extension =
      'syntax="proto2"; package api; import "a.proto"; extend Target { optional string label=100; optional Payload item=101; }';
    const files = new Map([
      ['a.proto', source],
      ['b.proto', extension],
    ]);
    const host: ProtoTypeWorkspaceHost = {
      openDocuments: () => [],
      readFile: async uri => files.get(uri),
      importCandidates: (_, name) => [name],
      findProtoFiles: async () => [...files.keys()],
      location: () => {
        throw new Error('unexpected');
      },
    };
    const workspace = new Proto3TypeWorkspace(host);
    try {
      const identity = { uri: 'a.proto', fullName: 'api.Target' };
      const { callers } = await workspace.renameWorkspace(identity, token);
      const edits = planRename(callers, identity, 'Container');
      const callerIndex = [...callers.keys()].find(index => index.uri === 'b.proto');
      assert.ok(callerIndex);
      assert.deepStrictEqual(
        edits.get(callerIndex)?.map(range => callerIndex.text.slice(range.start, range.end)),
        ['Target']
      );
      files.set(
        'b.proto',
        'syntax="proto2"; package api; import "a.proto"; extend Missing { optional string label=100; optional other.Payload item=101; }'
      );
      const stale = await workspace.renameWorkspace(
        { uri: 'a.proto', fullName: 'api.Payload' },
        token
      );
      assert.throws(
        () => planRename(stale.callers, { uri: 'a.proto', fullName: 'api.Payload' }, 'Data'),
        /Unresolved reference/
      );
      files.set(
        'b.proto',
        'syntax="proto2"; package api; import "a.proto"; extend Target { optional group Entry=100 { optional Payload item=1; } }'
      );
      await assert.rejects(
        workspace.renameWorkspace({ uri: 'a.proto', fullName: 'api.Payload' }, token),
        /Cannot check all references.*b\.proto/
      );
    } finally {
      workspace.dispose();
    }
  });
});
