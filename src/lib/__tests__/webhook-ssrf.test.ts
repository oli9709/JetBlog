/** Both webhook senders must refuse internal endpoints: no request, no retries. */
import { describe, it, expect, jest, beforeAll, beforeEach, afterAll } from '@jest/globals';
import http from 'http';
import type { AddressInfo } from 'net';

const rpc = jest.fn(async (_fn: string) => ({}));
jest.mock('@supabase/supabase-js', () => ({
  createClient: () => ({ rpc: (f: string) => rpc(f), from: () => ({ update: () => ({ eq: async () => ({}) }) }) }),
}));

let server: http.Server;
let url: string;
let hits = 0;
beforeAll(async () => {
  server = http.createServer((_q, r) => { hits++; r.end('{"secret":1}'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
afterAll(() => { server.close(); });
beforeEach(() => { hits = 0; rpc.mockClear(); });

describe('outgoing webhooks to an internal address', () => {
  it('sendWebhook fails at once and counts the failure', async () => {
    const { sendWebhook } = await import('@/lib/API/Services/webhook/send');
    const started = Date.now();
    const res = await sendWebhook({ webhookId: 'w', endpointUrl: url, secretKey: 's', event: 'e', payload: {} });
    expect(res).toEqual({ success: false, error: 'address not allowed' });
    expect(Date.now() - started).toBeLessThan(900); // the first retry would wait 1s
    expect(rpc).toHaveBeenCalledWith('increment_retry_count');
    expect(hits).toBe(0);
  });

  it('WebhookAdapter.verify and publish are refused', async () => {
    const { WebhookAdapter } = await import('@/lib/adapters/webhook');
    const a = new WebhookAdapter(url, 's');
    expect(await a.verify()).toEqual({ ok: false, error: 'address not allowed' });
    await expect(a.publish({ title: 't', content: 'c' } as never)).rejects.toThrow('address not allowed');
    expect(hits).toBe(0);
  });
});
