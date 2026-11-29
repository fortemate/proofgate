import type {
  Endpoint,
  InferenceParams,
  InferenceResult,
  SemanticEvent,
} from '@mozaik-ai/core';

import type { EvidenceDefinition, EvidenceRole } from './domain.js';

export interface EvidenceRequest {
  readonly role: EvidenceRole;
  readonly caseDigest: string;
  readonly definition: EvidenceDefinition;
}

export class DeterministicEvidenceRunner implements Endpoint {
  public async infer(request: InferenceParams): Promise<InferenceResult> {
    const input = request.context.items.find(
      (item) => item.type === 'user_message',
    );
    if (!input || input.type !== 'user_message')
      throw new Error('Missing evidence request.');
    const evidence = JSON.parse(input.text) as EvidenceRequest;
    const toolName = `inspect_${evidence.role}`;
    if (!request.tools?.some((tool) => tool.name === toolName)) {
      throw new Error('ProofGate agent has no recognized evidence tool.');
    }
    const hasToolOutput = request.context.items.some(
      (item) => item.type === 'tool_call_result',
    );
    if (!hasToolOutput) {
      await new Promise((resolve) =>
        setTimeout(resolve, evidence.definition.delayMs),
      );
      return {
        type: 'inference_output',
        items: [
          {
            type: 'tool_call',
            requestId: `proof-${evidence.role}-${evidence.caseDigest.slice(0, 12)}`,
            toolName,
            toolArguments: JSON.stringify(evidence),
          },
        ],
        rawResponse: { mode: 'deterministic', phase: 'tool-call' },
      };
    }
    return {
      type: 'inference_output',
      items: [
        {
          type: 'model_message',
          text: `${evidence.role} evidence inspection completed; deterministic attestation remains authoritative.`,
        },
      ],
      rawResponse: { mode: 'deterministic', phase: 'answer' },
    };
  }

  public async *stream(
    _request: InferenceParams,
  ): AsyncGenerator<SemanticEvent> {
    throw new Error('ProofGate MVP does not use streaming inference.');
  }
}
