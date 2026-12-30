# SuperJ for Visual Studio Code

Language support for [SuperJ](https://superj.dev), a stripped-down Java dialect that compiles to native code via LLVM. It is a port of the SuperJ IntelliJ plugin; the table below maps each plugin feature to its VS Code counterpart.

## Features

| IntelliJ plugin | VS Code extension |
|---|---|
| File type, syntax highlighter, commenter | `.sj` language, TextMate grammar (`arena`, `strict`, `local`, `struct`, `i128`/`i256`/`i512`, `cdouble`/`cfloat`, imaginary literals, `pure`/`noalloc`, `requires`/`ensures`/`invariant`, `// UNIT`), comment toggling, bracket matching, folding |
| Structure view, breadcrumbs | Outline view, breadcrumbs, Go to Symbol in File / Workspace |
| Completion (keywords, in-scope names, members by receiver type, imports, SDK) | Completion of locals, fields, members by inferred receiver type (chains, `this`, `super`, `new X()`, arrays), types from the workspace and the SDK with **auto-import**, `import` paths, annotations, plus snippets; **override/implement stubs** for inherited methods in a class body; after `new`, **one item per constructor** with its parameters as placeholders; **expected-type ranking**: where the code expects a type (a declaration, assignment, argument, `return`, condition or comparison), items of that type and its subtypes come first, then numeric widenings |
| Go to declaration, find usages | Go to Definition, Go to Implementation, Go to Type Definition, Hover (signature + `// doc:` comments), Find All References, highlight, Rename, Signature Help |
| Semantic highlighting, parameter hints | Semantic highlighting (types, interfaces, enums, structs, type parameters, fields, enum constants, parameters, locals, methods, packages; static, final and SDK modifiers) and parameter-name inlay hints at call sites |
| File and folder moves | Renaming or moving a `.sj` file or folder (Explorer, drag and drop) updates the `package` line, imports and qualified names elsewhere, renames the type named after a renamed file, and adds the imports the move makes necessary |
| Type and call hierarchy | **Show Type Hierarchy** (supertypes and subtypes) and **Show Call Hierarchy** (incoming and outgoing calls of methods and constructors) |
| Quick fixes, optimize imports | "Did you mean" fixes for misspelled classes, methods and variables, Add import / static import, Insert missing `;`, unused imports faded with Remove, **Organize Imports**; **Implement missing methods**; **Create method / field / local variable / class** from an unresolved name, with parameter and return types taken from the use site |
| Editor checks | **Unknown fields**: a warning on `m.count` when `m`'s type certainly has no member `count` (`superj check` misses these), with "Change to" and "Create field" fixes; **unused declarations** faded out: private fields and methods, package-private fields and methods whose name appears nowhere else in their package (sources and tests), local variables, and parameters of private methods, with Remove where it is safe (no initializer with effects). Names starting with `_` are left alone |
| Memory warnings | SuperJ has no garbage collector, so its leak warnings matter: `superj.memoryWarnings` turns on the opt-in ones (allocation in a loop, String `+` in a loop, `new` of a class with no `reset()`, …). **Use a StringBuilder**: a String accumulated in a loop (`s = s + x`, `s += x`; `W_STRING_CONCAT_LOOP`) is rewritten to append to a `StringBuilder`, with `toString()` where it is read after the loop, when nothing else uses it. **Suppress with @NoWarn** on the method, for the warnings `@NoWarn` silences. Each error and warning code links to its entry in the SuperJ manual (`$SJ_HOME/manual/diagnostics.md`), shown in a Markdown preview; **SuperJ: Explain Diagnostic Code** looks one up by name |
| Allocation hints | **SuperJ: Toggle Allocation Hints** (editor context menu) shows where escape analysis put each allocation, at the end of its line: `Point → stack`, `String → promoted out of block`, `Point → global (fallback: no-owner-record)`, and calls carved out of an `arena` block or frame region (`Main.keep ✂ carved out of an arena block`). Hover for the details (loop depth, the variable it is bound to, whether the escape was witnessed or only assumed, why a call was carved out). From `superj compile --dump-escape --report-carve-outs` over the file's project; it re-runs on save, and an edited line drops its hint until then |
| Folding | Blocks, import runs, block comments, runs of `//` comments, and `// region` … `// endregion` |
| Reference counts | "N references" above types and methods, "N implementations" above interfaces, abstract classes and abstract methods; click to peek (`superj.codeLens.references`) |
| Annotator / diagnostics | `superj check` on save (whole Build.sj project, or the single file) with errors and warnings in the editor and Problems panel; claim-layer errors (`E_CAP_DENIED`, `E_ARCH_DENIED`, `E_IMPURE`, …) are tagged |
| Build.sj manifest annotator | `capabilities` / `architecture` validation (known capability names, key/value pairs, complete-or-absent architecture), dependency path checks, manifest-key and capability completion; **links** from dependency paths and workspace members to their Build.sj, git dependencies to their repository, `entry` to the main class, `nativeSources`/`buildScript` to the file |
| Sync Build.sj + re-sync banner | **SuperJ: Sync Build.sj** indexes dependency sources (`superj sources --format=json`); a prompt appears when Build.sj changes |
| Run configurations, run line markers | ▶ Run / Debug CodeLens on every `main`; Run/Debug buttons in the editor title; `superj` tasks (build, run, check, test, clean) |
| Test runner (`// UNIT`, `@Test`) | Test Explorer and gutter ▶ for each `// UNIT` suite and `@Test` case, run through `superj test --file-filter … --case-filter …`, failures shown inline |
| LLDB debugger (`sjlldb.py`) | Debug through `lldb-dap` with SuperJ data formatters: `String` shown as text, arrays as `int[3] {1, 2, 3}` with elements, objects with their fields (header hidden), `boolean`/`char` shown natively |
| Console filter | Terminal links for `ContractViolation` and stack-frame locations (`at pkg.Cls.m(File.sj:41)`) |
| New SuperJ Class action | **SuperJ: New SuperJ Class…** (explorer context menu): class, interface, enum, struct or `// UNIT` test suite, with the package inferred from `src/`/`test/` |

## Language server

Completion, navigation, hover, rename, outline, the Run/Debug CodeLens and all diagnostics come from the **SuperJ language server** (`src/server/`), which the extension starts automatically. It is a plain [LSP](https://microsoft.github.io/language-server-protocol/) server, so other editors can use it too:

```sh
npm install && npm run compile
node out/server.js --stdio
```

It reads the `superj` configuration section (`sjHome`, `superjPath`, `checkOnSave`, `checkOnType`, `checkOnTypeDelay`, `checkArgs`, `memoryWarnings`) through `workspace/configuration`, or from `initializationOptions` when the client cannot serve configuration. It indexes the workspace folders, the SDK stubs under `$SJ_HOME/sdk/stubs`, and dependency sources after a Build.sj sync. It runs `superj check` when a file is saved, and on unsaved edits once typing pauses, and publishes the results. Besides standard LSP, it answers a few `superj/*` requests used by the extension (Build.sj sync, check now, test suites, type and file lookup, manual entries for diagnostic codes, allocation reports), listed in `src/common/protocol.ts`. Other clients can ignore them.

## Requirements

* The SuperJ toolchain. The extension finds it via, in order: the `superj.sjHome` setting, `SJ_HOME` in VS Code's environment, `SJ_HOME` from your login shell, then `superj` on `PATH`.
* For debugging: `lldb-dap` from LLVM (on `PATH`, or set `superj.lldbDapPath`).

## Settings

| Setting | Default | |
|---|---|---|
| `superj.sjHome` | `""` | SuperJ install directory (`SJ_HOME`) |
| `superj.superjPath` | `""` | `superj` executable |
| `superj.clangPath` | `""` | clang for single-file links (`--clang-path`) |
| `superj.lldbDapPath` | `""` | `lldb-dap` for debugging |
| `superj.checkOnSave` | `true` | run `superj check` on save |
| `superj.checkOnType` | `true` | check unsaved edits when typing pauses |
| `superj.checkOnTypeDelay` | `500` | milliseconds without typing before that check |
| `superj.checkArgs` | `[]` | extra `superj check` flags, e.g. `--warn-alloc-in-loop` |
| `superj.memoryWarnings` | `false` | turn on SuperJ's opt-in memory warnings for `superj check` (a project can instead list them in `Build.sj`'s `warnings`) |
| `superj.inlayHints.parameterNames` | `literals` | parameter-name hints: `none`, `literals`, `all` |
| `superj.codeLens.references` | `true` | reference and implementation counts above declarations |
| `superj.runArgs` | `[]` | program arguments for Run/Debug |

For SuperJ files the extension also sets `editor.suggest.snippetsPreventQuickSuggestions` to `true`, so Tab moves between snippet placeholders instead of accepting a suggestion (Ctrl+Space still opens suggestions there). Override it under `"[superj]"` in your settings.

## How runs work

The project is the nearest `Build.sj` in the file's folder or a parent, up to the folder opened in VS Code (a `Build.sj` above that is ignored, so open the project's root folder or one above it).

* **Inside a Build.sj project**: Run is `superj run [--main=<class>]`; Debug builds with `superj build [--main=<class>]` and launches `target/debug/<name>` under LLDB; tests run `superj test --file-filter <file> [--case-filter <case>]`.
* **A loose `.sj` file**: `superj compile <file> --sdk-path $SJ_HOME/sdk --link --output <tmp>` (with `--debug` for Debug). Files under an enclosing `src/` directory are compiled together, so imports between them resolve.

## Debug configuration

```jsonc
{
  "type": "superj",
  "request": "launch",
  "name": "Debug SuperJ file",
  "program": "${file}",          // the .sj file whose main to debug
  "mainClass": "app.Main",       // optional
  "args": [],
  "cwd": "${workspaceFolder}"
}
```

## Building from source

```sh
npm install
npm run package      # compiles and produces superj-<version>.vsix
code --install-extension superj-<version>.vsix
```

`npm test` builds, then runs the language server tests (`test/`): an LSP client drives `out/server.js` over stdio against the projects in `test/fixtures`. Tests that run `superj check` are skipped when no SuperJ toolchain is installed.

`npm run test:vscode` runs `test/vscode/suite.js` inside a real VS Code window (the installed `code`, or `$VSCODE_BIN`, with a throwaway profile), against a fresh copy of the fixtures. It covers what the stdio tests cannot: how VS Code applies edits (file moves and renames, snippets, indentation) and the client-side commands. It needs a display. On failure it keeps the workspace and VS Code's logs and prints where.

For development, open this folder in VS Code and press F5 (**Run SuperJ Extension**) to start an Extension Development Host. `npm run watch` rebuilds on change. To debug the language server, use **Attach to SuperJ Language Server** once the host is running (the server listens for an inspector on port 6009 in development).

The code is split three ways:

* `src/server/`: the language server (symbol index, resolver, LSP features, diagnostics). It does not use the VS Code API.
* `src/common/`: code shared by the server and the extension: the scanner, toolchain lookup, Build.sj parsing and the `superj/*` protocol.
* `src/*.ts`: the extension itself: starting the server, run, debug, tests, tasks and the Build.sj sync command.

## Limitations

The language server works from a structural scan of the source and SDK stubs (as the IntelliJ plugin's indexes did), not from the compiler's type checker. Overload resolution, generic type arguments and lambdas are approximated. Type errors come from `superj check`. It reads only files on disk, so to check unsaved edits the server runs it on a temporary mirror of the project (symlinks to your files, with open editors' text written in their place). Turn this off with `superj.checkOnType` if a project is too large to check on every pause.

## Contributing

Bug reports and pull requests are welcome at [github.com/tonytamwk/superj-vscode](https://github.com/tonytamwk/superj-vscode/issues).

## License

[MIT](LICENSE)
