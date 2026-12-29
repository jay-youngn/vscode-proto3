# vscode-proto3-next

[![Version](https://img.shields.io/visual-studio-marketplace/v/jay-youngn.vscode-proto3-next?label=VS%20Code%20Marketplace)](https://marketplace.visualstudio.com/items?itemName=jay-youngn.vscode-proto3-next)
[![Installs](https://img.shields.io/visual-studio-marketplace/i/jay-youngn.vscode-proto3-next)](https://marketplace.visualstudio.com/items?itemName=jay-youngn.vscode-proto3-next)
[![License](https://img.shields.io/badge/license-MIT-green.svg)](https://github.com/jay-youngn/vscode-proto3/blob/master/LICENSE.txt)

Edit Protocol Buffers in VS Code with automatic imports, inline type previews and workspace-wide navigation.
Trace a message from an RPC to its definition, find where it's used and rename it across files.

Built on [vscode-proto3](https://github.com/zxh0/vscode-proto3) with thanks to zxh0.

[What's New](#-whats-new-in-next) · [Quick Start](#-quick-start) · [Configuration](#-configuration) ·
[Release Notes](#-release-notes) · [Development](#development-and-packaging) ·
[Original Features](#-original-features-inherited-from-vscode-proto3)

## ✨ What's New in Next

This overview covers the current source tree. Some features may not yet be in the Marketplace release.

### Smart Completion and Auto Import

Get suggestions for nested types, map keys, RPC request and response types, and import paths.
Select a type from another workspace file to add its missing `import` automatically.
To limit suggestions to types already in scope, set `"proto3.completion.autoImport": false` in VS Code settings.

### Go to Definition and Find References

Press `F12` on a type in a field or RPC signature to open its definition. Press it again on the message
declaration to find fields and RPCs that use that message directly. By default, VS Code opens a single
reference directly and shows multiple references in Peek.

<details>
<summary>Search scope and navigation settings</summary>

Search covers all workspace folders and open Proto documents, including unsaved edits. External include paths
resolve dependencies but aren't searched for callers. Files with syntax errors are skipped until they parse.

For example, if `CreateOrderRequest` contains an `Address` field, searching for `Address` finds that field.
The RPC that takes `CreateOrderRequest` appears when you search for `CreateOrderRequest`.

On declarations, VS Code follows `editor.gotoLocation.alternativeDefinitionCommand`
(default `editor.action.goToReferences`) and your navigation settings.

</details>

### Rich Hover Preview

Hover over a message or enum to see its definition, field numbers and multiline comments.
Nested type summaries show field, nested type and enum value counts. Click a nested type to open its definition.

### Import Resolution

Completion, hover, definitions and references use the same [include paths](#import-paths) as `protoc`.
Configure them once for projects that share schemas across directories.

### Workspace Refactoring

Rename a message or enum across workspace files, including unopened files. The extension checks for name
collisions and stops the rename if it can't verify a relevant reference. See [Refactoring](#refactoring) for limits.

### Unsaved Documents

Type completion, hover, definitions and references work before the first save.
Save the file before running a workspace rename or compiler command.

### Compilation and Validation

Validate schemas on save independently of code generation. For projects with an existing build process,
you can run a [VS Code task](#project-build-tasks) from **Compile All Protos**.

## 🚀 Quick Start

### Installation

1. Install [vscode-proto3-next](https://marketplace.visualstudio.com/items?itemName=jay-youngn.vscode-proto3-next).
2. Open your project folder in VS Code and select a `.proto` file.
3. Hover over a field's message type to preview it, then press `F12` to open its definition.

### Basic Configuration

If your imports are relative to the workspace root, you can start navigating without any settings.
If `import "common/address.proto";` refers to `proto/common/address.proto` in your project,
add the `proto` directory to `.vscode/settings.json` as an include path.

```json
{
  "protoc": {
    "options": ["--proto_path=${workspaceFolder}/proto"]
  }
}
```

### Common Shortcuts

| Action | Default shortcut |
| --- | --- |
| Go to a type definition or find references from a message declaration | `F12` or `Cmd+Click` (macOS) / `Ctrl+Click` (Windows/Linux) |
| Find All References from a declaration or a use | `Shift+F12` |
| Rename a message or enum | `F2` |

## 🔧 Configuration

### Import Paths

Add one `--proto_path` or `-I` entry per include directory in `protoc.options`.
See [Extension Settings](#extension-settings) for a multi-directory example and
[In-Line Variables](#in-line-variables) for workspace and environment variables.

### Compiler Settings

For validation and compilation, install `protoc` and put it on your `PATH` or set `path` in the `protoc` object.
Validation on save is on by default. To generate code on save, add an output option such as `--java_out=gen/java`
and enable `compile_on_save`. See [all compiler settings and defaults](#fields).

### Project Build Tasks

Set `build_task` in the `protoc` object to the label of a VS Code task in a trusted workspace.
Only **proto3: Compile All Protos** runs the task. Single-file and save-time compilation use `protoc` directly.
See [Project builds with Make](#project-builds-with-make) for a complete example.

## 📚 Release Notes

[CHANGELOG.md](CHANGELOG.md)

## Development and Packaging

<details>
<summary>Build, test and package the extension</summary>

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

</details>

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
