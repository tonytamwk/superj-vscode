// Run, test and debug: the IntelliJ plugin's run configurations, run line markers,
// LLDB debug process and console filter, mapped onto VS Code's tasks, Testing API,
// debug adapters (lldb-dap) and terminal links.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SymbolIndex } from './index';
import { arrayField } from './manifest';
import { allTypes, FileDecls, scanFile } from './scanner';
import {
    BUILD_FILE, findProject, lldbDap, output, readManifestString, resolveToolchain, run, sdkPath, shellQuote,
    sjHomeFailureMessage, toolEnv,
} from './toolchain';

const MAIN_RE = /\bstatic\b[^;{]*\bvoid\s+main\s*\(/;

export interface MainInfo {
    className: string;
    qualifiedName: string;
    nameOffset: number;
}

export function findMains(decls: FileDecls): MainInfo[] {
    const out: MainInfo[] = [];
    for (const t of allTypes(decls)) {
        if (t.outer) continue;
        const m = t.members.find(m => m.kind === 'method' && m.name === 'main' && m.isStatic && m.type === 'void');
        if (m) out.push({ className: t.name, qualifiedName: t.qualifiedName, nameOffset: m.nameStart });
    }
    return out;
}

/** The plan for building/running one .sj file, with or without a Build.sj project. */
interface Plan {
    cwd: string;
    /** Shell command that builds (and for `run`, runs). */
    command: string;
    /** For debug: the executable to launch once built. */
    exe: string;
    buildArgs: { cmd: string; args: string[] };
}

function planFor(file: string, mainClass: string | undefined, debug: boolean, progArgs: string[]): Plan | string {
    const tc = resolveToolchain();
    if (!tc.sjHome && tc.superj === 'superj') return sjHomeFailureMessage(tc);
    const sj = tc.superj;
    const project = findProject(file);
    if (project?.name) {
        const main = mainClass && mainClass !== project.entry ? [`--main=${mainClass}`] : [];
        const exe = path.join(project.root, 'target', 'debug', project.name);
        // `superj build` emits only line tables at -O3 (no locals in the debugger) and has no
        // --debug flag, so a project that needs nothing beyond its own sources is compiled
        // directly with `superj compile --debug` (-O0 -g) into target/debug-g/ instead.
        if (debug && canCompileDirectly(project.root, file)) {
            const exeG = path.join(project.root, 'target', 'debug-g', project.name);
            fs.mkdirSync(path.dirname(exeG), { recursive: true });
            const args = compileArgs(tc, singleFileSources(file), exeG, true);
            return {
                cwd: project.root, exe: exeG,
                command: [sj, ...args].map(shellQuote).join(' '),
                buildArgs: { cmd: sj, args },
            };
        }
        if (debug) {
            return {
                cwd: project.root, exe,
                command: [sj, 'build', ...main].map(shellQuote).join(' '),
                buildArgs: { cmd: sj, args: ['build', ...main] },
            };
        }
        const rest = progArgs.length ? ['--', ...progArgs] : [];
        return {
            cwd: project.root, exe,
            command: [sj, 'run', ...main, ...rest].map(shellQuote).join(' '),
            buildArgs: { cmd: sj, args: ['build', ...main] },
        };
    }
    // Single file (plus the rest of its `src/` tree when it sits in one): `superj compile … --link`.
    const outDir = path.join(os.tmpdir(), 'superj-vscode');
    fs.mkdirSync(outDir, { recursive: true });
    const exe = path.join(outDir, (mainClass ?? path.basename(file, '.sj')).replace(/\W/g, '_'));
    const args = compileArgs(tc, singleFileSources(file), exe, debug);
    const build = [sj, ...args].map(shellQuote).join(' ');
    return {
        cwd: path.dirname(file), exe,
        command: debug ? build : `${build} && ${[exe, ...progArgs].map(shellQuote).join(' ')}`,
        buildArgs: { cmd: sj, args },
    };
}

/** `superj compile <sources> --link --output <exe>` arguments, with the SDK, --debug and clang path. */
function compileArgs(tc: ReturnType<typeof resolveToolchain>, sources: string[], exe: string, debug: boolean): string[] {
    const sdk = sdkPath(tc);
    const args = ['compile', ...sources, ...(sdk ? ['--sdk-path', sdk] : []), '--link', '--output', exe];
    if (debug) args.push('--debug');
    const clang = vscode.workspace.getConfiguration('superj').get<string>('clangPath')?.trim();
    if (clang) args.push('--clang-path', clang);
    return args;
}

/** Manifest keys `superj compile` does not honour: a project using any of them must go through `superj build`. */
const BUILD_ONLY_ARRAYS = ['dependencies', 'gitDependencies', 'nativeSources', 'linkLibs', 'linkerFlags', 'workspaceMembers'];

/**
 * Whether a Build.sj project can be debug-built with plain `superj compile`: the debugged file
 * declares the main itself, and the manifest pulls in nothing beyond the project's own sources.
 */
function canCompileDirectly(root: string, file: string): boolean {
    try {
        if (!MAIN_RE.test(fs.readFileSync(file, 'utf8'))) return false;
        const bf = path.join(root, BUILD_FILE);
        const text = fs.readFileSync(bf, 'utf8');
        if (BUILD_ONLY_ARRAYS.some(k => (arrayField(text, k)?.items.length ?? 0) > 0)) return false;
        return !readManifestString(bf, 'buildScript');
    } catch {
        return false;
    }
}

/** A file outside Build.sj: itself, plus every .sj under an enclosing `src/` it may import from. */
function singleFileSources(file: string): string[] {
    const parts = file.split(path.sep);
    const srcIdx = parts.lastIndexOf('src');
    if (srcIdx < 0) return [file];
    const srcRoot = parts.slice(0, srcIdx + 1).join(path.sep);
    const out: string[] = [];
    const walk = (d: string, depth: number) => {
        if (depth > 10) return;
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p, depth + 1);
            else if (e.name.endsWith('.sj')) {
                // Only one main may be linked: keep other files only when they have no main.
                if (p === file) out.push(p);
                else {
                    try { if (!MAIN_RE.test(fs.readFileSync(p, 'utf8'))) out.push(p); } catch { /* skip */ }
                }
            }
        }
    };
    try { walk(srcRoot, 0); } catch { return [file]; }
    return out.length ? out : [file];
}

async function pickMain(uri: vscode.Uri, index: SymbolIndex): Promise<MainInfo | undefined> {
    const doc = await vscode.workspace.openTextDocument(uri);
    const mains = findMains(index.fileFor(doc).decls);
    if (mains.length <= 1) return mains[0];
    const pick = await vscode.window.showQuickPick(mains.map(m => ({ label: m.qualifiedName, m })), { placeHolder: 'Which main?' });
    return pick?.m;
}

export async function runFile(uri: vscode.Uri | undefined, index: SymbolIndex, mainClass?: string) {
    uri ??= vscode.window.activeTextEditor?.document.uri;
    if (!uri || !uri.fsPath.endsWith('.sj')) {
        void vscode.window.showErrorMessage('No SuperJ file specified.');
        return;
    }
    await saveIfDirty(uri);
    if (!mainClass) {
        const m = await pickMain(uri, index);
        if (!m) { void vscode.window.showErrorMessage('This file has no `static void main(String[] args)`.'); return; }
        mainClass = m.qualifiedName;
    }
    const progArgs = vscode.workspace.getConfiguration('superj').get<string[]>('runArgs', []);
    const plan = planFor(uri.fsPath, mainClass, false, progArgs);
    if (typeof plan === 'string') { showToolchainError(plan); return; }
    const task = new vscode.Task(
        { type: 'superj', command: 'run', file: uri.fsPath, main: mainClass },
        vscode.workspace.getWorkspaceFolder(uri) ?? vscode.TaskScope.Workspace,
        `Run ${mainClass.split('.').pop()}`, 'superj',
        new vscode.ShellExecution(plan.command, { cwd: plan.cwd, env: envStrings() }),
        '$superj',
    );
    task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, clear: true, focus: false, panel: vscode.TaskPanelKind.Dedicated };
    await vscode.tasks.executeTask(task);
}

export async function debugFile(uri: vscode.Uri | undefined, index: SymbolIndex, mainClass?: string) {
    uri ??= vscode.window.activeTextEditor?.document.uri;
    if (!uri) return;
    if (!mainClass) {
        const m = await pickMain(uri, index);
        if (!m) { void vscode.window.showErrorMessage('This file has no `static void main(String[] args)`.'); return; }
        mainClass = m.qualifiedName;
    }
    await vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(uri), {
        type: 'superj', request: 'launch', name: `Debug ${mainClass.split('.').pop()}`,
        program: uri.fsPath, mainClass,
        args: vscode.workspace.getConfiguration('superj').get<string[]>('runArgs', []),
    });
}

function envStrings(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(toolEnv())) if (v !== undefined) env[k] = v;
    return env;
}

async function saveIfDirty(uri: vscode.Uri) {
    const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
    if (doc?.isDirty) await doc.save();
}

function showToolchainError(msg: string) {
    output.appendLine(msg);
    void vscode.window.showErrorMessage('SuperJ: cannot find the SuperJ toolchain (SJ_HOME).', 'Open Settings', 'Details').then(c => {
        if (c === 'Open Settings') void vscode.commands.executeCommand('workbench.action.openSettings', 'superj.sjHome');
        if (c === 'Details') output.show();
    });
}

// ---------------------------------------------------------------------------------------------
// CodeLens: ▶ Run | Debug above each main (the run line marker).

export class MainCodeLens implements vscode.CodeLensProvider {
    private readonly changed = new vscode.EventEmitter<void>();
    readonly onDidChangeCodeLenses = this.changed.event;
    constructor(private index: SymbolIndex) {
        index.onDidChange(() => this.changed.fire());
    }
    provideCodeLenses(doc: vscode.TextDocument): vscode.CodeLens[] {
        if (doc.uri.fsPath.endsWith('Build.sj')) return [];
        const out: vscode.CodeLens[] = [];
        for (const m of findMains(this.index.fileFor(doc).decls)) {
            const r = new vscode.Range(doc.positionAt(m.nameOffset), doc.positionAt(m.nameOffset + 4));
            out.push(new vscode.CodeLens(r, { title: '$(play) Run', command: 'superj.run', arguments: [doc.uri, m.qualifiedName] }));
            out.push(new vscode.CodeLens(r, { title: '$(debug-alt) Debug', command: 'superj.debug', arguments: [doc.uri, m.qualifiedName] }));
        }
        return out;
    }
}

// ---------------------------------------------------------------------------------------------
// Debugging: build with debug info, then launch lldb-dap with the SuperJ data formatters.

export class DebugConfigProvider implements vscode.DebugConfigurationProvider {
    constructor(private ctx: vscode.ExtensionContext, private index: SymbolIndex) { }

    /** The F5 picker (Dynamic): debug the open file, plus every Build.sj entry point. */
    async provideDebugConfigurations(folder?: vscode.WorkspaceFolder): Promise<vscode.DebugConfiguration[]> {
        return [
            { type: 'superj', request: 'launch', name: 'Debug SuperJ file', program: '${file}' },
            ...await this.projectConfigurations(folder),
        ];
    }

    /**
     * One launch config per Build.sj project with an `entry` (each member of a workspace), for a
     * new launch.json and the F5 picker. Only what the manifest determines is filled in: args, env
     * and stopOnEntry are the user's to add. The "Debug SuperJ file" config is not repeated here,
     * as package.json's initialConfigurations already supplies it to a new launch.json.
     */
    async projectConfigurations(folder?: vscode.WorkspaceFolder): Promise<vscode.DebugConfiguration[]> {
        const folders = folder ? [folder] : (vscode.workspace.workspaceFolders ?? []);
        await this.index.ready;
        const out: vscode.DebugConfiguration[] = [];
        for (const f of folders) {
            const ws = f.uri.fsPath;
            const bf = path.join(ws, BUILD_FILE);
            if (!fs.existsSync(bf)) continue;
            const members = arrayField(fs.readFileSync(bf, 'utf8'), 'workspaceMembers')?.items.map(i => i.value) ?? [];
            const roots = members.length ? members.map(m => path.resolve(ws, m)) : [ws];
            for (const root of roots) {
                const mbf = path.join(root, BUILD_FILE);
                const name = readManifestString(mbf, 'name');
                const entry = readManifestString(mbf, 'entry');
                if (!name || !entry) continue;   // a library, or not a project
                const program = this.entryFile(root, entry);
                if (!program) continue;
                const rel = (p: string) => {
                    const r = path.relative(ws, p);
                    return r.startsWith('..') || path.isAbsolute(r) ? p : (r ? `\${workspaceFolder}/${r.split(path.sep).join('/')}` : '${workspaceFolder}');
                };
                out.push({
                    type: 'superj',
                    request: 'launch',
                    name: members.length ? `Debug ${entry} (${name})` : `Debug ${entry}`,
                    program: rel(program),
                    mainClass: entry,
                    args: [],
                    cwd: rel(root),
                });
            }
        }
        return out;
    }

    /** The .sj file declaring `entry`: from the symbol index, else the conventional src/ path. */
    private entryFile(root: string, entry: string): string | undefined {
        const t = this.index.byQualifiedName(entry);
        if (t && t.file.origin === 'workspace' && t.file.uri.fsPath.startsWith(root + path.sep)) return t.file.uri.fsPath;
        const conventional = path.join(root, 'src', ...entry.split('.')) + '.sj';
        return fs.existsSync(conventional) ? conventional : undefined;
    }

    resolveDebugConfiguration(_f: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration): vscode.DebugConfiguration | null {
        if (!config.type && !config.request && !config.name) {
            const ed = vscode.window.activeTextEditor;
            // F5 with no launch.json and no .sj file focused: null (not undefined) makes VS Code
            // open launch.json, creating it from our initial configuration, instead of doing nothing.
            if (ed?.document.languageId !== 'superj') return null;
            config.type = 'superj';
            config.request = 'launch';
            config.name = 'Debug SuperJ file';
            config.program = ed.document.uri.fsPath;
        }
        config.program ??= vscode.window.activeTextEditor?.document.uri.fsPath;
        return config;
    }

    async resolveDebugConfigurationWithSubstitutedVariables(_f: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration, token?: vscode.CancellationToken) {
        const file: string | undefined = config.program;
        if (!file || !file.endsWith('.sj')) {
            void vscode.window.showErrorMessage('SuperJ debug: "program" must be a .sj file with a main method.');
            return undefined;
        }
        await saveIfDirty(vscode.Uri.file(file));
        let mainClass: string | undefined = config.mainClass;
        if (!mainClass) {
            const decls = scanFile(fs.readFileSync(file, 'utf8'));
            const m = findMains(decls);
            if (!m.length) { void vscode.window.showErrorMessage(`SuperJ debug: ${path.basename(file)} has no main method.`); return undefined; }
            mainClass = m[0].qualifiedName;
        }
        const plan = planFor(file, mainClass, true, []);
        if (typeof plan === 'string') { showToolchainError(plan); return undefined; }
        const dap = lldbDap();
        if (!dap) {
            void vscode.window.showErrorMessage('SuperJ debug needs lldb-dap (part of LLVM). Install LLVM or set "superj.lldbDapPath".', 'Open Settings')
                .then(c => { if (c) void vscode.commands.executeCommand('workbench.action.openSettings', 'superj.lldbDapPath'); });
            return undefined;
        }
        const built = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification, title: `Building ${mainClass} (debug)…`, cancellable: true,
        }, async (_p, ct) => {
            output.appendLine(`$ ${plan.buildArgs.cmd} ${plan.buildArgs.args.join(' ')}   (in ${plan.cwd})`);
            const r = await run(plan.buildArgs.cmd, plan.buildArgs.args, plan.cwd, { token: ct });
            output.appendLine((r.stdout + r.stderr).trim());
            return r.code === 0 && !token?.isCancellationRequested;
        });
        if (!built || !fs.existsSync(plan.exe)) {
            output.show(true);
            void vscode.window.showErrorMessage('SuperJ debug build failed. See the SuperJ output.');
            return undefined;
        }
        const formatter = this.ctx.asAbsolutePath(path.join('lldb', 'sjfmt.py'));
        const project = findProject(file);
        return {
            ...config,
            program: plan.exe,
            cwd: config.cwd ?? project?.root ?? path.dirname(file),
            args: config.args ?? [],
            env: { ...(config.env ?? {}) },
            stopOnEntry: config.stopOnEntry ?? false,
            initCommands: [
                ...(config.initCommands ?? []),
                `command script import ${JSON.stringify(formatter)}`,
            ],
            sourceMap: config.sourceMap,
        };
    }
}

export class DebugAdapterFactory implements vscode.DebugAdapterDescriptorFactory {
    createDebugAdapterDescriptor(): vscode.ProviderResult<vscode.DebugAdapterDescriptor> {
        const dap = lldbDap();
        if (!dap) throw new Error('lldb-dap not found. Set "superj.lldbDapPath".');
        return new vscode.DebugAdapterExecutable(dap, []);
    }
}

// ---------------------------------------------------------------------------------------------
// Tests: `// UNIT` suites under test/, each `@Test static void` case (superj test).

export class TestSupport implements vscode.Disposable {
    readonly ctrl = vscode.tests.createTestController('superj', 'SuperJ');
    private disposables: vscode.Disposable[] = [];

    constructor(private index: SymbolIndex) {
        this.ctrl.resolveHandler = async () => { await this.index.ready; this.refreshAll(); };
        this.ctrl.refreshHandler = async () => { await this.index.rebuild(); this.refreshAll(); };
        this.ctrl.createRunProfile('Run', vscode.TestRunProfileKind.Run, (req, tok) => this.runTests(req, tok), true);
        this.disposables.push(this.ctrl, index.onDidChange(() => this.refreshAll()));
    }

    dispose() { this.disposables.forEach(d => d.dispose()); }

    private refreshAll() {
        const seen = new Set<string>();
        for (const f of this.index.allFiles()) {
            if (f.origin !== 'workspace' || !f.decls.isUnitSuite) continue;
            const id = f.uri.toString();
            seen.add(id);
            let item = this.ctrl.items.get(id);
            const cls = allTypes(f.decls).find(t => !t.outer);
            const label = cls?.name ?? path.basename(f.uri.fsPath, '.sj');
            if (!item) {
                item = this.ctrl.createTestItem(id, label, f.uri);
                this.ctrl.items.add(item);
            }
            item.label = label;
            const p = f.lines.position(cls?.nameStart ?? 0);
            item.range = new vscode.Range(p.line, p.character, p.line, p.character + label.length);
            const cases: vscode.TestItem[] = [];
            for (const t of allTypes(f.decls)) {
                for (const m of t.members) {
                    if (m.kind !== 'method' || !m.annotations.includes('Test')) continue;
                    const c = this.ctrl.createTestItem(`${id}#${t.name}.${m.name}`, m.name, f.uri);
                    const a = f.lines.position(m.nameStart);
                    c.range = new vscode.Range(a.line, a.character, a.line, a.character + m.name.length);
                    if (m.annotations.includes('Ignore')) c.description = 'ignored';
                    cases.push(c);
                }
            }
            item.children.replace(cases);
        }
        this.ctrl.items.forEach(i => { if (!seen.has(i.id)) this.ctrl.items.delete(i.id); });
    }

    private async runTests(req: vscode.TestRunRequest, token: vscode.CancellationToken) {
        const runner = this.ctrl.createTestRun(req);
        const queue: vscode.TestItem[] = [];
        if (req.include) queue.push(...req.include);
        else this.ctrl.items.forEach(i => queue.push(i));
        const excluded = new Set((req.exclude ?? []).map(i => i.id));
        // Group into (suite, case filter) invocations.
        for (const item of queue) {
            if (token.isCancellationRequested) break;
            if (excluded.has(item.id)) continue;
            const suite = item.parent ?? item;
            const caseName = item.parent ? item.label : undefined;
            const cases: vscode.TestItem[] = [];
            if (caseName) cases.push(item);
            else suite.children.forEach(c => { if (!excluded.has(c.id)) cases.push(c); });
            cases.forEach(c => runner.started(c));
            runner.started(suite);
            await this.runSuite(suite, caseName, cases, runner, token);
        }
        runner.end();
    }

    private async runSuite(suite: vscode.TestItem, caseName: string | undefined, cases: vscode.TestItem[],
        runner: vscode.TestRun, token: vscode.CancellationToken) {
        const file = suite.uri!.fsPath;
        await saveIfDirty(suite.uri!);
        const tc = resolveToolchain();
        if (!tc.sjHome && tc.superj === 'superj') {
            const msg = new vscode.TestMessage(sjHomeFailureMessage(tc));
            runner.errored(suite, msg);
            cases.forEach(c => runner.errored(c, msg));
            return;
        }
        const project = findProject(file);
        let cwd: string, args: string[];
        if (project?.name) {
            cwd = project.root;
            args = ['test', '--file-filter', path.relative(project.root, file)];
        } else {
            cwd = path.dirname(file);
            args = ['test', path.dirname(file), '--file-filter', path.basename(file)];
        }
        if (caseName) args.push('--case-filter', caseName);
        runner.appendOutput(`$ superj ${args.join(' ')}\r\n`);
        const started = Date.now();
        const r = await run(tc.superj, args, cwd, { token });
        const text = r.stdout + r.stderr;
        runner.appendOutput(text.replace(/\r?\n/g, '\r\n'));
        const results = parseTestOutput(text);
        const elapsed = Date.now() - started;
        let anyFailed = false;
        for (const c of cases) {
            const res = results.get(c.label);
            if (!res) {
                if (results.size === 0 && r.code !== 0) {
                    const diag = text.split('\n').filter(l => /error/.test(l)).slice(0, 20).join('\n') || text.slice(-2000);
                    runner.errored(c, new vscode.TestMessage(diag || `superj test exited with ${r.code}`));
                    anyFailed = true;
                } else if (caseName) {
                    runner.skipped(c);
                } else runner.skipped(c);
                continue;
            }
            if (res.status === 'ok') runner.passed(c, res.ms ?? elapsed);
            else if (res.status === 'ignored') runner.skipped(c);
            else {
                anyFailed = true;
                const m = new vscode.TestMessage(res.message.trim() || 'FAILED');
                const loc = res.location ?? (c.uri && c.range ? new vscode.Location(c.uri, c.range) : undefined);
                if (loc) m.location = loc;
                runner.failed(c, m, res.ms);
            }
        }
        if (anyFailed || r.code !== 0) runner.failed(suite, new vscode.TestMessage(anyFailed ? 'Some tests failed.' : `superj test exited with ${r.code}`));
        else runner.passed(suite, elapsed);
    }
}

interface CaseResult { status: 'ok' | 'failed' | 'ignored'; message: string; ms?: number; location?: vscode.Location }

/** `test Class.method ... ok|FAILED|ignored` lines, with the indented failure text that follows. */
export function parseTestOutput(text: string): Map<string, CaseResult> {
    const out = new Map<string, CaseResult>();
    let cur: CaseResult | undefined;
    for (const raw of text.split(/\r?\n/)) {
        const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
        const m = /^\s*test\s+(?:[\w.$]+\.)?([\w$]+)\s+\.\.\.\s+(ok|FAILED|failed|ignored|IGNORED)(?:\s*\((\d+(?:\.\d+)?)\s*ms\))?/.exec(line);
        if (m) {
            const st = m[2].toLowerCase();
            cur = { status: st === 'ok' ? 'ok' : st === 'ignored' ? 'ignored' : 'failed', message: '', ms: m[3] ? +m[3] : undefined };
            out.set(m[1], cur);
            continue;
        }
        if (/^\s*test result:/.test(line) || /^(PASS|FAIL|ok|----)\b/.test(line.trim())) { cur = undefined; continue; }
        if (cur && cur.status === 'failed' && line.trim()) {
            cur.message += line.replace(/^\s{8}/, '') + '\n';
            const at = /\(([\w.\/-]+\.sj):(\d+)\)|\bat\s+((?:\/|\.\/)?[\w.\/-]+\.sj):(\d+)/.exec(line);
            if (at && !cur.location) {
                const f = at[1] ?? at[3];
                const ln = +(at[2] ?? at[4]) - 1;
                const uri = resolveSourceName(f);
                if (uri) cur.location = new vscode.Location(uri, new vscode.Position(Math.max(0, ln), 0));
            }
        }
    }
    return out;
}

// ---------------------------------------------------------------------------------------------
// Terminal links: ContractViolation / stack frames name a file without a full path.

let sourceIndexRef: SymbolIndex | undefined;

function resolveSourceName(name: string): vscode.Uri | undefined {
    if (path.isAbsolute(name) && fs.existsSync(name)) return vscode.Uri.file(name);
    const files = sourceIndexRef?.allFiles() ?? [];
    const norm = name.replace(/^\.\//, '');
    const hit = files.find(f => f.uri.fsPath.endsWith(path.sep + norm)) ?? files.find(f => path.basename(f.uri.fsPath) === path.basename(norm));
    return hit?.uri;
}

interface SjLink extends vscode.TerminalLink { uri: vscode.Uri; line: number }

export class SourceLinkProvider implements vscode.TerminalLinkProvider<SjLink> {
    constructor(index: SymbolIndex) { sourceIndexRef = index; }

    provideTerminalLinks(ctx: vscode.TerminalLinkContext): SjLink[] {
        const out: SjLink[] = [];
        // `at pkg.Class.method(File.sj:41)` and `… at src/model/Ledger.sj:41`
        const re = /\(([\w.$-]+\.sj):(\d+)\)|\bat\s+((?:\.?\/)?[\w.\/-]*\.sj):(\d+)/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(ctx.line))) {
            const name = m[1] ?? m[3];
            if (path.isAbsolute(name)) continue; // VS Code links absolute paths itself
            const uri = resolveSourceName(name);
            if (!uri) continue;
            const start = m.index + m[0].indexOf(name);
            const len = name.length + 1 + (m[2] ?? m[4]).length;
            out.push({ startIndex: start, length: len, tooltip: `Open ${name}`, uri, line: +(m[2] ?? m[4]) });
        }
        return out;
    }

    async handleTerminalLink(link: SjLink) {
        const doc = await vscode.workspace.openTextDocument(link.uri);
        const pos = new vscode.Position(Math.max(0, link.line - 1), 0);
        await vscode.window.showTextDocument(doc, { selection: new vscode.Range(pos, pos) });
    }
}

// ---------------------------------------------------------------------------------------------
// Task provider: superj build/run/check/test/clean for each Build.sj in the workspace.

export class TaskProvider implements vscode.TaskProvider {
    async provideTasks(): Promise<vscode.Task[]> {
        const builds = await vscode.workspace.findFiles('**/Build.sj', '{**/target/**,**/node_modules/**}', 50);
        const tasks: vscode.Task[] = [];
        for (const b of builds) {
            const dir = path.dirname(b.fsPath);
            const folder = vscode.workspace.getWorkspaceFolder(b);
            const rel = folder ? path.relative(folder.uri.fsPath, dir) || '.' : dir;
            for (const cmd of ['build', 'run', 'check', 'test', 'clean']) {
                tasks.push(this.make({ type: 'superj', command: cmd, cwd: dir }, folder, `${cmd} (${rel})`));
            }
        }
        return tasks;
    }

    resolveTask(task: vscode.Task): vscode.Task | undefined {
        const def = task.definition as { type: string; command?: string; args?: string[]; cwd?: string };
        if (!def.command) return undefined;
        return this.make(def, task.scope as vscode.WorkspaceFolder | undefined, task.name);
    }

    private make(def: { type: string; command?: string; args?: string[]; cwd?: string }, folder: vscode.WorkspaceFolder | undefined, name: string) {
        const tc = resolveToolchain();
        const cwd = def.cwd ?? folder?.uri.fsPath;
        const t = new vscode.Task(def, folder ?? vscode.TaskScope.Workspace, name, 'superj',
            new vscode.ProcessExecution(tc.superj, [def.command!, ...(def.args ?? [])], { cwd, env: envStrings() }),
            '$superj');
        if (def.command === 'build') t.group = vscode.TaskGroup.Build;
        if (def.command === 'test') t.group = vscode.TaskGroup.Test;
        return t;
    }
}
