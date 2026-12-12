// Bundles the extension (client) and the language server into out/, so the packaged .vsix
// needs no node_modules. `--watch` rebuilds on change; `--production` minifies.
import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');

const common = {
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    sourcemap: !production,
    minify: production,
    logLevel: 'info',
};

const builds = [
    { ...common, entryPoints: ['src/extension.ts'], outfile: 'out/extension.js', external: ['vscode'] },
    { ...common, entryPoints: ['src/server/server.ts'], outfile: 'out/server.js' },
];

if (watch) {
    for (const b of builds) await (await esbuild.context(b)).watch();
} else {
    await Promise.all(builds.map(b => esbuild.build(b)));
}
