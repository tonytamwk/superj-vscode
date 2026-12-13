// Quick fixes that write new code: implement missing methods, and create the method, field,
// local variable or class an unresolved name refers to. Types come from the use site: the
// arguments of a call, and the type the surrounding code expects.

import * as fs from 'fs';
import * as path from 'path';
import { CodeAction, CodeActionKind, CreateFile, Diagnostic, Position, TextDocumentEdit, TextEdit } from 'vscode-languageserver';
import { MemberDecl, memberAt, PRIMITIVES, stripGenerics, Token, tokenize, TypeDecl, typeAt } from '../common/scanner';
import { defaultValue, overridable, stub } from './completions';
import { splitArgs } from './inlay';
import { Resolver } from './resolver';
import { FileEntry, pathToUri, SymbolIndex, TypeEntry } from './workspace';

const NUMERIC_RANK = ['byte', 'short', 'char', 'int', 'long', 'float', 'double'];
const COMPARISON = new Set(['==', '!=', '<', '>', '<=', '>=', '&&', '||', '!', 'instanceof']);
const ARITHMETIC = new Set(['+', '-', '*', '/', '%']);

/** The text that indents one level in this file (four spaces unless it uses tabs). */
function indentUnit(text: string): string {
    const m = /^([ \t]+)\S/m.exec(text);
    return m?.[1].startsWith('\t') ? '\t' : '    ';
}

function lineIndent(text: string, offset: number): string {
    const s = text.lastIndexOf('\n', offset - 1) + 1;
    return /^[ \t]*/.exec(text.slice(s))![0];
}

function lowerFirst(s: string): string {
    return s.charAt(0).toLowerCase() + s.slice(1);
}

export class Creator {
    constructor(private index: SymbolIndex, private resolver: Resolver) { }

    // -----------------------------------------------------------------------------------------
    // Implement missing methods

    implementMissing(file: FileEntry, d: Diagnostic): CodeAction[] {
        const t = typeAt(file.decls, file.doc.offsetAt(d.range.start) + 1);
        if (!t || t.kind === 'interface') return [];
        const missing = overridable(this.index, this.resolver.entryForDecl(file, t)).filter(x => x.implement);
        if (!missing.length) return [];
        const { indent, unit } = this.memberIndent(file, t);
        const text = missing.map(x => stub(x.member, { snippet: false, indent, unit })).join('\n');
        const title = missing.length === 1 ? `Implement '${missing[0].member.name}'` : `Implement ${missing.length} missing methods`;
        return [this.action(title, { [file.uri]: [this.atEndOfType(file, t, text)] }, d, true)];
    }

    // -----------------------------------------------------------------------------------------
    // Create method

    createMethod(file: FileEntry, d: Diagnostic, name: string, ownerName?: string): CodeAction[] {
        const toks = tokenize(file.text);
        const i = this.tokenAt(toks, file.doc.offsetAt(d.range.start), name);
        if (i < 0 || toks[i + 1]?.text !== '(') return [];
        const offset = toks[i].start;
        const here = memberAt(file.decls, offset);
        const from = typeAt(file.decls, offset);
        let owner: TypeEntry | undefined;
        let isStatic = false;
        if (toks[i - 1]?.text === '.') {
            const recv = this.resolver.resolveChain(file, toks, i - 1, offset);
            owner = recv?.entry ?? (ownerName ? this.index.resolveType(ownerName, file.decls, from) : undefined);
            isStatic = !!recv?.isStatic;
        } else if (from) {
            owner = this.resolver.entryForDecl(file, from);
            isStatic = !!here?.member.isStatic;
        }
        if (!owner || owner.file.origin !== 'workspace') return [];
        const args = splitArgs(toks, i + 1) ?? [];
        const params = this.params(file, toks, args, offset);
        const end = this.closeParen(toks, i + 1);
        const ret = this.expectedType(file, toks, toks[i - 1]?.text === '.' ? this.chainStart(toks, i) : i, end, offset) ?? 'void';
        const vis = owner.file === file && owner.decl === from ? 'private ' : owner.decl.kind === 'interface' ? '' : 'public ';
        const { indent, unit } = this.memberIndent(owner.file, owner.decl);
        const body = owner.decl.kind === 'interface' ? ';\n' : ` {\n${ret === 'void' ? '' : `${indent}${unit}return ${defaultValue(ret)};\n`}${indent}}\n`;
        const text = `${indent}${vis}${isStatic ? 'static ' : ''}${ret} ${name}(${params})${body}`;
        const where = owner.file === file ? '' : ` in '${owner.decl.name}'`;
        return [this.action(`Create method '${name}(${params})'${where}`, { [owner.file.uri]: [this.atEndOfType(owner.file, owner.decl, text)] }, d)];
    }

    // -----------------------------------------------------------------------------------------
    // Create field / local variable

    createVariable(file: FileEntry, d: Diagnostic, name: string): CodeAction[] {
        const toks = tokenize(file.text);
        const i = this.tokenAt(toks, file.doc.offsetAt(d.range.start), name);
        if (i < 0) return [];
        const offset = toks[i].start;
        const from = typeAt(file.decls, offset);
        if (!from) return [];
        const here = memberAt(file.decls, offset);
        const type = this.expectedType(file, toks, i, i, offset) ?? 'int';
        const out: CodeAction[] = [];
        // A local, before the statement that uses it.
        if (here && (here.member.kind === 'method' || here.member.kind === 'constructor') && here.member.bodyStart !== undefined && offset > here.member.bodyStart) {
            const s = toks[this.statementStart(toks, i)].start;
            const lineStart = file.text.lastIndexOf('\n', s - 1) + 1;
            const indent = lineIndent(file.text, s);
            out.push(this.action(`Create local variable '${name}'`, {
                [file.uri]: [TextEdit.insert(file.doc.positionAt(lineStart), `${indent}${type} ${name} = ${defaultValue(type)};\n`)],
            }, d));
        }
        // A field, after the last field of the enclosing type (or at the top of its body).
        const isStatic = !!here?.member.isStatic;
        const { indent } = this.memberIndent(file, from);
        const fields = from.members.filter(m => m.kind === 'field');
        let at: Position;
        if (fields.length) at = Position.create(file.doc.positionAt(fields[fields.length - 1].end).line + 1, 0);
        else at = Position.create(file.doc.positionAt(from.bodyStart).line + 1, 0);
        out.push(this.action(`Create field '${name}'${isStatic ? ' (static)' : ''}`, {
            [file.uri]: [TextEdit.insert(at, `${indent}private ${isStatic ? 'static ' : ''}${type} ${name};\n${fields.length ? '' : '\n'}`)],
        }, d));
        return out;
    }

    /** `recv.name` where recv's type has no such field: create it in that type. */
    createFieldIn(file: FileEntry, d: Diagnostic, name: string, owner: TypeEntry): CodeAction[] {
        if (owner.file.origin !== 'workspace') return [];
        const toks = tokenize(file.text);
        const i = this.tokenAt(toks, file.doc.offsetAt(d.range.start), name);
        if (i < 0 || toks[i - 1]?.text !== '.') return [];
        const offset = toks[i].start;
        const recv = this.resolver.resolveChain(file, toks, i - 1, offset);
        const type = this.expectedType(file, toks, this.chainStart(toks, i), i, offset) ?? 'int';
        const isStatic = !!recv?.isStatic;
        const t = owner.decl;
        const { indent } = this.memberIndent(owner.file, t);
        const fields = t.members.filter(m => m.kind === 'field');
        const at = fields.length
            ? Position.create(owner.file.doc.positionAt(fields[fields.length - 1].end).line + 1, 0)
            : Position.create(owner.file.doc.positionAt(t.bodyStart).line + 1, 0);
        const vis = owner.file === file ? 'private ' : '';
        return [this.action(`Create field '${name}' in '${t.name}'`, {
            [owner.file.uri]: [TextEdit.insert(at, `${indent}${vis}${isStatic ? 'static ' : ''}${type} ${name};\n${fields.length ? '' : '\n'}`)],
        }, d)];
    }

    // -----------------------------------------------------------------------------------------
    // Create class / interface

    createType(file: FileEntry, d: Diagnostic, name: string): CodeAction[] {
        if (name.includes('.') || !/^[A-Z]/.test(name)) return [];
        const target = path.join(path.dirname(file.fsPath), `${name}.sj`);
        if (fs.existsSync(target)) return [];
        const toks = tokenize(file.text);
        const i = this.tokenAt(toks, file.doc.offsetAt(d.range.start), name);
        let kind = 'class';
        let ctor = '';
        const unit = indentUnit(file.text);
        if (i >= 0) {
            // `implements X` (or a type's `extends` list in an interface) wants an interface.
            for (let k = i - 1; k >= 0 && ![';', '{', '}'].includes(toks[k].text); k--) {
                if (toks[k].text === 'implements') { kind = 'interface'; break; }
                if (toks[k].text === 'extends' || toks[k].text === 'new') break;
            }
            // `Widget w = new Widget(1);`: the error names the first Widget; the call is later.
            let n = i;
            for (let k = this.statementStart(toks, i); k < toks.length && toks[k].text !== ';'; k++) {
                if (toks[k].text === name && toks[k - 1]?.text === 'new') { n = k; break; }
            }
            if (toks[n - 1]?.text === 'new' && toks[n + 1]?.text === '(') {
                const args = splitArgs(toks, n + 1) ?? [];
                if (args.length) {
                    const params = this.params(file, toks, args, toks[n].start);
                    ctor = `${unit}public ${name}(${params}) {\n${unit}}\n`;
                }
            }
        }
        const pkg = file.decls.packageName;
        const text = `${pkg ? `package ${pkg};\n\n` : ''}public ${kind} ${name} {\n${ctor}}\n`;
        const uri = pathToUri(target);
        return [{
            title: `Create ${kind} '${name}'`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [d],
            edit: { documentChanges: [CreateFile.create(uri, { ignoreIfExists: true }), TextDocumentEdit.create({ uri, version: null }, [TextEdit.insert(Position.create(0, 0), text)])] },
        }];
    }

    // -----------------------------------------------------------------------------------------
    // Use-site type inference

    /** Parameters for a call's arguments: `int x, String name`. */
    private params(file: FileEntry, toks: Token[], args: [number, number][], offset: number): string {
        const used = new Set<string>();
        return args.map(([a, b], k) => {
            const type = this.exprType(file, toks, a, b, offset) ?? 'Object';
            let n = a === b && toks[a].kind === 'ident' ? toks[a].text
                : toks[a].text === 'new' && toks[a + 1]?.kind === 'ident' ? lowerFirst(toks[a + 1].text)
                    : b > a && toks[b].kind === 'ident' && toks[b - 1]?.text === '.' ? toks[b].text
                        : `arg${k}`;
            while (used.has(n)) n += '_';
            used.add(n);
            return `${type} ${n}`;
        }).join(', ');
    }

    /** The type of the expression in tokens a..b, when it can be told. */
    exprType(file: FileEntry, toks: Token[], a: number, b: number, offset: number): string | undefined {
        if (a > b) return undefined;
        // Parenthesized, or a cast.
        if (toks[a].text === '(') {
            const close = this.closeParen(toks, a);
            if (close === b) return this.exprType(file, toks, a + 1, b - 1, offset);
            const inner = toks.slice(a + 1, close).map(t => t.text).join('');
            if (close < b && /^[A-Za-z_$][\w$.<>,\[\]]*$/.test(inner) && (PRIMITIVES.has(inner) || /^[A-Z]/.test(inner.split('.').pop()!))) return inner;
        }
        // Top-level operators decide first: comparisons are boolean, `+` with a String is a String.
        const ops: { text: string; k: number }[] = [];
        let depth = 0;
        for (let k = a; k <= b; k++) {
            const x = toks[k].text;
            if (x === '(' || x === '[' || x === '{') depth++;
            else if (x === ')' || x === ']' || x === '}') depth--;
            else if (depth === 0 && toks[k].kind !== 'string' && (COMPARISON.has(x) || ARITHMETIC.has(x) || x === '?') && k > a) ops.push({ text: x, k });
        }
        if (ops.some(o => o.text === '?')) {
            const q = ops.find(o => o.text === '?')!.k;
            let colon = -1;
            for (let k = q + 1, d = 0; k <= b; k++) {
                const x = toks[k].text;
                if (x === '(' || x === '[') d++; else if (x === ')' || x === ']') d--;
                else if (x === ':' && d === 0) { colon = k; break; }
            }
            return colon > 0 ? this.exprType(file, toks, q + 1, colon - 1, offset) : undefined;
        }
        if (ops.some(o => COMPARISON.has(o.text)) || toks[a].text === '!') return 'boolean';
        if (ops.length) {
            const parts: [number, number][] = [];
            let s = a;
            for (const o of ops) { parts.push([s, o.k - 1]); s = o.k + 1; }
            parts.push([s, b]);
            const types = parts.map(([x, y]) => this.exprType(file, toks, x, y, offset));
            if (ops.some(o => o.text === '+') && types.includes('String')) return 'String';
            const ranked = types.filter((t): t is string => !!t && NUMERIC_RANK.includes(t));
            if (!ranked.length) return types.find(t => t) ?? undefined;
            const widest = ranked.reduce((x, y) => NUMERIC_RANK.indexOf(y) > NUMERIC_RANK.indexOf(x) ? y : x);
            return NUMERIC_RANK.indexOf(widest) < NUMERIC_RANK.indexOf('int') ? 'int' : widest;
        }
        if (toks[a].text === '-' && a < b) return this.exprType(file, toks, a + 1, b, offset);
        const t = toks[a];
        if (a === b) {
            if (t.kind === 'number') {
                if (/[lL]$/.test(t.text)) return 'long';
                if (/[fF]$/.test(t.text) && !/^0x/i.test(t.text)) return 'float';
                if (/[.eE]|[dD]$/.test(t.text) && !/^0x/i.test(t.text)) return 'double';
                return 'int';
            }
            if (t.kind === 'string') return 'String';
            if (t.kind === 'char') return 'char';
            if (t.text === 'true' || t.text === 'false') return 'boolean';
            if (t.text === 'null') return undefined;
        }
        if (t.text === 'new' && toks[a + 1]?.kind === 'ident') {
            let k = a + 1;
            let name = toks[k].text;
            while (toks[k + 1]?.text === '.' && toks[k + 2]?.kind === 'ident') { k += 2; name += '.' + toks[k].text; }
            if (toks[k + 1]?.text === '[') return `${name}[]`;
            return stripGenerics(name);
        }
        if (t.text === 'new' && PRIMITIVES.has(toks[a + 1]?.text ?? '')) return `${toks[a + 1].text}[]`;
        return this.resolver.resolveChain(file, toks, b + 1, offset)?.text;
    }

    /**
     * The type the code around tokens a..b expects of it: a declaration's type, an assigned
     * variable's, a return's, a condition's, or the other side of an assignment. Undefined when
     * the expression is a statement on its own (or nothing can be told).
     */
    private expectedType(file: FileEntry, toks: Token[], a: number, b: number, offset: number): string | undefined {
        const s = this.statementStart(toks, a);
        const before = toks[a - 1]?.text, after = toks[b + 1]?.text;
        const exact = after === ';' || after === ')' || after === ',';
        // `T name = <expr>;`
        if (before === '=' && toks[a - 2]?.kind === 'ident') {
            const decl = this.declaredTypeBefore(toks, s, a - 2);
            if (decl && exact) return decl;
            if (decl && after !== '.') return decl;
            if (!decl) {
                // `x = <expr>;`: the assigned variable's type.
                const t = this.exprType(file, toks, s, a - 2, offset);
                if (t) return t;
            }
        }
        // `<name> = <expr>;`: the value's type.
        if (after === '=' && toks[b + 2]?.text !== '=') {
            let e = b + 2;
            for (let d = 0; e < toks.length; e++) {
                const x = toks[e].text;
                if (x === '(' || x === '[' || x === '{') d++; else if (x === ')' || x === ']' || x === '}') d--;
                if (d < 0 || (d === 0 && x === ';')) break;
            }
            return this.exprType(file, toks, b + 2, e - 1, offset);
        }
        if (toks[s].text === 'return' && a === s + 1 && after === ';') {
            const m = memberAt(file.decls, offset);
            return m && m.member.type !== 'void' ? m.member.type : undefined;
        }
        if (before === '(' && after === ')' && ['if', 'while'].includes(toks[a - 2]?.text ?? '')) return 'boolean';
        if (before === '!' || (after && COMPARISON.has(after) && after !== '!') || (before && COMPARISON.has(before) && before !== '!')) {
            if (['&&', '||', '!'].includes(after ?? '') || ['&&', '||', '!'].includes(before ?? '')) return 'boolean';
            // `x < 10`: the other operand's type.
            const other = after && COMPARISON.has(after) ? this.exprType(file, toks, b + 2, b + 2, offset) : this.exprType(file, toks, a - 2, a - 2, offset);
            return other;
        }
        if ((after && ARITHMETIC.has(after)) || (before && ARITHMETIC.has(before))) {
            const other = after && ARITHMETIC.has(after) ? this.exprType(file, toks, b + 2, b + 2, offset) : this.exprType(file, toks, a - 2, a - 2, offset);
            if (other === 'String') return 'String';
            if (other && NUMERIC_RANK.includes(other)) return other;
            return 'int';
        }
        // A whole statement (`foo(1);`): nothing expected.
        if (a === s && after === ';') return undefined;
        // An argument of another call, or anything else: Object, so the code at least compiles.
        return a === s ? undefined : 'Object';
    }

    /**
     * The type expected at the caret, for ranking completions: what is being typed there (a
     * name, or a member after `recv.`) is the expression. `paramType` answers for call
     * arguments (from signature help). Undefined when nothing can be told.
     */
    expectedAt(file: FileEntry, offset: number, paramType: () => string | undefined): string | undefined {
        const toks = tokenize(file.text, Math.max(0, offset - 4000), offset);
        let a = toks.length;
        if (a && toks[a - 1].kind === 'ident' && toks[a - 1].end === offset) a--;
        // `recv.` / `recv.pre`: the expression starts at the receiver.
        if (toks[a - 1]?.text === '.') {
            let k = a - 2;
            for (; ;) {
                if (toks[k]?.text === ')' || toks[k]?.text === ']') {
                    const open = toks[k].text === ')' ? '(' : '[', close = toks[k].text;
                    for (let d = 0; k >= 0; k--) {
                        if (toks[k].text === close) d++;
                        else if (toks[k].text === open && --d === 0) break;
                    }
                    k--;
                    if (open === '[' && (toks[k]?.text === ']' || toks[k]?.text === ')')) continue;
                }
                break;
            }
            if (k < 0 || (toks[k].kind !== 'ident' && toks[k].kind !== 'string' && toks[k].text !== 'this')) return undefined;
            a = this.chainStart(toks, k);
        }
        // `Shape s = new |`: what `new` makes is the expression.
        if (toks[a - 1]?.text === 'new') a--;
        const before = toks[a - 1]?.text;
        if (!before) return undefined;
        if (before === '=' || /^[-+*\/%&|^]=$|^<<=$|^>>>?=$/.test(before)) {
            const s = this.statementStart(toks, a - 1);
            if (toks[a - 2]?.kind === 'ident' && before === '=') {
                const decl = this.declaredTypeBefore(toks, s, a - 2);
                if (decl) return decl;
            }
            return s <= a - 2 ? this.exprType(file, toks, s, a - 2, offset) : undefined;
        }
        if (before === 'return') {
            const m = memberAt(file.decls, offset);
            return m && m.member.type !== 'void' && m.member.kind === 'method' ? m.member.type : undefined;
        }
        if (before === '(' && ['if', 'while'].includes(toks[a - 2]?.text ?? '')) return 'boolean';
        if (before === '!' || before === '&&' || before === '||') return 'boolean';
        if (before === '(' || before === ',') return paramType();
        if (['==', '!=', '<', '>', '<=', '>='].includes(before)) {
            // The left operand: back to the nearest boundary at its depth.
            let k = a - 2;
            for (let d = 0; k >= 0; k--) {
                const x = toks[k].text;
                if (x === ')' || x === ']') d++;
                else if (x === '(' || x === '[') { if (d === 0) break; d--; }
                else if (d === 0 && (x === ',' || x === ';' || x === '{' || x === '}' || x === '=' || x === '&&' || x === '||' || x === '!' || x === 'return' || x === '?' || x === ':')) break;
            }
            return k + 1 <= a - 2 ? this.exprType(file, toks, k + 1, a - 2, offset) : undefined;
        }
        return undefined;
    }

    /** `final List<String> name` from statement start s to the name at index n: the type text. */
    private declaredTypeBefore(toks: Token[], s: number, n: number): string | undefined {
        let k = s;
        while (['final', 'static', 'private', 'public', 'protected', 'local'].includes(toks[k]?.text)) k++;
        if (k >= n) return undefined;
        const text = toks.slice(k, n).map(t => t.text).join('');
        if (!/^[A-Za-z_$][\w$.]*(<.*>)?(\[\])*$/.test(text)) return undefined;
        return stripGenerics(text) === 'var' ? undefined : text;
    }

    // -----------------------------------------------------------------------------------------
    // Helpers

    private action(title: string, changes: Record<string, TextEdit[]>, d: Diagnostic, preferred = false): CodeAction {
        return { title, kind: CodeActionKind.QuickFix, diagnostics: [d], isPreferred: preferred || undefined, edit: { changes } };
    }

    /** The identifier token named `name` nearest `offset`. */
    private tokenAt(toks: Token[], offset: number, name: string): number {
        let best = -1;
        for (let k = 0; k < toks.length; k++) {
            if (toks[k].text !== name) continue;
            if (best < 0 || Math.abs(toks[k].start - offset) < Math.abs(toks[best].start - offset)) best = k;
            if (toks[k].start > offset + 200) break;
        }
        return best;
    }

    private closeParen(toks: Token[], open: number): number {
        for (let k = open, d = 0; k < toks.length; k++) {
            if (toks[k].text === '(') d++;
            else if (toks[k].text === ')' && --d === 0) return k;
        }
        return toks.length - 1;
    }

    /** First token of the `a.b.c` chain whose last name is at i. */
    private chainStart(toks: Token[], i: number): number {
        let k = i;
        while (toks[k - 1]?.text === '.') {
            k -= 2;
            if (toks[k]?.text === ')') {
                for (let d = 0; k >= 0; k--) {
                    if (toks[k].text === ')') d++;
                    else if (toks[k].text === '(' && --d === 0) break;
                }
                k--;
            }
            if (toks[k - 1]?.text === 'new') k--;
        }
        return Math.max(0, k);
    }

    /** First token of the statement containing token i. */
    private statementStart(toks: Token[], i: number): number {
        for (let k = i - 1, d = 0; k >= 0; k--) {
            const x = toks[k].text;
            if (x === ')' || x === ']') d++;
            else if (x === '(' || x === '[') { if (d === 0) continue; d--; }
            else if (d === 0 && (x === ';' || x === '{' || x === '}')) return k + 1;
        }
        return 0;
    }

    /** Indentation for a member of type t, and the file's indent step. */
    private memberIndent(file: FileEntry, t: TypeDecl): { indent: string; unit: string } {
        const unit = indentUnit(file.text);
        const first = t.members[0] as MemberDecl | undefined;
        const indent = first ? lineIndent(file.text, first.start) : lineIndent(file.text, t.start) + unit;
        return { indent, unit };
    }

    /** Insert member text before the closing brace of type t. */
    private atEndOfType(file: FileEntry, t: TypeDecl, text: string): TextEdit {
        let close = t.end - 1;
        while (close > t.bodyStart && file.text[close] !== '}') close--;
        const lineStart = file.text.lastIndexOf('\n', close - 1) + 1;
        const onOwnLine = /^\s*$/.test(file.text.slice(lineStart, close));
        const bodyEmpty = /^\{\s*$/.test(file.text.slice(t.bodyStart, close));
        if (onOwnLine) return TextEdit.insert(file.doc.positionAt(lineStart), (bodyEmpty ? '' : '\n') + text);
        // `class A { … }` on one line: open it up.
        return TextEdit.insert(file.doc.positionAt(close), '\n' + text + lineIndent(file.text, t.start));
    }
}
