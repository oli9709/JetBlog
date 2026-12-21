import { describe, it, expect } from '@jest/globals';
import { assertPublicUrl, UnsafeUrlError } from '../safe-fetch';

const resolve = async (host: string) => {
  if (host === 'internal.example.com') return [{ address: '10.0.0.5' }];
  if (host === 'mixed.example.com') return [{ address: '93.184.216.34' }, { address: '::1' }];
  return [{ address: '93.184.216.34' }];
};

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
    'https://internal.example.com/',
    'https://mixed.example.com/',
    'not a url',
  ])('rejects %s', async (url) => {
    await expect(assertPublicUrl(url, resolve)).rejects.toBeInstanceOf(UnsafeUrlError);
  });

  it('accepts a public https url', async () => {
    await expect(assertPublicUrl('https://smiledent.uz/about', resolve)).resolves.toBeInstanceOf(URL);
  });
});
