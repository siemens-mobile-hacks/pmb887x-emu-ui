import asyncio
import unittest

from websockets.asyncio.client import connect
from websockets.asyncio.server import serve
from websockets.exceptions import InvalidStatus

import gateway


class Network(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.server = await serve(gateway.connect, "127.0.0.1", 0, process_request=gateway.request)
        self.origin = "http://127.0.0.1:%d" % self.server.sockets[0].getsockname()[1]
        self.url = self.origin.replace("http:", "ws:") + "/bluetooth"
        self.timer = asyncio.create_task(gateway.tick())

    async def asyncTearDown(self):
        self.server.close()
        await self.server.wait_closed()
        self.timer.cancel()
        self.assertFalse(gateway.phones)

    async def phone(self):
        ws = await connect(self.url, origin=self.origin)
        await ws.send(bytes(range(32)))
        addr = bytes.fromhex((await ws.recv()).replace(":", ""))[::-1]
        await ws.send(b'\x01\x03')
        await ws.send(bytes.fromhex("0c00 0101fc0703000000000000 01091000"))
        self.assertEqual(await ws.recv(), bytes.fromhex("040e0401030c00"))
        self.assertEqual(await ws.recv(), bytes.fromhex("040e050101fc0003"))
        self.assertEqual(await ws.recv(), bytes.fromhex("040e0a01091000") + addr)
        return ws, addr

    async def test_network(self):
        async with asyncio.timeout(10):
            a, first = await self.phone()
            b, second = await self.phone()
            self.assertNotEqual(first, second)
            await b.send(bytes.fromhex("011a0c0103"))
            self.assertEqual((await b.recv())[-1], 0)
            await a.send(bytes.fromhex("01010405338b9e0200"))
            self.assertEqual((await a.recv())[1], 15)
            self.assertEqual((await a.recv())[4:10], second)
            while (await a.recv())[1] != 1:
                pass
            await a.send(bytes.fromhex("0105040d") + second + bytes.fromhex("18cc0100000001"))
            self.assertEqual((await a.recv())[1], 15)
            self.assertEqual((await b.recv())[3:9], first)
            await b.send(bytes.fromhex("01090407") + first + b'\x01')
            self.assertEqual((await b.recv())[1], 15)
            connected = await a.recv()
            self.assertEqual(connected[1:4], b'\x03\x0b\x00')
            self.assertEqual((await b.recv())[1:4], b'\x03\x0b\x00')
            handle = int.from_bytes(connected[4:6], 'little') | 0x2000
            await a.send(b'\x02' + handle.to_bytes(2, 'little') + bytes.fromhex("080004004000") + b'test')
            self.assertEqual((await b.recv())[-4:], b'test')
            await a.close()
            await asyncio.sleep(.03)
            _, again = await self.phone()
            self.assertEqual(again, first)

    async def test_wrong_origin(self):
        with self.assertRaises(InvalidStatus):
            await connect(self.url, origin="https://example.com")

    async def test_invalid_stream_does_not_disconnect_peer(self):
        async with asyncio.timeout(5):
            good, _ = await self.phone()
            bad, _ = await self.phone()
            await bad.send(bytes.fromhex("020000ffff"))
            await bad.wait_closed()
            self.assertEqual(bad.close_code, 1008)
            await good.send(bytes.fromhex("01030c00"))
            self.assertEqual(await good.recv(), bytes.fromhex("040e0401030c00"))

    def test_handles(self):
        # H4 type byte omitted. ACL flag bits and packet counts survive.
        acl = bytes.fromhex("0020040000000100")
        mapped = gateway.controller_packet(2, acl)
        self.assertEqual(mapped[0:2], b'\x40\x20')
        self.assertEqual(gateway.translate_handle(mapped), acl)
        event = bytes.fromhex("1309020000030001000200")
        self.assertEqual(gateway.controller_packet(4, event), bytes.fromhex("1309024000030001000200"))
        self.assertEqual(gateway.controller_packet(4, bytes.fromhex("050400000013")),
                         bytes.fromhex("050400400013"))
