import { cleanup, render } from 'ink-testing-library';
import { afterEach, describe, expect, it } from 'vitest';

import { type BreakerRow, HealthTab } from './HealthTab.js';

afterEach(cleanup);

describe('HealthTab', () => {
  it('shows the closed-breaker default when there are no open breakers', () => {
    const { lastFrame } = render(<HealthTab breakers={[]} effectiveConfigLines={[]} showSecondary={false} />);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Health');
    expect(frame).toContain('Breaker:');
    expect(frame).toContain('closed');
  });

  it('renders an open breaker row with provider, reason, and remaining time', () => {
    const breakers: BreakerRow[] = [{ provider: 'anthropic', reason: 'rate-limit', remainingMs: 90_000 }];
    const { lastFrame } = render(<HealthTab breakers={breakers} effectiveConfigLines={[]} showSecondary={false} />);
    expect(lastFrame()).toContain('anthropic: OPEN (rate-limit) — 2m remaining');
  });

  it('hides Effective config behind a hint when showSecondary is false', () => {
    const { lastFrame } = render(<HealthTab breakers={[]} effectiveConfigLines={['foo: bar']} showSecondary={false} />);
    const frame = lastFrame() ?? '';
    expect(frame).toContain('(Effective config hidden — press e to view)');
    expect(frame).not.toContain('foo: bar');
  });

  it('shows Effective config when showSecondary is true', () => {
    const { lastFrame } = render(
      <HealthTab breakers={[]} effectiveConfigLines={['router: default']} showSecondary={true} />,
    );
    const frame = lastFrame() ?? '';
    expect(frame).toContain('Effective config:');
    expect(frame).toContain('router: default');
  });

  it('marks the effective config unavailable when there are no lines', () => {
    const { lastFrame } = render(<HealthTab breakers={[]} effectiveConfigLines={[]} showSecondary={true} />);
    expect(lastFrame()).toContain('(unavailable)');
  });
});
