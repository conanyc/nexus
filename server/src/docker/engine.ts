/**
 * Docker Engine Adapter — talks directly to the Engine API, no dependency on the docker CLI executable.
 * Supports three host types: npipe (Windows), unix socket, and tcp.
 */
import http from 'node:http';
import os from 'node:os';

export interface DockerError extends Error {
  status?: number;
  body?: string;
}

function resolveEndpoint(): { socketPath?: string; host?: string; port?: number } {
  const raw = process.env.DOCKER_HOST || '';
  if (raw.startsWith('npipe://')) {
    // npipe:////./pipe/docker_engine  →  \\.\pipe\docker_engine
    return { socketPath: '\\\\.\\pipe\\' + raw.replace(/^npipe:\/\/\/+\.?\/?pipe\//, '') };
  }
  if (raw.startsWith('unix://')) return { socketPath: raw.slice('unix://'.length) };
  if (raw.startsWith('tcp://')) {
    const [host, port] = raw.slice('tcp://'.length).split(':');
    return { host, port: Number(port || 2375) };
  }
  if (process.platform === 'win32') return { socketPath: '\\\\.\\pipe\\docker_engine' };
  return { socketPath: '/var/run/docker.sock' };
}

export class DockerEngine {
  private ep = resolveEndpoint();
  /** Host description for display */
  readonly hostLabel = this.describe();

  private describe(): string {
    if (this.ep.socketPath) return this.ep.socketPath;
    return `tcp://${this.ep.host}:${this.ep.port}`;
  }

  /** Low-level request, returns status code + raw body */
  private send(
    method: string,
    path: string,
    body?: unknown,
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8');
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          ...this.ep,
          method,
          path,
          headers: {
            'Content-Type': 'application/json',
            ...(payload ? { 'Content-Length': String(payload.length) } : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () =>
            resolve({ status: res.statusCode || 0, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }),
          );
        },
      );
      const timer = opts.timeoutMs ? setTimeout(() => req.destroy(new Error('Docker API 请求超时')), opts.timeoutMs) : null;
      const onAbort = () => req.destroy(new Error('已取消'));
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      req.on('error', (err) => {
        if (timer) clearTimeout(timer);
        const e = err as DockerError;
        e.message = e.message.includes('ENOENT')
          ? '无法连接 Docker Engine（请确认 Docker Desktop 已启动）'
          : e.message;
        reject(e);
      });
      req.on('close', () => {
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  private async json<T>(method: string, path: string, body?: unknown, timeoutMs = 20000): Promise<T> {
    const res = await this.send(method, path, body, { timeoutMs });
    if (res.status >= 400) {
      const e = new Error(`Docker API ${res.status}: ${res.body.slice(0, 400)}`) as DockerError;
      e.status = res.status;
      e.body = res.body;
      throw e;
    }
    return (res.body ? JSON.parse(res.body) : null) as T;
  }

  async version(): Promise<{ Version: string; ApiVersion: string; Platform: { Name: string } }> {
    return this.json('GET', '/version');
  }

  async listContainers(all = true): Promise<DockerContainerRaw[]> {
    return this.json('GET', `/containers/json?all=${all ? 1 : 0}`);
  }

  async inspect(id: string): Promise<DockerInspectRaw> {
    return this.json('GET', `/containers/${encodeURIComponent(id)}/json`);
  }

  /**
   * Execute a command inside a container (equivalent to docker exec).
   * Use Tty:true so output is a raw byte stream, avoiding 8-byte multiplexing header parsing.
   */
  async exec(
    containerId: string,
    cmd: string[],
    opts: { timeoutMs?: number } = {},
  ): Promise<{ exitCode: number; output: string }> {
    const execId = await this.createExec(containerId, cmd);
    const output = await this.startExec(execId, opts.timeoutMs);
    const info = await this.json<{ ExitCode: number | null }>('GET', `/exec/${execId}/json`);
    return { exitCode: info.ExitCode ?? -1, output };
  }

  async createExec(containerId: string, cmd: string[]): Promise<string> {
    const res = await this.json<{ Id: string }>('POST', `/containers/${encodeURIComponent(containerId)}/exec`, {
      AttachStdout: true,
      AttachStderr: true,
      Tty: true,
      Cmd: cmd,
    });
    return res.Id;
  }

  /** Start the exec and collect output until the stream closes or times out */
  startExec(execId: string, timeoutMs = 120000): Promise<string> {
    return new Promise((resolve, reject) => {
      const payload = Buffer.from(JSON.stringify({ Detach: false, Tty: true }));
      const req = http.request(
        {
          ...this.ep,
          method: 'POST',
          path: `/exec/${execId}/start`,
          headers: { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => resolve(stripAnsi(Buffer.concat(chunks).toString('utf8'))));
          res.on('error', reject);
        },
      );
      const timer = setTimeout(() => req.destroy(new Error(`容器内命令执行超时（${Math.round(timeoutMs / 1000)}s）`)), timeoutMs);
      req.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      req.on('close', () => clearTimeout(timer));
      req.write(payload);
      req.end();
    });
  }

  /**
   * Listen to the /events container event stream (the trigger source for flow A).
   * Automatically reconnects on disconnect; returns a stop function.
   */
  streamEvents(onEvent: (e: DockerEventRaw) => void, onError: (e: Error) => void): () => void {
    const filters = encodeURIComponent(JSON.stringify({ type: ['container'] }));
    let buf = '';
    let req: http.ClientRequest | null = null;
    let closed = false;

    const connect = () => {
      req = http.request({ ...this.ep, method: 'GET', path: `/events?filters=${filters}` }, (res) => {
        res.on('data', (chunk: Buffer) => {
          buf += chunk.toString('utf8');
          let idx: number;
          while ((idx = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, idx).trim();
            buf = buf.slice(idx + 1);
            if (!line) continue;
            try {
              onEvent(JSON.parse(line) as DockerEventRaw);
            } catch {
              /* Ignore partial chunks */
            }
          }
        });
        res.on('end', () => {
          if (!closed) setTimeout(connect, 2000);
        });
      });
      req.on('error', (e) => {
        if (!closed) {
          onError(e);
          setTimeout(connect, 3000);
        }
      });
      req.end();
    };
    connect();

    return () => {
      closed = true;
      req?.destroy();
    };
  }
}

function stripAnsi(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, '');
}

export interface DockerContainerRaw {
  Id: string;
  Names: string[];
  Image: string;
  State: string;
  Status: string;
  Created: number;
  Labels?: Record<string, string>;
}

export interface DockerInspectRaw {
  Id: string;
  Name: string;
  Created: string;
  Config: { Image: string; Env: string[] | null; Cmd: string[] | null; Labels: Record<string, string> | null };
  State: { Status: string; Running: boolean; StartedAt: string };
  HostConfig: { Binds?: string[] | null; NetworkMode: string };
  Mounts: { Source: string; Destination: string; Mode: string }[];
}

export interface DockerEventRaw {
  Type: string;
  Action: string;
  status?: string;
  id: string;
  time: number;
  Actor?: { ID: string; Attributes?: Record<string, string> };
}

export const docker = new DockerEngine();
export const LOCAL_NODE_ID = 'local';
export const platformLabel = () => `${os.type()} ${os.arch()}`;
