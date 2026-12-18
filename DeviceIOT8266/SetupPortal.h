#pragma once

// Pages of the setup access point (setup_wifi.html, config.html, the admin
// "DeviceCertificateSetup" page). Both take a form field data=<JSON>:
//   POST /setup  MQTT settings + TLS / mTLS PEMs (+ message-auth key): stored
//                in one EEPROM commit, then WifiMode::ApPortal and restart.
//                Hotspot mode only (WiFi.getMode() == WIFI_AP): not registered
//                on the fallback access point of the station (WIFI_AP_STA),
//                and refused with 403 "setup_requires_hotspot_mode" otherwise.
//                Reply {"success":true,...} or {"success":false,"error":...}.
//   ANY  /wifi   {"ssid","password"}: stored, WifiMode::Station and restart.
//                Reply: the stored MQTT identity for web_manager.
//   ANY  /       {"data":true,"device":...,"mode":"configuration"}.
//
// This file is identical in DeviceIOT and DeviceIOT8266 (tools/check_shared_files.sh).

#include "PlatformCompat.h"

namespace setup_portal {

// withSetup: also /setup (hotspot mode only, http_server::Routes::SetupPortal).
void registerRoutes(DeviceWebServer& server, bool withSetup);

}  // namespace setup_portal
