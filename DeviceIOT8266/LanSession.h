#pragma once

// LAN session HTTP routes and the shared failure lockout (LanSession.cpp,
// docs/LanControl.md "Phiên LAN").
//
// This file is identical in DeviceIOT and DeviceIOT8266 (tools/check_shared_files.sh).

#include "define_All.h"

#if ENABLE_LAN_SESSION
#include "HttpServer.h"

namespace lan_session {
// POST /lan/hello, /lan/login, /lan/s, /lan/logout (+ CORS preflight).
void registerRoutes(DeviceWebServer& server);
// When locked: answers 429 {"error":"locked","retry":s} and returns true.
bool rejectWhenLocked();
// Wrong / right "pa" on the legacy /lan and /control routes (shared lockout).
void recordPasswordFailure();
void recordPasswordSuccess();
// The device password changed: close every session.
void resetSessions();
}  // namespace lan_session
#endif
