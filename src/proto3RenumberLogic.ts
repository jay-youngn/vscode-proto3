import { parse } from 'protobufjs';
import { emptyFieldOptions, sourceTokens, SourceToken } from './proto3SourceTokens';

export type BlockType = 'message' | 'enum';

export interface ProtoBlock {
  type: BlockType;
  keywordStart: number;
  openBrace: number;
  closeBrace: number;
}

export interface NumericEdit {
  start: number;
  end: number;
  replacement: string;
}

export class RenumberError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RenumberError';
  }
}

interface NumberSlot {
  name: string;
  value: number;
  digits: SourceToken;
  sign?: SourceToken;
}

interface NumberRange {
  start: number;
  end: number;
}

interface ParsedBlock {
  block: ProtoBlock;
  name: string;
  numbers: NumberSlot[];
  ranges: NumberRange[];
  reservedNames: Set<string>;
  allowAlias: boolean;
}

interface ParsedDocument {
  blocks: ParsedBlock[];
  explicitProto3: boolean;
}

const MAX_FIELD = 536870911;
const MIN_ENUM = -2147483648;
const MAX_ENUM = 2147483647;

/** The source pass owns offsets and constraints. protobufjs checks the remaining grammar. */
class RenumberParser {
  private readonly tokens: SourceToken[];
  private cursor = 0;
  private readonly blocks: ParsedBlock[] = [];
  private readonly validationEdits: NumericEdit[] = [];
  private hasSyntax = false;
  private hasRequiredField = false;
  private explicitProto3 = false;

  constructor(private readonly text: string) {
    this.tokens = sourceTokens(text);
    if (emptyFieldOptions(this.tokens))
      throw new RenumberError('Complete the field options first.');
  }

  read(): ParsedDocument {
    while (this.peek()) {
      if (this.take(';')) {
        continue;
      }
      if (this.is('message') || this.is('enum')) {
        this.readBlock();
      } else if (this.is('syntax') || this.is('edition')) {
        this.hasSyntax = true;
        this.explicitProto3 = this.peek(2)?.kind === 'string' && this.peek(2)?.value === 'proto3';
        this.skipStatement();
      } else if (this.is('import') || this.is('package') || this.is('option')) {
        this.skipStatement();
      } else if (this.is('service') || this.is('extend')) {
        this.skipDeclaration();
      } else {
        this.fail('Unsupported or incomplete declaration');
      }
    }

    // Historical scope snippets omit syntax, including both proto3 fields and proto2 required fields.
    const validationText = applyEdits(this.text, this.validationEdits);
    const defaultSyntax = this.hasRequiredField ? 'proto2' : 'proto3';
    try {
      parse(this.hasSyntax ? validationText : `syntax = "${defaultSyntax}";\n${validationText}`, {
        keepCase: true,
      });
    } catch (error) {
      throw new RenumberError(`Cannot safely parse this document. ${errorMessage(error)}`);
    }
    this.blocks.forEach(block => this.validateBlock(block));
    return { blocks: this.blocks, explicitProto3: this.explicitProto3 };
  }

  private readBlock(): void {
    const keyword = this.peek()!;
    this.cursor++;
    const name = this.identifier();
    const open = this.expect('{');
    const parsed: ParsedBlock = {
      block: {
        type: keyword.value as BlockType,
        keywordStart: keyword.start,
        openBrace: open.start,
        closeBrace: -1,
      },
      name,
      numbers: [],
      ranges: [],
      reservedNames: new Set(),
      allowAlias: false,
    };
    this.blocks.push(parsed);
    if (parsed.block.type === 'enum') {
      this.readEnum(parsed);
    } else {
      this.readMessage(parsed);
    }
    parsed.block.closeBrace = this.expect('}').start;
  }

  private readMessage(block: ParsedBlock, oneof = false): void {
    while (this.peek() && !this.is('}')) {
      if (this.take(';')) {
        continue;
      }
      if (this.is('option')) {
        this.skipStatement();
      } else if (!oneof && (this.is('message') || this.is('enum'))) {
        this.readBlock();
      } else if (!oneof && this.take('oneof')) {
        this.identifier();
        this.expect('{');
        this.readMessage(block, true);
        this.expect('}');
      } else if (!oneof && (this.is('reserved') || this.is('extensions'))) {
        this.readRanges(block);
      } else if (!oneof && this.is('extend')) {
        this.skipDeclaration();
      } else {
        this.readField(block, oneof);
      }
    }
  }

  private readEnum(block: ParsedBlock): void {
    let sawAliasOption = false;
    while (this.peek() && !this.is('}')) {
      if (this.take(';')) {
        continue;
      }
      if (this.is('reserved')) {
        this.readRanges(block);
      } else if (this.is('option')) {
        if (this.peek(1)?.value === 'allow_alias' && this.peek(1)?.kind === 'identifier') {
          if (sawAliasOption) {
            this.fail('Repeated allow_alias option');
          }
          sawAliasOption = true;
          const optionStart = this.peek()!.start;
          this.cursor += 2;
          this.expect('=');
          if (!this.is('true') && !this.is('false')) {
            this.fail('Invalid allow_alias option');
          }
          block.allowAlias = this.take('true');
          if (!block.allowAlias) {
            this.expect('false');
          }
          const optionEnd = this.expect(';').end;
          this.validationEdits.push({
            start: optionStart,
            end: optionEnd,
            replacement: this.text.slice(optionStart, optionEnd).replace(/[^\r\n]/g, ' '),
          });
        } else {
          this.skipStatement();
        }
      } else {
        const name = this.identifier();
        this.expect('=');
        block.numbers.push({ name, ...this.integer() });
        this.readFieldEnd();
      }
    }
    if (block.allowAlias) {
      // The language permits this option after values. protobufjs needs it before duplicate ids.
      this.validationEdits.push({
        start: block.block.openBrace + 1,
        end: block.block.openBrace + 1,
        replacement: ' option allow_alias = true; ',
      });
    }
  }

  private readField(block: ParsedBlock, oneof: boolean): void {
    if (!oneof && (this.is('optional') || this.is('required') || this.is('repeated'))) {
      this.hasRequiredField ||= this.is('required');
      this.cursor++;
    }
    if (this.take('map')) {
      if (oneof) {
        this.fail('Map fields are not permitted in oneof');
      }
      this.expect('<');
      this.identifier();
      this.expect(',');
      this.readType();
      this.expect('>');
    } else {
      this.readType();
    }
    const name = this.identifier();
    this.expect('=');
    block.numbers.push({ name, ...this.integer() });
    this.readFieldEnd();
  }

  private readType(): void {
    this.take('.');
    this.identifier();
    while (this.take('.')) {
      this.identifier();
    }
  }

  private readFieldEnd(): void {
    if (this.is('[')) {
      this.skipBalanced();
    }
    this.expect(';');
  }

  private readRanges(block: ParsedBlock): void {
    const first = this.peek()!;
    const names = first.value === 'reserved' && this.peek(1)?.kind === 'string';
    const minimum = block.block.type === 'enum' ? MIN_ENUM : 1;
    const maximum = block.block.type === 'enum' ? MAX_ENUM : MAX_FIELD;
    this.cursor++;
    do {
      if (names) {
        const token = this.peek();
        if (!token || token.kind !== 'string' || block.reservedNames.has(token.value)) {
          this.fail('Invalid or repeated reserved name');
        }
        block.reservedNames.add(token.value);
        this.cursor++;
      } else {
        const start = this.integer(false).value;
        let end = start;
        if (this.take('to')) {
          end = this.take('max') ? maximum : this.integer(false).value;
        }
        if (start < minimum || end > maximum || start > end) {
          this.fail(`Invalid ${first.value} range in ${block.name}`);
        }
        block.ranges.push({ start, end });
      }
    } while (this.take(','));
    if (first.value === 'extensions' && this.is('[')) {
      this.skipBalanced();
    }
    const last = this.expect(';');
    // protobufjs does not support signed enum reservations and uses the field limit for enum max.
    // Validate these directives above and omit them only from the grammar-validation copy.
    if (first.value === 'reserved') {
      this.validationEdits.push({
        start: first.start,
        end: last.end,
        replacement: this.text.slice(first.start, last.end).replace(/[^\r\n]/g, ' '),
      });
    }
  }

  private integer(normalize = true): Omit<NumberSlot, 'name'> {
    const sign = this.take('-') ? this.tokens[this.cursor - 1] : undefined;
    const digits = this.peek();
    if (!digits || digits.kind !== 'symbol' || !/^(?:0|[1-9][0-9]*)$/.test(digits.value)) {
      this.fail('Expected an unambiguous decimal integer');
    }
    this.cursor++;
    const value = Number(`${sign ? '-' : ''}${digits.value}`);
    if (!Number.isSafeInteger(value)) {
      this.fail('Integer is outside the supported range');
    }
    if (normalize && sign && sign.end !== digits.start) {
      this.validationEdits.push({ start: sign.start, end: digits.end, replacement: String(value) });
    }
    return { value, digits, sign };
  }

  private validateBlock(block: ParsedBlock): void {
    block.ranges.sort((a, b) => a.start - b.start);
    for (let i = 1; i < block.ranges.length; i++) {
      if (block.ranges[i].start <= block.ranges[i - 1].end) {
        throw new RenumberError(`Overlapping reserved or extension ranges in ${block.name}.`);
      }
    }
    const names = new Set<string>();
    const values = new Set<number>();
    const isEnum = block.block.type === 'enum';
    for (const number of block.numbers) {
      if (
        number.value < (isEnum ? MIN_ENUM : 1) ||
        number.value > (isEnum ? MAX_ENUM : MAX_FIELD) ||
        (!isEnum && number.value >= 19000 && number.value <= 19999)
      ) {
        throw new RenumberError(`Invalid number for ${block.name}.${number.name}.`);
      }
      if (
        names.has(number.name) ||
        block.reservedNames.has(number.name) ||
        block.ranges.some(range => number.value >= range.start && number.value <= range.end) ||
        (values.has(number.value) && !(isEnum && block.allowAlias))
      ) {
        throw new RenumberError(
          `Duplicate or reserved name/number in ${block.name}.${number.name}.`
        );
      }
      names.add(number.name);
      values.add(number.value);
    }
  }

  private skipStatement(): void {
    while (this.peek() && !this.is(';')) {
      if (this.is('}') || this.is(']') || this.is(')')) {
        this.fail('Incomplete statement');
      }
      if (this.is('{') || this.is('[') || this.is('(')) {
        this.skipBalanced();
      } else {
        this.cursor++;
      }
    }
    this.expect(';');
  }

  private skipDeclaration(): void {
    while (this.peek() && !this.is('{')) {
      if (this.is(';') || this.is('}')) {
        this.fail('Incomplete declaration');
      }
      this.cursor++;
    }
    this.skipBalanced();
  }

  private skipBalanced(): void {
    const pairs: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
    const first = this.peek();
    const close = first && first.kind === 'symbol' ? pairs[first.value] : undefined;
    if (!close) {
      this.fail('Expected an opening delimiter');
    }
    this.cursor++;
    while (this.peek() && !this.is(close)) {
      const token = this.peek()!;
      if (token.kind === 'symbol' && pairs[token.value]) {
        this.skipBalanced();
      } else if (token.kind === 'symbol' && ['}', ']', ')'].includes(token.value)) {
        this.fail('Mismatched delimiter');
      } else {
        this.cursor++;
      }
    }
    this.expect(close);
  }

  private identifier(): string {
    const token = this.peek();
    if (!token || token.kind !== 'identifier') {
      this.fail('Expected an identifier');
    }
    this.cursor++;
    return token.value;
  }

  private peek(ahead = 0): SourceToken | undefined {
    return this.tokens[this.cursor + ahead];
  }

  private is(value: string): boolean {
    const token = this.peek();
    return token?.kind !== 'string' && token?.value === value;
  }

  private take(value: string): boolean {
    if (!this.is(value)) {
      return false;
    }
    this.cursor++;
    return true;
  }

  private expect(value: string): SourceToken {
    if (!this.take(value)) {
      this.fail(`Expected '${value}'`);
    }
    return this.tokens[this.cursor - 1];
  }

  private fail(message: string): never {
    throw new RenumberError(`${message} at offset ${this.peek()?.start ?? this.text.length}.`);
  }
}

export function findEnclosingBlock(text: string, offset: number): ProtoBlock | undefined {
  return findAllBlocks(text)
    .filter(block => offset >= block.openBrace && offset <= block.closeBrace)
    .sort((a, b) => b.keywordStart - a.keywordStart)[0];
}

export function findAllBlocks(text: string): ProtoBlock[] {
  return readDocument(text).blocks.map(parsed => parsed.block);
}

export function computeDocumentRenumberEdits(text: string): NumericEdit[] {
  const document = readDocument(text);
  return computeValidatedEdits(
    text,
    document,
    document.blocks.map((_, index) => index)
  );
}

export function computeMessageEdits(text: string, block: ProtoBlock): NumericEdit[] {
  return block.type === 'message' ? computeBlockEdits(text, block) : [];
}

export function computeEnumEdits(text: string, block: ProtoBlock): NumericEdit[] {
  return block.type === 'enum' ? computeBlockEdits(text, block) : [];
}

function computeBlockEdits(text: string, block: ProtoBlock): NumericEdit[] {
  const document = readDocument(text);
  const index = document.blocks.findIndex(
    candidate =>
      candidate.block.keywordStart === block.keywordStart &&
      candidate.block.openBrace === block.openBrace &&
      candidate.block.closeBrace === block.closeBrace &&
      candidate.block.type === block.type
  );
  if (index < 0) {
    throw new RenumberError('The selected scope no longer matches the document.');
  }
  return computeValidatedEdits(text, document, [index]);
}

function computeValidatedEdits(
  text: string,
  document: ParsedDocument,
  indexes: number[]
): NumericEdit[] {
  const edits = indexes.flatMap(index => assignNumbers(document.blocks[index]));
  edits.sort((a, b) => a.start - b.start);
  const candidate = edits.length === 0 ? document : readDocument(applyEdits(text, edits));
  if (
    candidate.blocks.length !== document.blocks.length ||
    candidate.blocks.some(
      (block, index) =>
        block.name !== document.blocks[index].name ||
        block.block.type !== document.blocks[index].block.type ||
        block.numbers.length !== document.blocks[index].numbers.length
    ) ||
    indexes.some(index => assignNumbers(candidate.blocks[index]).length !== 0)
  ) {
    throw new RenumberError('The candidate document could not be verified.');
  }
  for (const index of indexes) {
    const block = candidate.blocks[index];
    if (
      candidate.explicitProto3 &&
      block.block.type === 'enum' &&
      block.numbers.length > 0 &&
      block.numbers[0].value !== 0
    ) {
      throw new RenumberError(`Cannot assign the required zero value in enum ${block.name}.`);
    }
  }
  return edits;
}

function assignNumbers(parsed: ParsedBlock): NumericEdit[] {
  const isEnum = parsed.block.type === 'enum';
  const maximum = isEnum ? MAX_ENUM : MAX_FIELD;
  const ranges = [...parsed.ranges, ...(isEnum ? [] : [{ start: 19000, end: 19999 }])].sort(
    (a, b) => a.start - b.start
  );
  const aliases = new Map<number, number>();
  const edits: NumericEdit[] = [];
  let next = isEnum ? 0 : 1;
  for (const number of parsed.numbers) {
    let assigned = isEnum && parsed.allowAlias ? aliases.get(number.value) : undefined;
    if (assigned === undefined) {
      for (const range of ranges) {
        if (next >= range.start && next <= range.end) {
          next = range.end + 1;
        }
      }
      if (next > maximum) {
        throw new RenumberError(`No available numbers remain in ${parsed.name}.`);
      }
      assigned = next++;
      aliases.set(number.value, assigned);
    }
    const replacement = String(assigned);
    if (number.sign && number.sign.end === number.digits.start) {
      edits.push({ start: number.sign.start, end: number.digits.end, replacement });
    } else {
      if (number.sign) {
        edits.push({ start: number.sign.start, end: number.sign.end, replacement: '' });
      }
      if (number.digits.value !== replacement) {
        edits.push({ start: number.digits.start, end: number.digits.end, replacement });
      }
    }
  }
  return edits;
}

function readDocument(text: string): ParsedDocument {
  try {
    return new RenumberParser(text).read();
  } catch (error) {
    if (error instanceof RenumberError) {
      throw error;
    }
    throw new RenumberError(`Cannot safely parse this document. ${errorMessage(error)}`);
  }
}

function applyEdits(text: string, edits: NumericEdit[]): string {
  let end = text.length;
  let result = '';
  for (const edit of [...edits].sort((a, b) => b.start - a.start)) {
    if (edit.start < 0 || edit.end > end || edit.start > edit.end) {
      throw new RenumberError('Overlapping or invalid numeric edits.');
    }
    result = edit.replacement + text.slice(edit.end, end) + result;
    end = edit.start;
  }
  return text.slice(0, end) + result;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
