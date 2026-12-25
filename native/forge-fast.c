/* POSIX client for the Forge kernel. One newline-delimited request per connection. */
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <spawn.h>
#include <sys/wait.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <time.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <mach-o/dyld.h>
#endif

#ifndef FORGE_HARNESS_ROOT
#define FORGE_HARNESS_ROOT ""
#endif
#define ANTIGRAVITY_MAX_BYTES 512
_Static_assert(ANTIGRAVITY_MAX_BYTES <= PIPE_BUF, "Antigravity envelopes must fit one atomic pipe write");
#define MAX_FRAME (512 * 1024)
static const char *hook_host;
typedef struct { char *p; size_t n, cap; } buf_t;

static long long deadline_ns = -1;
static long long monotonic_ns(void);
static int remaining_ms(long long deadline);

static int is_antigravity(void) { return hook_host && !strcmp(hook_host, "antigravity"); }

/* Antigravity runs the tool after any other exit code than 0, so a late client still tries one write that cannot block. */
static int stdout_sent;
static _Noreturn void output_timeout(void) {
  static const char deny[] = "{\"decision\":\"deny\",\"reason\":\"hook_timeout\"}\n";
  int code = 2;
  if (is_antigravity()) {
    if (stdout_sent) _exit(0);
    int flags = fcntl(STDOUT_FILENO, F_GETFL);
    if (flags >= 0 && !fcntl(STDOUT_FILENO, F_SETFL, flags | O_NONBLOCK)) {
      if (write(STDOUT_FILENO, deny, sizeof deny - 1) == (ssize_t)(sizeof deny - 1)) code = 0;
      fcntl(STDOUT_FILENO, F_SETFL, flags);
    }
  }
  _exit(code);
}

static int write_all_deadline(int fd, const char *p, size_t n, long long deadline) {
  if (!n) return 0;
  int flags = fcntl(fd, F_GETFL);
  if (flags < 0 || fcntl(fd, F_SETFL, flags | O_NONBLOCK)) return -1;
  int result = 0;
  while (n) {
    long long now = deadline < 0 ? 0 : monotonic_ns();
    if (deadline >= 0 && (now < 0 || now >= deadline)) {
      fcntl(fd, F_SETFL, flags);
      output_timeout();
    }
    ssize_t w = write(fd, p, n);
    if (w > 0) {
      p += w;
      n -= (size_t)w;
      if (fd == STDOUT_FILENO) stdout_sent = 1;
      if (!n) break;
    } else if (w == 0 || (errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR)) {
      result = -1;
      break;
    }
    int ms = deadline < 0 ? -1 : remaining_ms(deadline);
    struct pollfd io = {fd, POLLOUT, 0};
    int ready = ms ? poll(&io, 1, ms) : 0;
    if (!ready || (deadline >= 0 && !remaining_ms(deadline))) {
      fcntl(fd, F_SETFL, flags);
      output_timeout();
    }
    if (ready < 0 && errno != EINTR) { result = -1; break; }
  }
  if (fcntl(fd, F_SETFL, flags)) return -1;
  return result;
}

#define WHY "HOOK_FAIL_CLOSED: forge-fast could not complete the request."
static _Noreturn void fail(void) {
  const char *msg = NULL;
  int code = 3;
  if (hook_host) {
    code = 2;
    if (!strcmp(hook_host, "antigravity")) {
      msg = "{\"decision\":\"deny\",\"reason\":\"" WHY "\"}\n";
    } else if (!strcmp(hook_host, "copilot")) {
      msg = "{\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"" WHY "\"}\n";
    } else if (!strcmp(hook_host, "codex")) {
      msg = "{\"permissionDecision\":\"deny\",\"reason\":\"" WHY "\"}\n";
    } else {
      msg = "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\","
            "\"permissionDecisionReason\":\"" WHY "\"}}\n";
    }
  }
  if (msg) {
    if (write_all_deadline(STDOUT_FILENO, msg, strlen(msg), deadline_ns)) _exit(2);
    if (!strcmp(hook_host, "antigravity")) _exit(0);
  }
  if (write_all_deadline(STDERR_FILENO, WHY "\n", sizeof(WHY), deadline_ns) < 0) code = 2;
  exit(code);
}

/* Returns the exit code. A partial verdict cannot safely be followed by a second JSON document. */
static int forward(const char *out, size_t out_n, const char *err, size_t err_n, int code) {
  if (write_all_deadline(STDOUT_FILENO, out, out_n, deadline_ns)) return 2;
  /* Antigravity would ignore a delivered verdict if lost diagnostics changed the exit code. */
  if (write_all_deadline(STDERR_FILENO, err, err_n, deadline_ns) && !is_antigravity()) return 2;
  return code;
}

/* The standalone hook emits canonical ASCII JSON. Validate its entire Antigravity
 * envelope before forwarding any bytes to the host. */
static int valid_antigravity(const buf_t *out) {
  const char *p = out->p;
  size_t len = out->n;
  if (!p || len > ANTIGRAVITY_MAX_BYTES || len > PIPE_BUF || memchr(p, 0, len)) return 0;
  if (len && p[len - 1] == '\n') len--;
  const char allow[] = "{\"decision\":\"allow\"}";
  const char deny[] = "{\"decision\":\"deny\",\"reason\":\"";
  if (len == sizeof allow - 1 && !memcmp(p, allow, len)) return 1;
  if (len < sizeof deny + 1 || memcmp(p, deny, sizeof deny - 1) ||
      p[len - 2] != '"' || p[len - 1] != '}') return 0;
  for (size_t i = sizeof deny - 1; i < len - 2; i++) {
    unsigned char c = p[i];
    if (c < 0x20 || c >= 0x7f || c == '"') return 0;
    if (c == '\\') {
      if (++i >= len - 2) return 0;
      if (strchr("\"\\/bfnrt", p[i])) continue;
      if (p[i] != 'u' || len - 2 - i <= 4) return 0;
      for (int j = 0; j < 4; j++) if (!strchr("0123456789abcdefABCDEF", p[++i])) return 0;
    }
  }
  return 1;
}

/* Host-specific fail-closed denial: Antigravity reads exit 0 plus an explicit deny, the others exit 2. */
static int fallback_deny(const char *reason) {
  const char *json;
  int antigravity = !strcmp(hook_host, "antigravity");
  if (antigravity) json = "{\"decision\":\"deny\",\"reason\":\"%s\"}\n";
  else if (!strcmp(hook_host, "codex")) json = "{\"permissionDecision\":\"deny\",\"reason\":\"%s\"}\n";
  else if (!strcmp(hook_host, "copilot")) json = "{\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"%s\"}\n";
  else json = "{\"hookSpecificOutput\":{\"hookEventName\":\"PreToolUse\",\"permissionDecision\":\"deny\",\"permissionDecisionReason\":\"%s\"}}\n";
  char out[256];
  int n = snprintf(out, sizeof out, json, reason);
  _Static_assert(sizeof out <= ANTIGRAVITY_MAX_BYTES, "Fallback verdicts must fit one envelope");
  if (n < 0 || (size_t)n >= sizeof out || write_all_deadline(STDOUT_FILENO, out, (size_t)n, deadline_ns)) return 2;
  if (!antigravity) {
    n = snprintf(out, sizeof out, "HOOK_FAIL_CLOSED: %s\n", reason);
    if (n < 0 || (size_t)n >= sizeof out || write_all_deadline(STDERR_FILENO, out, (size_t)n, deadline_ns)) return 2;
  }
  return antigravity ? 0 : 2;
}
static int fallback_error(void) { return fallback_deny("hook_fallback_error"); }

/* Total wall-clock budget for daemon and cold hook paths, from FORGE_HOOK_TIMEOUT_MS (default 5000 ms). */
static long long hook_timeout_ms(void) {
  const char *raw = getenv("FORGE_HOOK_TIMEOUT_MS");
  if (!raw || !*raw) return 5000;
  char *end;
  errno = 0;
  long long value = strtoll(raw, &end, 10);
  if (errno || *end || value < 1 || value > 600000) return 5000;
  return value;
}

/* Nanoseconds on the monotonic clock, or -1 when the clock is unavailable (treated as an expired deadline). */
static long long monotonic_ns(void) {
  struct timespec now;
  if (clock_gettime(CLOCK_MONOTONIC, &now)) return -1;
  return (long long)now.tv_sec * 1000000000LL + now.tv_nsec;
}

/* Round down: a millisecond poll must fit inside its monotonic budget. */
static int remaining_ms(long long deadline_ns) {
  long long now = monotonic_ns();
  if (now < 0) return 0;
  long long left = deadline_ns - now;
  if (left <= 0) return 0;
  long long ms = left / 1000000LL;
  return ms > INT_MAX ? INT_MAX : (int)ms;
}

static void put(buf_t *b, const char *s, size_t n) {
  if (n > MAX_FRAME - b->n) fail();
  if (b->n + n + 1 > b->cap) {
    size_t cap = b->cap ? b->cap : 4096;
    while (cap < b->n + n + 1) cap *= 2;
    char *p = realloc(b->p, cap);
    if (!p) fail();
    b->p = p;
    b->cap = cap;
  }
  memcpy(b->p + b->n, s, n);
  b->n += n;
  b->p[b->n] = '\0';
}
static void put_str(buf_t *b, const char *s) { put(b, s, strlen(s)); }
static void put_json_string(buf_t *b, const char *s, size_t n) {
  static const char hex[] = "0123456789abcdef";
  put(b, "\"", 1);
  for (size_t i = 0; i < n; i++) {
    unsigned char c = (unsigned char)s[i];
    if (c == '"' || c == '\\') { char e[] = {'\\', (char)c}; put(b, e, 2); }
    else if (c < 0x20) {
      char e[] = {'\\', 'u', '0', '0', hex[c >> 4], hex[c & 15]};
      put(b, e, sizeof e);
    } else put(b, s + i, 1);
  }
  put(b, "\"", 1);
}

/* Keep non-hook RPCs' ten-second I/O timeout. Hook calls share one absolute deadline. */
static void deadline_expired(int socket_fd) {
  if (socket_fd >= 0) close(socket_fd);
  if (hook_host) exit(fallback_deny("hook_timeout"));
  fail();
}
static void check_deadline(long long deadline, int fd) {
  if (deadline >= 0 && !remaining_ms(deadline)) deadline_expired(fd);
}
static int wait_io(int fd, short events, long long deadline, int socket_fd) {
  struct pollfd io = {fd, events, 0};
  for (;;) {
    int ms = deadline < 0 ? 10000 : remaining_ms(deadline);
    if (!ms) deadline_expired(socket_fd);
    int ready = poll(&io, 1, ms);
    check_deadline(deadline, socket_fd);
    if (ready < 0 && errno == EINTR) continue;
    if (!ready) deadline_expired(socket_fd);
    return ready;
  }
}

static int connect_daemon(const char *cwd, long long deadline) {
  char ptr[PATH_MAX], owner_dir[96], sock_path[256];
  int n = snprintf(ptr, sizeof ptr, "%s/.forge/run/socket.path", cwd);
  if (n < 0 || (size_t)n >= sizeof ptr) fail();
  int pointer = open(ptr, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  if (pointer < 0) return -1;
  struct stat st;
  if (fstat(pointer, &st) || !S_ISREG(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 0077)) {
    close(pointer); return -1;
  }
  FILE *f = fdopen(pointer, "r");
  if (!f) { close(pointer); return -1; }
  size_t len = fread(sock_path, 1, sizeof sock_path, f);
  int complete = !ferror(f) && feof(f) && len > 0 && len < sizeof sock_path;
  fclose(f);
  if (!complete) return -1;
  if (sock_path[len - 1] == '\n') len--;
  if (memchr(sock_path, 0, len)) return -1;
  sock_path[len] = 0;
  const char *configured = getenv("FORGE_SOCKET_DIR");
  if (configured) {
    char canonical[PATH_MAX];
    if (*configured != '/' || strlen(configured) + sizeof "/k-000000000000.sock" > 104 ||
        !realpath(configured, canonical) || strcmp(configured, canonical)) return -1;
    n = snprintf(owner_dir, sizeof owner_dir, "%s", configured);
  } else {
    n = snprintf(owner_dir, sizeof owner_dir, "/tmp/forge-uid%lu", (unsigned long)getuid());
  }
  if (n < 0 || (size_t)n >= sizeof owner_dir) fail();
  size_t prefix = (size_t)n;
  if (len != prefix + 3 + 12 + 5 || strncmp(sock_path, owner_dir, prefix) ||
      strncmp(sock_path + prefix, "/k-", 3) ||
      strspn(sock_path + prefix + 3, "0123456789abcdef") != 12 ||
      strcmp(sock_path + prefix + 15, ".sock")) return -1;
  if (lstat(owner_dir, &st) || !S_ISDIR(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 0777) != 0700) return -1;
  if (lstat(sock_path, &st) || !S_ISSOCK(st.st_mode) || st.st_uid != getuid() || (st.st_mode & 0077)) return -1;
  struct sockaddr_un addr = {0};
  if (len >= sizeof addr.sun_path) return -1;
  addr.sun_family = AF_UNIX;
  memcpy(addr.sun_path, sock_path, len + 1);
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  if (fcntl(fd, F_SETFL, O_NONBLOCK) < 0) { close(fd); return -1; }
  check_deadline(deadline, fd);
  if (connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0) {
    if (errno != EINPROGRESS && errno != EINTR) { close(fd); return -1; }
    int error = 0;
    socklen_t size = sizeof error;
    if (wait_io(fd, POLLOUT, deadline, fd) < 0 || getsockopt(fd, SOL_SOCKET, SO_ERROR, &error, &size) || error) {
      close(fd); return -1;
    }
  }
#if defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__NetBSD__)
  uid_t uid;
  gid_t gid;
  if (getpeereid(fd, &uid, &gid) || uid != getuid()) { close(fd); return -1; }
#elif defined(SO_PEERCRED) && defined(__linux__)
  struct ucred peer;
  socklen_t peer_len = sizeof peer;
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &peer_len) || peer_len != sizeof peer || peer.uid != getuid()) {
    close(fd); return -1;
  }
#endif
  return fd;
}

static long frame_number(char **cursor, long max) {
  char *start = *cursor, *end;
  if (*start < '0' || *start > '9') fail();
  errno = 0;
  long value = strtol(start, &end, 10);
  if (errno || end == start || *end != '\n' || value < 0 || value > max) fail();
  *cursor = end + 1;
  return value;
}

static int roundtrip(int fd, const buf_t *req, long long deadline) {
  for (size_t sent = 0; sent < req->n;) {
    check_deadline(deadline, fd);
    ssize_t n = write(fd, req->p + sent, req->n - sent);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      if (wait_io(fd, POLLOUT, deadline, fd) < 0) fail();
      continue;
    }
    if (n <= 0) fail();
    sent += (size_t)n;
  }
  if (shutdown(fd, SHUT_WR)) fail();
  buf_t res = {0};
  char chunk[16384];
  for (;;) {
    check_deadline(deadline, fd);
    ssize_t r = read(fd, chunk, sizeof chunk);
    if (r < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
      if (wait_io(fd, POLLIN, deadline, fd) < 0) fail();
      continue;
    }
    if (r < 0 && errno == EINTR) continue;
    if (r < 0) fail();
    if (!r) break;
    put(&res, chunk, (size_t)r);
  }
  check_deadline(deadline, fd);
  close(fd);
  if (!res.n) fail();
  char *body = res.p;
  long code = frame_number(&body, 255);
  size_t out = (size_t)frame_number(&body, MAX_FRAME);
  size_t err = (size_t)frame_number(&body, MAX_FRAME);
  if (res.n - (size_t)(body - res.p) != out + err) fail();
  if (hook_host && !strcmp(hook_host, "antigravity")) {
    const buf_t verdict = {body, out, out};
    if (code != 0 || !valid_antigravity(&verdict)) {
      free(res.p);
      return fallback_error();
    }
  }
  /* Valid Antigravity envelopes fit PIPE_BUF: a nonblocking pipe accepts all bytes or EAGAIN. */
  code = forward(body, out, body + out, err, (int)code);
  free(res.p);
  return (int)code;
}

extern char **environ;

static int kill_and_reap(pid_t child, long long deadline) {
  kill(-child, SIGKILL);
  kill(child, SIGKILL);
  for (;;) {
    pid_t result = waitpid(child, NULL, WNOHANG);
    if (result == child) return 1;
    if (result < 0 && errno != EINTR) return 0;
    int ms = remaining_ms(deadline);
    if (!ms) return 0;
    poll(NULL, 0, ms > 2 ? 2 : ms);
  }
}

static int supervise_hook(char *script, long long deadline, long long reap_deadline) {
  int channels[2][2] = {{-1, -1}, {-1, -1}};
  posix_spawn_file_actions_t actions;
  if (posix_spawn_file_actions_init(&actions)) return fallback_error();
  int ok = 1;
  for (int i = 0; i < 2 && ok; i++) {
    ok = !pipe(channels[i]) &&
      !posix_spawn_file_actions_adddup2(&actions, channels[i][1], i + 1) &&
      !posix_spawn_file_actions_addclose(&actions, channels[i][0]) &&
      !posix_spawn_file_actions_addclose(&actions, channels[i][1]);
  }
  char *args[] = {"node", script, "--host", (char *)hook_host, NULL};
  /* The child leads its own process group so a deadline can kill everything it started. */
  posix_spawnattr_t attr;
  int attr_ok = !posix_spawnattr_init(&attr);
  ok = ok && attr_ok && !posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETPGROUP) && !posix_spawnattr_setpgroup(&attr, 0);
  check_deadline(deadline, -1);
  pid_t child = -1;
  ok = ok && !posix_spawnp(&child, "node", &actions, &attr, args, environ);
  if (attr_ok) posix_spawnattr_destroy(&attr);
  posix_spawn_file_actions_destroy(&actions);
  struct pollfd readers[2];
  for (int i = 0; i < 2; i++) {
    if (channels[i][1] != -1) close(channels[i][1]);
    readers[i] = (struct pollfd){channels[i][0], POLLIN, 0};
  }
  if (!ok) {
    for (int i = 0; i < 2; i++) if (readers[i].fd != -1) close(readers[i].fd);
    return fallback_error();
  }
  buf_t output[2] = {{0}, {0}};
  int timed_out = 0;
  /* Leave time for process-group cleanup and delivery after this work loop. */
  while (ok && (readers[0].fd >= 0 || readers[1].fd >= 0)) {
    int wait_ms = remaining_ms(deadline);
    if (!wait_ms) { ok = 0; timed_out = 1; break; }
    int ready = poll(readers, 2, wait_ms);
    if (ready < 0 && errno == EINTR) continue;
    if (ready < 0) { ok = 0; break; }
    if (!ready) continue;
    for (int i = 0; i < 2; i++) {
      if (!readers[i].revents) continue;
      char chunk[8192];
      ssize_t n = read(readers[i].fd, chunk, sizeof chunk);
      if (n < 0 && errno == EINTR) continue;
      if (n < 0 || (size_t)n > MAX_FRAME - output[i].n) { ok = 0; break; }
      if (n) put(&output[i], chunk, (size_t)n);
      else { close(readers[i].fd); readers[i].fd = -1; }
    }
  }
  for (int i = 0; i < 2; i++) if (readers[i].fd != -1) close(readers[i].fd);
  /* Exit loop: the child may close its pipes and keep running, so reaping is non-blocking until the deadline. */
  int status = 0;
  pid_t result = 0;
  while (ok) {
    int wait_ms = remaining_ms(deadline);
    if (!wait_ms) { ok = 0; timed_out = 1; break; }
    result = waitpid(child, &status, WNOHANG);
    if (result < 0 && errno == EINTR) { result = 0; continue; }
    if (result != 0) break;
    poll(NULL, 0, wait_ms < 5 ? wait_ms : 5);
  }
  if (!ok || result != child) {
    if (result >= 0) kill_and_reap(child, reap_deadline);
    for (int i = 0; i < 2; i++) free(output[i].p);
    return timed_out ? fallback_deny("hook_fallback_timeout") : fallback_error();
  }
  int code = result == child && WIFEXITED(status) ? WEXITSTATUS(status) : -1;
  ok = ok && (code == 0 || code == 2);
  if (!strcmp(hook_host, "antigravity"))
    ok = ok && code == 0 && valid_antigravity(&output[0]);
  if (ok) code = forward(output[0].p, output[0].n, output[1].p, output[1].n, code);
  for (int i = 0; i < 2; i++) free(output[i].p);
  return ok ? code : fallback_error();
}

static int exe_harness_root(char *out) {
  char exe[PATH_MAX];
#if defined(__APPLE__)
  uint32_t size = (uint32_t)sizeof exe;
  if (_NSGetExecutablePath(exe, &size) != 0) return -1;
#else
  ssize_t n = readlink("/proc/self/exe", exe, sizeof exe - 1);
  if (n < 0) return -1;
  exe[n] = '\0';
#endif
  if (!realpath(exe, out)) return -1;
  for (int i = 0; i < 3; i++) {
    char *slash = strrchr(out, '/');
    if (!slash || slash == out) return -1;
    *slash = '\0';
  }
  return 0;
}

int main(int argc, char **argv) {
  int hook = argc > 1 && !strcmp(argv[1], "hook");
  long long start = hook ? monotonic_ns() : 0;
  long long total_ns = hook ? hook_timeout_ms() * 1000000LL : 0;
  long long reserve_ns = total_ns / 4;
  if (reserve_ns > 40000000LL) reserve_ns = 40000000LL;
  deadline_ns = !hook ? -1 : start < 0 ? 0 : start + total_ns;
  long long work_deadline = hook && start >= 0 ? deadline_ns - reserve_ns : deadline_ns;
  long long reap_deadline = hook && start >= 0 ? deadline_ns - reserve_ns / 4 : deadline_ns;
  signal(SIGPIPE, SIG_IGN);
  int batch = argc > 1 && !strcmp(argv[1], "batch");
  const char *op, *cwd_arg, *payload = NULL;
  if (hook) {
    int i = 2;
    hook_host = "claude-code";
    if (i + 1 < argc && !strcmp(argv[i], "--host")) { hook_host = argv[i + 1]; i += 2; }
    if (!strcmp(hook_host, "claude")) hook_host = "claude-code";
    if (i < argc && !strcmp(argv[i], "--cwd")) {
      if (++i == argc) fail();
    }
    if (argc - i > 1) fail();
    cwd_arg = i < argc ? argv[i] : ".";
    op = "hook";
  } else if (batch) {
    if (argc > 3) return 2;
    op = "batch";
    cwd_arg = argc == 3 ? argv[2] : ".";
  } else {
    if (argc < 3 || argc > 5 || strcmp(argv[1], "rpc")) return 2;
    op = argv[2];
    cwd_arg = argc >= 4 ? argv[3] : ".";
    if (argc == 5) payload = argv[4];
  }
  char cwd[PATH_MAX];
  if (!realpath(cwd_arg, cwd) || chdir(cwd)) fail();
  int fd = connect_daemon(cwd, work_deadline);
  check_deadline(work_deadline, fd);
  if (fd < 0) {
    char derived[PATH_MAX];
    const char *root = FORGE_HARNESS_ROOT;
    if (!*root && exe_harness_root(derived) == 0) root = derived;
    if (!root || !*root) root = getenv("FORGE_HARNESS_ROOT");
    if (!root || !*root) root = cwd;
    char script[PATH_MAX];
    int n = snprintf(script, sizeof script, "%s/bin/%s", root, hook ? "forge-hook.mjs" : "forge.mjs");
    if (n < 0 || (size_t)n >= sizeof script) fail();
    if (hook) {
      return supervise_hook(script, work_deadline, reap_deadline);
    } else if (batch) {
      execlp("node", "node", script, "batch", "--json", (char *)NULL);
    } else {
      /* JSON parsing and CLI argument mapping are shared with the daemon. No shell interpolation. */
      const char *loader =
        "import{pathToFileURL}from'node:url';import{dirname,resolve}from'node:path';"
        "const [script,op,raw]=process.argv.slice(1);"
        "const {daemonCliArgs}=await import(pathToFileURL(resolve(dirname(script),'../src/daemon/kernel-daemon.ts')));"
        "const args=daemonCliArgs({op,payload:JSON.parse(raw)});"
        "if(!args)process.exit(2);process.argv=[process.execPath,script,...args];await import(pathToFileURL(script));";
      execlp("node", "node", "--input-type=module", "-e", loader, "--", script, op, payload ? payload : "null", (char *)NULL);
    }
    fail();
  }
  buf_t req = {0};
  put_str(&req, "{\"frame\":\"raw\",\"op\":");
  put_json_string(&req, op, strlen(op));
  put_str(&req, ",\"cwd\":");
  put_json_string(&req, cwd, strlen(cwd));
  if (hook) {
    put_str(&req, ",\"host\":");
    put_json_string(&req, hook_host, strlen(hook_host));
  }
  if (hook || batch) {
    buf_t in = {0};
    char chunk[16384];
    for (;;) {
      if (hook && wait_io(STDIN_FILENO, POLLIN, work_deadline, fd) < 0) fail();
      ssize_t r = read(STDIN_FILENO, chunk, sizeof chunk);
      if (r < 0 && errno == EINTR) continue;
      if (r < 0) fail();
      if (!r) break;
      put(&in, chunk, (size_t)r);
    }
    put_str(&req, ",\"stdin\":");
    put_json_string(&req, in.p ? in.p : "", in.n);
    free(in.p);
  } else if (payload) {
    put_str(&req, ",\"payload\":");
    put_str(&req, payload);
  }
  put_str(&req, "}\n");
  int code = roundtrip(fd, &req, work_deadline);
  free(req.p);
  return code;
}
