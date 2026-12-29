import * as assert from 'assert';
import { importAt } from '../src/proto3Import';
import { parseProtoDocument } from '../src/proto3TypeIndex';
import { readStringSequence, sourceTokens, topLevelStatements } from '../src/proto3SourceTokens';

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
  test('selects every adjacent import string segment without selecting intervening comments', () => {
    const text = 'import weak "review-" /* comment with "ignored.proto" */ \'dep.proto\';';
    const index = parseProtoDocument('test.proto', text);
    assert.ok(index);
    for (const at of [text.indexOf('review-'), text.indexOf('dep.proto')]) {
      assert.strictEqual(importAt(text, at, index), 'review-dep.proto');
      assert.strictEqual(importAt(text, at), 'review-dep.proto');
    }
    assert.strictEqual(importAt(text, text.indexOf('ignored.proto')), undefined);
  });
  test('does not treat path segments named public or weak as import modifiers', () => {
    const text =
      'import "public" "file.proto"; import "weak" "other.proto"; import public "weak" "import.proto";';
    const index = parseProtoDocument('test.proto', text);
    assert.ok(index);
    assert.deepStrictEqual(
      index.imports.map(({ path, kind }) => [path, kind]),
      [
        ['publicfile.proto', 'normal'],
        ['weakother.proto', 'normal'],
        ['weakimport.proto', 'public'],
      ]
    );
    for (const imported of index.imports) {
      for (const range of imported.ranges ?? [imported.range!]) {
        for (const withIndex of [true, false]) {
          assert.strictEqual(
            importAt(text, range.start + 1, withIndex ? index : undefined),
            imported.path
          );
        }
      }
    }
  });
  test('reads only contiguous decoded literals and preserves every UTF-16 range', () => {
    const text = '// 😀\r\nimport public "dir/" /* separator */ \'pay\' "load.proto"; "other";';
    const tokens = sourceTokens(text);
    const sequence = readStringSequence(tokens, 2);
    assert.ok(sequence);
    assert.strictEqual(sequence.value, 'dir/payload.proto');
    assert.deepStrictEqual(
      sequence.ranges.map(range => text.slice(range.start, range.end)),
      ['"dir/"', "'pay'", '"load.proto"']
    );
    assert.strictEqual(tokens[sequence.nextToken].value, ';');
    assert.strictEqual(readStringSequence(tokens, 1), undefined);
    assert.strictEqual(readStringSequence(tokens, tokens.length), undefined);
  });

  test('scans whole root statements without splitting aggregate options or nested blocks', () => {
    const text =
      'option (Opts.package) = { value: "import" nested: { value: ";" } };' +
      'message Outer { message Inner {} option (x) = { value: "}" }; }' +
      'import weak "dir/" "types.proto"; package demo; import "unfinished.proto"';
    const tokens = sourceTokens(text);
    const statements = topLevelStatements(tokens);
    assert.deepStrictEqual(
      statements.map(statement => [tokens[statement.startToken].value, statement.complete]),
      [
        ['option', true],
        ['message', true],
        ['import', true],
        ['package', true],
        ['import', false],
      ]
    );
    assert.ok(
      statements.every((statement, i) => !i || statement.startToken === statements[i - 1].nextToken)
    );
    assert.strictEqual(statements[statements.length - 1].nextToken, tokens.length);
  });

  test('fallback navigation rejects nested imports and import-shaped option values', () => {
    const text =
      'option (x) = { import "option.proto" }; message Outer { import "nested.proto"; }' +
      'import "dir/" /* comment */ "real.proto";';
    for (const name of ['option.proto', 'nested.proto'])
      assert.strictEqual(importAt(text, text.indexOf(name)), undefined);
    assert.strictEqual(importAt(text, text.indexOf('real.proto')), 'dir/real.proto');
  });

  test('does not merge literals across a non-string token or semicolon', () => {
    for (const separator of [';', 'public', '+']) {
      const tokens = sourceTokens(`"first" ${separator} "second"`);
      assert.strictEqual(readStringSequence(tokens, 0)?.value, 'first');
    }
  });
});
