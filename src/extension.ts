import * as vscode from 'vscode';
import { Checker, registerAnnotator } from './diagnostics';
import { SymbolIndex } from './index';
import { registerLanguageFeatures, SELECTOR } from './language';
import { registerManifestSupport } from './manifest';
import { newSuperJFile } from './newFile';
import {
    DebugAdapterFactory, DebugConfigProvider, debugFile, MainCodeLens, runFile, SourceLinkProvider, TaskProvider, TestSupport,
} from './run';
import { output } from './toolchain';

export async function activate(ctx: vscode.ExtensionContext) {
    const index = new SymbolIndex();
    const checker = new Checker();
    ctx.subscriptions.push(index, checker, output);

    registerLanguageFeatures(ctx, index);
    registerAnnotator(ctx);
    registerManifestSupport(ctx, index);

    const debugProvider = new DebugConfigProvider(ctx, index);
    ctx.subscriptions.push(
        new TestSupport(index),
        vscode.languages.registerCodeLensProvider(SELECTOR, new MainCodeLens(index)),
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
        vscode.window.registerTerminalLinkProvider(new SourceLinkProvider(index)),
        vscode.tasks.registerTaskProvider('superj', new TaskProvider()),

        vscode.commands.registerCommand('superj.run', (uri?: vscode.Uri, main?: string) => runFile(uri, index, main)),
        vscode.commands.registerCommand('superj.debug', (uri?: vscode.Uri, main?: string) => debugFile(uri, index, main)),
        vscode.commands.registerCommand('superj.check', async () => {
            const doc = vscode.window.activeTextEditor?.document;
            let uri = doc?.languageId === 'superj' ? doc.uri : undefined;
            if (!uri) {
                const builds = await vscode.workspace.findFiles('**/Build.sj', '**/target/**', 1);
                uri = builds[0];
            }
            if (!uri) { void vscode.window.showWarningMessage('Open a .sj file or a folder with Build.sj to check.'); return; }
            if (doc?.isDirty) await doc.save();
            await checker.check(uri, true);
        }),
        vscode.commands.registerCommand('superj.newFile', (uri?: vscode.Uri) => newSuperJFile(uri)),
        vscode.commands.registerCommand('superj.showOutput', () => output.show()),
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('superj.sjHome') || e.affectsConfiguration('superj.superjPath')) void index.rebuild();
        }),
    );

    await index.rebuild();
}

export function deactivate() { /* disposables handle cleanup */ }
