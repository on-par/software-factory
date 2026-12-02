import { Box, Text } from 'ink';
import type { JSX } from 'react';

export interface BreakerRow {
  provider: string;
  reason: string;
  remainingMs: number;
}

export interface HealthTabProps {
  breakers: BreakerRow[];
  effectiveConfigLines: string[];
  showSecondary: boolean;
}

export function HealthTab({ breakers, effectiveConfigLines, showSecondary }: HealthTabProps): JSX.Element {
  return (
    <Box flexDirection="column">
      <Box>
        <Text bold>Health</Text>
        <Text dimColor> e details</Text>
      </Box>
      {breakers.length === 0 ? (
        <Text>{'Breaker:'.padEnd(22)}closed</Text>
      ) : (
        breakers.map((b) => (
          <Text key={b.provider} color="yellow">
            {'Breaker:'.padEnd(22)}
            {b.provider}: OPEN ({b.reason}) — {Math.ceil(b.remainingMs / 60_000)}m remaining
          </Text>
        ))
      )}
      <Text> </Text>
      {showSecondary ? (
        <>
          <Text bold>Effective config:</Text>
          {effectiveConfigLines.length === 0 ? (
            <Text dimColor>(unavailable)</Text>
          ) : (
            effectiveConfigLines.map((line, i) => <Text key={i}>{line}</Text>)
          )}
        </>
      ) : (
        <Text dimColor>(Effective config hidden — press e to view)</Text>
      )}
    </Box>
  );
}
