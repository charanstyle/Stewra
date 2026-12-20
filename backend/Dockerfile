# Stewra backend — builds the whole workspace (shared-types → agent-runtime → backend) and runs the
# API. Build context is the REPO ROOT (see docker-compose.prod.yml), because the backend depends on
# the two workspace packages.
#
# Base is debian bookworm-slim (glibc), NOT alpine: the talk-to-Stewra voice layer bakes in the Piper
# TTS release binaries (glibc-linked) and a cmake-built whisper.cpp. Keeping build + runtime on the same
# libc means node's native modules (compiled during `npm ci`) also match the runtime.
FROM node:24-bookworm-slim AS build
WORKDIR /app

# Install all workspace deps from manifests first, for better layer caching on source-only changes.
COPY package.json package-lock.json ./
COPY packages/shared-types/package.json packages/shared-types/
COPY packages/agent-runtime/package.json packages/agent-runtime/
COPY backend/package.json backend/
COPY website/package.json website/
# The bridge workspace put electron in the root lockfile; its postinstall would download the ~100MB
# Electron binary into node_modules (which the runtime stage copies wholesale). The server never runs
# Electron — skip the binary.
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN npm ci

# Bring in the sources and build in dependency order.
COPY . .
RUN npm run build:types && npm run build:agent && npm run build -w backend

# ── voice tools stage ─────────────────────────────────────────────────────────────────────────────
# Compiles whisper.cpp (STT) and fetches Piper (TTS) + one model each into /voice. All versions,
# Hugging Face URLs (full 40-hex commit SHAs, never moving branches/tags), and SHA-256 checksums are
# pinned build ARGs rather than magic constants. They are pinned because upstream `main` on Hugging
# Face can retrain or replace voice/model files in place (e.g. a retrained Piper voice incompatible
# with the pinned Piper binary), breaking fresh builds. To change a pin, update the commit SHA in
# the `*_URL` ARG together with its matching `*_SHA256` ARG (verified via `sha256sum -c`), or
# override both with `--build-arg`. Skip entirely with `--build-arg INSTALL_VOICE=false` (also skips
# the runtime smoke check; then run with VOICE_ENABLED=false; /messages/voice returns 503).
FROM debian:bookworm-slim AS voice
ARG INSTALL_VOICE=true
ARG WHISPER_CPP_REF=v1.7.4
ARG WHISPER_CPP_COMMIT=8a9ad7844d6e2a10cddf4b92de4089d7ac2b14a9
ARG WHISPER_MODEL_URL=https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-base.en.bin
ARG WHISPER_MODEL_SHA256=a03779c86df3323075f5e796cb2ce5029f00ec8869eee3fdfb897afe36c6d002
ARG PIPER_RELEASE_URL=https://github.com/rhasspy/piper/releases/download/2023.11.14-2/piper_linux_x86_64.tar.gz
ARG PIPER_RELEASE_SHA256=a50cb45f355b7af1f6d758c1b360717877ba0a398cc8cbe6d2a7a3a26e225992
ARG PIPER_VOICE_URL=https://huggingface.co/rhasspy/piper-voices/resolve/375a0fe641dea077c2a47b4e9a056d6da521eed3/en/en_US/amy/medium/en_US-amy-medium.onnx
ARG PIPER_VOICE_SHA256=b3a6e47b57b8c7fbe6a0ce2518161a50f59a9cdd8a50835c02cb02bdd6206c18
ARG PIPER_VOICE_CONFIG_URL=https://huggingface.co/rhasspy/piper-voices/resolve/375a0fe641dea077c2a47b4e9a056d6da521eed3/en/en_US/amy/medium/en_US-amy-medium.onnx.json
ARG PIPER_VOICE_CONFIG_SHA256=95a23eb4d42909d38df73bb9ac7f45f597dbfcde2d1bf9526fdeaf5466977d77
WORKDIR /build
RUN mkdir -p /voice/bin /voice/models /voice/piper /voice/piper-voices
RUN set -e; \
    case "$INSTALL_VOICE" in \
      true|false) ;; \
      *) printf "INSTALL_VOICE='%s' must be true or false\n" "$INSTALL_VOICE" >&2; exit 1 ;; \
    esac; \
    if [ "$INSTALL_VOICE" = "true" ]; then \
      apt-get update; \
      apt-get install -y --no-install-recommends \
        build-essential cmake git wget ca-certificates; \
      # whisper.cpp — static libs so whisper-cli is self-contained apart from libc/libgomp/libstdc++.
      git clone --depth 1 --branch "$WHISPER_CPP_REF" https://github.com/ggerganov/whisper.cpp /build/whisper; \
      head=$(git -C /build/whisper rev-parse HEAD); \
      if [ "$head" != "$WHISPER_CPP_COMMIT" ]; then \
        printf 'whisper.cpp expected commit %s, found %s\n' "$WHISPER_CPP_COMMIT" "$head" >&2; \
        exit 1; \
      fi; \
      cmake -S /build/whisper -B /build/whisper/build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF; \
      cmake --build /build/whisper/build --target whisper-cli -j "$(nproc)"; \
      cp /build/whisper/build/bin/whisper-cli /voice/bin/whisper-cli; \
      # whisper model (verified against WHISPER_MODEL_SHA256).
      wget -qO /voice/models/ggml-base.en.bin "$WHISPER_MODEL_URL"; \
      printf '%s  %s\n' "$WHISPER_MODEL_SHA256" /voice/models/ggml-base.en.bin | sha256sum -c -; \
      # Piper release (bundles the piper binary, its shared libs, and espeak-ng-data).
      wget -qO /build/piper.tar.gz "$PIPER_RELEASE_URL"; \
      printf '%s  %s\n' "$PIPER_RELEASE_SHA256" /build/piper.tar.gz | sha256sum -c -; \
      tar -xzf /build/piper.tar.gz -C /voice/piper --strip-components=1; \
      # Piper voice (onnx weights + json config side by side, each verified by SHA-256).
      wget -qO /voice/piper-voices/en_US-amy-medium.onnx "$PIPER_VOICE_URL"; \
      printf '%s  %s\n' "$PIPER_VOICE_SHA256" /voice/piper-voices/en_US-amy-medium.onnx | sha256sum -c -; \
      wget -qO /voice/piper-voices/en_US-amy-medium.onnx.json "$PIPER_VOICE_CONFIG_URL"; \
      printf '%s  %s\n' "$PIPER_VOICE_CONFIG_SHA256" /voice/piper-voices/en_US-amy-medium.onnx.json | sha256sum -c -; \
      rm -rf /var/lib/apt/lists/* /build/whisper /build/piper.tar.gz ; \
    else \
      echo "INSTALL_VOICE=false — skipping voice toolchain (VOICE_ENABLED must be false at runtime)" ; \
    fi

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
# Piper's bundled shared libraries live beside its binary; add that dir so the dynamic loader finds them
# when the TTS service execs piper. libgomp1 is whisper.cpp's OpenMP runtime. ffmpeg normalizes uploaded
# voice clips (Opus/webm/ogg/mp4/any-rate WAV) to the 16 kHz mono PCM WAV whisper.cpp requires.
ENV LD_LIBRARY_PATH=/opt/voice/piper
RUN apt-get update && apt-get install -y --no-install-recommends libgomp1 ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/*

# ── Claude Code CLI (the preferred, unmetered model provider) ────────────────────────────────────────
# The talk-to-Stewra agent runs on the operator's Claude Code SUBSCRIPTION via the `claude` CLI in print
# mode (see backend/src/agent-host/modelClient.ts) — no API key, no per-token cost. Install it globally so
# `claude` lands on PATH (/usr/local/bin); MODEL_PREFER_CLAUDE_CLI (default true) then auto-selects it once
# the `claude --version` probe passes. Runtime auth is a long-lived token from `claude setup-token`, passed
# as CLAUDE_CODE_OAUTH_TOKEN via stewra.env — NEVER baked into the image. DISABLE_AUTOUPDATER stops the CLI
# from mutating its global install at runtime; HOME (/root) stays writable for its per-invocation config.
ARG CLAUDE_CODE_VERSION=latest
ENV DISABLE_AUTOUPDATER=1
# Claude Code's postinstall fetches its native binary.
RUN npm install -g --allow-scripts=@anthropic-ai/claude-code @anthropic-ai/claude-code@${CLAUDE_CODE_VERSION} \
    && claude --version

# The workspace at runtime: node_modules (with the @stewra/* symlinks into packages/), the built
# package dists those symlinks resolve to, and the compiled API. tsx is not used in prod — the
# entrypoint and migrations run from compiled JS.
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/packages/shared-types/package.json ./packages/shared-types/package.json
COPY --from=build /app/packages/shared-types/dist ./packages/shared-types/dist
COPY --from=build /app/packages/agent-runtime/package.json ./packages/agent-runtime/package.json
COPY --from=build /app/packages/agent-runtime/dist ./packages/agent-runtime/dist
COPY --from=build /app/backend/package.json ./backend/package.json
COPY --from=build /app/backend/dist ./backend/dist
# Apple's root CA, which the App Store receipt/notification verifier chains every JWS x5c header to
# (backend/src/commerce/services/stores/appleStore.ts resolves it as ../../../../certs from its
# compiled location, i.e. /app/backend/certs). It is committed to the repo and was present in the
# build stage via `COPY . .`, but the runtime stage copies dist only — so without this line every
# purchase claim and every App Store server notification fails at verification. It is a public root
# certificate, not a secret.
COPY --from=build /app/backend/certs ./backend/certs

# Baked STT/TTS tools + models. Point stewra.env at these (see .env.example):
#   WHISPER_BIN=/opt/voice/bin/whisper-cli   WHISPER_MODEL=/opt/voice/models/ggml-base.en.bin
#   PIPER_BIN=/opt/voice/piper/piper         PIPER_VOICE=/opt/voice/piper-voices/en_US-amy-medium.onnx
#   FFMPEG_BIN=/usr/bin/ffmpeg               (installed above via apt; normalizes clips for whisper)
ARG INSTALL_VOICE=true
COPY --from=voice /voice /opt/voice

# Build-time voice smoke check: prove Piper, ffmpeg, and whisper-cli work together in the runtime
# image (matching backend/src/services/sttService.ts normalization). Skipped openly when
# INSTALL_VOICE=false.
RUN set -e; \
    case "$INSTALL_VOICE" in \
      true|false) ;; \
      *) printf "INSTALL_VOICE='%s' must be true or false\n" "$INSTALL_VOICE" >&2; exit 1 ;; \
    esac; \
    if [ "$INSTALL_VOICE" = "true" ]; then \
      printf 'Hello from the kitchen table.\n' > /tmp/voice-smoke-in.txt; \
      /opt/voice/piper/piper \
        --model /opt/voice/piper-voices/en_US-amy-medium.onnx \
        --output_file /tmp/voice-smoke.wav < /tmp/voice-smoke-in.txt; \
      ffmpeg -hide_banner -loglevel error -y \
        -i /tmp/voice-smoke.wav \
        -ar 16000 -ac 1 -c:a pcm_s16le \
        /tmp/voice-smoke-16k.wav; \
      /opt/voice/bin/whisper-cli \
        -m /opt/voice/models/ggml-base.en.bin \
        -f /tmp/voice-smoke-16k.wav \
        -otxt -of /tmp/voice-smoke-out -nt; \
      test -s /tmp/voice-smoke-out.txt; \
      if ! grep -qi 'kitchen' /tmp/voice-smoke-out.txt || ! grep -qi 'table' /tmp/voice-smoke-out.txt; then \
        echo "Voice smoke check failed; whisper-cli transcribed:" >&2; \
        cat /tmp/voice-smoke-out.txt >&2; \
        exit 1; \
      fi; \
      rm -f /tmp/voice-smoke-in.txt /tmp/voice-smoke.wav /tmp/voice-smoke-16k.wav /tmp/voice-smoke-out.txt; \
    else \
      echo "INSTALL_VOICE=false — skipping voice smoke check"; \
    fi

# Matches the backend's default PORT (config.port). The host maps a loopback port to this.
EXPOSE 3001
CMD ["node", "backend/dist/index.js"]
