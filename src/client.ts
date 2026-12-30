// Starts the SuperJ language server and wraps the SuperJ-specific requests the rest of the
// extension (run, debug, tests, Build.sj sync) makes of it.

import * as vscode from 'vscode';
import { LanguageClient, LanguageClientOptions, ServerOptions, TransportKind } from 'vscode-languageclient/node';
import {
    AllocationsParams, AllocationsRequest, AllocationsResult, CheckParams, CheckRequest, CheckResult, ExplainCodeParams, ExplainCodeRequest, FindSourceFileParams, FindSourceFileRequest, FindSourceFileResult,
    FindTypeParams, FindTypeRequest, FindTypeResult, IndexChangedNotification, ServerSettings, SyncBuildParams, SyncBuildRequest,
    SyncBuildResult, ToolchainMissingNotification, ToolchainMissingParams, UnitSuite, UnitSuitesRequest,
} from './common/protocol';
import { output } from './toolchain';

function currentSettings(): ServerSettings {
    const c = vscode.workspace.getConfiguration('superj');
    return {
        sjHome: c.get<string>('sjHome', ''),
        superjPath: c.get<string>('superjPath', ''),
        checkOnSave: c.get<boolean>('checkOnSave', true),
        checkOnType: c.get<boolean>('checkOnType', true),
        checkOnTypeDelay: c.get<number>('checkOnTypeDelay', 500),
        checkArgs: c.get<string[]>('checkArgs', []),
        memoryWarnings: c.get<boolean>('memoryWarnings', false),
        uriScheme: vscode.env.uriScheme,
        inlayHints: { parameterNames: c.get<'none' | 'literals' | 'all'>('inlayHints.parameterNames', 'literals') },
        codeLens: { references: c.get<boolean>('codeLens.references', true) },
    };
}

export class SuperJServer implements vscode.Disposable {
    private readonly client: LanguageClient;
    private readonly indexChanged = new vscode.EventEmitter<void>();
    /** The server's symbol index changed (files added, edited, synced). */
    readonly onDidChangeIndex = this.indexChanged.event;
    /** Settles once the server is up. */
    readonly started: Promise<void>;

    constructor(ctx: vscode.ExtensionContext) {
        const module = ctx.asAbsolutePath('out/server.js');
        const serverOptions: ServerOptions = {
            run: { module, transport: TransportKind.ipc },
            debug: { module, transport: TransportKind.ipc, options: { execArgv: ['--nolazy', '--inspect=6009'] } },
        };
        const clientOptions: LanguageClientOptions = {
            documentSelector: [{ scheme: 'file', language: 'superj' }, { scheme: 'untitled', language: 'superj' }],
            outputChannel: output,
            initializationOptions: currentSettings(),
        };
        this.client = new LanguageClient('superj', 'SuperJ Language Server', serverOptions, clientOptions);
        this.started = this.client.start().then(() => {
            this.client.onNotification(IndexChangedNotification, () => this.indexChanged.fire());
            this.client.onNotification(ToolchainMissingNotification, (p: ToolchainMissingParams) => {
                void vscode.window.showWarningMessage('SuperJ: cannot find the SuperJ toolchain (SJ_HOME).', 'Open Settings', 'Details')
                    .then(c => {
                        if (c === 'Open Settings') void vscode.commands.executeCommand('workbench.action.openSettings', 'superj.sjHome');
                        if (c === 'Details') { output.appendLine(p.message); output.show(); }
                    });
            });
        });
    }

    dispose() {
        this.indexChanged.dispose();
        void this.client.stop();
    }

    private async request<P, R>(method: string, params: P): Promise<R> {
        await this.started;
        return this.client.sendRequest<R>(method, params);
    }

    syncBuild(root: string) { return this.request<SyncBuildParams, SyncBuildResult>(SyncBuildRequest, { root }); }

    check(uri: vscode.Uri) { return this.request<CheckParams, CheckResult>(CheckRequest, { uri: uri.toString() }); }

    allocations(uri: vscode.Uri, show?: boolean) { return this.request<AllocationsParams, AllocationsResult>(AllocationsRequest, { uri: uri.toString(), show }); }

    explainCode(code: string) { return this.request<ExplainCodeParams, string | null>(ExplainCodeRequest, { code }); }

    unitSuites() { return this.request<object, UnitSuite[]>(UnitSuitesRequest, {}); }

    async findType(qualifiedName: string): Promise<{ uri: vscode.Uri; origin: string } | undefined> {
        const r = await this.request<FindTypeParams, FindTypeResult>(FindTypeRequest, { qualifiedName });
        return r ? { uri: vscode.Uri.parse(r.uri), origin: r.origin } : undefined;
    }

    async findSourceFile(name: string): Promise<vscode.Uri | undefined> {
        const r = await this.request<FindSourceFileParams, FindSourceFileResult>(FindSourceFileRequest, { name });
        return r ? vscode.Uri.parse(r) : undefined;
    }
}
