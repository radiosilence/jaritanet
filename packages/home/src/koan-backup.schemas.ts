import { AbsolutePath } from "@jaritanet/k8s";
import * as z from "zod";

export const KoanBackupConfSchema = z.object({
  /**
   * The age public key archives are encrypted to. Its private half belongs in
   * the password manager and on neither node.
   */
  recipient: z.string().regex(/^age1[a-z0-9]{58}$/, "must be an age recipient"),
  /** The node koan runs on, and its state directory there. */
  koanNode: z.string(),
  state: AbsolutePath,
  /** Where that node leaves archives to be fetched. */
  outbox: AbsolutePath.default("/var/lib/koan-backup-outbox"),
  /** The node that keeps the copies, and where. */
  backupNode: z.string(),
  backups: AbsolutePath.default("/var/lib/koan-backups"),
  keep: z.number().int().positive().default(14),
  /** Both before the nodes' 04:00 reboot window, the fetch once the pack is done. */
  packSchedule: z.string().default("30 2 * * *"),
  fetchSchedule: z.string().default("15 3 * * *"),
  timeZone: z.string().default("Europe/London"),
  toolsImage: z.string().default("docker.io/library/alpine:3.23"),
  busyboxImage: z.string().default("docker.io/library/busybox:1.38"),
  curlImage: z.string().default("docker.io/curlimages/curl:8.17.0"),
});
