import * as assert from 'assert';
import { parseProtoDocument, findTypeAtOffset } from '../src/proto3TypeIndex';

suite('Definition selection', () => {
  for (const field of [
    'optional Item value=1;',
    'repeated Item list=1;',
    'Item item=1;',
    '.pkg.Item obj=1;',
    'map<string,Item> items=1;',
    'map<int32, .pkg.Item> ids=1;',
    'oneof data {Item choice=1;}',
  ]) {
    test(field, () => {
      const index = parseProtoDocument(
        'local',
        'syntax="proto3"; package pkg; message Item {} message Container {' + field + '}'
      )!;
      assert.strictEqual(
        findTypeAtOffset(index, index.text.lastIndexOf('Item'), [index]),
        index.types[0]
      );
      assert.strictEqual(findTypeAtOffset(index, index.text.lastIndexOf('=1'), [index]), undefined);
    });
  }
  for (const stream of ['', 'stream '])
    for (const end of [';', '{}']) {
      test('rpc ' + stream + end, () => {
        const index = parseProtoDocument(
          'local',
          'syntax="proto3"; message Item {} service S { rpc Call(' +
            stream +
            'Item) returns (\n' +
            stream +
            'Item)' +
            end +
            '}'
        )!;
        assert.strictEqual(index.usages.length, 2);
        for (const usage of index.usages)
          assert.strictEqual(findTypeAtOffset(index, usage.range.start, [index]), index.types[0]);
      });
    }
  test('defers unfinished options while ignoring comments and strings', () => {
    assert.strictEqual(
      parseProtoDocument('local', 'syntax="proto3"; message M {int32 x=1 [/*...*/];}'),
      undefined
    );
    assert.ok(
      parseProtoDocument(
        'local',
        'syntax="proto3"; option java_package="1 []"; message M {int32 x=1;}'
      )
    );
  });
});
