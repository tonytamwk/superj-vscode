# Changelog

## 1.0.1

First public release: a VS Code port of the SuperJ IntelliJ plugin 1.0.1.

* Syntax highlighting, outline, completion with auto-import, navigation, rename and hover.
* `superj check` diagnostics on save, plus Build.sj manifest validation and sync.
* Run / Debug CodeLens, `superj` tasks, and Test Explorer integration for `// UNIT` suites and `@Test` cases.
* Debugging through `lldb-dap` with SuperJ data formatters. Build.sj projects are built with `superj compile --debug` where possible, and pressing F5 without a launch.json generates configurations for the project's entry points.
