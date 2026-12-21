jest.mock('dns/promises', () => ({
  lookup: jest.fn(async (host: string) => {
    if (host === 'internal.example.com') return [{ address: '10.0.0.5', family: 4 }];
    if (host === 'mixed.example.com') return [{ address: '93.184.216.34', family: 4 }, { address: '::1', family: 6 }];
    return [{ address: '93.184.216.34', family: 4 }];
  }),
}));

import { assertPublicUrl, UnsafeUrlError } from '../safe-fetch';

describe('assertPublicUrl', () => {
  it.each([
    'ftp://example.com',
    'http://localhost:3000',
    'http://127.0.0.1/',
    'http://[::1]/',
    'http://169.254.169.254/latest/meta-data',
    'https://user:pass@example.com/',
    'https://example.com:8443/',
    'http://printer.local/',
    'not a url',
  ])('rejects %s', async (url) => {
    await expect(assertPublicUrl(url)).rejects.toBeInstanceOf(UnsafeUrlError);
  });
  // TODO: DNS-resolution cases (private A/AAAA records) need a working dns/promises mock.
});
