# A machine with a real Hermes CLI, for test/hermes/integration.test.ts. Hermes
# is pinned to one commit so a Hermes change cannot turn the test red unseen.
FROM node:22-bookworm

COPY --from=ghcr.io/astral-sh/uv:0.13.7 /uv /usr/local/bin/uv
ARG HERMES_COMMIT=4b8866474cc77db7ae114af514ef0f7bf4fac236
ENV UV_PYTHON_INSTALL_DIR=/opt/uv-python
RUN npm install -g npm@11.6.2 \
  && useradd --create-home --shell /bin/bash owner \
  && git init -q /opt/hermes \
  && git -C /opt/hermes fetch -q --depth 1 https://github.com/NousResearch/hermes-agent.git "$HERMES_COMMIT" \
  && git -C /opt/hermes checkout -q FETCH_HEAD \
  && cd /opt/hermes && uv sync --frozen --quiet --extra mcp \
  && chmod -R a+rX /opt/uv-python /opt/hermes

WORKDIR /opt/hephaestus
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json vitest.config.ts ./
COPY src ./src
COPY templates ./templates
COPY assets ./assets
COPY test ./test
RUN chown -R owner:owner /opt/hephaestus

USER owner
ENV HEPHAESTUS_HERMES_INTEGRATION=1 \
  HEPHAESTUS_HERMES_BIN=/opt/hermes/.venv/bin/hermes \
  HEPHAESTUS_HERMES_ROOT=/home/owner/factory
CMD ["sh", "-c", "mkdir -p \"$HEPHAESTUS_HERMES_ROOT\" && npx vitest run test/hermes/integration.test.ts"]
