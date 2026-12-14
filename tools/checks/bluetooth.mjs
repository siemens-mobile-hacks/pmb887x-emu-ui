// Pair two stock EL71v41lg91 phones through the site's /bluetooth gateway.
// PORT=8080 node tools/checks/bluetooth.mjs /path/to/EL71v41lg91.bin
import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { createHash } from "node:crypto";
import { chromium } from "playwright-core";
import { bootOwnFlash, pageCall } from "../lib/page.mjs";

const flash = process.argv[2] || process.env.TESTFLASH;
assert(flash, "Pass the path to EL71v41lg91.bin");
const browser = await chromium.launch();
const context = await browser.newContext();
const errors = [];
const transfer = process.argv.includes("--file");

async function boot() {
  const page = await context.newPage();
  const events = [], fragments = [];
  const names = [];
  let probes = 0, sockets = 0;
  page.on("request", (req) => { if (new URL(req.url()).pathname === "/bluetooth") probes++; });
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/bluetooth") return;
    sockets++;
    socket.on("framereceived", ({ payload }) => {
      // Never retain link keys or passcodes.
      // EL71v41 sends this small PNG as a single OBEX body split into
      // RFCOMM UIH frames with two length bytes, a credit and a trailing FCS.
      if (transfer && payload[0] === 2 && payload.length > 200 && payload[10] === 0xff)
        fragments.push(payload.subarray(14, -1));
      if (payload[0] === 4 && payload[1] === 7 && !payload[3])
        names.push(payload.subarray(10).toString().split("\0")[0]);
      if (payload[0] === 4) events.push([payload[1], payload[3]]);
    });
  });
  await page.goto(`http://127.0.0.1:${process.env.PORT || 8080}/`, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__uiCtx?.S);
  await page.evaluate(() => {
    window.__uiCtx.S.set.nick = "Maple";
    window.__uiCtx.pushSettings();
  });
  await bootOwnFlash(page, [flash], { startup: "ONLINE" });
  await page.waitForFunction(() => window.__qemu?._wasm_gsm_state?.() & 1,
    null, { timeout: 90000 });
  const address = () => page.evaluate(() => window.__bluetooth?.address);
  const keys = async (...codes) => {
    for (const code of codes) {
      if (code > 200) { await sleep(code); continue; }
      await pageCall(page.evaluate(async (key) => {
        window.__qemu._wasm_send_key(key, 1);
        await new Promise((resolve) => setTimeout(resolve, 140));
        window.__qemu._wasm_send_key(key, 0);
      }, code), "phone key");
      await sleep(400);
    }
  };
  const wait = async (event, status) => {
    for (let n = 0; n < 150; n++) {
      if (events.some(([e, s]) => e === event && (status == null || status === s))) return;
      await sleep(100);
    }
    throw new Error(`Missing HCI event ${event} on ${await address()}, observed ${events.map(([e]) => e)}`);
  };
  return { page, keys, address, wait, names, fragments, traffic: () => [probes, sockets] };
}

try {
  const [a, b] = await Promise.all([boot(), boot()]);
  await sleep(3000);
  for (const phone of [a, b]) assert.deepEqual(phone.traffic(), [0, 0]);
  // Menu, Settings, Connectivity, Bluetooth on, accept default name, BT settings.
  await Promise.all([a, b].map((phone) => phone.keys(96, 98, 7, 96, 1600, 60, 600, 5)));
  for (const phone of [a, b]) {
    assert.deepEqual(phone.traffic(), [1, 1]);
    phone.lease = await phone.address();
    assert(phone.lease);
  }
  assert.notEqual(a.lease, b.lease);
  await a.keys(5, 108, 108, 96); // Always visible
  if (transfer) {
    // My stuff → Pictures → Icons → beard1.png → Send → Via Bluetooth → Search
    await b.keys(62, 800, 96, 11, 600, 108, 96, 108, 108, 96, 600, 59, 108, 96,
      108, 108, 96, 600, 108, 96);
    await b.wait(7, 0);
    assert.equal(b.names[0], "Maple");
    await b.keys(900, 59, 800, 96); // Show, send to Maple
    await sleep(3200);
    await b.keys(60); // skip adding to known devices
    await a.keys(59); // accept transfer
    await a.wait(5, 0);
    await a.keys(900, 60); // skip adding to known devices
    const body = Buffer.concat(a.fragments);
    const start = body.indexOf(Buffer.from("89504e470d0a1a0a", "hex"));
    assert(start >= 0, "PNG missing from received RFCOMM frames");
    const png = body.subarray(start);
    assert.equal(png.length, 1909);
    assert.equal(createHash("sha256").update(png).digest("hex"),
      "30c80b03fabd74bc6c48440bd2812bbfab406e83e3018bac86ef078de8cf6ee3");
  } else {
    await b.keys(96, 96); // Search all
    await b.wait(7, 0); // Remote Name Request Complete
    assert.equal(b.names[0], "Maple");
    await b.keys(900, 59, 800, 59, 108, 96); // Show, Options, Trust
    for (const phone of [b, a]) {
      await phone.wait(0x16); // PIN Code Request
      await phone.keys(800, 59, 2, 3, 4, 5, 96);
    }
    for (const phone of [a, b]) {
      await phone.wait(0x18); // Link Key Notification
      await phone.wait(5, 0); // Disconnection Complete
    }
    await a.keys(1200, 59, 1800); // Add to known devices
  }
  for (const { page, lease } of [a, b]) {
    const state = await page.evaluate(() => ({
      exit: window.__ui.exit, address: window.__bluetooth?.address,
      registered: window.__qemu._wasm_gsm_state() & 1,
    }));
    assert(!state.exit, JSON.stringify(state.exit));
    assert.equal(state.address, lease);
    assert.equal(state.registered, 1);
  }
  assert.deepEqual(errors, []);
  // The receiving phone returns to its Bluetooth settings in either flow.
  await a.keys(62, 900, 96, 98, 7, 96);
  await a.page.waitForFunction(() => !window.__bluetooth?.address, null, { timeout: 8000 });
  assert.deepEqual(a.traffic(), [1, 1]);
  console.log("PASS", transfer ? "beard1.png SHA-256" : "pairing", "nickname, power gating and GSM");
} finally {
  await browser.close();
}
