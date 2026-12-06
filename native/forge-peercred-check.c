#include "forge-peercred.h"

#include <string.h>

#ifdef __linux__
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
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
#endif

int main(int argc, char **argv) {
#ifdef __linux__
    if (argc >= 3 && strcmp(argv[1], "--unix-only") == 0) return unix_only(argv + 2);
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
