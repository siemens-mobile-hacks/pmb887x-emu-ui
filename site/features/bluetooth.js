// One BRF6150 H4 stream per phone. Only the initial profile and address
// exchange is message-oriented. Everything else is a byte stream.
const PROFILE = "bluetooth-profile";
const MAX_QUEUE = 256 * 1024;
let cached;

function loadProfile() {
  if (cached) return cached;
  let hex;
  try { hex = localStorage.getItem(PROFILE); } catch {}
  if (/^[\da-f]{64}$/.test(hex ?? "")) {
    return cached = Uint8Array.from(hex.match(/../g), (pair) => parseInt(pair, 16));
  }
  cached = crypto.getRandomValues(new Uint8Array(32));
  try { localStorage.setItem(PROFILE, Array.from(cached, (n) => n.toString(16).padStart(2, "0")).join("")); } catch {}
  return cached;
}

async function profile() {
  // Serialize the first visit across tabs. The gateway handles concurrent
  // leases and never overwrites the browser's persistent identity.
  try { return await navigator.locks.request(PROFILE, loadProfile); }
  catch { return loadProfile(); }
}

async function bluetoothOffered() {
  try {
    const res = await fetch("bluetooth", { cache: "no-store", signal: AbortSignal.timeout(2000) });
    return res.ok && (await res.json()).bluetooth === true;
  } catch { return false; }
}

export class Bluetooth {
  constructor(emu, alive, { url = new URL("bluetooth", location.href),
    nickname = () => "", offered = bluetoothOffered } = {}) {
    this.nickname = nickname;
    this.offered = offered;
    this.emu = emu;
    this.alive = alive;
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    this.url = url;
    this.address = null;
    this.socket = null;
    this.delay = 1000;
    this.retry = 0;
    this.pending = [];
    this.queued = 0;
  }

  start() {
    this.timer = setInterval(() => this.poll(), 10);
    return this.poll();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.disconnect();
  }

  disconnect() {
    this.attempt = null;
    const socket = this.socket;
    this.socket = null;
    socket?.close();
    if (this.address && this.alive()) this.emu.btOpen(false);
    this.address = null;
    this.pending = [];
    this.queued = 0;
  }

  powered() {
    return !this.stopped && this.alive() && this.emu.btReady();
  }

  async connect() {
    const attempt = this.attempt = {};
    const available = await this.offered();
    if (this.attempt !== attempt || !this.powered()) return;
    if (!available) {
      this.attempt = null;
      this.retry = Date.now() + 30000;
      return;
    }
    const identity = await profile();
    if (this.attempt !== attempt || !this.powered()) return;
    this.attempt = null;
    const ws = this.socket = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      if (this.socket === ws && this.powered()) ws.send(identity);
    };
    ws.onmessage = ({ data }) => {
      if (this.socket !== ws || !this.powered()) return;
      if (!this.address) {
        if (typeof data !== "string" || !/^02(:[0-9a-f]{2}){5}$/.test(data)) return ws.close();
        this.address = data;
        this.delay = 1000;
        const name = this.nickname().trim();
        if (name) ws.send(name);
        this.emu.btOpen(true);
      } else {
        if (!(data instanceof ArrayBuffer) || this.queued + data.byteLength > MAX_QUEUE) return ws.close();
        this.pending.push(new Uint8Array(data));
        this.queued += data.byteLength;
      }
      this.poll();
    };
    ws.onclose = () => {
      if (this.socket !== ws) return;
      this.disconnect();
      this.retry = Date.now() + this.delay;
      this.delay = Math.min(30000, this.delay * 2);
    };
  }

  poll() {
    if (!this.alive()) return this.stop();
    if (!this.powered()) {
      if (this.socket || this.attempt) this.disconnect();
      this.retry = 0;
      this.delay = 1000;
      return;
    }
    if (!this.socket && !this.attempt && Date.now() >= this.retry) return this.connect();
    if (!this.address || this.socket?.readyState !== WebSocket.OPEN) return;
    while (this.pending.length) {
      const data = this.pending[0];
      const n = this.emu.btPut(data.subarray(0, 4096));
      this.queued -= n;
      if (n === data.length) this.pending.shift();
      else {
        this.pending[0] = data.subarray(n);
        if (n < 4096) break;
      }
    }
    while (this.socket.bufferedAmount < MAX_QUEUE) {
      const data = this.emu.btTake();
      if (!data) break;
      this.socket.send(data);
    }
  }
}
