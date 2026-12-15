// Editor-side warnings the compiler does not give (or gives only at code generation):
//   - unknown fields: `m.count` where m's type certainly has no member `count` (`superj check`
//     misses these; only codegen reports E_NO_FIELD);
//   - unused declarations: private fields and methods, locals, parameters of private methods.
// Both err on the side of silence: a warning only when the server is sure.

import * as path from 'path';
import { URI } from 'vscode-uri';
import { findBuildRoot } from '../common/toolchain';
import { Diagnostic, DiagnosticSeverity, DiagnosticTag, Range, TextEdit } from 'vscode-languageserver';
import { allTypes, MemberDecl, scanLocalScopes, Token, tokenize, TypeDecl } from '../common/scanner';
import { danglingDot, isArray, Resolver } from './resolver';
import { FileEntry, SymbolIndex, TypeEntry } from './workspace';

export type LintData =
    | { kind: 'unknownField'; name: string; owner: string }
    | { kind: 'unusedDeclaration'; what: 'field' | 'method' | 'local' | 'parameter'; name: string; remove?: { start: number; end: number } };

/** Names that say "deliberately unused". */
const INTENTIONAL = /^(_\w*|ignored?|unused)$/;

export class Lint {
    /** Identifier counts per file, kept while the file's text is unchanged. */
    private names = new Map<string, { text: string; counts: Map<string, number> }>();

    constructor(private index: SymbolIndex, private resolver: Resolver) { }

    private nameCounts(f: FileEntry, toks?: Token[]): Map<string, number> {
        const hit = this.names.get(f.uri);
        if (hit && hit.text === f.text) return hit.counts;
        const counts = new Map<string, number>();
        for (const t of toks ?? tokenize(f.text)) if (t.kind === 'ident') counts.set(t.text, (counts.get(t.text) ?? 0) + 1);
        this.names.set(f.uri, { text: f.text, counts });
        return counts;
    }

    /**
     * A package-private member can only be used in its package, and by the project's test code
     * in any package (suites and \`test/support/\` get test-mode access): unused when its name
     * occurs nowhere else in those workspace files.
     */
    private usedInPackage(file: FileEntry, name: string): boolean {
        if ((this.nameCounts(file).get(name) ?? 0) > 1) return true;
        const project = findBuildRoot(path.dirname(URI.parse(file.uri).fsPath));
        return this.index.allFiles().some(f => f !== file && f.uri !== file.uri && f.origin === 'workspace'
            && (f.decls.packageName === file.decls.packageName || (project !== undefined && this.index.testProject(f) === project))
            && f.text.includes(name) && (this.nameCounts(f).get(name) ?? 0) > 0);
    }

    /** A member a supertype also declares: an override, called through the supertype. */
    private overrides(file: FileEntry, t: TypeDecl, name: string): boolean {
        const e = this.resolver.entryForDecl(file, t);
        return this.index.membersOf(e).some(x => x.owner.decl !== t && x.member.name === name);
    }

    diagnostics(file: FileEntry): Diagnostic[] {
        if (file.origin !== 'workspace') return [];
        return this.resolver.cached(() => {
            const toks = tokenize(file.text);
            return [...this.unknownFields(file, toks), ...this.unused(file, toks)];
        });
    }

    // -----------------------------------------------------------------------------------------
    // Unknown fields

    private unknownFields(file: FileEntry, toks: Token[]): Diagnostic[] {
        const out: Diagnostic[] = [];
        const inHeader = (off: number) => file.decls.imports.some(i => off >= i.start && off <= i.end) || /^\s*package\b/.test(lineAt(file.text, off));
        const known = new Map<TypeEntry, boolean>();
        for (let i = 2; i < toks.length; i++) {
            const t = toks[i];
            if (t.kind !== 'ident' || toks[i - 1].text !== '.' || toks[i + 1]?.text === '(') continue;
            if (danglingDot(file.text, toks, i - 1) || inHeader(t.start)) continue;
            const recv = this.resolver.resolveChain(file, toks, i - 1, t.start);
            const e = recv?.entry;
            if (!recv || !e || isArray(recv.text) || e.file.origin === 'sdk') continue;
            if (!known.has(e)) known.set(e, this.fullyKnown(e));
            if (!known.get(e)) continue;
            if (this.index.membersOf(e).some(x => x.member.name === t.text)) continue;
            if (e.decl.types.some(x => x.name === t.text)) continue;
            out.push({
                range: Range.create(file.doc.positionAt(t.start), file.doc.positionAt(t.end)),
                message: `no field '${t.text}' in '${e.decl.name}'`,
                severity: DiagnosticSeverity.Warning,
                source: 'superj',
                code: 'unknown-field',
                data: { kind: 'unknownField', name: t.text, owner: e.decl.qualifiedName } satisfies LintData,
            });
        }
        return out;
    }

    /** Every supertype up the chain resolves, so "no such member" can be trusted. */
    private fullyKnown(e: TypeEntry, depth = 0): boolean {
        if (depth > 20) return false;
        for (const s of [...e.decl.extendsTypes, ...e.decl.implementsTypes]) {
            const r = this.index.resolveType(s, e.file.decls, e.decl.outer);
            if (!r) return false;
            // SDK supertypes: their stubs may omit members a subclass inherits.
            if (r.file.origin === 'sdk' && r.decl.qualifiedName !== 'sj.lang.Object') return false;
            if (!this.fullyKnown(r, depth + 1)) return false;
        }
        return true;
    }

    // -----------------------------------------------------------------------------------------
    // Unused declarations

    private unused(file: FileEntry, toks: Token[]): Diagnostic[] {
        const out: Diagnostic[] = [];
        this.nameCounts(file, toks);
        // How often each name occurs, and where, for the private-member checks.
        const occurrences = new Map<string, number[]>();
        for (const t of toks) {
            if (t.kind !== 'ident') continue;
            const l = occurrences.get(t.text) ?? [];
            l.push(t.start);
            occurrences.set(t.text, l);
        }
        const usedElsewhere = (name: string, declAt: number) => (occurrences.get(name) ?? []).some(o => o !== declAt);

        for (const t of allTypes(file.decls)) {
            const packageScoped = t.kind !== 'interface';
            for (const m of t.members) {
                const packagePrivate = packageScoped && !['private', 'public', 'protected', 'native'].some(x => m.modifiers.includes(x));
                if (packagePrivate && (m.kind === 'field' || m.kind === 'method') && !INTENTIONAL.test(m.name) && !isPadding(t, m)
                    && !m.annotations.includes('VisibleForTesting')
                    && !(m.kind === 'method' && (m.name === 'main' || m.annotations.some(a => a === 'Test' || a === 'Ignore')))
                    && !this.usedInPackage(file, m.name) && !this.overrides(file, t, m.name)) {
                    const what = m.kind === 'field' ? 'Field' : 'Method';
                    const label = m.kind === 'field' ? m.name : `${m.name}(${m.params})`;
                    const remove = m.kind === 'field' ? this.removableField(file, toks, m) : this.memberSpan(file, m);
                    out.push(this.unusedDiag(file, m.nameStart, m.name, m.kind === 'field' ? 'field' : 'method', `${what} '${label}' is never used in package '${file.decls.packageName || '(default)'}'`, remove));
                }
                if (m.modifiers.includes('private') && !INTENTIONAL.test(m.name) && !isPadding(t, m)) {
                    if (m.kind === 'field' && !usedElsewhere(m.name, m.nameStart)) {
                        out.push(this.unusedDiag(file, m.nameStart, m.name, 'field', `Private field '${m.name}' is never used`, this.removableField(file, toks, m)));
                    } else if (m.kind === 'method' && !usedElsewhere(m.name, m.nameStart)) {
                        out.push(this.unusedDiag(file, m.nameStart, m.name, 'method', `Private method '${m.name}(${m.params})' is never used`, this.memberSpan(file, m)));
                    }
                }
                if ((m.kind === 'method' || m.kind === 'constructor') && m.bodyStart !== undefined) out.push(...this.unusedLocals(file, toks, m));
            }
        }
        return out;
    }

    private unusedLocals(file: FileEntry, toks: Token[], m: MemberDecl): Diagnostic[] {
        const out: Diagnostic[] = [];
        const scopes = scanLocalScopes(file.text, m);
        const bodyStart = m.bodyStart!, bodyEnd = m.bodyEnd ?? m.end;
        // A method passed as `this::m` must keep the parameters its functional interface has.
        const methodRef = toks.some((x, j) => x.text === m.name && (toks[j - 1]?.text === '::' || (toks[j - 1]?.text === ':' && toks[j - 2]?.text === ':')));
        const checkParams = m.kind === 'method' && m.modifiers.includes('private') && !m.modifiers.includes('native')
            && !m.annotations.some(a => a === 'Override' || a === '@Override') && !methodRef;
        for (const l of scopes) {
            if (INTENTIONAL.test(l.name)) continue;
            if (l.isParam && !checkParams) continue;
            const from = l.isParam ? bodyStart : l.offset + l.name.length;
            const to = l.isParam ? bodyEnd : l.end;
            const used = toks.some(x => x.kind === 'ident' && x.text === l.name && x.start >= from && x.start < to && x.start !== l.offset);
            if (used) continue;
            if (l.isParam) {
                const at = paramOffset(file.text, m, l.name);
                if (at !== undefined) out.push(this.unusedDiag(file, at, l.name, 'parameter', `Parameter '${l.name}' is never used`));
                continue;
            }
            const before = file.text.slice(Math.max(bodyStart, l.offset - 200), l.offset);
            // catch (E e) and try (R r = …) variables are often unused on purpose.
            if (/catch\s*\(\s*[\w$.<>\[\]|\s]+$/.test(before) || /try\s*\((?:[^()]*;)?\s*[\w$.<>\[\]\s]+$/.test(before)) continue;
            // Loop variables of a `for (… : …)` are reported (unused element), but not removable.
            const inForHeader = /for\s*\(\s*[\w$.<>\[\]\s]+$/.test(before);
            out.push(this.unusedDiag(file, l.offset, l.name, 'local', `Local variable '${l.name}' is never used`, inForHeader ? undefined : this.removableLocal(file, toks, l.offset)));
        }
        return out;
    }

    private unusedDiag(file: FileEntry, at: number, name: string, what: 'field' | 'method' | 'local' | 'parameter', message: string, remove?: { start: number; end: number }): Diagnostic {
        return {
            range: Range.create(file.doc.positionAt(at), file.doc.positionAt(at + name.length)),
            message,
            severity: DiagnosticSeverity.Hint,
            tags: [DiagnosticTag.Unnecessary],
            source: 'superj',
            code: 'unused-declaration',
            data: { kind: 'unusedDeclaration', what, name, remove } satisfies LintData,
        };
    }

    // -----------------------------------------------------------------------------------------
    // What a Remove fix may delete

    /** A field declaration with one declarator and a side-effect-free initializer. */
    private removableField(file: FileEntry, toks: Token[], m: MemberDecl): { start: number; end: number } | undefined {
        return this.removableStatement(file, toks, m.nameStart, m.start);
    }

    private removableLocal(file: FileEntry, toks: Token[], nameAt: number): { start: number; end: number } | undefined {
        // The statement starts after the previous `;`, `{` or `}`.
        let k = toks.findIndex(x => x.start === nameAt);
        if (k < 0) return undefined;
        let s = k;
        while (s > 0 && ![';', '{', '}'].includes(toks[s - 1].text)) s--;
        return this.removableStatement(file, toks, nameAt, toks[s].start);
    }

    private removableStatement(file: FileEntry, toks: Token[], nameAt: number, stmtStart: number): { start: number; end: number } | undefined {
        const k = toks.findIndex(x => x.start === nameAt);
        if (k < 0) return undefined;
        // The statement's tokens after the name, up to its `;`.
        let e = k + 1;
        for (let d = 0; e < toks.length; e++) {
            const x = toks[e].text;
            if (x === '(' || x === '[' || x === '{') d++;
            else if (x === ')' || x === ']' || x === '}') { if (d === 0) return undefined; d--; }
            else if (x === ';' && d === 0) break;
            else if (x === ',' && d === 0) return undefined;           // several declarators
        }
        if (e >= toks.length) return undefined;
        const init = toks.slice(k + 1, e);
        // Only `name;` or `name = <expr>` where evaluating expr cannot have effects.
        if (init.length && init[0].text !== '=') return undefined;
        const expr = init.slice(1);
        const effects = expr.some((x, j) =>
            (x.text === '(' && j > 0 && expr[j - 1].kind === 'ident')            // a call
            || x.text === 'new' || x.text === '++' || x.text === '--'
            || (/^[-+*\/%&|^<>]*=$/.test(x.text) && !['==', '!=', '<=', '>='].includes(x.text)));
        if (effects) return undefined;
        return lineSpan(file.text, stmtStart, toks[e].end);
    }

    /** A method with its doc comment and annotations, as whole lines. */
    private memberSpan(file: FileEntry, m: MemberDecl): { start: number; end: number } {
        let start = m.start;
        const before = file.text.slice(0, start);
        const doc = /\/\*\*[\s\S]*?\*\/\s*$/.exec(before);
        if (doc) start = doc.index;
        return lineSpan(file.text, start, m.end);
    }
}

/** Cache-line padding (`byte p000, p001, …;` in `…Padding` classes): unused on purpose. */
function isPadding(t: TypeDecl, m: MemberDecl): boolean {
    return m.kind === 'field' && (/padding/i.test(t.name) || /^(p|pad|padding)_?\d+$/i.test(m.name));
}

/** Whole lines from start's line to end's line when nothing else shares them; else the span. */
function lineSpan(text: string, start: number, end: number): { start: number; end: number } {
    const ls = text.lastIndexOf('\n', start - 1) + 1;
    let le = text.indexOf('\n', end);
    le = le < 0 ? text.length : le + 1;
    if (/^\s*$/.test(text.slice(ls, start)) && /^\s*$/.test(text.slice(end, le))) {
        // Take one blank line after a removed block too, so no double gap is left.
        const next = text.indexOf('\n', le);
        if (next >= 0 && /^\s*$/.test(text.slice(le, next)) && /^\s*$/.test(text.slice(text.lastIndexOf('\n', ls - 2) + 1, ls - 1))) le = next + 1;
        return { start: ls, end: le };
    }
    return { start, end };
}

function lineAt(text: string, off: number): string {
    const s = text.lastIndexOf('\n', off - 1) + 1;
    const e = text.indexOf('\n', off);
    return text.slice(s, e < 0 ? text.length : e);
}

/** Offset of parameter `name` in a method's header. */
function paramOffset(text: string, m: MemberDecl, name: string): number | undefined {
    // From the `(`: the method's own name may equal a parameter's.
    const open = text.indexOf('(', m.nameStart);
    if (open < 0) return undefined;
    const header = text.slice(open, m.bodyStart);
    const x = new RegExp(`(?<![\\w$])${name.replace(/\$/g, '\\$')}(?![\\w$])`).exec(header);
    return x ? open + x.index : undefined;
}

export function removeEdit(file: FileEntry, span: { start: number; end: number }): TextEdit {
    return TextEdit.del(Range.create(file.doc.positionAt(span.start), file.doc.positionAt(span.end)));
}
