// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// All the real monitors of this computer on one viewer at once: a phone that said `multi` and `all` in its screen.policy.
// Stream 0 is the one there always was. While it mirrors, each other monitor goes out on a stream of its own, `ch` 1 to 3
// (shared/screen-ch.js), with what carries the picture and the input of any stream (screens.h). A viewer that doesn't say
// all gets what it always got. Streams the sharing map gave (screenset.h) are left alone.
// engine/test/screenall.cpp checks it.
#pragma once
#include "pcscreen.h"
#include <algorithm>

namespace td {

class ScreenAll {
public:
  struct Hooks {
    std::function<ScreenUnit &(int ch)> unit;        // made when it's first needed
    std::function<const ScreenUnit *(int ch)> there; // or null
  };
  explicit ScreenAll(Hooks h) : h_(std::move(h)) {}

  // After a policy, another mode or a change of the monitors. wants: its viewer asks for all, and stream 0 mirrors `main`.
  void sync(bool wants, const std::string &main, std::vector<ScreenDisplay> all) {
    std::vector<std::string> want;
    if (wants && all.size() > 1) {
      std::sort(all.begin(), all.end(), [](const auto &a, const auto &b) { return std::tie(a.x, a.y, a.id) < std::tie(b.x, b.y, b.id); });
      for (const auto &d : all) if (d.id != main && want.size() < size_t(ScreenSet::kMore)) want.push_back(d.id);
    }
    for (auto it = mine_.begin(); it != mine_.end();) {
      ScreenUnit &u = h_.unit(it->first);
      const bool still = u.mode() == "mirror" && u.monitor() == it->second; // else it was switched off, or the map gave it another
      if (still && std::find(want.begin(), want.end(), it->second) != want.end()) {
        u.sendState(); // it may have moved on the desktop; what's the same isn't said again
        ++it;
        continue;
      }
      u.part(false);
      if (still) u.place("", ""), u.setMode("off"), u.sendState();
      it = mine_.erase(it);
    }
    for (const std::string &id : want) {
      int free = 0;
      bool shown = false;
      for (int ch = ScreenSet::kMore; ch > 0; ch--) {
        const ScreenUnit *u = h_.there(ch);
        if (!u || u->mode() == "off") free = ch;
        else shown |= u->monitor() == id;
      }
      if (shown || !free) continue;
      ScreenUnit &u = h_.unit(free);
      mine_[free] = id;
      u.part(true), u.place(id, ""), u.setMode("mirror"), u.sendState();
    }
  }
  const std::map<int, std::string> &mine() const { return mine_; } // ch -> the monitor

private:
  const Hooks h_;
  std::map<int, std::string> mine_;
};

} // namespace td
