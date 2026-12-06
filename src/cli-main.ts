#!/usr/bin/env node
import { runCli } from './cli';

// The MCP server (dist/mcp.mjs) loads this bundle for `runCli`; only a direct run executes the CLI.
export { runCli };
if (require.main === module) { void runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; }); }
