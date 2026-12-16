import * as assert from 'assert';
import {
  parseProtoDocumentSymbols,
  ProtoDocumentSymbol,
  Proto3DocumentSymbolProvider,
} from '../src/proto3SymbolProvider';

function outline(text: string): ProtoDocumentSymbol[] {
  const result = parseProtoDocumentSymbols(text);
  function check(entries: ProtoDocumentSymbol[], start = 0, end = text.length): void {
    for (const entry of entries) {
      assert.strictEqual(
        text.slice(entry.selectionRange.start, entry.selectionRange.end),
        entry.name
      );
      assert.ok(start <= entry.range.start && entry.range.end <= end);
      assert.ok(entry.range.start <= entry.selectionRange.start);
      assert.ok(entry.selectionRange.end <= entry.range.end);
      check(entry.children, entry.range.start, entry.range.end);
    }
  }
  check(result);
  return result;
}

function selectedRange(text: string, entry: ProtoDocumentSymbol): string {
  return text.slice(entry.range.start, entry.range.end);
}

suite('Proto3DocumentSymbolProvider', () => {
  test('retains its no-argument constructor', () => {
    assert.ok(new Proto3DocumentSymbolProvider());
  });

  test('selects actual identifier tokens across indentation, comments, CRLF and same-line names', () => {
    const text = '// 中文 😀\r\n  message /* name */ Item { string Item = 1; } message Item {}';
    const [first, second] = outline(text);
    assert.strictEqual(first.selectionRange.start, text.indexOf('Item'));
    assert.strictEqual(first.children[0].selectionRange.start, text.indexOf('Item ='));
    assert.strictEqual(second.selectionRange.start, text.lastIndexOf('Item'));
    assert.strictEqual(selectedRange(text, first), 'message /* name */ Item { string Item = 1; }');
    assert.strictEqual(selectedRange(text, first.children[0]), 'string Item = 1;');
    assert.strictEqual(selectedRange(text, second), 'message Item {}');
  });

  test('preserves nested messages, enums, enum values, oneofs and sibling fields', () => {
    const text = `message Outer {
  message Inner { string nested = 1; }
  enum State { UNKNOWN = 0; NEGATIVE = -1; }
  oneof choice { Inner item = 1; string text = 2; }
  repeated Inner items = 3;
  optional .pkg.Type selected = 4;
  required int32 count = 5;
}`;
    const [outer] = outline(text);
    assert.deepStrictEqual(
      outer.children.map(entry => [entry.name, entry.kind]),
      [
        ['Inner', 'message'],
        ['State', 'enum'],
        ['choice', 'oneof'],
        ['items', 'field'],
        ['selected', 'field'],
        ['count', 'field'],
      ]
    );
    assert.deepStrictEqual(
      outer.children[0].children.map(entry => entry.name),
      ['nested']
    );
    assert.deepStrictEqual(
      outer.children[1].children.map(entry => entry.name),
      ['UNKNOWN', 'NEGATIVE']
    );
    assert.deepStrictEqual(
      outer.children[2].children.map(entry => entry.name),
      ['item', 'text']
    );
    assert.strictEqual(outer.children[4].detail, '.pkg.Type');
    assert.strictEqual(selectedRange(text, outer.children[1].children[1]), 'NEGATIVE = -1;');
    assert.strictEqual(selectedRange(text, outer), text);
  });

  test('handles multiline map types and balanced field options', () => {
    const text = `message Box {
  map< string,
    .pkg.Value >
    values = 1 [(custom.data) = { label: "}; message Fake {}" }];
  bytes next = 2;
}`;
    const [box] = outline(text);
    assert.deepStrictEqual(
      box.children.map(entry => entry.name),
      ['values', 'next']
    );
    assert.strictEqual(box.children[0].detail, 'map<string,.pkg.Value>');
    assert.strictEqual(
      selectedRange(text, box.children[0]),
      text.slice(text.indexOf('map<'), text.indexOf('];') + 2)
    );
  });

  test('skips reserved, options, extension ranges, comments and aggregate option contents', () => {
    const text = `syntax = "proto3";
option (custom.root) = { message: "Fake" };
/* service Fake { rpc Fake(Fake) returns (Fake); } */
message Box {
  reserved 2, 4 to 7;
  reserved "deleted", "message";
  extensions 100 to max;
  option (custom.data) = { nested: { enum: "Fake" } field: "string bogus = 1;" };
  string real = 1;
  oneof choice { option (custom.choice) = true; bool enabled = 8; }
  enum State { option allow_alias = true; reserved 2; UNKNOWN = 0 [deprecated = true]; }
}`;
    const [box] = outline(text);
    assert.deepStrictEqual(
      box.children.map(entry => entry.name),
      ['real', 'choice', 'State']
    );
    assert.deepStrictEqual(
      box.children[1].children.map(entry => entry.name),
      ['enabled']
    );
    assert.deepStrictEqual(
      box.children[2].children.map(entry => entry.name),
      ['UNKNOWN']
    );
  });

  test('keeps RPC option braces inside methods and later RPCs inside their service', () => {
    const text = `service Api {
  option deprecated = true;
  rpc First (
    stream .pkg.Request
  ) returns (stream .pkg.Response) {
    option (google.api.http) = { post: "/v1/items" body: "*" additional_bindings: { get: "/v1/items" } };
  }
  rpc Second(Request) returns(Response);
}
message After {}`;
    const [api, after] = outline(text);
    assert.deepStrictEqual(
      api.children.map(entry => [entry.name, entry.kind]),
      [
        ['First', 'rpc'],
        ['Second', 'rpc'],
      ]
    );
    assert.strictEqual(
      selectedRange(text, api.children[0]),
      text.slice(text.indexOf('rpc First'), text.indexOf('\n  rpc Second')).trimEnd()
    );
    assert.strictEqual(
      selectedRange(text, api.children[1]),
      'rpc Second(Request) returns(Response);'
    );
    assert.strictEqual(selectedRange(text, api), text.slice(0, text.indexOf('\nmessage After')));
    assert.strictEqual(after.name, 'After');
  });

  test('keeps declarations available while field assignments and closing braces are incomplete', () => {
    const text =
      'message Editing {\n  string ready = 1\n  int32 next =\n  message Nested {\n    string draft';
    const [editing] = outline(text);
    assert.deepStrictEqual(
      editing.children.map(entry => entry.name),
      ['ready', 'next', 'Nested']
    );
    assert.strictEqual(selectedRange(text, editing.children[0]), 'string ready = 1');
    assert.strictEqual(selectedRange(text, editing.children[1]), 'int32 next =');
    assert.strictEqual(editing.children[2].children[0].name, 'draft');
    assert.strictEqual(editing.range.end, text.length);
    assert.strictEqual(editing.children[2].range.end, text.length);
  });

  test('does not consume the containing closing brace when a member lacks a semicolon', () => {
    const text =
      'message First { string value = 1 } message Second {} enum E { ZERO = 0 } service S { rpc Get(A) returns(B) }';
    const entries = outline(text);
    assert.deepStrictEqual(
      entries.map(entry => entry.name),
      ['First', 'Second', 'E', 'S']
    );
    assert.strictEqual(selectedRange(text, entries[0]), 'message First { string value = 1 }');
    assert.strictEqual(selectedRange(text, entries[2].children[0]), 'ZERO = 0');
    assert.strictEqual(entries[3].children[0].name, 'Get');
  });

  test('accepts a named block before its opening brace has been typed', () => {
    const text = 'message Draft\n';
    const [draft] = outline(text);
    assert.strictEqual(draft.name, 'Draft');
    assert.strictEqual(draft.range.end, text.length);
    assert.deepStrictEqual(outline('message'), []);
  });

  test('skips extension bodies without hiding declarations that follow', () => {
    const text = `extend google.protobuf.MessageOptions { optional string note = 1000; }
message Box {
  extend .pkg.Value { optional string extra = 1001; }
  string real = 1;
}
enum State { UNKNOWN = 0; }`;
    const entries = outline(text);
    assert.deepStrictEqual(
      entries.map(entry => entry.name),
      ['Box', 'State']
    );
    assert.deepStrictEqual(
      entries[0].children.map(entry => entry.name),
      ['real']
    );
  });

  test('preserves parent braces after unfinished field options and RPC parameter lists', () => {
    const text = `message Broken { string value = 1 [deprecated = true }
message Next {}
service Api { rpc Get(Request }
message After {}`;
    const entries = outline(text);
    assert.deepStrictEqual(
      entries.map(entry => entry.name),
      ['Broken', 'Next', 'Api', 'After']
    );
    assert.strictEqual(entries[0].children[0].name, 'value');
    assert.strictEqual(entries[2].children[0].name, 'Get');
  });

  test('recovers enum values and RPC methods after a missing semicolon on a prior line', () => {
    const text = `enum State {
  UNKNOWN = 0
  READY = 1;
}
service Api {
  rpc First(Request) returns(Response)
  rpc Second(Request) returns(Response);
}`;
    const [state, api] = outline(text);
    assert.deepStrictEqual(
      state.children.map(entry => entry.name),
      ['UNKNOWN', 'READY']
    );
    assert.deepStrictEqual(
      api.children.map(entry => entry.name),
      ['First', 'Second']
    );
  });

  test('always uses current source and returns independent results', () => {
    const previous = outline('message Before {}');
    previous[0].children.push(previous[0]);
    assert.deepStrictEqual(outline('message Before {}')[0].children, []);
    assert.deepStrictEqual(outline(''), []);
    const text = 'message After { string value =';
    const [after] = outline(text);
    assert.strictEqual(after.name, 'After');
    assert.strictEqual(after.range.end, text.length);
    assert.strictEqual(after.children[0].name, 'value');
  });
});
