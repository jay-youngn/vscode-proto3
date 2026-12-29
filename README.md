# vscode-proto3-next

[![Version](https://img.shields.io/visual-studio-marketplace/v/jay-youngn.vscode-proto3-next?label=VS%20Code%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=jay-youngn.vscode-proto3-next)
[![Installs](https://img.shields.io/visual-studio-marketplace/i/jay-youngn.vscode-proto3-next)](https://marketplace.visualstudio.com/items?itemName=jay-youngn.vscode-proto3-next)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](https://github.com/jay-youngn/vscode-proto3/blob/master/LICENSE.txt)

Protobuf 3 support for Visual Studio Code

> Thanks to the original [zxh0/vscode-proto3](https://github.com/zxh0/vscode-proto3) extension.
> This is an excellent and concise extension in VSCode, and it is well worth our continuous effort to make small optimizations.

## ✨ New Features

This extension extends the original functionality with significant improvements:

- **Import resolution** uses the configured include paths for definitions, hover, references and completion.
- **Unsaved Proto documents** support type completion, definitions, references and hover before the first save.
  Workspace rename and compiler commands remain limited to saved files.
- **Rich Hover Support**:
  - **Definition Preview**: Hover over message or enum types to view their complete definition, including fields and numbers.
  - **Nested Structures**: Click nested message and enum names to jump to their definitions.
    Summaries show direct field counts, nested type counts, and enum value counts.
  - **Formatted Documentation**: Comments are beautifully formatted, preserving multi-line structures.
- **Find References**: Cmd+click (macOS) or Ctrl+click (Windows/Linux) a message declaration name
  to find its direct field and RPC request/response references. F12 on the declaration uses the same native action.
  Type names in fields and RPC signatures still navigate to their definitions.
  Shift+F12 and **Find All References** remain available at either location.
  With VS Code's default navigation settings, one reference opens directly and multiple references open in Peek.

Declaration navigation follows `editor.gotoLocation.alternativeDefinitionCommand`
(default: `editor.action.goToReferences`) and respects custom editor navigation settings.

Reference searches cover all workspace folders and open Proto documents, including unsaved changes.
External `protoc.options` import paths resolve dependencies but are not searched for callers.
References are direct: a nested field type does not inherit the RPC references of its enclosing request or response.
Files with incomplete or invalid syntax are skipped until they can be parsed; other files remain searchable.

## 📚 Release Notes

See [CHANGELOG.md](CHANGELOG.md)

## Development and Packaging

Use Node.js 18 or newer and install dependencies with `npm ci`.

- `npm run build` compiles TypeScript and creates a development bundle with a source map.
- `npm run typecheck` checks types without emitting files.
- `npm test` and `npm run test:coverage` run the existing Mocha suite.
- F5 starts the extension with bundle and type-check watchers.
- `npm run package:vsix` creates a minified production VSIX and validates its file list.
- `npm run test:vsix` tests that VSIX in an isolated Extension Development Host.

The package contains one JavaScript bundle and required extension resources.
Bundled dependency licenses and copyright notices are generated in
`dist/THIRD_PARTY_NOTICES.txt`. Source maps are included only in development builds.

The packaged tests download VS Code by default. Set `VSCODE_EXECUTABLE_PATH` to an
existing VS Code executable to use a local installation, or `VSCODE_VERSION` to
choose a test version. On macOS, the executable is typically
`/Applications/Visual Studio Code.app/Contents/MacOS/Code` (or `Electron` on older versions).

-----

## 🧩 Original Features (Inherited from vscode-proto3)

### VSCode Commands

_By default **ctrl-shift-p** opens the command prompt._

| Command | Description |
| --------- | ------------- |
| `proto3: Compile All Protos` | Runs the configured project task or compiles the selected folder using `protoc.options`. |
| `proto3: Compile This Proto` | Compiles the active proto using [configurations](#extension-settings) defined with `protoc.options`. |
| `proto3: Renumber Fields/Enum Values` | Renumbers the innermost message or enum at the cursor. |

### Features

- Syntax highlighting
- Syntax validation
- Code snippets
- Code completion
- Code formatting
- Brace matching
- Line and block commenting
- Compilation

#### Syntax Highlighting

The grammar is written in tmLanguage JSON format.

#### Syntax Validation

Save validation runs protoc with temporary descriptor output and removes it afterwards.
Set `path` inside the `protoc` object if protoc is unavailable on PATH.
Set `validate_on_save` to false to disable checking independently of generation.

#### Refactoring

F2 renames message and enum types in workspace files, including references in RPCs, proto2 group
bodies, and custom option qualifiers. It checks for collisions and refuses the whole rename when
it cannot verify a relevant reference. Fields, methods, enum members, group declarations, and
declarations in external dependencies are outside this operation.

**Changing field or enum numbers can break compatibility with deployed clients and stored data.**
Use renumbering only on unpublished schemas. The manual command acts on the innermost message or enum.
Save-time renumbering is opt-in and processes the entire document. Both skip reserved and extension
ranges, keep aliases together, and stop on unsupported syntax or unsafe input.

#### Extension Settings

Example settings for a project with multiple include directories follow.

```json
{
    "protoc": {
        "path": "/path/to/protoc",
        "compile_on_save": false,
        "options": [
            "--proto_path=protos/v3",
            "--proto_path=protos/v2",
            "--proto_path=${workspaceRoot}/proto",
            "--proto_path=${env.GOPATH}/src",
            "--java_out=gen/java"
        ]
    }
}
```

##### Fields

The possible fields under the `protoc` extension settings which can be defined in a `settings.json` file.

| Field | Type | Default | Description |
| ---------------- | -------- | ---------------- | ------------------------------------------------------------------------------ |
| path | string | _protoc in PATH_ | Path to protoc. Defaults to protoc in PATH if omitted. |
| validate_on_save | boolean | true | Check the saved file with protoc without generating code. |
| renumber_on_save | boolean | false | Renumber all messages and enums on save. |
| build_task | string | empty | Task name for manual Compile All Protos. |
| compile_on_save | boolean | false | On `.proto` file save, compiles to `--*_out` location within `options` |
| compile_all_path | string | Workspace Root | Search Path for `Compile All Protos` action. Defaults to the Workspace Root |
| use_absolute_path | boolean | false | Set `true` for `compile_all_path` search files using absolute path |
| options | string[] | [] | protoc compiler arguments/flags, required for proto validation and compilation |

##### Project builds with Make

For projects with versioned dependencies, multiple generators or post-processing, keep those
steps in the existing Makefile. Add a task to `.vscode/tasks.json` in the project folder.

```json
{
  "version": "2.0.0",
  "tasks": [
    {
      "label": "Generate Proto",
      "type": "process",
      "command": "make",
      "args": ["api"],
      "options": { "cwd": "${workspaceFolder}" },
      "problemMatcher": []
    }
  ]
}
```

Use the same task label in `.vscode/settings.json`. Adapt these include roots to the local checkout
of your shared schemas. They drive editor navigation and completion independently of Make.

```json
{
  "protoc": {
    "build_task": "Generate Proto",
    "compile_on_save": false,
    "validate_on_save": false,
    "renumber_on_save": false,
    "options": [
      "--proto_path=${workspaceFolder}",
      "--proto_path=${workspaceFolder}/pkg",
      "--proto_path=${env.HOME}/workspace/shared/protobuf/src",
      "--proto_path=${env.HOME}/workspace/shared/protobuf/third_party"
    ]
  }
}
```

Only **Compile All Protos** starts this task. The active folder takes precedence over workspace tasks.
Missing or ambiguous bindings stop the command. Single-file and save compilation always call protoc
directly and require their own output options. Only run build tasks from a trusted workspace.

##### In-Line Variables

These variables can be used to inject variables strings within the `protoc` extension configurations. See above for examples.

| Variable      | Description                              |
| ------------- | ---------------------------------------- |
| config.*      | Refer settings items in ``Preferences``. |
| env.*         | Refer environment variable.              |
| workspaceRoot | Returns current workspace root path.     |

Include roots support `-Idir`, `-I dir`, `--proto_path=dir` and `--proto_path dir`.
Supply separate arguments as separate array items. Search order is folder, workspace, then user settings.
The default root is the owning workspace folder or the parent directory of a standalone file.
Use `${workspaceFolder}`, `${workspaceFolder:name}`, `${env:HOME}` or `${config:key}` as alternatives.

#### Code Completion

Completion follows the cursor context, including map keys, RPC messages, nested types and import paths.
When an import path uses adjacent quoted segments, completion edits only the active segment.
Selecting a workspace type can add its import. Set `"proto3.completion.autoImport": false` at the top
level of settings to limit type suggestions to visible declarations. External dependencies are resolved
through imports and include paths.

#### Code Snippets

| prefix | body                                           |
| ------ | ---------------------------------------------- |
| sp2    | `syntax = "proto2";`                           |
| sp3    | `syntax = "proto3";`                           |
| pkg    | `package package.name;`                        |
| imp    | `import "path/to/other/protos.proto";`         |
| ojp    | `option java_package = "java.package.name";`   |
| ojoc   | `option java_outer_classname = "ClassName";`   |
| o4s    | `option optimize_for = SPEED;`                 |
| o4cs   | `option optimize_for = CODE_SIZE;`             |
| o4lr   | `option optimize_for = LITE_RUNTIME;`          |
| odep   | `option deprecated = true;`                    |
| oaa    | `option allow_alias = true;`                   |
| msg    | `message MessageName {}`                       |
| fbo    | `bool field_name = tag;`                       |
| fi32   | `int32 field_name = tag;`                      |
| fi64   | `int64 field_name = tag;`                      |
| fu32   | `uint32 field_name = tag;`                     |
| fu64   | `uint64 field_name = tag;`                     |
| fs32   | `sint32 field_name = tag;`                     |
| fs64   | `sint64 field_name = tag;`                     |
| ff32   | `fixed32 field_name = tag;`                    |
| ff64   | `fixed64 field_name = tag;`                    |
| fsf32  | `sfixed32 field_name = tag;`                   |
| fsf64  | `sfixed64 field_name = tag;`                   |
| ffl    | `float field_name = tag;`                      |
| fdo    | `double field_name = tag;`                     |
| fst    | `string field_name = tag;`                     |
| fby    | `bytes field_name = tag;`                      |
| fm     | `map<key, val> field_name = tag;`              |
| foo    | `oneof name {}`                                |
| en     | `enum EnumName {}`                             |
| sv     | `service ServiceName {}`                       |
| rpc    | `rpc MethodName (Request) returns (Response);` |

#### Google API Design Guide

The following snippets are based on
[Google API Design Guide](https://cloud.google.com/apis/design/).

| prefix | reference                                                                 |
| ------ | ------------------------------------------------------------------------- |
| svgapi | [Standard Methods](https://cloud.google.com/apis/design/standard_methods) |

### Code Formatting

Support "Format Document" if `clang-format` is in path, including custom `style` options.

The default style is `file`. Configure `clang-format.style` in VS Code for custom styles or presets.

#### Example usage

`"clang-format.style": "google"`

This is the equivalent of executing `clang-format -style=google` from the shell.

With multiple formatting options

`"clang-format.style": "{ IndentWidth: 4, BasedOnStyle: google, AlignConsecutiveAssignments: true }"`

For further formatting options refer to the [official `clang-format` documentation](https://clang.llvm.org/docs/ClangFormatStyleOptions.html)

### Known Issues

Auto-completion does not work in some situations.

If clang-format is unavailable on PATH, set `clang-format.executable` to the executable's full path.
Formatting errors leave the document intact.
