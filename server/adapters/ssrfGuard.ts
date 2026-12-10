import dns from 'dns/promises';
import net from 'net';

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  '127.0.0.1',
  '0.0.0.0',
  '::1',
  '::',
  'metadata.google.internal',
  'metadata',
  '169.254.169.254',
]);

function isPrivateIpv4Bytes(bytes: [number, number, number, number]): boolean {
  const [a, b] = bytes;
  if (a === 0) return true; // 0.0.0.0/8 (this network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local & cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC1918)
  if (a === 192 && b === 0 && bytes[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 0 && bytes[2] === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4+)
  return false;
}

function parseIpv6Hextets(addr: string): number[] | null {
  const withoutZone = addr.split('%')[0];
  let working = withoutZone.toLowerCase();

  // Handle trailing dotted IPv4 embedded in IPv6 (e.g., ::ffff:127.0.0.1)
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const ipv4Part = working.slice(lastColon + 1);
    const ipv4Parts = ipv4Part.split('.').map(Number);
    if (ipv4Parts.length !== 4 || ipv4Parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return null;
    }
    const hi = ((ipv4Parts[0] << 8) | ipv4Parts[1]).toString(16);
    const lo = ((ipv4Parts[2] << 8) | ipv4Parts[3]).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = working.split('::');
  if (doubleColonParts.length > 2) return null;

  const head = doubleColonParts[0] ? doubleColonParts[0].split(':').filter(Boolean) : [];
  const tail = doubleColonParts.length === 2 && doubleColonParts[1]
    ? doubleColonParts[1].split(':').filter(Boolean)
    : [];

  if (doubleColonParts.length === 1 && head.length !== 8) return null;
  if (doubleColonParts.length === 2 && head.length + tail.length >= 8) return null;

  const missingZeros = doubleColonParts.length === 2 ? 8 - (head.length + tail.length) : 0;
  const hextetStrings = [...head, ...Array<string>(missingZeros).fill('0'), ...tail];
  if (hextetStrings.length !== 8) return null;

  const hextets: number[] = [];
  for (const h of hextetStrings) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    hextets.push(parseInt(h, 16));
  }
  return hextets;
}

export function isPrivateIp(host: string): boolean {
  const cleanHost = host.replace(/^\[|\]$/g, '').trim();
  const ipVersion = net.isIP(cleanHost);
  if (ipVersion === 0) return false;

  if (ipVersion === 4) {
    const parts = cleanHost.split('.').map(Number);
    if (parts.length !== 4 || parts.some((p) => Number.isNaN(p) || p < 0 || p > 255)) return true;
    return isPrivateIpv4Bytes([parts[0], parts[1], parts[2], parts[3]]);
  }

  const hextets = parseIpv6Hextets(cleanHost);
  if (!hextets) return true;

  const isUnspecified = hextets.every((h) => h === 0);
  const isLoopback = hextets.slice(0, 7).every((h) => h === 0) && hextets[7] === 1;
  if (isUnspecified || isLoopback) return true;

  // Unique local addresses (fc00::/7)
  if ((hextets[0] & 0xfe00) === 0xfc00) return true;
  // Link-local unicast (fe80::/10)
  if ((hextets[0] & 0xffc0) === 0xfe80) return true;
  // Multicast (ff00::/8)
  if ((hextets[0] & 0xff00) === 0xff00) return true;

  // IPv4-mapped IPv6 (::ffff:0:0/96) & IPv4-compatible IPv6 (::/96)
  const isV4Mapped =
    hextets.slice(0, 5).every((h) => h === 0) && hextets[5] === 0xffff;
  const isV4Compat = hextets.slice(0, 6).every((h) => h === 0);
  if (isV4Mapped || isV4Compat) {
    const b0 = (hextets[6] >> 8) & 0xff;
    const b1 = hextets[6] & 0xff;
    const b2 = (hextets[7] >> 8) & 0xff;
    const b3 = hextets[7] & 0xff;
    return isPrivateIpv4Bytes([b0, b1, b2, b3]);
  }

  return false;
}

export function validateExternalApiUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid API Base URL format.');
  }

  if (parsed.protocol !== 'https:') {
    throw new Error('API Base URL must use https:// for secure credential transmission.');
  }

  if (parsed.username || parsed.password) {
    throw new Error('API Base URL must not embed credentials in the URL.');
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const bareHostname = hostname.replace(/^\[|\]$/g, '');
  if (
    !bareHostname ||
    BLOCKED_HOSTNAMES.has(bareHostname) ||
    bareHostname.endsWith('.local') ||
    bareHostname.endsWith('.internal') ||
    bareHostname.endsWith('.localhost') ||
    isPrivateIp(bareHostname)
  ) {
    throw new Error('Blocked unsafe or private network hostname in API Base URL.');
  }

  return parsed;
}

export async function assertSafeExternalUrl(rawUrl: string): Promise<URL> {
  const parsed = validateExternalApiUrl(rawUrl);
  const bareHostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (net.isIP(bareHostname) !== 0) {
    return parsed;
  }

  let resolved: Array<{ address: string; family: number }>;
  try {
    resolved = await dns.lookup(bareHostname, { all: true, verbatim: true });
  } catch {
    throw new Error(`Unable to resolve marketplace API hostname: ${bareHostname}`);
  }

  if (!resolved || resolved.length === 0) {
    throw new Error('Marketplace API hostname did not resolve to any IP address.');
  }

  for (const entry of resolved) {
    if (isPrivateIp(entry.address)) {
      throw new Error('Blocked marketplace API URL resolving to a private or internal IP address.');
    }
  }

  return parsed;
}
