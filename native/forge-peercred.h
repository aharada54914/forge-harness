#ifndef FORGE_PEERCRED_H
#define FORGE_PEERCRED_H
#define _GNU_SOURCE
#include <stdint.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

#ifdef __APPLE__
#include <dlfcn.h>
static int forge_seatbelt_active(void) {
    void *lib = dlopen("/usr/lib/libsandbox.1.dylib", RTLD_LAZY | RTLD_LOCAL);
    if (!lib) return -1;
    int (*check)(pid_t, const char *, int, ...) = dlsym(lib, "sandbox_check");
    int result = check ? check(getpid(), NULL, 0) : -1;
    dlclose(lib);
    return result == 0 || result == 1 ? result : -1;
}
#endif

/* A connected AF_UNIX socket is required even on systems where other descriptors
   can report an anonymous or invalid peer. Never convert an error to uid 0. */
static int64_t forge_peer_uid(int fd) {
    struct sockaddr_un addr;
    socklen_t length = sizeof(addr);
    if (getpeername(fd, (struct sockaddr *)&addr, &length) || addr.sun_family != AF_UNIX)
        return -1;
#if defined(__linux__)
    struct ucred peer;
    length = sizeof(peer);
    if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &length) ||
        length != sizeof(peer) || peer.uid == (uid_t)-1) return -1;
    return peer.uid;
#elif defined(__APPLE__) || defined(__FreeBSD__) || defined(__OpenBSD__) || defined(__NetBSD__) || defined(__DragonFly__)
    uid_t uid;
    gid_t gid;
    if (getpeereid(fd, &uid, &gid) || uid == (uid_t)-1) return -1;
    return uid;
#else
    return -1;
#endif
}
#endif
