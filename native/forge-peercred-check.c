#include "forge-peercred.h"

#include <string.h>

#ifdef __linux__
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>

/* The broker needs AF_UNIX even when the command and its descendants may not use IP. */
static int unix_only(char **command) {
#if defined(__x86_64__) || defined(__aarch64__)
#ifdef __x86_64__
    const unsigned int arch = AUDIT_ARCH_X86_64;
#else
    const unsigned int arch = AUDIT_ARCH_AARCH64;
#endif
    const unsigned int denied = SECCOMP_RET_ERRNO | EPERM;
    struct sock_filter filter[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, arch, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#ifdef __x86_64__
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, __X32_SYSCALL_BIT, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, denied),
#endif
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_io_uring_setup, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, denied),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socket, 1, 0),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_socketpair, 0, 2),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0])),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, AF_UNIX, 0, 1),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW),
        BPF_STMT(BPF_RET | BPF_K, denied),
    };
    struct sock_fprog program = {sizeof(filter) / sizeof(filter[0]), filter};
    if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) ||
        prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program)) return 2;
    execvp(command[0], command);
#else
    (void)command;
#endif
    return 2;
}

struct mask {
    uint64_t dev, ino;
    char kind;
    const char *path;
};

static int parse_number(const char **text, uint64_t *value) {
    char *end;
    if (**text < '0' || **text > '9') return 0;
    errno = 0;
    unsigned long long parsed = strtoull(*text, &end, 10);
    if (errno || *end != ':') return 0;
    *value = parsed;
    *text = end + 1;
    return 1;
}

static int parse_mask(const char *spec, struct mask *mask) {
    if (!parse_number(&spec, &mask->dev) || !parse_number(&spec, &mask->ino)) return 0;
    if ((spec[0] != 'd' && spec[0] != 'f') || spec[1] != ':' || spec[2] != '/') return 0;
    mask->kind = spec[0];
    mask->path = spec + 2;
    return 1;
}

static int same_inode(int fd, const struct mask *mask) {
    struct stat st;
    return !fstat(fd, &st) && (uint64_t)st.st_dev == mask->dev && (uint64_t)st.st_ino == mask->ino &&
        (S_ISDIR(st.st_mode) ? 'd' : 'f') == mask->kind;
}

/* An unsearchable empty directory mask already hides everything beneath it. */
static int sealed(int fd, const struct mask *masks, int count) {
    for (int i = 0; i < count; i++)
        if (masks[i].kind == 'd' && same_inode(fd, &masks[i])) return 1;
    return 0;
}

/* Walk without following links so a renamed or replaced ancestor cannot redirect the check. */
static int mounted(const struct mask *mask, const struct mask *masks, int count) {
    char *path = strdup(mask->path), *state = NULL;
    int fd = open("/", O_PATH | O_DIRECTORY | O_CLOEXEC), ok = path && fd >= 0;
    for (char *part = ok ? strtok_r(path, "/", &state) : NULL; part; part = strtok_r(NULL, "/", &state)) {
        int next = strcmp(part, ".") && strcmp(part, "..") ? openat(fd, part, O_PATH | O_NOFOLLOW | O_CLOEXEC) : -1;
        if (next < 0) {
            ok = errno == EACCES && sealed(fd, masks, count) ? 2 : 0;
            break;
        }
        close(fd);
        fd = next;
    }
    if (ok == 1) ok = same_inode(fd, mask);
    if (fd >= 0) close(fd);
    free(path);
    return ok != 0;
}

static int checked_exec(int argc, char **argv) {
    struct mask *masks = calloc((size_t)argc, sizeof(*masks));
    int count = 0, socket_policy = 0, i = 1;
    if (!masks) return 2;
    for (; i < argc && !strncmp(argv[i], "--", 2); i++) {
        if (!strcmp(argv[i], "--")) {
            i++;
            break;
        }
        if (!strcmp(argv[i], "--unix-only")) {
            socket_policy = 1;
        } else if (!strcmp(argv[i], "--verify-mask") && i + 1 < argc && parse_mask(argv[i + 1], &masks[count])) {
            count++;
            i++;
        } else {
            free(masks);
            return 2;
        }
    }
    int status = i < argc ? 0 : 2;
    for (int m = 0; !status && m < count; m++) {
        if (mounted(&masks[m], masks, count)) continue;
        static const char message[] = "FORGE_MASK_IDENTITY_MISMATCH\n";
        ssize_t written = write(STDERR_FILENO, message, sizeof(message) - 1);
        (void)written;
        status = 95;
    }
    free(masks);
    if (status) return status;
    if (socket_policy) return unix_only(argv + i);
    execvp(argv[i], argv + i);
    fprintf(stderr, "forge-peercred-check: execvp %s: %s\n", argv[i], strerror(errno));
    return 1;
}
#endif

int main(int argc, char **argv) {
#ifdef __linux__
    if (argc >= 2 && !strncmp(argv[1], "--", 2)) return checked_exec(argc, argv);
#endif
#ifdef __APPLE__
    if (argc == 2 && strcmp(argv[1], "--seatbelt") == 0) {
        int active = forge_seatbelt_active();
        return active == 1 ? 0 : active == 0 ? 1 : 2;
    }
#else
    (void)argv;
#endif
    if (argc != 1) return 2;
    return forge_peer_uid(3) == (int64_t)getuid() ? 0 : 1;
}
