# O-05 — yt-dlp binary approval package

**Status:** INSTALLED 2026-11-30 — approved binary verified at `tools/yt-dlp/yt-dlp.exe`. URL ingestion remains disabled (see §13).
**Prepared:** 2026-11-30
**Ticket:** O-05 · unblocks the real-fetch half of T-012 / T-013
**Pinned manifest:** [`tools/yt-dlp/MANIFEST.json`](../tools/yt-dlp/MANIFEST.json)

---

## 1. Decision requested

Approve **one exact artifact**: `yt-dlp.exe` **2026.11.23** for Windows x64, installed to the
repository-local `tools/yt-dlp/` directory, verified against the SHA-256 below, and never
auto-updated.

Approval is for this digest, not for “yt-dlp” in general. Any other version or hash needs a new
manifest and a new approval.

---

## 2. Pinned artifact

| Field | Value |
|---|---|
| Version | **2026.11.23** (latest stable at preparation time) |
| Release page | `https://github.com/yt-dlp/yt-dlp/releases/tag/2026.11.23` |
| Asset | `yt-dlp.exe` |
| Official URL | `https://github.com/yt-dlp/yt-dlp/releases/download/2026.11.23/yt-dlp.exe` |
| SHA-256 | `622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c` |
| Size | **23,627,865 bytes** (22.53 MiB) |
| Kind | PyInstaller standalone Windows x64 executable |
| License | The Unlicense; third-party notices compiled into the binary |
| Destination | `tools/yt-dlp/yt-dlp.exe` |

**Why this asset:** yt-dlp’s official README for `2026.11.23` lists `yt-dlp.exe` as the
“Windows (Win10+) standalone x64 binary (recommended for Windows)”. The host is Windows 11 Pro
x64 (`10.0.26100`, Intel i7-6700HQ), so the 32-bit `yt-dlp_x86.exe` and ARM64 builds are
wrong for this machine.

**Why not the zip:** the `yt-dlp_win.zip` variant is an unpackaged build with no self-update.
The standalone `.exe` is the documented default, matches the resolver’s expected filename, and
needs no extraction. Self-update is only triggered by an explicit `-U` / `--update`, which this
app never passes.

---

## 3. Checksum verification

Two official, independent computations were compared.

| Source | Value |
|---|---|
| GitHub release API asset digest | `sha256:622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c` |
| Publisher `SHA2-256SUMS` line | `622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c  yt-dlp.exe` |
| Result | **Match** |

The publisher checksum file itself is 1,595 bytes with SHA-256
`40cbeef6bd7c0377479fe87e41add10488a511a1001519b7d4ba2ff67fba618c`; it was read from the
official release, not from a mirror.

**Not performed: OpenPGP signature verification.** The release also publishes
`SHA2-256SUMS.sig` (566 bytes, SHA-256
`acffd938a5caae8dbd81881042d8bffd6a3ff340569677a7a818fc6f1de3b447`). `gpg` is not installed
on this host, so no signature could be checked and no key management was performed. If you want
that guarantee, it is a separate zero-cost step
(install GnuPG or use an existing signer, import the release key, verify the `.sig`). It is not
required for the hash pin to be useful, but it is the only way to prove the checksum file
itself came from the yt-dlp maintainers rather than from the GitHub release account.

**What the check does and does not prove:** a matching SHA-256 detects corruption and
tampering on this host. It still trusts GitHub’s TLS and the yt-dlp release pipeline.

---

## 4. Size and disk requirements

| Item | Bytes | Human |
|---|---|---|
| `yt-dlp.exe` | 23,627,865 | 22.53 MiB |
| Checksum files (`SHA2-256SUMS` + `.sig`) | 2,161 | 2.1 KiB |
| Peak with a staged download + final copy | 47,255,730 | 45.07 MiB |
| Recommended preflight gate | 67,108,864 | 64 MiB |
| Operating reserve that must remain free | 1,073,741,824 | 1.00 GiB |
| Free measured at preparation | 8,312,553,472 | 7.74 GiB |

The install fits comfortably: after a 45 MiB peak write the volume still has about **7.70 GiB**
free, far above the reserve and above the project’s 480 MiB `installTools` stage budget. This is
a rounding error next to the 7.5 GiB render headroom already verified.

The future installer should follow the FFmpeg rule: refuse before writing anything if peak
write plus the 1 GiB reserve does not fit. The actual installer is not part of this package.

---

## 5. Compatibility with the existing implementation

### Resolver

`resolveYtDlpBinary()` in
`ai-podcast-clipper-frontend/src/lib/sources/ytdlp.ts` searches:

1. `YTDLP_PATH`, if set and non-empty;
2. `tools/yt-dlp/<exe>` walking up five directory levels from the working directory;
3. every `PATH` entry.

With the app running from `ai-podcast-clipper-frontend`, level 0 checks
`ai-podcast-clipper-frontend/tools/yt-dlp/yt-dlp.exe` (absent) and **level 1 checks
`ai-podcast-clipper-saas/tools/yt-dlp/yt-dlp.exe`** — the proposed destination. Launching from
the repo root hits at level 0. Both work.

`yt-dlp` is **not** currently on `PATH`, and `tools/yt-dlp/` contains only the manifest — the
executable is absent — so the resolver currently throws `YtDlpMissingError` naming O-05.
Installing to the proposed path is exactly what the resolver expects; no code change is
required.

### Runner

`createSpawnYtDlpRunner({ binaryPath })` calls `spawn(binaryPath, args, { shell: false,
windowsHide: true })`. A native `.exe` is the direct case; `prefixArgs` remains empty and is only
for interpreter or fake-process use. Spawn failures (including a blocked executable) become
typed `YtDlpError`s, not silent hangs.

### CLI arguments

Every flag used by the implemented probe and range argv is documented in the `2026.11.23`
README: `-J`/`--dump-single-json`, `--no-playlist`, `--no-warnings`, `--ignore-config`,
`--download-sections`, `--force-keyframes-at-cuts`, `--extract-audio`, `--audio-format`,
`--postprocessor-args`, `-f`/`--format`. `--ignore-config` also means a user-level yt-dlp
config cannot inject cookies, proxies or update flags.

### The important limitation: installing does **not** enable URL ingestion

`youtubeAdapter` and `twitchAdapter` are constructed with **no runner**, so the default registry
continues to report:

```
YOUTUBE  probe: false  range: false  chatReplay: false
TWITCH   probe: false  range: false  chatReplay: false
```

Putting a binary on disk changes nothing at runtime. Wiring
`createSpawnYtDlpRunner({ binaryPath: resolveYtDlpBinary() })` into the composition root is a
separate, reviewed code change with its own tests. O-05 only removes the reason that change was
blocked.

### FFmpeg gap (known, deliberately unchanged)

A yt-dlp `-J` probe does **not** need FFmpeg. The range argv uses `--extract-audio`, which
**does** need FFmpeg. The project has a portable pair at `tools/ffmpeg/`, but that directory is
not on `PATH`, and `buildYtDlpRangeArgs` does not pass `--ffmpeg-location`. So after O-05:

- metadata probe: works;
- range fetch: would fail unless the future fetch step passes
  `--ffmpeg-location <project>/tools/ffmpeg` **or** the operator adds the pair to `PATH`.

This is intentional: O-05 is a binary install, not a behaviour change. The fetch step is still
unwritten; its implementation must close this gap as part of T-012/T-013 and be tested with a
real range. Installing FFmpeg or altering `PATH` is **not** part of this approval.

---

## 6. Proposed installation procedure (after approval only)

Not executed. The operator or the next approved run should perform these steps.

1. Re-measure free space; abort if free minus 64 MiB would fall below the 1 GiB reserve.
2. Create `tools/yt-dlp/` if absent.
3. Download the pinned URL to `tools/yt-dlp/.yt-dlp.exe.download` with redirects allowed and
   no shell interpolation.
4. Check the downloaded size is exactly `23,627,865` bytes.
5. Compute SHA-256 and compare to the pin. On any mismatch, delete the temporary file and stop
   without replacing anything.
6. Run `Unblock-File` on the temporary file (a no-op if no Mark-of-the-Web is present).
7. Move it over `tools/yt-dlp/yt-dlp.exe` in one rename on the same volume.
8. Run `tools\yt-dlp\yt-dlp.exe --version`; expect `2026.11.23`.
   If it fails with a missing `MSVCR100.dll`, stop: installing the VC++ 2010 redistributable is a
   separate approval.
9. Write `tools/yt-dlp/INSTALL.txt` with the actual size, actual hash, source URL and timestamp,
   mirroring `tools/ffmpeg/INSTALL.txt`.
10. Run `npm test` (or the focused `tests/sources/*.test.ts` glob). No code changed, so the
    suite should stay at 680 pass; a change here would indicate an unexpected binary influence.

The binary itself must stay untracked. `.gitignore` ignores `tools/yt-dlp/*.exe` and staged
`*.download` files; the manifest and `INSTALL.txt` remain tracked as provenance.

---

## 7. Rollback

Rollback is local file deletion; there is no database, B2, Neon, Modal or `.env` state to undo.

1. Stop the app if it is running.
2. Delete `tools/yt-dlp/yt-dlp.exe` (and `INSTALL.txt` if desired).
3. If `YTDLP_PATH` was set for the install, clear it.
4. Leave or remove `MANIFEST.json`; it is inert.

The application returns to exactly its pre-O-05 behaviour: no binary, `YtDlpMissingError`, and
the default registry still refusing both URL kinds with `probe: false` / `range: false`. No
retry loop, no partial state, no orphaned render output.

---

## 8. Replacement / upgrade procedure

Treat every version as a new pin; never edit only the version string.

1. Read the new release’s official metadata and `SHA2-256SUMS`; record version, URL, size and
   SHA-256.
2. Cross-check the new hash against the GitHub API asset digest (and ideally the `.sig`).
3. Update `tools/yt-dlp/MANIFEST.json` and this document’s pin.
4. Download to a new temporary file, verify size and hash.
5. Rename the current `yt-dlp.exe` to `yt-dlp.exe.previous` (keeps a same-version rollback for
   the duration of the swap only).
6. Move the verified new file into place; run `--version`; run one probe against an
   operator-approved public URL.
7. On success, delete `.previous`; on failure, move `.previous` back and stop.

Never run `yt-dlp -U` or `--update`. The application’s argv never includes them, and
`--ignore-config` prevents a user config from adding them. A pinned binary will eventually fail
when YouTube changes its extractor; upgrading deliberately is the correct response, not silent
self-update.

---

## 9. Isolation confirmation

| Surface | Effect |
|---|---|
| **Vivid Gen** (`Documents/vivid-gen`, `Vivid-Gen-V2`, `vividgen-authrepair-backups`) | None. Different directories, no shared code, no shared env, no shared Python environment. |
| **Python environments** (including `C:\Users\SAMSUNG\anaconda3`) | None. `yt-dlp.exe` is a PyInstaller standalone build; no `pip`, no `site-packages`, no interpreter changes. It runs as its own process. |
| **FFmpeg** (`tools/ffmpeg`) | None at install time. The binary is not modified, replaced or moved. It is only consumed at runtime if a future fetch passes its location. |
| **`.env` / `.env.local` / credentials** | None. The install reads no env file and writes none. yt-dlp is invoked with `--ignore-config`; no cookies or credentials are passed. |
| **Neon / Prisma / database** | None. No connection, no migration, no schema change. |
| **Backblaze B2** | None. No bucket/object/CORS change. |
| **Modal** | None. No app deploy, no GPU dispatch, no spend. |
| **Source-adapter behaviour** | None. No code change in this package; `probe: false` / `range: false` remain. |
| **UI / redesign** | None. No component, style or layout change. |

---

## 10. Security, licensing and platform concerns

### Security

- **Unsigned executable.** The binary is not code-signed. Windows SmartScreen may warn on first
  run, and a browser download may carry Mark-of-the-Web. Verify the SHA-256 first, then
  `Unblock-File`; do **not** add a Defender exclusion without separate approval.
- **PyInstaller extraction.** One-file builds unpack themselves into a per-run `%TEMP%\_MEI…`
  directory. This can trigger heuristic antivirus alerts. The directory is removed when the
  process exits; a crash can leave a stale one. Nothing is written outside `%TEMP%` and the
  destination.
- **Install-time integrity only.** The resolver and runner do not re-hash the executable on each
  spawn (that would read ~23 MB per probe). If someone replaces the file after installation,
  the pin does not detect it. A startup integrity check could be added later; it is not part of
  this package.
- **`YTDLP_PATH` override.** An operator can point the resolver at any executable, bypassing the
  pin. That is deliberate for local override, but it means the pin is a policy, not a sandbox.
- **Network egress.** yt-dlp contacts YouTube/Twitch directly. `--ignore-config` disables
  cookies and user config; no account credentials are supplied. Only public VODs should be
  probed.

### Licensing

- yt-dlp is released under **The Unlicense** (public domain dedication).
- The standalone binary embeds third-party components whose notices are compiled into
  `THIRD_PARTY_LICENSES.txt`; those notices still apply to the binary.
- The binary stays **local-only and gitignored**; this repository does not redistribute it, so
  no new redistribution obligation is introduced. The existing project `LICENSE.MD` is
  unchanged.

### Platform compliance

- yt-dlp supports Windows 10+ x64; the host is Windows 11 Pro x64, so it is supported.
- The official README notes the **Microsoft Visual C++ 2010 SP1 Redistributable** may be needed
  if `MSVCR100.dll` is missing. It is not installed by this package; a failure of
  `yt-dlp.exe --version` would require a separate approval.
- Downloading a public VOD still has to respect the platform’s terms of service and the
  uploader’s copyright. The app already requires a rights confirmation before a source is
  accepted; O-05 does not weaken that gate.
- The pin will age. YouTube extractor changes can break a pinned version; the replacement
  procedure above is the intended response.

---

## 11. What approval unlocks — and what it does not

**Unlocks**

- Placing the verified binary at `tools/yt-dlp/yt-dlp.exe`.
- Implementing and testing the real range-fetch half of T-012/T-013 (still a code change with
  review and tests).
- A first live probe against one **operator-approved** public URL.

**Does not unlock**

- URL ingestion in the running app (`probe` / `range` stay `false` until the runner is wired).
- Any GPU/Modal dispatch, paid API, subscription or credit spend.
- Any database migration, B2/Neon/auth change, or `.env` edit.
- Any FFmpeg install, `PATH` change or VC++ redistributable install.
- Any change to Vivid Gen or the existing UI.

---

## 12. Approval

Reply with one of:

- **Approve O-05** — install `yt-dlp.exe` 2026.11.23 with SHA-256
  `622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c` at
  `tools/yt-dlp/yt-dlp.exe`.
- **Approve with changes** — specify a different version, location or verification requirement.
- **Reject** — the adapters stay offline and URL ingestion stays disabled.

---

## 13. Installation result (2026-11-30)

Approved for this exact digest only, then installed and verified.

| Check | Result |
|---|---|
| Approval | Explicit O-05 approval, 2026-11-30, for `622ed480…e5c` only |
| Download | Official URL only; no mirror, no alternate asset |
| Staged size | 23,627,865 bytes — exact match |
| Staged SHA-256 | `622ed48023cac1daa52a3bf3a6ac38f03514de214b5f0fa069389fd0f6d17e5c` — exact match |
| Final path | `C:\Users\SAMSUNG\Documents\ai-podcast-clipper-saas\tools\yt-dlp\yt-dlp.exe` |
| Final size / SHA-256 | Same as staged; re-hashed after the move |
| `--version` | `2026.11.23`, exit 0; no missing DLL reported |
| Resolver | Found the project binary from both the frontend and the repo root |
| Registry | YOUTUBE and TWITCH still `probe: false`, `range: false`, `chatReplay: false` |
| Tests | 680 pass / 0 fail / 0 skipped |
| Typecheck | Clean |
| Git | Executable ignored; only the pre-existing `backend/asd` remains dirty |
| Free after install | 8,213,110,784 bytes = 7.65 GiB |

No YouTube/Twitch fetch was run, no VC++ redistributable was installed, no Defender exclusion
was added, and no Modal, paid-API, database or infrastructure action was taken. The next step —
wiring the runner, adding the FFmpeg location and testing a real range — is a separate review.
