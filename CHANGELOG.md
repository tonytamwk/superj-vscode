# Changelog

## 1.1.0

* Editor intelligence now runs in a SuperJ language server (`out/server.js`) instead of the extension host. Completion, go to definition, hover, references, highlights, rename, signature help, outline, workspace symbols, the Run/Debug CodeLens, `superj check` diagnostics, editor checks and Build.sj validation and completion are served over LSP. The server can also be used from other LSP editors (`node out/server.js --stdio`).
* Semantic highlighting: types (class, interface, enum, struct), type parameters, fields, enum constants, parameters, locals, methods and packages, with static, readonly (final) and SDK modifiers. Shows in themes with semantic highlighting, such as Dark+ and Dark Modern.
* Parameter-name inlay hints at call sites (`superj.inlayHints.parameterNames`: `none`, `literals` (default), `all`).
* Quick fixes: Implement missing methods; Create method, field, local variable or class from an unresolved name (types inferred from arguments and the surrounding code; a class gets the constructor its `new` call needs).
* Folding ranges: blocks, import runs, block comments, runs of line comments, `// region` markers.
* Reference and implementation counts as CodeLens above types and methods (`superj.codeLens.references`).
* VS Code integration tests: `npm run test:vscode`.
* Fixed: with check-on-type, a file renamed or moved while its buffer was open could be recreated at its old path: the type-check mirror wrote the buffer through a stale link to the real file.
* Completion: override/implement stubs for inherited methods in a class body (`@Override`, matching signature, a default return value); after `new`, one item per constructor with parameter placeholders (auto-import included).
* Build.sj links: dependency paths and workspace members open their Build.sj, git dependencies their repository page, `entry` the main class, `nativeSources` and `buildScript` the file.
* Renaming or moving `.sj` files and folders updates package declarations, imports (wildcards included), fully qualified names and the type named after a renamed file, and adds imports the move makes necessary.
* Fixed: Rename Symbol on a class named after its file failed in VS Code (the text edits were dropped after the file rename), and did not rename its constructors.
* Type hierarchy (supertypes, subtypes) and call hierarchy (incoming and outgoing calls, constructors included).
* Quick fixes: "Change to …" for misspelled classes, methods and variables; Add import / Add static import; Insert a missing `;`. Unused and repeated imports are shown faded, with Remove fixes, and **Organize Imports** sorts and cleans the import block.
* Go to Implementation (subtypes of a type, overrides of a method) and Go to Type Definition.
* Checks and indexing show progress in the status bar again.
* Errors such as `cannot find symbol: method 'x'` are underlined on the name, not on the column the compiler reports.
* `npm test`: language server tests against fixture projects.
* Unsaved edits are type-checked as you type (`superj.checkOnType`, `superj.checkOnTypeDelay`): `superj check` runs on a temporary mirror of the project in which open editors replace the files on disk.
* A parse error for a missing token (`Expected ';' but found int`) is shown at the end of the line where the token is missing, not on the next statement where the compiler reports it.
* `superj check` parse errors (`File.sj:11:5: Parse error: …`, printed without an `error:` tag) now appear in the editor.
* The extension is bundled with esbuild.

## 1.0.1

First public release: a VS Code port of the SuperJ IntelliJ plugin 1.0.1.

* Syntax highlighting, outline, completion with auto-import, navigation, rename and hover.
* `superj check` diagnostics on save, plus Build.sj manifest validation and sync.
* Run / Debug CodeLens, `superj` tasks, and Test Explorer integration for `// UNIT` suites and `@Test` cases.
* Debugging through `lldb-dap` with SuperJ data formatters. Build.sj projects are built with `superj compile --debug` where possible, and pressing F5 without a launch.json generates configurations for the project's entry points.
