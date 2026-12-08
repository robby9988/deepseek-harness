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

Errors use `CaptureError` and stable `CAPTURE_*` codes for invalid arguments, unavailable capture or windows, access refusal, timeout, result limits, operation failures, worker failures, protocol errors, and unsupported platforms. A failed call returns no partial image. The API makes no latency guarantee for GPU drivers or native shutdown.

## Ownership and cancellation

`captureWindow()` is synchronous and belongs inside an independently terminable helper process. Each call creates and joins its own MTA thread; its COM, WGC, D3D, frame, staging texture, and encoder resources stay on that thread. The frame-arrived callback only signals readiness; the owner retrieves the frame, removes the callback, and closes the session and pool. Capture shares no retained UIA controls or mutable cross-call frame cache.

The caller owns the hard request deadline and must terminate and join its helper if initialization, mapping, encoding, or shutdown stalls. The Harness [Windows desktop connector](../../../packages/connector/windows-desktop/README.md) supplies that process lifecycle and prevents late image results after cancellation. A timeout is not evidence that every native call returned normally.

## Verification

Portable tests exercise numeric and geometry validation, padded-row copies, image budgets, lazy entry loading, malformed native replies, and packed entry bytes. Cross-target Rust compilation checks Windows API types without executing a graphics session.

On a Windows native builder, use the same built payload and owned Win32 fixture as the [UIA verification](uia.md#verification), then run `pnpm test:capture` from `native/system`. The Windows workflow selects this test alongside UIA under its supported Node versions. Actual window pixels, crop coordinates, minimized/hidden targets, identity changes, and resource cleanup require that interactive Windows run; a skipped native test or portable mock does not establish those results.
