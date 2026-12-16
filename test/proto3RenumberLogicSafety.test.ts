import * as assert from 'assert';
import {
  computeDocumentRenumberEdits,
  computeEnumEdits,
  computeMessageEdits,
  findAllBlocks,
  findEnclosingBlock,
  NumericEdit,
  RenumberError,
} from '../src/proto3RenumberLogic';

function apply(text: string, edits: NumericEdit[]): string {
  let result = text;
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.replacement + result.slice(edit.end);
  }
  return result;
}

function expectDocument(source: string, expected: string): void {
  const edits = computeDocumentRenumberEdits(source);
  assert.strictEqual(apply(source, edits), expected);
  assert.deepStrictEqual(computeDocumentRenumberEdits(expected), [], 'must be idempotent');
  for (const edit of edits) {
    assert.match(source.slice(edit.start, edit.end), /^-?\d+$|^-$/);
  }
}

suite('Proto3RenumberLogic - safe source edits', () => {
  test('edits the number token when digits also occur in types and names', () => {
    expectDocument('message X { int32 x=2; }', 'message X { int32 x=1; }');
    expectDocument('enum State { OK_7 = 7; }', 'enum State { OK_7 = 0; }');
    expectDocument(
      'message X { fixed32 value_32 = 32; int64 count_64 = 64; }',
      'message X { fixed32 value_32 = 1; int64 count_64 = 2; }'
    );
  });

  test('handles comments between declaration tokens and several declarations on one line', () => {
    expectDocument(
      'message /* { */ X { int32 /* 2 */ x /* 2 */= /* 2 */2; string y=9; } enum E { OK_7=7; }',
      'message /* { */ X { int32 /* 2 */ x /* 2 */= /* 2 */1; string y=2; } enum E { OK_7=0; }'
    );
  });

  test('ignores fake declarations and braces in comments and option strings', () => {
    const text = `// message Fake { int32 x=8; }
/* enum Fake { BAD=9; } */
message X {
  option (sample) = { note: "message Fake { int32 x=8; }" other: "}" };
  string x = 8 [json_name = "enum Fake { BAD=9; }"];
  string y = 9 [default = '}'];
}`;
    expectDocument(
      text,
      text.replace('string x = 8', 'string x = 1').replace('string y = 9', 'string y = 2')
    );
    assert.strictEqual(findAllBlocks(text).length, 1);
  });

  test('ignores brackets and semicolons in escaped strings', () => {
    expectDocument(
      String.raw`message X { string x=7 [default="\"}; message Fake { x=5; }"]; }`,
      String.raw`message X { string x=1 [default="\"}; message Fake { x=5; }"]; }`
    );
  });

  test('shares the message counter across map, regular and oneof fields', () => {
    expectDocument(
      'message X { reserved 2; map<string,.a.B> items=8; oneof choice { string a=9; int32 b=10; } optional bytes c=11; }',
      'message X { reserved 2; map<string,.a.B> items=1; oneof choice { string a=3; int32 b=4; } optional bytes c=5; }'
    );
  });

  test('preserves nested scope boundaries during manual renumbering', () => {
    const text =
      'message X { int32 a=7; message Y { int32 b=8; } enum E { OK_7=7; } oneof c { int32 d=9; } }';
    const outer = findEnclosingBlock(text, text.indexOf('d=9'))!;
    assert.strictEqual(
      apply(text, computeMessageEdits(text, outer)),
      'message X { int32 a=1; message Y { int32 b=8; } enum E { OK_7=7; } oneof c { int32 d=2; } }'
    );
    const inner = findEnclosingBlock(text, text.indexOf('b=8'))!;
    assert.strictEqual(apply(text, computeMessageEdits(text, inner)), text.replace('b=8', 'b=1'));
    const enumeration = findEnclosingBlock(text, text.indexOf('OK_7'))!;
    assert.strictEqual(
      apply(text, computeEnumEdits(text, enumeration)),
      text.replace('OK_7=7', 'OK_7=0')
    );
  });

  test('ignores comments outside the real enclosing scope', () => {
    const text = '/* message Fake { */ message X { int32 x=7; } // }';
    assert.strictEqual(findEnclosingBlock(text, text.indexOf('Fake')), undefined);
    assert.strictEqual(
      findEnclosingBlock(text, text.indexOf('x=7'))?.keywordStart,
      text.indexOf('message X')
    );
  });

  test('renumbers nested declarations independently in a complete document', () => {
    expectDocument(
      'message X { int32 a=7; message Y { int32 b=8; } enum E { OK_7=7; } int32 c=9; }',
      'message X { int32 a=1; message Y { int32 b=1; } enum E { OK_7=0; } int32 c=2; }'
    );
  });

  test('skips sorted and unsorted reserved ranges', () => {
    expectDocument(
      'message X { reserved 4 to 6, 1, 3; int32 x=10; int32 y=11; }',
      'message X { reserved 4 to 6, 1, 3; int32 x=2; int32 y=7; }'
    );
  });

  test('skips extension ranges without editing their bounds or external fields', () => {
    expectDocument(
      'syntax="proto2"; message X { extensions 1 to 3; optional int32 x=8; } extend X { optional int32 other=2; }',
      'syntax="proto2"; message X { extensions 1 to 3; optional int32 x=4; } extend X { optional int32 other=2; }'
    );
  });

  test('preserves proto2 required-field snippets without an explicit syntax declaration', () => {
    expectDocument('message X { required int32 x=7; }', 'message X { required int32 x=1; }');
  });

  test('skips the implementation reserved range', () => {
    expectDocument(
      'message X { reserved 1 to 18998; int32 x=20005; int32 y=20006; }',
      'message X { reserved 1 to 18998; int32 x=18999; int32 y=20000; }'
    );
  });

  test('can allocate the largest legal message number', () => {
    expectDocument(
      'message X { reserved 1 to 536870910; int32 x=536870911; }',
      'message X { reserved 1 to 536870910; int32 x=536870911; }'
    );
  });

  test('uses the enum upper limit for to max', () => {
    expectDocument(
      'enum E { reserved 2 to max; A=0; B=1; }',
      'enum E { reserved 2 to max; A=0; B=1; }'
    );
    expectDocument(
      'enum E { reserved 0 to 2147483646; LAST=-1; }',
      'enum E { reserved 0 to 2147483646; LAST=2147483647; }'
    );
  });

  test('supports negative enum reservations and preserves signed bounds', () => {
    expectDocument(
      'enum E { reserved -2147483648 to -2; A=-1; B=7; }',
      'enum E { reserved -2147483648 to -2; A=0; B=1; }'
    );
  });

  test('allows message and enum reserved names without editing strings', () => {
    expectDocument(
      'message X { reserved "old_7", "older"; int32 x=7; } enum E { reserved "BAD_7"; OK_7=7; }',
      'message X { reserved "old_7", "older"; int32 x=1; } enum E { reserved "BAD_7"; OK_7=0; }'
    );
  });

  test('keeps allow_alias groups together even when aliases are separated', () => {
    expectDocument(
      'enum E { option allow_alias=true; A=-7; B=9; AGAIN=-7; ALSO=9; LAST=12; }',
      'enum E { option allow_alias=true; A=0; B=1; AGAIN=0; ALSO=1; LAST=2; }'
    );
  });

  test('supports allow_alias declared after aliased values', () => {
    expectDocument(
      'enum E { A=7; B=7; option allow_alias=true; }',
      'enum E { A=0; B=0; option allow_alias=true; }'
    );
  });

  test('supports allow_alias immediately after the brace', () => {
    expectDocument(
      'enum E {option allow_alias=true; A=7; B=7;}',
      'enum E {option allow_alias=true; A=0; B=0;}'
    );
  });

  test('preserves aliases while skipping reserved enum values', () => {
    expectDocument(
      'enum E { option allow_alias=true; reserved 1; A=7; B=7; C=8; }',
      'enum E { option allow_alias=true; reserved 1; A=0; B=0; C=2; }'
    );
  });

  test('does not apply the message implementation reserved range to enums', () => {
    expectDocument(
      'enum E { reserved 0 to 18999; A=-1; }',
      'enum E { reserved 0 to 18999; A=19000; }'
    );
  });

  test('preserves comments between a negative sign and its decimal digits', () => {
    expectDocument(
      'enum E { NEG_7=- /* keep 7 */ 7; ZERO=0; }',
      'enum E { NEG_7= /* keep 7 */ 0; ZERO=1; }'
    );
  });

  test('supports services with aggregate options without treating them as type declarations', () => {
    expectDocument(
      'syntax="proto3"; message X { int32 x=7; } service S { rpc Go(X) returns(X) { option (note) = { text:"enum Fake { A=7; }" }; } }',
      'syntax="proto3"; message X { int32 x=1; } service S { rpc Go(X) returns(X) { option (note) = { text:"enum Fake { A=7; }" }; } }'
    );
  });

  test('preserves UTF-16 offsets and CRLF line endings', () => {
    expectDocument(
      '// 😀 enum Fake { A=7; }\r\nmessage X {\r\n\tint32 x=7;\r\n}',
      '// 😀 enum Fake { A=7; }\r\nmessage X {\r\n\tint32 x=1;\r\n}'
    );
  });

  const invalidDocuments = [
    ['duplicate message numbers', 'message X { int32 x=7; int32 y=7; }'],
    ['duplicate oneof and normal numbers', 'message X { int32 x=7; oneof c { int32 y=7; } }'],
    ['duplicate field names', 'message X { int32 x=7; int32 x=8; }'],
    ['enum alias without allow_alias', 'enum E { A=7; B=7; }'],
    ['enum alias with allow_alias false', 'enum E { option allow_alias=false; A=7; B=7; }'],
    [
      'conflicting allow_alias options',
      'enum E { option allow_alias=true; option allow_alias=false; A=7; }',
    ],
    ['invalid boolean allow_alias', 'enum E { option allow_alias=7; A=7; }'],
    ['message zero', 'message X { int32 x=0; }'],
    ['negative message number', 'message X { int32 x=-7; }'],
    ['message above upper limit', 'message X { int32 x=536870912; }'],
    ['implementation reserved message number', 'message X { int32 x=19000; }'],
    ['enum above upper limit', 'enum E { A=2147483648; }'],
    ['enum below lower limit', 'enum E { A=-2147483649; }'],
    ['source number in reserved range', 'message X { reserved 7; int32 x=7; }'],
    ['source number in extension range', 'message X { extensions 7 to 9; int32 x=7; }'],
    ['reserved field name', 'message X { reserved "x"; int32 x=7; }'],
    ['reserved enum name', 'enum E { reserved "A"; A=7; }'],
    ['descending reserved range', 'message X { reserved 5 to 2; int32 x=7; }'],
    ['negative message reservation', 'message X { reserved -1; int32 x=7; }'],
    ['out of range enum reservation', 'enum E { reserved 2147483648; A=7; }'],
    ['overlapping ranges', 'message X { reserved 1 to 3; extensions 2 to 4; int32 x=7; }'],
    ['mixed reserved names and numbers', 'message X { reserved "x", 2; int32 y=7; }'],
    ['hexadecimal source number', 'message X { int32 x=0x7; }'],
    ['ambiguous octal source number', 'message X { int32 x=07; }'],
    ['truncated message', 'message X { int32 x=7;'],
    ['missing semicolon', 'message X { int32 x=7 }'],
    ['missing numeric value', 'message X { int32 x=; }'],
    ['incomplete option', 'message X { int32 x=7 [deprecated = ]; }'],
    ['mismatched option delimiters', 'message X { int32 x=7 [deprecated = true); }'],
    ['unterminated comment', 'message X { int32 x=7; } /* unfinished'],
    ['unterminated string', 'message X { int32 x=7 [json_name="unfinished]; }'],
    ['unknown message member', 'message X { frobnicate {}; int32 x=7; }'],
    ['map within oneof', 'message X { oneof c { map<string,int32> x=7; } }'],
    ['invalid map key', 'message X { map<bytes,int32> x=7; }'],
    ['invalid extension options', 'message X { extensions 1 to 3 [!bad]; int32 x=7; }'],
    ['no nonnegative enum numbers remain', 'enum E { reserved 0 to max; A=-1; }'],
    ['proto3 cannot assign zero', 'syntax="proto3"; enum E { reserved 0; A=7; }'],
    ['proto3 invalid first zero with no edits', 'syntax="proto3"; enum E { reserved 0; A=1; }'],
  ];

  for (const [name, source] of invalidDocuments) {
    test(`rejects ${name} for the entire document`, () => {
      assert.throws(
        () => computeDocumentRenumberEdits(`message Good { int32 untouched=8; } ${source}`),
        RenumberError
      );
    });
  }

  test('refuses a stale or fabricated scope', () => {
    const text = 'message X { int32 x=7; }';
    const block = findAllBlocks(text)[0];
    assert.throws(
      () => computeMessageEdits(text, { ...block, closeBrace: block.closeBrace + 1 }),
      RenumberError
    );
  });
});
