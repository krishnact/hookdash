import { describe, it, expect, afterEach } from 'vitest';
import { getBuildInfo, resetBuildInfoCacheForTests } from '../src/version.js';

describe('getBuildInfo', () => {
  const origGitCommit = process.env.GIT_COMMIT;

  afterEach(() => {
    if (origGitCommit === undefined) delete process.env.GIT_COMMIT;
    else process.env.GIT_COMMIT = origGitCommit;
    resetBuildInfoCacheForTests();
  });

  it('prefers explicit GIT_COMMIT env override and exposes short hash', () => {
    process.env.GIT_COMMIT = '0123456789abcdef0123456789abcdef01234567';
    resetBuildInfoCacheForTests();
    const info = getBuildInfo();
    expect(info.commit_sha).toBe('0123456789abcdef0123456789abcdef01234567');
    expect(info.commit_short).toBe('0123456');
    expect(info.version).toBe('0.2.0');
    expect(info.node_version).toBe(process.version);
  });
});
