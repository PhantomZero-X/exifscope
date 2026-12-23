# ExifScope

**ExifTool in your browser. Every tag, no terminal, no upload.**

Drop a photo, video, audio file or document and read its complete metadata —
EXIF, GPS with offline place names, XMP, IPTC, MakerNotes, ICC profiles,
embedded thumbnails, validation warnings — using Phil Harvey's actual
**ExifTool 13.70** compiled to WebAssembly and running 100% on your device.

## Why WebAssembly instead of a server?

ExifTool is Perl. Vercel (where this is hosted) has no Perl runtime, and
uploading private photos to a server just to read their GPS coordinates is
backwards. So ExifScope ships the real ExifTool engine to the browser:

- Upstream cloned from <https://github.com/exiftool/exiftool> (13.70,
  revision `a990b69be950be44677e70a216420584e1d13685`)
- Browser packaging: [`@colorhythm/exiftool-wasm`](https://github.com/colorhythm/exiftool-wasm)
  1.0.15 (ExifTool 13.70 + zeroperl), forked from
  [`6over3/exiftool`](https://github.com/6over3/exiftool)
- Verified tag-for-tag against the terminal build: `GPS.jpg` from the
  upstream test suite returns the same 94 tags in WASM and in Perl, plus
  12 offline geolocation tags and validation output on top.

## What it asks ExifTool for

```
exiftool -json -G1 -a -u -all -validate -api Geolocation=1 [-ee] [-n] FILE
```

- `-G1` family-1 groups (IFD0, ExifIFD, GPS, XMP-dc, MakerNotes, …)
- `-a -u -all` duplicates, unknown tags, everything
- `-validate` warnings/errors, `-api Geolocation=1` offline city/country/timezone
- `-ee` optional deep scan of embedded documents
- a second `-n` pass for raw numeric values

Plus: multi-file queue, drag/drop/paste, search, group filters, terminal-style
raw view, JSON/CSV/TXT export, SHA-256, privacy-exposure panel (GPS, serials,
identity tags, embedded thumbnail), and metadata cleaning
(`-all=`, GPS-only, EXIF+XMP+IPTC) with a re-scan of the cleaned copy.

## Privacy

Files never leave the device. No uploads, no analytics, no tracking.
The only download is the site itself and, on first use, the ~8 MB
(compressed) ExifTool WebAssembly engine, cached afterwards.

## Develop

```bash
npm install
npm run dev     # local dev
npm run build   # tsc + vite build -> dist/
```

Note: `@colorhythm/exiftool-wasm` is pinned to 1.0.15 because `src/main.ts`
imports its `.wasm` asset by filename (Vite cannot see the package's
variable `new URL(...)` reference) and passes it via the package's
custom-fetch option. Bump both together.

## Credits & licenses

- ExifTool © Phil Harvey — GNU GPL / Artistic License —
  <https://exiftool.org>, <https://github.com/exiftool/exiftool>
- `@colorhythm/exiftool-wasm` — Apache-2.0; zeroperl by Andrew Sampson
- ExifScope front-end — MIT. Not affiliated with Phil Harvey.

Metadata can lie: timestamps and GPS are whatever the file claims, not proof.
