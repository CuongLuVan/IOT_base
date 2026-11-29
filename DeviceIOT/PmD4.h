#pragma once

#include <stddef.h>
#include <stdint.h>

// PM-D4 UART frame decoder.  The sensor continuously transmits 32-byte
// frames: 42 4D 00 1C, 13 16-bit values, then a big-endian checksum.
// This class has no Arduino dependency so its framing and checksum handling
// can be unit tested on the host.
namespace pmd4 {

struct Reading {
    uint16_t pm1_0;
    uint16_t pm2_5;
    uint16_t pm10;
};

class Parser {
public:
    void reset() { used_ = 0; }

    // Feeds one UART byte. Returns true only for a complete, checksum-valid
    // PM-D4 frame and writes its three mass concentrations in ug/m3.
    bool push(uint8_t value, Reading& reading)
    {
        if (used_ == 0) {
            if (value == kStart1) frame_[used_++] = value;
            return false;
        }

        if (used_ == 1) {
            if (value == kStart2) {
                frame_[used_++] = value;
            } else {
                // A new 0x42 can be the first byte of the next frame.
                used_ = value == kStart1 ? 1 : 0;
                if (used_ == 1) frame_[0] = value;
            }
            return false;
        }

        frame_[used_++] = value;
        if (used_ == 4 && (frame_[2] != 0 || frame_[3] != kDataLength)) {
            resetFor(value);
            return false;
        }
        if (used_ != kFrameSize) return false;

        uint16_t checksum = 0;
        for (size_t i = 0; i < kChecksumOffset; ++i) checksum += frame_[i];
        const uint16_t received = wordAt(kChecksumOffset);
        if (checksum == received) {
            reading.pm1_0 = wordAt(4);
            reading.pm2_5 = wordAt(6);
            reading.pm10 = wordAt(8);
            used_ = 0;
            return true;
        }
        resetFor(value);
        return false;
    }

private:
    static constexpr uint8_t kStart1 = 0x42;
    static constexpr uint8_t kStart2 = 0x4D;
    static constexpr uint8_t kDataLength = 28;
    static constexpr size_t kFrameSize = 32;
    static constexpr size_t kChecksumOffset = 30;

    uint16_t wordAt(size_t offset) const
    {
        return static_cast<uint16_t>(static_cast<uint16_t>(frame_[offset]) << 8) | frame_[offset + 1];
    }

    void resetFor(uint8_t value)
    {
        used_ = value == kStart1 ? 1 : 0;
        if (used_ == 1) frame_[0] = value;
    }

    uint8_t frame_[kFrameSize] = {};
    size_t used_ = 0;
};

}  // namespace pmd4
