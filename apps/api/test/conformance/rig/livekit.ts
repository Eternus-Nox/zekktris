/** A stand-in for LiveKit's admin API: who is still in a room? */
import http from 'node:http';
import { closeServer, listen } from './ports';

export interface LiveKitRequest {
  /** GetParticipant, RemoveParticipant, … */
  method: string;
  room: string;
  identity: string;
}

export class FakeLiveKit {
  port = 0;
  /** What GetParticipant finds; `silent` never answers. */
  participant: 'there' | 'gone' | 'silent' = 'gone';
  readonly requests: LiveKitRequest[] = [];

  private readonly server = http.createServer((request, response) => {
    void this.answer(request, response);
  });

  async start(): Promise<void> {
    this.port = await listen(this.server);
  }

  async stop(): Promise<void> {
    const closed = closeServer(this.server);
    this.server.closeAllConnections();
    await closed;
  }

  /** Back to the answer every scenario starts with. */
  restore(): void {
    this.participant = 'gone';
  }

  private async answer(request: http.IncomingMessage, response: http.ServerResponse) {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const { room = '', identity = '' } = JSON.parse(Buffer.concat(chunks).toString());
    const method = request.url!.split('/').pop()!;
    this.requests.push({ method, room, identity });

    const reply = (status: number, body: unknown) => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    };
    if (method === 'RemoveParticipant') return reply(200, {});
    if (method !== 'GetParticipant') return reply(404, { code: 'bad_route', msg: method });
    if (this.participant === 'there') return reply(200, { identity, state: 'ACTIVE' });
    if (this.participant === 'gone')
      return reply(404, { code: 'not_found', msg: 'no such participant' });
  }
}
