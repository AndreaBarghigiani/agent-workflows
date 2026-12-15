/**
 * Pure redaction and endpoint-classification helpers shared by the
 * discovery, configuration and add flows. Moved out of `mcp_discover.ts`
 * so `mcp_add.ts` can classify endpoints without importing the discovery
 * module, which already depends on `mcp_configure.ts`. No filesystem,
 * network or process state is touched here.
 */
import { pyUrlsplit } from './pyurl.ts';

/** Simple CLI flags safe to name in redacted diagnostics. */
export const SIMPLE_CLI_FLAG = /^--?[A-Za-z][A-Za-z0-9-]*$/;

export interface EndpointReport {
  scheme: string | null;
  host: string | null;
  host_class: 'public' | 'private' | 'loopback' | 'link-local' | 'unknown';
  port: number | null;
  host_redacted: boolean;
  userinfo_redacted: boolean;
  path_redacted: boolean;
  query_redacted: boolean;
  fragment_redacted: boolean;
}

function ipv4Class(parts: number[]): 'private' | 'loopback' | 'link-local' | 'public' {
  const [a, b] = parts;
  if (a === 127) return 'loopback';
  if (a === 0 || a === 10 || (a === 100 && b >= 64 && b <= 127) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
    return 'private';
  }
  if (a === 169 && b === 254) return 'link-local';
  return 'public';
}

function hostClass(hostname: string): EndpointReport['host_class'] {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  const ipv4 = host.split('.');
  if (
    ipv4.length === 4 &&
    ipv4.every((part) => /^[0-9]+$/.test(part) && Number(part) <= 255)
  ) {
    return ipv4Class(ipv4.map(Number));
  }
  if (host.includes(':')) {
    if (host === '::1') return 'loopback';
    if (host === '::') return 'private';
    const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
    if (mapped) {
      const high = Number.parseInt(mapped[1], 16);
      const low = Number.parseInt(mapped[2], 16);
      return ipv4Class([high >> 8, high & 255, low >> 8, low & 255]);
    }
    if (/^(fc|fd)[0-9a-f]/.test(host)) return 'private';
    if (/^fe[89ab][0-9a-f]/.test(host)) return 'link-local';
    return 'public';
  }
  if (!host.includes('.')) return 'private';
  if (
    host === 'home.arpa' ||
    host.endsWith('.local') ||
    host.endsWith('.localdomain') ||
    host.endsWith('.lan') ||
    host.endsWith('.internal') ||
    host.endsWith('.home') ||
    host.endsWith('.home.arpa') ||
    host.endsWith('.corp') ||
    host.endsWith('.ts.net')
  ) {
    return 'private';
  }
  return 'public';
}

const DIAGNOSTIC_SCHEMES = new Set([
  'http',
  'https',
  'ws',
  'wss',
  'ftp',
  'ftps',
  'sse',
  'grpc',
  'grpcs',
]);

/** Safe scheme token for diagnostics; schemeless host:port and unknown schemes redact. */
export function redactedEndpointScheme(
  endpoint: string,
  scheme: string,
): string {
  const normalized = scheme.toLowerCase();
  if (
    normalized !== '' &&
    DIAGNOSTIC_SCHEMES.has(normalized) &&
    endpoint.toLowerCase().startsWith(`${normalized}://`)
  ) {
    return `'${normalized}'`;
  }
  return '<redacted>';
}

export function endpointReport(url: string | null): EndpointReport | null {
  if (typeof url !== 'string' || url === '') return null;
  try {
    const parts = pyUrlsplit(url);
    const hostname = parts.hostname;
    const port = parts.port;
    if (!parts.scheme || hostname === null || hostname === '') return null;
    const normalized = new URL(url).hostname.replace(/^\[|\]$/g, '');
    const classification = hostClass(normalized);
    return {
      scheme: ['http', 'https', 'ws', 'wss'].includes(parts.scheme) ? parts.scheme : null,
      host: null,
      host_class: classification,
      port,
      host_redacted: true,
      userinfo_redacted: parts.username !== null || parts.password !== null,
      path_redacted: parts.path !== '',
      query_redacted: parts.query !== '' || url.includes('?'),
      fragment_redacted: parts.fragment !== '' || url.includes('#'),
    };
  } catch {
    return null;
  }
}

/** Scheme + redacted or explicitly safe host rendering of an endpoint report. */
export function redactedEndpointUrl(
  endpoint: EndpointReport | null,
): string | null {
  if (endpoint === null) return null;
  if (endpoint.scheme === null) return '<redacted-url>';
  return `${endpoint.scheme}://${endpoint.host ?? '<redacted-host>'}${
    endpoint.port === null ? '' : `:${endpoint.port}`
  }`;
}

const SAFE_EXECUTABLE_NAME =
  /^(?:[A-Za-z_][A-Za-z0-9_+-]*|[0-9]+[A-Za-z_][A-Za-z0-9_+-]*)(?:\.(?:exe|cmd|bat|sh|py|js|mjs|cjs|ts|bin|\d+))?$/i;

/** Redact one command executable token unless it is a simple bare name. */
export function redactCommandToken(value: unknown): string | null {
  if (typeof value !== 'string' || !value) return null;
  return SAFE_EXECUTABLE_NAME.test(value) ? value : '<redacted-command>';
}
