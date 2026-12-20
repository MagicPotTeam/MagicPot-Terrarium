# Browser snapshot fixtures — provenance and license

The five `*.txt` files in this directory are verbatim copies of the KohakuTerrarium v2.2.7
browser snapshot fixtures:

- Upstream: `KohakuTerrarium` v2.2.7, commit `3bd6d3ae9db980d57e481ed0de11d73f64c7eace`
- Upstream paths:
  `tests/fixtures/browser/snapshots/{controls,controls_after,edge,frames,hidden}.txt`
- License: **KohakuTerrarium License 1.0** (Apache License 2.0 with additional terms; see the
  upstream repository's `LICENSE`). The files are copied unchanged and are used only as test
  fixtures in this repository.

Ported code that consumes these fixtures carries a source header in
`packages/app/src/main/api/agentThreadBrowserSnapshot.ts` and
`packages/app/src/main/api/agentThreadBrowserRefs.ts`.
