/**
 * Every browser request goes through this local proxy, which refuses private addresses.
 * Checking here (not on the URL) also covers redirects, websockets and DNS rebinding.
 */
import http from 'node:http';
import net from 'node:net';
import { lookup } from 'node:dns/promises';
import { config } from './config.ts';

/** Private and reserved IPv4 ranges. */
const blocked = new net.BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3],
] as const) blocked.addSubnet(ip, bits, 'ipv4');
// Only global unicast IPv6 is allowed; everything else (loopback, ULA, link-local, mapped) is refused.
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

/**
 * Resolves a host to an IP address.
 * Throws if it is private and not listed in ALLOWED_PRIVATE_HOSTS.
 */
async function resolveAllowed(hostname: string): Promise<string> {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const addresses = await lookup(host, { all: true });
  if (!config.privateHosts.includes(host)) {
    for (const { address, family } of addresses) {
      const bad = family === 4 ? blocked.check(address, 'ipv4') : !globalV6.check(address, 'ipv6');
      if (bad) throw new Error(`Blocked private address for ${host}`);
    }
  }
  return addresses[0]!.address;
}

/** Starts the proxy on a random local port. Returns its URL and a close function. */
export async function startGuardProxy(): Promise<{ url: string; close: () => void }> {
  const server = http.createServer(async (req, res) => {
    try {
      const target = new URL(req.url!);
      const address = await resolveAllowed(target.hostname);
      const upstream = http.request(
        { host: address, port: target.port || 80, method: req.method, path: target.pathname + target.search, headers: req.headers },
        (r) => { res.writeHead(r.statusCode!, r.headers); r.pipe(res); },
      );
      upstream.on('error', () => res.destroy());
      req.pipe(upstream);
    } catch {
      res.writeHead(403).end('Blocked or unreachable');
    }
  });
  server.on('connect', async (req, client: net.Socket, head: Buffer) => {
    client.on('error', () => client.destroy());
    try {
      const target = new URL(`http://${req.url}`);
      const address = await resolveAllowed(target.hostname);
      const upstream = net.connect(Number(target.port || 80), address, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        upstream.pipe(client);
        client.pipe(upstream);
      });
      upstream.on('error', () => client.destroy());
      client.on('close', () => upstream.destroy());
    } catch {
      client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return { url: `http://127.0.0.1:${port}`, close: () => { server.closeAllConnections(); server.close(); } };
}
