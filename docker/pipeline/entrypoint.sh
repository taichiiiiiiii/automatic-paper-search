#!/bin/sh
# design 56 §1.4: Cloudflare creates the outbound-intercept CA at Container
# start, so it cannot be baked into the image. Node keeps its own CA bundle,
# hence NODE_EXTRA_CA_CERTS. Outside Cloudflare (CI, a laptop) the file does
# not exist and nothing changes.
set -eu
CA=/etc/cloudflare/certs/cloudflare-containers-ca.crt
if [ -z "${NODE_EXTRA_CA_CERTS:-}" ] && [ -r "$CA" ]; then
  export NODE_EXTRA_CA_CERTS="$CA"
fi
exec "$@"
