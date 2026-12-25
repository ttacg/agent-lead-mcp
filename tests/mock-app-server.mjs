// Loaded only in the test subprocess. Keep the native client and replace its RPC transport.
import { randomUUID } from 'node:crypto';
import { DshAcpClient } from '../src/acp-client.mjs';

Object.assign(DshAcpClient.prototype, {
  async start() { this.initialized = true; },
  isAlive() { return this.initialized; },
  async stop() { this.initialized = false; },
  notify() {},
  async request(method, params) {
    const { threadId } = params;
    switch (method) {
      case 'model/list': return { data: [] };
      case 'thread/start':
      case 'thread/resume': return { thread: { id: threadId || randomUUID() }, model: 'mock' };
      case 'thread/unsubscribe': return {};
      case 'turn/start':
        this.onNotification('item/agentMessage/delta', { threadId, delta: 'started' });
        return { turn: { id: threadId } };
      case 'turn/steer':
        if (params.expectedTurnId !== threadId) throw new Error('wrong turn');
        if (params.input[0].text === 'finish') {
          this.onNotification('turn/completed', { threadId, turn: { id: threadId, status: 'completed',
            items: [{ type: 'agentMessage', phase: 'final_answer', text: 'final answer' }] } });
        } else {
          this.onNotification('item/agentMessage/delta', { threadId, delta: params.input[0].text });
        }
        return { turnId: threadId };
      case 'turn/interrupt':
        setImmediate(() => this.onNotification('turn/completed', { threadId, turn: { id: threadId, status: 'interrupted' } }));
        return {};
      default: throw new Error(method);
    }
  },
});
