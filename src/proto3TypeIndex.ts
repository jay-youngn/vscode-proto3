import { Enum, Field, MapField, Namespace, Service, Type, parse, types } from 'protobufjs';
import { emptyFieldOptions, sourceTokens, SourceToken } from './proto3SourceTokens';

export interface ProtoSourceRange {
  /** UTF-16 source offsets; end is exclusive. */
  start: number;
  end: number;
}

export interface ProtoTypeIdentity {
  uri: string;
  fullName: string;
}

export interface ProtoFieldInfo {
  name: string;
  type: string;
  number: number;
  label?: string;
  comment?: string;
}

export interface ProtoEnumValueInfo {
  range?: ProtoSourceRange;
  name: string;
  number: number;
  comment?: string;
}

export interface ProtoTypeDeclaration extends ProtoTypeIdentity {
  kind: 'message' | 'enum';
  name: string;
  range: ProtoSourceRange;
  comment?: string;
  fields: ProtoFieldInfo[];
  values: ProtoEnumValueInfo[];
  nestedTypes: ProtoTypeDeclaration[];
}

export interface ProtoTypeUsage {
  typeName: string;
  segments?: ProtoSourceRange[];
  scope: string;
  range: ProtoSourceRange;
  kind: 'field' | 'request' | 'response' | 'extend';
  owner: string;
}

export interface ProtoImport {
  range?: ProtoSourceRange;
  ranges?: ProtoSourceRange[];
  path: string;
  kind: 'normal' | 'public' | 'weak';
}

export interface ProtoDocumentIndex {
  serviceCount?: number;
  uri: string;
  text: string;
  packageName: string;
  imports: ProtoImport[];
  types: ProtoTypeDeclaration[];
  usages: ProtoTypeUsage[];
}

interface SourceType {
  segments: ProtoSourceRange[];
  name: string;
  range: ProtoSourceRange;
  next: number;
}

interface ResolutionSymbols {
  names: Set<string>;
  declarations: Map<string, ProtoTypeDeclaration[]>;
}

const documentSymbols = new WeakMap<ProtoDocumentIndex, Set<string>>();
const documentTokens = new WeakMap<ProtoDocumentIndex, SourceToken[]>();
const resolutionCache = new WeakMap<
  ProtoDocumentIndex,
  WeakMap<readonly ProtoDocumentIndex[], ResolutionSymbols>
>();

function qualify(scope: string, name: string): string {
  return scope ? `${scope}.${name}` : name;
}

function isScalar(name: string): boolean {
  return Object.prototype.hasOwnProperty.call(types.basic, name);
}

class SourceIndexBuilder {
  private cursor = 0;
  private readonly tokens: SourceToken[];
  private readonly reflectedTypes = new Map<string, Type | Enum>();
  private readonly reflectedServices = new Map<string, Service>();
  private readonly reflectedExtensions = new Map<string, Field>();
  readonly symbols = new Set<string>();

  constructor(
    private readonly index: ProtoDocumentIndex,
    root: Namespace,
    tokens: SourceToken[]
  ) {
    this.tokens = tokens;
    documentTokens.set(index, this.tokens);
    this.collectReflection(root);
    index.serviceCount = this.reflectedServices.size;
  }

  build(): void {
    this.readMembers(this.index.packageName, 'root');
  }

  private collectReflection(namespace: Namespace): void {
    for (const reflected of namespace.nestedArray) {
      const fullName = reflected.fullName.slice(1);
      this.symbols.add(fullName);
      if (reflected instanceof Type) {
        this.reflectedTypes.set(fullName, reflected);
        for (const field of reflected.fieldsArray) {
          this.symbols.add(qualify(fullName, field.name));
        }
      } else if (reflected instanceof Enum) {
        this.reflectedTypes.set(fullName, reflected);
        for (const name of Object.keys(reflected.values)) {
          this.symbols.add(qualify(namespace.fullName.slice(1), name));
        }
      } else if (reflected instanceof Service) {
        this.reflectedServices.set(fullName, reflected);
        for (const method of reflected.methodsArray) {
          this.symbols.add(qualify(fullName, method.name));
        }
      } else if (reflected instanceof Field && reflected.extend) {
        this.reflectedExtensions.set(fullName, reflected);
      }
      if (reflected instanceof Namespace) {
        this.collectReflection(reflected);
      }
    }
  }

  private readMembers(
    scope: string,
    mode: 'root' | 'message' | 'enum' | 'service' | 'oneof' | 'extend',
    parent?: ProtoTypeDeclaration
  ): void {
    while (this.cursor < this.tokens.length) {
      const keyword = this.tokens[this.cursor].value;
      if (keyword === '}') {
        this.cursor++;
        return;
      }
      if (keyword === ';') {
        this.cursor++;
        continue;
      }
      if (mode === 'root' && keyword === 'import') {
        this.readImport();
      } else if (
        (mode === 'root' || mode === 'message') &&
        (keyword === 'message' || keyword === 'enum')
      ) {
        this.readDeclaration(scope, keyword, parent);
      } else if (mode === 'root' && keyword === 'service') {
        const name = this.tokens[this.cursor + 1];
        if (name && this.tokens[this.cursor + 2]?.value === '{') {
          this.cursor += 3;
          this.readMembers(qualify(scope, name.value), 'service');
        } else {
          this.skipStatement();
        }
      } else if (mode === 'message' && keyword === 'oneof') {
        const name = this.tokens[this.cursor + 1];
        if (name && this.tokens[this.cursor + 2]?.value === '{') {
          this.symbols.add(qualify(scope, name.value));
          this.cursor += 3;
          this.readMembers(scope, 'oneof', parent);
        } else {
          this.skipStatement();
        }
      } else if (mode === 'service' && keyword === 'rpc') {
        this.readRpc(scope);
      } else if ((mode === 'root' || mode === 'message') && keyword === 'extend') {
        this.readExtension(scope);
      } else {
        if ((mode === 'message' || mode === 'oneof') && parent) {
          this.readField(scope, parent);
        } else if (mode === 'extend') {
          this.readExtensionField(scope);
        } else if (mode === 'enum' && parent && this.tokens[this.cursor + 1]?.value === '=') {
          const value = parent.values.find(v => v.name === keyword);
          if (value) {
            const { start, end } = this.tokens[this.cursor];
            value.range = { start, end };
          }
        }
        this.skipStatement();
      }
    }
  }

  private readImport(): void {
    let at = this.cursor + 1;
    const modifier = this.tokens[at];
    const kind =
      modifier?.kind === 'identifier' && (modifier.value === 'public' || modifier.value === 'weak')
        ? modifier.value
        : 'normal';
    if (kind !== 'normal') {
      at++;
    }
    const path = this.tokens[at];
    if (path?.kind === 'string') {
      const parts = [path];
      while (this.tokens[at + parts.length]?.kind === 'string') {
        parts.push(this.tokens[at + parts.length]);
      }
      this.index.imports.push({
        path: parts.map(part => part.value).join(''),
        kind,
        range: { start: path.start, end: path.end },
        ranges: parts.map(part => ({ start: part.start, end: part.end })),
      });
    }
    this.skipStatement();
  }

  private readExtension(scope: string): void {
    const target = this.readType(this.cursor + 1);
    if (!target || this.tokens[target.next]?.value !== '{') {
      this.skipStatement();
      return;
    }
    this.addUsage(target, scope, 'extend', target.name);
    this.cursor = target.next + 1;
    this.readMembers(scope, 'extend');
  }

  private readExtensionField(scope: string): void {
    let at = this.cursor;
    if (['optional', 'required', 'repeated'].includes(this.tokens[at].value)) at++;
    const fieldType = this.readType(at);
    if (!fieldType) return;
    const name = this.tokens[fieldType.next];
    if (name?.kind !== 'identifier' || this.tokens[fieldType.next + 1]?.value !== '=') return;
    const reflected = this.reflectedExtensions.get(qualify(scope, name.value));
    this.addUsage(fieldType, scope, 'field', qualify(scope, reflected?.name ?? name.value));
  }

  private readDeclaration(
    scope: string,
    kind: 'message' | 'enum',
    parent?: ProtoTypeDeclaration
  ): void {
    const name = this.tokens[this.cursor + 1];
    const fullName = name ? qualify(scope, name.value) : '';
    const reflected = this.reflectedTypes.get(fullName);
    if (!reflected || !name || this.tokens[this.cursor + 2]?.value !== '{') {
      this.skipStatement();
      return;
    }
    const declaration: ProtoTypeDeclaration = {
      uri: this.index.uri,
      fullName,
      kind,
      name: name.value,
      range: { start: name.start, end: name.end },
      comment: reflected.comment || undefined,
      fields:
        reflected instanceof Type
          ? reflected.fieldsArray.map(field => ({
              name: field.name,
              type: field instanceof MapField ? `map<${field.keyType}, ${field.type}>` : field.type,
              number: field.id,
              label: field.repeated ? 'repeated' : field.required ? 'required' : undefined,
              comment: field.comment || undefined,
            }))
          : [],
      values:
        reflected instanceof Enum
          ? Object.entries(reflected.values).map(([name, number]) => ({
              name,
              number,
              comment: reflected.comments[name] || undefined,
            }))
          : [],
      nestedTypes: [],
    };
    this.index.types.push(declaration);
    parent?.nestedTypes.push(declaration);
    this.cursor += 3;
    this.readMembers(fullName, kind, declaration);
  }

  private readType(at: number): SourceType | undefined {
    const first = this.tokens[at];
    if (!first) {
      return undefined;
    }
    const segments: ProtoSourceRange[] = [];
    let name = '';
    if (first.value === '.') {
      name = '.';
      at++;
    }
    if (this.tokens[at]?.kind !== 'identifier') {
      return undefined;
    }
    segments.push(this.tokens[at]);
    name += this.tokens[at++].value;
    while (this.tokens[at]?.value === '.' && this.tokens[at + 1]?.kind === 'identifier') {
      segments.push(this.tokens[at + 1]);
      name += `.${this.tokens[at + 1].value}`;
      at += 2;
    }
    return {
      name,
      segments,
      range: { start: first.start, end: this.tokens[at - 1].end },
      next: at,
    };
  }

  private readField(scope: string, declaration: ProtoTypeDeclaration): void {
    let at = this.cursor;
    let label: string | undefined;
    if (['optional', 'required', 'repeated'].includes(this.tokens[at].value)) {
      label = this.tokens[at++].value;
    }
    let fieldType: SourceType | undefined;
    let map = false;
    if (this.tokens[at]?.value === 'map' && this.tokens[at + 1]?.value === '<') {
      const key = this.readType(at + 2);
      if (!key || this.tokens[key.next]?.value !== ',') {
        return;
      }
      fieldType = this.readType(key.next + 1);
      if (!fieldType || this.tokens[fieldType.next]?.value !== '>') {
        return;
      }
      at = fieldType.next + 1;
      map = true;
    } else {
      fieldType = this.readType(at);
      if (!fieldType) {
        return;
      }
      at = fieldType.next;
    }
    const name = this.tokens[at];
    const reflected = this.reflectedTypes.get(scope);
    const field = reflected instanceof Type && name ? reflected.fields[name.value] : undefined;
    if (
      !field ||
      this.tokens[at + 1]?.value !== '=' ||
      field.type !== fieldType.name ||
      field.map !== map
    ) {
      return;
    }
    const info = declaration.fields.find(candidate => candidate.name === name.value);
    if (info) {
      info.label = label;
    }
    this.addUsage(fieldType, scope, 'field', qualify(scope, field.name));
  }

  private readRpc(scope: string): void {
    const name = this.tokens[this.cursor + 1];
    const method = name ? this.reflectedServices.get(scope)?.methods[name.value] : undefined;
    let at = this.cursor + 2;
    if (!method || this.tokens[at++]?.value !== '(') {
      this.skipStatement();
      return;
    }
    if (this.tokens[at]?.value === 'stream') {
      at++;
    }
    const request = this.readType(at);
    if (
      !request ||
      this.tokens[request.next]?.value !== ')' ||
      this.tokens[request.next + 1]?.value !== 'returns' ||
      this.tokens[request.next + 2]?.value !== '('
    ) {
      this.skipStatement();
      return;
    }
    at = request.next + 3;
    if (this.tokens[at]?.value === 'stream') {
      at++;
    }
    const response = this.readType(at);
    if (
      response &&
      this.tokens[response.next]?.value === ')' &&
      request.name === method.requestType &&
      response.name === method.responseType
    ) {
      const owner = qualify(scope, method.name);
      this.addUsage(request, scope, 'request', owner);
      this.addUsage(response, scope, 'response', owner);
      this.cursor = response.next + 1;
    }
    this.skipStatement();
  }

  private addUsage(
    source: SourceType,
    scope: string,
    kind: ProtoTypeUsage['kind'],
    owner: string
  ): void {
    if (!isScalar(source.name)) {
      this.index.usages.push({
        typeName: source.name,
        segments: source.segments,
        scope,
        range: source.range,
        kind,
        owner,
      });
    }
  }

  private skipStatement(): void {
    const stack: string[] = [];
    const pairs: Record<string, string> = { '{': '}', '[': ']', '(': ')' };
    while (this.cursor < this.tokens.length) {
      const token = this.tokens[this.cursor];
      if (token.kind === 'string') {
        this.cursor++;
        continue;
      }
      if (token.value === '}' && stack.length === 0) {
        return;
      }
      this.cursor++;
      if (token.value === ';' && stack.length === 0) {
        return;
      }
      if (pairs[token.value]) {
        stack.push(pairs[token.value]);
      } else if (token.value === stack[stack.length - 1]) {
        stack.pop();
        if (token.value === '}' && stack.length === 0) {
          return;
        }
      }
    }
  }
}

export function parseProtoDocument(uri: string, text: string): ProtoDocumentIndex | undefined {
  try {
    const tokens = sourceTokens(text);
    if (emptyFieldOptions(tokens)) return undefined;
    const options = { keepCase: true, alternateCommentMode: true };
    let parsed;
    try {
      parsed = parse(text, options);
    } catch (originalError) {
      const packageDeclaration = latePackageDeclaration(text, tokens);
      if (!packageDeclaration) throw originalError;
      // protobufjs rejects a valid package after declarations; normalize only reflection input.
      const moved =
        text.slice(0, packageDeclaration.start) +
        text.slice(packageDeclaration.start, packageDeclaration.end).replace(/[^\r\n]/g, ' ') +
        text.slice(packageDeclaration.end);
      const syntax = tokens.findIndex(
        token => token.kind === 'identifier' && token.value === 'syntax'
      );
      let insertion = 0;
      if (syntax >= 0) {
        const end = tokens.findIndex((token, index) => index > syntax && token.value === ';');
        if (end >= 0) insertion = tokens[end].end;
      }
      const reflectionText =
        moved.slice(0, insertion) +
        `\npackage ${packageDeclaration.name};\n` +
        moved.slice(insertion);
      parsed = parse(reflectionText, options);
    }
    const index: ProtoDocumentIndex = {
      uri,
      text,
      packageName: parsed.package || '',
      imports: [],
      types: [],
      usages: [],
    };
    // protobufjs owns the grammar; this pass only attaches original source locations.
    const builder = new SourceIndexBuilder(index, parsed.root, tokens);
    builder.build();
    documentSymbols.set(index, builder.symbols);
    return index;
  } catch {
    return undefined;
  }

  function latePackageDeclaration(
    text: string,
    tokens: SourceToken[]
  ): { name: string; start: number; end: number } | undefined {
    let depth = 0;
    const packages: { name: string; start: number; end: number; afterDeclaration: boolean }[] = [];
    let sawDeclaration = false;
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (token.kind === 'symbol' && token.value === '{') {
        depth++;
        continue;
      }
      if (token.kind === 'symbol' && token.value === '}') {
        depth--;
        continue;
      }
      if (depth !== 0 || token.kind !== 'identifier') continue;
      if (token.value === 'package') {
        const start = token.start;
        let name = '';
        let at = i + 1;
        let expectName = true;
        while (at < tokens.length && tokens[at].value !== ';') {
          const part = tokens[at];
          if (expectName ? part.kind !== 'identifier' : part.value !== '.') return undefined;
          name += part.value;
          expectName = !expectName;
          at++;
        }
        if (!name || expectName || tokens[at]?.value !== ';') return undefined;
        packages.push({ name, start, end: tokens[at].end, afterDeclaration: sawDeclaration });
        i = at;
      } else if (
        ['message', 'enum', 'service', 'extend', 'import', 'option'].includes(token.value)
      ) {
        sawDeclaration = true;
      }
    }
    if (packages.length !== 1 || !packages[0].afterDeclaration) return undefined;
    return packages[0];
  }
}

function getResolutionSymbols(
  index: ProtoDocumentIndex,
  visible: readonly ProtoDocumentIndex[]
): ResolutionSymbols {
  let cache = resolutionCache.get(index);
  if (!cache) {
    cache = new WeakMap();
    resolutionCache.set(index, cache);
  }
  const previous = cache.get(visible);
  if (previous) {
    return previous;
  }
  const result: ResolutionSymbols = { names: new Set(), declarations: new Map() };
  const documents = new Map(visible.map(document => [document.uri, document]));
  documents.set(index.uri, index);
  for (const document of documents.values()) {
    for (const declaration of document.types) {
      let prefix = declaration.fullName;
      while (prefix) {
        result.names.add(prefix);
        prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf('.')));
      }
      const declarations = result.declarations.get(declaration.fullName) || [];
      declarations.push(declaration);
      result.declarations.set(declaration.fullName, declarations);
    }
  }
  cache.set(visible, result);
  return result;
}

export function resolveTypeUsage(
  index: ProtoDocumentIndex,
  usage: ProtoTypeUsage,
  visible: readonly ProtoDocumentIndex[]
): ProtoTypeDeclaration | undefined {
  if (isScalar(usage.typeName)) {
    return undefined;
  }
  const symbols = getResolutionSymbols(index, visible);
  const select = (name: string): ProtoTypeDeclaration | undefined => {
    const matches = symbols.declarations.get(name);
    if (!matches || matches.length !== 1) {
      return undefined;
    }
    return usage.kind === 'field' || matches[0].kind === 'message' ? matches[0] : undefined;
  };
  if (usage.typeName.startsWith('.')) {
    return select(usage.typeName.slice(1));
  }
  const first = usage.typeName.split('.')[0];
  let scope = usage.scope;
  while (true) {
    // Once the nearest first component binds, a missing suffix cannot fall back outward.
    if (symbols.names.has(qualify(scope, first))) {
      return select(qualify(scope, usage.typeName));
    }
    if (!scope) {
      return undefined;
    }
    scope = scope.slice(0, Math.max(0, scope.lastIndexOf('.')));
  }
}

export function findTypeAtOffset(
  index: ProtoDocumentIndex,
  offset: number,
  visible: readonly ProtoDocumentIndex[]
): ProtoTypeDeclaration | undefined {
  const contains = (range: ProtoSourceRange): boolean =>
    offset >= range.start && offset < range.end;
  const token = documentTokens.get(index)?.find(candidate => contains(candidate));
  if (!token || (token.kind !== 'identifier' && token.value !== '.')) {
    return undefined;
  }
  const declaration = index.types.find(type => contains(type.range));
  if (declaration) {
    return declaration;
  }
  const usage = index.usages.find(candidate => contains(candidate.range));
  return usage ? resolveTypeUsage(index, usage, visible) : undefined;
}

export function hasSymbol(index: ProtoDocumentIndex, name: string): boolean {
  return documentSymbols.get(index)?.has(name) === true;
}

// Match segments from the right so omitted package and enclosing names keep their scope.
export function boundSegments(usage: ProtoTypeUsage, resolved: ProtoTypeDeclaration) {
  const parts = resolved.fullName.split('.');
  const segments = usage.segments ?? [];
  return segments.map((range, i) => ({
    range,
    fullName: parts.slice(0, parts.length - segments.length + i + 1).join('.'),
  }));
}
