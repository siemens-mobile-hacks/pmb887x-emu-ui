"""One virtual Bluetooth Classic radio network per gateway process."""
import asyncio
import ctypes as c
import hashlib
import os
import secrets
from http import HTTPStatus
from urllib.parse import urlsplit

from rootcanal.binaries import get_package_binary_resource_path
from rootcanal.packets import hci
from websockets.asyncio.server import serve
from websockets.exceptions import ConnectionClosed

# RootCanal's controller ABI (rootcanal/controller.py). Keep HCI and link
# packets binary, including embedded zeros. Each call runs on the event loop.
rc = c.CDLL(get_package_binary_resource_path("librootcanal_ffi.so"))
HCI = c.CFUNCTYPE(None, c.c_void_p, c.c_int, c.c_void_p, c.c_size_t)
LINK = c.CFUNCTYPE(None, c.c_void_p, c.c_void_p, c.c_size_t, c.c_int, c.c_int)
DISTANCE = c.CFUNCTYPE(c.c_uint, c.c_void_p, c.c_void_p)
distance = DISTANCE(lambda a, b: 100)
rc.ffi_controller_new.restype = c.c_void_p
rc.ffi_controller_new.argtypes = [c.c_char_p, HCI, LINK, c.c_void_p, DISTANCE,
                                  c.c_void_p, c.c_void_p, c.c_size_t]
for name, args in {
    "delete": [], "tick": [],
    "receive_hci": [c.c_int, c.c_char_p, c.c_int],
    "receive_ll": [c.c_char_p, c.c_int, c.c_int, c.c_int],
}.items():
    fn = getattr(rc, "ffi_controller_" + name)
    fn.argtypes = [c.c_void_p, *args]
    fn.restype = None

phones = {}
MAX_PHONES = 64
MAX_FRAME = 1030  # QEMU HCI_MAX_FRAME_SIZE
PROXIES = int(os.getenv("BT_TRUSTED_PROXIES", "1"))


def lease(profile):
    # No profile database. A second tab can't displace an active controller.
    addr = b'\x02' + hashlib.sha256(profile).digest()[:5]
    while addr in phones:
        addr = b'\x02' + secrets.token_bytes(5)
    return addr


def translate_handle(data, offset=0):
    # EL71 uses zero for an empty connection slot. Swap RootCanal's
    # first handle with 0x40, preserving ACL and SCO flag bits.
    if len(data) >= offset + 2 and data[offset] in (0, 0x40) and not data[offset + 1] & 15:
        return data[:offset] + bytes([data[offset] ^ 0x40]) + data[offset + 1:]
    return data


def controller_packet(kind, data):
    if kind in (2, 3):
        return translate_handle(data)
    if kind != 4:
        return data
    if data[0] == 0x13:  # Number Of Completed Packets
        for offset in range(3, len(data), 4):
            data = translate_handle(data, offset)
        return data
    try:
        event = hci.Event.parse_all(data)
    except Exception:
        return data
    if getattr(event, "connection_handle", None) in (0, 0x40):
        event.connection_handle ^= 0x40
        return event.serialize()
    return data


class Phone:
    def __init__(self, ws, profile):
        self.ws = ws
        self.address = lease(profile)
        self.out = asyncio.Queue(256)
        self.nickname = b""
        self.pending = bytearray()
        self.credit = 2000
        self.loop = asyncio.get_running_loop()
        self.last = self.loop.time()
        self.hci_cb = HCI(self.on_hci)
        self.link_cb = LINK(self.on_link)
        self.handle = rc.ffi_controller_new(self.address[::-1], self.hci_cb, self.link_cb,
                                            None, distance, None, None, 0)
        if not self.handle:
            raise RuntimeError("RootCanal controller creation failed")
        phones[self.address] = self

    def close(self):
        del phones[self.address]
        rc.ffi_controller_delete(self.handle)
        self.handle = None
        self.hci_cb = self.link_cb = None

    def emit(self, data):
        if self.out.full():
            self.ws.transport.abort()
        else:
            self.out.put_nowait(data)

    def on_hci(self, _, kind, ptr, size):
        self.emit(bytes([kind]) + controller_packet(kind, c.string_at(ptr, size)))

    def on_link(self, _, ptr, size, phy, power):
        # Deliver after the C callback returns. Responses may themselves
        # generate link traffic. RootCanal handles addressing and visibility.
        if phy == 1:
            self.loop.call_soon(self.broadcast, c.string_at(ptr, size))

    def broadcast(self, packet):
        if self.handle:
            for peer in phones.values():
                if peer is not self:
                    rc.ffi_controller_receive_ll(peer.handle, packet, len(packet), 1, -40)

    def feed(self, data):
        # WebSocket chunks can split or combine H4 packets.
        # Bound work per sender on the shared event loop.
        now = self.loop.time()
        self.credit = min(2000, self.credit + 2000 * (now - self.last))
        self.last = now
        buf = self.pending
        buf.extend(data)
        while buf:
            kind = buf[0]
            if kind not in (1, 2, 3):
                raise ValueError("expected command, ACL or SCO")
            header = 5 if kind == 2 else 4
            if len(buf) < header:
                break
            end = header + int.from_bytes(buf[3:header], "little")
            if end > MAX_FRAME:
                raise ValueError("oversized packet")
            if len(buf) < end:
                break
            self.credit -= 1
            if self.credit < 0:
                raise ValueError("packet rate exceeded")
            packet = bytes(buf[1:end])
            del buf[:end]
            if kind == 1:
                # Acknowledge BRF6150's address write, retaining the leased
                # controller address. Read_BD_ADDR goes to RootCanal.
                if packet.startswith(b'\x01\xfc\x07\x03'):
                    self.emit(bytes.fromhex("04 0e 05 01 01 fc 00 03"))
                    continue
                opcode = int.from_bytes(packet[:2], 'little')
                if opcode == 0x0c13 and len(packet) == 251 and self.nickname:
                    # The EL71 first writes a blank name, then its hex address.
                    # An explicit name entered on the handset takes precedence.
                    name = packet[3:].split(b'\0', 1)[0].lower()
                    if name in (b"", self.address.hex().encode()):
                        packet = packet[:3] + self.nickname.ljust(248, b'\0')
                if opcode >> 10 not in (1, 2) and opcode not in {
                    0x0c03, 0x0c13, 0x0c14, 0x0c19, 0x0c1a, 0x0c1f, 0x0c20,
                    0x0c23, 0x0c24, 0x0c37, 0x0c44, 0x0c45, 0x1009, 0x1405,
                }:
                    self.emit(b'\x04\x0e\x04\x01' + packet[:2] + b'\x01')
                    continue
                try:
                    command = hci.Command.parse_all(packet)
                except Exception as exc:
                    raise ValueError("invalid command") from exc
                if hasattr(command, "connection_handle"):
                    packet = translate_handle(packet, 3)
            else:
                packet = translate_handle(packet)
            rc.ffi_controller_receive_hci(self.handle, kind, packet, len(packet))

    async def write(self):
        while True:
            await self.ws.send(await self.out.get())


async def tick():
    while True:
        await asyncio.sleep(0.005)
        for phone in phones.values():
            rc.ffi_controller_tick(phone.handle)


def busy(ws):
    return len(phones) >= MAX_PHONES or sum(
        phone.ws.client_ip == ws.client_ip for phone in phones.values()
    ) >= 8


def request(ws, req):
    if req.path != "/bluetooth":
        return ws.respond(HTTPStatus.NOT_FOUND, "Unknown endpoint")
    if not req.headers.get("Upgrade"):
        res = ws.respond(HTTPStatus.OK, '{"bluetooth":true}')
        res.headers["Cache-Control"] = "no-store"
        return res
    origin = urlsplit(req.headers.get("Origin", ""))
    if origin.scheme not in ("http", "https") or origin.netloc != req.headers.get("Host"):
        return ws.respond(HTTPStatus.FORBIDDEN, "Wrong origin")
    chain = req.headers.get("X-Forwarded-For", "").split(",")
    forwarded = chain[-PROXIES].strip() if 0 < PROXIES <= len(chain) else ""
    ws.client_ip = forwarded or ws.remote_address[0]
    if busy(ws):
        return ws.respond(HTTPStatus.SERVICE_UNAVAILABLE, "Network busy")


async def connect(ws):
    try:
        profile = await asyncio.wait_for(ws.recv(), timeout=5)
        if not isinstance(profile, bytes) or len(profile) != 32:
            return await ws.close(1008, "Expected profile")
        if busy(ws):
            return await ws.close(1013, "Network busy")
        phone = Phone(ws, profile)
        writer = asyncio.create_task(phone.write())
        try:
            await ws.send(phone.address.hex(":"))
            first = True
            async for data in ws:
                if first and isinstance(data, str) and len(data) <= 16 and data.isprintable():
                    phone.nickname = data.strip().encode()
                    first = False
                    continue
                first = False
                if not isinstance(data, bytes):
                    raise ValueError("expected H4 bytes")
                phone.feed(data)
        finally:
            phone.close()
            writer.cancel()
            await asyncio.gather(writer, return_exceptions=True)
    except (ValueError, TimeoutError):
        await ws.close(1008, "Invalid Bluetooth stream")
    except ConnectionClosed:
        pass


async def main():
    async with serve(connect, os.getenv("BT_HOST", "127.0.0.1"), 8765,
                     process_request=request, compression=None, max_size=16384, max_queue=16):
        await tick()


if __name__ == "__main__":
    asyncio.run(main())
