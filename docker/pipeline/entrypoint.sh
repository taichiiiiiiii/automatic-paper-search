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
# #892: the Container has no init. When this script is PID 1, exec tini so
# PID 1 reaps orphans (node does not) and forwards SIGTERM/SIGINT to the run
# wrapper; tini exits with the wrapper's exit code. Elsewhere (docker run
# --entrypoint, a laptop) nothing changes.
if [ "$$" = 1 ] && [ -x /usr/bin/tini ]; then
  exec /usr/bin/tini -- "$@"
fi
exec "$@"
