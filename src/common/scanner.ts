// A small, error-tolerant lexer and declaration scanner for SuperJ source.
//
// The compiler exposes no type-checker API, so (like the IntelliJ plugin's SuperJDeclarationScanner)
// the language server works from a structural scan: package, imports, types, members and their ranges.
// Bodies are skipped by brace matching; locals are recovered on demand by scanLocals().

export const KEYWORDS = [
    'abstract', 'arena', 'assert', 'boolean', 'break', 'byte', 'case', 'catch', 'cdouble', 'cfloat',
    'char', 'class', 'const', 'continue', 'default', 'do', 'double', 'else', 'enum', 'extends', 'false',
    'final', 'finally', 'float', 'for', 'goto', 'i128', 'i256', 'i512', 'if', 'implements', 'import',
    'instanceof', 'int', 'interface', 'local', 'long', 'native', 'new', 'null', 'package', 'private',
    'protected', 'public', 'return', 'short', 'static', 'strictfp', 'string', 'struct', 'super', 'switch',
    'synchronized', 'this', 'throw', 'throws', 'transient', 'true', 'try', 'void', 'volatile', 'while',
];

/** Contextual words: not reserved, but meaningful in their position. */
export const CONTEXTUAL_KEYWORDS = ['strict', 'pure', 'noalloc', 'requires', 'ensures', 'invariant', 'result'];

export const PRIMITIVES = new Set([
    'void', 'boolean', 'byte', 'char', 'short', 'int', 'long', 'float', 'double',
    'i128', 'i256', 'i512', 'cdouble', 'cfloat',
]);

const KEYWORD_SET = new Set(KEYWORDS);

const MODIFIERS = new Set([
    'public', 'private', 'protected', 'static', 'final', 'abstract', 'native', 'synchronized',
    'transient', 'volatile', 'strictfp', 'const', 'local', 'strict', 'pure', 'noalloc', 'default',
]);

export type TokKind = 'ident' | 'keyword' | 'number' | 'string' | 'char' | 'op' | 'annotation';

export interface Token {
    kind: TokKind;
    text: string;
    start: number;
    end: number;
}

const OPS = [
    '>>>=', '<<=', '>>=', '>>>', '...', '->', '::', '==', '!=', '<=', '>=', '&&', '||', '++', '--',
    '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<', '>>',
];

function isIdStart(c: string): boolean {
    return /[A-Za-z_$]/.test(c) || c > '\x7f';
}

function isIdPart(c: string): boolean {
    return /[A-Za-z0-9_$]/.test(c) || c > '\x7f';
}

/** Tokenize, dropping whitespace and comments. `>>` is emitted as two `>` for generics. */
export function tokenize(text: string, from = 0, to = text.length): Token[] {
    const out: Token[] = [];
    let i = from;
    while (i < to) {
        const c = text[i];
        if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f') { i++; continue; }
        if (c === '/' && text[i + 1] === '/') {
            while (i < to && text[i] !== '\n') i++;
            continue;
        }
        if (c === '/' && text[i + 1] === '*') {
            const e = text.indexOf('*/', i + 2);
            i = e < 0 ? to : e + 2;
            continue;
        }
        const start = i;
        if (c === '"') {
            if (text.startsWith('"""', i)) {
                const e = text.indexOf('"""', i + 3);
                i = e < 0 ? to : e + 3;
            } else {
                i++;
                while (i < to && text[i] !== '"' && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
                i++;
            }
            out.push({ kind: 'string', text: text.slice(start, Math.min(i, to)), start, end: Math.min(i, to) });
            continue;
        }
        if (c === '\'') {
            i++;
            while (i < to && text[i] !== '\'' && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1;
            i++;
            out.push({ kind: 'char', text: text.slice(start, Math.min(i, to)), start, end: Math.min(i, to) });
            continue;
        }
        if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(text[i + 1] ?? ''))) {
            i++;
            while (i < to && /[A-Za-z0-9_.]/.test(text[i])) {
                if ((text[i] === 'e' || text[i] === 'E') && (text[i + 1] === '+' || text[i + 1] === '-') && !/^0[xX]/.test(text.slice(start, i))) i++;
                i++;
            }
            out.push({ kind: 'number', text: text.slice(start, i), start, end: i });
            continue;
        }
        if (c === '@' && isIdStart(text[i + 1] ?? '')) {
            i++;
            while (i < to && isIdPart(text[i])) i++;
            out.push({ kind: 'annotation', text: text.slice(start, i), start, end: i });
            continue;
        }
        if (isIdStart(c)) {
            while (i < to && isIdPart(text[i])) i++;
            const w = text.slice(start, i);
            out.push({ kind: KEYWORD_SET.has(w) ? 'keyword' : 'ident', text: w, start, end: i });
            continue;
        }
        let op = OPS.find(o => text.startsWith(o, i));
        if (op && op.startsWith('>>')) op = undefined; // split for generics
        if (op === '>>=' || op === '>>>=') op = undefined;
        const t = op ?? c;
        out.push({ kind: 'op', text: t, start, end: start + t.length });
        i += t.length;
    }
    return out;
}

export type TypeKind = 'class' | 'interface' | 'enum' | 'struct';
export type MemberKind = 'method' | 'constructor' | 'field' | 'enumConstant';

export interface MemberDecl {
    kind: MemberKind;
    name: string;
    /** Declared type (return type for methods), as written, generics stripped. */
    type: string;
    /** Parameter list as written, without parentheses. */
    params: string;
    modifiers: string[];
    annotations: string[];
    isStatic: boolean;
    start: number;
    end: number;
    nameStart: number;
    /** Method body braces, when the method has one. */
    bodyStart?: number;
    bodyEnd?: number;
}

export interface TypeDecl {
    kind: TypeKind;
    name: string;
    qualifiedName: string;
    modifiers: string[];
    annotations: string[];
    typeParams: string;
    extendsTypes: string[];
    implementsTypes: string[];
    start: number;
    end: number;
    nameStart: number;
    bodyStart: number;
    members: MemberDecl[];
    types: TypeDecl[];
    outer?: TypeDecl;
}

export interface ImportDecl {
    name: string;
    isStatic: boolean;
    isWildcard: boolean;
    start: number;
    end: number;
}

export interface FileDecls {
    packageName: string;
    imports: ImportDecl[];
    types: TypeDecl[];
    /** The `// UNIT` marker is in the first ~400 characters (SuperJ test suites). */
    isUnitSuite: boolean;
}

export function hasUnitMarker(text: string): boolean {
    return /\/\/\s*UNIT\b/.test(text.slice(0, 400));
}

class Cursor {
    i = 0;
    constructor(readonly toks: Token[]) { }
    get done() { return this.i >= this.toks.length; }
    peek(k = 0): Token | undefined { return this.toks[this.i + k]; }
    next(): Token | undefined { return this.toks[this.i++]; }
    is(text: string, k = 0) { return this.toks[this.i + k]?.text === text; }
}

/** Skip a balanced group starting at the opening token; returns the index after the close. */
function skipBalanced(toks: Token[], i: number): number {
    const open = toks[i].text;
    const close = open === '{' ? '}' : open === '(' ? ')' : open === '[' ? ']' : '>';
    let depth = 0;
    for (; i < toks.length; i++) {
        const t = toks[i].text;
        if (toks[i].kind !== 'op') continue;
        if (t === open) depth++;
        else if (t === close && --depth === 0) return i + 1;
    }
    return toks.length;
}

function joinTokens(text: string, toks: Token[], a: number, b: number): string {
    if (a >= b) return '';
    return text.slice(toks[a].start, toks[b - 1].end).replace(/\s+/g, ' ').trim();
}

function splitTopLevel(s: string): string[] {
    const out: string[] = [];
    let depth = 0, cur = '';
    for (const ch of s) {
        if (ch === '<' || ch === '(') depth++;
        if (ch === '>' || ch === ')') depth--;
        if (ch === ',' && depth === 0) { out.push(cur.trim()); cur = ''; continue; }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

export function stripGenerics(t: string): string {
    let prev;
    do { prev = t; t = t.replace(/<[^<>]*>/g, ''); } while (t !== prev);
    return t.replace(/\s+/g, '');
}

export function scanFile(text: string): FileDecls {
    const toks = tokenize(text);
    const c = new Cursor(toks);
    const res: FileDecls = { packageName: '', imports: [], types: [], isUnitSuite: hasUnitMarker(text) };

    while (!c.done) {
        const t = c.peek()!;
        if (t.text === 'package' && t.kind === 'keyword') {
            const s = c.i; c.next();
            const parts: string[] = [];
            while (!c.done && !c.is(';') && !c.is('{')) parts.push(c.next()!.text);
            if (c.is(';')) c.next();
            res.packageName = parts.join('');
            void s;
            continue;
        }
        if (t.text === 'import' && t.kind === 'keyword') {
            c.next();
            let isStatic = false;
            if (c.is('static')) { isStatic = true; c.next(); }
            const parts: string[] = [];
            const s = c.peek()?.start ?? t.end;
            while (!c.done && !c.is(';') && !c.is('{') && !(c.peek()!.text === 'import')) parts.push(c.next()!.text);
            const e = c.peek(-1)?.end ?? s;
            if (c.is(';')) c.next();
            const name = parts.join('');
            res.imports.push({ name: name.replace(/\.\*$/, ''), isStatic, isWildcard: name.endsWith('.*'), start: s, end: e });
            continue;
        }
        const type = tryParseType(text, toks, c, res.packageName, undefined);
        if (type) { res.types.push(type); continue; }
        c.next();
    }
    return res;
}

/** At a (possibly modified) type declaration: parse it whole. Otherwise leave the cursor alone. */
function tryParseType(text: string, toks: Token[], c: Cursor, pkg: string, outer: TypeDecl | undefined): TypeDecl | undefined {
    const save = c.i;
    const modifiers: string[] = [];
    const annotations: string[] = [];
    while (!c.done) {
        const t = c.peek()!;
        if (t.kind === 'annotation') {
            annotations.push(t.text.slice(1)); c.next();
            if (c.is('(')) c.i = skipBalanced(toks, c.i);
            continue;
        }
        if (MODIFIERS.has(t.text) && t.text !== 'default') { modifiers.push(t.text); c.next(); continue; }
        break;
    }
    const kw = c.peek();
    const nameTok = c.peek(1);
    if (!kw || !nameTok || !['class', 'interface', 'enum', 'struct'].includes(kw.text) || nameTok.kind !== 'ident') {
        c.i = save;
        return undefined;
    }
    const start = toks[save].start;
    c.next(); c.next();
    let typeParams = '';
    if (c.is('<')) {
        const s = c.i;
        c.i = skipBalanced(toks, c.i);
        typeParams = joinTokens(text, toks, s, c.i);
    }
    const ext: string[] = [], impl: string[] = [];
    let target: string[] | undefined;
    let clauseStart = c.i;
    const flush = () => {
        if (target) target.push(...splitTopLevel(joinTokens(text, toks, clauseStart, c.i)).map(stripGenerics));
    };
    while (!c.done && !c.is('{') && !c.is(';')) {
        const t = c.peek()!;
        if (t.text === 'extends' || t.text === 'implements') {
            flush();
            target = t.text === 'extends' ? ext : impl;
            c.next();
            clauseStart = c.i;
            continue;
        }
        if (t.text === '<') { c.i = skipBalanced(toks, c.i); continue; }
        if (t.text === '(') { c.i = skipBalanced(toks, c.i); continue; } // records-like headers
        c.next();
    }
    flush();
    const qualified = outer ? `${outer.qualifiedName}.${nameTok.text}` : (pkg ? `${pkg}.${nameTok.text}` : nameTok.text);
    const decl: TypeDecl = {
        kind: kw.text as TypeKind,
        name: nameTok.text,
        qualifiedName: qualified,
        modifiers, annotations, typeParams,
        extendsTypes: ext.filter(Boolean),
        implementsTypes: impl.filter(Boolean),
        start, end: toks[c.i - 1]?.end ?? start,
        nameStart: nameTok.start,
        bodyStart: c.peek()?.start ?? nameTok.end,
        members: [], types: [], outer,
    };
    if (!c.is('{')) { if (c.is(';')) c.next(); return decl; }
    c.next();
    parseBody(text, toks, c, decl, pkg);
    decl.end = toks[c.i - 1]?.end ?? decl.end;
    return decl;
}

/** Parse members up to and including the closing brace of a type body. */
function parseBody(text: string, toks: Token[], c: Cursor, decl: TypeDecl, pkg: string): void {
    // Enum constants come first, up to the first `;` (or the closing brace).
    if (decl.kind === 'enum') {
        while (!c.done && !c.is('}') && !c.is(';')) {
            const t = c.peek()!;
            if (t.kind === 'annotation') { c.next(); continue; }
            if (t.kind === 'ident') {
                c.next();
                const m: MemberDecl = {
                    kind: 'enumConstant', name: t.text, type: decl.name, params: '', modifiers: ['public', 'static', 'final'],
                    annotations: [], isStatic: true, start: t.start, end: t.end, nameStart: t.start,
                };
                if (c.is('(')) c.i = skipBalanced(toks, c.i);
                if (c.is('{')) c.i = skipBalanced(toks, c.i);
                m.end = toks[c.i - 1].end;
                decl.members.push(m);
                continue;
            }
            c.next();
        }
        if (c.is(';')) c.next();
    }
    while (!c.done) {
        if (c.is('}')) { c.next(); return; }
        if (c.is(';')) { c.next(); continue; }
        const nested = tryParseType(text, toks, c, pkg, decl);
        if (nested) { decl.types.push(nested); continue; }
        parseMember(text, toks, c, decl);
    }
}

function parseMember(text: string, toks: Token[], c: Cursor, decl: TypeDecl): void {
    const s = c.i;
    const modifiers: string[] = [];
    const annotations: string[] = [];
    while (!c.done) {
        const t = c.peek()!;
        if (t.kind === 'annotation') {
            annotations.push(t.text.slice(1)); c.next();
            if (c.is('(')) c.i = skipBalanced(toks, c.i);
            continue;
        }
        if (MODIFIERS.has(t.text)) { modifiers.push(t.text); c.next(); continue; }
        break;
    }
    // Initializer block (`static { }` / `{ }`) or class invariant.
    if (c.is('{')) { c.i = skipBalanced(toks, c.i); return; }
    if (c.is('invariant')) {
        while (!c.done && !c.is(';') && !c.is('}')) c.next();
        if (c.is(';')) c.next();
        return;
    }
    // Generic method type parameters.
    if (c.is('<')) c.i = skipBalanced(toks, c.i);
    const headStart = c.i;
    // Walk to the first top-level `(`, `=`, `;`, `,`, `{` or `}`.
    while (!c.done) {
        const t = c.peek()!;
        if (t.kind === 'op' && ['(', '=', ';', ',', '{', '}'].includes(t.text)) break;
        if (t.text === '<') { c.i = skipBalanced(toks, c.i); continue; }
        if (t.text === '[') { c.i = skipBalanced(toks, c.i); continue; }
        c.next();
    }
    if (c.done) return;
    const stop = c.peek()!;
    const nameIdx = c.i - 1;
    const nameTok = toks[nameIdx];
    if (!nameTok || nameIdx < headStart || (nameTok.kind !== 'ident' && nameTok.kind !== 'keyword')) {
        // Unrecognized: resync at the next statement boundary.
        if (stop.text === '{') { c.i = skipBalanced(toks, c.i); return; }
        if (stop.text !== '}') c.next();
        return;
    }
    const typeText = stripGenerics(joinTokens(text, toks, headStart, nameIdx));
    const memberStart = toks[s].start;
    if (stop.text === '(') {
        const ps = c.i;
        c.i = skipBalanced(toks, c.i);
        const params = joinTokens(text, toks, ps + 1, c.i - 1);
        // throws clause, contract clauses (requires/ensures ...) — up to the body or `;`.
        while (!c.done && !c.is('{') && !c.is(';') && !c.is('}')) {
            if (c.is('(')) { c.i = skipBalanced(toks, c.i); continue; }
            c.next();
        }
        const isCtor = typeText === '' && nameTok.text === decl.name;
        const m: MemberDecl = {
            kind: isCtor ? 'constructor' : 'method',
            name: nameTok.text, type: isCtor ? decl.name : typeText, params,
            modifiers, annotations, isStatic: modifiers.includes('static'),
            start: memberStart, end: nameTok.end, nameStart: nameTok.start,
        };
        if (c.is('{')) {
            m.bodyStart = c.peek()!.start;
            c.i = skipBalanced(toks, c.i);
            m.bodyEnd = toks[c.i - 1].end;
        } else if (c.is(';')) c.next();
        m.end = toks[c.i - 1].end;
        decl.members.push(m);
        return;
    }
    // Field(s): Type a = ..., b, c[] = ...;
    let name = nameTok;
    for (; ;) {
        const m: MemberDecl = {
            kind: 'field', name: name.text, type: typeText, params: '', modifiers, annotations,
            isStatic: modifiers.includes('static'), start: memberStart, end: name.end, nameStart: name.start,
        };
        decl.members.push(m);
        if (c.is('=')) {
            c.next();
            while (!c.done && !c.is(',') && !c.is(';') && !c.is('}')) {
                if (c.is('{') || c.is('(') || c.is('[')) { c.i = skipBalanced(toks, c.i); continue; }
                c.next();
            }
        }
        m.end = toks[c.i - 1].end;
        if (c.is(',')) {
            c.next();
            const n = c.peek();
            if (n && n.kind === 'ident') {
                c.next();
                while (c.is('[')) c.i = skipBalanced(toks, c.i);
                name = n;
                continue;
            }
        }
        break;
    }
    if (c.is(';')) { decl.members[decl.members.length - 1].end = c.peek()!.end; c.next(); }
}

/** Every type declared in the file, nested ones included. */
export function allTypes(decls: FileDecls): TypeDecl[] {
    const out: TypeDecl[] = [];
    const walk = (ts: TypeDecl[]) => { for (const t of ts) { out.push(t); walk(t.types); } };
    walk(decls.types);
    return out;
}

/** The innermost type whose range contains `offset`. */
export function typeAt(decls: FileDecls, offset: number): TypeDecl | undefined {
    let best: TypeDecl | undefined;
    for (const t of allTypes(decls)) {
        if (offset >= t.start && offset <= t.end && (!best || t.start >= best.start)) best = t;
    }
    return best;
}

export function memberAt(decls: FileDecls, offset: number): { type: TypeDecl; member: MemberDecl } | undefined {
    const t = typeAt(decls, offset);
    if (!t) return undefined;
    const m = t.members.find(m => offset >= m.start && offset <= m.end);
    return m ? { type: t, member: m } : undefined;
}

export interface LocalVar {
    name: string;
    type: string;
    offset: number;
    isParam: boolean;
}

const NOT_A_TYPE = new Set([
    'return', 'new', 'throw', 'else', 'case', 'instanceof', 'package', 'import', 'goto', 'assert',
    'requires', 'ensures', 'invariant', 'yield',
]);

/**
 * Parameters and locals visible at `offset` inside method `m`: declarations in enclosing blocks
 * that precede the offset (Java scoping; a local declared below the caret is not visible).
 */
export function scanLocals(text: string, m: MemberDecl, offset: number): LocalVar[] {
    return visibleLocals(scanLocalScopes(text, m), offset);
}

/** The entries of `scanLocalScopes` in scope at `offset`. */
export function visibleLocals(scopes: LocalScope[], offset: number): LocalVar[] {
    return scopes.filter(l => l.isParam || (l.offset < offset && offset <= l.end));
}

/** A parameter or local, with the offset where its scope ends. */
export interface LocalScope extends LocalVar { end: number }

/**
 * Every parameter and local of method `m`, each with its scope's end: one pass over the body,
 * so callers asking about many offsets in one method need not rescan it.
 */
export function scanLocalScopes(text: string, m: MemberDecl): LocalScope[] {
    const all: LocalScope[] = [];
    const bodyEnd = m.bodyEnd ?? m.end;
    // Parameters.
    for (const p of splitTopLevel(m.params)) {
        const mm = /([A-Za-z_$][\w$]*)\s*(?:\[\s*\])*\s*$/.exec(p);
        if (!mm) continue;
        const typ = p.slice(0, mm.index).replace(/\b(final|local)\b/g, '').replace(/@\w+/g, '').trim();
        all.push({ name: mm[1], type: stripGenerics(typ).replace(/\.\.\.$/, '[]'), offset: m.start, isParam: true, end: bodyEnd });
    }
    if (m.bodyStart === undefined) return all;
    const toks = tokenize(text, m.bodyStart, m.bodyEnd ?? text.length);
    // Locals currently in scope; leaving a scope sets their end.
    const live: LocalScope[] = [];
    const truncate = (n: number, end: number) => { while (live.length > n) live.pop()!.end = end; };
    const declare = (name: string, type: string, offset: number) => {
        const l: LocalScope = { name, type, offset, isParam: false, end: bodyEnd };
        all.push(l);
        live.push(l);
    };
    // scope stack of live-lengths at each `{`
    const scopes: number[] = [];
    // `for (…)` / `catch (…)` / `try (…)` declare into the statement that follows: the header's
    // variables belong to the next block, so its scope starts before them.
    const parens: { headerOf?: string; mark: number }[] = [];
    let pendingMark: number | undefined;
    for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t.text === '{') { scopes.push(pendingMark ?? live.length); pendingMark = undefined; continue; }
        if (t.text === '}') { const n = scopes.pop(); if (n !== undefined) truncate(n, t.start); continue; }
        if (t.text === '(') {
            const kw = toks[i - 1]?.text;
            parens.push({ headerOf: ['for', 'catch', 'try'].includes(kw) ? kw : undefined, mark: live.length });
            continue;
        }
        if (t.text === ')') {
            const p = parens.pop();
            if (p?.headerOf) {
                if (toks[i + 1]?.text === '{') pendingMark = p.mark;
                else if (i + 1 < toks.length) {
                    // Single-statement body: the header's variables die at its end.
                    let k = i + 1, d = 0;
                    for (; k < toks.length; k++) {
                        const x = toks[k].text;
                        if (x === '(' || x === '{' || x === '[') d++;
                        else if (x === ')' || x === '}' || x === ']') d--;
                        else if (x === ';' && d === 0) break;
                    }
                    if (k < toks.length) {
                        const end = toks[k].start;
                        for (let j = p.mark; j < live.length; j++) live[j].end = end;
                        live.length = p.mark;
                    }
                }
            }
            continue;
        }
        if (t.kind !== 'ident' && !(t.kind === 'keyword' && PRIMITIVES.has(t.text)) && t.text !== 'var') continue;
        if (NOT_A_TYPE.has(t.text)) continue;
        const prev = toks[i - 1];
        // A `.` that ends its line is half-typed code (`list.` then a new statement), not a chain.
        const danglingDot = prev?.text === '.' && text.slice(prev.end, t.start).includes('\n') && !text.slice(toks[i - 2]?.end ?? prev.start, prev.start).includes('\n');
        if (prev && !danglingDot && (prev.text === '.' || prev.text === 'new' || prev.kind === 'ident' && !['final', 'local'].includes(prev.text))) continue;
        // Parse a type: Ident(.Ident)*(<...>)?([])* then a name.
        let j = i + 1;
        while (toks[j]?.text === '.' && toks[j + 1]?.kind === 'ident' && !text.slice(toks[j].end, toks[j + 1].start).includes('\n')) j += 2;
        if (toks[j]?.text === '<') {
            let depth = 0;
            for (; j < toks.length; j++) {
                const x = toks[j];
                if (x.text === '<') depth++;
                else if (x.text === '>') { if (--depth === 0) { j++; break; } }
                else if (![',', '.', '?', '[', ']'].includes(x.text) && x.kind !== 'ident' && x.kind !== 'keyword') break;
            }
        }
        while (toks[j]?.text === '[' && (toks[j + 1]?.text === ']' || toks[j + 1]?.text === ',' || /^\d+$/.test(toks[j + 1]?.text ?? ''))) {
            while (j < toks.length && toks[j].text !== ']') j++;
            j++;
        }
        const nameTok = toks[j];
        const after = toks[j + 1];
        if (!nameTok || nameTok.kind !== 'ident') continue;
        // A pattern binding (`o instanceof String s`) can also go on into `&& s…`, `|| …` or `? s… :`.
        const pattern = prev?.text === 'instanceof' && ['&&', '||', '?'].includes(after?.text ?? '');
        if (!after || (!pattern && !['=', ';', ',', ':', ')'].includes(after.text))) continue;
        const typ = stripGenerics(text.slice(t.start, toks[j - 1].end));
        declare(nameTok.text, typ, nameTok.start);
        // Further declarators: `int a = 1, b = 2;`
        let k = j + 1;
        let depth = 0;
        for (; k < toks.length; k++) {
            const x = toks[k].text;
            if (x === '(' || x === '{' || x === '[') depth++;
            else if (x === ')' || x === '}' || x === ']') { if (depth === 0) break; depth--; }
            else if (x === ';' && depth === 0) break;
            else if (x === ',' && depth === 0 && toks[k + 1]?.kind === 'ident' && ['=', ';', ','].includes(toks[k + 2]?.text ?? '')) {
                declare(toks[k + 1].text, typ, toks[k + 1].start);
            }
        }
        i = j;
    }
    return all;
}

/** Line/column helper for raw offsets. */
export class LineMap {
    private starts: number[] = [0];
    constructor(text: string) {
        for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) this.starts.push(i + 1);
    }
    position(offset: number): { line: number; character: number } {
        let lo = 0, hi = this.starts.length - 1;
        while (lo < hi) {
            const mid = (lo + hi + 1) >> 1;
            if (this.starts[mid] <= offset) lo = mid; else hi = mid - 1;
        }
        return { line: lo, character: offset - this.starts[lo] };
    }
}
