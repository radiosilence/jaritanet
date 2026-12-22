# Copies a service's state off the host: see backup.ts. Node runs the
# TypeScript as it is, so there is nothing to build.
FROM docker.io/library/node:24.24.0-alpine

RUN apk add --no-cache age curl postgresql17-client
COPY backup.ts /backup.ts

USER 65534:65534
CMD ["node", "/backup.ts"]
