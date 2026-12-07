# A machine with systemd as PID 1, so install and uninstall run against a real
# systemd user manager.
FROM node:22-bookworm

# A slow or failing mirror or registry is retried instead of failing the build.
ENV npm_config_fetch_retries=5 npm_config_fetch_timeout=60000
RUN printf 'Acquire::Retries "5";\nAcquire::http::Timeout "30";\n' > /etc/apt/apt.conf.d/80-retries \
  && apt-get update \
  && apt-get install -y --no-install-recommends systemd systemd-sysv dbus dbus-user-session curl \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g npm@11.6.2 \
  && useradd --create-home --shell /bin/bash owner

# Install needs a hermes on PATH. This one only fails, so no journey can rely on Hermes.
RUN printf '#!/bin/sh\necho "no Hermes in this container" >&2\nexit 1\n' > /usr/local/bin/hermes \
  && chmod 755 /usr/local/bin/hermes

WORKDIR /opt/hephaestus
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY templates ./templates
COPY assets ./assets
COPY test/container/source-hash.sh test/container/scenario.sh /usr/local/bin/
RUN source-hash.sh /opt/hephaestus > /opt/hephaestus/SOURCE_SHA256 \
  && npm run build && npm prune --omit=dev \
  && cp -r /root/.npm /home/owner/.npm && chown -R owner:owner /home/owner/.npm

STOPSIGNAL SIGRTMIN+3
CMD ["/lib/systemd/systemd"]
