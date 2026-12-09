# Pi edit matching core

Upstream: https://github.com/earendil-works/pi/tree/41ceb4da736e18d7df8b5c0eef7479a23b2cd629

`edit-matching.mjs` is the matching and original-line-ending splice portion of
`packages/coding-agent/src/core/tools/edit-diff.ts`, stripped of TypeScript types.
No matching algorithm was reimplemented. The DSH adapter uses Pi's tool description
and argument descriptions from `edit.ts`. Pi's terminal diff rendering is not
vendored because DSH has its own output contract. See LICENSE (MIT).
