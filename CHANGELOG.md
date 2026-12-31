# Changelog

## [1.37.0](https://github.com/CoderizeHQ/actions/compare/v1.36.1...v1.37.0) (2026-12-31)


### Features

* **fleet:** advisory sweep, slice 4a: --audit-failures scans only repos with a red Dependency audit ([#175](https://github.com/CoderizeHQ/actions/issues/175)) ([0f91e25](https://github.com/CoderizeHQ/actions/commit/0f91e25fc83c8a666b7982072ea55607f02c0e69))

## [1.36.1](https://github.com/CoderizeHQ/actions/compare/v1.36.0...v1.36.1) (2026-12-31)


### Bug Fixes

* **fleet:** advisory sweep skips repos with no pnpm-lock.yaml instead of reporting an error ([#171](https://github.com/CoderizeHQ/actions/issues/171)) ([fca456a](https://github.com/CoderizeHQ/actions/commit/fca456a76443fb07aa8b1189a22fb844436047d4))

## [1.36.0](https://github.com/CoderizeHQ/actions/compare/v1.35.0...v1.36.0) (2026-12-31)


### Features

* **fleet:** advisory sweep, slice 3 of 4: update-branch on the PRs an override unblocks ([#167](https://github.com/CoderizeHQ/actions/issues/167)) ([019046e](https://github.com/CoderizeHQ/actions/commit/019046e78d48114da85c6232376d2a31fb09b629))


### Bug Fixes

* **fleet:** merge same-package overrides into one line in the advisory sweep ([#170](https://github.com/CoderizeHQ/actions/issues/170)) ([7122694](https://github.com/CoderizeHQ/actions/commit/712269455e98731f7552a775aafbc68df048ffc3))

## [1.35.0](https://github.com/CoderizeHQ/actions/compare/v1.34.0...v1.35.0) (2026-12-31)


### Features

* advisory sweep, slice 2 of 4: one Build card per advisory that (W-4784) ([#163](https://github.com/CoderizeHQ/actions/issues/163)) ([7615591](https://github.com/CoderizeHQ/actions/commit/76155917925e634a7c522211d053beb72f41dcad))

## [1.34.0](https://github.com/CoderizeHQ/actions/compare/v1.33.3...v1.34.0) (2026-12-31)


### Features

* advisory sweep, slice 1 of 4: detect moderate+ advisories across (W-4779) ([#161](https://github.com/CoderizeHQ/actions/issues/161)) ([779822d](https://github.com/CoderizeHQ/actions/commit/779822de7213fda6b61dfd8270bad9ff23c3b404))

## [1.33.3](https://github.com/CoderizeHQ/actions/compare/v1.33.2...v1.33.3) (2026-12-29)


### Bug Fixes

* **release-check:** release a merged lock file maintenance PR like merge-renovate does (W-4587) ([#158](https://github.com/CoderizeHQ/actions/issues/158)) ([0c4aaf8](https://github.com/CoderizeHQ/actions/commit/0c4aaf8b5042e882f2a93eadcdd4137f44934fc6))

## [1.33.2](https://github.com/CoderizeHQ/actions/compare/v1.33.1...v1.33.2) (2026-12-29)


### Bug Fixes

* **release-check:** let platform's sync of merge-renovate.yml pass the dependency-only release (W-4570) ([#155](https://github.com/CoderizeHQ/actions/issues/155)) ([297bd8f](https://github.com/CoderizeHQ/actions/commit/297bd8fde9a03efc5fcfabda0dc70b399d56379c))

## [1.33.1](https://github.com/CoderizeHQ/actions/compare/v1.33.0...v1.33.1) (2026-12-28)


### Bug Fixes

* **deploy-preview:** reuse a refresh base stored by another actions commit when each file's headers match (fleet policy) ([#150](https://github.com/CoderizeHQ/actions/issues/150)) ([979b9f5](https://github.com/CoderizeHQ/actions/commit/979b9f57def00691de3cec24a2a5f8d58651bc3a))

## [1.33.0](https://github.com/CoderizeHQ/actions/compare/v1.32.0...v1.33.0) (2026-12-28)


### Features

* **merge-renovate:** merge renovate's lock file maintenance on site repos (fleet policy) ([#147](https://github.com/CoderizeHQ/actions/issues/147)) ([9b5e56f](https://github.com/CoderizeHQ/actions/commit/9b5e56f3dd2dfd9fc6de36f3b5462ec5bf029c9a))

## [1.32.0](https://github.com/CoderizeHQ/actions/compare/v1.31.0...v1.32.0) (2026-12-28)


### Features

* **ci-tofu:** fleet policy: plan aws/live-apps on platform PRs ([#143](https://github.com/CoderizeHQ/actions/issues/143)) ([775d35f](https://github.com/CoderizeHQ/actions/commit/775d35f06900b9dd31ab90ca045e9207ea884204))

## [1.31.0](https://github.com/CoderizeHQ/actions/compare/v1.30.0...v1.31.0) (2026-12-27)


### Features

* **ci-tofu:** plan aws/live-mail on platform PRs ([#141](https://github.com/CoderizeHQ/actions/issues/141)) ([4101c49](https://github.com/CoderizeHQ/actions/commit/4101c49f080c9bf9cecb64ba5e19852c478f7882))

## [1.30.0](https://github.com/CoderizeHQ/actions/compare/v1.29.2...v1.30.0) (2026-12-26)


### Features

* **ci-tofu:** plan aws/live-dns on platform PRs, skipping a root not in the commit ([#139](https://github.com/CoderizeHQ/actions/issues/139)) ([cd0fe88](https://github.com/CoderizeHQ/actions/commit/cd0fe88aebc3f7b21a421400f73c54c34494764b))

## [1.29.2](https://github.com/CoderizeHQ/actions/compare/v1.29.1...v1.29.2) (2026-12-23)


### Bug Fixes

* **release:** leave Astro's remote-image variants out of the delete guard's count (fleet policy) ([#137](https://github.com/CoderizeHQ/actions/issues/137)) ([c48d348](https://github.com/CoderizeHQ/actions/commit/c48d348c2c9ebb186e92d34cd4f1dbf9998d4964))

## [1.29.1](https://github.com/CoderizeHQ/actions/compare/v1.29.0...v1.29.1) (2026-12-22)


### Bug Fixes

* **audit:** ignore five domutils advisories reached through svgo until 2027-02-01 (fleet policy) ([#134](https://github.com/CoderizeHQ/actions/issues/134)) ([d535c2d](https://github.com/CoderizeHQ/actions/commit/d535c2dec989b14f56dd653886c6fc03aca7234a))
* **audit:** ignore the sixth domutils advisory reached through svgo until 2027-02-01 (fleet policy) ([#135](https://github.com/CoderizeHQ/actions/issues/135)) ([f3f3d26](https://github.com/CoderizeHQ/actions/commit/f3f3d26f1696b109c337b9d8ed3ee6e3fb7f1703))

## [1.29.0](https://github.com/CoderizeHQ/actions/compare/v1.28.0...v1.29.0) (2026-12-21)


### Features

* merge-renovate's merge job reads the merge App's key from the main-only renovate-merge environment (fleet policy) ([#132](https://github.com/CoderizeHQ/actions/issues/132)) ([5d72957](https://github.com/CoderizeHQ/actions/commit/5d7295794b590f8f49892cb8a9803305e8770b05))

## [1.28.0](https://github.com/CoderizeHQ/actions/compare/v1.27.0...v1.28.0) (2026-12-19)


### Features

* shared publish-downloads workflow for app release files (fleet policy) ([#129](https://github.com/CoderizeHQ/actions/issues/129)) ([6091e30](https://github.com/CoderizeHQ/actions/commit/6091e3089a00989f6c670bcae028f80d3d3f7ea4))

## [1.27.0](https://github.com/CoderizeHQ/actions/compare/v1.26.0...v1.27.0) (2026-12-19)


### Features

* shared android build and release workflows (fleet policy) ([#127](https://github.com/CoderizeHQ/actions/issues/127)) ([2df72fd](https://github.com/CoderizeHQ/actions/commit/2df72fd2bd863f3f9dfb2531c76f6ac31ad4a213))

## [1.26.0](https://github.com/CoderizeHQ/actions/compare/v1.25.0...v1.26.0) (2026-12-18)


### Features

* publish a preview built with its feed's secrets (fleet policy) ([#125](https://github.com/CoderizeHQ/actions/issues/125)) ([fdc818e](https://github.com/CoderizeHQ/actions/commit/fdc818e5c05bd2cc1f13be0767619bbf7be485e8))

## [1.25.0](https://github.com/CoderizeHQ/actions/compare/v1.24.1...v1.25.0) (2026-12-17)


### Features

* **release-check:** count the release App's merge as James's ledger approval (B375, fleet policy) ([#122](https://github.com/CoderizeHQ/actions/issues/122)) ([d664fa8](https://github.com/CoderizeHQ/actions/commit/d664fa8649d6324f413c036587ef9d06aa8b4051))

## [1.24.1](https://github.com/CoderizeHQ/actions/compare/v1.24.0...v1.24.1) (2026-12-17)


### Bug Fixes

* decide Renovate merges on the run token and mint the merge App only for a yes (fleet policy, W-3413) ([#119](https://github.com/CoderizeHQ/actions/issues/119)) ([c30ed20](https://github.com/CoderizeHQ/actions/commit/c30ed207a8424b3e7d29fd56885d36c914d6c167))

## [1.24.0](https://github.com/CoderizeHQ/actions/compare/v1.23.3...v1.24.0) (2026-12-17)


### Features

* merge Renovate's green minor and patch site PRs as soon as CI passes (fleet policy, W-3413) ([#117](https://github.com/CoderizeHQ/actions/issues/117)) ([ccf4fc7](https://github.com/CoderizeHQ/actions/commit/ccf4fc7509ed829b503e4a658bc0286c6c9c5a02))

## [1.23.3](https://github.com/CoderizeHQ/actions/compare/v1.23.2...v1.23.3) (2026-12-17)


### Bug Fixes

* queue an app's image pushes per commit so a release commit's push is never cancelled ([#115](https://github.com/CoderizeHQ/actions/issues/115)) ([c9741a4](https://github.com/CoderizeHQ/actions/commit/c9741a4d6638d69f548f3eeacfb5a1c9bc13007c))

## [1.23.2](https://github.com/CoderizeHQ/actions/compare/v1.23.1...v1.23.2) (2026-12-16)


### Bug Fixes

* retry the tool downloads in the shared CI workflows so a GitHub 504 doesn't fail the check ([#113](https://github.com/CoderizeHQ/actions/issues/113)) ([efbaba9](https://github.com/CoderizeHQ/actions/commit/efbaba94210ec67204c308464392adc938498ba3))

## [1.23.1](https://github.com/CoderizeHQ/actions/compare/v1.23.0...v1.23.1) (2026-12-16)


### Performance Improvements

* **ci-tofu:** plan aws/live on PRs without re-reading its 1,700 resources ([#111](https://github.com/CoderizeHQ/actions/issues/111)) ([a6c5cda](https://github.com/CoderizeHQ/actions/commit/a6c5cdaaf3782066bd16d9c9c553448430403d29))

## [1.23.0](https://github.com/CoderizeHQ/actions/compare/v1.22.0...v1.23.0) (2026-12-16)


### Features

* **ci-node:** lint-workflows runs actionlint over the repo's workflows, on for actions' own PRs ([#109](https://github.com/CoderizeHQ/actions/issues/109)) ([61f21f9](https://github.com/CoderizeHQ/actions/commit/61f21f941b59a0d02fa976406e7cda54d439634e))

## [1.22.0](https://github.com/CoderizeHQ/actions/compare/v1.21.0...v1.22.0) (2026-12-15)


### Features

* **release-check:** let a script drop test globs whose every file the PR deletes ([#107](https://github.com/CoderizeHQ/actions/issues/107)) ([6d51863](https://github.com/CoderizeHQ/actions/commit/6d518630928ed3ea784041e10d0bb28979a8fe22))

## [1.21.0](https://github.com/CoderizeHQ/actions/compare/v1.20.0...v1.21.0) (2026-12-15)


### Features

* **policy:** a Renovate update's transitive 0.x minor and prerelease moves no longer hold the weekly release ([#105](https://github.com/CoderizeHQ/actions/issues/105)) ([4eceab9](https://github.com/CoderizeHQ/actions/commit/4eceab943c80c026b99b54c823c12728ccea7e44))

## [1.20.0](https://github.com/CoderizeHQ/actions/compare/v1.19.0...v1.20.0) (2026-12-15)


### Features

* **policy:** a merged PR that can't change the built site no longer blocks the weekly dependency release ([#103](https://github.com/CoderizeHQ/actions/issues/103)) ([0edebbf](https://github.com/CoderizeHQ/actions/commit/0edebbfc8843718829d4402bdbd36091f0e0fcec))

## [1.19.0](https://github.com/CoderizeHQ/actions/compare/v1.18.4...v1.19.0) (2026-12-15)


### Features

* **policy:** fleet-wide audit ignores that apply only through a named package ([#101](https://github.com/CoderizeHQ/actions/issues/101)) ([2d6448c](https://github.com/CoderizeHQ/actions/commit/2d6448ca77f57ed965cf90c09c5b83a6e8e67774))

## [1.18.4](https://github.com/CoderizeHQ/actions/compare/v1.18.3...v1.18.4) (2026-12-15)


### Bug Fixes

* **policy:** make release-pr-pass.yml valid YAML so site-checks can start ([#99](https://github.com/CoderizeHQ/actions/issues/99)) ([3ee0afb](https://github.com/CoderizeHQ/actions/commit/3ee0afb672382c8b6ee6b71b8b1bd58ceb24ea72))

## [1.18.3](https://github.com/CoderizeHQ/actions/compare/v1.18.2...v1.18.3) (2026-12-15)


### Bug Fixes

* **ci:** retry setup-node and pnpm once before failing ([#96](https://github.com/CoderizeHQ/actions/issues/96)) ([f7c88e5](https://github.com/CoderizeHQ/actions/commit/f7c88e51c3adc6e554322ef6cf94afcae48d9c0c))

## [1.18.2](https://github.com/CoderizeHQ/actions/compare/v1.18.1...v1.18.2) (2026-12-14)


### Bug Fixes

* **deps:** keep one @smithy/signature-v4 so the JS SigV4A signer registers where the S3 client looks ([#94](https://github.com/CoderizeHQ/actions/issues/94)) ([aa72960](https://github.com/CoderizeHQ/actions/commit/aa72960328dc9e70b52d26f32a0db98533b3dc39))

## [1.18.1](https://github.com/CoderizeHQ/actions/compare/v1.18.0...v1.18.1) (2026-12-14)


### Bug Fixes

* **policy:** report ci / ci-site and axe / axe on Release Please's PRs so they can merge ([#92](https://github.com/CoderizeHQ/actions/issues/92)) ([6acc0df](https://github.com/CoderizeHQ/actions/commit/6acc0df1f16b48222fd39937a472d624b5ce246a))

## [1.18.0](https://github.com/CoderizeHQ/actions/compare/v1.17.1...v1.18.0) (2026-12-14)


### Features

* **policy:** skip the site checks on Release Please's PRs ([#90](https://github.com/CoderizeHQ/actions/issues/90)) ([8552e4d](https://github.com/CoderizeHQ/actions/commit/8552e4d8a1e9283476672d490108ac21bc82ed17))

## [1.17.1](https://github.com/CoderizeHQ/actions/compare/v1.17.0...v1.17.1) (2026-12-13)


### Bug Fixes

* **ci-tofu:** stop planning the retired cloudflare/ai root ([#88](https://github.com/CoderizeHQ/actions/issues/88)) ([d19c8ce](https://github.com/CoderizeHQ/actions/commit/d19c8ce969370cfd5a8f914a232a8f284532b0a9))

## [1.17.0](https://github.com/CoderizeHQ/actions/compare/v1.16.0...v1.17.0) (2026-12-08)


### Features

* **apps:** build an amd64 app image beside the arm64 one and tag its releases vX.Y.Z-amd64 ([#87](https://github.com/CoderizeHQ/actions/issues/87)) ([8174871](https://github.com/CoderizeHQ/actions/commit/81748716e4147351bcf423dc0b323517559aea11))


### Bug Fixes

* **release:** check a delisted site's live robots.txt as open and every live page as noindex ([#84](https://github.com/CoderizeHQ/actions/issues/84)) ([a292c57](https://github.com/CoderizeHQ/actions/commit/a292c579a71e8ce51ae5290c110b40847f1ecf11))

## [1.16.0](https://github.com/CoderizeHQ/actions/compare/v1.15.3...v1.16.0) (2026-12-06)


### Features

* **ci-site:** add a delisted SEO mode for sites leaving search ([#82](https://github.com/CoderizeHQ/actions/issues/82)) ([a86aae4](https://github.com/CoderizeHQ/actions/commit/a86aae41bf2976ccf54035d3e462b6a12e278ea5))

## [1.15.3](https://github.com/CoderizeHQ/actions/compare/v1.15.2...v1.15.3) (2026-12-04)


### Bug Fixes

* **deploy-preview:** store data refreshes incrementally, reusing unchanged files through manifest v2 keys ([#80](https://github.com/CoderizeHQ/actions/issues/80)) ([2957c75](https://github.com/CoderizeHQ/actions/commit/2957c75914e9640b6ee98ec6ab7171dca2da6cbb))

## [1.15.2](https://github.com/CoderizeHQ/actions/compare/v1.15.1...v1.15.2) (2026-12-04)


### Bug Fixes

* cache only truly content-hashed files as immutable, with one hash rule for cache and delete guard ([#77](https://github.com/CoderizeHQ/actions/issues/77)) ([655c7fb](https://github.com/CoderizeHQ/actions/commit/655c7fb88d0f1d3ea5df0074a06d7ae7b9b62421))

## [1.15.1](https://github.com/CoderizeHQ/actions/compare/v1.15.0...v1.15.1) (2026-12-03)


### Bug Fixes

* leave content-hashed assets out of the publish delete guard's share ([#75](https://github.com/CoderizeHQ/actions/issues/75)) ([104b430](https://github.com/CoderizeHQ/actions/commit/104b430e4f8ba0381671b429bf3f68445a54d95c))

## [1.15.0](https://github.com/CoderizeHQ/actions/compare/v1.14.1...v1.15.0) (2026-12-03)


### Features

* **ci-tofu:** plan the github root with the run's own token, without the read App key ([#73](https://github.com/CoderizeHQ/actions/issues/73)) ([7d78d0a](https://github.com/CoderizeHQ/actions/commit/7d78d0ae889300ee0a14f784f3e5cd0dcc4cc4f8))

## [1.14.1](https://github.com/CoderizeHQ/actions/compare/v1.14.0...v1.14.1) (2026-12-01)


### Bug Fixes

* **ci-site:** count the root pnpm-workspace.yaml as a manifest in the lockfile guard ([#72](https://github.com/CoderizeHQ/actions/issues/72)) ([e74050a](https://github.com/CoderizeHQ/actions/commit/e74050ad1f604d27b487a8873719f6deb1e77422))
* **deploy-preview:** refuse an empty or unsafe build-dir and a build with no files ([#70](https://github.com/CoderizeHQ/actions/issues/70)) ([ed3b435](https://github.com/CoderizeHQ/actions/commit/ed3b435228125bdea94eea6f67f781379dfae721))

## [1.14.0](https://github.com/CoderizeHQ/actions/compare/v1.13.1...v1.14.0) (2026-11-27)


### Features

* set up go in ci-node when go-version-file names a go.mod ([#66](https://github.com/CoderizeHQ/actions/issues/66)) ([fba02d0](https://github.com/CoderizeHQ/actions/commit/fba02d06b41b3a155eb0f1378b2c2569eeb07927))

## [1.13.1](https://github.com/CoderizeHQ/actions/compare/v1.13.0...v1.13.1) (2026-11-27)


### Performance Improvements

* plan aws/live 30 resources at a time in ci-tofu ([#64](https://github.com/CoderizeHQ/actions/issues/64)) ([cdf87e7](https://github.com/CoderizeHQ/actions/commit/cdf87e7f0d3a8112b222f353800da7a7c981828a))

## [1.13.0](https://github.com/CoderizeHQ/actions/compare/v1.12.1...v1.13.0) (2026-11-25)


### Features

* send no per-site email for a held weekly release or the backup cron's repeat ([#62](https://github.com/CoderizeHQ/actions/issues/62)) ([d6c45ec](https://github.com/CoderizeHQ/actions/commit/d6c45ec0cdcfe9a89be70cc1372a5e710b9c1325))

## [1.12.1](https://github.com/CoderizeHQ/actions/compare/v1.12.0...v1.12.1) (2026-11-23)


### Bug Fixes

* let injected workspace packages through the lockfile checks ([#60](https://github.com/CoderizeHQ/actions/issues/60)) ([70c7ca0](https://github.com/CoderizeHQ/actions/commit/70c7ca059c48c4a89148c82e00c0201c2f65caf5))

## [1.12.0](https://github.com/CoderizeHQ/actions/compare/v1.11.0...v1.12.0) (2026-11-23)


### Features

* publish government sites from the Government account, never deleting there ([#57](https://github.com/CoderizeHQ/actions/issues/57)) ([6c09bc3](https://github.com/CoderizeHQ/actions/commit/6c09bc36be6dc10ebc4001326b41942db06b8bd9))

## [1.11.0](https://github.com/CoderizeHQ/actions/compare/v1.10.0...v1.11.0) (2026-11-23)


### Features

* refresh a site's feed data by rebuilding its released commit with named secrets, and release it with its data ([#55](https://github.com/CoderizeHQ/actions/issues/55)) ([c430a05](https://github.com/CoderizeHQ/actions/commit/c430a0581096b5967ecd88b7fb474844b77bbb2a))

## [1.10.0](https://github.com/CoderizeHQ/actions/compare/v1.9.0...v1.10.0) (2026-11-22)


### Features

* scan a sample of each big family of template pages in axe ([#53](https://github.com/CoderizeHQ/actions/issues/53)) ([52e069e](https://github.com/CoderizeHQ/actions/commit/52e069e8d95d6d205995071a12368bab3705d575))

## [1.9.0](https://github.com/CoderizeHQ/actions/compare/v1.8.0...v1.9.0) (2026-11-22)


### Features

* let a noindex site pass the SEO and release checks ([#47](https://github.com/CoderizeHQ/actions/issues/47)) ([96fe637](https://github.com/CoderizeHQ/actions/commit/96fe637754c7411543bc31372f268266bbfb5edc))

## [1.8.0](https://github.com/CoderizeHQ/actions/compare/v1.7.1...v1.8.0) (2026-11-21)


### Features

* rebuild a live site's released commit when its build-time content changes ([#50](https://github.com/CoderizeHQ/actions/issues/50)) ([330fe66](https://github.com/CoderizeHQ/actions/commit/330fe6600d379fd7a2db2b8cbb5608d1cdc09b94))

## [1.7.1](https://github.com/CoderizeHQ/actions/compare/v1.7.0...v1.7.1) (2026-11-21)


### Bug Fixes

* let a workspace package's package.json justify a lockfile change in ci-site ([#48](https://github.com/CoderizeHQ/actions/issues/48)) ([c2d8e61](https://github.com/CoderizeHQ/actions/commit/c2d8e613f147e0d3b0509259ad6ee6c3b93308d4))

## [1.7.0](https://github.com/CoderizeHQ/actions/compare/v1.6.0...v1.7.0) (2026-11-21)


### Features

* publish a site's go-live release from platform's apply, before its alias move ([#45](https://github.com/CoderizeHQ/actions/issues/45)) ([cb8b45a](https://github.com/CoderizeHQ/actions/commit/cb8b45adc3f97313fe4c779a7ab26a8eb99854cd))


### Bug Fixes

* warn instead of failing on a site role the next apply makes ([#44](https://github.com/CoderizeHQ/actions/issues/44)) ([d08dd28](https://github.com/CoderizeHQ/actions/commit/d08dd28f1ea3be1d13bf066e867174f6ee28a338))

## [1.6.0](https://github.com/CoderizeHQ/actions/compare/v1.5.0...v1.6.0) (2026-11-20)


### Features

* release a site to its distribution before an alias move ([#42](https://github.com/CoderizeHQ/actions/issues/42)) ([0703343](https://github.com/CoderizeHQ/actions/commit/07033431e504b11d924a1daac830357c7499b4c0))

## [1.5.0](https://github.com/CoderizeHQ/actions/compare/v1.4.2...v1.5.0) (2026-11-20)


### Features

* build a site from one package of a workspace, and record its own deployments ([#40](https://github.com/CoderizeHQ/actions/issues/40)) ([c230c93](https://github.com/CoderizeHQ/actions/commit/c230c93c37ac7f21bb11412bc6e6bc05bc02587f))

## [1.4.2](https://github.com/CoderizeHQ/actions/compare/v1.4.1...v1.4.2) (2026-11-20)


### Bug Fixes

* wait for the app image in deploy-app instead of failing while it builds ([#38](https://github.com/CoderizeHQ/actions/issues/38)) ([5cb4513](https://github.com/CoderizeHQ/actions/commit/5cb45132dc7f7c3efcd283fb02e9a817ba556ef7))

## [1.4.1](https://github.com/CoderizeHQ/actions/compare/v1.4.0...v1.4.1) (2026-11-20)


### Bug Fixes

* keep pnpm's package links intact in the app image layer ([#36](https://github.com/CoderizeHQ/actions/issues/36)) ([1091a6e](https://github.com/CoderizeHQ/actions/commit/1091a6e4924d69ce2467f44f946f2e6fc3961c49))

## [1.4.0](https://github.com/CoderizeHQ/actions/compare/v1.3.0...v1.4.0) (2026-11-20)


### Features

* give ci-node a throwaway Postgres database for API tests, on the runner VM ([#34](https://github.com/CoderizeHQ/actions/issues/34)) ([d9d68c0](https://github.com/CoderizeHQ/actions/commit/d9d68c0775d17c0e1107913f1ea7f39ac651941f))

## [1.3.0](https://github.com/CoderizeHQ/actions/compare/v1.2.0...v1.3.0) (2026-11-20)


### Features

* add build-app-image and deploy-app for apps on the app server ([#32](https://github.com/CoderizeHQ/actions/issues/32)) ([0c24677](https://github.com/CoderizeHQ/actions/commit/0c24677a94197566d2bdb33055ad954a2a69b7d1))

## [1.2.0](https://github.com/CoderizeHQ/actions/compare/v1.1.1...v1.2.0) (2026-11-17)


### Features

* skip the live publish role for a preview-only site record ([#30](https://github.com/CoderizeHQ/actions/issues/30)) ([49a9307](https://github.com/CoderizeHQ/actions/commit/49a9307db90aa622c8f023c8bfda11a8a708528c))

## [1.1.1](https://github.com/CoderizeHQ/actions/compare/v1.1.0...v1.1.1) (2026-11-17)


### Bug Fixes

* let platform's file syncs and pnpm updates through the dependency check ([#28](https://github.com/CoderizeHQ/actions/issues/28)) ([9bcbf31](https://github.com/CoderizeHQ/actions/commit/9bcbf31df9f2a467b4969794425ecf8dac87c9dc))

## [1.1.0](https://github.com/CoderizeHQ/actions/compare/v1.0.5...v1.1.0) (2026-11-16)


### Features

* plan the cloudflare/ai root on platform PRs, offline ([#25](https://github.com/CoderizeHQ/actions/issues/25)) ([57edbc1](https://github.com/CoderizeHQ/actions/commit/57edbc100af34011d36a0284c1a3a0bde3c76e27))

## [1.0.5](https://github.com/CoderizeHQ/actions/compare/v1.0.4...v1.0.5) (2026-11-16)


### Bug Fixes

* build and deploy sites on Node 26 and Ubuntu 26.04 ([#21](https://github.com/CoderizeHQ/actions/issues/21)) ([b3c4a36](https://github.com/CoderizeHQ/actions/commit/b3c4a362e6e5d8b09258b4a33dd1e906fc0c4a35))

## [1.0.4](https://github.com/CoderizeHQ/actions/compare/v1.0.3...v1.0.4) (2026-11-15)


### Bug Fixes

* trust CoderizeHQ's self-hosted Renovate App ([#14](https://github.com/CoderizeHQ/actions/issues/14)) ([6907586](https://github.com/CoderizeHQ/actions/commit/6907586731f8fa00c633eb1d24b151426da7f4db))
* use the preset path syntax for the Renovate policy ([#15](https://github.com/CoderizeHQ/actions/issues/15)) ([8af67b8](https://github.com/CoderizeHQ/actions/commit/8af67b842d098f9d3e869c3e4b202d30a4512713))

## [1.0.3](https://github.com/CoderizeHQ/actions/compare/v1.0.2...v1.0.3) (2026-11-15)


### Bug Fixes

* run the live trust tests on the base branch's site records, so a new site's PR passes before its roles exist ([#12](https://github.com/CoderizeHQ/actions/issues/12)) ([7ff0051](https://github.com/CoderizeHQ/actions/commit/7ff005188286cde81ad362a958b0b0d5346fb40d))

## [1.0.2](https://github.com/CoderizeHQ/actions/compare/v1.0.1...v1.0.2) (2026-11-15)


### Bug Fixes

* plan the github root against its applied state, since a read-only App can't read rulesets or merge settings ([#10](https://github.com/CoderizeHQ/actions/issues/10)) ([23069c6](https://github.com/CoderizeHQ/actions/commit/23069c6e5ced1232a540b0282fa29aae7aab9378))

## [1.0.1](https://github.com/CoderizeHQ/actions/compare/v1.0.0...v1.0.1) (2026-11-15)


### Bug Fixes

* install Chromium's system libraries only on GitHub-hosted runners ([#8](https://github.com/CoderizeHQ/actions/issues/8)) ([e16d09d](https://github.com/CoderizeHQ/actions/commit/e16d09df6ba37131ad9786e9dfe49c781207534c))

## 1.0.0 (2026-11-15)


### Features

* release actions as v1.x.y and email ops@ about deploy and release runs ([#5](https://github.com/CoderizeHQ/actions/issues/5)) ([f349b47](https://github.com/CoderizeHQ/actions/commit/f349b475886c5b8d796d7354b9550dd142d73495))
