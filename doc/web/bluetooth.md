# Shared Bluetooth Classic

Every supported web phone on the same gateway is within Bluetooth range of every other one. The boards on the bsp's SG2 includes (x75 and elka: the EL71, EL71 32 MiB, S75, C81, E71, M72, M81, S68, CL61 and SL75) currently include the BRF6150; the EL71 is the one the checks drive. GSM and Bluetooth can run independently or together. The browser needs no physical Bluetooth adapter.

## Try it locally

Build the web emulator with `bash platforms/web/scripts/build-qemu-wasm64.sh`. Run these commands from the repository root with Python 3.12 or newer on Linux x86-64.

```sh
python3 -m venv build/bt-env
build/bt-env/bin/pip install -r platforms/web/deploy/bluetooth/requirements.txt
build/bt-env/bin/python -B platforms/web/deploy/bluetooth/gateway.py
```

In another terminal, run `BT_GW=127.0.0.1:8765 node tools/dev/serve.mjs`. You can set `GSM_RELAY` on the same command. Without `BT_GW`, the dev server leaves the shared Bluetooth link off.

1. Open two tabs on the same site and boot an EL71 in each. Both can use the same flash. **SIM & network → Shared Bluetooth network** defaults to on. Clear it before starting to keep the handset off the shared network. The page remembers this preference across reloads.
2. On each phone, open **Settings → Connectivity → Bluetooth** and switch it on.
3. On the first, open **Bluetooth sett. → Visible t. others → Always visible**.
4. On the second, open **Bluetooth sett. → Search → All**. Choose the first phone and **Options → Trust**. Enter the same passcode on both phones and accept the prompt to add the known device.

The optional nickname in **SIM & network** supplies the default name other phones see, independently of GSM number visibility. A name entered on the handset takes precedence. If you leave the nickname empty, the phone uses its own default.

To send a file, select it in **My stuff → Options → Send → Via Bluetooth**. Search for the other phone and accept the transfer there. Received files appear in the inbox.

Visibility applies to the whole site. Turn it off when done. As with other emulator changes, retaining the phone's own pairing records requires saving the modified flash.

## Gateway and identity

When sharing is enabled on a supported board, the page attaches `-chardev wasm-bt,id=bt-hci -global brf6150.hci=bt-hci -global brf6150.hci-address-extension=on`. The page waits for the BRF6150 power signal before checking `GET /bluetooth` and opening the WebSocket. Switching Bluetooth off closes the socket and cancels retries. The Wasm engine has independent Bluetooth and GSM byte queues. The BRF6150 handles the phone UART and its chip-specific commands. A same-origin WebSocket carries H4 packets to the gateway, which creates one RootCanal controller per connection and delivers Classic radio packets between controllers. Discovery, device names, pairing prompts and services remain under firmware control.

The first binary message contains 32 random bytes stored per origin in browser local storage. The gateway derives a virtual address from their SHA-256 digest and replies with the address as text. A concurrent connection with that address gets a temporary one until it disconnects. Clearing site data changes the persistent address. With storage disabled, the identity lasts only for the page. This mechanism provides continuity, not authentication.

After the address reply the page may send one text message with the nickname, up to 16 characters. The gateway substitutes it for an empty or address-based HCI local name. Subsequent binary messages carry H4 streams. The gateway acknowledges firmware address writes while retaining the leased address. It maps controller handle zero to 0x40 because the EL71 firmware crashes on disconnection with a zero handle. A dropped socket discards the controller and active connections. The page retries automatically. Toggle Bluetooth off and on in the phone to restore its controller settings after an interruption.

## Deployment and checks

The [web Compose stack](../../platforms/web/deploy/nginx/docker-compose.yml) includes the gateway on a private network. Its nginx service forwards `/bluetooth` to port 8765. Run one gateway process for the whole site. Separate processes create separate networks. The pinned RootCanal wheel supplies the native controller library for Linux x86-64. The default limits are 64 phones total and eight per client IP. Set `BT_TRUSTED_PROXIES` to the number of forwarding proxies, two with the front proxy and one in LAN mode.

The gateway processes Bluetooth packets, including pairing and transfer data. Use a trusted server and HTTPS. Avoid sensitive data on a public instance.

```sh
build/bt-env/bin/python -B -m unittest discover -s platforms/web/deploy/bluetooth
node --test tests/unit/*.test.mjs
# With the local gateway and dev server running, on an otherwise quiet network
node tools/checks/bluetooth.mjs /path/to/EL71v41lg91.bin
node tools/checks/bluetooth.mjs /path/to/EL71v41lg91.bin --file
```

The browser check drives the English EL71v41lg91 menus, checks link key notifications and a clean disconnect on both phones, then checks GSM registration. With `--file` it sends `beard1.png` and checks the SHA-256 digest of the received PNG. Both modes check discovery by nickname and the radio power state. The gateway tests exercise H4 framing, discovery, ACL data, address reuse, concurrent tabs and invalid input.
