# The tools koan's backup runs (packages/home/src/koan-backup.ts).
#
# Built ahead rather than installed by each run, so the pod that reads koan's
# database and keys needs no network at all, and a night's backup does not
# depend on a package mirror. busybox-extras is for httpd.
FROM docker.io/library/alpine:3.23

RUN apk add --no-cache age busybox-extras curl sqlite

USER 1000:1000
