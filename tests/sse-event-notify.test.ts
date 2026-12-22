import { describe, expect, it, vi } from 'vitest';
import { notifyDashboardEventNew, SSE_EVENT_NEW_CHANNEL } from '../src/api/sse.js';

describe('notifyDashboardEventNew', () => {
  it('notifies the dashboard channel with a normalized workspace slug', async () => {
    const query = vi.fn().mockResolvedValue({});
    await notifyDashboardEventNew({ query }, ' Default ');
    expect(query).toHaveBeenCalledWith(
      `SELECT pg_notify('${SSE_EVENT_NEW_CHANNEL}', $1)`,
      ['default'],
    );
  });
});
