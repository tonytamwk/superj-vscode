// SuperJ-specific messages between the extension and the language server, on top of standard
// LSP. Everything else (completion, navigation, diagnostics, …) is plain LSP, so other editors
// can use the server without these.

/** Request: index a Build.sj project's dependency sources (`superj sources --format=json`). */
export const SyncBuildRequest = 'superj/syncBuild';
export interface SyncBuildParams { root: string }
export interface SyncBuildResult { ok: boolean; roots: number; error?: string }

/** Request: run `superj check` for the project (or loose file) holding `uri`, now. */
export const CheckRequest = 'superj/check';
export interface CheckParams { uri: string }
export interface CheckResult {
    status: 'ok' | 'noToolchain' | 'failed' | 'cancelled';
    errors: number;
    warnings: number;
    exitCode?: number | null;
    message?: string;
}

/** Request: the `// UNIT` test suites in the workspace and their `@Test` cases. */
export const UnitSuitesRequest = 'superj/unitSuites';
export interface Range0 { line: number; character: number; endLine: number; endCharacter: number }
export interface UnitCase { typeName: string; name: string; range: Range0; ignored: boolean }
export interface UnitSuite { uri: string; label: string; range: Range0; cases: UnitCase[] }

/** Request: where a fully qualified type is declared. */
export const FindTypeRequest = 'superj/findType';
export interface FindTypeParams { qualifiedName: string }
export type FindTypeResult = { uri: string; origin: 'workspace' | 'dependency' | 'sdk' } | null;

/** Request: the indexed source file a short name (`Main.sj`, `src/app/Main.sj`) refers to. */
export const FindSourceFileRequest = 'superj/findSourceFile';
export interface FindSourceFileParams { name: string }
export type FindSourceFileResult = string | null;

/** Notification (server → client): the symbol index changed. */
export const IndexChangedNotification = 'superj/indexChanged';

/** Notification (server → client): no SuperJ toolchain was found. */
export const ToolchainMissingNotification = 'superj/toolchainMissing';
export interface ToolchainMissingParams { message: string }

/** Settings the server reads from the `superj` configuration section. */
export interface ServerSettings {
    sjHome: string;
    superjPath: string;
    checkOnSave: boolean;
    /** Check unsaved edits after typing pauses (through a mirror of the project). */
    checkOnType: boolean;
    /** Milliseconds of no typing before that check runs. */
    checkOnTypeDelay: number;
    checkArgs: string[];
    inlayHints: {
        /** Parameter-name hints at call sites: none, only for literal arguments, or all. */
        parameterNames: 'none' | 'literals' | 'all';
    };
    codeLens: {
        /** Reference and implementation counts above types and methods. */
        references: boolean;
    };
}
