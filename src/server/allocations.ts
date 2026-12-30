// Where allocations go: `superj compile --dump-escape --report-carve-outs` prints, per method,
// where escape analysis placed each allocation (stack, an arena block, the caller's region, the
// global arena that never frees) and which calls fall out of a region. For files the user turns
// this on for, the placements show as inlay hints at the end of their lines.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { InlayHint, MarkupKind, Position, Range } from 'vscode-languageserver';
import { findProject, run, sdkPath, Toolchain } from '../common/toolchain';
import { canonicalUri, FileEntry, uriToPath } from './workspace';

export interface Allocation {
    /** 1-based, as the compiler prints. */
    line: number;
    col: number;
    /** The allocated type, or for a carve-out the callee. */
    what: string;
    /** `new`, `newarray`, `call`, `bin`, …; `carve` for a call carved out of a region. */
    kind: string;
    /** The placement (`STACK`, `GLOBAL/frame`, …) or, for a carve-out, the region it leaves. */
    outcome: string;
    /** The rest of the compiler's line: block, depth, loop, bind, escape grade; for a carve-out, why. */
    detail: string;
    method?: string;
    /** The source line when the report was made: the hint shows only while the line is unchanged. */
    lineText: string;
}

export interface AllocationReportResult { shown: boolean; allocations: number; carveOuts: number; error?: string }

const ALLOC_RE = /^\s+(\d+):(\d+)\s+(.+?) \(line \d+\) kind=(\S+)\s+file=(\S+)\s+(.*?)\s+->\s+(.+?)\s*$/;
const CARVE_RE = /^(.+?\.sj):(\d+):(\d+): carve-out: (\S+) is carved out of (.+?) -- (.*)$/;
const METHOD_RE = /^== escape decisions: (\S+)\s+\[(.+)\] ==$/;
const ERROR_RE = /^(.+?\.sj):(\d+):(\d+):\s*(?:error(?:\[\w+\])?:|Parse error)\s*(.*)$/;

/** Parse the report into allocations per absolute file path, plus errors that stopped it. */
export function parseReport(out: string, cwd: string): { byFile: Map<string, Omit<Allocation, 'lineText'>[]>; errors: string[] } {
    const byFile = new Map<string, Omit<Allocation, 'lineText'>[]>();
    const errors: string[] = [];
    const add = (file: string, a: Omit<Allocation, 'lineText'>) => {
        const p = path.resolve(cwd, file);
        const list = byFile.get(p) ?? [];
        list.push(a);
        byFile.set(p, list);
    };
    let method: string | undefined;
    for (const raw of out.split(/\r?\n/)) {
        const line = raw.replace(/\x1b\[[0-9;]*m/g, '');
        let m = METHOD_RE.exec(line);
        if (m) { method = m[1]; continue; }
        m = ALLOC_RE.exec(line);
        if (m) {
            add(m[5], { line: +m[1], col: +m[2], what: m[3], kind: m[4], outcome: m[7], detail: m[6], method });
            continue;
        }
        m = CARVE_RE.exec(line);
        if (m) {
            add(m[1], { line: +m[2], col: +m[3], what: m[4], kind: 'carve', outcome: m[5], detail: m[6], method });
            continue;
        }
        m = ERROR_RE.exec(line);
        // A library has no main, and compile says so after the report: not a problem here.
        if (m && !/no main method/.test(m[4])) errors.push(`${path.basename(m[1])}:${m[2]}: ${m[4]}`);
    }
    return { byFile, errors };
}

/** A placement in a few words, for the hint. */
export function shortOutcome(a: Pick<Allocation, 'kind' | 'outcome' | 'detail'>): string {
    if (a.kind === 'carve') return `carved out of ${a.outcome}`;
    const o = a.outcome;
    let s: string;
    if (o === 'STACK') s = 'stack';
    else if (o === 'GLOBAL/frame') s = 'global/frame';
    else if (o === 'PROMOTED-out-of-block') s = 'promoted out of block';
    else {
        const m = /^([A-Z][A-Z-]*)(?:\((.*)\))?(.*)$/.exec(o);
        s = m ? `${m[1].toLowerCase().replace(/-/g, ' ')}${m[2] ? ` (${m[2]})` : ''}${m[3]}` : o;
    }
    if (/\besc=assumed\b/.test(a.detail)) s += ', unproven';
    return s;
}

const GRADE: Record<string, string> = {
    definite: 'escape witnessed in the source (a `return` or a store)',
    assumed: 'the analysis could not prove it stays, so it assumed an escape (see `W_UNPROVEN_ESCAPE`)',
};

function tooltip(list: Allocation[]): string {
    return list.map(a => {
        if (a.kind === 'carve') {
            return `**${a.what}** is carved out of ${a.outcome}${a.method ? ` in \`${a.method}\`` : ''}: ${a.detail}. What it allocates goes to the global arena instead.`;
        }
        const f = Object.fromEntries([...a.detail.matchAll(/(\w+)=(\S*)/g)].map(m => [m[1], m[2]]));
        const facts: string[] = [];
        if (f.loop && f.loop !== '0') facts.push(`in a loop (depth ${f.loop})`);
        if (f.block && f.block !== '-') facts.push(`in \`arena ${f.block}\``);
        if (f.bind && f.bind !== '-') facts.push(`bound to \`${f.bind}\``);
        if (f.esc) facts.push(GRADE[f.esc] ?? `esc=${f.esc}`);
        return `**${a.what}** (\`${a.kind}\`${a.method ? ` in \`${a.method}\`` : ''}) → \`${a.outcome}\`${facts.length ? `\n\n${facts.join('; ')}` : ''}`;
    }).join('\n\n---\n\n') + '\n\n*From `superj compile --dump-escape --report-carve-outs`, as of the last save.*';
}

export class AllocationReport {
    /** Files whose hints are on (canonical URIs). */
    private shown = new Set<string>();
    private byFile = new Map<string, Allocation[]>();
    private running = new Map<string, AbortController>();

    constructor(
        private toolchain: () => Toolchain,
        /** Every .sj file of the Build.sj project at `root`, dependencies included. */
        private projectSources: (root: string) => Promise<string[]>,
        private log: (msg: string) => void,
        private changed: () => void,
    ) { }

    isShown(uri: string): boolean { return this.shown.has(canonicalUri(uri)); }

    async toggle(uri: string, show?: boolean): Promise<AllocationReportResult> {
        uri = canonicalUri(uri);
        const on = show ?? !this.shown.has(uri);
        if (!on) {
            this.shown.delete(uri);
            this.changed();
            return { shown: false, allocations: 0, carveOuts: 0 };
        }
        this.shown.add(uri);
        // Stays on when the code does not compile yet: the next save that compiles shows them.
        return this.refresh(uri);
    }

    /** After a save: re-run the report for a project whose files have hints on. */
    saved(uri: string) {
        const p = uriToPath(uri);
        const root = findProject(p)?.root;
        const target = [...this.shown].find(u => root ? uriToPath(u).startsWith(root + path.sep) : u === canonicalUri(uri));
        if (target) void this.refresh(target);
    }

    private async refresh(uri: string): Promise<AllocationReportResult> {
        const file = uriToPath(uri);
        const tc = this.toolchain();
        const project = findProject(file);
        let cwd: string, sources: string[];
        if (project) {
            cwd = project.root;
            sources = await this.projectSources(project.root);
            if (!sources.length) sources = walk(path.join(project.root, 'src'));
            // Test code: the suite itself, and the shared test/support/ layer it compiles with.
            if (!sources.includes(file)) sources.push(...supportFiles(project.root), file);
        } else {
            cwd = path.dirname(file);
            sources = looseSources(file);
        }
        const key = project?.root ?? file;
        this.running.get(key)?.abort();
        const ac = new AbortController();
        this.running.set(key, ac);
        const out = path.join(os.tmpdir(), 'superj-vscode', `alloc-${process.pid}.o`);
        fs.mkdirSync(path.dirname(out), { recursive: true });
        const sdk = sdkPath(tc);
        const args = ['compile', ...new Set(sources), ...(sdk ? ['--sdk-path', sdk] : []), '--dump-escape', '--report-carve-outs', '--output', out];
        this.log(`[allocations] superj compile (${sources.length} files) --dump-escape --report-carve-outs in ${cwd}`);
        const r = await run(tc, tc.superj, args, cwd, { timeoutMs: 300000, signal: ac.signal });
        if (ac.signal.aborted) return { shown: true, allocations: 0, carveOuts: 0 };
        this.running.delete(key);
        fs.rmSync(out, { force: true });
        const { byFile, errors } = parseReport(r.stdout + '\n' + r.stderr, cwd);
        const mine = byFile.get(file) ?? [];
        if (!byFile.size && errors.length) {
            const error = `The allocation report needs the code to compile: ${errors.slice(0, 3).join('; ')}${errors.length > 3 ? ` (and ${errors.length - 3} more)` : ''}`;
            this.log(`[allocations] ${error}`);
            // What an older report said no longer holds.
            for (const p of sources) this.byFile.delete(p);
            this.changed();
            return { shown: true, allocations: 0, carveOuts: 0, error };
        }
        // Keep each reported line's text, so edits made since do not misplace hints.
        for (const [p, list] of byFile) {
            let lines: string[] = [];
            try { lines = fs.readFileSync(p, 'utf8').split(/\r?\n/); } catch { /* gone */ }
            this.byFile.set(p, list.map(a => ({ ...a, lineText: lines[a.line - 1] ?? '' })));
        }
        if (!byFile.has(file)) this.byFile.set(file, []);
        this.changed();
        return { shown: true, allocations: mine.filter(a => a.kind !== 'carve').length, carveOuts: mine.filter(a => a.kind === 'carve').length };
    }

    hints(file: FileEntry, range: Range): InlayHint[] {
        if (!this.isShown(file.uri)) return [];
        const list = this.byFile.get(uriToPath(file.uri));
        if (!list?.length) return [];
        const lines = file.text.split(/\r?\n/);
        const byLine = new Map<number, Allocation[]>();
        for (const a of list) {
            if (a.line - 1 < range.start.line || a.line - 1 > range.end.line || lines[a.line - 1] !== a.lineText) continue;
            byLine.set(a.line, [...(byLine.get(a.line) ?? []), a]);
        }
        const out: InlayHint[] = [];
        for (const [line, here] of byLine) {
            here.sort((x, y) => x.col - y.col);
            const label = here.map(a => a.kind === 'carve' ? `${a.what} ✂ ${shortOutcome(a)}` : `${a.what} → ${shortOutcome(a)}`).join('  ·  ');
            out.push({
                position: Position.create(line - 1, lines[line - 1].length),
                label,
                paddingLeft: true,
                tooltip: { kind: MarkupKind.Markdown, value: tooltip(here) },
            });
        }
        return out;
    }
}

/** test/support/**.sj of a project. */
function supportFiles(root: string): string[] {
    return walk(path.join(root, 'test', 'support'));
}

/** A file outside Build.sj: itself, plus every .sj under an enclosing `src/` it may import from. */
function looseSources(file: string): string[] {
    const parts = file.split(path.sep);
    const srcIdx = parts.lastIndexOf('src');
    if (srcIdx < 0) return [file];
    const all = walk(parts.slice(0, srcIdx + 1).join(path.sep));
    return all.includes(file) ? all : [...all, file];
}

function walk(dir: string, depth = 0, out: string[] = []): string[] {
    if (depth > 12) return out;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
    for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) walk(p, depth + 1, out);
        else if (e.name.endsWith('.sj')) out.push(p);
    }
    return out;
}
