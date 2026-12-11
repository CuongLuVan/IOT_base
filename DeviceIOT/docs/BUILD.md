# Choosing the device type

One source tree builds two devices. Set `DEVICE_SERVICE_ID` in
`config_features.h`; code, pins and timing of the other device are not compiled
(`#if DEVICE_SERVICE_ID == ...`).

| DEVICE_SERVICE_ID | Device | Board | Sensors |
|---|---|---|---|
| 2 | Dust | ESP32 Dev Module (WROOM) | PM-D4 (see docs/PM-D4.md), high-speed capture |
| 3 | People counter | ESP32C3 Dev Module | AHT10 + VL53L0X |

The "se" field sent to the server is this value; "va" differs per device
(Common.h). Sections below describe ID 3. For ID 2 select the matching ESP32
board with the Huge APP partition (`esp32:esp32:esp32:PartitionScheme=huge_app`);
the VL53L0X library is not needed.

# ID 3: ESP32-C3 Mini build

Board: **ESP32C3 Dev Module** (esp32:esp32:esp32c3).

- **USB CDC On Boot: Enabled**, otherwise the serial log is not shown on the
  Mini's USB port.
- **Partition Scheme: Huge APP (3MB No OTA/1MB SPIFFS)**: the image exceeds the
  default 1.2 MB application partition. This scheme has no OTA; use a board
  with at least 4 MB of flash.

```sh
arduino-cli compile --fqbn esp32:esp32:esp32c3:CDCOnBoot=cdc,PartitionScheme=huge_app DeviceIOT
```

Libraries (Library Manager): **VL53L0X** by Pololu. The AHT10 driver is
built in (Aht10.h), no library needed.

# Wiring (board_pins.h)

| Signal | GPIO |
|---|---|
| I2C SDA (AHT10 + VL53) | 4 |
| I2C SCL (AHT10 + VL53) | 5 |
| Pump output | 6 |
| Device 1 output | 7 |
| Device button | 10 |
| Network config button (BOOT) | 9 |

AHT10 (0x38) and VL53 (0x29) share SDA/SCL at 3.3 V.

# Sensors

- AHT10: read every 5 minutes (`AHT10_SAMPLE_INTERVAL_MS`) and published.
- VL53: polled every 50 ms. A passage is counted when the distance goes from
  above 40 cm to below 40 cm (`PASSAGE_THRESHOLD_MM`), confirmed by two
  consecutive readings. Each passage is published immediately. The counter
  starts at 0 after every reset.
- `"va"` = `humidity*100, temperature*100, distance mm, passage count, control`.
  Threshold sensor numbers: 1 humidity, 2 temperature, 3 distance, 4 count.
