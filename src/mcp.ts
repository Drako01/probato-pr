// MCP server of Probato PR: the same local review as the CLI, offered as tools to Lola (ArmotuSitio IDE) and any MCP client.
import { defineServer, defineTool, serveStdio, ToolError, type ObjectSchema, type ServerDefinition, type ToolContext } from '@armotusitio/mcp-kit';
import { createRequire } from 'node:module';
import manifest from '../package.json';
import type { runCli as RunCli } from './cli';

/**
 * The review engine is the CLI bundle the extension already ships (dist/cli.cjs), loaded on first use: one engine for the
 * panel, the terminal and MCP, and the server bundle stays small.
 */
function loadCli(): { runCli: typeof RunCli } {
  return createRequire(import.meta.url)('./cli.cjs') as { runCli: typeof RunCli };
}

const SCOPES = ['working', 'staged', 'branch', 'commit'] as const;
type Scope = (typeof SCOPES)[number];
interface ScopeInput { scope?: Scope; base?: string; ref?: string; maxFindings?: number }

const REF = { type: 'string', minLength: 1, maxLength: 200, pattern: '^[^\\s-][^\\s]*$' };
const scopeProperties = {
  scope: { type: 'string', enum: SCOPES, description: 'What to review: working tree (default), staged changes, a branch against `base`, or one commit (`ref`, default HEAD).' },
  base: { ...REF, description: 'Base branch, required for the branch scope.' },
  ref: { ...REF, description: 'Commit for the commit scope.' },
};
const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

/** CLI arguments for a review scope; the CLI itself validates the combination. */
function scopeArgs(context: ToolContext, input: ScopeInput): string[] {
  const scope = input.scope ?? 'working';
  return ['--root', context.root, '--scope', scope, ...(input.base ? ['--base', input.base] : []), ...(input.ref ? ['--ref', input.ref] : []), '--locale', context.locale.startsWith('es') ? 'es' : 'en'];
}

/** Runs the CLI in-process and returns its standard output; a configuration or execution error becomes a stable tool error. */
async function cli(args: string[]): Promise<string> {
  let stdout = '', stderr = '';
  const { runCli } = loadCli();
  const code = await runCli(args, { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } });
  if (code === 2) { throw new ToolError('EXT_PROBATO_REVIEW_FAILED', stderr.trim().split('\n').slice(-3).join(' ') || 'The review could not run.'); }
  return stdout;
}

interface Finding { id: string; ruleId: string; severity: string; verification: string; title: string; location?: { file?: string; startLine?: number }; suggestedFix?: string }
interface Review { risk: { level: string; reasons: string[]; limitations: string[]; counts: Record<string, unknown> }; findings: Finding[]; changedFiles: unknown[]; checks?: Array<{ id?: string; status?: string }> }

/** The part of a review report a model needs: risk, counts and the most severe findings. */
function summarize(review: Review, maxFindings: number) {
  const findings = review.findings.slice(0, maxFindings).map((finding) => ({
    id: finding.id, rule: finding.ruleId, severity: finding.severity, verification: finding.verification, title: finding.title,
    file: finding.location?.file ?? '', line: finding.location?.startLine ?? 0, ...(finding.suggestedFix ? { fix: finding.suggestedFix.slice(0, 500) } : {}),
  }));
  const data = { risk: review.risk.level, reasons: review.risk.reasons, limitations: review.risk.limitations, changedFiles: review.changedFiles.length, totalFindings: review.findings.length, findings, checks: (review.checks ?? []).map((check) => ({ id: check.id ?? '', status: check.status ?? '' })) };
  const summary = [`Risk ${review.risk.level}: ${review.findings.length} finding(s) in ${review.changedFiles.length} changed file(s).`, ...findings.slice(0, 10).map((finding) => `- [${finding.severity}/${finding.verification}] ${finding.title} (${finding.file}:${finding.line})`)].join('\n');
  return { summary, data };
}

const reviewOutput: ObjectSchema = {
  type: 'object', additionalProperties: false,
  required: ['risk', 'reasons', 'limitations', 'changedFiles', 'totalFindings', 'findings', 'checks'],
  properties: {
    risk: { type: 'string' }, reasons: { type: 'array', items: { type: 'string' } }, limitations: { type: 'array', items: { type: 'string' } },
    changedFiles: { type: 'integer' }, totalFindings: { type: 'integer' },
    findings: { type: 'array', items: { type: 'object' } }, checks: { type: 'array', items: { type: 'object' } },
  },
};

const server = defineServer({
  name: 'probato',
  version: manifest.version,
  // Widened until @armotusitio/mcp-kit 0.1.2, which types tool outputs for TypeScript 6 (exactOptionalPropertyTypes).
  tools: [
    defineTool<ScopeInput, Record<string, unknown>>({
      name: 'probato_review_changes',
      description: 'Reviews local Git changes (working tree, staged, branch or commit) offline and returns the risk level and the most severe findings with file and line.',
      annotations: readOnly,
      inputSchema: { type: 'object', additionalProperties: false, properties: { ...scopeProperties, maxFindings: { type: 'integer', minimum: 1, maximum: 100, description: 'Most severe findings to return (default 30).' } } },
      outputSchema: reviewOutput,
      timeoutMs: 10 * 60_000,
      run: async (input, context) => summarize(JSON.parse(await cli([...scopeArgs(context, input), '--format', 'json', '--fail-on', 'none'])) as Review, input.maxFindings ?? 30),
    }),
    defineTool<ScopeInput, Record<string, unknown>>({
      name: 'probato_list_checks',
      description: 'Lists the project checks (tests, lint, build) Probato PR detects for the changes, with the recommended ones, without running anything.',
      annotations: readOnly,
      inputSchema: { type: 'object', additionalProperties: false, properties: scopeProperties },
      timeoutMs: 5 * 60_000,
      run: async (input, context) => {
        const checks = JSON.parse(await cli([...scopeArgs(context, input), '--list-checks'])) as Array<{ id: string; command: { executable: string; args: string[] }; recommendation?: { confidence?: string } }>;
        return { summary: checks.length ? checks.map((check) => `- ${check.id}: ${[check.command.executable, ...check.command.args].join(' ')}${check.recommendation?.confidence ? ` (recommended, ${check.recommendation.confidence} confidence)` : ''}`).join('\n') : 'No project checks detected.', data: { checks } };
      },
    }),
    defineTool<ScopeInput & { checks: string[] }, Record<string, unknown>>({
      name: 'probato_verify_changes',
      description: 'Reviews the changes and runs the chosen project checks (ids from probato_list_checks) to confirm or discard findings; returns the verified review.',
      // Runs the project's own commands: it can write build output, so it is not read-only.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      inputSchema: {
        type: 'object', additionalProperties: false, required: ['checks'],
        properties: { ...scopeProperties, checks: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 120, pattern: '^[^,\\s]+$' }, description: 'Check ids to run.' } },
      },
      outputSchema: reviewOutput,
      timeoutMs: 30 * 60_000,
      run: async (input, context) => summarize(JSON.parse(await cli([...scopeArgs(context, input), '--format', 'json', '--fail-on', 'none', '--verify', input.checks.join(',')])) as Review, 30),
    }),
  ] as unknown as ServerDefinition['tools'],
});

export default server;

if (process.argv[2] === 'mcp') { void serveStdio(server); }
