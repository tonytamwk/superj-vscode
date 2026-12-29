// Explanations of diagnostic codes, from the SuperJ manual. A diagnostic's code links to
// `<scheme>://tonytamwk.superj/explain?code=W_X` (set by the server); this opens the manual's
// entry for it in a Markdown preview. "SuperJ: Explain Diagnostic Code" does the same.

import * as vscode from 'vscode';
import { SuperJServer } from './client';
import { EXPLAIN_PATH } from './common/protocol';

const SCHEME = 'superj-manual';

export function registerExplain(ctx: vscode.ExtensionContext, server: SuperJServer) {
    const codeOf = (uri: vscode.Uri) => uri.path.replace(/^\//, '').replace(/\.md$/, '');
    const show = async (code: string) => {
        const uri = vscode.Uri.from({ scheme: SCHEME, path: `/${code}.md` });
        await vscode.commands.executeCommand('markdown.showPreview', uri);
    };
    ctx.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
            provideTextDocumentContent: async uri => {
                const code = codeOf(uri);
                return (await server.explainCode(code)) ?? `## ${code}\n\nThe SuperJ manual (\`$SJ_HOME/manual/diagnostics.md\`) has no entry for this code.\n`;
            },
        }),
        vscode.commands.registerCommand('superj.explainCode', async (code?: string) => {
            code ??= await vscode.window.showInputBox({ prompt: 'SuperJ diagnostic code', placeHolder: 'W_STRING_CONCAT_LOOP' });
            if (code?.trim()) await show(code.trim().toUpperCase());
        }),
        vscode.window.registerUriHandler({
            handleUri: uri => {
                const code = new URLSearchParams(uri.query).get('code');
                if (uri.path === EXPLAIN_PATH && code && /^[EW]_[A-Z0-9_]+$/.test(code)) void show(code);
            },
        }),
    );
}
