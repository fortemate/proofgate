import {
  FunctionCallItem,
  FunctionCallOutputItem,
  ModelMessageItem,
  UserMessageItem,
  type Endpoint,
  type InferenceInput,
  type InferenceOutput,
  type SemanticEvent,
} from '@mozaik-ai/core';

import type { EvidenceDefinition, EvidenceRole } from './domain.js';

export interface EvidenceRequest {
  readonly role: EvidenceRole;
  readonly caseDigest: string;
  readonly definition: EvidenceDefinition;
}

export class DeterministicEvidenceRunner implements Endpoint {
  public readonly endpointMapper = {
    toRequest: (input: InferenceInput) => input,
    toResponse: (response: unknown) => response as InferenceOutput,
  };

  public async infer(request: InferenceInput): Promise<InferenceOutput> {
    const input = request.context.items.find(
      (item): item is UserMessageItem => item instanceof UserMessageItem,
    );
    if (!input) throw new Error('Missing evidence request.');
    const evidence = JSON.parse(input.content.text) as EvidenceRequest;
    const toolName = `inspect_${evidence.role}`;
    if (!request.tools?.some((tool) => tool.name === toolName)) {
      throw new Error('ProofGate agent has no recognized evidence tool.');
    }
    const hasToolOutput = request.context.items.some(
      (item) => item instanceof FunctionCallOutputItem,
    );
    if (!hasToolOutput) {
      await new Promise((resolve) =>
        setTimeout(resolve, evidence.definition.delayMs),
      );
      return {
        items: [
          FunctionCallItem.rehydrate({
            callId: `proof-${evidence.role}-${evidence.caseDigest.slice(0, 12)}`,
            name: toolName,
            args: JSON.stringify(evidence),
          }),
        ],
        tokenUsage: undefined,
        rowResponse: { mode: 'deterministic', phase: 'tool-call' },
      };
    }
    return {
      items: [
        ModelMessageItem.rehydrate({
          text: `${evidence.role} evidence inspection completed; deterministic attestation remains authoritative.`,
        }),
      ],
      tokenUsage: undefined,
      rowResponse: { mode: 'deterministic', phase: 'answer' },
    };
  }

  public async *stream(
    _request: InferenceInput,
  ): AsyncGenerator<SemanticEvent> {
    throw new Error('ProofGate MVP does not use streaming inference.');
  }
}
