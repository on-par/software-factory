export interface HarnessSubagent {
  name: string;
  description: string;
  prompt: string;
  model?: string;
  tools?: readonly string[];
  readOnly?: boolean;
}

export type AgentRole = 'step' | 'review';

export interface HarnessRequest {
  model: string;
  prompt: string;
  worktree: string;
  timeoutMs: number;
  role: AgentRole;
  step: string;
  specPath: string;
  effort?: string;
  subagents?: readonly HarnessSubagent[];
  env?: NodeJS.ProcessEnv;
}

export interface HarnessUsage {
  inputTokens: number;
  outputTokens: number;
  costUsd?: number;
}

export interface HarnessResult {
  output: string;
  usage?: HarnessUsage;
}

export interface ProviderFailure {
  kind: string;
  message: string;
  resetAt?: string;
}

export class HarnessError extends Error {
  constructor(readonly failure: ProviderFailure) {
    super(failure.message);
    this.name = 'HarnessError';
  }
}

export type CredentialCheck = { ready: true; credential: string } | { ready: false; problem: string };

export type CredentialRequest = Pick<HarnessRequest, 'env' | 'subagents'>;

export interface CodingHarness {
  readonly id: string;
  credentials?(request: CredentialRequest): CredentialCheck;
  preflight?(request: HarnessRequest): Promise<string[]>;
  run(request: HarnessRequest): Promise<HarnessResult>;
}
