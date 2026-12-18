#pragma once

// DeviceIOT wiring and output ports, selected by DEVICE_SERVICE_ID
// (config_features.h):
//   DEVICE_SERVICE_DUST             ESP32-WROOM-32 DevKit V1 + PM-D4
//   DEVICE_SERVICE_PEOPLE_COUNTER   ESP32-C3 Mini + AHT10 + VL53L0X
// The pins of the other device are not defined, so they cannot be mixed up.

#if DEVICE_SERVICE_ID == DEVICE_SERVICE_DUST
// ===== Dust device: ESP32-WROOM-32 DevKit V1 ================================

// Outputs. Bit n of every port byte (device_port, "value", "mask") drives one
// output; bit0 = pump, bit1 = device 1.
#define OUTPUT_PUMP_PIN 22
#define OUTPUT_DEVICE_1_PIN 23
// Outputs that physically exist; every command is masked with this.
#define DEVICE_OUTPUT_MASK 0x03
// Ports schedules, threshold rules and countdowns may drive.
#define AUTOMATION_PORT_MASK DEVICE_OUTPUT_MASK
// Output toggled by the device button (the pump).
#define BUTTON_TOGGLE_PORT_MASK 0x01

#if (BUTTON_TOGGLE_PORT_MASK & ~DEVICE_OUTPUT_MASK) != 0
#error "The device button must toggle an existing output."
#endif

// Device button: a 1-2 s press toggles BUTTON_TOGGLE_PORT_MASK (TaskDevice).
#define DEVICE_BUTTON_PIN 14
// Network configuration button (GPIO0 / BOOT): a long press selects the Wi-Fi
// mode (TaskNetwork). A different button from DEVICE_BUTTON_PIN.
#define NETWORK_CONFIG_BUTTON_PIN 0
#define INPUT_PULLUP_PIN 13

// PM-D4 dust sensor on UART2 (Serial2). UART0 is the console, and the default
// UART1 pins (26/27) belong to the high-speed IMU bus. Wire PM-D4 PIN5 (TXD)
// to GPIO16. GPIO17 is ESP32 TX and connects to PM-D4 PIN4 (RXD); PM-D4 has
// no documented UART command packet in its datasheet, so it is reserved for
// future vendor-documented commands and is not written by this firmware.
// PM-D4 PIN6/PIN7 are NC and PIN8 is its optional PWM output: leave all three
// open. Power PIN1 from 5 V and connect PIN2 to GND. Wire PIN3 (SLEEP) to
// GPIO32: LOW sleeps the sensor; HIGH wakes it for a scheduled measurement.
#define PMD4_SERIAL Serial2
#define PMD4_RX_PIN 16
#define PMD4_TX_PIN 17
#define PMD4_SLEEP_PIN 32
#define PMD4_SERIAL_BAUD_RATE 9600
// IR LED driver (transistor + IR LED) for SUPPORT_IR_AC. GPIO4 is free on this board.
#define IR_AC_SEND_PIN 4
// Only PM-D4 readings are valid in this build. The wire-format positions stay
// backward compatible: dust AQI, PM2.5, PM10 and PM1 are positions 3..6.
#define THRESHOLD_SENSOR_COUNT 6

#elif DEVICE_SERVICE_ID == DEVICE_SERVICE_PEOPLE_COUNTER
// ===== People counter: ESP32-C3 Mini ========================================
// GPIO2, GPIO8 and GPIO9 are strapping pins and GPIO18/19 are USB: only GPIO9
// (the BOOT button) is used here.

// Outputs. Bit n of every port byte (device_port, "value", "mask") drives one
// output; bit0 = pump, bit1 = device 1.
#define OUTPUT_PUMP_PIN 6
#define OUTPUT_DEVICE_1_PIN 7
// Outputs that physically exist; every command is masked with this.
#define DEVICE_OUTPUT_MASK 0x03
// Ports schedules, threshold rules and countdowns may drive.
#define AUTOMATION_PORT_MASK DEVICE_OUTPUT_MASK
// Output toggled by the device button (the pump).
#define BUTTON_TOGGLE_PORT_MASK 0x01

#if (BUTTON_TOGGLE_PORT_MASK & ~DEVICE_OUTPUT_MASK) != 0
#error "The device button must toggle an existing output."
#endif

// Device button: a 1-2 s press toggles BUTTON_TOGGLE_PORT_MASK (TaskDevice).
#define DEVICE_BUTTON_PIN 10
// Network configuration button (GPIO9 / BOOT): a long press selects the Wi-Fi
// mode (TaskNetwork). A different button from DEVICE_BUTTON_PIN.
#define NETWORK_CONFIG_BUTTON_PIN 9
#define INPUT_PULLUP_PIN 3

// I2C bus shared by the AHT10 (temperature / humidity, address 0x38) and the
// VL53 distance sensor (address 0x29). Both run at 3.3 V; wire SDA to GPIO4 and
// SCL to GPIO5. Most breakout boards already carry the pull-up resistors.
#define I2C_SDA_PIN 4
#define I2C_SCL_PIN 5
#define I2C_CLOCK_HZ 400000
// IR LED driver (transistor + IR LED) for SUPPORT_IR_AC. GPIO1 is free (not a
// strapping or USB pin) on the ESP32-C3 Mini.
#define IR_AC_SEND_PIN 1
// Sensor numbers of the wire format ("va" and threshold rules):
// 1 humidity x100, 2 temperature x100, 3 distance mm, 4 passage count.
#define THRESHOLD_SENSOR_COUNT 4

#endif  // DEVICE_SERVICE_ID

// SX127x LoRa (SUPPORT_LORA) on the default VSPI bus.
#define LORA_FREQUENCY_HZ 915E6L
#define LORA_CS_PIN 5
#define LORA_RESET_PIN 14  // Shares GPIO14 with DEVICE_BUTTON_PIN: rewire one before enabling SUPPORT_LORA.
#define LORA_IRQ_PIN 2
#define LORA_BUFFER_SIZE 255
#define LORA_MAX_PAYLOAD_SIZE 255

// LoRa uses the default VSPI pins (18/19/23), which the ADS8866 capture bus
// (adsSPI on VSPI, TaskSensor) and OUTPUT_DEVICE_1_PIN also use.
#if SUPPORT_LORA
#error "SUPPORT_LORA on ESP32 conflicts with the ADS8866 VSPI bus and OUTPUT_DEVICE_1_PIN: move LoRa to other pins first."
#endif

#if SUPPORT_LORA && (LORA_RESET_PIN == DEVICE_BUTTON_PIN || LORA_CS_PIN == DEVICE_BUTTON_PIN || \
                     LORA_IRQ_PIN == DEVICE_BUTTON_PIN)
#error "A LoRa pin is wired to the device button."
#endif

// High-speed capture (dust device only). Reassign these pins if they conflict with the board wiring.
#if SUPPORT_HIGH_SPEED_CAPTURE
#define HS_ADC_PIN 34
#define HS_ICM_SCK_PIN 25
#define HS_ICM_MISO_PIN 26
#define HS_ICM_MOSI_PIN 27
#define HS_ICM_CS_PIN 33
#define HS_ICM_SPI_HZ 8000000
#define HS_ADS_SCK_PIN 18
#define HS_ADS_MISO_PIN 19
#define HS_ADS_CNV_PIN 21
#define HS_ADS_SPI_HZ 16000000
#endif
