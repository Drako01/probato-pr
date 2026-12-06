// Bundles the extension (CommonJS for the extension host) and the Review Summary webview script (browser IIFE).
import { writeFileSync } from 'node:fs';
import * as esbuild from 'esbuild';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

const shared = { bundle: true, sourcemap: !production, minify: production, logLevel: 'info' };

const extension = await esbuild.context({
  ...shared,
  entryPoints: ['src/extension.ts'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  plugins: [{ name: 'optional-mutation-runtime', setup(build) { build.onResolve({ filter: /mutation-runtime\.js$/ }, () => ({ path: './mutation-runtime.js', external: true })); } }],
  legalComments: 'linked',
  metafile: true,
});

// Separate CommonJS bundle is loaded on the first review, not at extension activation.
const analyzers = await esbuild.context({
  ...shared, entryPoints: ['src/analyzer-worker.ts'], format: 'cjs', platform: 'node', target: 'node20',
  outfile: 'dist/analyzer-worker.js', legalComments: 'linked', metafile: true,
});

const mutation = await esbuild.context({
  ...shared, entryPoints: ['src/mutation-runtime.ts'], format: 'cjs', platform: 'node', target: 'node20',
  outfile: 'dist/mutation-runtime.js', legalComments: 'linked', metafile: true,
});

// The webview imports protocol types only, so it bundles no third-party code.
const webview = await esbuild.context({
  ...shared,
  entryPoints: ['src/webview/summary.ts'],
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  outfile: 'dist/webview/summary.js',
});

const cli = await esbuild.context({
  ...shared,
  entryPoints: ['src/cli-main.ts'],
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: 'dist/cli.cjs',
  legalComments: 'linked',
});

// MCP server for Lola (ArmotuSitio IDE) and other MCP clients: ESM, so its default export is the server definition.
const mcp = await esbuild.context({
  ...shared,
  entryPoints: ['src/mcp.ts'],
  format: 'esm',
  platform: 'node',
  target: 'node20',
  outfile: 'dist/mcp.mjs',
  legalComments: 'linked',
  banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" },
});

if (watch) {
  await Promise.all([extension.watch(), analyzers.watch(), mutation.watch(), webview.watch(), cli.watch(), mcp.watch()]);
} else {
  const [result, analyzerResult, mutationResult] = await Promise.all([extension.rebuild(), analyzers.rebuild(), mutation.rebuild(), webview.rebuild(), cli.rebuild(), mcp.rebuild()]);
  // The metafile lists every bundled input; scripts/third-party-notices.mjs derives license notices from it.
  writeFileSync('dist/metafile.json', JSON.stringify({ ...result.metafile, inputs: { ...result.metafile.inputs, ...analyzerResult.metafile.inputs, ...mutationResult.metafile.inputs }, outputs: { ...result.metafile.outputs, ...analyzerResult.metafile.outputs, ...mutationResult.metafile.outputs } }));
  await Promise.all([extension.dispose(), analyzers.dispose(), mutation.dispose(), webview.dispose(), cli.dispose(), mcp.dispose()]);
}
