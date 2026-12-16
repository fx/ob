# Changelog

## [2.0.0](https://github.com/fx/ob/compare/v1.5.0...v2.0.0) (2026-12-16)


### ⚠ BREAKING CHANGES

* **api:** the MCP tools list_files, list_folders, delete_file and delete_folder are removed, replaced by list and delete. The REST routes GET /v1/vaults/:slug/files, GET /v1/vaults/:slug/folders, DELETE /v1/vaults/:slug/files/*path and DELETE /v1/vaults/:slug/folders/*path are removed and now return the JSON 404, replaced by GET /v1/vaults/:slug/paths and DELETE /v1/vaults/:slug/paths/*path. No aliases are kept.

### Features

* **api:** add move and copy for files and folders ([#40](https://github.com/fx/ob/issues/40)) ([6748d23](https://github.com/fx/ob/commit/6748d23a01df36e177c1e77e0420372cb043b76e))
* **api:** replace per-type list and delete with unified path tools ([#38](https://github.com/fx/ob/issues/38)) ([958a9dc](https://github.com/fx/ob/commit/958a9dcabd6760dc36abc36120b3f460c6879cbf))
* **mcp:** add read-only grep tool and route ([#39](https://github.com/fx/ob/issues/39)) ([282e7cc](https://github.com/fx/ob/commit/282e7ccbd5339d9e603432b20cd0e89eae153252))
* **mcp:** add read-only list_tags tool and tags route ([#36](https://github.com/fx/ob/issues/36)) ([761f79a](https://github.com/fx/ob/commit/761f79a71d5577effdf741f05456d4db424422ae))


### Bug Fixes

* **config:** reject unknown settings and keep secrets out of output ([#48](https://github.com/fx/ob/issues/48)) ([f819385](https://github.com/fx/ob/commit/f8193859b0ed2371b4dbe0a806a2d15d3b67e9c3))
* **deps:** bump bun to 1.4.4 and node to 22.23.5 ([#42](https://github.com/fx/ob/issues/42)) ([955b423](https://github.com/fx/ob/commit/955b4232c5f821bcf74fe0337b2d61b5dfaa3e91))
* **deps:** refresh transitive deps and pin base image digests ([#41](https://github.com/fx/ob/issues/41)) ([7d1cde8](https://github.com/fx/ob/commit/7d1cde80cd2290131b4de0d8577ccafef8d8aced))
* **docker:** ship only the native libraries the image can load ([#52](https://github.com/fx/ob/issues/52)) ([99ed81a](https://github.com/fx/ob/commit/99ed81ab1add099b5b55ebcd5ee702b3bfdb1634))
* **errors:** make every error response follow the contract ([#60](https://github.com/fx/ob/issues/60)) ([524a116](https://github.com/fx/ob/commit/524a116f6930dd3f5e8cea95e1f25672a11ce463))
* **indexer:** compact and prune each table while the server runs ([#54](https://github.com/fx/ob/issues/54)) ([60d2507](https://github.com/fx/ob/commit/60d25073cdb77c8036b584c81c373aeeb03f20be))
* **indexer:** index all note text under the right headings ([#53](https://github.com/fx/ob/issues/53)) ([9d01c99](https://github.com/fx/ob/commit/9d01c99adc52dbcd775658eab5d9e2204a96b50e))
* **indexer:** make the index converge on the vault ([#55](https://github.com/fx/ob/issues/55)) ([33e1490](https://github.com/fx/ob/commit/33e1490f23e14746439ea604795163c75a7dd94a))
* **indexer:** put time, size and concurrency limits on embedding ([#61](https://github.com/fx/ob/issues/61)) ([143668e](https://github.com/fx/ob/commit/143668ee3858b295b2e14d31eface7c33f2f826c))
* **indexer:** return complete search hits and search without the embedder ([#51](https://github.com/fx/ob/issues/51)) ([f2d0624](https://github.com/fx/ob/commit/f2d0624bf9943137f3fa45cfb2e7cc0af687056a))
* **indexer:** stop re-embedding unchanged note content ([#45](https://github.com/fx/ob/issues/45)) ([446edc0](https://github.com/fx/ob/commit/446edc0795c34851e8b193a4837570f9f910b270))
* **mcp:** keep quiet streams open, expire sessions and shut down cleanly ([#50](https://github.com/fx/ob/issues/50)) ([1ad8fa6](https://github.com/fx/ob/commit/1ad8fa6ecdd1d036168e7b1cc603e7d61a9beedf))
* **obsidian:** make stop and restart of sync children dependable ([#57](https://github.com/fx/ob/issues/57)) ([2d4f170](https://github.com/fx/ob/commit/2d4f1707054bafa5d888149ab33f7ab364896ced))
* **security:** stop note frontmatter from running code ([#49](https://github.com/fx/ob/issues/49)) ([b21c654](https://github.com/fx/ob/commit/b21c654ac566cb852ad65d90cd402a6027a2f258))
* **vault:** publish every write through one guarded canonical path ([#56](https://github.com/fx/ob/issues/56)) ([1b8e888](https://github.com/fx/ob/commit/1b8e888605147be067673ba82828cf6b29cc0120))
* **vault:** write patch and write_file input exactly as sent ([#47](https://github.com/fx/ob/issues/47)) ([54efa57](https://github.com/fx/ob/commit/54efa57cb395de7ca3019d1e8daf27de7b4b6526))


### Performance Improvements

* **vault:** parse only the notes a move affects when rewriting links ([#59](https://github.com/fx/ob/issues/59)) ([cb69ce3](https://github.com/fx/ob/commit/cb69ce319ce775ed199b6ce81ef863f4f118d094))

## [1.5.0](https://github.com/fx/ob/compare/v1.4.0...v1.5.0) (2026-11-04)


### Features

* **mcp:** mark the read-only tools readOnlyHint in tools/list ([#30](https://github.com/fx/ob/issues/30)) ([46a992e](https://github.com/fx/ob/commit/46a992e12fd66d13b298c73a13f01d6ade2af135))
* **sync:** retry sync forever by default and fail /healthz while sync stays down ([#28](https://github.com/fx/ob/issues/28)) ([4066035](https://github.com/fx/ob/commit/40660358cb39385aa1b4c60031157eb184b94753))


### Bug Fixes

* **deps:** upgrade hono to 4.13.16 ([#32](https://github.com/fx/ob/issues/32)) ([eecf227](https://github.com/fx/ob/commit/eecf227ab81cfcb542709be9ff1f65c5e6ac7f0e))
* **deps:** upgrade the MCP SDK to 1.32.2 and zod to 4.6.7 ([#33](https://github.com/fx/ob/issues/33)) ([3371d9a](https://github.com/fx/ob/commit/3371d9aee2eef0f188289f8ba2307e6d25f90657))

## [1.4.0](https://github.com/fx/ob/compare/v1.3.0...v1.4.0) (2026-09-15)


### Features

* **sync:** kill and restart a sync child that has stopped making progress ([#25](https://github.com/fx/ob/issues/25)) ([7d96b46](https://github.com/fx/ob/commit/7d96b46f161b858f428e3d20a05783cbc5201cab))
* **sync:** resolve and tail the upstream sync log, report it on /readyz ([#23](https://github.com/fx/ob/issues/23)) ([5834641](https://github.com/fx/ob/commit/58346415dbeaace1c56fdaed8eb47fccc6cf9a17))

## [1.3.0](https://github.com/fx/ob/compare/v1.2.0...v1.3.0) (2026-08-10)


### Features

* **mcp:** add scope resolution and scoped service deps ([#17](https://github.com/fx/ob/issues/17)) ([5b0a7f7](https://github.com/fx/ob/commit/5b0a7f7b4c4541d4e26df4d29064760cb408f93e))
* **mcp:** add scoped tool-surface helpers ([#16](https://github.com/fx/ob/issues/16)) ([20e86db](https://github.com/fx/ob/commit/20e86db9cd313c737ada634740a8b707d3b2f3f7))
* **mcp:** scope MCP sessions to a vault folder by URL ([#20](https://github.com/fx/ob/issues/20)) ([d4d8f36](https://github.com/fx/ob/commit/d4d8f36641a66a020f34c866aa63211e669f4d68))


### Bug Fixes

* **docker:** drop exact apt version pins that break on point releases ([#18](https://github.com/fx/ob/issues/18)) ([9b2dc9a](https://github.com/fx/ob/commit/9b2dc9a6b68a9bd07fce2585aa8d01a4f4d45dc6))

## [1.2.0](https://github.com/fx/ob/compare/v1.1.0...v1.2.0) (2026-07-02)


### Features

* **folders:** folder list/create/delete on REST and MCP ([#11](https://github.com/fx/ob/issues/11)) ([071d5ba](https://github.com/fx/ob/commit/071d5ba497a3c3a72c3de560b6ce1042d2198084))
* **read:** return extracted PDF text by default from read_file and REST JSON reads ([#8](https://github.com/fx/ob/issues/8)) ([b161236](https://github.com/fx/ob/commit/b161236cd1d863372539c04f08d16d3f9b39c977))


### Bug Fixes

* **indexer:** rank hybrid arms by relevance, not storage order ([#13](https://github.com/fx/ob/issues/13)) ([ae0a2c4](https://github.com/fx/ob/commit/ae0a2c46540da18054c906b31bcc99165dae49d6))

## [1.1.0](https://github.com/fx/ob/compare/v1.0.0...v1.1.0) (2026-05-06)


### Features

* env-driven ob sync-config bootstrap (change 0011) ([#4](https://github.com/fx/ob/issues/4)) ([09a9f21](https://github.com/fx/ob/commit/09a9f21059168f6cbc816c061c63b9ecaa1fdd2f))

## 1.0.0 (2026-05-04)


### Features

* initial public release ([d16fa74](https://github.com/fx/ob2/commit/d16fa744ddebf16a452b2e2fc4129cf43d4c04d3))

## Changelog
