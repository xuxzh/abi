import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runMockAiEval, runRealAiEval } from './ai-eval-runner.js';
import { formatEvalReportMarkdown } from './report-formatter.js';

function parseArgs(argv: readonly string[]): {
  mode: 'mock' | 'real';
  json: boolean;
  outputPath: string | null;
} {
  let mode: 'mock' | 'real' = 'mock';
  let json = false;
  let outputPath: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--mode=real' || (arg === '--mode' && argv[i + 1] === 'real')) {
      mode = 'real';
      if (arg === '--mode') i += 1;
    } else if (arg === '--mode=mock' || (arg === '--mode' && argv[i + 1] === 'mock')) {
      mode = 'mock';
      if (arg === '--mode') i += 1;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--output' && argv[i + 1]) {
      outputPath = argv[i + 1]!;
      i += 1;
    } else if (arg.startsWith('--output=')) {
      outputPath = arg.slice('--output='.length) || null;
    }
  }

  return { mode, json, outputPath };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const report =
    args.mode === 'real' ? await runRealAiEval(process.env) : await runMockAiEval();

  if (args.outputPath) {
    mkdirSync(dirname(args.outputPath), { recursive: true });
    writeFileSync(args.outputPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  const output = args.json ? JSON.stringify(report, null, 2) : formatEvalReportMarkdown(report);
  process.stdout.write(`${output}\n`);

  if (args.mode === 'real') {
    if (
      report.realProviderTier.status === 'refused' ||
      report.realProviderTier.status === 'unverified'
    ) {
      process.exitCode = 2;
      return;
    }
    process.exitCode = report.realProviderTier.status === 'passed' ? 0 : 1;
    return;
  }

  process.exitCode = report.summary.allRequiredPassed ? 0 : 1;
}

await main();
