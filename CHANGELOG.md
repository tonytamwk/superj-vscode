# Changelog

## Unreleased

* Memory warnings. SuperJ has no garbage collector, so its leak warnings matter:
  * The new setting `superj.memoryWarnings` turns on the opt-in ones (`--warn-alloc-in-loop`, `--warn-no-reset-in-loop`, `--warn-string-concat-in-loop`, `--warn-scratch-length`, `--warn-static-scratch-in-loop`, `--warn-retained`).
  * **Use a StringBuilder** rewrites a String accumulated in a loop (`s = s + x` / `s += x`, `W_STRING_CONCAT_LOOP`) to append to a `StringBuilder`, with `toString()` where it is read after the loop. It is offered only where nothing else uses the variable, so the result means the same.
  * **Suppress with @NoWarn** on the method, for the warnings `@NoWarn` silences.
* Allocation hints. **SuperJ: Toggle Allocation Hints** (editor context menu) shows where each allocation in the file goes, at the end of its line: `Point → stack`, `String → promoted out of block`, `Point → global (fallback: no-owner-record)`. It also shows calls carved out of an `arena` block or frame region: `Main.keep ✂ carved out of an arena block`.
  * Hover a hint for the loop depth, the variable the allocation is bound to, whether its escape was witnessed or only assumed, and why a call was carved out.
  * The hints come from `superj compile --dump-escape --report-carve-outs` over the file's project (with `test/support/` for test suites). They re-run on save, and an edited line drops its hint until then.
* Error and warning codes link to the SuperJ manual: click `W_STRING_CONCAT_LOOP` in the Problems panel or hover to read its entry from `$SJ_HOME/manual/diagnostics.md` in a Markdown preview. **SuperJ: Explain Diagnostic Code** looks one up by name.

## 1.1.5

* `import static`: bare names it brings in (fields, enum constants, inherited statics and methods, as SuperJ 1.3.12444 allows) now get hover, go to definition, references, highlighting and completion. A named import shadows an on-demand `.*` one, as in SuperJ 1.3.12459.
* A pattern binding (`o instanceof String s`) is a known variable after `&&` / `||` and in the arms of `?:` (SuperJ 1.3.12145), not only inside `if (…)`: completion and hover on `s.` work there.

## 1.1.4

* "Did you mean" fixes count two swapped letters as one typo, so `s.aera()` offers "Change to 'area'". This also covers SuperJ 1.3.12113's new `superj check` error for an unknown method on an interface.
* The search for a file's `Build.sj` goes up through its parent folders and now stops at the folder opened in VS Code, for run, debug, tests, checks and Sync Build.sj. A `Build.sj` above the opened folder is no longer picked up: files with none inside it are built as loose files.

## 1.1.3

* Unknown fields: `m.count = 5` where `m`'s type has no `count` gets a warning as you type (`superj check` does not report it), with "Change to" a similar field and "Create field" fixes. Only where the type and all its supertypes are known, so code that compiles gets none. The compiler's `E_NO_FIELD` error gets the same fixes.
* Unused declarations are faded out: private fields and methods, package-private fields and methods whose name appears nowhere else in their package, local variables, and parameters of private methods (not overrides, `main`, `@Test` methods, methods used as `this::m`, `catch` variables, cache-line padding fields or names starting with `_`). Remove deletes a field, local or method when that cannot drop a side effect.
* `test/support/` (SuperJ 1.3.12073): shared test classes are offered in completion and Add import in test code only, not in `src/` (which cannot see them); `// UNIT` suites are no longer offered anywhere. `superj check` compiles suites without the support layer, so the "cannot find class" errors it gives for support classes are hidden in test files (other errors still show). A package-private member used only by test code (any package, as test-mode access allows) is not reported unused, nor is one marked `@VisibleForTesting`.
* Fixed: `arr[i].` on an array field declared in another class resolved the element type as seen from the current file, picking the wrong class when both have one of that name (wrong completions, hover, and a false unknown-field warning).

## 1.1.2

* Completion ranks items of the expected type first: in a declaration or assignment, a call argument, a `return`, a condition or a comparison, locals, fields, methods, `true`/`false` and constructors of that type (or a subtype) lead the list, then numeric widenings and `null`. The best match is preselected.
* In SuperJ files, Tab moves between snippet placeholders (`fori`, constructor completions, override stubs) instead of accepting a suggestion: suggestions no longer open by themselves inside a placeholder (`editor.suggest.snippetsPreventQuickSuggestions` defaults to `true` for SuperJ; Ctrl+Space still opens them).
* Completion no longer offers a variable inside its own initializer (`int n = |`), and lists `Object`'s members after the class's own.

## 1.1.1

* Fixed: Find References and the reference counts above a class listed its constructors as references.
* Fixed: quick fixes were sometimes missing from the lightbulb when a check republished diagnostics during the request.
* The Marketplace publish workflow uses `actions/checkout` and `actions/setup-node` v7 (Node 24).

## 1.1.0

### SuperJ language server

Editor intelligence now runs in a SuperJ language server (`out/server.js`) instead of the extension host. It is a plain LSP server, so other editors can use it too (`node out/server.js --stdio`).

### Checking

* Unsaved edits are type-checked as you type (`superj.checkOnType`, `superj.checkOnTypeDelay`): `superj check` runs on a temporary mirror of the project in which open editors replace the files on disk.
* Checks and indexing show progress in the status bar.
* `superj check` parse errors (printed without an `error:` tag) now appear in the editor. A missing-token error (`Expected ';' but found int`) is shown where the token is missing, not on the next statement.
* Errors such as `cannot find symbol: method 'x'` are underlined on the name, not on the column the compiler reports.

### Quick fixes and source actions

* "Change to …" for misspelled classes, methods and variables; Add import / Add static import; Insert a missing `;`.
* Implement missing methods.
* Create method, field, local variable or class from an unresolved name, with types inferred from the arguments and the surrounding code; a new class gets the constructor its `new` call needs.
* Unused and repeated imports are shown faded, with Remove fixes; **Organize Imports** sorts and cleans the import block.

### Completion

* Override/implement stubs for inherited methods in a class body (`@Override`, matching signature, a default return value).
* After `new`, one item per constructor with parameter placeholders, auto-importing types from other packages.

### Navigation and views

* Go to Implementation (subtypes of a type, overrides of a method) and Go to Type Definition.
* Type hierarchy (supertypes, subtypes) and call hierarchy (incoming and outgoing calls, constructors included).
* Reference and implementation counts above types and methods (`superj.codeLens.references`).
* Build.sj links: dependency paths and workspace members open their Build.sj, git dependencies their repository page, `entry` the main class, `nativeSources` and `buildScript` the file.

### Display

* Semantic highlighting: types (class, interface, enum, struct), type parameters, fields, enum constants, parameters, locals, methods and packages, with static, readonly (final) and SDK modifiers. Shows in themes with semantic highlighting, such as Dark+ and Dark Modern.
* Parameter-name inlay hints at call sites (`superj.inlayHints.parameterNames`: `none`, `literals` (default), `all`).
* Folding: blocks, import runs, block comments, runs of line comments, `// region` markers.

### Refactoring

* Renaming or moving `.sj` files and folders updates package declarations, imports (wildcards included), fully qualified names and the type named after a renamed file, and adds the imports the move makes necessary.
* Rename Symbol on a class renames its constructors, and its file when the file is named after it.

### Development

* The extension is bundled with esbuild.
* `npm test`: language server tests against fixture projects. `npm run test:vscode`: integration tests in a real VS Code window.

## 1.0.1

First public release: a VS Code port of the SuperJ IntelliJ plugin 1.0.1.

* Syntax highlighting, outline, completion with auto-import, navigation, rename and hover.
* `superj check` diagnostics on save, plus Build.sj manifest validation and sync.
* Run / Debug CodeLens, `superj` tasks, and Test Explorer integration for `// UNIT` suites and `@Test` cases.
* Debugging through `lldb-dap` with SuperJ data formatters. Build.sj projects are built with `superj compile --debug` where possible, and pressing F5 without a launch.json generates configurations for the project's entry points.
