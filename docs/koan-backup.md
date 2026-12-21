# koan's backup

koan's accounts, API keys, playlists, and play history exist only in
`/var/lib/koan` on `lady`. Each night `koan-backup-pack` writes `koan.db`,
`auth/`, and `config.local.toml` there into one archive, and
`koan-backup-fetch` copies it to `/var/lib/koan-backups` on `sympathy`, which
keeps the newest 14 and the first of each of the last six months. A restore can lose up to a day. `covers/` is left out,
since koan fetches covers again. The music library is not backed up by this.

- The database is copied with `VACUUM INTO`, because copying the files of a live
  WAL database can capture half a transaction.
- An archive holds sealed passwords and the key that seals them, so it is
  encrypted with [age](https://age-encryption.org) before it leaves `lady`, to a
  public key whose private half is on neither node.
- The archive is unpacked and compared with what went into it before it is
  encrypted, since nothing can look inside it afterwards.
- `sympathy` fetches, and names each archive by when it arrived. Someone in
  control of `lady` cannot delete the copies it holds, but can send junk in place
  of new ones, which `sympathy` cannot tell from a real archive. After 14 nights
  of that, only the monthly copies are good. A trial restore now and then is the
  one thing that finds it.
- The pod that reads koan's state has no network access.

Failures are reported to Telegram, including an archive that is not newer than
the last. Each Monday's success is reported too, so a week with no message means
the fetch is not running.

## Turning it on

The image, `ghcr.io/radiosilence/jaritanet-koan-backup`, has to be public, as the
cluster pulls it without credentials. Then generate the key pair with `age-keygen`, save the whole output in 1Password as
"koan backup key", and set `KOAN_BACKUP_RECIPIENT` in
`packages/infra/src/services.ts` to the public key (`age1...`). Without the
private key no archive can be read, and replacing it does not re-encrypt older
ones. The first run can be started by hand:

```sh
kubectl create job -n jaritanet --from=cronjob/koan-backup-pack koan-backup-pack-first
kubectl create job -n jaritanet --from=cronjob/koan-backup-fetch koan-backup-fetch-first
```

## Restoring

Copy an archive from `sympathy`, with the private key in `key.txt`:

```sh
mkdir restore && age -d -i key.txt koan-<time>.tar.gz.age | tar -xzp -C restore
```

With koan stopped, move aside the old `koan.db`, `koan.db-wal`, and
`koan.db-shm`, put the restored files in `/var/lib/koan`, owned by uid 1000, and
start koan. An old `-wal` left beside a restored database corrupts it.

For a trial restore anywhere else, leave out `auth/`: its signing keys can mint
tokens the real server accepts.
