/** /api/brand-voice/scan must reject internal targets, including via redirects. */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';
import { NextRequest } from 'next/server';

const generateContent = jest.fn(async () => ({ text: JSON.stringify({ voice_description: 'd', tone: 'friendly' }) }));
jest.mock('@/lib/API/Services/init/supabase', () => ({
  SupabaseServerClient: async () => ({ auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) } }),
}));
jest.mock('@/lib/ratelimit', () => ({ rateLimiters: {} }));
jest.mock('@/lib/withRateLimit', () => ({ withRateLimit: (_r: unknown, _l: unknown, h: () => unknown) => h() }));
jest.mock('@/lib/API/Services/init/gemini', () => ({
  isGeminiConfigured: () => true,
  getGeminiClient: () => ({ models: { generateContent: () => generateContent() } }),
}));

const fetchMock = jest.fn<typeof fetch>();
const scan = async (url: string) => {
  const { POST } = await import('@/app/api/brand-voice/scan/route');
  return POST(new NextRequest('http://x/api/brand-voice/scan', { method: 'POST', body: JSON.stringify({ url }) }));
};

beforeEach(() => {
  fetchMock.mockReset();
  generateContent.mockClear();
  global.fetch = fetchMock;
  for (const m of ['warn', 'error', 'log'] as const) jest.spyOn(console, m).mockImplementation(() => undefined);
});

describe('/api/brand-voice/scan SSRF', () => {
  it.each(['http://127.0.0.1/', 'http://169.254.169.254/latest', 'http://[::1]/', 'http://[::ffff:10.0.0.1]/', 'http://localhost/', 'http://8.8.8.8:6379/'])(
    'rejects %s without fetching', async (url) => {
      expect((await scan(url)).status).toBe(400);
      expect(fetchMock).not.toHaveBeenCalled();
    });

  it('rejects a public page that redirects to an internal address', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }));
    expect((await scan('http://8.8.8.8/')).status).toBe(400);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(generateContent).not.toHaveBeenCalled();
  });

  it('still scans a public page', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<title>Hi</title><p>text</p>', { status: 200 }));
    expect((await scan('http://8.8.8.8/')).status).toBe(200);
  });

  it('upstream error stays 502', async () => {
    fetchMock.mockResolvedValueOnce(new Response('x', { status: 500 }));
    expect((await scan('http://8.8.8.8/')).status).toBe(502);
  });
});
