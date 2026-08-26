/**
 * Counts every ATTEMPT to reach the network, successful or not.
 *
 * Loaded with `node --require`, before any of Gauntlet runs. A firewall proves
 * that calls fail; this proves they were never made, which is the stronger and
 * more useful claim — "no outbound calls" should not depend on the network
 * happening to be down.
 */
const net = require('node:net');
const dns = require('node:dns');

const attempts = [];

const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  attempts.push('socket.connect');
  return connect.apply(this, args);
};

const lookup = dns.lookup;
dns.lookup = function (...args) {
  attempts.push('dns.lookup');
  return lookup.apply(this, args);
};

const originalFetch = globalThis.fetch;
globalThis.fetch = function (...args) {
  attempts.push(`fetch ${String(args[0])}`);
  return originalFetch.apply(this, args);
};

process.on('exit', () => {
  // stderr, and a fixed prefix: the caller greps for this, and stdout belongs
  // to whatever command is being observed.
  process.stderr.write(`\n__NETWORK_ATTEMPTS__ ${attempts.length} ${attempts.join(' | ')}\n`);
});
