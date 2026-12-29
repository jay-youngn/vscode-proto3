'use strict';

import vscode = require('vscode');
import {
  completionContext,
  completionIndex,
  ProtoCompletionContext,
} from './proto3SyntacticScopeGuesser';
import {
  AutoImportPlan,
  importInsertion,
  Proto3AutoImport,
  shortestTypeName,
} from './proto3AutoImport';
import { ProtoDocumentIndex, ProtoTypeUsage } from './proto3TypeIndex';
import { sourceTokens } from './proto3SourceTokens';
import { Proto3TypeWorkspace } from './proto3TypeWorkspace';

const kwSyntax = createCompletionKeyword('syntax');
const kwPackage = createCompletionKeyword('package');
const kwOption = createCompletionKeyword('option');
const kwImport = createCompletionKeyword('import');
const kwMessage = createCompletionKeyword('message');
const kwEnum = createCompletionKeyword('enum');
const kwReserved = createCompletionKeyword('reserved');
const kwRpc = createCompletionKeyword('rpc');

const fileOptions = [
  createCompletionOption(
    'java_package',
    `
Sets the Java package where classes generated from this .proto will be
placed.  By default, the proto package is used, but this is often
inappropriate because proto packages do not normally start with backwards
domain names.
    `
  ),
  createCompletionOption(
    'java_outer_classname',
    `
If set, all the classes from the .proto file are wrapped in a single
outer class with the given name.  This applies to both Proto1
(equivalent to the old "--one_java_file" option) and Proto2 (where
a .proto always translates to a single class, but you may want to
explicitly choose the class name).
    `
  ),
  createCompletionOption(
    'java_multiple_files',
    `
If set true, then the Java code generator will generate a separate .java
file for each top-level message, enum, and service defined in the .proto
file.  Thus, these types will *not* be nested inside the outer class
named by java_outer_classname.  However, the outer class will still be
generated to contain the file's getDescriptor() method as well as any
top-level extensions defined in the file.
    `
  ),
  createCompletionOption(
    'java_generate_equals_and_hash',
    `
If set true, then the Java code generator will generate equals() and
hashCode() methods for all messages defined in the .proto file.
This increases generated code size, potentially substantially for large
protos, which may harm a memory-constrained application.
- In the full runtime this is a speed optimization, as the
AbstractMessage base class includes reflection-based implementations of
these methods.
- In the lite runtime, setting this option changes the semantics of
equals() and hashCode() to more closely match those of the full runtime;
the generated methods compute their results based on field values rather
than object identity. (Implementations should not assume that hashcodes
will be consistent across runtimes or versions of the protocol compiler.)
    `
  ),
  createCompletionOption(
    'java_string_check_utf8',
    `
If set true, then the Java2 code generator will generate code that
throws an exception whenever an attempt is made to assign a non-UTF-8
byte sequence to a string field.
Message reflection will do the same.
However, an extension field still accepts non-UTF-8 byte sequences.
This option has no effect on when used with the lite runtime.
    `
  ),
  createCompletionOption(
    'optimize_for',
    `
Generated classes can be optimized for speed or code size.
    `
  ),
  createCompletionOption(
    'go_package',
    `
Sets the Go package where structs generated from this .proto will be
placed. If omitted, the Go package will be derived from the following:
  - The basename of the package import path, if provided.
  - Otherwise, the package statement in the .proto file, if present.
  - Otherwise, the basename of the .proto file, without extension.
    `
  ),
  //createCompletionOption('cc_generic_services'),
  //createCompletionOption('java_generic_services'),
  //createCompletionOption('py_generic_services'),
  createCompletionOption(
    'deprecated',
    `
Is this file deprecated?
Depending on the target platform, this can emit Deprecated annotations
for everything in the file, or it will be completely ignored; in the very
least, this is a formalization for deprecating files.
    `
  ),
  createCompletionOption(
    'cc_enable_arenas',
    `
Enables the use of arenas for the proto messages in this file. This applies
only to generated classes for C++.
    `
  ),
  createCompletionOption(
    'objc_class_prefix',
    `
Sets the objective c class prefix which is prepended to all objective c
generated classes from this .proto. There is no default.
    `
  ),
  createCompletionOption(
    'csharp_namespace',
    `
Namespace for generated classes; defaults to the package.
    `
  ),
];

const msgOptions = [
  createCompletionOption(
    'message_set_wire_format',
    `
Set true to use the old proto1 MessageSet wire format for extensions.
This is provided for backwards-compatibility with the MessageSet wire
format.  You should not use this for any other reason:  It's less
efficient, has fewer features, and is more complicated.
    `
  ),
  createCompletionOption(
    'no_standard_descriptor_accessor',
    `
Disables the generation of the standard "descriptor()" accessor, which can
conflict with a field of the same name.  This is meant to make migration
from proto1 easier; new code should avoid fields named "descriptor".
    `
  ),
  createCompletionOption(
    'deprecated',
    `
Is this message deprecated?
Depending on the target platform, this can emit Deprecated annotations
for the message, or it will be completely ignored; in the very least,
this is a formalization for deprecating messages.
    `
  ),
  //createCompletionOption('map_entry', ``),
];

const fieldOptions = [
  //createCompletionOption('ctype', ``),
  createCompletionOption(
    'packed',
    `
The packed option can be enabled for repeated primitive fields to enable
a more efficient representation on the wire. Rather than repeatedly
writing the tag and type for each element, the entire array is encoded as
a single length-delimited blob. In proto3, only explicit setting it to
false will avoid using packed encoding.
    `
  ),
  createCompletionOption(
    'jstype',
    `
The jstype option determines the JavaScript type used for values of the
field.  The option is permitted only for 64 bit integral and fixed types
(int64, uint64, sint64, fixed64, sfixed64).  By default these types are
represented as JavaScript strings.  This avoids loss of precision that can
happen when a large value is converted to a floating point JavaScript
numbers.  Specifying JS_NUMBER for the jstype causes the generated
JavaScript code to use the JavaScript "number" type instead of strings.
This option is an enum to permit additional types to be added,
e.g. goog.math.Integer.
    `
  ),
  createCompletionOption(
    'lazy',
    `
Should this field be parsed lazily?  Lazy applies only to message-type
fields.  It means that when the outer message is initially parsed, the
inner message's contents will not be parsed but instead stored in encoded
form.  The inner message will actually be parsed when it is first accessed.

This is only a hint.  Implementations are free to choose whether to use
eager or lazy parsing regardless of the value of this option.  However,
setting this option true suggests that the protocol author believes that
using lazy parsing on this field is worth the additional bookkeeping
overhead typically needed to implement it.

This option does not affect the public interface of any generated code;
all method signatures remain the same.  Furthermore, thread-safety of the
interface is not affected by this option; const methods remain safe to
call from multiple threads concurrently, while non-const methods continue
to require exclusive access.


Note that implementations may choose not to check required fields within
a lazy sub-message.  That is, calling IsInitialized() on the outher message
may return true even if the inner message has missing required fields.
This is necessary because otherwise the inner message would have to be
parsed in order to perform the check, defeating the purpose of lazy
parsing.  An implementation which chooses not to check required fields
must be consistent about it.  That is, for any particular sub-message, the
implementation must either *always* check its required fields, or *never*
check its required fields, regardless of whether or not the message has
been parsed.
    `
  ),
  createCompletionOption(
    'deprecated',
    `
Is this field deprecated?
Depending on the target platform, this can emit Deprecated annotations
for accessors, or it will be completely ignored; in the very least, this
is a formalization for deprecating fields.
    `
  ),
];

const fieldDefault = createCompletionOption('default', ``);

const enumOptions = [
  createCompletionOption(
    'allow_alias',
    `
Set this option to true to allow mapping different tag names to the same
value.
    `
  ),
  createCompletionOption(
    'deprecated',
    `
Is this enum deprecated?
Depending on the target platform, this can emit Deprecated annotations
for the enum, or it will be completely ignored; in the very least, this
is a formalization for deprecating enums.
    `
  ),
];

const _enumValueOptions = [
  createCompletionOption(
    'deprecated',
    `
Is this enum value deprecated?
Depending on the target platform, this can emit Deprecated annotations
for the enum value, or it will be completely ignored; in the very least,
this is a formalization for deprecating enum values.
    `
  ),
];

const serviceOptions = [
  createCompletionOption(
    'deprecated',
    `
Is this service deprecated?
Depending on the target platform, this can emit Deprecated annotations
for the service, or it will be completely ignored; in the very least,
this is a formalization for deprecating services.
    `
  ),
];

const fieldRules = [
  createCompletionKeyword('repeated'),
  createCompletionKeyword('required'),
  createCompletionKeyword('optional'),
];

const scalarTypes = [
  createCompletionKeyword('bool', ``),
  createCompletionKeyword(
    'int32',
    `
Uses variable-length encoding.
Inefficient for encoding negative numbers – if your field is likely to have
negative values, use sint32 instead.`
  ),
  createCompletionKeyword(
    'int64',
    `
Uses variable-length encoding.
Inefficient for encoding negative numbers – if your field is likely to have
negative values, use sint64 instead.
    `
  ),
  createCompletionKeyword('uint32', `Uses variable-length encoding.`),
  createCompletionKeyword('uint64', `Uses variable-length encoding.`),
  createCompletionKeyword(
    'sint32',
    `
Uses variable-length encoding.
Signed int value.
These more efficiently encode negative numbers than regular int32s.
    `
  ),
  createCompletionKeyword(
    'sint64',
    `
Uses variable-length encoding.
Signed int value.
These more efficiently encode negative numbers than regular int64s.
    `
  ),
  createCompletionKeyword(
    'fixed32',
    `
Always four bytes.
More efficient than uint32 if values are often greater than 2^28.
    `
  ),
  createCompletionKeyword(
    'fixed64',
    `
Always eight bytes.
More efficient than uint64 if values are often greater than 2^56.
    `
  ),
  createCompletionKeyword('sfixed32', `Always four bytes.`),
  createCompletionKeyword('sfixed64', `Always eight bytes.`),
  createCompletionKeyword('float', ``),
  createCompletionKeyword('double', ``),
  createCompletionKeyword(
    'string',
    `
A string must always contain UTF-8 encoded or 7-bit ASCII text.
    `
  ),
  createCompletionKeyword(
    'bytes',
    `
May contain any arbitrary sequence of bytes.
    `
  ),
];

function createCompletionKeyword(label: string, doc?: string): vscode.CompletionItem {
  const item = new vscode.CompletionItem(label);
  item.kind = vscode.CompletionItemKind.Keyword;
  if (doc) {
    item.documentation = doc;
  }
  return item;
}

function createCompletionOption(option: string, doc: string): vscode.CompletionItem {
  const item = new vscode.CompletionItem(option);
  item.kind = vscode.CompletionItemKind.Value;
  item.documentation = doc;
  return item;
}

const mapKeys = new Set([
  'bool',
  'string',
  'int32',
  'int64',
  'uint32',
  'uint64',
  'sint32',
  'sint64',
  'fixed32',
  'fixed64',
  'sfixed32',
  'sfixed64',
]);

interface SuggestionMode {
  keywords: vscode.CompletionItem[];
  types?: ProtoTypeUsage['kind'];
}

function suggestionMode(context: ProtoCompletionContext): SuggestionMode {
  const statement =
    context.statement.replace(/\s*\.\s*/g, '.') + (!context.prefix && context.statement ? ' ' : '');
  const emptyOrPrefix = !statement || (context.prefix !== '' && statement === context.prefix);
  if (context.scope === 'root') {
    if (/^option(?:\s+\w*)?$/.test(statement)) return { keywords: fileOptions };
    if (/^import(?:\s+\w*)?$/.test(statement))
      return { keywords: ['public', 'weak'].map(word => createCompletionKeyword(word)) };
    return {
      keywords: emptyOrPrefix
        ? [
            kwSyntax,
            kwPackage,
            kwOption,
            kwImport,
            kwMessage,
            kwEnum,
            createCompletionKeyword('service'),
            createCompletionKeyword('extend'),
          ]
        : [],
    };
  }
  if (/^option(?:\s+\w*)?$/.test(statement)) {
    const options =
      context.scope === 'message'
        ? msgOptions
        : context.scope === 'enum'
          ? enumOptions
          : context.scope === 'oneof'
            ? []
            : serviceOptions;
    return { keywords: options };
  }
  if (statement.includes('[')) {
    const tail = statement
      .slice(Math.max(statement.lastIndexOf('['), statement.lastIndexOf(',')) + 1)
      .trim();
    if (!/^\w*$/.test(tail)) return { keywords: [] };
    if (context.scope === 'enum') return { keywords: _enumValueOptions };
    return {
      keywords:
        context.scope === 'message' || context.scope === 'oneof'
          ? [...fieldOptions, ...(context.syntax === 2 ? [fieldDefault] : [])]
          : [],
    };
  }
  if (context.scope === 'service') {
    const rpc = /^rpc\s+\w+\s*\(\s*(?:stream\s+)?([.\w]*)$/.exec(statement);
    const response = /^rpc\s+\w+\s*\([^)]*\)\s*returns\s*\(\s*(?:stream\s+)?([.\w]*)$/.exec(
      statement
    );
    const match = rpc || response;
    if (match && (!match[1] || context.prefix))
      return {
        keywords: /\bstream\b/.test(statement.slice(statement.lastIndexOf('(')))
          ? []
          : [createCompletionKeyword('stream')],
        types: response ? 'response' : 'request',
      };
    if (/^rpc\s+\w+\s*\([^)]*\)\s*(?:ret\w*)?$/.test(statement))
      return { keywords: [createCompletionKeyword('returns')] };
    return { keywords: emptyOrPrefix ? [kwRpc, kwOption] : [] };
  }
  if (context.scope === 'rpcbody') return { keywords: emptyOrPrefix ? [kwOption] : [] };
  if (context.scope === 'enum') return { keywords: emptyOrPrefix ? [kwOption, kwReserved] : [] };
  if (context.scope !== 'message' && context.scope !== 'oneof') return { keywords: [] };
  if (context.scope === 'message' && /^map\s*<\s*\w*$/.test(statement))
    return { keywords: scalarTypes.filter(item => mapKeys.has(String(item.label))) };
  if (context.scope === 'message' && /^map\s*<\s*\w+\s*,\s*[.\w]*$/.test(statement))
    return { keywords: scalarTypes, types: 'field' };
  const labelled = /^(optional|required|repeated)(?:\s+([.\w]*))?$/.exec(statement);
  if (labelled) {
    if (context.scope === 'oneof' || (context.syntax === 3 && labelled[1] === 'required'))
      return { keywords: [] };
    if (labelled[2] && !context.prefix) return { keywords: [] };
    return { keywords: scalarTypes, types: 'field' };
  }
  if (!emptyOrPrefix || !/^[.\w]*$/.test(statement)) return { keywords: [] };
  if (context.scope === 'oneof') return { keywords: [...scalarTypes, kwOption], types: 'field' };
  const keywords = [
    kwOption,
    kwMessage,
    kwEnum,
    kwReserved,
    createCompletionKeyword('oneof'),
    createCompletionKeyword('map'),
    ...fieldRules.filter(item => context.syntax === 2 || item.label !== 'required'),
  ];
  return {
    keywords: [...keywords, ...(context.syntax === 3 ? scalarTypes : [])],
    types: context.syntax === 3 ? 'field' : undefined,
  };
}

export class Proto3CompletionItemProvider
  implements vscode.CompletionItemProvider, vscode.Disposable
{
  private readonly imports: Proto3AutoImport;
  private disposed = false;
  private active?: { uri: string; text: string; offset: number; index: ProtoDocumentIndex };

  constructor(private readonly types: Proto3TypeWorkspace) {
    this.imports = new Proto3AutoImport(types);
  }

  public dispose(): void {
    this.disposed = true;
    this.active = undefined;
    this.imports.dispose();
  }

  public async provideCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken
  ): Promise<vscode.CompletionItem[]> {
    if (this.disposed || token.isCancellationRequested) return [];
    const text = document.getText();
    const context = completionContext(text, document.offsetAt(position));
    if (context.ignored) return [];
    const range = new vscode.Range(
      document.positionAt(context.start),
      document.positionAt(context.end)
    );
    const uri = document.uri.toString();
    const version = document.version;
    const revision = this.imports.revision;
    const current = () =>
      !this.disposed &&
      !token.isCancellationRequested &&
      document.version === version &&
      document.getText() === text &&
      this.imports.revision === revision;
    if (context.importPath !== undefined) {
      const imported = context.importPath;
      const prefix = imported.logicalPrefixBeforeCursor;
      const paths = await this.imports.importPaths(document.uri, prefix, token);
      if (!current()) return [];
      const index = completionIndex(uri, text, document.offsetAt(position));
      return paths
        .filter(
          candidate =>
            candidate.path.startsWith(prefix) &&
            candidate.path.endsWith(imported.literalSuffix) &&
            candidate.path.length >= prefix.length + imported.literalSuffix.length &&
            (candidate.directory ||
              !index.imports.some(imported => imported.path === candidate.path))
        )
        .flatMap(candidate => {
          const item = new vscode.CompletionItem(
            candidate.path,
            candidate.directory ? vscode.CompletionItemKind.Folder : vscode.CompletionItemKind.File
          );
          item.range = range;
          const remaining = candidate.path.slice(
            prefix.length,
            candidate.path.length - imported.literalSuffix.length
          );
          item.insertText = remaining
            .replace(/\\/g, '\\\\')
            .replace(new RegExp(imported.quote, 'g'), `\\${imported.quote}`)
            .replace(/\r/g, '\\r')
            .replace(/\n/g, '\\n')
            .replace(/\t/g, '\\t')
            .replace(/\0/g, '\\0');
          if (
            sourceTokens(imported.quote + item.insertText + imported.quote)[0]?.value !== remaining
          )
            return [];
          item.filterText =
            text.slice(imported.currentSegmentRange.start + 1, context.start) + item.insertText;
          return [item];
        });
    }
    const mode = suggestionMode(context);
    const result: vscode.CompletionItem[] = mode.keywords
      .filter(item => !context.prefix || String(item.label).startsWith(context.prefix))
      .map(keyword =>
        Object.assign(new vscode.CompletionItem(keyword.label, keyword.kind), keyword, { range })
      );
    if (!mode.types || !current()) return result;
    const offset = document.offsetAt(position);
    if (this.active?.uri !== uri || this.active.text !== text || this.active.offset !== offset)
      this.active = { uri, text, offset, index: completionIndex(uri, text, offset) };
    const index = this.active.index;
    const visible = await this.types.visibleFor(index, token);
    if (!current()) return [];
    const documents = [
      ...new Map([index, ...visible].map(document => [document.uri, document])).values(),
    ];
    const seen = new Set<string>();
    const ambiguous = new Set<string>();
    const addTypes = (
      candidate: ProtoDocumentIndex,
      scope: readonly ProtoDocumentIndex[],
      imported?: string
    ) => {
      for (const type of candidate.types) {
        if (imported && ambiguous.has(type.fullName)) continue;
        if (mode.types !== 'field' && type.kind !== 'message') continue;
        if (!matchesPrefix(type.name, type.fullName, context.prefix)) continue;
        const name = shortestTypeName(
          index,
          context.typeScope,
          type,
          scope,
          mode.types,
          context.prefix
        );
        if (!name) continue;
        const key = type.uri + ':' + type.fullName;
        if (seen.has(key)) continue;
        const insertion = imported ? importInsertion(text, imported) : undefined;
        if (imported && !insertion) continue;
        seen.add(key);
        const item = new vscode.CompletionItem(
          name,
          type.kind === 'message'
            ? vscode.CompletionItemKind.Struct
            : vscode.CompletionItemKind.Enum
        );
        item.insertText = name;
        item.filterText = name;
        item.range = range;
        item.detail =
          type.kind + ' ' + type.fullName + (imported ? ' — import "' + imported + '"' : '');
        item.sortText = (imported ? '2' : type.uri === uri ? '0' : '1') + name;
        if (type.comment) item.documentation = type.comment;
        if (insertion) {
          // VS Code forbids additional edits overlapping the replaced word.
          if (insertion.offset >= context.start && insertion.offset <= context.end) continue;
          item.additionalTextEdits = [
            vscode.TextEdit.insert(document.positionAt(insertion.offset), insertion.text),
          ];
        }
        result.push(item);
      }
    };
    for (const candidate of documents) addTypes(candidate, documents);
    if (
      vscode.workspace
        .getConfiguration('proto3', document.uri)
        .get<boolean>('completion.autoImport', true)
    ) {
      const candidates = await this.imports.workspaceIndexes(token);
      if (!current()) return [];
      const plans: { candidate: ProtoDocumentIndex; plan: AutoImportPlan }[] = [];
      const names = new Map<string, string>();
      for (const candidate of candidates) {
        if (!current()) return [];
        if (
          documents.some(visible => visible.uri === candidate.uri) ||
          !candidate.types.some(
            type =>
              (mode.types === 'field' || type.kind === 'message') &&
              matchesPrefix(type.name, type.fullName, context.prefix)
          )
        )
          continue;
        const plan = await this.imports.plan(index, candidate, documents, token);
        if (plan) {
          plans.push({ candidate, plan });
          for (const type of candidate.types) {
            const previous = names.get(type.fullName);
            if (previous && previous !== type.uri) ambiguous.add(type.fullName);
            names.set(type.fullName, type.uri);
          }
        }
      }
      for (const { candidate, plan } of plans) addTypes(candidate, plan.visible, plan.path);
    }
    return current() ? result : [];
  }
}

function matchesPrefix(name: string, fullName: string, prefix: string): boolean {
  return (
    !prefix ||
    name.startsWith(prefix) ||
    fullName.startsWith(prefix) ||
    fullName.includes('.' + prefix) ||
    ('.' + fullName).startsWith(prefix)
  );
}
