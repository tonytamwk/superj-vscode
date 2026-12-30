// The SuperJ language server. Standalone: any LSP client can start it with
//   node out/server.js --stdio
// The VS Code extension starts it over IPC.

import * as path from 'path';
import {
    CodeActionKind, CodeLens, CodeLensRefreshRequest, CompletionItem, CompletionList, createConnection, DidChangeConfigurationNotification,
    DidChangeWatchedFilesNotification, FileChangeType, InitializeParams, InitializeResult, ProposedFeatures,
    ResponseError, TextDocuments, TextDocumentSyncKind, WatchKind,
} from 'vscode-languageserver/node';
import { TextDocument } from 'vscode-languageserver-textdocument';
import {
    AllocationsParams, AllocationsRequest, AllocationsResult, CheckParams, CheckRequest, CheckResult, EXPLAIN_PATH, ExplainCodeParams, ExplainCodeRequest, EXTENSION_ID, FindSourceFileParams, FindSourceFileRequest, FindSourceFileResult,
    FindTypeParams, FindTypeRequest, FindTypeResult, IndexChangedNotification, ServerSettings, SyncBuildParams,
    SyncBuildRequest, SyncBuildResult, ToolchainMissingNotification, UnitSuite, UnitSuitesRequest,
} from '../common/protocol';
import { allTypes } from '../common/scanner';
import { resolveToolchain, run, sdkStubsDir, setWorkspaceFolders, sjHomeFailureMessage, Toolchain } from '../common/toolchain';
import { AllocationReport } from './allocations';
import { CodeActions, unusedImportDiagnostics } from './actions';
import { annotate, Checker, DiagnosticsHub, manifestDiagnostics } from './diagnostics';
import { foldingRanges } from './folding';
import { Hierarchy } from './hierarchy';
import { InlayHints } from './inlay';
import { Lint } from './lint';
import { Manual } from './manual';
import { MEMORY_WARNING_FLAGS } from './memory';
import { manifestLinks } from './links';
import { FileMoves } from './moves';
import { LEGEND, SemanticTokensProvider } from './semantic';
import { disposeShadows } from './shadow';
import { Features, manifestCompletion, RenameError } from './features';
import { canonicalUri, FileEntry, isBuildFile, SymbolIndex, uriToPath } from './workspace';

const connection = createConnection(ProposedFeatures.all);
const documents = new TextDocuments(TextDocument);

const DEFAULTS: ServerSettings = {
    sjHome: '', superjPath: '', checkOnSave: true, checkOnType: true, checkOnTypeDelay: 500, checkArgs: [], memoryWarnings: false,
    inlayHints: { parameterNames: 'literals' },
    codeLens: { references: true },
};

/** Settings from the client, over the defaults (nested objects merged too). */
function withDefaults(s: Partial<ServerSettings> | null | undefined): ServerSettings {
    return {
        ...DEFAULTS, ...(s ?? {}),
        inlayHints: { ...DEFAULTS.inlayHints, ...(s?.inlayHints ?? {}) },
        codeLens: { ...DEFAULTS.codeLens, ...(s?.codeLens ?? {}) },
    };
}
let settings: ServerSettings = { ...DEFAULTS };
let toolchain: Toolchain | undefined;
let workspaceRoots: string[] = [];
let canPullConfig = false;
let canWatchFiles = false;
let canWorkspaceFolders = false;
let canProgress = false;
let canRefreshSemantic = false;
/** The client asks for workspace/willRenameFiles edits before renaming files. */
let canWillRename = false;
let canRefreshInlay = false;
let canRefreshCodeLens = false;
let warnedNoToolchain = false;

const log = (msg: string) => connection.console.log(msg);

function tc(): Toolchain {
    return toolchain ??= resolveToolchain(settings);
}

/** Open documents by canonical URI (clients may spell the same file differently). */
function openText(uri: string): string | undefined {
    const c = canonicalUri(uri);
    for (const d of documents.all()) if (canonicalUri(d.uri) === c) return d.getText();
    return undefined;
}

// Index changes: tell the client (test explorer, …) and re-validate open Build.sj files, debounced.
let changeTimer: NodeJS.Timeout | undefined;
function indexChanged() {
    if (changeTimer) clearTimeout(changeTimer);
    changeTimer = setTimeout(() => {
        changeTimer = undefined;
        void connection.sendNotification(IndexChangedNotification);
        // Another file's change can add or remove what a warning here is about.
        for (const d of documents.all()) if (!isBuildFile(d.uri)) editorDiagnostics(d);
        // Another file's change can change what a name here is.
        if (canRefreshSemantic) void connection.languages.semanticTokens.refresh();
        if (canRefreshInlay) void connection.languages.inlayHint.refresh();
        // Counts change when any file does.
        if (canRefreshCodeLens) void connection.sendRequest(CodeLensRefreshRequest.type);
        for (const d of documents.all()) if (isBuildFile(d.uri)) validateManifestDoc(d);
    }, 300);
}

const index = new SymbolIndex(() => workspaceRoots, tc, () => sdkStubsDir(tc()), openText, indexChanged, log);
const features = new Features(index);
const lint = new Lint(index, features.resolver);
const actions = new CodeActions(index, features.resolver, lint);
const semantic = new SemanticTokensProvider(index, features.resolver);
const inlay = new InlayHints(index, features.resolver);
const hierarchy = new Hierarchy(index, features.resolver);
const moves = new FileMoves(index, features);
const hub = new DiagnosticsHub(connection);
/** The client's URI scheme, for code links (from the initialization options; config never has it). */
let uriScheme: string | undefined;
const manual = new Manual(() => tc().sjHome);
hub.linkCode = code => uriScheme && manual.has(code) ? `${uriScheme}://${EXTENSION_ID}${EXPLAIN_PATH}?code=${code}` : undefined;
const allocations = new AllocationReport(tc, projectSources, log, () => {
    if (canRefreshInlay) void connection.languages.inlayHint.refresh();
});

/** Every .sj file `superj sources` lists for a Build.sj project (its own and its dependencies'), not the SDK's. */
async function projectSources(root: string): Promise<string[]> {
    const t = tc();
    const r = await run(t, t.superj, ['sources', '--format=json'], root, { timeoutMs: 120000 });
    const out: string[] = [];
    try {
        const visit = (v: unknown, key: string) => {
            if (typeof v === 'string') { if (key !== 'sdkDir' && v.endsWith('.sj') && path.isAbsolute(v)) out.push(v); }
            else if (Array.isArray(v)) v.forEach(x => visit(x, key));
            else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) visit(x, k);
        };
        visit(JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))), '');
    } catch (e) {
        log(`[allocations] superj sources failed in ${root}: ${r.stderr || e}`);
    }
    return out;
}

/** checkArgs, plus the opt-in memory warnings when they are on (each flag once). */
function checkArgs(): string[] {
    const args = [...settings.checkArgs];
    if (settings.memoryWarnings) for (const f of MEMORY_WARNING_FLAGS) if (!args.includes(f)) args.push(f);
    return args;
}
const checker = new Checker(hub, tc, checkArgs, openText,
    () => documents.all().filter(d => d.uri.startsWith('file:')).map(d => ({ fsPath: uriToPath(d.uri), text: d.getText() })), log,
    root => {
        const dir = path.join(root, 'test', 'support') + path.sep;
        const names = new Set<string>();
        for (const f of index.allFiles()) {
            if (f.origin !== 'workspace' || !uriToPath(f.uri).startsWith(dir)) continue;
            for (const t of allTypes(f.decls)) { names.add(t.name); names.add(t.qualifiedName); }
        }
        return names;
    });

/**
 * Show work in the client's status bar (LSP work-done progress). With `delayMs`, only work that
 * is still running after that long is shown, so quick checks do not flicker.
 */
async function withProgress<T>(title: string, work: () => Promise<T>, delayMs = 0): Promise<T> {
    if (!canProgress) return work();
    let reporter: { done(): void } | undefined;
    let finished = false;
    const timer = setTimeout(() => {
        void connection.window.createWorkDoneProgress().then(r => {
            if (finished) { r.done(); return; }
            r.begin(title);
            reporter = r;
        }, () => { /* the client refused: no progress */ });
    }, delayMs);
    try {
        return await work();
    } finally {
        finished = true;
        clearTimeout(timer);
        reporter?.done();
    }
}

function reindex(): Promise<void> {
    return withProgress('Indexing SuperJ sources', () => index.rebuild());
}

function fileAt(uri: string): FileEntry | undefined {
    return index.fileFor(uri, documents.get(uri)?.getText());
}

function projectPackages(buildFile: string): Set<string> {
    const src = path.join(path.dirname(buildFile), 'src') + path.sep;
    const s = new Set<string>();
    for (const f of index.allFiles()) {
        if (f.origin === 'workspace' && f.fsPath.startsWith(src) && f.decls.packageName) s.add(f.decls.packageName);
    }
    return s;
}

function validateManifestDoc(d: TextDocument) {
    hub.set(d.uri, 'manifest', manifestDiagnostics(d, projectPackages(uriToPath(d.uri))));
}

async function loadSettings() {
    if (canPullConfig) {
        const s = await connection.workspace.getConfiguration('superj') as Partial<ServerSettings> | null;
        settings = withDefaults(s);
    }
    toolchain = undefined;
}

// ---------------------------------------------------------------------------------------------
// Lifecycle

connection.onInitialize((params: InitializeParams): InitializeResult => {
    const caps = params.capabilities;
    canPullConfig = !!caps.workspace?.configuration;
    canWatchFiles = !!caps.workspace?.didChangeWatchedFiles?.dynamicRegistration;
    canWorkspaceFolders = !!caps.workspace?.workspaceFolders;
    canProgress = !!caps.window?.workDoneProgress;
    canRefreshSemantic = !!caps.workspace?.semanticTokens?.refreshSupport;
    canWillRename = !!caps.workspace?.fileOperations?.willRename;
    canRefreshInlay = !!caps.workspace?.inlayHint?.refreshSupport;
    canRefreshCodeLens = !!caps.workspace?.codeLens?.refreshSupport;
    const init = params.initializationOptions as Partial<ServerSettings> | undefined;
    settings = withDefaults(init);
    uriScheme = init?.uriScheme;
    workspaceRoots = params.workspaceFolders?.map(f => uriToPath(f.uri))
        ?? (params.rootUri ? [uriToPath(params.rootUri)] : params.rootPath ? [params.rootPath] : []);
    setWorkspaceFolders(workspaceRoots);

    return {
        capabilities: {
            textDocumentSync: { openClose: true, change: TextDocumentSyncKind.Incremental, save: { includeText: false } },
            completionProvider: { triggerCharacters: ['.', '@', '"', ','] },
            signatureHelpProvider: { triggerCharacters: ['(', ','] },
            hoverProvider: true,
            definitionProvider: true,
            implementationProvider: true,
            typeDefinitionProvider: true,
            codeActionProvider: { codeActionKinds: [CodeActionKind.QuickFix, CodeActionKind.SourceOrganizeImports] },
            referencesProvider: true,
            documentHighlightProvider: true,
            documentSymbolProvider: { label: 'SuperJ' },
            workspaceSymbolProvider: true,
            renameProvider: { prepareProvider: true },
            codeLensProvider: { resolveProvider: true },
            semanticTokensProvider: { legend: LEGEND, full: true, range: true },
            inlayHintProvider: { resolveProvider: false },
            callHierarchyProvider: true,
            documentLinkProvider: { resolveProvider: false },
            foldingRangeProvider: true,
            typeHierarchyProvider: true,
            workspace: {
                workspaceFolders: { supported: true, changeNotifications: true },
                // Renaming or moving sources updates packages, imports and type names.
                fileOperations: {
                    willRename: {
                        filters: [
                            { scheme: 'file', pattern: { glob: '**/*.sj', matches: 'file' } },
                            { scheme: 'file', pattern: { glob: '**/*', matches: 'folder' } },
                        ],
                    },
                },
            },
        },
        serverInfo: { name: 'superj-language-server', version: '1.1.0' },
    };
});

connection.onInitialized(async () => {
    if (canPullConfig) void connection.client.register(DidChangeConfigurationNotification.type, { section: 'superj' });
    if (canWatchFiles) {
        void connection.client.register(DidChangeWatchedFilesNotification.type, {
            watchers: [{ globPattern: '**/*.sj', kind: WatchKind.Create | WatchKind.Change | WatchKind.Delete }],
        });
    }
    if (canWorkspaceFolders) {
        connection.workspace.onDidChangeWorkspaceFolders(e => {
            const removed = new Set(e.removed.map(f => uriToPath(f.uri)));
            workspaceRoots = [...workspaceRoots.filter(r => !removed.has(r)), ...e.added.map(f => uriToPath(f.uri))];
            setWorkspaceFolders(workspaceRoots);
            index.forgetProjects();
            void reindex();
        });
    }
    await loadSettings();
    log(`[server] roots: ${workspaceRoots.join(', ') || '(none)'}; SJ_HOME: ${tc().sjHome ?? 'not found'}`);
    await reindex();
});

connection.onDidChangeConfiguration(async change => {
    const before = JSON.stringify([settings.sjHome, settings.superjPath]);
    if (canPullConfig) await loadSettings();
    else {
        settings = withDefaults((change.settings as { superj?: Partial<ServerSettings> })?.superj);
        toolchain = undefined;
    }
    if (canRefreshInlay) void connection.languages.inlayHint.refresh();
    if (canRefreshCodeLens) void connection.sendRequest(CodeLensRefreshRequest.type);
    if (JSON.stringify([settings.sjHome, settings.superjPath]) !== before) {
        warnedNoToolchain = false;
        void reindex();
    }
});

connection.onDidChangeWatchedFiles(e => {
    for (const c of e.changes) {
        if (!c.uri.endsWith('.sj')) continue;
        if (c.type === FileChangeType.Deleted) index.remove(c.uri);
        else index.updateFromDisk(c.uri);
    }
});

// ---------------------------------------------------------------------------------------------
// Documents

function onContent(d: TextDocument) {
    if (isBuildFile(d.uri)) {
        validateManifestDoc(d);
        hub.set(d.uri, 'editor', annotate(d.getText()));
        return;
    }
    index.update(d.uri, d.getText());
    editorDiagnostics(d);
}

/** Checks the server makes itself: contracts, unused imports and declarations, unknown fields. */
function editorDiagnostics(d: TextDocument) {
    const diags = annotate(d.getText());
    const f = fileAt(d.uri);
    if (f) diags.push(...unusedImportDiagnostics(f), ...lint.diagnostics(f));
    hub.set(d.uri, 'editor', diags);
}

documents.onDidOpen(e => onContent(e.document));
documents.onDidChangeContent(e => {
    onContent(e.document);
    scheduleUnsavedCheck(e.document.uri);
});
documents.onDidClose(e => {
    hub.set(e.document.uri, 'editor', []);
    hub.set(e.document.uri, 'manifest', []);
    // The buffer may have been discarded: fall back to what is on disk.
    index.updateFromDisk(e.document.uri);
    clearTimeout(typingTimers.get(e.document.uri));
    // Its project's diagnostics may describe the discarded edits: re-check without them.
    if (settings.checkOnType && e.document.uri.startsWith('file:')) void runCheck(e.document.uri, true);
});
documents.onDidSave(e => {
    allocations.saved(e.document.uri);
    if (!settings.checkOnSave) return;
    void runCheck(e.document.uri);
});

// Unsaved edits are checked once typing pauses. Opening a file does not trigger it: the buffer
// matches the disk then, and the save-time check covers that.
const typingTimers = new Map<string, NodeJS.Timeout>();
function scheduleUnsavedCheck(uri: string) {
    if (!settings.checkOnType || !uri.startsWith('file:')) return;
    clearTimeout(typingTimers.get(uri));
    typingTimers.set(uri, setTimeout(() => {
        typingTimers.delete(uri);
        void runCheck(uri, true);
    }, Math.max(100, settings.checkOnTypeDelay)));
}

async function runCheck(uri: string, unsaved = false): Promise<CheckResult> {
    // A save-time check shows at once; a check of unsaved edits only if it is slow.
    const r = await withProgress('superj check', () => checker.check(uri, unsaved), unsaved ? 1000 : 0);
    if (r.status === 'noToolchain' && !warnedNoToolchain) {
        warnedNoToolchain = true;
        const message = sjHomeFailureMessage(tc());
        log(message);
        void connection.sendNotification(ToolchainMissingNotification, { message });
    }
    return r;
}

// ---------------------------------------------------------------------------------------------
// Language features

connection.onDocumentSymbol(p => {
    const f = fileAt(p.textDocument.uri);
    return f ? features.documentSymbols(f) : [];
});

connection.onWorkspaceSymbol(p => features.workspaceSymbols(p.query));

connection.onDefinition(p => {
    const f = fileAt(p.textDocument.uri);
    return f ? features.definition(f, f.doc.offsetAt(p.position)) : undefined;
});

connection.onImplementation(p => {
    const f = fileAt(p.textDocument.uri);
    return f ? features.implementations(f, f.doc.offsetAt(p.position)) : [];
});

connection.onTypeDefinition(p => {
    const f = fileAt(p.textDocument.uri);
    return f ? features.typeDefinition(f, f.doc.offsetAt(p.position)) : undefined;
});

connection.languages.semanticTokens.on(p => {
    const f = fileAt(p.textDocument.uri);
    return f && !isBuildFile(p.textDocument.uri) ? semantic.tokens(f) : { data: [] };
});

connection.languages.semanticTokens.onRange(p => {
    const f = fileAt(p.textDocument.uri);
    return f && !isBuildFile(p.textDocument.uri) ? semantic.tokens(f, p.range) : { data: [] };
});

connection.languages.inlayHint.on(p => {
    const f = fileAt(p.textDocument.uri);
    return f && !isBuildFile(p.textDocument.uri) ? [...inlay.hints(f, p.range, settings.inlayHints.parameterNames), ...allocations.hints(f, p.range)] : [];
});

connection.onFoldingRanges(p => {
    const f = fileAt(p.textDocument.uri);
    return f ? foldingRanges(f) : [];
});

connection.onDocumentLinks(p => {
    const f = isBuildFile(p.textDocument.uri) ? fileAt(p.textDocument.uri) : undefined;
    return f ? manifestLinks(f, index) : [];
});

connection.workspace.onWillRenameFiles(p => moves.willRename(p.files));

connection.languages.typeHierarchy.onPrepare(p => {
    const f = fileAt(p.textDocument.uri);
    return f && !isBuildFile(p.textDocument.uri) ? hierarchy.prepareType(f, f.doc.offsetAt(p.position)) : null;
});
connection.languages.typeHierarchy.onSupertypes(p => hierarchy.supertypes(p.item));
connection.languages.typeHierarchy.onSubtypes(p => hierarchy.subtypes(p.item));

connection.languages.callHierarchy.onPrepare(p => {
    const f = fileAt(p.textDocument.uri);
    return f && !isBuildFile(p.textDocument.uri) ? hierarchy.prepareCall(f, f.doc.offsetAt(p.position)) : null;
});
connection.languages.callHierarchy.onIncomingCalls(p => hierarchy.incomingCalls(p.item));
connection.languages.callHierarchy.onOutgoingCalls(p => hierarchy.outgoingCalls(p.item));

connection.onCodeAction(p => {
    if (isBuildFile(p.textDocument.uri)) return [];
    const f = fileAt(p.textDocument.uri);
    return f ? actions.provide(f, p) : [];
});

connection.onHover(p => {
    const f = fileAt(p.textDocument.uri);
    return f ? features.hover(f, f.doc.offsetAt(p.position)) : undefined;
});

connection.onReferences(p => {
    const f = fileAt(p.textDocument.uri);
    return f ? features.references(f, f.doc.offsetAt(p.position), p.context.includeDeclaration) : [];
});

connection.onDocumentHighlight(p => {
    const f = fileAt(p.textDocument.uri);
    return f ? features.highlights(f, f.doc.offsetAt(p.position)) : [];
});

connection.onPrepareRename(p => {
    const f = fileAt(p.textDocument.uri);
    if (!f) return null;
    try {
        return features.prepareRename(f, f.doc.offsetAt(p.position));
    } catch (e) {
        if (e instanceof RenameError) throw new ResponseError(0, e.message);
        throw e;
    }
});

connection.onRenameRequest(p => {
    const f = fileAt(p.textDocument.uri);
    if (!f) return null;
    try {
        return features.rename(f, f.doc.offsetAt(p.position), p.newName, canWillRename);
    } catch (e) {
        if (e instanceof RenameError) throw new ResponseError(0, e.message);
        throw e;
    }
});

connection.onCompletion((p): CompletionItem[] | CompletionList => {
    const f = fileAt(p.textDocument.uri);
    if (!f) return [];
    const offset = f.doc.offsetAt(p.position);
    if (isBuildFile(p.textDocument.uri)) {
        const m = manifestCompletion(f.text, offset);
        if (m) return m;
        if (p.context?.triggerCharacter === '"' || p.context?.triggerCharacter === ',') return [];
    } else if (p.context?.triggerCharacter === '"' || p.context?.triggerCharacter === ',') {
        return [];  // those triggers exist for Build.sj only
    }
    return features.completion(f, offset);
});

connection.onSignatureHelp(p => {
    const f = fileAt(p.textDocument.uri);
    return f ? features.signatureHelp(f, f.doc.offsetAt(p.position)) : undefined;
});

connection.onCodeLens((p): CodeLens[] => {
    if (isBuildFile(p.textDocument.uri)) return [];
    const f = fileAt(p.textDocument.uri);
    return f ? features.codeLenses(f, settings.codeLens.references) : [];
});

connection.onCodeLensResolve(lens => features.resolveCodeLens(lens));

// ---------------------------------------------------------------------------------------------
// SuperJ requests

connection.onRequest(SyncBuildRequest, async (p: SyncBuildParams): Promise<SyncBuildResult> => index.syncBuild(p.root));

// The client reports a missing toolchain for a check it asked for itself.
// An explicit check must report a result: if a check-on-type for the same project cancels it,
// run it again.
connection.onRequest(AllocationsRequest, (p: AllocationsParams): Promise<AllocationsResult> => withProgress('superj: allocation report', () => allocations.toggle(p.uri, p.show)));

connection.onRequest(ExplainCodeRequest, (p: ExplainCodeParams): string | null => manual.explain(p.code) ?? null);

connection.onRequest(CheckRequest, (p: CheckParams) => withProgress('superj check', async () => {
    let r = await checker.check(p.uri);
    for (let i = 0; i < 3 && r.status === 'cancelled'; i++) r = await checker.check(p.uri);
    return r;
}));

connection.onRequest(UnitSuitesRequest, async (): Promise<UnitSuite[]> => {
    await index.ready;
    const out: UnitSuite[] = [];
    for (const f of index.allFiles()) {
        if (f.origin !== 'workspace' || !f.decls.isUnitSuite) continue;
        const cls = allTypes(f.decls).find(t => !t.outer);
        const label = cls?.name ?? path.basename(f.fsPath, '.sj');
        const range = (offset: number, len: number) => {
            const a = f.doc.positionAt(offset);
            return { line: a.line, character: a.character, endLine: a.line, endCharacter: a.character + len };
        };
        const suite: UnitSuite = { uri: f.uri, label, range: range(cls?.nameStart ?? 0, label.length), cases: [] };
        for (const t of allTypes(f.decls)) {
            for (const m of t.members) {
                if (m.kind !== 'method' || !m.annotations.includes('Test')) continue;
                suite.cases.push({ typeName: t.name, name: m.name, range: range(m.nameStart, m.name.length), ignored: m.annotations.includes('Ignore') });
            }
        }
        out.push(suite);
    }
    return out;
});

connection.onRequest(FindTypeRequest, async (p: FindTypeParams): Promise<FindTypeResult> => {
    await index.ready;
    const t = index.byQualifiedName(p.qualifiedName);
    return t ? { uri: t.file.uri, origin: t.file.origin } : null;
});

connection.onRequest(FindSourceFileRequest, async (p: FindSourceFileParams): Promise<FindSourceFileResult> => {
    await index.ready;
    const files = index.allFiles();
    const norm = p.name.replace(/^\.\//, '');
    const hit = files.find(f => f.fsPath.endsWith(path.sep + norm)) ?? files.find(f => path.basename(f.fsPath) === path.basename(norm));
    return hit?.uri ?? null;
});

connection.onShutdown(() => disposeShadows());
process.on('exit', () => disposeShadows());

documents.listen(connection);
connection.listen();
