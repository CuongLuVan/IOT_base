# PM-D4 particle sensor

The firmware receives PM-D4 measurements over UART2 at 9600 baud, 8 data bits,
no parity and one stop bit. It validates the sensor's 32-byte `0x42 0x4D`
frames and checksum before accepting a sample. PM1.0, PM2.5 and PM10 are
extracted as unsigned 16-bit concentrations in `ug/m3`.

## Wiring

| PM-D4 pin | Connect to |
| --- | --- |
| 1 VCC | Regulated 5 V supply |
| 2 GND | ESP32 GND |
| 3 SLEEP | ESP32 GPIO32 (`PMD4_SLEEP_PIN`); LOW = sleep, HIGH = active |
| 4 RXD | ESP32 GPIO17 (`PMD4_TX_PIN`), reserved for documented future commands |
| 5 TXD | ESP32 GPIO16 (`PMD4_RX_PIN`) |
| 6 NC | Leave open |
| 7 NC | Leave open |
| 8 PWM | Leave open; UART is used instead |

The PM-D4 UART signals are 3.3 V TTL. Do not connect the sensor's 5 V power
pin to the ESP32 3.3 V rail.

## Export

The sensor is normally put to sleep. Every five minutes the firmware drives
SLEEP HIGH, waits five seconds (the datasheet's specified response time is at
most three seconds), accepts one checksum-valid UART frame, exports it, then
drives SLEEP LOW again. This build has DHT11 and LoRa locked off. The existing
`va` field keeps its backward-compatible layout; its first two values are
always `0` (humidity and temperature), and the PM-D4 values are:

`humidity*100, temperature*100, PM2.5 AQI, PM2.5 ug/m3, PM10 ug/m3, PM1.0 ug/m3, control`
