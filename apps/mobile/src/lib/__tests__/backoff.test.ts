/* eslint-disable import/first -- jest.mock calls must run before the imports they affect. */
jest.mock('../auth', () => ({ api: {}, isSignedIn: async () => false }));
jest.mock('../storage/db', () => ({ db: async () => ({}), kvGet: async () => null, kvSet: async () => undefined }));
jest.mock('../storage/projects', () => ({ readProject: jest.fn(), removeProjectFiles: jest.fn(), saveProject: jest.fn() }));
jest.mock('../sentry', () => ({ reportError: jest.fn() }));

import { backoffMs } from '../sync';
import { exportSize } from '../exportSize';

describe('sync backoff', () => {
  it('grows exponentially with jitter and caps at 10 minutes', () => {
    const mid = () => 0.5; // jitter factor 1.0
    expect(backoffMs(1, mid)).toBe(2000);
    expect(backoffMs(2, mid)).toBe(4000);
    expect(backoffMs(30, mid)).toBe(600_000);
    expect(backoffMs(3, () => 0)).toBe(6000); // 0.75 x 8000
    expect(backoffMs(3, () => 1)).toBe(10000); // 1.25 x 8000
  });
});

describe('export size', () => {
  it('keeps the canvas aspect with even dimensions', () => {
    expect(exportSize({ width: 1080, height: 1920 }, 720)).toEqual({ width: 720, height: 1280 });
    expect(exportSize({ width: 1920, height: 1080 }, 2160)).toEqual({ width: 3840, height: 2160 });
    expect(exportSize({ width: 1080, height: 1080 }, 1080)).toEqual({ width: 1080, height: 1080 });
  });
});
