#include "forge-peercred.h"

int main(void) {
    return forge_peer_uid(3) == (int64_t)getuid() ? 0 : 1;
}
