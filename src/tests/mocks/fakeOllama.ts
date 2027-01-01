import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Chat {
  model: string;
  stream: boolean;
  format: unknown;
  messages: { role: string; content: string }[];
}

/** Fake Ollama: reply(i) is the model's text for request i; a number is an HTTP status; null never answers. */
export async function fakeOllama(reply: (i: number) => string | number | null, delayMs = 0) {
  const requests: Chat[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => (raw += chunk));
    req.on('end', () => {
      if (req.method !== 'POST' || req.url !== '/api/chat') return void res.writeHead(404).end();
      const out = reply(requests.length);
      requests.push(JSON.parse(raw) as Chat);
      if (out === null) return;
      setTimeout(() => {
        if (typeof out === 'number') return void res.writeHead(out).end('boom');
        res.end(JSON.stringify({ message: { role: 'assistant', content: out } }));
      }, delayMs);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  };
  return { host, baseUrl: `http://${host}`, requests, close };
}
