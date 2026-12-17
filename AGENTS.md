# Maintaining version references

- When changing the client version, regenerating the Kubernetes API, or preparing a release, review the [generated API targets table](README.md#generated-kubernetes-api-targets). Keep this table in the README and link to it from the docs site rather than maintaining a second copy.
- On the ref being documented, read the client version from the root `package.json` and the `OpenAPI spec version` from [the generated model header](src/gen/models/V1Pod.ts). The target identifies the generation input; it does not guarantee cluster compatibility.
- Check release tags before documenting a version as released. Label an untagged version on `main` as unreleased. For a release-branch patch, check the table on `main`: reuse the row for that patch line if the API target is unchanged, or split it into explicit version ranges if the target changes.
