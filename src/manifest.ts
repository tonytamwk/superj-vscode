// Build.sj sync (SuperJSyncBuildAction) and the re-sync banner (SuperJSyncNotificationProvider).
// Manifest validation and completion live in the language server.

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { SuperJServer } from './client';
import { BUILD_FILE, findBuildRoot, output } from './toolchain';

export function registerManifestSupport(ctx: vscode.ExtensionContext, server: SuperJServer) {
    const sync = async (root: string, quiet = false) => {
        const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: `Syncing ${BUILD_FILE}` },
            () => server.syncBuild(root));
        if (!r.ok) {
            if (r.error) output.appendLine(`[sync] ${r.error}`);
            if (!quiet) {
                void vscode.window.showErrorMessage('SuperJ: Sync Build.sj failed. See the SuperJ output for details.', 'Show Output')
                    .then(c => { if (c) output.show(); });
            }
        }
        return r.ok;
    };

    // Re-sync banner: Build.sj changed since the last sync.
    const synced = new Map<string, string>();
    let prompting = false;
    const maybePrompt = async (uri: vscode.Uri) => {
        const root = path.dirname(uri.fsPath);
        let text = '';
        try { text = fs.readFileSync(uri.fsPath, 'utf8'); } catch { return; }
        if (synced.get(root) === text || prompting) return;
        if (!synced.has(root)) { synced.set(root, text); return; }
        prompting = true;
        const c = await vscode.window.showInformationMessage(`${BUILD_FILE} has changed since the last sync.`, `Sync ${BUILD_FILE}`, 'Dismiss');
        prompting = false;
        synced.set(root, text);
        if (c === `Sync ${BUILD_FILE}`) await sync(root);
    };

    const watcher = vscode.workspace.createFileSystemWatcher(`**/${BUILD_FILE}`);
    ctx.subscriptions.push(
        watcher,
        watcher.onDidChange(maybePrompt),
        watcher.onDidCreate(maybePrompt),
        vscode.commands.registerCommand('superj.syncBuild', async () => {
            const active = vscode.window.activeTextEditor?.document.uri.fsPath;
            let root = active ? findBuildRoot(active) : undefined;
            if (!root) {
                const builds = await vscode.workspace.findFiles(`**/${BUILD_FILE}`, '**/target/**', 50);
                if (!builds.length) { void vscode.window.showWarningMessage(`No ${BUILD_FILE} found in this project or any parent directory.`); return; }
                if (builds.length === 1) root = path.dirname(builds[0].fsPath);
                else {
                    const pick = await vscode.window.showQuickPick(builds.map(b => ({ label: vscode.workspace.asRelativePath(b), root: path.dirname(b.fsPath) })), { placeHolder: `Which ${BUILD_FILE}?` });
                    root = pick?.root;
                }
            }
            if (!root) return;
            const ok = await sync(root);
            try { synced.set(root, fs.readFileSync(path.join(root, BUILD_FILE), 'utf8')); } catch { /* ignore */ }
            if (ok) void vscode.window.setStatusBarMessage(`SuperJ: synced ${BUILD_FILE}`, 4000);
        }),
    );
    // Remember the current contents so only later edits raise the banner.
    void vscode.workspace.findFiles(`**/${BUILD_FILE}`, '**/target/**', 50).then(bs => bs.forEach(b => {
        try { synced.set(path.dirname(b.fsPath), fs.readFileSync(b.fsPath, 'utf8')); } catch { /* ignore */ }
    }));
}
