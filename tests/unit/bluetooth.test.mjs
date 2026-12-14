import { test } from "node:test";
import assert from "node:assert/strict";
import { Bluetooth } from "../../site/features/bluetooth.js";

class Socket {
  static OPEN = 1;
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  constructor(url) { this.url = url.href; }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; this.onclose(); }
  receive(data) { this.onmessage({ data }); }
}
globalThis.WebSocket = Socket;

test("Bluetooth opens only after the lease, retries partial writes and drops stale bytes", async () => {
  const changes = [], received = [];
  let room = 1;
  const outgoing = [Uint8Array.of(1, 3, 12, 0)];
  const link = new Bluetooth({
    btReady: () => true,
    btOpen: (open) => changes.push(open),
    btTake: () => outgoing.shift(),
    btPut: (data) => {
      const n = Math.min(room, data.length);
      received.push(...data.subarray(0, n));
      room -= n;
      return n;
    },
  }, () => true, { url: new URL("https://example.org/bluetooth"), offered: async () => true });
  try {
    await link.start();
    const ws = link.socket;
    assert.equal(ws.url, "wss://example.org/bluetooth");
    ws.onopen();
    assert.equal(ws.sent[0].length, 32);
    assert.deepEqual(changes, []);
    ws.receive("02:11:22:33:44:55");
    assert.deepEqual(changes, [true]);
    assert.deepEqual([...ws.sent[1]], [1, 3, 12, 0]);
    ws.receive(Uint8Array.of(4, 14, 1).buffer);
    assert.deepEqual(received, [4]);
    room = 2;
    await link.poll();
    assert.deepEqual(received, [4, 14, 1]);
    ws.receive(Uint8Array.of(99).buffer);
    ws.close();
    link.retry = 0;
    await link.poll();
    link.socket.onopen();
    assert.deepEqual(link.socket.sent[0], ws.sent[0]);
    room = 2;
    link.socket.receive("02:11:22:33:44:55");
    ws.receive(Uint8Array.of(88).buffer);
    assert.deepEqual(received, [4, 14, 1]);
  } finally {
    link.stop();
  }
  assert.deepEqual(changes, [true, false, true, false]);
});

test("radio power gates the probe and socket, including a pending probe", async () => {
  let enabled = false, probes = 0, resolve;
  const changes = [];
  const link = new Bluetooth({
    btReady: () => enabled, btOpen: (on) => changes.push(on), btTake: () => null,
  }, () => true, {
    url: new URL("https://example.org/bluetooth"), nickname: () => " Maple ",
    offered: () => { probes++; return new Promise((r) => { resolve = r; }); },
  });
  await link.poll();
  assert.equal(probes, 0);
  enabled = true;
  const pending = link.poll();
  enabled = false;
  link.poll();
  resolve(true);
  await pending;
  assert.equal(link.socket, null);
  enabled = true;
  const next = link.poll();
  resolve(true);
  await next;
  const ws = link.socket;
  ws.onopen();
  ws.receive("02:11:22:33:44:55");
  assert.equal(ws.sent[1], "Maple");
  enabled = false;
  link.poll();
  assert.equal(ws.readyState, 3);
  assert.deepEqual(changes, [true, false]);
  link.poll();
  assert.equal(probes, 2);
});
