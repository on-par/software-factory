const TASK_PHASE: Record<string, string> = {
  plan: 'plan',
  triage: 'plan',
  build_codex: 'build',
  build_claude: 'build',
  check_compile: 'check',
  check_tests: 'check',
  check_lint: 'check',
  check_accessibility: 'check',
  check_links: 'check',
  check_custom: 'check',
  check_design: 'check',
  dispute_resolution: 'check',
  review_pr: 'ship',
  security_review: 'ship',
  classify_pr: 'ship',
  build_opencode: 'build',
  build_copilot: 'build',
  build_command: 'build',
  readiness_judge: 'plan',
  decompose: 'plan',
  feedback_triage: 'plan',
  steward: 'ship',
};

export function phaseOfTask(task: string): string | null {
  return Object.hasOwn(TASK_PHASE, task) ? (TASK_PHASE[task] ?? null) : null;
}
