import { describe, expect, it } from 'vitest';

import { digestProofCase, evidenceRoles } from '../src/domain.js';
import { fixtures, getFixture } from '../src/fixtures.js';
import { runProofGate } from '../src/proofgate.js';

process.env.MOZAIK_API_KEY = '';

describe('ProofGate MVP', () => {
  it('returns READY_FOR_HUMAN only when every evidence source passes', async () => {
    const result = await runProofGate(fixtures.ready);

    expect(result.verdict.status).toBe('READY_FOR_HUMAN');
    expect(result.verdict.evidence).toHaveLength(3);
    expect(result.verdict.reasons).toEqual([]);
  });

  it('blocks a release when an evidence source fails its check', async () => {
    const result = await runProofGate(fixtures.blocked);

    expect(result.verdict.status).toBe('BLOCKED');
    expect(result.verdict.reasons).toContain(
      'experiment: Synthetic error budget is below the rollout threshold.',
    );
  });

  it('fails closed when an evidence tool is unavailable', async () => {
    const result = await runProofGate(fixtures.failure);

    expect(result.verdict.status).toBe('BLOCKED');
    expect(result.verdict.evidence.map((item) => item.role)).not.toContain(
      'policy',
    );
    expect(result.verdict.reasons).toContain('policy: evidence tool failed');
  });

  it('runs three distinct Mozaik loops with observable overlap', async () => {
    const result = await runProofGate(fixtures.ready);

    expect(new Set(Object.values(result.loopIds))).toHaveLength(
      evidenceRoles.length,
    );
    expect(result.concurrencyObserved).toBe(true);
  });

  it('isolates concurrent evaluations with different evidence', async () => {
    const [ready, blocked, failure] = await Promise.all([
      runProofGate(fixtures.ready),
      runProofGate(fixtures.blocked),
      runProofGate(fixtures.failure),
    ]);
    expect(ready.verdict.status).toBe('READY_FOR_HUMAN');
    expect(blocked.verdict.reasons).toEqual([
      'experiment: Synthetic error budget is below the rollout threshold.',
    ]);
    expect(failure.verdict.reasons).toEqual(['policy: evidence tool failed']);
    expect(
      new Set(
        [ready, blocked, failure].flatMap((result) =>
          Object.values(result.loopIds),
        ),
      ).size,
    ).toBe(9);
  });

  it('fails closed on timeout and does not mutate the returned result later', async () => {
    const result = await runProofGate(fixtures.ready, { timeoutMs: 1 });
    expect(result.verdict.status).toBe('BLOCKED');
    expect(result.verdict.reasons).toHaveLength(3);
    expect(result.timeline.some((entry) => entry.type === 'gate.timeout')).toBe(
      true,
    );
    const snapshot = JSON.stringify(result);
    await new Promise((resolve) => setTimeout(resolve, 130));
    expect(JSON.stringify(result)).toBe(snapshot);
  });

  it('creates a stable digest independent of timing', () => {
    const changedDelay = {
      ...fixtures.ready,
      evidence: {
        ...fixtures.ready.evidence,
        build: { ...fixtures.ready.evidence.build, delayMs: 999 },
      },
    };

    expect(digestProofCase(changedDelay)).toBe(digestProofCase(fixtures.ready));
  });

  it('rejects inherited object properties as fixture names', () => {
    expect(() => getFixture('toString')).toThrow('Unknown fixture "toString"');
  });
});
