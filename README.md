# InsvKit

Trim Insta360 X5 recordings without re-encoding. InsvKit copies the original
video and audio packets into a new INSV file and a matching LRV preview.
Both lens tracks stay editable in Insta360 Studio.

[Documentation](https://allymurray.github.io/insvkit/) ·
[Quick start](https://allymurray.github.io/insvkit/getting-started/quick-start/) ·
[API reference](https://allymurray.github.io/insvkit/api/overview/) ·
[Examples](https://allymurray.github.io/insvkit/examples/batch/)

> **Experimental X5 support.** The format is reverse engineered. Work from local
> copies, keep the originals and check your clips in Studio. See the
> [supported recording layouts](https://allymurray.github.io/insvkit/getting-started/introduction/#supported-writer-layout).

## Install

InsvKit is an ESM library for TypeScript and JavaScript. It runs on Node.js 22+
and Bun with no runtime package dependencies. Only full verification needs FFmpeg.

**npm**

```sh
npm install insvkit
```

**Bun**

```sh
bun add insvkit
```

## Make your first clip

Copy an X5 recording at least ten seconds long and its preview into an `input`
folder. Keep the camera filenames so InsvKit can find the matching pair.

```text
input/
  VID_20000101_000000_00_001.insv
  LRV_20000101_000000_01_001.lrv
```

Save this as `clip.mjs` next to the `input` folder. Replace the example INSV
filename with yours.

```js
import { mkdir } from 'node:fs/promises'
import { trim } from 'insvkit'

const outputParent = './output'
await mkdir(outputParent, { recursive: true })

const clip = await trim({
  input: './input/VID_20000101_000000_00_001.insv',
  outputParent,
  startMs: 0,
  endMs: 5000,
})

console.log(clip.original, clip.preview)
console.log(clip.verification.status)
```

Run `node clip.mjs` or `bun clip.mjs`. The script requests the first five seconds
and prints the two output paths. A status of `passed` means the default checks
verified the clip against the source.

The actual cut can be slightly longer because InsvKit expands the range to
keyframes shared by both lenses and the preview. Both endpoint frames are included.

> **Before sharing**, check the clip in Studio and review its metadata.
> A trim can retain GPS locations, thumbnails and device information from
> outside the cut. [Learn how to verify and share a clip](https://allymurray.github.io/insvkit/guides/verification/).

## Guides

- [Find matching files and diagnose missing previews](https://allymurray.github.io/insvkit/guides/pairing/)
- [Preview cut points and choose an alignment](https://allymurray.github.io/insvkit/guides/keyframes/)
- [Trim across camera segments](https://allymurray.github.io/insvkit/guides/segments/)
- [Read camera settings, motion, exposure and opt-in GPS](https://allymurray.github.io/insvkit/guides/telemetry/)
- [Report progress and cancel a trim](https://allymurray.github.io/insvkit/guides/progress/)
- [Troubleshoot errors](https://allymurray.github.io/insvkit/guides/troubleshooting/)

During `0.x`, minor releases may change the API. Check the
[changelog](https://github.com/AllyMurray/insvkit/blob/main/CHANGELOG.md) before upgrading.

## Development

Use Node.js 24 and the Bun version in `.bun-version`. The tests create
synthetic recordings. Keep personal footage and camera logs outside the repository.

```sh
bun install --frozen-lockfile
bun run lint
bun run test
bun run test:node
bun run test:package
```

See the [maintainer guide](https://github.com/AllyMurray/insvkit/blob/main/RELEASING.md)
for documentation builds and releases.

## License

[MIT](https://github.com/AllyMurray/insvkit/blob/main/LICENSE)
