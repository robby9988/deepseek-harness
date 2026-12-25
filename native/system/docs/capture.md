# Window capture

The independent `@deepseek-ai/node-addon-system/capture` entry captures one Windows window as an SDR PNG. It uses the Windows x64/arm64 `uia.node` payload without creating a UI Automation session. Importing the entry never loads the addon; unsupported platforms return `false` from `captureSupported()` and reject `captureWindow()` explicitly. Installation never compiles a fallback.

## Target and platform

Capture requires Windows 10 version 1903 or later, a supported interactive graphics session, and a visible, non-minimized target. `windowHandle` is a nonzero decimal or hexadecimal string; `processId` must name its current owning process. The implementation checks the target before acquiring a frame and before returning its image. These checks do not lock the application against concurrent changes.

The optional `region` uses integer `left`, `top`, `width`, and `height` in physical pixels relative to the captured window. Its origin is not a screen coordinate or UIA bounding rectangle. Without a region, the whole frame is returned. Invalid, unavailable, hidden, minimized, or replaced targets fail without selecting a different window or display. Capture does not activate, restore, resize, click, or type into the target.

The implementation uses [CreateForWindow](https://learn.microsoft.com/en-us/windows/win32/api/windows.graphics.capture.interop/nf-windows-graphics-capture-interop-igraphicscaptureiteminterop-createforwindow) and a [free-threaded frame pool](https://learn.microsoft.com/en-us/uwp/api/windows.graphics.capture.direct3d11captureframepool.createfreethreaded). It leaves the Windows capture border enabled. A window may be captured while obscured by another window; protected content can still be excluded or blank. No screen-DC or PrintWindow fallback attempts to read excluded content. SDR capture does not provide HDR tone mapping.

## Limits and result

Every call supplies explicit limits:

| Option | Meaning |
|---|---|
| `maxFramePixels` | Maximum pixels in the complete source window, before allocating a frame pool. |
| `maxDimension` | Maximum width or height of the source and returned region. |
| `maxImagePixels` | Maximum pixels in the returned region. |
| `maxImageBytes` | Maximum bytes of the encoded PNG. Exhausting the bounded encoder stream returns `CAPTURE_RESULT_LIMIT`. |
| `timeoutMs` | Maximum wait for the first capture notification; not a hard process deadline. |

The frame pool still allocates the whole window for a crop. The implementation reads only the frame's valid content area, checks that the region fits it, copies rows according to D3D's row pitch, and bounds the WIC PNG stream. A size change that cannot be represented by the allocated frame fails instead of returning a clipped image as complete. See Microsoft's [frame processing rules](https://learn.microsoft.com/en-us/windows/apps/develop/media-authoring-processing/screen-capture#process-capture-frames).

The result contains `windowHandle`, `processId`, `sourceWidth`, `sourceHeight`, the resolved `region`, and detached `png` bytes. PNG dimensions equal the region dimensions. The JavaScript entry checks the native response identity, budgets, PNG signature, and IHDR dimensions; a consumer must still decode and validate the encoded image before publication. The Harness connector uses its existing attachment store for this validation, normalization, and durable storage.

Errors use `CaptureError` and stable `CAPTURE_*` codes for invalid arguments, unavailable capture or windows, access refusal, timeout, result limits, operation failures, worker failures, protocol errors, unsupported platforms, and `CAPTURE_TOCTOU_RETRY_REQUIRED`. A failed call returns no partial image. The API makes no latency guarantee for GPU drivers or native shutdown.

## Masks and badges

`maskRects` paints opaque `#0B0D11` over window-relative physical pixel rectangles before encoding, and `somBadges` draws numbered pills after masking. Both use the coordinate space of the UIA snapshot's `windowBounds` and `sensitiveRects`; the capture maps them onto the frame, which omits DWM's invisible resize borders, and clips them to a requested `region`. A pill is 12 pixels tall with a white border, white digits from a 5x7 bitmap font, and the accent of `somTheme`: `day` is Klein Blue `#002FA7`, `night` is Mecha Red `#E62E2D`. Labels use one to four ASCII letters, digits, or `+-.:%/` characters. Each pill anchors at the top-left corner of its target and moves to the other three corners when that place would overlap an earlier pill; `somMaxBadges` caps the count between 0 and 40. At most 256 masks and 256 badges are accepted per call.

With `maskRects` present, the capture reads the window rectangle before acquiring the frame and again after it. A window that moved or resized in between returns `CAPTURE_TOCTOU_RETRY_REQUIRED` instead of pixels, because a mask could otherwise expose the content that shifted under it. The caller discards that result and captures again. Without masks, a moving window is captured as it appears.

## Multi-frame bursts

`captureBurst()` observes one window for at most `maxObserveMs` through a single capture session on its own MTA thread and fuses the frames into one composite image. It ends `quietMs` after the last meaningful change with `quiet: true`, or at the limit with `quiet: false`. Cursor capture is disabled, so pointer motion over the window never counts as change. Frames are compared in 32-pixel tiles by luminance difference; tiles below the noise threshold are dropped, frames closer than 60 ms are coalesced into the latest one, and at most eight keyframes are retained with the first, the highest-detail transients, and the final frame kept. Every frame is revalidated against the window handle and process, and masked bursts abort with `CAPTURE_TOCTOU_RETRY_REQUIRED` when the window moves.

The result reports `layout`, `seamContinuity`, `dirtyPct`, `dirtyBoxes`, `keyframesCaptured`, `keyframesDeduped`, `quiet`, `observedMs`, `endHash`, `anchorWidth`, `anchorHeight`, and `png`. `endHash` is a 64-bit difference hash of the settled final frame; passing it as the next call's `prevEndHash` lets that burst treat an unchanged first frame as `aligned` and omit it from the strip, while a different window state is reported as `external_drift_detected`. The layouts are:

| Layout | Condition | Composite |
|---|---|---|
| `static` | No tile changed and the first frame continues the previous segment. | No `png`; the caller keeps its previous anchor. |
| `roi_strip_only` | At most 15 percent changed, aligned, with a previous anchor. | Native-scale crops of the changed region from each keyframe, tiled horizontally under 14-pixel timestamp headers. |
| `anchor_with_roi_strip` | Up to 55 percent changed, or no previous anchor, or an unaligned first frame. | The settled final frame at the origin, a 2-pixel divider, and the region strip below it. |
| `anchor_with_transition_strip` | More than 55 percent changed with a previous anchor. | The settled final frame at the origin and downscaled whole-frame thumbnails below it. |

The settled frame always starts at `(0, 0)` at native scale and receives the badges. The composite stays within `maxDimension` and `maxImagePixels` by downsampling only the strip; when no strip scale fits, the settled frame alone is returned. The settled frame itself must fit `maxImagePixels` or the call fails with `CAPTURE_RESULT_LIMIT`.

## Ownership and cancellation

`captureWindow()` is synchronous and belongs inside an independently terminable helper process. Each call creates and joins its own MTA thread; its COM, WGC, D3D, frame, staging texture, and encoder resources stay on that thread. The frame-arrived callback only signals readiness; the owner retrieves the frame, removes the callback, and closes the session and pool. Capture shares no retained UIA controls or mutable cross-call frame cache.

The caller owns the hard request deadline and must terminate and join its helper if initialization, mapping, encoding, or shutdown stalls. The Harness [Windows desktop connector](../../../packages/connector/windows-desktop/README.md) supplies that process lifecycle and prevents late image results after cancellation. A timeout is not evidence that every native call returned normally.

## Verification

Portable tests exercise numeric and geometry validation, padded-row copies, image budgets, lazy entry loading, malformed native replies, packed entry bytes, exact mask and badge rasterization, tile differences, hashes, seam continuity, accumulator rules, and composite layouts. Cross-target Rust compilation checks Windows API types without executing a graphics session.

On a Windows native builder, use the same built payload and owned Win32 fixture as the [UIA verification](uia.md#verification), then run `pnpm test:capture` from `native/system`. The Windows workflow selects this test alongside UIA under its supported Node versions. Actual window pixels, crop coordinates, masked pixels, badge colors, a window moving under masks, minimized/hidden targets, identity changes, static and changing bursts, and resource cleanup require that interactive Windows run; a skipped native test or portable mock does not establish those results.
