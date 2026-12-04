import {
  FunctionCallItem,
  FunctionCallOutputItem,
  ModelContext,
  ModelMessageItem,
  UserMessageItem,
  createAgent,
  type Tool,
} from '@mozaik-ai/core';
import {
  attest,
  digestProofCase,
  evidenceRoles,
  parseEvidenceObservation,
  type EvidenceObservation,
  type EvidenceRole,
  type ProofCase,
  type ProofGateResult,
  type TimelineEntry,
} from './domain.js';
import {
  DeterministicEvidenceRunner,
  type EvidenceRequest,
} from './inference-runner.js';

const model = 'proofgate-deterministic-v1';
const endpoint = new DeterministicEvidenceRunner();

function createEvidenceTool(role: EvidenceRole): Tool {
  return {
    type: 'function',
    name: `inspect_${role}`,
    description: `Read synthetic ${role} evidence for the current proof case.`,
    strict: true,
    parameters: { type: 'object', properties: {}, additionalProperties: true },
    invoke: async (args) => {
      const { caseDigest, definition } = args as unknown as EvidenceRequest;
      if (args.role !== role || typeof caseDigest !== 'string' || !definition)
        throw new Error('invalid evidence request');
      if (definition.behavior === 'throw')
        throw new Error(`synthetic ${role} evidence source unavailable`);
      return {
        caseDigest,
        role,
        check: definition.check,
        status: definition.status,
        summary: definition.summary,
        source: 'synthetic-fixture',
      } satisfies EvidenceObservation;
    },
  };
}

export async function runProofGate(
  proofCase: ProofCase,
  options: { readonly timeoutMs?: number } = {},
): Promise<ProofGateResult> {
  const caseDigest = digestProofCase(proofCase);
  const timeline: TimelineEntry[] = [];
  const observations = new Map<EvidenceRole, EvidenceObservation>();
  const failures = new Map<EvidenceRole, string>();
  const completions = new Set<EvidenceRole>();
  const loopIds = Object.fromEntries(
    evidenceRoles.map((role) => [role, 'missing']),
  ) as Record<EvidenceRole, string>;
  let finished = false;
  const record = (type: string, actor: string, loopId?: string) => {
    if (!finished)
      timeline.push({
        sequence: timeline.length + 1,
        type,
        actor,
        ...(loopId ? { loopId } : {}),
      });
  };
  record('case.announced', 'controller');

  const runRole = async (role: EvidenceRole): Promise<void> => {
    try {
      const tool = createEvidenceTool(role);
      createAgent({
        name: `${role} evidence agent`,
        capabilities: [],
        instruction:
          'Read exactly one synthetic evidence source. Never change infrastructure or decide the gate.',
        tools: [tool],
        handlers: [],
      });
      const loopId = crypto.randomUUID();
      if (finished) return;
      loopIds[role] = loopId;
      const request: EvidenceRequest = {
        role,
        caseDigest,
        definition: proofCase.evidence[role],
      };
      let context = ModelContext.create().addContextItem(
        UserMessageItem.create(JSON.stringify(request)),
      );
      const infer = async () => {
        if (finished) return undefined;
        record('inference.started', role, loopId);
        const result = await endpoint.infer({
          model,
          context,
          tools: [tool],
        });
        if (finished) return undefined;
        record('inference.completed', role, loopId);
        return result;
      };
      const first = await infer();
      if (!first || finished) return;
      const call = first.items.find(
        (item): item is FunctionCallItem => item instanceof FunctionCallItem,
      );
      if (!call || call.name !== tool.name)
        throw new Error('missing evidence tool call');
      let toolResult: unknown;
      try {
        toolResult = await tool.invoke(JSON.parse(call.args));
      } catch {
        throw new Error('evidence tool failed');
      }
      if (finished) return;
      record('function_call.completed', role, loopId);
      const serializedResult = JSON.stringify(toolResult);
      const observation = parseEvidenceObservation(
        serializedResult,
        role,
        caseDigest,
      );
      observations.set(role, observation);
      record('evidence.observed', role, loopId);
      context = context.addContextItems([
        call,
        FunctionCallOutputItem.create(call.callId, serializedResult),
      ]);
      const answer = await infer();
      if (!answer || finished) return;
      if (!answer.items.some((item) => item instanceof ModelMessageItem))
        throw new Error('missing model answer');
      completions.add(role);
      record('participant.completed', role, loopId);
    } catch (error) {
      if (finished) return;
      failures.set(
        role,
        error instanceof Error ? error.message : 'unknown evidence error',
      );
      record(
        'participant.failed',
        role,
        loopIds[role] === 'missing' ? undefined : loopIds[role],
      );
    }
  };

  let timeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(evidenceRoles.map(runRole)),
    new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        record('gate.timeout', 'controller');
        resolve();
      }, options.timeoutMs ?? 2_000);
    }),
  ]);
  if (timeout) clearTimeout(timeout);
  for (const role of evidenceRoles) {
    if (!completions.has(role) && !failures.has(role))
      failures.set(role, 'timed out before producing complete evidence');
  }
  const verdict = attest(caseDigest, observations, failures);
  record('gate.updated', 'controller');
  finished = true;
  const firstCompleted = timeline.findIndex(
    (entry) => entry.type === 'inference.completed',
  );
  const started = new Set(
    timeline
      .slice(0, firstCompleted < 0 ? undefined : firstCompleted)
      .filter((entry) => entry.type === 'inference.started')
      .map((entry) => entry.loopId),
  );
  return {
    fixture: proofCase.id,
    verdict,
    timeline,
    loopIds,
    concurrencyObserved:
      !Object.values(loopIds).includes('missing') &&
      new Set(Object.values(loopIds)).size === evidenceRoles.length &&
      started.size === evidenceRoles.length,
  };
}
