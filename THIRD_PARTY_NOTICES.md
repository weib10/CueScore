# Third-party notices

This project and its portable distribution include third-party components.
Their original license files remain authoritative.

## homr 0.7.0

- Purpose: local optical music recognition.
- Source: <https://github.com/liebharc/homr>
- License: GNU Affero General Public License v3.0.
- The installed license is retained at
  `homr-runtime/lib/python3.12/site-packages/homr-0.7.0.dist-info/licenses/LICENSE`
  in the portable distribution.
- The ONNX model files shipped by the homr package are preserved unmodified.
- An installation may instead select a separately installed homr release
  (for example 0.7.1) through `homr-select.json`; that environment keeps
  its own license files under its `site-packages/homr-*.dist-info/`.

## CPython 3.12 and Python packages

The portable recognizer includes CPython 3.12 and the Python packages needed
by homr. CPython's license is retained at
`homr-runtime/lib/python3.12/LICENSE.txt`. Package-specific license and notice
files remain inside their package or `.dist-info` directories. This includes
ONNX Runtime, NumPy, OpenCV, Pillow, RapidOCR, Requests, Shapely and their
transitive dependencies.

## PyMuPDF 2.3, fontTools 4.69.1

- Purpose: reading the notes of a drawn (vector) score PDF.
- Source: <https://github.com/pymupdf/PyMuPDF>, <https://github.com/fonttools/fonttools>
- License: PyMuPDF and the MuPDF library in it under the GNU Affero General Public
  License v3.0; fontTools under the MIT License.
- Not part of a release. They are installed into an environment of their own from
  `windows/pdf-reader-requirements.lock`, with NumPy and Pillow, and keep their license
  files there.

## Outlines of music signs

- Purpose: telling which sign a character of a music font is, by its shape.
- `vector_read/signs.json` holds single outlines from the fonts Bravura, Petaluma, Leland,
  Leipzig and Gootville, in the form Verovio 6.4.0 ships them. It cannot be used as a font.
- License: SIL Open Font License 1.1. Copyright notices and the license are in
  `vector_read/SIGNS-LICENSE.txt`.

## PDF.js 6.2.108

- Purpose: local rendering of the original score PDF in the browser.
- Source: <https://github.com/mozilla/pdf.js>
- License: Apache License 2.0.
- The portable `public-site/pdf.worker.min.mjs` file is copied from the `pdfjs-dist`
  package without source modifications.
- The portable `public-site/pdfjs/wasm/`, `public-site/pdfjs/cmaps/`, and
  `public-site/pdfjs/standard_fonts/` assets are copied from `pdfjs-dist` without
  source modifications (excluding `quickjs-eval.*`). Their bundled licenses are
  retained alongside them:
  - `LICENSE_JBIG2` (PDFium BSD 3-Clause and Apache License 2.0) for `jbig2.wasm` and `jbig2_nowasm_fallback.js`.
  - `LICENSE_OPENJPEG` (BSD 2-Clause License) for `openjpeg.wasm` and `openjpeg_nowasm_fallback.js`.
  - `LICENSE_QCMS` (MIT License) for `qcms_bg.wasm`.
  - `cmaps/LICENSE` for packed Adobe CMap files.
  - `standard_fonts/LICENSE_FOXIT` and `standard_fonts/LICENSE_LIBERATION` for fallback standard fonts.

## OpenSheetMusicDisplay 3.0.0

- Purpose: local rendering of recognized MusicXML notation in the browser.
- Source: <https://github.com/opensheetmusicdisplay/opensheetmusicdisplay>
- License: BSD 3-Clause License (bundles VexFlow under the MIT License and JSZip 3.10.2 / pako under the MIT License).

```text
Copyright 2019 PhonicScore

Redistribution and use in source and binary forms, with or without modification,
are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

3. Neither the name of the copyright holder nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON
ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.

Bundled JSZip v3.10.2:
(c) 2009-2016 Stuart Knightley <stuart [at] stuartk.com>
Dual licensed under the MIT license or GPLv3. Uses pako (MIT license).
```

## MuseScore MS Basic samples

The M4A (AAC) samples under `site/public/audio/`, except `instruments/cello-solo.m4a`,
`instruments/cello-pizz.m4a` and `instruments/clarinet-recorded.m4a`, are rendered from the MS Basic
SoundFont distributed with MuseScore. They are covered by the MIT License and
retain the copyright and permission notice in
`site/public/audio/MS-Basic-LICENSE.md`.

## Karoryfer x bigcat cello samples

`site/public/audio/instruments/cello-pizz.m4a` (plucked) is built from the solo
cello recordings of Karoryfer x bigcat cello by Karoryfer Lecolds and bigcat
instruments, played by Kamila Borowiak:
<https://github.com/sfzinstruments/karoryfer-bigcat.cello>. The library is
dedicated to the public domain under CC0 1.0. The recordings were tuned,
levelled and encoded to M4A (AAC) by `workbench/player-spike/fixtures/build_cello_pizz_samples.py`.

## TinySOL clarinet and cello samples

`site/public/audio/instruments/clarinet-recorded.m4a` and `cello-solo.m4a` are
built from TinySOL 6.0 by Carmine-Emanuele Cella, Daniele Ghisi, Vincent
Lostanlen, Fabien Lévy, Joshua Fineberg and Yan Maresz, recorded at Ircam:
<https://zenodo.org/record/3685367>. License: Creative Commons Attribution 4.0
International, <https://creativecommons.org/licenses/by/4.0/>. Changes were made:
the recordings were cut, tuned, resampled, levelled, looped and encoded to M4A (AAC) by
`workbench/player-spike/fixtures/build_tinysol_samples.py`.

## JavaScript dependencies

Development and build dependencies are declared in
`workbench/player-spike/site/package.json` and locked by `pnpm-lock.yaml`.
They are not copied wholesale into the portable distribution; the browser
bundle contains the portions bundled by esbuild under their respective
licenses.
