import { describe, expect, it } from 'vitest';
import shared from '../../crates/adomap-core/testdata/redaction.json';
import { redact } from './safety';

describe('redact', () => {
  it('matches the Rust redact on the shared cases', () => {
    expect(shared.cases.length).toBeGreaterThan(0);
    for (const { input, expected } of shared.cases) expect(redact(input), input).toBe(expected);
  });
});
