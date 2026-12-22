import { describe, it, expect } from '@jest/globals';
import { assertPublicUrl, isPrivateIp, UnsafeUrlError } from '@/lib/ai-visibility/safe-fetch';

describe('isPrivateIp (IPv6)', () => {
  it.each([
    '::', '::1', '::ffff:10.0.0.1', '::ffff:a00:1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:a00:1',
    '::7f00:1', 'fc00::1', 'fd12::1', 'fe80::1', 'ff02::1', '64:ff9b::a00:1', '2001:db8::1', '2001::1', '2001:0:1::1', '2002:a00:1::',
  ])('blocks %s', (ip) => expect(isPrivateIp(ip)).toBe(true));

  it.each(['2606:4700:4700::1111', '2001:4860:4860::8888', '2a00:1450:4001:81b::200e', '::ffff:808:808', '::ffff:8.8.8.8'])(
    'allows %s', (ip) => expect(isPrivateIp(ip)).toBe(false));

  it('blocks an IPv4-mapped literal after URL normalisation', async () => {
    await expect(assertPublicUrl('http://[::ffff:169.254.169.254]/')).rejects.toBeInstanceOf(UnsafeUrlError);
  });
});
