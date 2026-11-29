import {
  initAgentModule,
  resolveAgentModule,
  type Agent,
  type Loop,
  type Context,
  type ToolDefinition,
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
const agents = new Map<string, Agent>();
const loops = new Map<string, Loop>();
initAgentModule({
  agentRepository: {
    async save(agent) {
      agents.set(agent.id, agent);
    },
    async exists(id) {
      return agents.has(id);
    },
    async findById(id) {
      return agents.get(id);
    },
    async findAll() {
      return [...agents.values()];
    },
  },
  loopRepository: {
    async save(loop) {
      loops.set(loop.id, loop);
    },
    async findById(id) {
      return loops.get(id);
    },
  },
  inferenceRunnerConfig: {
    supportedModels: [
      {
        endpoint: new DeterministicEvidenceRunner(),
        specification: {
          name: model,
          provider: 'proofgate',
          supportsReasoningEffort: false,
          supportedReasoningEfforts: [],
          supportsStreaming: false,
          contextWindowSize: 4096,
          supportedContextItemTypes: [
            'user_message',
            'tool_call',
            'tool_call_result',
          ],
          maxOutputTokens: 1024,
          supportsFunctionCalling: true,
          supportsStructuredOutput: false,
        },
      },
    ],
  },
});
const mozaik = resolveAgentModule();

for (const role of evidenceRoles) {
  mozaik.registerTool(`inspect_${role}`, {
    invoke: (args) => {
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
  });
}

function toolDefinition(role: EvidenceRole): ToolDefinition {
  return {
    name: `inspect_${role}`,
    description: `Read synthetic ${role} evidence for the current proof case.`,
    strict: true,
    parameters: { type: 'object', properties: {}, additionalProperties: true },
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
    let agentId: string | undefined;
    let loopId: string | undefined;
    try {
      const tool = toolDefinition(role);
      const agent = await mozaik.createAgent({
        name: `${role} evidence agent`,
        instruction:
          'Read exactly one synthetic evidence source. Never change infrastructure or decide the gate.',
        tools: [tool],
      });
      agentId = agent.id;
      const loop = await mozaik.createLoop({
        agentId: agent.id,
        goal: `Inspect ${role} evidence for case ${caseDigest}.`,
      });
      loopId = loop.id;
      if (finished) return;
      loopIds[role] = loop.id;
      const request: EvidenceRequest = {
        role,
        caseDigest,
        definition: proofCase.evidence[role],
      };
      const context: Context = {
        items: [{ type: 'user_message', text: JSON.stringify(request) }],
      };
      const infer = async () => {
        await mozaik.setBreakpoint({
          loopId: loop.id,
          instruction: {
            type: 'inference',
            parameters: { model, context, tools: [tool] },
          },
        });
        if (finished) return undefined;
        record('inference.started', role, loop.id);
        await mozaik.advanceLoop({ loopId: loop.id });
        if (finished) return undefined;
        record('inference.completed', role, loop.id);
        const current = await mozaik.getLoop(loop.id);
        const instruction = current.completedInstructions.at(-1);
        if (instruction?.type !== 'inference' || !instruction.result)
          throw new Error('missing inference result');
        return instruction.result;
      };
      const first = await infer();
      if (!first || finished) return;
      const call = first.items.find((item) => item.type === 'tool_call');
      if (!call || call.type !== 'tool_call' || call.toolName !== tool.name)
        throw new Error('missing evidence tool call');
      await mozaik.setBreakpoint({
        loopId: loop.id,
        instruction: {
          type: 'tool_call',
          parameters: {
            toolName: call.toolName,
            toolArguments: call.toolArguments,
          },
        },
      });
      if (finished) return;
      await mozaik.advanceLoop({ loopId: loop.id });
      if (finished) return;
      const current = await mozaik.getLoop(loop.id);
      const instruction = current.completedInstructions.at(-1);
      if (instruction?.type !== 'tool_call' || !instruction.result)
        throw new Error('missing evidence tool result');
      record('function_call.completed', role, loop.id);
      const observation = parseEvidenceObservation(
        instruction.result.result,
        role,
        caseDigest,
      );
      observations.set(role, observation);
      record('evidence.observed', role, loop.id);
      context.items.push(call, {
        type: 'tool_call_result',
        requestId: call.requestId,
        result: { type: 'input_text', text: instruction.result.result },
      });
      const answer = await infer();
      if (!answer || finished) return;
      if (!answer.items.some((item) => item.type === 'model_message'))
        throw new Error('missing model answer');
      await mozaik.endLoop({
        loopId: loop.id,
        message: 'Evidence inspection completed.',
      });
      if (finished) return;
      completions.add(role);
      record('participant.completed', role, loop.id);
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
    } finally {
      if (loopId) loops.delete(loopId);
      if (agentId) agents.delete(agentId);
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
