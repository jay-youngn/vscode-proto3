import * as assert from 'assert';
import {
  ProtoDocumentIndex,
  ProtoTypeUsage,
  findTypeAtOffset,
  parseProtoDocument,
  resolveTypeUsage,
} from '../src/proto3TypeIndex';

function document(text: string, uri = 'file:///workspace/main.proto'): ProtoDocumentIndex {
  const parsed = parseProtoDocument(uri, text);
  assert.ok(parsed, 'expected a valid document index');
  return parsed;
}

function usage(index: ProtoDocumentIndex, owner: string): ProtoTypeUsage {
  const found = index.usages.find(candidate => candidate.owner === owner);
  assert.ok(found, `expected a usage owned by ${owner}`);
  return found;
}

suite('Proto3TypeIndex', () => {
  test('preserves nested structure, comments, field case and direct field counts', () => {
    const index = document(`syntax = "proto3";
package example;
// Reply documentation
message Reply {
  // Actual payload
  message Data {
    // Kept snake case
    string display_name = 1;
    optional int32 selected = 2;
    oneof chosen { string first = 3; int32 second = 4; }
    map<string, string> labels = 5;
    message Child { string nested_field = 1; }
  }
  enum State {
    // No selection
    UNKNOWN = 0;
    SELECTED = 1;
  }
  repeated Data data = 1;
}`);
    const reply = index.types[0];
    assert.strictEqual(reply.fullName, 'example.Reply');
    assert.strictEqual(reply.comment, 'Reply documentation');
    assert.deepStrictEqual(
      reply.nestedTypes.map(type => type.fullName),
      ['example.Reply.Data', 'example.Reply.State']
    );
    const data = reply.nestedTypes[0];
    assert.strictEqual(data.comment, 'Actual payload');
    assert.strictEqual(data.fields.length, 5);
    assert.strictEqual(data.fields[0].name, 'display_name');
    assert.strictEqual(data.fields[0].comment, 'Kept snake case');
    assert.strictEqual(data.fields[0].label, undefined);
    assert.strictEqual(data.fields[1].label, 'optional');
    assert.strictEqual(data.fields[4].type, 'map<string, string>');
    assert.strictEqual(reply.fields[0].label, 'repeated');
    assert.deepStrictEqual(
      reply.nestedTypes[1].values.map(({ name, number, comment }) => ({ name, number, comment })),
      [
        { name: 'UNKNOWN', number: 0, comment: 'No selection' },
        { name: 'SELECTED', number: 1, comment: undefined },
      ]
    );
    assert.strictEqual(index.types.length, 4);
    for (const type of index.types) {
      assert.strictEqual(index.text.slice(type.range.start, type.range.end), type.name);
    }
  });

  test('records normal, public and weak imports without commented or option text', () => {
    const index = document(`syntax = 'proto3';
import "normal.proto";
import public 'shared/types.proto';
import weak "optional.proto";
// import "comment.proto";
/* import public "block.proto"; */
option java_package = "import weak fake.proto";
message Value {}`);
    for (const item of index.imports)
      assert.strictEqual(index.text.slice(item.range!.start + 1, item.range!.end - 1), item.path);
    assert.deepStrictEqual(
      index.imports.map(({ path, kind }) => ({ path, kind })),
      [
        { path: 'normal.proto', kind: 'normal' },
        { path: 'shared/types.proto', kind: 'public' },
        { path: 'optional.proto', kind: 'weak' },
      ]
    );
  });

  test('records field, map value and oneof references without primitive uses', () => {
    const index = document(`syntax = "proto3";
package example;
message Value {}
message Container {
  Value ordinary = 1;
  repeated Value multiple = 2;
  optional Value selected = 3;
  map<string, Value> mapped = 4;
  oneof choice { Value chosen = 5; bytes raw = 6; }
  bytes buffer = 7;
  string text = 8;
}`);
    assert.deepStrictEqual(
      index.usages.map(reference => [reference.kind, reference.scope, reference.owner]),
      ['ordinary', 'multiple', 'selected', 'mapped', 'chosen'].map(name => [
        'field',
        'example.Container',
        `example.Container.${name}`,
      ])
    );
    for (const reference of index.usages) {
      assert.strictEqual(index.text.slice(reference.range.start, reference.range.end), 'Value');
      assert.strictEqual(resolveTypeUsage(index, reference, [index])?.fullName, 'example.Value');
    }
  });

  test('records both RPC positions with streaming, multiline signatures and option bodies', () => {
    const index = document(`syntax = "proto3";
package example;
message Value {}
message custom {}
service Api {
  rpc First (
    stream .example.Value
  ) returns (
    stream Value
  ) {
    option (custom.routing) = { text: "rpc Fake(Value) returns (Value); }" };
  }
  rpc Second(Value) returns(Value);
}`);
    const [option] = index.usages.filter(reference => reference.kind === 'option');
    assert.strictEqual(option.extensionName, 'custom.routing');
    assert.strictEqual(resolveTypeUsage(index, option, [index]), undefined);
    const rpc = index.usages.filter(reference => reference.kind !== 'option');
    assert.deepStrictEqual(
      rpc.map(reference => [reference.owner, reference.kind, reference.typeName]),
      [
        ['example.Api.First', 'request', '.example.Value'],
        ['example.Api.First', 'response', 'Value'],
        ['example.Api.Second', 'request', 'Value'],
        ['example.Api.Second', 'response', 'Value'],
      ]
    );
    for (const reference of rpc) {
      assert.strictEqual(
        index.text.slice(reference.range.start, reference.range.end),
        reference.typeName
      );
      assert.strictEqual(resolveTypeUsage(index, reference, [index])?.fullName, 'example.Value');
    }
  });

  test('does not index comments, strings or identifiers in aggregate options', () => {
    const index = document(`syntax = "proto3";
/* message Fake { Fake value = 1; } */
message Value {}
message custom {}
message Container {
  option (custom.data) = {
    message: "message Fake {}"
    text: "\\\" Value fake = 9; \\\\ }"
  };
  // Value fake = 8;
  Value real = 1 [deprecated = true];
  string Value = 2;
}`);
    assert.deepStrictEqual(
      index.types.map(type => type.name),
      ['Value', 'custom', 'Container']
    );
    assert.deepStrictEqual(
      index.usages.map(reference => [reference.kind, reference.owner, reference.extensionName]),
      [
        ['option', 'Container', 'custom.data'],
        ['field', 'Container.real', undefined],
      ]
    );
    assert.strictEqual(resolveTypeUsage(index, index.usages[0], [index]), undefined);
    assert.strictEqual(findTypeAtOffset(index, index.text.indexOf('Fake'), [index]), undefined);
    assert.strictEqual(
      findTypeAtOffset(index, index.text.indexOf('Value fake = 8'), [index]),
      undefined
    );
  });

  test('uses UTF-16 offsets across CRLF, emoji comments and repeated same-line names', () => {
    const index = document(
      'syntax="proto3";\r\n// 中文 😀\r\nmessage Value {} service Api { rpc Get(Value) returns(Value); }'
    );
    const [request, response] = index.usages;
    assert.strictEqual(
      request.range.start,
      index.text.indexOf('Value)', index.text.indexOf('rpc'))
    );
    assert.strictEqual(response.range.start, index.text.lastIndexOf('Value)'));
    assert.notDeepStrictEqual(request.range, response.range);
    assert.strictEqual(index.types[0].range.start, index.text.indexOf('Value'));
  });

  test('distinguishes sibling nested types that have the same name', () => {
    const index = document(`syntax = "proto3";
package example;
message A { message Data {} Data value = 1; }
message B { message Data {} Data value = 1; }
message Container { A.Data a = 1; B.Data b = 2; }`);
    for (const [owner, target] of [
      ['example.A.value', 'example.A.Data'],
      ['example.B.value', 'example.B.Data'],
      ['example.Container.a', 'example.A.Data'],
      ['example.Container.b', 'example.B.Data'],
    ]) {
      assert.strictEqual(resolveTypeUsage(index, usage(index, owner), [index])?.fullName, target);
    }
  });

  test('does not search inside sibling messages for an unqualified type', () => {
    const index = document(`syntax="proto3"; package example;
message Parent { message Child {} }
message Other { Child value = 1; }`);
    assert.strictEqual(resolveTypeUsage(index, index.usages[0], [index]), undefined);
  });

  test('does not fall through a bound first component to an outer type', () => {
    const index = document(`syntax="proto3"; package example;
message Choice { message Data {} }
message Container { message Choice {} Choice.Data value = 1; }`);
    assert.strictEqual(resolveTypeUsage(index, index.usages[0], [index]), undefined);
  });

  test('fields and oneof names do not shadow outer type names', () => {
    const index = document(`syntax="proto3";
message Value { message Nested {} }
message FieldShadow { string Value = 1; Value value = 2; Value.Nested nested = 3; }
message OneofShadow { oneof Value { string text = 1; } Value value = 2; }`);
    for (const reference of index.usages) {
      const expected = reference.typeName === 'Value.Nested' ? 'Value.Nested' : 'Value';
      assert.strictEqual(resolveTypeUsage(index, reference, [index])?.fullName, expected);
    }
  });

  test('indexes extend targets and extension field types in their lexical scope', () => {
    const index = document(`syntax="proto2"; package example;
message Target { extensions 100 to max; }
message Payload {}
extend Target { optional string label = 100; optional Payload extension = 101; }
message Scope {
  extend Target { optional string label = 102; optional Payload nestedExtension = 103; }
}`);
    assert.deepStrictEqual(
      index.usages.map(reference => [reference.typeName, reference.kind, reference.scope]),
      [
        ['Target', 'extend', 'example'],
        ['Payload', 'field', 'example'],
        ['Target', 'extend', 'example.Scope'],
        ['Payload', 'field', 'example.Scope'],
      ]
    );
    assert.deepStrictEqual(
      index.usages.map(reference => resolveTypeUsage(index, reference, [index])?.fullName),
      ['example.Target', 'example.Payload', 'example.Target', 'example.Payload']
    );
    for (const reference of index.usages)
      assert.strictEqual(
        index.text.slice(reference.range.start, reference.range.end),
        reference.typeName
      );
  });

  test('retains indexes for one valid package declaration after top-level types', () => {
    const text =
      'syntax="proto3";\r\nmessage Value {}\r\npackage demo;\r\n// Box details\r\nmessage Box { Value value=1; }';
    const index = document(text);
    assert.strictEqual(index.packageName, 'demo');
    assert.strictEqual(index.types[1].comment, 'Box details');
    assert.deepStrictEqual(
      index.types.map(type => type.fullName),
      ['demo.Value', 'demo.Box']
    );
    assert.strictEqual(resolveTypeUsage(index, index.usages[0], [index])?.fullName, 'demo.Value');
    assert.strictEqual(
      index.text.slice(index.types[0].range.start, index.types[0].range.end),
      'Value'
    );
  });

  test('does not normalize duplicate or malformed late package declarations', () => {
    for (const text of [
      'syntax="proto3"; message Value {} package demo; package other;',
      'syntax="proto3"; message Value {} package demo..other;',
      `syntax="proto3"; message Value {} package a '.' b;`,
      `syntax="proto3"; message Value {} package a ';'`,
      'syntax="proto3"; message Value {} package a',
    ])
      assert.strictEqual(parseProtoDocument('file:///workspace/main.proto', text), undefined);
  });

  test('does not mistake an option field named package for a top-level declaration', () => {
    const index = document(`syntax="proto3";
import "google/protobuf/descriptor.proto";
message Opts { extend google.protobuf.FileOptions { bool package = 50001; } }
option (Opts.package) = true;
package demo;`);
    assert.strictEqual(index.packageName, 'demo');
    const option = index.usages.find(usage => usage.extensionName === 'Opts.package');
    assert.ok(option);
    assert.strictEqual(resolveTypeUsage(index, option, [index])?.fullName, 'demo.Opts');
  });

  test('resolves option owner segments in declarations, inline options, RPCs and aggregates', () => {
    const index = document(`syntax="proto2"; package demo;
import "google/protobuf/descriptor.proto";
message Bag { extensions 100 to max; }
message Opts {
  extend google.protobuf.FileOptions { optional bool file_flag = 50001; }
  extend google.protobuf.MessageOptions { optional bool message_flag = 50002; }
  extend google.protobuf.FieldOptions { optional bool field_flag = 50003; }
  extend google.protobuf.EnumOptions { optional bool enum_flag = 50004; }
  extend google.protobuf.EnumValueOptions { optional bool item_flag = 50005; }
  extend google.protobuf.ServiceOptions { optional bool service_flag = 50006; }
  extend google.protobuf.MethodOptions { optional bool rpc_flag = 50007; }
  extend Bag { optional bool data = 100; }
}
extend google.protobuf.FileOptions { optional Bag bag = 50008; }
option (Opts /* 😀 */ . file_flag) = true;
message Data {
  option (Opts.message_flag) = true;
  optional string value = 1 [ (Opts.field_flag) = true ];
}
enum E {
  option (Opts.enum_flag) = true;
  NONE = 0 [(Opts.item_flag) = true];
}
service API {
  option (Opts.service_flag) = true;
  rpc Call(Data) returns (Data) { option (Opts.rpc_flag) = true; }
}
option (bag) = { [demo.Opts.data]: true };
option (bag).(Opts.data) = false;`);
    const options = index.usages.filter(usage => usage.kind === 'option');
    assert.deepStrictEqual(
      options.map(usage => usage.extensionName),
      [
        'Opts.file_flag',
        'Opts.message_flag',
        'Opts.field_flag',
        'Opts.enum_flag',
        'Opts.item_flag',
        'Opts.service_flag',
        'Opts.rpc_flag',
        'bag',
        'demo.Opts.data',
        'bag',
        'Opts.data',
      ]
    );
    for (const usage of options.filter(usage => usage.extensionName !== 'bag')) {
      assert.strictEqual(resolveTypeUsage(index, usage, [index])?.fullName, 'demo.Opts');
      const segment = usage.segments?.[usage.segments.length - 1];
      assert.ok(segment);
      assert.strictEqual(index.text.slice(segment.start, segment.end), 'Opts');
    }
  });

  test('combines adjacent import strings while keeping each source segment', () => {
    const index = document(
      'syntax="proto3"; import public "review-" /* not part of the path */ "dep.proto";'
    );
    assert.deepStrictEqual(index.imports[0].path, 'review-dep.proto');
    assert.deepStrictEqual(
      index.imports[0].ranges?.map(range => index.text.slice(range.start, range.end)),
      ['"review-"', '"dep.proto"']
    );
  });

  test('supports package relative and absolute names across only visible files', () => {
    const local = document(`syntax="proto3"; package example.client;
message Container {
  shared.Value relative = 1;
  .example.shared.Value absolute = 2;
  foreign.Value hidden = 3;
}`);
    const shared = document(
      'syntax="proto3"; package example.shared; message Value {}',
      'file:///workspace/shared.proto'
    );
    const hidden = document(
      'syntax="proto3"; package foreign; message Value {}',
      'file:///workspace/hidden.proto'
    );
    for (const reference of local.usages.slice(0, 2)) {
      assert.strictEqual(resolveTypeUsage(local, reference, [local, shared]), shared.types[0]);
    }
    assert.strictEqual(resolveTypeUsage(local, local.usages[2], [local, shared]), undefined);
    assert.strictEqual(
      resolveTypeUsage(local, local.usages[2], [local, shared, hidden]),
      hidden.types[0]
    );
  });

  test('does not resolve a short name from a different package', () => {
    const local = document('syntax="proto3"; package client; message Container { Value value=1; }');
    const remote = document(
      'syntax="proto3"; package remote; message Value {}',
      'file:///workspace/remote.proto'
    );
    assert.strictEqual(resolveTypeUsage(local, local.usages[0], [local, remote]), undefined);
  });

  test('rejects duplicate full names instead of choosing a file by iteration order', () => {
    const local = document(
      'syntax="proto3"; package example; message Container { Value value=1; }'
    );
    const first = document(
      'syntax="proto3"; package example; message Value {}',
      'file:///workspace/first.proto'
    );
    const second = document(
      'syntax="proto3"; package example; message Value {}',
      'file:///workspace/second.proto'
    );
    assert.strictEqual(resolveTypeUsage(local, local.usages[0], [first, second]), undefined);
    assert.strictEqual(resolveTypeUsage(local, local.usages[0], [second, first]), undefined);
  });

  test('resolves enums as fields but does not accept them as RPC messages', () => {
    const index = document(`syntax="proto3";
enum State { UNKNOWN=0; }
message Value { State state=1; }
service Api { rpc Get(State) returns(Value); }`);
    assert.strictEqual(resolveTypeUsage(index, index.usages[0], [index])?.kind, 'enum');
    assert.strictEqual(resolveTypeUsage(index, index.usages[1], [index]), undefined);
    assert.strictEqual(resolveTypeUsage(index, index.usages[2], [index])?.kind, 'message');
  });

  test('finds declarations and type occurrences but not field names or range ends', () => {
    const index = document('syntax="proto3"; message Value {} message Box { Value value=1; }');
    const declaration = index.types[0];
    const reference = index.usages[0];
    assert.strictEqual(findTypeAtOffset(index, declaration.range.start, [index]), declaration);
    assert.strictEqual(findTypeAtOffset(index, reference.range.start + 2, [index]), declaration);
    assert.strictEqual(findTypeAtOffset(index, reference.range.end, [index]), undefined);
    assert.strictEqual(findTypeAtOffset(index, index.text.indexOf('value='), [index]), undefined);
  });

  test('ignores trivia inside a qualified type range when locating the cursor', () => {
    const index = document(`syntax="proto3";
message Outer { message Data {} }
message Box { Outer /* ignored comment */ . Data value=1; }`);
    const reference = index.usages[0];
    assert.strictEqual(reference.typeName, 'Outer.Data');
    assert.strictEqual(resolveTypeUsage(index, reference, [index])?.fullName, 'Outer.Data');
    assert.strictEqual(
      findTypeAtOffset(index, index.text.indexOf('ignored comment'), [index]),
      undefined
    );
    assert.strictEqual(findTypeAtOffset(index, reference.range.start + 5, [index]), undefined);
    assert.strictEqual(
      findTypeAtOffset(index, index.text.lastIndexOf('Data value'), [index])?.fullName,
      'Outer.Data'
    );
  });

  test('does not treat an outer type prefix as a direct usage when referencing its nested type', () => {
    const index = document(`syntax="proto3";
message Outer { message Data {} }
message Box { Outer.Data value=1; }
service Api { rpc Get(Outer) returns(Outer); }`);
    assert.strictEqual(resolveTypeUsage(index, index.usages[0], [index])?.fullName, 'Outer.Data');
    assert.deepStrictEqual(
      index.usages.map(reference => resolveTypeUsage(index, reference, [index])?.fullName),
      ['Outer.Data', 'Outer', 'Outer']
    );
  });

  test('supports required fields in proto2 without mislabeling implicit proto3 fields', () => {
    const index = document(
      'syntax="proto2"; message Value {} message Box { required Value value=1; }'
    );
    assert.strictEqual(index.types[1].fields[0].label, 'required');
    assert.strictEqual(resolveTypeUsage(index, index.usages[0], [index]), index.types[0]);
  });

  test('returns undefined for invalid current text and recovers using new text', () => {
    const uri = 'file:///workspace/editing.proto';
    assert.strictEqual(parseProtoDocument(uri, 'syntax="proto3"; message Value {'), undefined);
    assert.strictEqual(parseProtoDocument(uri, 'syntax="proto3"; /* unfinished'), undefined);
    const recovered = parseProtoDocument(uri, 'syntax="proto3"; message Value {}');
    assert.ok(recovered);
    assert.strictEqual(recovered.types[0].name, 'Value');
  });
});
