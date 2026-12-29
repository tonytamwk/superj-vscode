// Quick fixes for SuperJ's memory warnings: `@NoWarn` on the member where the compiler honours
// it, and rewriting a String accumulator in a loop (`s = s + x`, W_STRING_CONCAT_LOOP) to a
// StringBuilder, when that is mechanical.

import { Diagnostic, TextEdit } from 'vscode-languageserver';
import { memberAt, MemberDecl, scanLocalScopes, Token, tokenize } from '../common/scanner';
import { FileEntry } from './workspace';

/** The codes `@NoWarn` on a method silences (manual/diagnostics.md; their messages say so too). */
const NO_WARN_CODES = new Set([
    'W_ALLOC_IN_LOOP', 'W_ALLOC_PER_CALL_IN_LOOP', 'W_CTOR_BUFFER_IN_LOOP', 'W_NO_RESET_IN_LOOP',
    'W_STRING_CONCAT_IN_LOOP', 'W_STRING_CONCAT_LOOP', 'W_SCRATCH_LENGTH', 'W_STATIC_SCRATCH_IN_LOOP',
    'W_UNPROVEN_ESCAPE', 'W_RETAINED', 'W_FIXED_FIELD_COPY_WRITTEN', 'W_JSON_STRINGBUILD',
]);

/** The opt-in memory warnings `superj.memoryWarnings` turns on for `superj check`. */
export const MEMORY_WARNING_FLAGS = [
    '--warn-alloc-in-loop', '--warn-no-reset-in-loop', '--warn-string-concat-in-loop',
    '--warn-scratch-length', '--warn-static-scratch-in-loop', '--warn-retained',
];

export interface MemoryFix { title: string; edits: TextEdit[]; preferred?: boolean }

export function memoryFixes(file: FileEntry, d: Diagnostic): MemoryFix[] {
    const code = typeof d.code === 'string' ? d.code : undefined;
    if (!code?.startsWith('W_')) return [];
    const out: MemoryFix[] = [];
    if (code === 'W_STRING_CONCAT_LOOP') {
        const f = concatToBuilder(file, d);
        if (f) out.push(f);
    }
    const nw = noWarn(file, d, code);
    if (nw) out.push(nw);
    return out;
}

function noWarn(file: FileEntry, d: Diagnostic, code: string): MemoryFix | undefined {
    if (!NO_WARN_CODES.has(code) && !/Suppress with @NoWarn/.test(d.message)) return undefined;
    const here = memberAt(file.decls, file.doc.offsetAt(d.range.start));
    if (!here || here.member.annotations.includes('NoWarn')) return undefined;
    const m = here.member;
    const lineStart = file.text.lastIndexOf('\n', m.start - 1) + 1;
    const indent = /^[ \t]*/.exec(file.text.slice(lineStart, m.start))![0];
    // Only when the declaration starts its line, so the annotation gets a line of its own.
    if (indent.length !== m.start - lineStart) return undefined;
    const what = m.kind === 'field' ? `field '${m.name}'` : m.kind === 'constructor' ? 'the constructor' : `'${m.name}()'`;
    return { title: `Suppress with @NoWarn on ${what}`, edits: [TextEdit.insert(file.doc.positionAt(m.start), `@NoWarn\n${indent}`)] };
}

// ---------------------------------------------------------------------------------------------
// String accumulator → StringBuilder

const BOUNDARY = new Set([';', '{', '}', ')', 'else', 'do']);
/** Operators that bind looser than `+`: with one at the top level the RHS is not a plain chain of `+`. */
const LOOSER = new Set(['?', ':', '==', '!=', '<', '>', '<=', '>=', '<<', '>>', '>>>', '&', '|', '^', '&&', '||', 'instanceof',
    '=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '->']);
const WRITES = new Set(['=', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '>>>=', '++', '--']);

/** Index of the token closing the bracket opened at `i`. */
function closer(toks: Token[], i: number): number {
    const open = toks[i].text, close = open === '(' ? ')' : open === '{' ? '}' : ']';
    for (let d = 0, j = i; j < toks.length; j++) {
        if (toks[j].text === open) d++;
        else if (toks[j].text === close && --d === 0) return j;
    }
    return toks.length - 1;
}

/** Index of the last token of the statement starting at `i`. */
function statementEnd(toks: Token[], i: number): number {
    const t = toks[i]?.text;
    if (t === undefined) return toks.length - 1;
    if (t === '{') return closer(toks, i);
    if (t === 'for' || t === 'while' || t === 'if') {
        let e = statementEnd(toks, closer(toks, i + 1) + 1);
        if (t === 'if' && toks[e + 1]?.text === 'else') e = statementEnd(toks, e + 2);
        return e;
    }
    if (t === 'do') {
        const e = statementEnd(toks, i + 1);
        // while ( … ) ;
        return toks[e + 1]?.text === 'while' ? closer(toks, e + 2) + 1 : e;
    }
    for (let d = 0, j = i; j < toks.length; j++) {
        const x = toks[j].text;
        if (x === '(' || x === '[' || x === '{') d++;
        else if (x === ')' || x === ']' || x === '}') { if (--d < 0) return j - 1; }
        else if (x === ';' && d === 0) return j;
    }
    return toks.length - 1;
}

interface Loop { kw: number; end: number }

function loops(toks: Token[]): Loop[] {
    const out: Loop[] = [];
    for (let i = 0; i < toks.length; i++) {
        const t = toks[i];
        if (t.kind !== 'keyword' || !['for', 'while', 'do'].includes(t.text)) continue;
        // The `while` of a do-while is part of its loop.
        if (t.text === 'while' && out.some(l => toks[l.kw].text === 'do' && i > l.kw && i <= l.end)) continue;
        out.push({ kw: i, end: statementEnd(toks, i) });
    }
    return out;
}

/** The top-level `+` operands of tokens [from, to], or undefined if anything looser than `+` is there. */
function plusTerms(toks: Token[], from: number, to: number): [number, number][] | undefined {
    const terms: [number, number][] = [];
    let start = from, depth = 0;
    for (let j = from; j <= to; j++) {
        const x = toks[j].text;
        if (x === '(' || x === '[' || x === '{') depth++;
        else if (x === ')' || x === ']' || x === '}') depth--;
        else if (depth === 0 && toks[j].kind === 'op') {
            const unary = j === start;
            if (x === '+' && !unary) { terms.push([start, j - 1]); start = j + 1; continue; }
            if (LOOSER.has(x) || (x === '-' && !unary)) return undefined;
        }
    }
    if (start > to) return undefined;
    terms.push([start, to]);
    return terms;
}

function concatToBuilder(file: FileEntry, d: Diagnostic): MemoryFix | undefined {
    const text = file.text;
    const offset = file.doc.offsetAt(d.range.start);
    const here = memberAt(file.decls, offset);
    const m: MemberDecl | undefined = here?.member;
    if (!m || m.bodyStart === undefined || m.bodyEnd === undefined) return undefined;
    const toks = tokenize(text, m.bodyStart, m.bodyEnd);
    const k = toks.findIndex(t => t.end > offset);
    if (k < 0) return undefined;

    // The assignment statement the warning is in: `v = v + …;` or `v += …;`.
    let a = -1;
    for (let j = k; j >= 0; j--) {
        const t = toks[j];
        if (t.kind === 'ident' && ['=', '+='].includes(toks[j + 1]?.text) && (j === 0 || BOUNDARY.has(toks[j - 1].text))) { a = j; break; }
        if (j < k && [';', '{', '}'].includes(t.text)) break;
        if (t.text === ')') {
            // Skip back over a call's arguments.
            let depth = 0, i = j;
            for (; i >= 0; i--) { if (toks[i].text === ')') depth++; else if (toks[i].text === '(' && --depth === 0) break; }
            j = i;
        }
    }
    if (a < 0) return undefined;
    const name = toks[a].text;

    const scope = scanLocalScopes(text, m).filter(l => l.name === name && l.offset < toks[a].start && toks[a].start <= l.end).pop();
    if (!scope || scope.isParam || scope.type !== 'String') return undefined;
    // The declaration: `String v = init;` (one declarator).
    const di = toks.findIndex(t => t.start === scope.offset);
    if (di < 1 || toks[di - 1].text !== 'String' || toks[di + 1]?.text !== '=') return undefined;
    if (di >= 2 && !BOUNDARY.has(toks[di - 2].text)) return undefined;
    const declEnd = statementEnd(toks, di - 1);
    if (toks[declEnd].text !== ';') return undefined;
    const initFrom = di + 2, initTo = declEnd - 1;
    if (initFrom > initTo) return undefined;
    for (let j = initFrom, depth = 0; j <= initTo; j++) {
        const x = toks[j].text;
        if (x === '(' || x === '[' || x === '{') depth++;
        else if (x === ')' || x === ']' || x === '}') depth--;
        else if (x === ',' && depth === 0) return undefined;
    }
    const init = text.slice(toks[initFrom].start, toks[initTo].end);
    if (init === 'null') return undefined;

    // The innermost loop around the assignment, declared outside it.
    const loop = loops(toks).filter(l => l.kw < a && a <= l.end).sort((x, y) => y.kw - x.kw)[0];
    if (!loop || di > loop.kw) return undefined;
    const scopeEnd = scope.end;

    const edits: TextEdit[] = [];
    const replace = (from: number, to: number, s: string) =>
        edits.push(TextEdit.replace({ start: file.doc.positionAt(from), end: file.doc.positionAt(to) }, s));
    const isString = (from: number, to: number) => from === to && (toks[from].kind === 'string'
        || (toks[from].kind === 'ident' && scanLocalScopes(text, m).some(l => l.name === toks[from].text && l.type === 'String' && l.offset < toks[from].start && toks[from].start <= l.end)));
    const termText = (t: [number, number]) => text.slice(toks[t[0]].start, toks[t[1]].end);

    let accumulations = 0;
    for (let j = di + 1; j < toks.length && toks[j].start < scopeEnd; j++) {
        const t = toks[j];
        if (t.kind !== 'ident' || t.text !== name || toks[j - 1]?.text === '.') continue;
        if (j < loop.kw) return undefined;
        if (j <= loop.end) {
            // In the loop: only as an accumulation's target.
            const op = toks[j + 1]?.text;
            if (!(op === '=' || op === '+=') || !BOUNDARY.has(toks[j - 1].text)) return undefined;
            const end = statementEnd(toks, j);
            if (toks[end].text !== ';') return undefined;
            let from = j + 2;
            if (op === '=') {
                if (toks[from]?.text !== name || toks[from + 1]?.text !== '+') return undefined;
                from += 2;
            }
            const terms = plusTerms(toks, from, end - 1);
            if (!terms) return undefined;
            for (let x = from; x < end; x++) if (toks[x].kind === 'ident' && toks[x].text === name && toks[x - 1].text !== '.') return undefined;
            // `v = v + a + b` appends a, then b. `v += a + b` adds a + b first, which is a String
            // concatenation only when a is a String: otherwise append the sum as one value.
            const split = op === '=' || isString(terms[0][0], terms[0][1]);
            const parts = split ? terms.map(termText) : [text.slice(toks[from].start, toks[end - 1].end)];
            replace(t.start, toks[end - 1].end, name + parts.map(p => `.append(${p})`).join(''));
            accumulations++;
            j = end;
            continue;
        }
        // After the loop: a read, which becomes toString().
        if (WRITES.has(toks[j + 1]?.text ?? '') || ['++', '--'].includes(toks[j - 1]?.text)) return undefined;
        replace(t.start, t.end, `${name}.toString()`);
    }
    if (!accumulations) return undefined;
    replace(toks[di - 1].start, toks[di - 1].end, 'StringBuilder');
    replace(toks[initFrom].start, toks[initTo].end, init === '""' ? 'new StringBuilder()' : `new StringBuilder(${init})`);
    return { title: `Use a StringBuilder for '${name}'`, edits, preferred: true };
}
