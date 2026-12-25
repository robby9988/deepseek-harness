//! WGC, D3D and WIC objects stay on one MTA owner; callbacks only notify that owner.

use std::ffi::c_void;
use std::ptr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::{Duration, Instant};

use windows::Foundation::TypedEventHandler;
use windows::Graphics::Capture::{
    Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Win32::Foundation::{
    E_ACCESSDENIED, HMODULE, HWND, RECT, RO_E_CLOSED, STG_E_MEDIUMFULL, WINCODEC_ERR_INSUFFICIENTBUFFER,
    WINCODEC_ERR_STREAMWRITE,
};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11_BOX, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAP_READ,
    D3D11_MAPPED_SUBRESOURCE, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
};
use windows::Win32::Graphics::Dwm::{DWMWA_CLOAKED, DwmGetWindowAttribute};
use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_ContainerFormatPng, GUID_VendorMicrosoft,
    GUID_WICPixelFormat32bppBGRA, IWICImagingFactory, WICBitmapEncoderNoCache,
};
use windows::Win32::System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
use windows::Win32::System::WinRT::{RO_INIT_MULTITHREADED, RoInitialize, RoUninitialize};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, DPI_AWARENESS_PER_MONITOR_AWARE,
    GetAwarenessFromDpiAwarenessContext, GetDpiForWindow, GetThreadDpiAwarenessContext,
    SetThreadDpiAwarenessContext,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GA_ROOT, GetAncestor, GetWindowDisplayAffinity, GetWindowRect, GetWindowThreadProcessId, IsIconic,
    IsWindow, IsWindowVisible,
};
use windows::core::{IInspectable, Interface};

use crate::burst::{BurstAccumulator, BurstFrame, BurstLayout, CompositeImage, ComposeOptions, compose_burst_image};
use crate::capture::{
    BurstImage, BurstRequest, CaptureDeadline, CaptureFailure, CaptureImage, CaptureRegion,
    CaptureRequest, CaptureResult, allocate, copy_rows, failure, frame_crop, frame_size, mapped_span, png_length,
    resolve_region,
};

struct Apartment;

impl Apartment {
    fn new() -> CaptureResult<Self> {
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(|error| {
            native_failure("Initialize the capture apartment", error, "UNAVAILABLE")
        })?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { RoUninitialize() };
    }
}

fn native_failure(operation: &str, error: windows::core::Error, default: &str) -> CaptureFailure {
    let code = match error.code().0 as u32 {
        value if value == E_ACCESSDENIED.0 as u32 => "ACCESS_DENIED",
        value if value == RO_E_CLOSED.0 as u32 || value == 0x80070578 => "WINDOW_UNAVAILABLE",
        0x80070102 | 0x800705b4 => "TIMEOUT",
        _ => default,
    };
    failure(
        code,
        format!(
            "{operation} failed (HRESULT 0x{:08X}).",
            error.code().0 as u32
        ),
    )
}

fn interop() -> CaptureResult<IGraphicsCaptureItemInterop> {
    windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
        .map_err(|error| native_failure("Load Windows HWND capture", error, "UNAVAILABLE"))
}

pub(crate) fn supported() -> bool {
    let Ok(_apartment) = Apartment::new() else {
        return false;
    };
    matches!(GraphicsCaptureSession::IsSupported(), Ok(true)) && interop().is_ok()
}

fn validate_window(request: &CaptureRequest) -> CaptureResult<HWND> {
    let window = HWND(request.handle as *mut c_void);
    let mut process_id = 0;
    if !unsafe { IsWindow(Some(window)) }.as_bool()
        || unsafe { GetAncestor(window, GA_ROOT) } != window
        || unsafe { GetWindowThreadProcessId(window, Some(&mut process_id)) } == 0
        || process_id != request.process_id
    {
        return Err(failure(
            "WINDOW_UNAVAILABLE",
            "The selected top-level window no longer belongs to the expected process.",
        ));
    }
    if !unsafe { IsWindowVisible(window) }.as_bool() || unsafe { IsIconic(window) }.as_bool() {
        return Err(failure(
            "WINDOW_UNAVAILABLE",
            "The selected window is hidden or minimized; capture does not restore or activate it.",
        ));
    }
    let mut cloaked: u32 = 0;
    unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
    }
    .map_err(|error| native_failure("Check window visibility", error, "WINDOW_UNAVAILABLE"))?;
    if cloaked != 0 {
        return Err(failure(
            "WINDOW_UNAVAILABLE",
            "The selected window is not visible on this desktop.",
        ));
    }
    let mut affinity = 0;
    // This query is unsupported for some ordinary windows. WGC remains authoritative when it cannot report affinity.
    if unsafe { GetWindowDisplayAffinity(window, &mut affinity) }.is_ok() && affinity != 0 {
        return Err(failure(
            "ACCESS_DENIED",
            "The selected window protects its content from capture.",
        ));
    }
    Ok(window)
}

struct DpiAwarenessGuard {
    previous: DPI_AWARENESS_CONTEXT,
    physical_active: bool,
}

impl DpiAwarenessGuard {
    fn enter() -> Self {
        let current = unsafe { GetThreadDpiAwarenessContext() };
        if unsafe { GetAwarenessFromDpiAwarenessContext(current) } == DPI_AWARENESS_PER_MONITOR_AWARE {
            return Self {
                previous: DPI_AWARENESS_CONTEXT::default(),
                physical_active: true,
            };
        }
        let previous =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        Self {
            previous,
            physical_active: !previous.is_invalid(),
        }
    }
}

impl Drop for DpiAwarenessGuard {
    fn drop(&mut self) {
        if self.physical_active && !self.previous.is_invalid() {
            let _restored = unsafe { SetThreadDpiAwarenessContext(self.previous) };
        }
    }
}

fn window_rect(window: HWND) -> CaptureResult<RECT> {
    let dpi_guard = DpiAwarenessGuard::enter();
    let mut rect = RECT::default();
    unsafe { GetWindowRect(window, &mut rect) }
        .map_err(|error| native_failure("Read the window rectangle", error, "WINDOW_UNAVAILABLE"))?;
    if dpi_guard.physical_active {
        return Ok(rect);
    }
    // Fallback when PMv2 cannot be enabled on this thread: scale from virtualized coordinates.
    let dpi = unsafe { GetDpiForWindow(window) };
    let dpi = if dpi == 0 { 96 } else { dpi };
    Ok(RECT {
        left: crate::windows::physical(rect.left, dpi),
        top: crate::windows::physical(rect.top, dpi),
        right: crate::windows::physical(rect.right, dpi),
        bottom: crate::windows::physical(rect.bottom, dpi),
    })
}

/// Masked captures pin the window geometry across frame acquisition so a mask cannot slip onto other content.
fn require_stable_rect(window: HWND, before: RECT) -> CaptureResult<()> {
    let after = window_rect(window)?;
    if after.left != before.left
        || after.top != before.top
        || after.right != before.right
        || after.bottom != before.bottom
    {
        return Err(failure(
            "TOCTOU_RETRY_REQUIRED",
            "The window moved or resized while its frame was acquired; mask rectangles are no longer trustworthy.",
        ));
    }
    Ok(())
}

struct Device {
    native: ID3D11Device,
    context: ID3D11DeviceContext,
    runtime: IDirect3DDevice,
}

impl Device {
    fn new() -> CaptureResult<Self> {
        let mut native = None;
        let mut context = None;
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut native),
                None,
                Some(&mut context),
            )
        }
        .map_err(|error| {
            native_failure("Create the capture graphics device", error, "UNAVAILABLE")
        })?;
        let native =
            native.ok_or_else(|| failure("UNAVAILABLE", "Direct3D returned no capture device."))?;
        let context = context
            .ok_or_else(|| failure("UNAVAILABLE", "Direct3D returned no capture context."))?;
        let dxgi: IDXGIDevice = native.cast().map_err(|error| {
            native_failure("Open the capture DXGI device", error, "UNAVAILABLE")
        })?;
        let runtime = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
            .and_then(|device| device.cast::<IDirect3DDevice>())
            .map_err(|error| {
                native_failure("Create the WinRT graphics device", error, "UNAVAILABLE")
            })?;
        Ok(Self {
            native,
            context,
            runtime,
        })
    }
}

enum CaptureSignal {
    Frame,
    Closed,
}

struct CaptureOwner {
    item: GraphicsCaptureItem,
    pool: Option<Direct3D11CaptureFramePool>,
    session: Option<GraphicsCaptureSession>,
    frame: Option<Direct3D11CaptureFrame>,
    frame_token: Option<i64>,
    closed_token: Option<i64>,
}

impl CaptureOwner {
    fn close(&mut self) -> CaptureResult<()> {
        let mut failures = Vec::new();
        let mut report = |operation: &str, result: windows::core::Result<()>| {
            if let Err(error) = result {
                // Already-closed WinRT objects cannot retain an active capture or future callbacks.
                if error.code() != RO_E_CLOSED {
                    failures.push(format!(
                        "{operation}: HRESULT 0x{:08X}",
                        error.code().0 as u32
                    ));
                }
            }
        };
        if let Some(token) = self.frame_token.take() {
            if let Some(pool) = &self.pool {
                report("remove frame handler", pool.RemoveFrameArrived(token));
            }
        }
        if let Some(token) = self.closed_token.take() {
            report("remove window handler", self.item.RemoveClosed(token));
        }
        if let Some(frame) = self.frame.take() {
            report("return capture frame", frame.Close());
        }
        if let Some(session) = self.session.take() {
            report("close capture session", session.Close());
        }
        if let Some(pool) = self.pool.take() {
            report("close frame pool", pool.Close());
        }
        if failures.is_empty() {
            Ok(())
        } else {
            Err(failure(
                "WORKER_FAILED",
                format!(
                    "Capture cleanup could not be confirmed: {}. End this helper before retrying.",
                    failures.join("; ")
                ),
            ))
        }
    }
}

impl Drop for CaptureOwner {
    fn drop(&mut self) {
        // Normal exits explicitly report cleanup; unwinding still releases every independently owned object.
        let _unwinding_cleanup = self.close();
    }
}

fn capture_frame(
    request: &CaptureRequest,
    deadline: &CaptureDeadline,
    device: &Device,
    item: GraphicsCaptureItem,
) -> CaptureResult<(u32, u32, CaptureRegion, Vec<u8>)> {
    let size = item
        .Size()
        .map_err(|error| native_failure("Read window dimensions", error, "WINDOW_UNAVAILABLE"))?;
    let (pool_width, pool_height) = frame_size(size.Width, size.Height, request)?;
    resolve_region(pool_width, pool_height, request)?;
    // Even a small crop allocates a complete frame pool, so its source limits apply before allocation.
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &device.runtime,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        1,
        size,
    )
    .map_err(|error| native_failure("Create the capture frame pool", error, "UNAVAILABLE"))?;
    let mut owner = CaptureOwner {
        item,
        pool: Some(pool),
        session: None,
        frame: None,
        frame_token: None,
        closed_token: None,
    };
    let result = (|| {
        let (send, receive) = mpsc::sync_channel(1);
        let notified = Arc::new(AtomicBool::new(false));
        let frame_send = send.clone();
        let frame_notified = notified.clone();
        let handler =
            TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(move |_, _| {
                if !frame_notified.swap(true, Ordering::AcqRel) {
                    let _receiver_ended = frame_send.try_send(CaptureSignal::Frame);
                }
                Ok(())
            });
        let pool = owner
            .pool
            .as_ref()
            .ok_or_else(|| failure("WORKER_FAILED", "The capture pool was closed before use."))?;
        owner.frame_token = Some(pool.FrameArrived(&handler).map_err(|error| {
            native_failure("Subscribe to capture frames", error, "OPERATION_FAILED")
        })?);
        let closed = TypedEventHandler::<GraphicsCaptureItem, IInspectable>::new(move |_, _| {
            if !notified.swap(true, Ordering::AcqRel) {
                let _receiver_ended = send.try_send(CaptureSignal::Closed);
            }
            Ok(())
        });
        owner.closed_token = Some(owner.item.Closed(&closed).map_err(|error| {
            native_failure("Subscribe to window closure", error, "OPERATION_FAILED")
        })?);
        owner.session = Some(
            pool.CreateCaptureSession(&owner.item)
                .map_err(|error| native_failure("Create window capture", error, "UNAVAILABLE"))?,
        );
        deadline.remaining(Instant::now())?;
        owner
            .session
            .as_ref()
            .ok_or_else(|| failure("WORKER_FAILED", "No capture session was created."))?
            .StartCapture()
            .map_err(|error| native_failure("Start window capture", error, "OPERATION_FAILED"))?;
        match receive.recv_timeout(deadline.remaining(Instant::now())?) {
            Ok(CaptureSignal::Frame) => {}
            Ok(CaptureSignal::Closed) => {
                return Err(failure(
                    "WINDOW_UNAVAILABLE",
                    "The selected window closed before producing a frame.",
                ));
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {
                return Err(failure(
                    "TIMEOUT",
                    "The selected window produced no frame before the capture deadline.",
                ));
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => {
                return Err(failure(
                    "WORKER_FAILED",
                    "The capture notification channel ended unexpectedly.",
                ));
            }
        }
        validate_window(request)?;
        owner.frame = Some(pool.TryGetNextFrame().map_err(|error| {
            native_failure("Acquire the window frame", error, "WINDOW_UNAVAILABLE")
        })?);
        let frame = owner
            .frame
            .as_ref()
            .ok_or_else(|| failure("WORKER_FAILED", "No capture frame was acquired."))?;
        let content = frame.ContentSize().map_err(|error| {
            native_failure(
                "Read captured content dimensions",
                error,
                "OPERATION_FAILED",
            )
        })?;
        let (width, height) = frame_size(content.Width, content.Height, request)?;
        if width > pool_width || height > pool_height {
            return Err(failure(
                "WINDOW_UNAVAILABLE",
                "The window grew during capture; request a new image instead of using a clipped frame.",
            ));
        }
        let region = resolve_region(width, height, request)?;
        let pixels = read_pixels(device, frame, width, height, &region)?;
        deadline.remaining(Instant::now())?;
        Ok((width, height, region, pixels))
    })();
    match (result, owner.close()) {
        (result, Ok(())) => result,
        (Ok(_), Err(cleanup)) => Err(cleanup),
        (Err(primary), Err(mut cleanup)) => {
            cleanup.message = format!(
                "{} Original failure: {} ({})",
                cleanup.message, primary.message, primary.code
            );
            Err(cleanup)
        }
    }
}

struct MappedTexture<'a> {
    context: &'a ID3D11DeviceContext,
    texture: &'a ID3D11Texture2D,
}

impl Drop for MappedTexture<'_> {
    fn drop(&mut self) {
        unsafe { self.context.Unmap(self.texture, 0) };
    }
}

fn read_pixels(
    device: &Device,
    frame: &Direct3D11CaptureFrame,
    width: u32,
    height: u32,
    region: &CaptureRegion,
) -> CaptureResult<Vec<u8>> {
    let access: IDirect3DDxgiInterfaceAccess = frame
        .Surface()
        .and_then(|surface| surface.cast())
        .map_err(|error| {
        native_failure("Read the capture surface", error, "OPERATION_FAILED")
    })?;
    let texture: ID3D11Texture2D = unsafe { access.GetInterface() }
        .map_err(|error| native_failure("Open the capture texture", error, "OPERATION_FAILED"))?;
    let mut source = D3D11_TEXTURE2D_DESC::default();
    unsafe { texture.GetDesc(&mut source) };
    if source.Format != DXGI_FORMAT_B8G8R8A8_UNORM
        || source.Width < width
        || source.Height < height
        || source.SampleDesc.Count != 1
        || source.ArraySize != 1
    {
        return Err(failure(
            "OPERATION_FAILED",
            "The capture surface does not contain the complete SDR frame.",
        ));
    }
    let description = D3D11_TEXTURE2D_DESC {
        Width: region.width,
        Height: region.height,
        MipLevels: 1,
        ArraySize: 1,
        Format: DXGI_FORMAT_B8G8R8A8_UNORM,
        SampleDesc: DXGI_SAMPLE_DESC {
            Count: 1,
            Quality: 0,
        },
        Usage: D3D11_USAGE_STAGING,
        BindFlags: 0,
        CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
        MiscFlags: 0,
    };
    let mut staging = None;
    unsafe {
        device
            .native
            .CreateTexture2D(&description, None, Some(&mut staging))
    }
    .map_err(|error| native_failure("Allocate capture readback", error, "OPERATION_FAILED"))?;
    let staging = staging
        .ok_or_else(|| failure("OPERATION_FAILED", "Direct3D returned no readback texture."))?;
    let source_box = D3D11_BOX {
        left: region.left,
        top: region.top,
        front: 0,
        right: region
            .left
            .checked_add(region.width)
            .ok_or_else(|| failure("INVALID_ARGUMENT", "The region width overflowed."))?,
        bottom: region
            .top
            .checked_add(region.height)
            .ok_or_else(|| failure("INVALID_ARGUMENT", "The region height overflowed."))?,
        back: 1,
    };
    unsafe {
        device
            .context
            .CopySubresourceRegion(&staging, 0, 0, 0, 0, &texture, 0, Some(&source_box))
    };
    let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
    unsafe {
        device
            .context
            .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
    }
    .map_err(|error| native_failure("Read capture pixels", error, "OPERATION_FAILED"))?;
    let _mapping = MappedTexture {
        context: &device.context,
        texture: &staging,
    };
    if mapped.pData.is_null() {
        return Err(failure(
            "OPERATION_FAILED",
            "Direct3D returned no mapped pixels.",
        ));
    }
    mapped_span(mapped.RowPitch as usize, region.width, region.height)?;
    copy_rows(
        mapped.RowPitch as usize,
        region.width,
        region.height,
        |offset, stride| {
            // Only copied pixel rows are initialized; driver padding never enters a Rust byte slice.
            Ok(
                unsafe {
                    std::slice::from_raw_parts(mapped.pData.cast::<u8>().add(offset), stride)
                },
            )
        },
    )
}

fn encode_failure(operation: &str, error: windows::core::Error) -> CaptureFailure {
    if matches!(
        error.code(),
        STG_E_MEDIUMFULL | WINCODEC_ERR_INSUFFICIENTBUFFER | WINCODEC_ERR_STREAMWRITE
    ) {
        failure(
            "RESULT_LIMIT",
            "The PNG exceeds the configured encoded image byte limit.",
        )
    } else {
        native_failure(operation, error, "OPERATION_FAILED")
    }
}

fn encode_png(pixels: &[u8], region: &CaptureRegion, max_bytes: u32) -> CaptureResult<Vec<u8>> {
    // The PNG signature, IHDR, an IDAT chunk and IEND alone require more than this budget.
    if max_bytes < 57 {
        return Err(failure(
            "RESULT_LIMIT",
            "The encoded image byte limit cannot hold a PNG.",
        ));
    }
    let mut output = allocate(max_bytes as usize)?;
    {
        let factory: IWICImagingFactory =
            unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
                .map_err(|error| {
                    native_failure("Create the Windows image encoder", error, "UNAVAILABLE")
                })?;
        let stream = unsafe { factory.CreateStream() }.map_err(|error| {
            native_failure("Create the bounded PNG stream", error, "OPERATION_FAILED")
        })?;
        // WIC retains this pointer and can write to it. The allocation outlives every stream/encoder reference.
        unsafe {
            (Interface::vtable(&stream).InitializeFromMemory)(
                stream.as_raw(),
                output.as_mut_ptr(),
                max_bytes,
            )
            .ok()
        }
        .map_err(|error| encode_failure("Initialize the bounded PNG stream", error))?;
        let encoder =
            unsafe { factory.CreateEncoder(&GUID_ContainerFormatPng, &GUID_VendorMicrosoft) }
                .map_err(|error| native_failure("Create the PNG encoder", error, "UNAVAILABLE"))?;
        unsafe { encoder.Initialize(&stream, WICBitmapEncoderNoCache) }
            .map_err(|error| encode_failure("Initialize PNG encoding", error))?;
        let mut frame = None;
        unsafe { encoder.CreateNewFrame(&mut frame, ptr::null_mut()) }
            .map_err(|error| encode_failure("Create the PNG frame", error))?;
        let frame = frame
            .ok_or_else(|| failure("OPERATION_FAILED", "The PNG encoder returned no frame."))?;
        unsafe { frame.Initialize(None) }
            .map_err(|error| encode_failure("Initialize the PNG frame", error))?;
        unsafe { frame.SetSize(region.width, region.height) }
            .map_err(|error| encode_failure("Set PNG dimensions", error))?;
        let mut format = GUID_WICPixelFormat32bppBGRA;
        unsafe { frame.SetPixelFormat(&mut format) }
            .map_err(|error| encode_failure("Set PNG pixel format", error))?;
        if format != GUID_WICPixelFormat32bppBGRA {
            return Err(failure(
                "UNAVAILABLE",
                "The installed PNG encoder does not accept 32-bit BGRA capture pixels.",
            ));
        }
        let stride = region
            .width
            .checked_mul(4)
            .ok_or_else(|| failure("RESULT_LIMIT", "The PNG row is too large."))?;
        unsafe { frame.WritePixels(region.height, stride, pixels) }
            .map_err(|error| encode_failure("Encode PNG pixels", error))?;
        unsafe { frame.Commit() }
            .map_err(|error| encode_failure("Complete the PNG frame", error))?;
        unsafe { encoder.Commit() }
            .map_err(|error| encode_failure("Complete PNG encoding", error))?;
    }
    // Memory streams retain their full capacity; the terminal chunk identifies the exact encoded length.
    output.truncate(png_length(&output, region.width, region.height)?);
    Ok(output)
}

pub(crate) fn capture(
    request: CaptureRequest,
    deadline: CaptureDeadline,
) -> CaptureResult<CaptureImage> {
    let _apartment = Apartment::new()?;
    deadline.remaining(Instant::now())?;
    if !GraphicsCaptureSession::IsSupported()
        .map_err(|error| native_failure("Query Windows capture support", error, "UNAVAILABLE"))?
    {
        return Err(failure(
            "UNAVAILABLE",
            "Windows Graphics Capture is unavailable in this session.",
        ));
    }
    let window = validate_window(&request)?;
    let pinned = (!request.overlays.is_empty())
        .then(|| window_rect(window))
        .transpose()?;
    let item: GraphicsCaptureItem =
        unsafe { interop()?.CreateForWindow(window) }.map_err(|error| {
            native_failure("Select the window for capture", error, "WINDOW_UNAVAILABLE")
        })?;
    let device = Device::new()?;
    deadline.remaining(Instant::now())?;
    let (width, height, region, mut pixels) = capture_frame(&request, &deadline, &device, item)?;
    validate_window(&request)?;
    if let Some(before) = pinned {
        if request.overlays.has_masks() {
            require_stable_rect(window, before)?;
        }
        let crop = frame_crop(
            before.right - before.left,
            before.bottom - before.top,
            &region,
            width,
            height,
        );
        request
            .overlays
            .shifted(&crop)
            .paint(&mut pixels, region.width, region.height);
    }
    let png = encode_png(&pixels, &region, request.max_image_bytes)?;
    deadline.remaining(Instant::now())?;
    validate_window(&request)?;
    Ok(CaptureImage {
        window_handle: format!("0x{:x}", request.handle),
        process_id: request.process_id,
        source_width: width,
        source_height: height,
        region,
        png,
    })
}


/// How an observation ended: the quiet window elapsed, or the observation limit was reached.
#[derive(Clone, Copy, Eq, PartialEq)]
enum BurstEnd {
    Quiet,
    ObserveElapsed,
}

/// Observes one window through a single capture session and fuses the frames into one composite image.
///
/// Frames are diffed against the last retained keyframe; the observation ends `quiet_ms` after the last meaningful
/// change or at the deadline. Every frame is revalidated against the HWND/PID, and masked observations abort with
/// `CAPTURE_TOCTOU_RETRY_REQUIRED` when the window rectangle moves under the masks.
pub(crate) fn capture_burst(
    request: BurstRequest,
    deadline: CaptureDeadline,
) -> CaptureResult<BurstImage> {
    let _apartment = Apartment::new()?;
    deadline.remaining(Instant::now())?;
    if !GraphicsCaptureSession::IsSupported()
        .map_err(|error| native_failure("Query Windows capture support", error, "UNAVAILABLE"))?
    {
        return Err(failure(
            "UNAVAILABLE",
            "Windows Graphics Capture is unavailable in this session.",
        ));
    }
    // Reuse the single-frame validators for identity, visibility, affinity, and frame budgets.
    let frame_request = CaptureRequest {
        handle: request.handle,
        process_id: request.process_id,
        region: None,
        max_frame_pixels: request.max_frame_pixels,
        max_image_pixels: request.max_image_pixels,
        max_dimension: request.max_dimension,
        max_image_bytes: request.max_image_bytes,
        timeout_ms: request.max_observe_ms,
        overlays: request.overlays.clone(),
    };
    let window = validate_window(&frame_request)?;
    let pinned = (!request.overlays.is_empty())
        .then(|| window_rect(window))
        .transpose()?;
    let item: GraphicsCaptureItem =
        unsafe { interop()?.CreateForWindow(window) }.map_err(|error| {
            native_failure("Select the window for capture", error, "WINDOW_UNAVAILABLE")
        })?;
    let device = Device::new()?;
    deadline.remaining(Instant::now())?;
    let size = item
        .Size()
        .map_err(|error| native_failure("Read window dimensions", error, "WINDOW_UNAVAILABLE"))?;
    frame_size(size.Width, size.Height, &frame_request)?;
    // Even a small crop allocates a complete frame pool, so its source limits apply before allocation.
    let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
        &device.runtime,
        DirectXPixelFormat::B8G8R8A8UIntNormalized,
        2,
        size,
    )
    .map_err(|error| native_failure("Create the capture frame pool", error, "UNAVAILABLE"))?;
    let mut owner = CaptureOwner {
        item,
        pool: Some(pool),
        session: None,
        frame: None,
        frame_token: None,
        closed_token: None,
    };
    let result = (|| {
        let (send, receive) = mpsc::sync_channel(1);
        let notified = Arc::new(AtomicBool::new(false));
        let frame_send = send.clone();
        let frame_notified = notified.clone();
        let handler =
            TypedEventHandler::<Direct3D11CaptureFramePool, IInspectable>::new(move |_, _| {
                if !frame_notified.swap(true, Ordering::AcqRel) {
                    let _receiver_ended = frame_send.try_send(CaptureSignal::Frame);
                }
                Ok(())
            });
        let pool = owner
            .pool
            .as_ref()
            .ok_or_else(|| failure("WORKER_FAILED", "The capture pool was closed before use."))?;
        owner.frame_token = Some(pool.FrameArrived(&handler).map_err(|error| {
            native_failure("Subscribe to capture frames", error, "OPERATION_FAILED")
        })?);
        let closed_notified = notified.clone();
        let closed = TypedEventHandler::<GraphicsCaptureItem, IInspectable>::new(move |_, _| {
            if !closed_notified.swap(true, Ordering::AcqRel) {
                let _receiver_ended = send.try_send(CaptureSignal::Closed);
            }
            Ok(())
        });
        owner.closed_token = Some(owner.item.Closed(&closed).map_err(|error| {
            native_failure("Subscribe to window closure", error, "OPERATION_FAILED")
        })?);
        owner.session = Some(
            pool.CreateCaptureSession(&owner.item)
                .map_err(|error| native_failure("Create window capture", error, "UNAVAILABLE"))?,
        );
        let session = owner
            .session
            .as_ref()
            .ok_or_else(|| failure("WORKER_FAILED", "No capture session was created."))?;
        // Cursor-free frames keep every diff about window content instead of pointer motion over it.
        session
            .SetIsCursorCaptureEnabled(false)
            .map_err(|error| native_failure("Disable cursor capture", error, "UNAVAILABLE"))?;
        deadline.remaining(Instant::now())?;
        session
            .StartCapture()
            .map_err(|error| native_failure("Start window capture", error, "OPERATION_FAILED"))?;
        let start = Instant::now();
        let quiet = Duration::from_millis(request.quiet_ms as u64);
        let mut accumulator = BurstAccumulator::new(request.config.clone());
        let mut last_meaningful = start;
        let (mut width, mut height) = (0u32, 0u32);
        let no_frame = || {
            failure(
                "TIMEOUT",
                "The selected window produced no frame before the observation deadline.",
            )
        };
        let ended = 'observe: loop {
            // Clearing the flag before draining keeps a frame that arrives between both steps signalled.
            notified.store(false, Ordering::Release);
            loop {
                // windows-rs reports an empty pool as `Error::empty()` (S_OK without a message), not `Ok(None)`.
                let next = match pool.TryGetNextFrame() {
                    Ok(frame) => Some(frame),
                    Err(error) if error.code().0 as i32 == 0 => None,
                    Err(error) => {
                        return Err(native_failure("Acquire the window frame", error, "WINDOW_UNAVAILABLE"));
                    }
                };
                let Some(frame) = next else {
                    break;
                };
                owner.frame = Some(frame);
                let Some(frame) = owner.frame.as_ref() else {
                    break;
                };
                let content = frame.ContentSize().map_err(|error| {
                    native_failure("Read captured content dimensions", error, "OPERATION_FAILED")
                })?;
                let settled = accumulator.is_empty();
                if settled {
                    let (frame_width, frame_height) =
                        frame_size(content.Width, content.Height, &frame_request)?;
                    (width, height) = (frame_width, frame_height);
                } else if content.Width != width as i32 || content.Height != height as i32 {
                    // A resized window cannot be diffed against F0; report the frames observed so far.
                    drop(owner.frame.take());
                    break 'observe BurstEnd::ObserveElapsed;
                }
                let still_valid = validate_window(&frame_request);
                if let Err(error) = still_valid {
                    drop(owner.frame.take());
                    if settled {
                        return Err(error);
                    }
                    break 'observe BurstEnd::ObserveElapsed;
                }
                if request.overlays.has_masks() {
                    if let Some(before) = pinned {
                        if let Err(error) = require_stable_rect(window, before) {
                            drop(owner.frame.take());
                            return Err(error);
                        }
                    }
                }
                let region = CaptureRegion {
                    left: 0,
                    top: 0,
                    width,
                    height,
                };
                let mut pixels = read_pixels(&device, frame, width, height, &region)?;
                drop(owner.frame.take());
                let overlays = pinned.map_or_else(|| request.overlays.clone(), |rect| {
                    request.overlays.shifted(&frame_crop(
                        rect.right - rect.left,
                        rect.bottom - rect.top,
                        &region,
                        width,
                        height,
                    ))
                });
                overlays.paint(&mut pixels, width, height);
                let timestamp_ms = u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX);
                let outcome = accumulator.push(BurstFrame {
                    timestamp_ms,
                    width,
                    height,
                    pixels,
                });
                if outcome.meaningful {
                    last_meaningful = Instant::now();
                }
            }
            let now = Instant::now();
            let since_meaningful = now.saturating_duration_since(last_meaningful);
            if !accumulator.is_empty() && since_meaningful >= quiet {
                break BurstEnd::Quiet;
            }
            let until_observe = match deadline.remaining(now) {
                Ok(remaining) => remaining,
                Err(_) if accumulator.is_empty() => return Err(no_frame()),
                Err(_) => break BurstEnd::ObserveElapsed,
            };
            let wait = if accumulator.is_empty() {
                until_observe
            } else {
                quiet.saturating_sub(since_meaningful).min(until_observe)
            };
            match receive.recv_timeout(wait) {
                Ok(CaptureSignal::Frame) => {}
                Ok(CaptureSignal::Closed) if accumulator.is_empty() => {
                    return Err(failure(
                        "WINDOW_UNAVAILABLE",
                        "The selected window closed before producing a frame.",
                    ));
                }
                Ok(CaptureSignal::Closed) => break BurstEnd::ObserveElapsed,
                Err(mpsc::RecvTimeoutError::Timeout) if accumulator.is_empty() => {
                    return Err(no_frame());
                }
                Err(mpsc::RecvTimeoutError::Timeout) => break BurstEnd::Quiet,
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(failure(
                        "WORKER_FAILED",
                        "The capture notification channel ended unexpectedly.",
                    ));
                }
            }
        };
        let summary = {
            accumulator.observe_until(u64::try_from(start.elapsed().as_millis()).unwrap_or(u64::MAX));
            accumulator.finish()
        };
        if u64::from(width) * u64::from(height) > u64::from(request.max_image_pixels) {
            return Err(failure(
                "RESULT_LIMIT",
                "The settled window frame exceeds the configured image pixel limit.",
            ));
        }
        // A static burst composes no pixels; its anchor is the unchanged frame at native size.
        let composite = compose_burst_image(
            &summary,
            &ComposeOptions {
                max_dimension: request.max_dimension,
                max_image_pixels: request.max_image_pixels,
                badges: &request.overlays.badges,
                theme: request.overlays.theme,
                max_badges: request.overlays.max_badges,
                has_previous_anchor: request.has_previous_anchor,
            },
        )
        .unwrap_or(CompositeImage {
            width,
            height,
            pixels: Vec::new(),
            layout: BurstLayout::Static,
            anchor_width: width,
            anchor_height: height,
        });
        let png = if composite.layout == BurstLayout::Static {
            None
        } else {
            let region = CaptureRegion {
                left: 0,
                top: 0,
                width: composite.width,
                height: composite.height,
            };
            Some(encode_png(
                &composite.pixels,
                &region,
                request.max_image_bytes,
            )?)
        };
        if ended == BurstEnd::Quiet {
            deadline.remaining(Instant::now())?;
        }
        validate_window(&frame_request)?;
        Ok(BurstImage {
            window_handle: format!("0x{:x}", request.handle),
            process_id: request.process_id,
            source_width: width,
            source_height: height,
            layout: composite.layout,
            seam: summary.seam,
            dirty_pct: summary.dirty_pct,
            dirty_boxes: summary.dirty_boxes,
            keyframes_captured: summary.frames_seen,
            keyframes_deduped: summary.keyframes_deduped,
            quiet: ended == BurstEnd::Quiet,
            observed_ms: summary.observed_ms,
            end_hash: summary.end_hash,
            anchor_width: composite.anchor_width,
            anchor_height: composite.anchor_height,
            png,
        })
    })();
    match (result, owner.close()) {
        (result, Ok(())) => result,
        (Ok(_), Err(cleanup)) => Err(cleanup),
        (Err(primary), Err(mut cleanup)) => {
            cleanup.message = format!(
                "{} Original failure: {} ({})",
                cleanup.message, primary.message, primary.code
            );
            Err(cleanup)
        }
    }
}
