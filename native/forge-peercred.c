#include "forge-peercred.h"
#include <stddef.h>

/* Stable Node-API ABI. The host resolves these functions when loading the addon. */
typedef struct napi_env__ *napi_env;
typedef struct napi_value__ *napi_value;
typedef struct napi_callback_info__ *napi_callback_info;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
extern int napi_get_cb_info(napi_env, napi_callback_info, size_t *, napi_value *, napi_value *, void **);
extern int napi_get_value_int32(napi_env, napi_value, int32_t *);
extern int napi_create_int64(napi_env, int64_t, napi_value *);
extern int napi_create_function(napi_env, const char *, size_t, napi_callback, void *, napi_value *);
extern int napi_set_named_property(napi_env, napi_value, const char *, napi_value);

static napi_value peer_uid(napi_env env, napi_callback_info info) {
    napi_value arg, result;
    size_t argc = 1;
    int32_t fd;
    int64_t uid = -1;
    if (!napi_get_cb_info(env, info, &argc, &arg, NULL, NULL) && argc == 1 &&
        !napi_get_value_int32(env, arg, &fd) && fd >= 0)
        uid = forge_peer_uid(fd);
    return napi_create_int64(env, uid, &result) == 0 ? result : NULL;
}

#ifdef __APPLE__
static napi_value seatbelt_active(napi_env env, napi_callback_info info) {
    (void)info;
    napi_value result;
    return napi_create_int64(env, forge_seatbelt_active(), &result) == 0 ? result : NULL;
}
#endif

napi_value napi_register_module_v1(napi_env env, napi_value exports) {
    napi_value function;
    if (napi_create_function(env, "peerUid", 7, peer_uid, NULL, &function) ||
        napi_set_named_property(env, exports, "peerUid", function)) return NULL;
#ifdef __APPLE__
    if (napi_create_function(env, "seatbeltActive", 14, seatbelt_active, NULL, &function) ||
        napi_set_named_property(env, exports, "seatbeltActive", function)) return NULL;
#endif
    return exports;
}
