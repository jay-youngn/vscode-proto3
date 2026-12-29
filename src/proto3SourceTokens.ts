import { tokenize } from 'protobufjs';

export interface SourceToken {
  start: number;
  end: number;
  value: string;
  kind: 'identifier' | 'string' | 'symbol';
}

export interface ProtoStringSequence {
  value: string;
  /** Original UTF-16 ranges, including each literal's quotes. */
  ranges: { start: number; end: number }[];
  nextToken: number;
}

export function readStringSequence(
  tokens: readonly SourceToken[],
  start: number
): ProtoStringSequence | undefined {
  if (tokens[start]?.kind !== 'string') return undefined;
  const ranges: ProtoStringSequence['ranges'] = [];
  let value = '';
  let nextToken = start;
  while (tokens[nextToken]?.kind === 'string') {
    const token = tokens[nextToken++];
    value += token.value;
    ranges.push({ start: token.start, end: token.end });
  }
  return { value, ranges, nextToken };
}

export interface ProtoSourceStatement {
  startToken: number;
  nextToken: number;
  complete: boolean;
}

/** Half-open root statement spans; aggregate option values remain in their statement. */
export function topLevelStatements(tokens: readonly SourceToken[]): ProtoSourceStatement[] {
  const statements: ProtoSourceStatement[] = [];
  let startToken = 0;
  let braces = 0;
  let brackets = 0;
  let parentheses = 0;
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token.kind !== 'symbol') continue;
    if (token.value === '{') braces++;
    else if (token.value === '}') braces--;
    else if (token.value === '[') brackets++;
    else if (token.value === ']') brackets--;
    else if (token.value === '(') parentheses++;
    else if (token.value === ')') parentheses--;
    const blockEnd =
      token.value === '}' &&
      tokens[startToken]?.kind === 'identifier' &&
      ['message', 'enum', 'service', 'extend'].includes(tokens[startToken].value);
    if (braces === 0 && brackets === 0 && parentheses === 0 && (token.value === ';' || blockEnd)) {
      statements.push({ startToken, nextToken: i + 1, complete: true });
      startToken = i + 1;
    }
  }
  if (startToken < tokens.length)
    statements.push({ startToken, nextToken: tokens.length, complete: false });
  return statements;
}

// Keep UTF-16 offsets into the original text, including CRLF and multi-byte comments.
export function sourceTokens(text: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  const pattern =
    /\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|[A-Za-z_][A-Za-z_0-9]*|\d+|[^\s]/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const raw = match[0];
    if (raw.startsWith('//') || raw.startsWith('/*')) {
      continue;
    }
    const quoted = raw[0] === '"' || raw[0] === "'";
    tokens.push({
      value: quoted ? tokenize.unescape(raw.slice(1, -1)) : raw,
      kind: quoted ? 'string' : /^[A-Za-z_]/.test(raw) ? 'identifier' : 'symbol',
      start: match.index,
      end: match.index + raw.length,
    });
  }
  return tokens;
}

// An unfinished field option list must stay in the tolerant editor path.
export function emptyFieldOptions(tokens: SourceToken[]): boolean {
  return tokens.some(
    (t, i) =>
      t.kind === 'symbol' &&
      t.value === '[' &&
      tokens[i + 1]?.kind === 'symbol' &&
      tokens[i + 1].value === ']' &&
      tokens[i - 1]?.kind === 'symbol' &&
      /^\d+$/.test(tokens[i - 1].value)
  );
}
