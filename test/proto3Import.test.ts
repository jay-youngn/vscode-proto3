import * as assert from 'assert';
import { importAt } from '../src/proto3Import';
import { parseProtoDocument } from '../src/proto3TypeIndex';

suite('Import navigation', () => {
  for (const kind of ['', 'public ', 'weak '])
    for (const quote of ['"', "'"])
      for (const name of ['foo.proto', 'sub-folder/types.v1/foo.proto', 'common/a_b.proto']) {
        test('selects the complete ' + kind + quote + name + quote, () => {
          const text =
            'syntax="proto3";\r\nimport ' + kind + quote + name + quote + '; // description';
          const index = parseProtoDocument('test.proto', text);
          assert.ok(index);
          for (const at of [text.indexOf(name), text.lastIndexOf('.proto')]) {
            assert.strictEqual(importAt(text, at, index), name);
            assert.strictEqual(importAt(text, at), name);
          }
        });
      }
  test('ignores comments and option strings', () => {
    const text = '// import "ignored.proto";\noption java_package="ignored.proto";';
    for (const at of [text.indexOf('ignored'), text.lastIndexOf('ignored')])
      assert.strictEqual(importAt(text, at), undefined);
  });
  test('supports an import while a later declaration is incomplete', () => {
    const text = 'import public "models.proto";\nmessage Partial {';
    assert.strictEqual(importAt(text, text.indexOf('models')), 'models.proto');
  });
});
