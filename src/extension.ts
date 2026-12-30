import * as vscode from 'vscode';
import * as path from 'path';
import { SuperJServer } from './client';
import { registerExplain } from './explain';
import { registerManifestSupport } from './manifest';
import { newSuperJFile } from './newFile';
import {
    DebugAdapterFactory, DebugConfigProvider, debugFile, runFile, SourceLinkProvider, TaskProvider, TestSupport,
} from './run';
import { output, resolveToolchain, setWorkspaceFolders, sjHomeFailureMessage } from './toolchain';

/** Commands are invoked with a Uri from menus, and with a URI string from the server's CodeLens. */
function toUri(u: vscode.Uri | string | undefined): vscode.Uri | undefined {
    return typeof u === 'string' ? vscode.Uri.parse(u) : u;
}

export async function activate(ctx: vscode.ExtensionContext) {
    // Completion, navigation, hover, rename, outline, CodeLens and diagnostics come from the
    // SuperJ language server (src/server); this side handles run, debug, tests and tasks.
    const updateFolders = () => setWorkspaceFolders((vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath));
    updateFolders();
    ctx.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(updateFolders));

    const server = new SuperJServer(ctx);
    ctx.subscriptions.push(server, output);

    registerManifestSupport(ctx, server);
    registerExplain(ctx, server);

    const debugProvider = new DebugConfigProvider(ctx, server);
    ctx.subscriptions.push(
        new TestSupport(server),
        // Initial: resolves, and for a new launch.json adds only the Build.sj entry-point configs:
        // VS Code appends these to package.json's initialConfigurations, which already holds
        // "Debug SuperJ file", so that one must not be provided again here.
        vscode.debug.registerDebugConfigurationProvider('superj', {
            provideDebugConfigurations: f => debugProvider.projectConfigurations(f),
            resolveDebugConfiguration: (f, c) => debugProvider.resolveDebugConfiguration(f, c),
            resolveDebugConfigurationWithSubstitutedVariables: (f, c, t) =>
                debugProvider.resolveDebugConfigurationWithSubstitutedVariables(f, c, t),
        }),
        // Dynamic: only lists configs for the F5 picker. It must not resolve too: VS Code runs every
        // provider's resolve* in turn, and a second resolve would see the built binary as `program`
        // (not a .sj file) and cancel the session.
        vscode.debug.registerDebugConfigurationProvider('superj', {
            provideDebugConfigurations: f => debugProvider.provideDebugConfigurations(f),
        }, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
        vscode.debug.registerDebugAdapterDescriptorFactory('superj', new DebugAdapterFactory()),
        vscode.window.registerTerminalLinkProvider(new SourceLinkProvider(server)),
        vscode.tasks.registerTaskProvider('superj', new TaskProvider()),

        vscode.commands.registerCommand('superj.run', (uri?: vscode.Uri | string, main?: string) => runFile(toUri(uri), main)),
        vscode.commands.registerCommand('superj.debug', (uri?: vscode.Uri | string, main?: string) => debugFile(toUri(uri), main)),
        vscode.commands.registerCommand('superj.toggleAllocations', async (uri?: vscode.Uri) => {
            const doc = uri ? undefined : vscode.window.activeTextEditor?.document;
            const target = uri ?? (doc?.languageId === 'superj' ? doc.uri : undefined);
            if (!target) { void vscode.window.showWarningMessage('Open a .sj file to see where its allocations go.'); return; }
            // The report reads the files on disk.
            if (doc?.isDirty) await doc.save();
            const r = await server.allocations(target);
            if (r.error) void vscode.window.showWarningMessage(`SuperJ: ${r.error}`);
            else if (r.shown) vscode.window.setStatusBarMessage(`SuperJ: ${r.allocations} allocation(s), ${r.carveOuts} carve-out(s) in ${path.basename(target.fsPath)}`, 5000);
            else vscode.window.setStatusBarMessage('SuperJ: allocation hints off', 3000);
        }),
        vscode.commands.registerCommand('superj.check', async () => {
            const doc = vscode.window.activeTextEditor?.document;
            let uri = doc?.languageId === 'superj' ? doc.uri : undefined;
            if (!uri) {
                const builds = await vscode.workspace.findFiles('**/Build.sj', '**/target/**', 1);
                uri = builds[0];
            }
            if (!uri) { void vscode.window.showWarningMessage('Open a .sj file or a folder with Build.sj to check.'); return; }
            if (doc?.isDirty) await doc.save();
            const r = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'superj check…' },
                () => server.check(uri!));
            if (r.status === 'noToolchain') {
                void vscode.window.showWarningMessage('SuperJ: cannot find the SuperJ toolchain (SJ_HOME).', 'Open Settings', 'Details')
                    .then(c => {
                        if (c === 'Open Settings') void vscode.commands.executeCommand('workbench.action.openSettings', 'superj.sjHome');
                        if (c === 'Details') { output.appendLine(sjHomeFailureMessage(resolveToolchain())); output.show(); }
                    });
            } else if (r.status === 'failed') {
                void vscode.window.showErrorMessage(`superj check failed (exit ${r.exitCode}). See the SuperJ output.`, 'Show Output')
                    .then(c => { if (c) output.show(); });
            } else if (r.status === 'ok') {
                void vscode.window.setStatusBarMessage(`superj check: ${r.errors} error(s), ${r.warnings} warning(s)`, 5000);
            }
        }),
        vscode.commands.registerCommand('superj.newFile', (uri?: vscode.Uri) => newSuperJFile(uri)),
        vscode.commands.registerCommand('superj.showOutput', () => output.show()),
        // Reference-count lenses: the server sends plain LSP JSON, the peek view wants vscode types.
        vscode.commands.registerCommand('superj.showReferences', (uri: string, pos: { line: number; character: number }, locs: { uri: string; range: { start: { line: number; character: number }; end: { line: number; character: number } } }[]) => {
            const p = (x: { line: number; character: number }) => new vscode.Position(x.line, x.character);
            return vscode.commands.executeCommand('editor.action.showReferences', vscode.Uri.parse(uri), p(pos),
                locs.map(l => new vscode.Location(vscode.Uri.parse(l.uri), new vscode.Range(p(l.range.start), p(l.range.end)))));
        }),
    );

    await server.started.catch(e => output.appendLine(`[client] the SuperJ language server did not start: ${e}`));
}

export function deactivate() { /* disposables handle cleanup */ }
