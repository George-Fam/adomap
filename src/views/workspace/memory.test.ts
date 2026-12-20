import { describe, expect, it } from 'vitest';
import { renamedProjects } from './memory';

const GUID_A = '0000000a-0000-4000-8000-000000000001';
const GUID_B = '0000000b-0000-4000-8000-000000000002';

describe('renamedProjects', () => {
  it('pairs a provisional id with the GUID its project took, by name', () => {
    const before = [
      { id: 'local-1', name: 'Atlas' },
      { id: 'local-2', name: 'Borealis' },
      { id: GUID_B, name: 'Cygnus' },
    ];
    const after = [
      { id: GUID_A, name: 'atlas' },
      { id: 'local-2', name: 'Borealis' },
      { id: GUID_B, name: 'Cygnus' },
    ];
    expect(renamedProjects(before, after)).toEqual([['local-1', GUID_A]]);
  });

  it('pairs nothing for a removed project, a new one, or a GUID known before', () => {
    expect(renamedProjects([{ id: 'local-1', name: 'Atlas' }], [{ id: GUID_A, name: 'Other' }])).toEqual([]);
    expect(renamedProjects([], [{ id: GUID_A, name: 'Atlas' }])).toEqual([]);
    expect(
      renamedProjects(
        [
          { id: 'local-1', name: 'Atlas' },
          { id: GUID_A, name: 'Atlas' },
        ],
        [{ id: GUID_A, name: 'Atlas' }],
      ),
    ).toEqual([]);
  });
});
