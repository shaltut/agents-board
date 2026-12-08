// #7329: preloaded into a process under test (NODE_OPTIONS=--require): appends the address of every TCP connection that process makes to the file
// CB_PROBE_FILE, one host:port per line. A relay on the worker API must connect to its board and to nothing else: this sees what that process
// itself connects to, so another run's relay on the same Postgres server cannot show up in it, whenever it starts or reconnects. Unix sockets and
// named pipes have a path, not a port: not recorded.
const net = require('node:net');
const fs = require('node:fs');
const file = process.env.CB_PROBE_FILE;
if (file) {
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    try {
      const o = Array.isArray(args[0]) ? args[0][0] : args[0];
      const port = typeof o === 'number' ? o : o && typeof o === 'object' && o.port != null ? o.port : /^\d+$/.test(String(o)) ? o : null;
      if (port !== null) fs.appendFileSync(file, `${(o && typeof o === 'object' && o.host) || (typeof args[1] === 'string' ? args[1] : 'localhost')}:${port}\n`);
    } catch {}
    return connect.apply(this, args);
  };
}
