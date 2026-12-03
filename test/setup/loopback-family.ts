/**
 * Vitest setup file: pin every worker's client sockets to the address family
 * that a CLI gateway's listener owns.
 *
 * Why: `startFromEnv` listens on the dual-stack wildcard `::` (no host). On
 * some platforms (darwin) another process may still bind `127.0.0.1:P`
 * explicitly, and IPv4 clients then reach THAT socket: a foreign 200 page, an
 * empty body, or a "still connected" probe after our gateway closed. With
 * `localhost` resolved IPv6-first and no Happy-Eyeballs fallback to IPv4, a
 * probe of a CLI port reaches `::1` only, which a 127.0.0.1 bind cannot
 * shadow. Servers that bind `127.0.0.1` explicitly are dialled by that
 * literal address and are unaffected.
 *
 * This removes the cause; it is not a retry, so a real failure stays red.
 */
import dns from 'node:dns';
import net from 'node:net';

net.setDefaultAutoSelectFamily(false);

try {
  dns.setDefaultResultOrder('ipv6first');
} catch {
  // 'ipv6first' needs Node >= 20.13 / 22.1. Older runtimes reject it; keep
  // their default order (autoSelectFamily is already off) rather than fail
  // every test file at setup.
}
