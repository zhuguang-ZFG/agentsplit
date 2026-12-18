import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * Local compatibility endpoint for herdr's agent-state integrations.
 *
 * Pi and OMP ship herdr extensions (herdr-agent-state.ts /
 * herdr-omp-agent-state.ts) that activate when HERDR_ENV=1,
 * HERDR_SOCKET_PATH and HERDR_PANE_ID are present. They connect to the socket,
 * send newline-delimited JSON requests (`pane.report_agent` /
 * `pane.report_agent_session`) and wait for any reply.
 *
 * AgentSplit runs this lightweight channel so those extensions can report
 * authoritative working/blocked/idle state directly into each pane.
 */
export class HerdrChannel {
  constructor(options = {}) {
    this.platform = options.platform || process.platform;
    this.logger = options.logger || console;
    this.enabled = options.enabled !== false;
    const id = crypto.randomBytes(8).toString('hex');
    this.pipeName = `agentsplit-${id}`;
    if (this.platform === 'win32') {
      this.socketPath = `\\\\.\\pipe\\${this.pipeName}`;
    } else {
      const preferred = path.join(options.tmpDir || os.tmpdir(), `${this.pipeName}.sock`);
      const maxBytes = this.platform === 'darwin' ? 100 : 104;
      // macOS per-user temp directories are often too long for sockaddr_un.
      this.socketPath =
        Buffer.byteLength(preferred) > maxBytes
          ? path.join('/tmp', `${this.pipeName}.sock`)
          : preferred;
    }
    // On Windows the herdr extensions prepend \\.\pipe\ themselves.
    this.envSocketValue = this.platform === 'win32' ? this.pipeName : this.socketPath;
    this.server = null;
    this.sockets = new Set();
    this.listening = false;
    this.closed = false;
    this.onAgentReport = null;
    this.onAgentSession = null;
  }

  start() {
    if (!this.enabled || this.server || this.closed) return Promise.resolve(this.listening);
    if (this.platform !== 'win32') {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // ignore stale socket
      }
    }
    this.server = net.createServer((socket) => this._handleConnection(socket));
    return new Promise((resolve) => {
      let settled = false;
      const finish = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      this.server.on('error', (err) => {
        this.logger?.warn?.(`[agentsplit] herdr state channel error: ${err.message}`);
        this.listening = false;
        finish(false);
      });
      this.server.listen(this.socketPath, () => {
        this.listening = true;
        finish(true);
      });
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // ignore
      }
    }
    this.sockets.clear();
    try {
      this.server?.close();
    } catch {
      // ignore
    }
    this.server = null;
    if (this.platform !== 'win32') {
      try {
        fs.unlinkSync(this.socketPath);
      } catch {
        // ignore
      }
    }
  }

  _handleConnection(socket) {
    this.sockets.add(socket);
    socket.setEncoding('utf8');
    let buffer = '';
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 256 * 1024) {
        buffer = '';
        return;
      }
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let request;
        try {
          request = JSON.parse(line);
        } catch {
          continue;
        }
        this._dispatch(request, socket);
      }
    });
    socket.on('error', () => {});
    socket.on('close', () => this.sockets.delete(socket));
  }

  _dispatch(request, socket) {
    if (!request || typeof request !== 'object') return;
    const id = request.id ?? null;
    let response = { jsonrpc: '2.0', id, result: { ok: true } };
    try {
      if (request.method === 'pane.report_agent') {
        this.onAgentReport?.(request.params || {});
      } else if (request.method === 'pane.report_agent_session') {
        this.onAgentSession?.(request.params || {});
      } else {
        response = { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } };
      }
    } catch (err) {
      response = { jsonrpc: '2.0', id, error: { code: -32603, message: err?.message || 'Internal error' } };
    }
    try {
      socket.write(`${JSON.stringify(response)}\n`);
    } catch {
      // socket may already be closed
    }
  }
}
