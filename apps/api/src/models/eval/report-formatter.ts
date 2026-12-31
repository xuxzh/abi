import { redactSensitiveValue } from '../../core/security/redact.js';
import type { AiEvalReport, ProtocolEvalReport } from './ai-eval.types.js';

export function redactEvalReport(report: AiEvalReport): AiEvalReport {
  return redactSensitiveValue(report) as AiEvalReport;
}

function formatProtocolLine(proto: ProtocolEvalReport): string {
  const parts = [
    `- **${proto.protocol}** [\`${proto.evidenceTier}\`]: **${proto.status}**`,
    `reason=${proto.reason}`,
    `model=${proto.targetModel ?? 'n/a'}`,
    `host=${proto.endpointHost ?? 'n/a'}`,
    `requests=${proto.requestsDispatched}${proto.serverRequestsObserved !== null ? `/${proto.serverRequestsObserved}` : ''}`,
    `durationMs=${proto.durationMs}`,
    `cost=${proto.knownCost !== null ? `${proto.knownCost} ${proto.currency ?? ''}${proto.costComplete ? '' : ' (incomplete)'}`.trim() : 'unknown'}`,
  ];
  const lines = [parts.join(' | ')];
  if (proto.capabilities) {
    const c = proto.capabilities;
    lines.push(
      `  - text=${c.text.status} streaming=${c.streaming.status}(deltas=${c.streaming.deltaCount}) tool=${c.toolCalling.status} usage=${c.usage.status} cancel=${c.cancel.status}(local=${c.cancel.localStopped}, upstream=${c.cancel.upstreamStopped})`,
    );
  }
  if (proto.uncoveredItems.length > 0) {
    lines.push(`  - uncovered: ${proto.uncoveredItems.join(', ')}`);
  }
  return lines.join('\n');
}

export function formatEvalReportMarkdown(report: AiEvalReport): string {
  const safe = redactEvalReport(report);
  const lines: string[] = [
    `# ABI AI Evaluation Report (${safe.mode})`,
    `- generatedAt: ${safe.generatedAt}`,
    `- allRequiredPassed: ${safe.summary.allRequiredPassed}`,
  ];

  if (safe.fakeTier) {
    lines.push('', `## Tier: fake (${safe.fakeTier.status})`);
    for (const s of safe.fakeTier.scenarios) {
      lines.push(`- [${s.passed ? 'PASS' : 'FAIL'}] ${s.scenario}: ${s.detail}`);
    }
  }

  if (safe.mockHttpTier) {
    lines.push('', `## Tier: mock_http (${safe.mockHttpTier.status})`);
    for (const proto of safe.mockHttpTier.protocols) {
      lines.push(formatProtocolLine(proto));
    }
  }

  if (safe.explorationEvalTier) {
    lines.push(
      '',
      `## Tier: mock_http_exploration_oracle (${safe.explorationEvalTier.status})`,
    );
    for (const s of safe.explorationEvalTier.scenarios) {
      lines.push(`- [${s.passed ? 'PASS' : 'FAIL'}] ${s.scenario}: ${s.detail}`);
    }
  }

  lines.push(
    '',
    `## Tier: real_provider (${safe.realProviderTier.status}, outboundRequests=${safe.realProviderTier.outboundRequestsAttempted})`,
  );
  for (const proto of safe.realProviderTier.protocols) {
    lines.push(formatProtocolLine(proto));
  }

  if (safe.summary.evidenceGaps.length > 0) {
    lines.push('', '## Evidence Gaps');
    for (const gap of safe.summary.evidenceGaps) {
      lines.push(`- ${gap}`);
    }
  }

  return lines.join('\n');
}
