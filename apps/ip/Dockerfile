# A static musl binary on scratch, as serve-from-env is: it fetches its
# databases itself, over rustls with webpki's roots compiled in, so the image
# needs no certificate store and no userland.
#
# Compiled by CI's `binary` job rather than here: a `cargo build` inside a
# Dockerfile is one atomic layer, and an arm64 one would run emulated. The
# context is a directory holding `<arch>/ip` for each target architecture,
# which CI assembles in `dist/`. Reproduced locally:
#
#   docker buildx build -f apps/ip/Dockerfile --platform linux/amd64 dist
FROM scratch

# --chmod because actions/upload-artifact does not preserve modes.
ARG TARGETARCH
COPY --chmod=755 ${TARGETARCH}/ip /ip

USER 65534:65534
EXPOSE 8080

ENTRYPOINT ["/ip"]
