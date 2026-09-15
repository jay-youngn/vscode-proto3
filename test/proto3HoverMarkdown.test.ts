import * as assert from 'assert';
import { parseProtoDocument } from '../src/proto3TypeIndex';
import {
  FIND_TYPE_REFERENCES,
  OPEN_TYPE_DEFINITION,
  renderTypeHover,
} from '../src/proto3HoverMarkdown';

suite('Proto3 hover markdown', () => {
  const uri = 'file:///project%20files/types(1).proto';

  test('links nested declarations by identity and counts only their direct fields', () => {
    const index = parseProtoDocument(
      uri,
      `syntax = "proto3";
      package example;
      message Reply {
        // Response data.
        message Data {
          string name = 1;
          map<string, string> labels = 2;
          oneof selection { string first = 3; int32 second = 4; }
          message Child { int32 hidden = 1; }
          enum State { UNKNOWN = 0; ACTIVE = 1; }
        }
        enum Kind { NONE = 0; }
        Data data = 1;
      }`
    );
    assert.ok(index);
    const markdown = renderTypeHover(index.types.find(type => type.fullName === 'example.Reply')!);
    assert.ok(markdown.includes('`data: Data` = 1;'));
    assert.ok(markdown.includes('4 fields, 1 nested message, 1 nested enum'));
    assert.ok(markdown.includes('1 value'));
    assert.ok(markdown.includes('Response data'));
    assert.ok(!markdown.includes('hidden'));
    assert.ok(!markdown.includes('`name:'));
    const links = Array.from(markdown.matchAll(/command:([^?]+)\?([^\)]+)\)/g), match => ({
      command: match[1],
      args: JSON.parse(decodeURIComponent(match[2])),
    }));
    assert.deepStrictEqual(links, [
      { command: OPEN_TYPE_DEFINITION, args: [{ uri, fullName: 'example.Reply.Data' }] },
      { command: OPEN_TYPE_DEFINITION, args: [{ uri, fullName: 'example.Reply.Kind' }] },
      { command: FIND_TYPE_REFERENCES, args: [{ uri, fullName: 'example.Reply' }] },
    ]);
  });

  test('escapes source comments instead of creating extra commands or HTML', () => {
    const index = parseProtoDocument(
      uri,
      `syntax = "proto3";
      // [run](command:unexpected) <img src=x>
      message Reply {
        // [field](command:unexpected)
        string name = 1;
        // [nested](command:unexpected)
        message Data {}
      }`
    );
    assert.ok(index);
    const markdown = renderTypeHover(index.types[0]);
    assert.ok(!markdown.includes('[run](command:unexpected)'));
    assert.ok(!markdown.includes('<img src=x>'));
    assert.ok(!markdown.includes('[field](command:unexpected)'));
    assert.ok(!markdown.includes('[nested](command:unexpected)'));
    assert.strictEqual(Array.from(markdown.matchAll(/\]\(command:/g)).length, 2);
  });

  test('renders enum values, including negative values and comments', () => {
    const index = parseProtoDocument(
      uri,
      `syntax = "proto3";
      enum State {
        UNKNOWN = 0;
        // Error state.
        ERROR = -1;
      }`
    );
    assert.ok(index);
    const markdown = renderTypeHover(index.types[0]);
    assert.ok(markdown.includes('**enum State**'));
    assert.ok(markdown.includes('`ERROR` = -1;'));
    assert.ok(markdown.includes('Error state'));
    assert.ok(!markdown.includes('Find References'));
  });
});
