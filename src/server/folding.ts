// Folding ranges: brace blocks, import runs, block comments, runs of line comments, and
// `// region` … `// endregion` markers. A folding provider replaces VS Code's indentation-based
// folding for the language, so blocks are included, not only what indentation misses.

import { FoldingRange, FoldingRangeKind } from 'vscode-languageserver';
import { FileEntry } from './workspace';

export function foldingRanges(file: FileEntry): FoldingRange[] {
    const text = file.text;
    const line = (off: number) => file.doc.positionAt(off).line;
    const out: FoldingRange[] = [];
    const braces: number[] = [];
    const regions: number[] = [];
    let commentRun: { start: number; end: number } | undefined;
    const flushComments = () => {
        if (commentRun && commentRun.end > commentRun.start) out.push({ startLine: commentRun.start, endLine: commentRun.end, kind: FoldingRangeKind.Comment });
        commentRun = undefined;
    };

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch === '/' && text[i + 1] === '/') {
            const end = text.indexOf('\n', i);
            const body = text.slice(i + 2, end < 0 ? text.length : end).trim();
            const l = line(i);
            const ownLine = /^\s*$/.test(text.slice(text.lastIndexOf('\n', i - 1) + 1, i));
            if (/^#?region\b/i.test(body)) { flushComments(); regions.push(l); }
            else if (/^#?endregion\b/i.test(body)) {
                flushComments();
                const s = regions.pop();
                if (s !== undefined && l > s) out.push({ startLine: s, endLine: l, kind: FoldingRangeKind.Region });
            } else if (ownLine) {
                if (commentRun && commentRun.end === l - 1) commentRun.end = l;
                else { flushComments(); commentRun = { start: l, end: l }; }
            }
            i = end < 0 ? text.length : end - 1;
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            flushComments();
            const end = text.indexOf('*/', i + 2);
            const e = end < 0 ? text.length - 1 : end + 1;
            if (line(e) > line(i)) out.push({ startLine: line(i), endLine: line(e), kind: FoldingRangeKind.Comment });
            i = e;
            continue;
        }
        if (ch === '"' || ch === '\'') {
            // Text blocks ("""…"""), strings and chars: skip, so braces inside do not count.
            if (ch === '"' && text.startsWith('"""', i)) {
                const end = text.indexOf('"""', i + 3);
                i = end < 0 ? text.length : end + 2;
                continue;
            }
            let j = i + 1;
            while (j < text.length && text[j] !== ch && text[j] !== '\n') j += text[j] === '\\' ? 2 : 1;
            i = j;
            continue;
        }
        if (ch === '{') braces.push(i);
        else if (ch === '}') {
            const s = braces.pop();
            // Keep the closing brace's line visible, as VS Code does for its own folding.
            if (s !== undefined && line(i) - 1 > line(s)) out.push({ startLine: line(s), endLine: line(i) - 1 });
        }
        // Code ends a run of comment lines (their text was skipped above).
        if (commentRun && !/\s/.test(ch)) flushComments();
    }
    flushComments();

    // Imports: from the first to the last of a run (blank lines and comments in between allowed).
    const imps = file.decls.imports;
    if (imps.length > 1) {
        let s = line(imps[0].start), e = s;
        for (const imp of imps.slice(1)) {
            const l = line(imp.start);
            const gap = text.split('\n').slice(e + 1, l);
            if (gap.every(g => /^\s*(\/\/.*)?$/.test(g))) e = l;
            else { if (e > s) out.push({ startLine: s, endLine: e, kind: FoldingRangeKind.Imports }); s = e = l; }
        }
        if (e > s) out.push({ startLine: s, endLine: e, kind: FoldingRangeKind.Imports });
    }
    return out;
}
