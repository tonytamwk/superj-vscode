// New SuperJ Class / Interface / Enum (SuperJCreateClassAction + its file templates).

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { findBuildRoot } from './toolchain';

const KINDS = [
    { label: 'Class', kw: 'class', icon: '$(symbol-class)' },
    { label: 'Interface', kw: 'interface', icon: '$(symbol-interface)' },
    { label: 'Enum', kw: 'enum', icon: '$(symbol-enum)' },
    { label: 'Struct', kw: 'struct', icon: '$(symbol-struct)' },
    { label: 'Unit test suite', kw: 'test', icon: '$(beaker)' },
];

/** Package for a directory: its path below the nearest `src/` (or `test/`), else from a sibling file. */
export function packageForDir(dir: string): string {
    const root = findBuildRoot(dir);
    for (const base of root ? [path.join(root, 'src'), path.join(root, 'test')] : []) {
        if (dir === base) return '';
        if (dir.startsWith(base + path.sep)) return path.relative(base, dir).split(path.sep).join('.');
    }
    const parts = dir.split(path.sep);
    const i = Math.max(parts.lastIndexOf('src'), parts.lastIndexOf('test'));
    if (i >= 0) return parts.slice(i + 1).join('.');
    try {
        for (const f of fs.readdirSync(dir)) {
            if (!f.endsWith('.sj') || f === 'Build.sj') continue;
            const m = /^\s*package\s+([\w.]+)\s*;/m.exec(fs.readFileSync(path.join(dir, f), 'utf8'));
            if (m) return m[1];
        }
    } catch { /* ignore */ }
    return '';
}

export async function newSuperJFile(target?: vscode.Uri) {
    let dir = target?.fsPath;
    if (!dir) {
        const active = vscode.window.activeTextEditor?.document.uri;
        if (active?.scheme === 'file') dir = path.dirname(active.fsPath);
        else dir = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    }
    if (!dir) { void vscode.window.showErrorMessage('Open a folder first.'); return; }
    try { if (fs.statSync(dir).isFile()) dir = path.dirname(dir); } catch { /* new dir */ }

    const kind = await vscode.window.showQuickPick(KINDS.map(k => ({ label: `${k.icon} ${k.label}`, k })), { placeHolder: 'New SuperJ File' });
    if (!kind) return;
    const name = await vscode.window.showInputBox({
        prompt: `Name of the new ${kind.k.label.toLowerCase()}`,
        placeHolder: kind.k.kw === 'test' ? 'ThingTest' : 'Name',
        validateInput: v => /^[A-Za-z_$][\w$]*$/.test(v.trim()) ? undefined : 'Enter a valid identifier',
    });
    if (!name) return;
    const cls = name.trim();
    const pkg = packageForDir(dir);
    const header = pkg ? `package ${pkg};\n\n` : '';
    let body: string;
    switch (kind.k.kw) {
        case 'test':
            body = `// UNIT\n${header}import sj.test.Asserts;\n\nclass ${cls} {\n    @Test\n    static void works() {\n        Asserts.assertTrue("works", true);\n    }\n}\n`;
            break;
        case 'struct':
            body = `${header}struct ${cls} {\n}\n`;
            break;
        default:
            body = `${header}${kind.k.kw === 'class' ? 'public ' : 'public '}${kind.k.kw} ${cls} {\n}\n`;
    }
    const file = path.join(dir, `${cls}.sj`);
    if (fs.existsSync(file)) { void vscode.window.showErrorMessage(`${cls}.sj already exists.`); return; }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, body);
    const doc = await vscode.workspace.openTextDocument(file);
    const ed = await vscode.window.showTextDocument(doc);
    const line = body.split('\n').findIndex(l => l.includes('{')) + 1;
    const pos = new vscode.Position(Math.max(0, line), 0);
    ed.selection = new vscode.Selection(pos, pos);
}
