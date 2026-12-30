// Code actions: quick fixes for compiler diagnostics (typos, imports, a missing token), unused
// imports (which the compiler does not report: it resolves simple names project-wide), and
// Organize Imports.

import {
    CodeAction, CodeActionKind, CodeActionParams, Diagnostic, DiagnosticSeverity, DiagnosticTag, Range, TextEdit,
} from 'vscode-languageserver';
import { allTypes, ImportDecl, memberAt, tokenize, typeAt } from '../common/scanner';
import { Creator } from './create';
import { Lint, LintData, removeEdit } from './lint';
import { classify, FixData } from './diagnostics';
import { memoryFixes } from './memory';
import { importInsertPosition } from './features';
import { Resolver } from './resolver';
import { FileEntry, SymbolIndex } from './workspace';

type UnusedImportData = { kind: 'unusedImport'; name: string };

// ---------------------------------------------------------------------------------------------
// Unused imports

interface ImportLine { imp: ImportDecl; line: number; text: string }

function importLines(file: FileEntry): ImportLine[] {
    const lines = file.text.split('\n');
    return file.decls.imports.map(imp => {
        const line = file.doc.positionAt(imp.start).line;
        return { imp, line, text: (lines[line] ?? '').replace(/\r$/, '') };
    });
}

/** Imports nothing in the file refers to, and repeated imports. */
export function unusedImports(file: FileEntry): ImportDecl[] {
    const imports = file.decls.imports;
    if (!imports.length) return [];
    const used = new Set<string>();
    const inImport = (o: number) => imports.some(i => o >= i.start && o <= i.end);
    for (const t of tokenize(file.text)) {
        if (t.kind === 'ident' && !inImport(t.start)) used.add(t.text);
        else if (t.kind === 'annotation') used.add(t.text.slice(1));
    }
    const seen = new Set<string>();
    const out: ImportDecl[] = [];
    for (const i of imports) {
        const key = `${i.isStatic ? 's' : ''}${i.isWildcard ? '*' : ''}:${i.name}`;
        if (seen.has(key)) { out.push(i); continue; }
        seen.add(key);
        if (i.isWildcard) continue;
        if (!used.has(i.name.split('.').pop()!)) out.push(i);
    }
    return out;
}

export function unusedImportDiagnostics(file: FileEntry): Diagnostic[] {
    return importLines(file).filter(l => unusedImports(file).includes(l.imp)).map(({ imp, line, text }) => {
        const start = text.search(/\S/);
        return {
            range: Range.create(line, Math.max(0, start), line, text.trimEnd().length),
            message: `Unused import '${imp.isStatic ? 'static ' : ''}${imp.name}${imp.isWildcard ? '.*' : ''}'`,
            severity: DiagnosticSeverity.Hint,
            tags: [DiagnosticTag.Unnecessary],
            source: 'superj',
            code: 'unused-import',
            data: { kind: 'unusedImport', name: imp.name } satisfies UnusedImportData,
        };
    });
}

/** Delete whole lines `from`..`to` (inclusive). */
function deleteLines(from: number, to: number): TextEdit {
    return TextEdit.del(Range.create(from, 0, to + 1, 0));
}

/**
 * Organize Imports: drop unused and repeated imports and sort the rest, statics last. Only when
 * the imports form one block of `import …;` lines (blank lines allowed), so nothing else is lost.
 */
export function organizeImports(file: FileEntry): TextEdit[] | undefined {
    const lines = importLines(file);
    if (!lines.length) return undefined;
    const first = lines[0].line, last = lines[lines.length - 1].line;
    const all = file.text.split('\n');
    for (let i = first; i <= last; i++) {
        const l = (all[i] ?? '').replace(/\r$/, '');
        if (l.trim() && !/^\s*import\s+(static\s+)?[\w$.]+(\.\*)?\s*;\s*$/.test(l)) return undefined;
    }
    if (new Set(lines.map(l => l.line)).size !== lines.length) return undefined;  // several per line
    const drop = new Set(unusedImports(file));
    const fmt = (i: ImportDecl) => `import ${i.isStatic ? 'static ' : ''}${i.name}${i.isWildcard ? '.*' : ''};`;
    const keep = [...new Set(file.decls.imports.filter(i => !drop.has(i)).map(fmt))];
    const plain = keep.filter(k => !k.startsWith('import static')).sort();
    const statics = keep.filter(k => k.startsWith('import static')).sort();
    const block = [...plain, ...(plain.length && statics.length ? [''] : []), ...statics];
    const oldBlock = all.slice(first, last + 1).map(l => l.replace(/\r$/, ''));
    if (block.join('\n') === oldBlock.join('\n')) return [];
    if (!block.length) {
        // Also remove one blank line that separated the imports from what follows.
        const after = last + 1 < all.length && !all[last + 1].trim() ? last + 1 : last;
        return [deleteLines(first, after)];
    }
    return [TextEdit.replace(Range.create(first, 0, last, oldBlock[oldBlock.length - 1].length), block.join('\n'))];
}

// ---------------------------------------------------------------------------------------------
// "Did you mean"

/** Edit distance where swapping two adjacent letters (`aera` → `area`) counts as one edit. */
function distance(a: string, b: string): number {
    const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
        }
    }
    return d[a.length][b.length];
}

/** Up to three names close to `name`, nearest first. */
export function similar(name: string, candidates: Iterable<string>): string[] {
    const max = Math.max(1, Math.floor(name.length / 3));
    const scored: [string, number][] = [];
    for (const c of new Set(candidates)) {
        if (c === name) continue;
        const d = c.toLowerCase() === name.toLowerCase() ? 0 : distance(name, c);
        if (d <= max) scored.push([c, d]);
    }
    return scored.sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0])).slice(0, 3).map(x => x[0]);
}

// ---------------------------------------------------------------------------------------------

export class CodeActions {
    private creator: Creator;

    constructor(private index: SymbolIndex, private resolver: Resolver, private lint: Lint) {
        this.creator = new Creator(index, resolver);
    }

    provide(file: FileEntry, params: CodeActionParams): CodeAction[] {
        const only = params.context.only;
        const wants = (kind: string) => !only || only.some(k => kind === k || kind.startsWith(k + '.'));
        const out: CodeAction[] = [];
        if (wants(CodeActionKind.QuickFix)) {
            const titles = new Set<string>();
            for (const d of params.context.diagnostics) {
                // One class missing several methods reports each: offer the fix once.
                const fixes = [...this.fixesFor(file, d), ...memoryFixes(file, d).map(f => this.action(file, f.title, f.edits, d, f.preferred))];
                for (const a of fixes) if (!titles.has(a.title)) { titles.add(a.title); out.push(a); }
            }
        }
        if (only && wants(CodeActionKind.SourceOrganizeImports)) {
            const edits = organizeImports(file);
            if (edits?.length) out.push({ title: 'Organize imports', kind: CodeActionKind.SourceOrganizeImports, edit: { changes: { [file.uri]: edits } } });
        }
        return out;
    }

    private action(file: FileEntry, title: string, edits: TextEdit[], d: Diagnostic, preferred = false): CodeAction {
        return { title, kind: CodeActionKind.QuickFix, diagnostics: [d], isPreferred: preferred || undefined, edit: { changes: { [file.uri]: edits } } };
    }

    private fixesFor(file: FileEntry, d: Diagnostic): CodeAction[] {
        // VS Code can pass a diagnostic without the data it was published with (when a check
        // republishes diagnostics mid-request): read the message again, as publishing did.
        const data = (d.data as FixData | UnusedImportData | LintData | undefined)
            ?? (d.code === 'unused-import' ? { kind: 'unusedImport', name: '' } satisfies UnusedImportData : classify(d.message));
        if (!data) return [];
        const offset = file.doc.offsetAt(d.range.start);
        const replace = (name: string) => [TextEdit.replace(d.range, name)];
        switch (data.kind) {
            case 'unusedImport': {
                const out = [this.action(file, 'Remove unused import', [deleteLines(d.range.start.line, d.range.start.line)], d, true)];
                const all = unusedImportDiagnostics(file);
                if (all.length > 1) {
                    out.push(this.action(file, 'Remove all unused imports', all.map(x => deleteLines(x.range.start.line, x.range.start.line)), d));
                }
                return out;
            }
            case 'missingToken':
                return [this.action(file, `Insert '${data.token}'`, [TextEdit.insert(d.range.end, data.token)], d, true)];
            case 'missingMethods':
                return this.creator.implementMissing(file, d);
            case 'unknownField': {
                const owner = this.index.byQualifiedName(data.owner) ?? this.index.resolveType(data.owner, file.decls, typeAt(file.decls, offset));
                if (!owner) return [];
                const names = this.index.membersOf(owner).filter(x => x.member.kind === 'field' || x.member.kind === 'enumConstant').map(x => x.member.name);
                const out = similar(data.name, names).map(n => this.action(file, `Change to '${n}'`, replace(n), d));
                if (out.length) out[0].isPreferred = true;
                out.push(...this.creator.createFieldIn(file, d, data.name, owner));
                return out;
            }
            case 'unusedDeclaration': {
                // Recompute: the published span may be older than the text.
                const now = this.lint.diagnostics(file).find(x => x.code === 'unused-declaration'
                    && x.range.start.line === d.range.start.line && x.range.start.character === d.range.start.character);
                const cur = now?.data as LintData | undefined;
                if (cur?.kind !== 'unusedDeclaration' || !cur.remove) return [];
                const noun = { field: 'field', method: 'method', local: 'variable', parameter: 'parameter' }[cur.what];
                return [this.action(file, `Remove ${noun} '${cur.name}'`, [removeEdit(file, cur.remove)], d, true)];
            }
            case 'unresolvedClass': {
                const out: CodeAction[] = [];
                const simple = data.name.split('.').pop()!;
                const at = importInsertPosition(file);
                const have = new Set(file.decls.imports.map(i => i.name));
                for (const t of this.index.visibleTypes(file)) {
                    if (t.decl.name !== simple || t.decl.outer || have.has(t.decl.qualifiedName)) continue;
                    if (t.file.uri === file.uri) continue;
                    out.push(this.action(file, `Import '${t.decl.qualifiedName}'`,
                        [TextEdit.insert(at.pos, `${at.prefix}import ${t.decl.qualifiedName};${at.suffix}`)], d, out.length === 0));
                }
                const names = [...this.index.visibleTypes(file).filter(t => !t.decl.outer).map(t => t.decl.name), ...allTypes(file.decls).map(t => t.name)];
                for (const n of similar(simple, names)) out.push(this.action(file, `Change to '${n}'`, replace(n), d));
                out.push(...this.creator.createType(file, d, data.name));
                return out;
            }
            case 'unresolvedMethod': {
                const out: CodeAction[] = [];
                let names: string[] = [];
                if (data.owner) {
                    const owner = this.index.resolveType(data.owner, file.decls, typeAt(file.decls, offset));
                    if (owner) names = this.index.membersOf(owner).filter(m => m.member.kind === 'method').map(m => m.member.name);
                } else {
                    for (let t = typeAt(file.decls, offset); t; t = t.outer) {
                        names.push(...this.index.membersOf(this.resolver.entryForDecl(file, t)).filter(m => m.member.kind === 'method').map(m => m.member.name));
                    }
                    // A static method of that name elsewhere: import it.
                    const at = importInsertPosition(file);
                    const seen = new Set<string>();
                    for (const t of this.index.visibleTypes(file)) {
                        if (t.file.uri === file.uri) continue;
                        for (const m of t.decl.members) {
                            if (m.kind !== 'method' || m.name !== data.name || !m.isStatic || m.modifiers.includes('private')) continue;
                            const q = `${t.decl.qualifiedName}.${m.name}`;
                            if (seen.has(q)) continue;
                            seen.add(q);
                            out.push(this.action(file, `Add static import '${q}'`, [TextEdit.insert(at.pos, `${at.prefix}import static ${q};${at.suffix}`)], d));
                        }
                    }
                }
                for (const n of similar(data.name, names)) out.unshift(this.action(file, `Change to '${n}'`, replace(n), d));
                if (out.length) out[0].isPreferred = true;
                out.push(...this.creator.createMethod(file, d, data.name, data.owner));
                return out;
            }
            case 'unresolvedVariable': {
                const names = this.resolver.locals(file, offset).map(l => l.name);
                const here = memberAt(file.decls, offset);
                for (let t = typeAt(file.decls, offset); t; t = t.outer) {
                    for (const m of this.index.membersOf(this.resolver.entryForDecl(file, t))) {
                        if (m.member.kind !== 'field' && m.member.kind !== 'enumConstant') continue;
                        if (here?.member.isStatic && !m.member.isStatic && t === here.type) continue;
                        names.push(m.member.name);
                    }
                }
                const out = similar(data.name, names).map(n => this.action(file, `Change to '${n}'`, replace(n), d));
                if (out.length) out[0].isPreferred = true;
                out.push(...this.creator.createVariable(file, d, data.name));
                return out;
            }
        }
    }
}
