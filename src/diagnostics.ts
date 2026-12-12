// Compiler diagnostics in the editor: `superj check` on save, plus the editor-side checks the
// IntelliJ plugin's SuperJAnnotator made (contract clause placement).

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { findProject, output, resolveToolchain, run, sdkPath, sjHomeFailureMessage } from './toolchain';

/** `file.sj:line:col: error[E_CODE]: message` (code optional), as superj prints it. */
export const DIAG_RE = /^((?:[A-Za-z]:)?[^\s:][^:]*\.sj):(\d+):(\d+):\s*(error|warning|note|info)(?:\[(\w+)\])?:\s*(.*)$/;

/** Claim-layer codes (capabilities, architecture, purity, noalloc) — shown with a distinct tag. */
const CLAIM_CODES = new Set(['E_CAP_DENIED', 'E_ARCH_DENIED', 'E_IMPURE', 'E_CONTRACT_IMPURE', 'E_NOALLOC']);

export interface ParsedDiagnostic {
    file: string;
    diag: vscode.Diagnostic;
}

export function parseDiagnostics(out: string, cwd: string): ParsedDiagnostic[] {
    const res: ParsedDiagnostic[] = [];
    let last: vscode.Diagnostic | undefined;
    for (const raw of out.split(/\r?\n/)) {
        const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
        const m = DIAG_RE.exec(line);
        if (m) {
            const [, file, l, c, sev, code, msg] = m;
            const ln = Math.max(0, +l - 1), col = Math.max(0, +c - 1);
            const d = new vscode.Diagnostic(new vscode.Range(ln, col, ln, col + 1), msg, severity(sev));
            d.source = 'superj';
            if (code) {
                d.code = code;
                if (CLAIM_CODES.has(code)) d.source = 'superj claims';
            }
            res.push({ file: path.resolve(cwd, file), diag: d });
            last = d;
            continue;
        }
        // Indented follow-up lines (help/notes) extend the previous message.
        if (last && /^\s+(=|help|note|hint)\b/.test(line)) last.message += '\n' + line.trim();
        else if (!line.trim()) last = undefined;
    }
    return res;
}

function severity(s: string): vscode.DiagnosticSeverity {
    switch (s) {
        case 'error': return vscode.DiagnosticSeverity.Error;
        case 'warning': return vscode.DiagnosticSeverity.Warning;
        default: return vscode.DiagnosticSeverity.Information;
    }
}

export class Checker implements vscode.Disposable {
    readonly collection = vscode.languages.createDiagnosticCollection('superj');
    private running = new Map<string, vscode.CancellationTokenSource>();
    /** Files each check root last reported on, so a clean re-check clears them. */
    private reported = new Map<string, Set<string>>();
    private warnedNoToolchain = false;
    private disposables: vscode.Disposable[] = [];

    constructor() {
        this.disposables.push(
            this.collection,
            vscode.workspace.onDidSaveTextDocument(d => {
                if (d.languageId !== 'superj') return;
                if (!vscode.workspace.getConfiguration('superj').get<boolean>('checkOnSave', true)) return;
                void this.check(d.uri);
            }),
        );
    }

    dispose() { this.disposables.forEach(d => d.dispose()); }

    /** Check the Build.sj project holding `uri`, or the single file when there is none. */
    async check(uri: vscode.Uri, interactive = false): Promise<void> {
        const tc = resolveToolchain();
        if (!tc.sjHome && tc.superj === 'superj') {
            if (interactive || !this.warnedNoToolchain) {
                this.warnedNoToolchain = true;
                output.appendLine(sjHomeFailureMessage(tc));
                void vscode.window.showWarningMessage('SuperJ: cannot find the SuperJ toolchain (SJ_HOME).', 'Open Settings', 'Details')
                    .then(c => {
                        if (c === 'Open Settings') void vscode.commands.executeCommand('workbench.action.openSettings', 'superj.sjHome');
                        if (c === 'Details') output.show();
                    });
            }
            return;
        }
        const file = uri.fsPath;
        const project = findProject(file);
        const extra = vscode.workspace.getConfiguration('superj').get<string[]>('checkArgs', []);
        let cwd: string, args: string[], key: string;
        if (project) {
            cwd = project.root;
            args = ['check', ...extra];
            key = project.root;
        } else {
            cwd = path.dirname(file);
            args = ['check', file, ...extra];
            const sdk = sdkPath(tc);
            if (sdk) args.push('--sdk-path', sdk);
            key = file;
        }
        this.running.get(key)?.cancel();
        const cts = new vscode.CancellationTokenSource();
        this.running.set(key, cts);
        const status = vscode.window.setStatusBarMessage('$(sync~spin) superj check…');
        try {
            const r = await run(tc.superj, args, cwd, { timeoutMs: 300000, token: cts.token });
            if (cts.token.isCancellationRequested) return;
            const text = r.stdout + '\n' + r.stderr;
            output.appendLine(`$ superj ${args.join(' ')}   (in ${cwd})`);
            output.appendLine(text.trim());
            const parsed = parseDiagnostics(text, cwd);
            const byFile = new Map<string, vscode.Diagnostic[]>();
            for (const p of parsed) {
                const list = byFile.get(p.file) ?? [];
                list.push(p.diag);
                byFile.set(p.file, list);
            }
            for (const old of this.reported.get(key) ?? []) if (!byFile.has(old)) this.collection.delete(vscode.Uri.file(old));
            if (!project && !byFile.has(file)) this.collection.delete(uri);
            for (const [f, diags] of byFile) {
                const u = vscode.Uri.file(f);
                this.collection.set(u, widen(u, diags));
            }
            this.reported.set(key, new Set(byFile.keys()));
            if (r.code !== 0 && parsed.length === 0 && interactive) {
                void vscode.window.showErrorMessage(`superj check failed (exit ${r.code}). See the SuperJ output.`, 'Show Output')
                    .then(c => { if (c) output.show(); });
            } else if (interactive) {
                const errs = parsed.filter(p => p.diag.severity === vscode.DiagnosticSeverity.Error).length;
                const warns = parsed.length - errs;
                void vscode.window.setStatusBarMessage(`superj check: ${errs} error(s), ${warns} warning(s)`, 5000);
            }
        } finally {
            status.dispose();
            if (this.running.get(key) === cts) this.running.delete(key);
        }
    }
}

/** Point the squiggle at the whole token at the reported column, not a single character. */
function widen(uri: vscode.Uri, diags: vscode.Diagnostic[]): vscode.Diagnostic[] {
    let lines: string[] | undefined;
    const doc = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
    try { lines = doc ? doc.getText().split('\n') : fs.readFileSync(uri.fsPath, 'utf8').split('\n'); } catch { /* ignore */ }
    if (!lines) return diags;
    for (const d of diags) {
        const l = lines[d.range.start.line];
        if (l === undefined) continue;
        const c = d.range.start.character;
        const m = /^[A-Za-z_$][\w$]*|^"(?:[^"\\]|\\.)*"|^\S/.exec(l.slice(c));
        if (m) d.range = new vscode.Range(d.range.start.line, c, d.range.start.line, c + m[0].length);
    }
    return diags;
}

// ---------------------------------------------------------------------------------------------
// Editor-side checks (no compiler round-trip), as SuperJAnnotator did.

export function registerAnnotator(ctx: vscode.ExtensionContext) {
    const coll = vscode.languages.createDiagnosticCollection('superj-editor');
    const update = (doc: vscode.TextDocument) => {
        if (doc.languageId !== 'superj') return;
        coll.set(doc.uri, annotate(doc));
    };
    ctx.subscriptions.push(
        coll,
        vscode.workspace.onDidChangeTextDocument(e => update(e.document)),
        vscode.workspace.onDidOpenTextDocument(update),
        vscode.workspace.onDidCloseTextDocument(d => coll.delete(d.uri)),
    );
    vscode.workspace.textDocuments.forEach(update);
}

function annotate(doc: vscode.TextDocument): vscode.Diagnostic[] {
    const out: vscode.Diagnostic[] = [];
    const text = doc.getText();
    // `result` is only meaningful in an `ensures` clause.
    const lines = text.split('\n');
    let inBlock = false;
    lines.forEach((line, i) => {
        let code = line;
        if (inBlock) {
            const e = code.indexOf('*/');
            if (e < 0) return;
            code = ' '.repeat(e + 2) + code.slice(e + 2);
            inBlock = false;
        }
        code = code.replace(/"(?:[^"\\]|\\.)*"/g, s => ' '.repeat(s.length)).replace(/\/\/.*$/, '');
        const b = code.indexOf('/*');
        if (b >= 0 && code.indexOf('*/', b) < 0) { inBlock = true; code = code.slice(0, b); }
        // requires/ensures must sit between a signature and its body.
        const cm = /^\s*(requires|ensures)\b/.exec(code);
        if (cm) {
            const prevCode = lines.slice(0, i).reverse().find(l => l.trim() && !l.trim().startsWith('//'))?.trim() ?? '';
            if (prevCode.endsWith(';') || prevCode.endsWith('}') || prevCode.endsWith('{')) {
                const col = line.indexOf(cm[1]);
                const d = new vscode.Diagnostic(new vscode.Range(i, col, i, col + cm[1].length),
                    `'${cm[1]}' clauses go between a method signature and its body.`, vscode.DiagnosticSeverity.Warning);
                d.source = 'superj';
                out.push(d);
            }
        }
    });
    return out;
}
