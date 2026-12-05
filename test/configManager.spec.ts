import { describe, it, expect } from 'vitest';
import { getRetention } from '../src/configManager';
import { DEFAULT_RETENTION } from '../src/retention';
import { Env } from '../src/types';

describe('Config Manager', () => {
  it('getRetention falls back to the defaults when D1 fails', async () => {
    const env = {
      DB: {
        prepare: () => {
          throw new Error('d1 unavailable');
        },
      },
    } as unknown as Env;
    expect(await getRetention(env)).toEqual(DEFAULT_RETENTION);
  });
});
