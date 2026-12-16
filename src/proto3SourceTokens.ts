import { tokenize } from 'protobufjs';

export interface SourceToken {
  start: number;
  end: number;
  value: string;
  kind: 'identifier' | 'string' | 'symbol';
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
