/* POSIX client for the Forge kernel. One newline-delimited request per connection. */
#define _GNU_SOURCE
#define _DARWIN_C_SOURCE
#define _XOPEN_SOURCE 700
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

#ifndef FORGE_HARNESS_ROOT
#define FORGE_HARNESS_ROOT ""
#endif
#define MAX_FRAME (512 * 1024)
static const char *hook_host;
typedef struct { char *p; size_t n, cap; } buf_t;

static int write_all(int fd, const char *p, size_t n) {
  while (n) {
    ssize_t w = write(fd, p, n);
    if (w < 0 && errno == EINTR) continue;
    if (w <= 0) return -1;
    p += w;
    n -= (size_t)w;
  }
  return 0;
}

#define WHY "HOOK_FAIL_CLOSED: forge-fast could not complete the request."
static _Noreturn void fail(void) {
  const char *msg = NULL;
  int code = 3;
  if (hook_host) {
    code = 2;
    if (!strcmp(hook_host, "antigravity")) {
      code = 0;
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
  if (msg && write_all(STDOUT_FILENO, msg, strlen(msg)) < 0) code = 2;
  if (code && write_all(STDERR_FILENO, WHY "\n", sizeof(WHY)) < 0) code = 2;
  exit(code);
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

static int connect_daemon(const char *cwd) {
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
  n = snprintf(owner_dir, sizeof owner_dir, "/tmp/forge-uid%lu", (unsigned long)getuid());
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
  struct timeval tv = {10, 0};
  if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof tv) ||
      setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof tv) ||
      connect(fd, (struct sockaddr *)&addr, sizeof addr)) { close(fd); return -1; }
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

static int roundtrip(int fd, const buf_t *req) {
  if (write_all(fd, req->p, req->n) || shutdown(fd, SHUT_WR)) fail();
  buf_t res = {0};
  char chunk[16384];
  for (;;) {
    ssize_t r = read(fd, chunk, sizeof chunk);
    if (r < 0 && errno == EINTR) continue;
    if (r < 0) fail();
    if (!r) break;
    put(&res, chunk, (size_t)r);
  }
  close(fd);
  if (!res.n) fail();
  char *body = res.p;
  long code = frame_number(&body, 255);
  size_t out = (size_t)frame_number(&body, MAX_FRAME);
  size_t err = (size_t)frame_number(&body, MAX_FRAME);
  if (res.n - (size_t)(body - res.p) != out + err) fail();
  if (write_all(STDOUT_FILENO, body, out) || write_all(STDERR_FILENO, body + out, err)) {
    /* A partial verdict cannot safely be followed by a second JSON document. */
    return 2;
  }
  free(res.p);
  return (int)code;
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  int hook = argc > 1 && !strcmp(argv[1], "hook");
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
  int fd = connect_daemon(cwd);
  if (fd < 0) {
    const char *root = FORGE_HARNESS_ROOT;
    if (!*root) root = getenv("FORGE_HARNESS_ROOT");
    if (!root || !*root) root = cwd;
    char script[PATH_MAX];
    int n = snprintf(script, sizeof script, "%s/bin/%s", root, hook ? "forge-hook.mjs" : "forge.mjs");
    if (n < 0 || (size_t)n >= sizeof script || access(script, R_OK)) fail();
    if (hook) {
      execlp("node", "node", script, "--host", hook_host, (char *)NULL);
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
  int code = roundtrip(fd, &req);
  free(req.p);
  return code;
}
