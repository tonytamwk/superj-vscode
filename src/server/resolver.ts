// Name resolution over the structural scan: what an identifier refers to, and the type of a
// receiver chain (`a.b().c[0].`). Overloads, generics and lambdas are approximated.

import { Location } from 'vscode-languageserver';
import {
    allTypes, LocalScope, LocalVar, MemberDecl, memberAt, PRIMITIVES, scanLocalScopes, stripGenerics, Token, tokenize, TypeDecl,
    typeAt, visibleLocals,
} from '../common/scanner';
import { FileEntry, SymbolIndex, TypeEntry } from './workspace';

export interface ResolvedType {
    /** Type text, e.g. `int[]`, `String`, `Foo` */
    text: string;
    entry?: TypeEntry;
    /** A type name used as a receiver: static members only. */
    isStatic: boolean;
    /** Where `text` was written, to resolve its element type (`a[i]`) in the same scope. */
    scope?: { file: FileEntry; from?: TypeDecl };
}

export type Target =
    | { kind: 'type'; entry: TypeEntry }
    | { kind: 'member'; member: MemberDecl; owner: TypeEntry }
    | { kind: 'local'; local: LocalVar; file: FileEntry }
    | { kind: 'package'; name: string };

/** An identifier's offsets in its file. */
export interface Word { start: number; end: number; text: string }

function normType(t: string): string {
    t = stripGenerics(t).replace(/\.\.\.$/, '[]');
    return t === 'string' ? 'String' : t;
}

export function isArray(t: string) { return /\[[^\]]*\]$/.test(t); }
function elementType(t: string) { return t.replace(/\[[^\]]*\]$/, ''); }

/** The identifier touching `offset` (on either side), if any. */
export function wordAt(text: string, offset: number): Word | undefined {
    const isId = (c: string | undefined) => !!c && /[\w$]/.test(c);
    let s = offset, e = offset;
    while (s > 0 && isId(text[s - 1])) s--;
    while (e < text.length && isId(text[e])) e++;
    if (s === e || /[0-9]/.test(text[s])) return undefined;
    return { start: s, end: e, text: text.slice(s, e) };
}

export function lineAround(text: string, offset: number): { start: number; text: string } {
    const start = text.lastIndexOf('\n', offset - 1) + 1;
    let end = text.indexOf('\n', offset);
    if (end < 0) end = text.length;
    return { start, text: text.slice(start, end).replace(/\r$/, '') };
}

export class Resolver {
    /** Per-method local scopes, kept only during `cached()`. */
    private scopeMemo?: Map<string, LocalScope[]>;

    constructor(private index: SymbolIndex) { }

    /** Run `fn` reusing each method's local scopes: for passes that resolve many names in one file. */
    cached<T>(fn: () => T): T {
        if (this.scopeMemo) return fn();
        this.scopeMemo = new Map();
        try { return fn(); } finally { this.scopeMemo = undefined; }
    }

    /** All parameters and locals of a method, with their scope ends. */
    scopes(file: FileEntry, m: MemberDecl): LocalScope[] {
        const key = `${file.uri}#${m.start}`;
        let s = this.scopeMemo?.get(key);
        if (!s) {
            s = scanLocalScopes(file.text, m);
            this.scopeMemo?.set(key, s);
        }
        return s;
    }

    private typeEntry(text: string, file: FileEntry, from?: TypeDecl): TypeEntry | undefined {
        if (PRIMITIVES.has(text) || isArray(text)) return undefined;
        return this.index.resolveType(text, file.decls, from);
    }

    private typed(text: string, file: FileEntry, from?: TypeDecl, isStatic = false): ResolvedType {
        text = normType(text);
        return { text, entry: this.typeEntry(text, file, from), isStatic, scope: { file, from } };
    }

    entryForDecl(file: FileEntry, t: TypeDecl): TypeEntry {
        return this.index.byQualifiedName(t.qualifiedName) ?? { decl: t, file };
    }

    locals(file: FileEntry, offset: number): LocalVar[] {
        const m = memberAt(file.decls, offset);
        if (!m || (m.member.kind !== 'method' && m.member.kind !== 'constructor')) return [];
        return visibleLocals(this.scopes(file, m.member), offset);
    }

    /** A member visible unqualified at `offset`: the current type, its supertypes, then enclosing types. */
    findUnqualifiedMember(file: FileEntry, offset: number, name: string, wantMethod: boolean | undefined) {
        for (let t = typeAt(file.decls, offset); t; t = t.outer) {
            const e = this.entryForDecl(file, t);
            const hit = this.index.membersOf(e).find(x => x.member.name === name && matchesKind(x.member, wantMethod));
            if (hit) return hit;
        }
        return this.staticImported(file, name, wantMethod);
    }

    /** A member brought in by `import static`. A named import shadows an on-demand one (SuperJ 1.3.12459). */
    staticImported(file: FileEntry, name: string, wantMethod: boolean | undefined) {
        const imports = file.decls.imports.filter(i => i.isStatic);
        for (const onDemand of [false, true]) {
            for (const i of imports) {
                if (i.isWildcard !== onDemand || (!onDemand && !i.name.endsWith('.' + name))) continue;
                const owner = this.index.byQualifiedName(onDemand ? i.name : i.name.slice(0, -name.length - 1));
                if (!owner) continue;
                const hit = this.index.membersOf(owner).find(x => x.member.name === name && isStaticMember(x) && matchesKind(x.member, wantMethod));
                if (hit) return hit;
            }
        }
        return undefined;
    }

    /** Resolve the chain of tokens ending just before a `.` (index `end`, exclusive). */
    resolveChain(file: FileEntry, toks: Token[], end: number, offset: number): ResolvedType | undefined {
        // Collect segments backward.
        type Seg = { name: string; call: boolean; index: number; isNew?: boolean; literal?: string };
        const segs: Seg[] = [];
        let i = end - 1;
        for (; ;) {
            if (i < 0) break;
            let index = 0;
            while (toks[i]?.text === ']') {
                let d = 0;
                for (; i >= 0; i--) {
                    if (toks[i].text === ']') d++;
                    else if (toks[i].text === '[' && --d === 0) break;
                }
                i--;
                index++;
            }
            let call = false;
            if (toks[i]?.text === ')') {
                let d = 0;
                for (; i >= 0; i--) {
                    if (toks[i].text === ')') d++;
                    else if (toks[i].text === '(' && --d === 0) break;
                }
                i--;
                call = true;
            }
            const t = toks[i];
            if (!t) return undefined;
            if (t.kind === 'string') { segs.unshift({ name: '', call: false, index, literal: 'String' }); i--; break; }
            if (t.kind !== 'ident' && !(t.kind === 'keyword' && ['this', 'super', 'string'].includes(t.text))) {
                if (t.kind === 'keyword' && PRIMITIVES.has(t.text) && !call) { segs.unshift({ name: t.text, call: false, index }); i--; break; }
                return undefined;
            }
            const isNew = toks[i - 1]?.text === 'new';
            segs.unshift({ name: t.text, call, index, isNew });
            i--;
            if (isNew) break;
            if (toks[i]?.text === '.' && !danglingDot(file.text, toks, i)) { i--; continue; }
            break;
        }
        if (!segs.length) return undefined;
        const from = typeAt(file.decls, offset);
        let cur: ResolvedType | undefined;
        // Qualified type names (a.b.C): try longest prefix that names a type.
        let start = 0;
        if (!segs[0].call && !segs[0].literal) {
            for (let k = segs.length; k >= 2; k--) {
                if (segs.slice(0, k).some(s => s.call || s.index)) continue;
                const q = segs.slice(0, k).map(s => s.name).join('.');
                const e = this.index.byQualifiedName(q);
                if (e) { cur = { text: e.decl.name, entry: e, isStatic: true }; start = k; break; }
            }
        }
        if (!cur) {
            const s0 = segs[0];
            start = 1;
            if (s0.literal) cur = this.typed(s0.literal, file, from);
            else if (s0.isNew) cur = this.typed(s0.name, file, from);
            else if (s0.name === 'this' && from) cur = { text: from.name, entry: this.entryForDecl(file, from), isStatic: false };
            else if (s0.name === 'super' && from) {
                const sup = this.index.supertypes(this.entryForDecl(file, from))[0];
                cur = sup ? { text: sup.decl.name, entry: sup, isStatic: false } : undefined;
            } else if (s0.call) {
                const m = this.findUnqualifiedMember(file, offset, s0.name, true);
                if (m) cur = this.typed(m.member.type, m.owner.file, m.owner.decl);
            } else {
                const local = this.locals(file, offset).filter(l => l.name === s0.name).pop();
                if (local) cur = this.typed(local.type, file, from);
                else {
                    const m = this.findUnqualifiedMember(file, offset, s0.name, false);
                    if (m) cur = this.typed(m.member.type, m.owner.file, m.owner.decl);
                    else {
                        const e = this.index.resolveType(s0.name, file.decls, from);
                        if (e) cur = { text: e.decl.name, entry: e, isStatic: true };
                    }
                }
            }
            if (cur && s0.index && !s0.isNew) cur = this.index1(cur, s0.index, file, from);
        }
        for (let k = start; k < segs.length && cur; k++) {
            const s = segs[k];
            if (!s.call && s.name === 'length' && isArray(cur.text)) { cur = { text: 'int', isStatic: false }; continue; }
            if (!cur.entry) return undefined;
            const hit = this.index.membersOf(cur.entry).find(x => x.member.name === s.name && matchesKind(x.member, s.call));
            if (!hit) {
                const inner = !s.call ? cur.entry.decl.types.find(t => t.name === s.name) : undefined;
                if (inner) { cur = { text: inner.name, entry: this.entryForDecl(cur.entry.file, inner), isStatic: true }; continue; }
                return undefined;
            }
            cur = this.typed(hit.member.type, hit.owner.file, hit.owner.decl);
            if (s.index) cur = this.index1(cur, s.index, file, from);
        }
        return cur;
    }

    private index1(t: ResolvedType, n: number, file: FileEntry, from?: TypeDecl): ResolvedType {
        let text = t.text;
        for (let i = 0; i < n; i++) text = elementType(text);
        // A field declared elsewhere: its element type means what it means there.
        return this.typed(text, t.scope?.file ?? file, t.scope ? t.scope.from : from);
    }

    /** What the identifier at `offset` in `file` refers to. */
    resolveAt(file: FileEntry, at: number): { target: Target; word: Word } | undefined {
        const w = wordAt(file.text, at);
        if (!w) return undefined;
        const word = w.text;
        const offset = w.start;
        const from = typeAt(file.decls, offset);

        // import / package statements
        const line = lineAround(file.text, offset);
        const im = /^\s*import\s+(?:static\s+)?([\w.]+)/.exec(line.text);
        if (im) {
            const full = im[1];
            const fullStart = line.start + line.text.indexOf(full);
            const upto = full.slice(0, w.end - fullStart);
            const e = this.index.byQualifiedName(upto);
            if (e) return { target: { kind: 'type', entry: e }, word: w };
            const parent = upto.split('.').slice(0, -1).join('.');
            const pe = this.index.byQualifiedName(parent);
            if (pe) {
                const m = pe.decl.members.find(x => x.name === word);
                if (m) return { target: { kind: 'member', member: m, owner: pe }, word: w };
            }
            return { target: { kind: 'package', name: upto }, word: w };
        }

        const lineToks = tokenize(file.text, Math.max(0, offset - 4000), w.end + 1);
        const idx = lineToks.findIndex(t => t.start === offset);
        const next = lineToks[idx + 1];
        const isCall = next?.text === '(';
        const prev = lineToks[idx - 1];
        if (prev?.text === '.' && idx > 0 && !danglingDot(file.text, lineToks, idx - 1)) {
            const recv = this.resolveChain(file, lineToks, idx - 1, offset);
            if (recv && word === 'length' && isArray(recv.text)) return undefined;
            if (recv?.entry) {
                const hit = this.index.membersOf(recv.entry).find(x => x.member.name === word && matchesKind(x.member, isCall));
                if (hit) return { target: { kind: 'member', ...hit }, word: w };
                const inner = recv.entry.decl.types.find(t => t.name === word);
                if (inner) return { target: { kind: 'type', entry: this.entryForDecl(recv.entry.file, inner) }, word: w };
            }
            // Qualified type name a.b.C
            const q = this.qualifiedBefore(lineToks, idx);
            const e = q && this.index.byQualifiedName(q);
            if (e) return { target: { kind: 'type', entry: e }, word: w };
            if (recv) return undefined;
        }
        if (prev?.text === 'new' || (word[0] >= 'A' && word[0] <= 'Z' && !isCall)) {
            const e = this.index.resolveType(word, file.decls, from);
            if (e) return { target: { kind: 'type', entry: e }, word: w };
        }
        // Declaration names resolve to themselves.
        for (const t of allTypes(file.decls)) {
            if (t.nameStart === offset) return { target: { kind: 'type', entry: this.entryForDecl(file, t) }, word: w };
            const m = t.members.find(x => x.nameStart === offset);
            if (m) return { target: { kind: 'member', member: m, owner: this.entryForDecl(file, t) }, word: w };
        }
        if (!isCall) {
            const local = this.locals(file, offset + word.length).filter(l => l.name === word && l.offset <= offset).pop();
            if (local) return { target: { kind: 'local', local, file }, word: w };
        }
        const m = this.findUnqualifiedMember(file, offset, word, isCall);
        if (m) return { target: { kind: 'member', ...m }, word: w };
        const e = this.index.resolveType(word, file.decls, from);
        if (e) return { target: { kind: 'type', entry: e }, word: w };
        return undefined;
    }

    private qualifiedBefore(toks: Token[], idx: number): string | undefined {
        const parts = [toks[idx].text];
        let i = idx - 1;
        while (toks[i]?.text === '.' && toks[i - 1]?.kind === 'ident') { parts.unshift(toks[i - 1].text); i -= 2; }
        return parts.length > 1 ? parts.join('.') : undefined;
    }

    /** The declaration a target names: its file and the offset of its name. */
    declaration(target: Target): { file: FileEntry; offset: number; length: number } | undefined {
        switch (target.kind) {
            case 'type': return { file: target.entry.file, offset: target.entry.decl.nameStart, length: target.entry.decl.name.length };
            case 'member': return { file: target.owner.file, offset: target.member.nameStart, length: target.member.name.length };
            case 'local': return { file: target.file, offset: target.local.offset, length: target.local.name.length };
            default: return undefined;
        }
    }

    location(target: Target): Location | undefined {
        const d = this.declaration(target);
        return d ? this.index.location(d.file, d.offset, d.length) : undefined;
    }
}

/** A `.` that ends its line while the next token starts a new one: half-typed code, not a chain. */
export function danglingDot(text: string, toks: Token[], dotIdx: number): boolean {
    const dot = toks[dotIdx], next = toks[dotIdx + 1], before = toks[dotIdx - 1];
    if (!dot || !next) return false;
    const breakAfter = text.slice(dot.end, next.start).includes('\n');
    const breakBefore = before ? text.slice(before.end, dot.start).includes('\n') : false;
    return breakAfter && !breakBefore;
}

/** Static, as `import static` sees it: enum constants and interface fields are static without saying so. */
export function isStaticMember(x: { member: MemberDecl; owner: TypeEntry }): boolean {
    return x.member.isStatic || x.member.kind === 'enumConstant' || (x.member.kind === 'field' && x.owner.decl.kind === 'interface');
}

export function matchesKind(m: MemberDecl, wantMethod: boolean | undefined) {
    if (wantMethod === undefined) return true;
    return wantMethod ? (m.kind === 'method' || m.kind === 'constructor') : (m.kind === 'field' || m.kind === 'enumConstant');
}
