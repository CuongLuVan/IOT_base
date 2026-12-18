# Advanced relay: interlock, power-on state, cycle timers

Same code as DeviceIOT: `RelayPolicyCore.h` (pure logic, host tests),
`RelayPolicy.cpp` (EEPROM, task safety), applied in `TaskDevice.cpp` after the
`PortArbiter`. Full description (Vietnamese): `DeviceIOT/docs/Relay.md`.

The ESP8266 board has one output, so interlock groups (which need at least 2
ports) are always rejected. Power-on state and cycle timers work.

| command | effect |
|---|---|
| `{"com":17}` | read |
| `{"com":17,"pm":0\|1\|2,"pk":mask}` | power-on: 0 off (default), 1 ports in `pk` ON, 2 restore last state (saved at most every 15 s; only states set by a command, the button, a schedule or a countdown are saved, not cycle / threshold / on-timer edges, to spare the flash) |
| `{"com":17,"il":[m..],"dt":ms}` | interlock groups / dead time (ESP32 boards with ≥ 2 outputs) |
| `{"com":18,"id":1\|2,"po":mask,"on":s,"of":s,"en":0\|1}` | repeating ON `on` s / OFF `of` s, 1..86400 s |

Reply: `{"rc":17|18,"rs":n,"il":[..],"dt":..,"pm":..,"pk":..,"cy":[[mask,on,off,en],..]}`;
`rs` 2 = invalid, nothing changed.

EEPROM: 33-byte record at 115..147 (magic "RP", version, CRC-8). Older bytes there
never pass the check and are read as defaults. `EEPROM_SIZE` is unchanged.

Not compiled or tested on hardware yet.
