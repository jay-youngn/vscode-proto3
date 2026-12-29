import { Enum, Field, MapField, Namespace, Service, Type, parse, types } from 'protobufjs';
import {
  emptyFieldOptions,
  readStringSequence,
  sourceTokens,
  SourceToken,
  topLevelStatements,
} from './proto3SourceTokens';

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
  group?: true;
}

export interface ProtoTypeUsage {
  typeName: string;
  segments?: ProtoSourceRange[];
  scope: string;
  range: ProtoSourceRange;
  kind: 'field' | 'request' | 'response' | 'extend' | 'option';
  owner: string;
  extensionName?: string;
  aggregate?: AggregateContext;
  opaque?: true;
}

interface AggregateContext {
  option?: ProtoTypeUsage;
  path: (string | ProtoTypeUsage)[];
}

interface ProtoExtensionDeclaration extends ProtoTypeIdentity {
  range: ProtoSourceRange;
  scope: string;
  extendee: SourceType;
  valueType: SourceType;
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

function isSymbol(token: SourceToken | undefined, value: string): boolean {
  return token?.kind === 'symbol' && token.value === value;
}

function readSourceType(tokens: readonly SourceToken[], at: number): SourceType | undefined {
  const first = tokens[at];
  if (!first) return;
  const absolute = isSymbol(first, '.');
  if (absolute) at++;
  if (tokens[at]?.kind !== 'identifier') return;
  const segments = [tokens[at++]];
  while (isSymbol(tokens[at], '.') && tokens[at + 1]?.kind === 'identifier') {
    segments.push(tokens[at + 1]);
    at += 2;
  }
  return {
    name: (absolute ? '.' : '') + segments.map(token => token.value).join('.'),
    segments,
    range: { start: first.start, end: tokens[at - 1].end },
    next: at,
  };
}

function optionNameAt(tokens: readonly SourceToken[], at: number, aggregate: boolean) {
  const option = readSourceType(tokens, at + 1);
  if (!option || !isSymbol(tokens[option.next], aggregate ? ']' : ')')) return;
  const after = tokens[option.next + 1];
  if (after?.kind === 'symbol' && (aggregate ? [':', '{', '<'] : ['=', '.']).includes(after.value))
    return option;
}

function groupHeaderAt(tokens: readonly SourceToken[], start: number) {
  const [label, group, name, equals] = tokens.slice(start, start + 4);
  if (
    label?.kind !== 'identifier' ||
    !['optional', 'required', 'repeated'].includes(label.value) ||
    group?.kind !== 'identifier' ||
    group.value !== 'group' ||
    name?.kind !== 'identifier' ||
    !isSymbol(equals, '=')
  )
    return;
  let open = start + 4;
  if (tokens[open]?.kind !== 'symbol' || !/^\d+$/.test(tokens[open].value)) return;
  open++;
  if (
    tokens[open]?.kind === 'identifier' &&
    /^x[\da-f]+$/i.test(tokens[open].value) &&
    tokens[open - 1].value === '0' &&
    tokens[open].start === tokens[open - 1].end
  )
    open++;
  let optionsStart: number | undefined;
  if (isSymbol(tokens[open], '[')) {
    optionsStart = open;
    let depth = 0;
    do {
      if (isSymbol(tokens[open], '[')) depth++;
      if (isSymbol(tokens[open], ']')) depth--;
      open++;
    } while (depth && open < tokens.length);
  }
  if (isSymbol(tokens[open], '{')) return { name, open, optionsStart };
}

interface ResolutionSymbols {
  names: Set<string>;
  declarations: Map<string, ProtoTypeDeclaration[]>;
  extensions: Map<string, ProtoExtensionDeclaration[]>;
}

const documentSymbols = new WeakMap<ProtoDocumentIndex, Set<string>>();
const documentExtensions = new WeakMap<ProtoDocumentIndex, ProtoExtensionDeclaration[]>();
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
  readonly extensions: ProtoExtensionDeclaration[] = [];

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
    mode: 'root' | 'message' | 'enum' | 'service' | 'oneof' | 'extend' | 'rpc',
    parent?: ProtoTypeDeclaration,
    extendee?: SourceType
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
        this.readDeclaration(scope, parent);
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
      } else if (
        mode === 'message' &&
        parent &&
        ['optional', 'required', 'repeated'].includes(keyword) &&
        this.tokens[this.cursor + 1]?.value === 'group' &&
        this.tokens[this.cursor + 2]?.kind === 'identifier' &&
        this.tokens[this.cursor + 3]?.value === '='
      ) {
        this.readGroup(scope, parent);
      } else {
        if ((mode === 'message' || mode === 'oneof') && parent) {
          this.readField(scope, parent);
        } else if (mode === 'extend' && extendee) {
          this.readExtensionField(scope, extendee);
        } else if (mode === 'enum' && parent && this.tokens[this.cursor + 1]?.value === '=') {
          const value = parent.values.find(v => v.name === keyword);
          if (value) {
            const { start, end } = this.tokens[this.cursor];
            value.range = { start, end };
          }
        }
        this.skipStatement(scope);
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
    const path = readStringSequence(this.tokens, at);
    if (path) {
      this.index.imports.push({
        path: path.value,
        kind,
        range: path.ranges[0],
        ranges: path.ranges,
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
    this.readMembers(scope, 'extend', undefined, target);
  }

  private readExtensionField(scope: string, extendee: SourceType): void {
    let at = this.cursor;
    if (['optional', 'required', 'repeated'].includes(this.tokens[at].value)) at++;
    const fieldType = this.readType(at);
    if (!fieldType) return;
    const name = this.tokens[fieldType.next];
    if (name?.kind !== 'identifier' || this.tokens[fieldType.next + 1]?.value !== '=') return;
    const fullName = qualify(scope, name.value);
    const reflected = this.reflectedExtensions.get(fullName);
    if (reflected?.extend === extendee.name && reflected.type === fieldType.name) {
      this.extensions.push({
        uri: this.index.uri,
        fullName,
        range: name,
        scope,
        extendee,
        valueType: fieldType,
      });
    }
    this.addUsage(fieldType, scope, 'field', fullName);
  }

  private readGroup(scope: string, parent: ProtoTypeDeclaration): void {
    const name = this.tokens[this.cursor + 2];
    const reflectedName = name.value[0].toUpperCase() + name.value.slice(1);
    const fullName = qualify(scope, reflectedName);
    const reflected = this.reflectedTypes.get(fullName);
    const header = groupHeaderAt(this.tokens, this.cursor);
    const enclosing = this.reflectedTypes.get(scope);
    if (
      header &&
      reflected instanceof Type &&
      'group' in reflected &&
      reflected.group === true &&
      enclosing instanceof Type &&
      enclosing.fields[name.value[0].toLowerCase() + name.value.slice(1)]?.type === reflectedName
    ) {
      if (header.optionsStart !== undefined) {
        this.cursor = header.optionsStart;
        this.skipStatement(scope, header.open);
      }
      this.readReflectedDeclaration(reflected, name, fullName, header.open, parent, true);
      return;
    }
    const start = this.cursor;
    this.skipStatement(scope);
    let body = header?.open ?? start;
    while (body < this.cursor && this.tokens[body].value !== '{') body++;
    for (let at = body + 1; at < this.cursor; at++) {
      const type = this.readType(at);
      if (
        type &&
        this.tokens[type.next]?.kind === 'identifier' &&
        this.tokens[type.next + 1]?.value === '=' &&
        !isScalar(type.name)
      ) {
        this.index.usages.push({
          typeName: type.name,
          range: type.range,
          scope: fullName,
          kind: 'field',
          owner: fullName,
          opaque: true,
        });
        at = type.next;
      }
    }
  }

  private readDeclaration(scope: string, parent?: ProtoTypeDeclaration): void {
    const name = this.tokens[this.cursor + 1];
    const fullName = name ? qualify(scope, name.value) : '';
    const reflected = this.reflectedTypes.get(fullName);
    if (!reflected || !name || this.tokens[this.cursor + 2]?.value !== '{') {
      this.skipStatement();
      return;
    }
    this.readReflectedDeclaration(reflected, name, fullName, this.cursor + 2, parent);
  }

  private readReflectedDeclaration(
    reflected: Type | Enum,
    name: SourceToken,
    fullName: string,
    open: number,
    parent?: ProtoTypeDeclaration,
    group?: true
  ): void {
    const kind = reflected instanceof Type ? 'message' : 'enum';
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
      ...(group ? { group } : {}),
    };
    this.index.types.push(declaration);
    parent?.nestedTypes.push(declaration);
    this.cursor = open + 1;
    this.readMembers(fullName, kind, declaration);
  }

  private readType(at: number): SourceType | undefined {
    return readSourceType(this.tokens, at);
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
      if (declaration.group && name?.kind === 'identifier' && this.tokens[at + 1]?.value === '=') {
        this.addUsage(fieldType, scope, 'field', qualify(scope, name.value), true);
      }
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
      if (this.tokens[this.cursor]?.value === '{') {
        this.cursor++;
        this.readMembers(scope, 'rpc');
        return;
      }
    }
    this.skipStatement();
  }

  private addUsage(
    source: SourceType,
    scope: string,
    kind: ProtoTypeUsage['kind'],
    owner: string,
    opaque?: true
  ): void {
    if (!isScalar(source.name)) {
      this.index.usages.push({
        typeName: source.name,
        segments: source.segments,
        scope,
        range: source.range,
        kind,
        owner,
        ...(opaque ? { opaque } : {}),
      });
    }
  }

  private readOptionUsage(at: number, scope: string, aggregate?: AggregateContext) {
    const option = optionNameAt(this.tokens, at, !!aggregate);
    if (!option) return;
    const lastDot = option.name.lastIndexOf('.');
    const segments = option.segments.slice(0, -1);
    const usage: ProtoTypeUsage = {
      typeName: lastDot > 0 ? option.name.slice(0, lastDot) : '',
      extensionName: option.name,
      segments,
      scope,
      range: segments.length
        ? { start: option.range.start, end: segments[segments.length - 1].end }
        : option.range,
      kind: 'option',
      owner: scope,
      ...(aggregate ? { aggregate } : {}),
    };
    this.index.usages.push(usage);
    return { usage, close: option.next };
  }

  private skipStatement(scope?: string, limit = this.tokens.length): void {
    const stack: string[] = [];
    const pairs: Record<string, string> = { '{': '}', '[': ']', '(': ')', '<': '>' };
    const startsOption = this.tokens[this.cursor]?.value === 'option';
    let optionContext = startsOption;
    let directOption: ReturnType<SourceIndexBuilder['readOptionUsage']>;
    const aggregates: { depth: number; context: AggregateContext }[] = [];
    const lists = new Map<number, AggregateContext>();
    const extensionKeys = new Map<number, ProtoTypeUsage>();
    while (this.cursor < limit) {
      const token = this.tokens[this.cursor];
      if (token.kind === 'string') {
        this.cursor++;
        continue;
      }
      if (token.value === '}' && stack.length === 0) {
        return;
      }
      if (scope !== undefined) {
        if (token.value === '[' && stack.length === 0) optionContext = true;
        const previous = this.tokens[this.cursor - 1];
        if (
          token.value === '(' &&
          optionContext &&
          ((startsOption &&
            !stack.length &&
            (previous?.value === 'option' || isSymbol(previous, '.'))) ||
            (stack.length === 1 && stack[0] === ']' && ['[', ',', '.'].includes(previous?.value)))
        )
          directOption = this.readOptionUsage(this.cursor, scope);
        const containing = aggregates[aggregates.length - 1]?.context;
        const childContext = (parent: AggregateContext): AggregateContext => {
          const property = this.cursor - (isSymbol(previous, ':') ? 2 : 1);
          const key = extensionKeys.get(property);
          const field = this.tokens[property];
          return key || field?.kind === 'identifier'
            ? { option: parent.option, path: [...parent.path, key ?? field.value] }
            : { path: [] };
        };
        if (token.value === '[' && containing) {
          const key = this.readOptionUsage(this.cursor, scope, containing);
          if (key) extensionKeys.set(key.close, key.usage);
          else if (isSymbol(previous, ':')) lists.set(stack.length + 1, childContext(containing));
        }
        if (optionContext && (token.value === '{' || token.value === '<')) {
          let context: AggregateContext | undefined;
          if (containing) {
            context = lists.get(stack.length) ?? childContext(containing);
          } else if (isSymbol(previous, '=')) {
            const path: string[] = [];
            let at = (directOption?.close ?? this.cursor) + 1;
            while (isSymbol(this.tokens[at], '.') && this.tokens[at + 1]?.kind === 'identifier') {
              path.push(this.tokens[at + 1].value);
              at += 2;
            }
            context = { option: at === this.cursor - 1 ? directOption?.usage : undefined, path };
          }
          if (context) aggregates.push({ depth: stack.length + 1, context });
        }
      }
      this.cursor++;
      if (token.value === ';' && stack.length === 0) {
        return;
      }
      if (pairs[token.value]) {
        stack.push(pairs[token.value]);
      } else if (token.value === stack[stack.length - 1]) {
        if (aggregates[aggregates.length - 1]?.depth === stack.length) aggregates.pop();
        lists.delete(stack.length);
        stack.pop();
        if (token.value === '}' && stack.length === 0 && !startsOption) {
          return;
        }
      }
    }
  }
}

function reflectionOptionEdits(text: string, tokens: SourceToken[]) {
  const edits: (ProtoSourceRange & { value: string })[] = [];
  const groups: ProtoSourceRange[] = [];
  const aggregateDelimiters: string[] = [];
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    const previous = tokens[at - 1];
    if (token.kind === 'identifier' && ['optional', 'required', 'repeated'].includes(token.value)) {
      const group = groupHeaderAt(tokens, at);
      if (group?.optionsStart !== undefined)
        groups.push({ start: tokens[group.optionsStart].start, end: tokens[group.open - 1].end });
    }
    if (isSymbol(token, '{') && (aggregateDelimiters.length || isSymbol(previous, '='))) {
      aggregateDelimiters.push('}');
    } else if (aggregateDelimiters.length && isSymbol(token, '<')) {
      aggregateDelimiters.push('>');
      edits.push({ ...token, value: '{' });
    } else if (isSymbol(token, aggregateDelimiters[aggregateDelimiters.length - 1])) {
      aggregateDelimiters.pop();
      if (token.value === '>') edits.push({ ...token, value: '}' });
    }
    if (aggregateDelimiters.length && isSymbol(token, '[')) {
      const option = optionNameAt(tokens, at, true);
      if (option) {
        // protobufjs rejects text-format extension keys. Reflection only needs the
        // declarations; the source scanner still indexes the untouched extension name.
        const end = tokens[option.next].end;
        const value = text.slice(token.start, end).replace(/[^\r\n]/g, ' ');
        edits.push({ start: token.start, end, value: 'x' + value.slice(1) });
      }
    } else if (
      isSymbol(token, '(') &&
      ((previous?.kind === 'identifier' && previous.value === 'option') ||
        isSymbol(previous, '[') ||
        isSymbol(previous, ',') ||
        isSymbol(previous, '.'))
    ) {
      const option = optionNameAt(tokens, at, false);
      if (option) {
        const { start, end } = option.range;
        const raw = text.slice(start, end);
        if (raw !== option.name) {
          edits.push({
            start,
            end,
            value:
              option.name + raw.replace(/[^\r\n]/g, '').padEnd(raw.length - option.name.length),
          });
        }
      }
    }
  }
  for (const group of groups.sort((a, b) => b.start - a.start)) {
    let inline = text.slice(group.start, group.end);
    for (const edit of edits
      .filter(edit => edit.start >= group.start && edit.end <= group.end)
      .sort((a, b) => b.start - a.start)) {
      inline =
        inline.slice(0, edit.start - group.start) +
        edit.value +
        inline.slice(edit.end - group.start);
      edits.splice(edits.indexOf(edit), 1);
    }
    // Group field options use the same grammar as other inline field options.
    parse(`syntax="proto2"; message GroupOptions { optional string field = 1 ${inline}; }`);
    edits.push({
      ...group,
      value: text.slice(group.start, group.end).replace(/[^\r\n]/g, ' '),
    });
  }
  return edits;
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
      const sourcePackage = sourcePackageDeclaration(tokens);
      const packageDeclaration = sourcePackage?.afterDeclaration ? sourcePackage : undefined;
      const edits = reflectionOptionEdits(text, tokens);
      if (!packageDeclaration && !edits.length) throw originalError;
      if (packageDeclaration) {
        const { start, end, headerEnd, name } = packageDeclaration;
        edits.push({
          start,
          end,
          value: text.slice(start, end).replace(/[^\r\n]/g, ' '),
        });
        edits.push({ start: headerEnd, end: headerEnd, value: `\npackage ${name};\n` });
      }
      let reflectionText = text;
      for (const { start, end, value } of edits.sort((a, b) => b.start - a.start)) {
        reflectionText = reflectionText.slice(0, start) + value + reflectionText.slice(end);
      }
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
    documentExtensions.set(index, builder.extensions);
    return index;
  } catch {
    return undefined;
  }
}

export function sourcePackageDeclaration(tokens: readonly SourceToken[]) {
  let result:
    | (ProtoSourceRange & { name: string; afterDeclaration: boolean; headerEnd: number })
    | undefined;
  let sawDeclaration = false;
  let headerEnd = 0;
  for (const { startToken, nextToken, complete } of topLevelStatements(tokens)) {
    const token = tokens[startToken];
    if (token.kind !== 'identifier') continue;
    if (token.value === 'package') {
      const name = readSourceType(tokens, startToken + 1);
      const end = tokens[nextToken - 1];
      if (
        result ||
        !complete ||
        !name ||
        name.name.startsWith('.') ||
        name.next !== nextToken - 1 ||
        !isSymbol(end, ';')
      )
        return;
      result = {
        name: name.name,
        start: token.start,
        end: end.end,
        afterDeclaration: sawDeclaration,
        headerEnd,
      };
    } else if (
      !sawDeclaration &&
      complete &&
      (token.value === 'syntax' || token.value === 'edition')
    ) {
      headerEnd = tokens[nextToken - 1].end;
    } else if (['message', 'enum', 'service', 'extend', 'import', 'option'].includes(token.value)) {
      sawDeclaration = true;
    }
  }
  return result;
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
  const result: ResolutionSymbols = {
    names: new Set(),
    declarations: new Map(),
    extensions: new Map(),
  };
  const documents = new Map(visible.map(document => [document.uri, document]));
  documents.set(index.uri, index);
  for (const document of documents.values()) {
    for (const extension of documentExtensions.get(document) ?? []) {
      const extensions = result.extensions.get(extension.fullName) ?? [];
      extensions.push(extension);
      result.extensions.set(extension.fullName, extensions);
    }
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

export function resolveOptionExtension(
  index: ProtoDocumentIndex,
  usage: ProtoTypeUsage,
  visible: readonly ProtoDocumentIndex[]
): ProtoExtensionDeclaration | undefined {
  const name = usage.extensionName;
  if (!name) return;
  const { extensions } = getResolutionSymbols(index, visible);
  const select = (fullName: string) => {
    const candidates = extensions.get(fullName);
    return candidates?.length === 1 ? candidates[0] : undefined;
  };
  if (usage.aggregate) {
    const lookup = (uri: string, typeName: string, scope: string) => {
      const source = uri === index.uri ? index : visible.find(document => document.uri === uri);
      return (
        source &&
        resolveTypeUsage(
          source,
          { typeName, scope, kind: 'field', owner: '', range: usage.range },
          visible
        )
      );
    };
    const valueType = (ext: ProtoExtensionDeclaration) =>
      lookup(ext.uri, ext.valueType.name, ext.scope);
    const root =
      usage.aggregate.option && resolveOptionExtension(index, usage.aggregate.option, visible);
    let parent = root && valueType(root);
    for (const edge of usage.aggregate.path) {
      if (!parent) return;
      if (typeof edge === 'string') {
        const field = parent.fields.find(field => field.name === edge);
        parent = field && lookup(parent.uri, field.type, parent.fullName);
      } else {
        const extension = resolveOptionExtension(index, edge, visible);
        parent = extension && valueType(extension);
      }
    }
    if (!parent || name.startsWith('.')) return;
    // Text-format extension names are relative to the extendee's enclosing
    // scope, not the source file that contains the option.
    let scope = parent.fullName;
    while (scope) {
      scope = scope.slice(0, Math.max(0, scope.lastIndexOf('.')));
      const candidates = extensions.get(qualify(scope, name));
      if (candidates?.length) {
        const matches = candidates.filter(extension => {
          const extendee = lookup(extension.uri, extension.extendee.name, extension.scope);
          return extendee?.uri === parent?.uri && extendee?.fullName === parent?.fullName;
        });
        if (matches.length) return matches.length === 1 ? matches[0] : undefined;
      }
    }
    return;
  }
  if (name.startsWith('.')) return select(name.slice(1));
  let scope = usage.scope;
  while (true) {
    const fullName = qualify(scope, name);
    if (extensions.has(fullName)) return select(fullName);
    if (!scope) return;
    scope = scope.slice(0, Math.max(0, scope.lastIndexOf('.')));
  }
}

export function resolveTypeUsage(
  index: ProtoDocumentIndex,
  usage: ProtoTypeUsage,
  visible: readonly ProtoDocumentIndex[]
): ProtoTypeDeclaration | undefined {
  if (usage.opaque) return undefined;
  if (usage.kind === 'option') {
    const extension = resolveOptionExtension(index, usage, visible);
    const owner =
      extension && getResolutionSymbols(index, visible).declarations.get(extension.scope);
    return owner?.length === 1 && owner[0].uri === extension?.uri ? owner[0] : undefined;
  }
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
  if (!usage) return;
  const resolved = resolveTypeUsage(index, usage, visible);
  if (usage.kind !== 'option' || !resolved) return resolved;
  const segment = boundSegments(usage, resolved).find(candidate => contains(candidate.range));
  return visible
    .find(document => document.uri === resolved.uri)
    ?.types.find(type => type.fullName === segment?.fullName);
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
