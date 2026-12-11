#pragma once

#include <stdint.h>

// Entry counter for a distance sensor (VL53) that looks across a doorway.
// One passage = the distance was above the threshold (nobody in front of the
// sensor) and then drops below it (somebody crossed the beam).
//
// A side only counts after kConfirmSamples identical readings in a row, so a
// single noisy sample cannot add a passage. A reading exactly on the threshold
// belongs to neither side. No Arduino dependency: unit tested on the host.
namespace passage {

class Counter {
public:
    static constexpr uint8_t kConfirmSamples = 2;

    explicit Counter(uint16_t thresholdMm = 400) : thresholdMm_(thresholdMm) {}

    void reset()
    {
        side_ = Side::Unknown;
        candidate_ = Side::Unknown;
        streak_ = 0;
    }

    // Feed one valid distance in mm. Returns true when this sample completes a
    // passage (far -> near).
    bool update(uint16_t distanceMm)
    {
        Side seen;
        if (distanceMm > thresholdMm_) {
            seen = Side::Far;
        } else if (distanceMm < thresholdMm_) {
            seen = Side::Near;
        } else {
            return false;
        }

        if (seen != candidate_) {
            candidate_ = seen;
            streak_ = 1;
        } else if (streak_ < kConfirmSamples) {
            ++streak_;
        }
        if (streak_ < kConfirmSamples || candidate_ == side_) return false;

        const bool passed = side_ == Side::Far && candidate_ == Side::Near;
        side_ = candidate_;
        return passed;
    }

private:
    enum class Side : uint8_t { Unknown, Far, Near };

    uint16_t thresholdMm_;
    Side side_ = Side::Unknown;
    Side candidate_ = Side::Unknown;
    uint8_t streak_ = 0;
};

}  // namespace passage
