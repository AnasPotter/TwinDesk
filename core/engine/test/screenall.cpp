// TwinDesk — Copyright (C) 2026 inukaasith. GPL-3.0, see LICENSE.
// screenall.h: which monitor goes on which stream as a phone asks for all of them, one is unplugged, stream 0 shows another,
// and the sharing map takes one over.
#include "../screenall.h"
#include <cstdio>
#include <memory>

using namespace td;

namespace {
struct Fake final : ScreenUnit {
  std::string m = "off", at, there;
  bool one = false;
  int states = 0;
  const std::string &mode() const override { return m; }
  bool busy() const override { return false; }
  std::string monitor() const override { return at; }
  std::string placed() const override { return there; }
  bool takesMore() const override { return true; }
  bool watched() const override { return true; }
  std::pair<std::string, std::string> how() const override { return {}; }
  void place(const std::string &d, const std::string &p) override { at = d, there = p; }
  void place(const std::string &p) override { there = p; }
  void setMode(std::string x) override { m = x; }
  void sendState() override { states++; }
  void fail(const std::string &) override {}
  void part(bool on) override { one = on; }
};
std::map<int, std::unique_ptr<Fake>> units;
int bad = 0;

std::string now() { // what goes out beside stream 0
  std::string s;
  for (const auto &[ch, u] : units) if (u->m != "off") s += std::to_string(ch) + u->at + (u->one ? "" : "!") + " ";
  return s;
}
void is(const char *what, const std::string &want) {
  if (now() == want) return;
  bad++;
  printf("%s: \"%s\", not \"%s\"\n", what, now().c_str(), want.c_str());
}
ScreenDisplay at(const char *id, double x) {
  ScreenDisplay d;
  return d.id = id, d.x = x, d.w = 1920, d.h = 1080, d;
}
} // namespace

int main() {
  ScreenAll all({[](int ch) -> ScreenUnit & {
    auto &u = units[ch];
    if (!u) u = std::make_unique<Fake>();
    return *u;
  }, [](int ch) -> const ScreenUnit * {
    const auto u = units.find(ch);
    return u == units.end() ? nullptr : u->second.get();
  }});
  const ScreenDisplay A = at("a", 0), B = at("b", 1920), C = at("c", -1920), D = at("d", 3840), E = at("e", 5760);
  all.sync(false, "a", {A, B}), is("nobody asked", "");
  all.sync(true, "a", {A}), is("one monitor", "");
  all.sync(true, "a", {A, B}), is("two", "1b ");
  const int said = units[1]->states;
  all.sync(true, "a", {A, B}), is("again", "1b ");
  if (units[1]->states <= said) bad++, puts("its place isn't told again");
  all.sync(true, "a", {A, B, C}), is("a third is plugged in: the other stays where it was", "1b 2c ");
  all.sync(true, "b", {A, B, C}), is("stream 0 shows another", "1a 2c ");
  all.sync(true, "b", {B, C}), is("one is unplugged", "2c ");
  all.sync(true, "b", {A, B, C, D, E}), is("five: no more than three beside the first", "1a 2c 3d ");
  all.sync(false, "b", {A, B, C, D, E}), is("one screen again", "");
  for (const auto &[ch, u] : units) if (u->one || !u->at.empty()) bad++, printf("stream %d keeps something\n", ch);
  // The sharing map gave it one itself.
  units[1]->m = "mirror", units[1]->at = "b";
  all.sync(true, "a", {A, B, C}), is("the map's own stays, and isn't sent twice", "1b! 2c ");
  units[2]->at = "d"; // the map gives ours another
  all.sync(true, "a", {A, B, C, D}), is("taken over", "1b! 2d! 3c ");
  all.sync(false, "a", {A, B, C, D}), is("only ours go", "1b! 2d! ");
  if (!bad) puts("screenall: all well");
  return bad ? 1 : 0;
}
