/* Exercise the production framing and final write contracts in isolation. */
#define main forge_fast_entry
#include "../native/forge-fast.c"
#undef main

int main(int argc, char **argv) {
  if (argc != 3) return 3;
  hook_host = argv[1];
  if (!strcmp(argv[2], "frame")) {
    char payload[PIPE_BUF + 1];
    size_t n = fread(payload, 1, sizeof payload, stdin);
    buf_t out = {payload, n, sizeof payload};
    return valid_antigravity(&out) ? 0 : 2;
  }
  if (!strcmp(argv[2], "expiredWrite")) {
    deadline_ns = 0;
    fail();
  }
  if (!strcmp(argv[2], "timeout")) return fallback_deny("hook_fallback_timeout");
  if (!strcmp(argv[2], "error")) return fallback_error();
  if (!strcmp(argv[2], "fail")) fail();
  return 3;
}
