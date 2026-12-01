'use strict';

const dns = require('node:dns').promises;
const net = require('node:net');
// Bun's builtin undici shim does not implement custom dispatchers. Use the
// packaged implementation so the approved address is the actual socket peer.
const { Agent, buildConnector } = require('undici/index.js');

const reserved = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) reserved.addSubnet(address, prefix);
const globalV6 = new net.BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  reserved.addSubnet(address, prefix, 'ipv6');
}

function isPublicAddress(address) {
  if (net.isIPv4(address)) return !reserved.check(address, 'ipv4');
  return net.isIPv6(address) && globalV6.check(address, 'ipv6') && !reserved.check(address, 'ipv6');
}

async function approvedPeer(url, signal, lookup = dns.lookup) {
  signal?.throwIfAborted();
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname)) return isPublicAddress(hostname) ? hostname : null;
  // getaddrinfo is not cancellable. Release the request slot immediately if
  // the caller leaves and discard any answer from the in-flight lookup.
  let onAbort;
  const cancelled = signal && new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const lookupRequest = lookup(hostname, { all: true });
    const records = cancelled ? await Promise.race([lookupRequest, cancelled]) : await lookupRequest;
    if (!records.length || !records.every(record => isPublicAddress(record.address))) return null;
    return (records.find(record => net.isIPv4(record.address)) || records[0]).address;
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

function pinnedDispatcher(url, address) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const connect = buildConnector({});
  // The request origin and TLS certificate identity stay with the URL. Only
  // the socket destination is replaced, with a verified IP literal.
  return new Agent({ connect(options, callback) {
    return connect({ ...options, hostname: address, servername: net.isIP(hostname) ? undefined : hostname }, callback);
  } });
}

module.exports = { approvedPeer, pinnedDispatcher };
