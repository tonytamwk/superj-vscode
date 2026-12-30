// Diagnostics: `superj check` (on save, or on request), the editor-side checks the IntelliJ
// plugin's SuperJAnnotator made, and Build.sj manifest validation. LSP publishes one list per
// file, so each source keeps its own layer and the hub publishes their union.

import * as fs from 'fs';
import * as path from 'path';
import { Connection, Diagnostic, DiagnosticSeverity, Range } from 'vscode-languageserver';
import { TextDocument } from 'vscode-languageserver-textdocument';
import { validateManifest } from '../common/manifest';
import { CheckResult } from '../common/protocol';
import { findProject, run, sdkPath, Toolchain, toolchainMissing } from '../common/toolchain';
import { shadowFile, shadowProject } from './shadow';
import { canonicalUri, pathToUri, uriToPath } from './workspace';

type Layer = 'check' | 'editor' | 'manifest';

export class DiagnosticsHub {
    private layers = new Map<string, Map<Layer, Diagnostic[]>>();

    /** A link for a diagnostic code (to the manual), when there is one. */
    linkCode?: (code: string) => string | undefined;

    constructor(private connection: Connection) { }

    set(uri: string, layer: Layer, diags: Diagnostic[]) {
        uri = canonicalUri(uri);
        const m = this.layers.get(uri) ?? new Map<Layer, Diagnostic[]>();
        if (diags.length) m.set(layer, diags); else m.delete(layer);
        if (m.size) this.layers.set(uri, m); else this.layers.delete(uri);
        const diagnostics = [...m.values()].flat().map(d => {
            const href = typeof d.code === 'string' && !d.codeDescription ? this.linkCode?.(d.code) : undefined;
            return href ? { ...d, codeDescription: { href } } : d;
        });
        void this.connection.sendDiagnostics({ uri, diagnostics });
    }
}

// ---------------------------------------------------------------------------------------------
// superj check

/** `file.sj:line:col: error[E_CODE]: message` (code optional), as superj prints it. */
export const DIAG_RE = /^((?:[A-Za-z]:)?[^\s:][^:]*\.sj):(\d+):(\d+):\s*(error|warning|note|info)(?:\[(\w+)\])?:\s*(.*)$/;

/** `file.sj:line:col: message` with no severity, as parse errors print: an error. */
const UNTAGGED_RE = /^((?:[A-Za-z]:)?[^\s:][^:]*\.sj):(\d+):(\d+):\s*(.*)$/;

function untagged(line: string): RegExpExecArray | null {
    const m = UNTAGGED_RE.exec(line);
    if (!m) return null;
    // Same groups as DIAG_RE: file, line, col, severity, code, message.
    const r = [m[0], m[1], m[2], m[3], 'error', undefined, m[4]] as unknown as RegExpExecArray;
    return r;
}

/** Claim-layer codes (capabilities, architecture, purity, noalloc) — shown with a distinct source. */
const CLAIM_CODES = new Set(['E_CAP_DENIED', 'E_ARCH_DENIED', 'E_IMPURE', 'E_CONTRACT_IMPURE', 'E_NOALLOC']);

export function parseDiagnostics(out: string, cwd: string): { file: string; diag: Diagnostic }[] {
    const res: { file: string; diag: Diagnostic }[] = [];
    let last: Diagnostic | undefined;
    for (const raw of out.split(/\r?\n/)) {
        const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
        const m = DIAG_RE.exec(line) ?? untagged(line);
        if (m) {
            const [, file, l, c, sev, code, msg] = m;
            const ln = Math.max(0, +l - 1), col = Math.max(0, +c - 1);
            const d: Diagnostic = { range: Range.create(ln, col, ln, col + 1), message: msg, severity: severity(sev), source: 'superj' };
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

function severity(s: string): DiagnosticSeverity {
    switch (s) {
        case 'error': return DiagnosticSeverity.Error;
        case 'warning': return DiagnosticSeverity.Warning;
        default: return DiagnosticSeverity.Information;
    }
}

export class Checker {
    private running = new Map<string, AbortController>();
    /** Files each check root last reported on, so a clean re-check clears them. */
    private reported = new Map<string, Set<string>>();

    constructor(
        private hub: DiagnosticsHub,
        private toolchain: () => Toolchain,
        private checkArgs: () => string[],
        private openText: (uri: string) => string | undefined,
        private openDocuments: () => { fsPath: string; text: string }[],
        private log: (msg: string) => void,
        /** Simple and qualified names of the classes under a project's `test/support/`. */
        private supportTypes: (projectRoot: string) => Set<string> = () => new Set(),
    ) { }

    /**
     * \`superj check\` compiles // UNIT suites without the \`test/support/\` library layer that
     * \`superj test\` gives them (toolchain 1.3.12073), so each use of a support class is a false
     * "cannot find class". Drop those, in the project's test files only.
     */
    private withoutSupportGaps(root: string, file: string, diags: Diagnostic[]): Diagnostic[] {
        if (!file.startsWith(path.join(root, 'test') + path.sep)) return diags;
        const names = this.supportTypes(root);
        if (!names.size) return diags;
        return diags.filter(d => {
            const m = /^cannot find class '([\w$.]+)'$/.exec(d.message);
            return !(m && names.has(m[1]));
        });
    }

    /**
     * Check the Build.sj project holding `uri`, or the single file when there is none. With
     * `unsaved`, open editors' text is checked instead of what is on disk (see shadow.ts).
     */
    async check(uri: string, unsaved = false): Promise<CheckResult> {
        const tc = this.toolchain();
        if (toolchainMissing(tc)) return { status: 'noToolchain', errors: 0, warnings: 0 };
        const file = uriToPath(uri);
        const project = findProject(file);
        const extra = this.checkArgs();
        let cwd: string, args: string[], key: string;
        let toReal = (p: string) => p;
        if (project) {
            cwd = project.root;
            args = ['check', ...extra];
            key = project.root;
        } else {
            cwd = path.dirname(file);
            args = ['check', file, ...extra];
            key = file;
        }
        if (unsaved) {
            try {
                if (project) {
                    const overlays = new Map<string, string>();
                    for (const d of this.openDocuments()) if (d.fsPath.startsWith(project.root + path.sep)) overlays.set(d.fsPath, d.text);
                    const sh = shadowProject(project.root, overlays);
                    cwd = sh.dir;
                    toReal = sh.toReal;
                } else {
                    // A closed loose file has no buffer: its disk copy is what to check.
                    const text = this.openText(uri);
                    if (text !== undefined) {
                        const sh = shadowFile(file, text);
                        cwd = sh.dir;
                        args = ['check', path.join(sh.dir, path.basename(file)), ...extra];
                        toReal = sh.toReal;
                    }
                }
            } catch (e) {
                this.log(`[check] could not mirror ${key} for an unsaved check: ${e}`);
                return { status: 'failed', errors: 0, warnings: 0, message: String(e) };
            }
        }
        if (!project) {
            const sdk = sdkPath(tc);
            if (sdk) args.push('--sdk-path', sdk);
        }
        this.running.get(key)?.abort();
        const ac = new AbortController();
        this.running.set(key, ac);
        try {
            const r = await run(tc, tc.superj, args, cwd, { timeoutMs: 300000, signal: ac.signal });
            if (ac.signal.aborted) return { status: 'cancelled', errors: 0, warnings: 0 };
            const text = r.stdout + '\n' + r.stderr;
            const parsed = parseDiagnostics(text, cwd);
            if (unsaved) {
                for (const p of parsed) {
                    p.file = toReal(p.file);
                    p.diag.message = p.diag.message.split(cwd).join(key);
                }
                this.log(`[check] ${key} (unsaved edits): ${parsed.length} diagnostic(s)`);
            } else {
                this.log(`$ superj ${args.join(' ')}   (in ${cwd})\n${text.trim()}`);
            }
            const byFile = new Map<string, Diagnostic[]>();
            if (project) {
                const kept = parsed.filter(p => this.withoutSupportGaps(project.root, p.file, [p.diag]).length);
                parsed.length = 0;
                parsed.push(...kept);
            }
            for (const p of parsed) {
                const list = byFile.get(p.file) ?? [];
                list.push(p.diag);
                byFile.set(p.file, list);
            }
            for (const old of this.reported.get(key) ?? []) if (!byFile.has(old)) this.hub.set(pathToUri(old), 'check', []);
            if (!project && !byFile.has(file)) this.hub.set(uri, 'check', []);
            for (const [f, diags] of byFile) {
                const u = pathToUri(f);
                this.hub.set(u, 'check', this.widen(u, diags));
            }
            this.reported.set(key, new Set(byFile.keys()));
            const errors = parsed.filter(p => p.diag.severity === DiagnosticSeverity.Error).length;
            const warnings = parsed.length - errors;
            if (r.code !== 0 && parsed.length === 0) {
                return { status: 'failed', errors, warnings, exitCode: r.code, message: (r.stderr || r.stdout).trim().slice(-2000) };
            }
            return { status: 'ok', errors, warnings, exitCode: r.code };
        } finally {
            if (this.running.get(key) === ac) this.running.delete(key);
        }
    }

    /** Point the squiggle at the whole token at the reported column, not a single character. */
    private widen(uri: string, diags: Diagnostic[]): Diagnostic[] {
        let text = this.openText(uri);
        if (text === undefined) {
            try { text = fs.readFileSync(uriToPath(uri), 'utf8'); } catch { return diags; }
        }
        const lines = text.split('\n');
        for (const d of diags) {
            const l = lines[d.range.start.line];
            if (l === undefined) continue;
            const c = d.range.start.character;
            d.data = classify(d.message);
            if (relocateParseError(d, lines)) continue;
            if (placeOnName(d, l)) continue;
            const m = /^[A-Za-z_$][\w$]*|^"(?:[^"\\]|\\.)*"|^\S/.exec(l.slice(c));
            if (m) d.range = Range.create(d.range.start.line, c, d.range.start.line, c + m[0].length);
        }
        return diags;
    }
}

/** What a quick fix needs to know about a compiler diagnostic; carried in `Diagnostic.data`. */
export type FixData =
    | { kind: 'unresolvedClass'; name: string }
    | { kind: 'unresolvedMethod'; name: string; owner?: string }
    | { kind: 'unresolvedVariable'; name: string }
    | { kind: 'missingToken'; token: string }
    | { kind: 'missingMethods'; type: string; name: string }
    | { kind: 'unknownField'; name: string; owner: string };

export function classify(message: string): FixData | undefined {
    let m = /^cannot find class '([\w$.]+)'/.exec(message);
    if (m) return { kind: 'unresolvedClass', name: m[1] };
    m = /^cannot find symbol: method '([\w$]+)' in '([\w$.]+)'/.exec(message);
    if (m) return { kind: 'unresolvedMethod', name: m[1], owner: m[2] };
    m = /^no method binding for '([\w$]+)'/.exec(message);
    if (m) return { kind: 'unresolvedMethod', name: m[1] };
    m = /^cannot find symbol: (?:variable|field) '([\w$]+)'/.exec(message);
    if (m) return { kind: 'unresolvedVariable', name: m[1] };
    m = /no field '([\w$]+)' in class '([\w$.]+)'/.exec(message);
    if (m) return { kind: 'unknownField', name: m[1], owner: m[2] };
    m = /^class '([\w$]+)' must implement the abstract method '([\w$]+)'/.exec(message);
    if (m) return { kind: 'missingMethods', type: m[1], name: m[2] };
    m = /^Parse error: Expected '([^']+)' but found/i.exec(message);
    if (m) return { kind: 'missingToken', token: m[1] };
    return undefined;
}

/**
 * For "cannot find …" errors the reported column is not always the name's (it can be the `(`
 * after a method name, or the variable being declared): squiggle the quoted name on that line,
 * the occurrence nearest the column.
 */
function placeOnName(d: Diagnostic, line: string): boolean {
    const fix = d.data as FixData | undefined;
    if (!fix || fix.kind === 'missingToken' || fix.kind === 'missingMethods') return false;
    const name = fix.name.split('.').pop()!;
    const re = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`, 'g');
    const col = d.range.start.character;
    let best: number | undefined;
    for (let m; (m = re.exec(line));) {
        if (best === undefined || Math.abs(m.index - col) < Math.abs(best - col)) best = m.index;
    }
    if (best === undefined) return false;
    d.range = Range.create(d.range.start.line, best, d.range.start.line, best + name.length);
    return true;
}

/**
 * The parser reports a missing token where it found the next one: `Expected ';' but found int`
 * lands on the following statement, possibly lines below the edit. When that token starts its
 * line, point at the end of the previous line of code instead, where the token is missing; the
 * message keeps the position the compiler reported.
 */
function relocateParseError(d: Diagnostic, lines: string[]): boolean {
    if (!/^Parse error:.*\bexpected\b/i.test(d.message)) return false;
    const { line, character } = d.range.start;
    if ((lines[line] ?? '').slice(0, character).trim()) return false;
    for (let i = line - 1; i >= 0 && i >= line - 50; i--) {
        const code = stripLineComment(lines[i]).replace(/\s+$/, '');
        if (!code.trim() || /^\s*(\*|\/\*)/.test(code)) continue;
        const tok = /(?:[\w$]+|"(?:[^"\\]|\\.)*"|\S)$/.exec(code)!;
        d.range = Range.create(i, tok.index, i, code.length);
        d.message += `\n(reported at line ${line + 1}, column ${character + 1})`;
        return true;
    }
    return false;
}

/** A line without its `//` comment (a `//` inside a string literal is kept). */
function stripLineComment(l: string): string {
    let inStr = false;
    for (let i = 0; i < l.length; i++) {
        const ch = l[i];
        if (inStr) { if (ch === '\\') i++; else if (ch === '"') inStr = false; continue; }
        if (ch === '"') inStr = true;
        else if (ch === '/' && l[i + 1] === '/') return l.slice(0, i);
    }
    return l;
}

// ---------------------------------------------------------------------------------------------
// Editor-side checks (no compiler round-trip), as SuperJAnnotator did.

export function annotate(text: string): Diagnostic[] {
    const out: Diagnostic[] = [];
    // `requires`/`ensures` must sit between a signature and its body.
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
        const cm = /^\s*(requires|ensures)\b/.exec(code);
        if (cm) {
            const prevCode = lines.slice(0, i).reverse().find(l => l.trim() && !l.trim().startsWith('//'))?.trim() ?? '';
            if (prevCode.endsWith(';') || prevCode.endsWith('}') || prevCode.endsWith('{')) {
                const col = line.indexOf(cm[1]);
                out.push({
                    range: Range.create(i, col, i, col + cm[1].length),
                    message: `'${cm[1]}' clauses go between a method signature and its body.`,
                    severity: DiagnosticSeverity.Warning,
                    source: 'superj',
                });
            }
        }
    });
    return out;
}

/** Build.sj validation, as LSP diagnostics. */
export function manifestDiagnostics(doc: TextDocument, projectPackages: Set<string>): Diagnostic[] {
    return validateManifest(doc.getText(), uriToPath(doc.uri), projectPackages).map(p => ({
        range: Range.create(doc.positionAt(p.start), doc.positionAt(p.end)),
        message: p.message,
        severity: p.severity === 'error' ? DiagnosticSeverity.Error : DiagnosticSeverity.Warning,
        source: 'Build.sj',
    }));
}
