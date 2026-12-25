//! COM apartment and interfaces owned exclusively by the UIA thread.

use std::ffi::c_void;

use windows::Win32::Foundation::{E_ACCESSDENIED, E_NOINTERFACE, HWND, RECT};
use windows::Win32::System::Com::{
    CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoUninitialize,
};
use windows::Win32::UI::Accessibility::*;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    GetForegroundWindow, GetWindowThreadProcessId, IsWindow, SetForegroundWindow,
};
use windows::core::{BSTR, Interface};

use crate::core::{Desktop, ReadNode, ScrollDirection, ScrollStep, Window, WindowOp, parse_handle};
use crate::types::*;

struct Apartment;

impl Apartment {
    fn new() -> NativeResult<Self> {
        // This function is called only in the dedicated, windowless worker thread.
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }
            .ok()
            .map_err(|error| com_failure("Initialize the UI Automation apartment", error))?;
        Ok(Self)
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

pub(crate) struct WindowsDesktop {
    automation: IUIAutomation2,
    walker: IUIAutomationTreeWalker,
    cache: IUIAutomationCacheRequest,
    // DPI of the most recent root window; the host process is DPI-unaware and UIA reports scaled coordinates.
    dpi: u32,
    // Fields drop in declaration order: every interface goes before CoUninitialize.
    _apartment: Apartment,
}

/// Converts a DPI-virtualized coordinate of this process into the physical pixels the window renders with.
pub(crate) fn physical(value: i32, dpi: u32) -> i32 {
    i32::try_from((i64::from(value) * i64::from(dpi) + 48) / 96).unwrap_or(i32::MAX)
}

fn com_failure(operation: &str, error: windows::core::Error) -> UiaFailure {
    let code = match error.code().0 as u32 {
        UIA_E_ELEMENTNOTAVAILABLE => "UIA_ELEMENT_UNAVAILABLE",
        UIA_E_ELEMENTNOTENABLED => "UIA_NOT_ENABLED",
        UIA_E_NOTSUPPORTED => "UIA_PATTERN_UNSUPPORTED",
        UIA_E_TIMEOUT => "UIA_TIMEOUT",
        value if value == E_NOINTERFACE.0 as u32 => "UIA_PATTERN_UNSUPPORTED",
        value if value == E_ACCESSDENIED.0 as u32 => "UIA_ACCESS_DENIED",
        _ => "UIA_OPERATION_FAILED",
    };
    failure(
        code,
        format!(
            "{operation} failed (HRESULT 0x{:08X}).",
            error.code().0 as u32
        ),
    )
}

fn action_failure(operation: &str, error: windows::core::Error) -> UiaFailure {
    failure(
        "UIA_OPERATION_FAILED",
        format!(
            "{operation} returned HRESULT 0x{:08X}; its effect is unknown.",
            error.code().0 as u32
        ),
    )
}

impl WindowsDesktop {
    pub fn new(options: &SessionOptions) -> NativeResult<Self> {
        let apartment = Apartment::new()?;
        let automation: IUIAutomation2 =
            unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) }
                .map_err(|error| com_failure("Create UI Automation", error))?;
        unsafe { automation.SetConnectionTimeout(options.connection_timeout_ms) }
            .map_err(|error| com_failure("Set the UI Automation connection timeout", error))?;
        unsafe { automation.SetTransactionTimeout(options.transaction_timeout_ms) }
            .map_err(|error| com_failure("Set the UI Automation transaction timeout", error))?;
        unsafe { automation.SetAutoSetFocus(false) }
            .map_err(|error| com_failure("Disable automatic focus", error))?;
        let walker = unsafe { automation.ControlViewWalker() }
            .map_err(|error| com_failure("Create the control-view walker", error))?;
        let cache = unsafe { automation.CreateCacheRequest() }
            .map_err(|error| com_failure("Create the property cache", error))?;
        unsafe { cache.SetTreeScope(TreeScope_Element) }
            .map_err(|error| com_failure("Set the cache scope", error))?;
        unsafe { cache.SetAutomationElementMode(AutomationElementMode_Full) }
            .map_err(|error| com_failure("Retain live element references", error))?;
        for property in [
            UIA_NamePropertyId,
            UIA_AutomationIdPropertyId,
            UIA_ClassNamePropertyId,
            UIA_ControlTypePropertyId,
            UIA_IsEnabledPropertyId,
            UIA_IsOffscreenPropertyId,
            UIA_IsPasswordPropertyId,
            UIA_BoundingRectanglePropertyId,
            UIA_ProcessIdPropertyId,
            UIA_IsInvokePatternAvailablePropertyId,
            UIA_IsValuePatternAvailablePropertyId,
            UIA_IsTogglePatternAvailablePropertyId,
            UIA_ToggleToggleStatePropertyId,
            UIA_IsSelectionItemPatternAvailablePropertyId,
            UIA_SelectionItemIsSelectedPropertyId,
            UIA_IsExpandCollapsePatternAvailablePropertyId,
            UIA_ExpandCollapseExpandCollapseStatePropertyId,
            UIA_IsScrollPatternAvailablePropertyId,
            UIA_ScrollHorizontallyScrollablePropertyId,
            UIA_ScrollVerticallyScrollablePropertyId,
            UIA_IsWindowPatternAvailablePropertyId,
            UIA_WindowWindowVisualStatePropertyId,
        ] {
            unsafe { cache.AddProperty(property) }
                .map_err(|error| com_failure("Add a cached property", error))?;
        }
        Ok(Self {
            automation,
            walker,
            cache,
            dpi: 96,
            _apartment: apartment,
        })
    }

    fn available(element: &IUIAutomationElement, property: UIA_PROPERTY_ID) -> NativeResult<bool> {
        let value = unsafe { element.GetCachedPropertyValue(property) }
            .map_err(|error| com_failure("Read cached pattern availability", error))?;
        bool::try_from(&value)
            .map_err(|error| com_failure("Decode cached pattern availability", error))
    }

    /// Cached enumeration property of an available pattern; providers return it as VT_I4.
    fn cached_i32(element: &IUIAutomationElement, property: UIA_PROPERTY_ID, what: &str) -> NativeResult<i32> {
        let value = unsafe { element.GetCachedPropertyValue(property) }
            .map_err(|error| com_failure(&format!("Read the cached {what}"), error))?;
        i32::try_from(&value)
            .map_err(|error| com_failure(&format!("Decode the cached {what}"), error))
    }

    fn cached_bool(element: &IUIAutomationElement, property: UIA_PROPERTY_ID, what: &str) -> NativeResult<bool> {
        let value = unsafe { element.GetCachedPropertyValue(property) }
            .map_err(|error| com_failure(&format!("Read the cached {what}"), error))?;
        bool::try_from(&value)
            .map_err(|error| com_failure(&format!("Decode the cached {what}"), error))
    }

    fn require_enabled(element: &IUIAutomationElement) -> NativeResult<()> {
        if !unsafe { element.CurrentIsEnabled() }
            .map_err(|error| com_failure("Revalidate the enabled state", error))?
            .as_bool()
        {
            return Err(failure(
                "UIA_NOT_ENABLED",
                "The selected control is disabled.",
            ));
        }
        Ok(())
    }

    fn require_pattern(
        element: &IUIAutomationElement,
        property: UIA_PROPERTY_ID,
    ) -> NativeResult<()> {
        let value = unsafe { element.GetCurrentPropertyValue(property) }
            .map_err(|error| com_failure("Revalidate pattern availability", error))?;
        let available = bool::try_from(&value)
            .map_err(|error| com_failure("Decode current pattern availability", error))?;
        if !available {
            return Err(failure(
                "UIA_PATTERN_UNSUPPORTED",
                "The selected control does not currently support this pattern.",
            ));
        }
        Ok(())
    }

    fn parent(&self, element: &IUIAutomationElement) -> NativeResult<Option<IUIAutomationElement>> {
        let mut raw: *mut c_void = std::ptr::null_mut();
        // Use the HRESULT separately: S_OK + null means no parent, E_POINTER is an error.
        unsafe {
            (self.walker.vtable().GetParentElement)(
                self.walker.as_raw(),
                element.as_raw(),
                &mut raw,
            )
        }
        .ok()
        .map_err(|error| com_failure("Read the element parent", error))?;
        Ok(if raw.is_null() {
            None
        } else {
            Some(unsafe { IUIAutomationElement::from_raw(raw) })
        })
    }
}

impl Desktop for WindowsDesktop {
    type Element = IUIAutomationElement;

    fn root(&mut self, handle: Option<&str>) -> NativeResult<(Self::Element, Window)> {
        let hwnd = match handle {
            Some(handle) => HWND(parse_handle(handle)? as *mut c_void),
            None => unsafe { GetForegroundWindow() },
        };
        if hwnd.0.is_null() || !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
            return Err(failure(
                "UIA_ELEMENT_UNAVAILABLE",
                "The requested window is no longer available.",
            ));
        }
        let mut process_id = 0;
        let thread_id = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut process_id)) };
        if thread_id == 0 || process_id == 0 {
            return Err(failure(
                "UIA_ELEMENT_UNAVAILABLE",
                "The window process is no longer available.",
            ));
        }
        let dpi = unsafe { GetDpiForWindow(hwnd) };
        self.dpi = if dpi == 0 { 96 } else { dpi };
        let root = unsafe {
            self.automation
                .ElementFromHandleBuildCache(hwnd, &self.cache)
        }
        .map_err(|error| com_failure("Acquire the requested window", error))?;
        let actual_process = unsafe { root.CachedProcessId() }
            .map_err(|error| com_failure("Read the window process", error))?;
        if actual_process != process_id as i32 {
            return Err(failure(
                "UIA_ELEMENT_UNAVAILABLE",
                "The window changed while its element was acquired.",
            ));
        }
        Ok((
            root,
            Window {
                handle: format!("0x{:x}", hwnd.0 as usize),
                process_id,
            },
        ))
    }

    fn read(&mut self, element: &Self::Element) -> NativeResult<ReadNode> {
        let name = unsafe { element.CachedName() }
            .map_err(|error| com_failure("Read the cached name", error))?
            .to_string();
        let automation_id = unsafe { element.CachedAutomationId() }
            .map_err(|error| com_failure("Read the cached automation ID", error))?
            .to_string();
        let class_name = unsafe { element.CachedClassName() }
            .map_err(|error| com_failure("Read the cached class", error))?
            .to_string();
        let control_type = unsafe { element.CachedControlType() }
            .map_err(|error| com_failure("Read the cached control type", error))?
            .0;
        let process_id = unsafe { element.CachedProcessId() }
            .map_err(|error| com_failure("Read the cached process", error))?;
        if control_type < 0 || process_id < 0 {
            return Err(failure(
                "UIA_OPERATION_FAILED",
                "The provider returned an invalid control type or process ID.",
            ));
        }
        let enabled = unsafe { element.CachedIsEnabled() }
            .map_err(|error| com_failure("Read the enabled state", error))?
            .as_bool();
        let offscreen = unsafe { element.CachedIsOffscreen() }
            .map_err(|error| com_failure("Read the offscreen state", error))?
            .as_bool();
        let password = unsafe { element.CachedIsPassword() }
            .map_err(|error| com_failure("Read the password state", error))?
            .as_bool();
        let rect = unsafe { element.CachedBoundingRectangle() }
            .map_err(|error| com_failure("Read the cached bounds", error))?;
        let rect = RECT {
            left: physical(rect.left, self.dpi),
            top: physical(rect.top, self.dpi),
            right: physical(rect.right, self.dpi),
            bottom: physical(rect.bottom, self.dpi),
        };
        let width = u32::try_from(i64::from(rect.right) - i64::from(rect.left)).map_err(|_| {
            failure(
                "UIA_OPERATION_FAILED",
                "The provider returned invalid horizontal bounds.",
            )
        })?;
        let height = u32::try_from(i64::from(rect.bottom) - i64::from(rect.top)).map_err(|_| {
            failure(
                "UIA_OPERATION_FAILED",
                "The provider returned invalid vertical bounds.",
            )
        })?;
        let mut patterns = Vec::new();
        let mut state = Vec::new();
        if Self::available(element, UIA_IsInvokePatternAvailablePropertyId)? {
            patterns.push("invoke".to_owned());
        }
        if Self::available(element, UIA_IsValuePatternAvailablePropertyId)? {
            patterns.push("value".to_owned());
        }
        if Self::available(element, UIA_IsTogglePatternAvailablePropertyId)? {
            patterns.push("toggle".to_owned());
            let toggle = Self::cached_i32(element, UIA_ToggleToggleStatePropertyId, "toggle state")?;
            state.push(match toggle {
                value if value == ToggleState_On.0 => "toggle=on",
                value if value == ToggleState_Off.0 => "toggle=off",
                _ => "toggle=mixed",
            });
        }
        if Self::available(element, UIA_IsSelectionItemPatternAvailablePropertyId)? {
            patterns.push("selection".to_owned());
            if Self::cached_bool(element, UIA_SelectionItemIsSelectedPropertyId, "selection state")? {
                state.push("selected");
            }
        }
        if Self::available(element, UIA_IsExpandCollapsePatternAvailablePropertyId)? {
            patterns.push("expand_collapse".to_owned());
            let expand = Self::cached_i32(
                element,
                UIA_ExpandCollapseExpandCollapseStatePropertyId,
                "expand/collapse state",
            )?;
            match expand {
                value if value == ExpandCollapseState_Expanded.0 => state.push("expanded"),
                value if value == ExpandCollapseState_Collapsed.0 => state.push("collapsed"),
                value if value == ExpandCollapseState_PartiallyExpanded.0 => state.push("partially_expanded"),
                _ => {}
            }
        }
        if Self::available(element, UIA_IsScrollPatternAvailablePropertyId)? {
            patterns.push("scroll".to_owned());
            if Self::cached_bool(element, UIA_ScrollHorizontallyScrollablePropertyId, "horizontal scroll state")? {
                state.push("hscroll");
            }
            if Self::cached_bool(element, UIA_ScrollVerticallyScrollablePropertyId, "vertical scroll state")? {
                state.push("vscroll");
            }
        }
        if Self::available(element, UIA_IsWindowPatternAvailablePropertyId)? {
            patterns.push("window".to_owned());
            let visual = Self::cached_i32(
                element,
                UIA_WindowWindowVisualStatePropertyId,
                "window visual state",
            )?;
            state.push(if visual == WindowVisualState_Maximized.0 {
                "maximized"
            } else if visual == WindowVisualState_Minimized.0 {
                "minimized"
            } else {
                "normal"
            });
        }
        Ok(ReadNode {
            process_id: process_id as u32,
            node: UiaNode {
                id: String::new(),
                parent_id: None,
                name,
                automation_id,
                class_name,
                control_type: control_type as u32,
                enabled,
                offscreen,
                password,
                bounds: UiaBounds {
                    left: rect.left,
                    top: rect.top,
                    width,
                    height,
                },
                patterns,
                state: if password { String::new() } else { state.join(",") },
            },
        })
    }

    fn first_child(&mut self, element: &Self::Element) -> NativeResult<Option<Self::Element>> {
        let mut raw: *mut c_void = std::ptr::null_mut();
        unsafe {
            (self.walker.vtable().GetFirstChildElementBuildCache)(
                self.walker.as_raw(),
                element.as_raw(),
                self.cache.as_raw(),
                &mut raw,
            )
        }
        .ok()
        .map_err(|error| com_failure("Read the first control child", error))?;
        Ok(if raw.is_null() {
            None
        } else {
            Some(unsafe { IUIAutomationElement::from_raw(raw) })
        })
    }

    fn next_sibling(&mut self, element: &Self::Element) -> NativeResult<Option<Self::Element>> {
        let mut raw: *mut c_void = std::ptr::null_mut();
        unsafe {
            (self.walker.vtable().GetNextSiblingElementBuildCache)(
                self.walker.as_raw(),
                element.as_raw(),
                self.cache.as_raw(),
                &mut raw,
            )
        }
        .ok()
        .map_err(|error| com_failure("Read the next control sibling", error))?;
        Ok(if raw.is_null() {
            None
        } else {
            Some(unsafe { IUIAutomationElement::from_raw(raw) })
        })
    }

    fn validate(
        &mut self,
        root: &Self::Element,
        element: &Self::Element,
        window: &Window,
        process_id: u32,
        max_depth: u32,
    ) -> NativeResult<()> {
        let hwnd = HWND(parse_handle(&window.handle)? as *mut c_void);
        let mut current_process = 0;
        let thread_id = unsafe { GetWindowThreadProcessId(hwnd, Some(&mut current_process)) };
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool()
            || thread_id == 0
            || current_process != window.process_id
        {
            return Err(failure(
                "UIA_ELEMENT_UNAVAILABLE",
                "The snapshot window or its process changed.",
            ));
        }
        let current_root = unsafe { self.automation.ElementFromHandle(hwnd) }
            .map_err(|error| com_failure("Revalidate the window element", error))?;
        if !unsafe { self.automation.CompareElements(root, &current_root) }
            .map_err(|error| com_failure("Compare the retained window", error))?
            .as_bool()
        {
            return Err(failure(
                "UIA_ELEMENT_UNAVAILABLE",
                "The retained window element was replaced.",
            ));
        }
        if unsafe { element.CurrentProcessId() }
            .map_err(|error| com_failure("Revalidate the element process", error))?
            != process_id as i32
        {
            return Err(failure(
                "UIA_ELEMENT_UNAVAILABLE",
                "The retained element process changed.",
            ));
        }
        let mut current = Some(element.clone());
        for depth in 0..=max_depth {
            let Some(candidate) = current else {
                break;
            };
            if unsafe { self.automation.CompareElements(root, &candidate) }
                .map_err(|error| com_failure("Revalidate the element ancestry", error))?
                .as_bool()
            {
                return Ok(());
            }
            if depth == max_depth {
                break;
            }
            current = self.parent(&candidate)?;
        }
        Err(failure(
            "UIA_ELEMENT_UNAVAILABLE",
            "The retained element is no longer inside the selected window.",
        ))
    }

    fn invoke(&mut self, element: &Self::Element) -> NativeResult<()> {
        Self::require_enabled(element)?;
        Self::require_pattern(element, UIA_IsInvokePatternAvailablePropertyId)?;
        let pattern = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationInvokePattern>(UIA_InvokePatternId)
        }
        .map_err(|error| com_failure("Acquire the Invoke pattern", error))?;
        unsafe { pattern.Invoke() }.map_err(|error| action_failure("Invoke", error))
    }

    fn set_value(&mut self, element: &Self::Element, value: &str) -> NativeResult<()> {
        Self::require_enabled(element)?;
        Self::require_pattern(element, UIA_IsValuePatternAvailablePropertyId)?;
        let pattern =
            unsafe { element.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId) }
                .map_err(|error| com_failure("Acquire the Value pattern", error))?;
        if unsafe { pattern.CurrentIsReadOnly() }
            .map_err(|error| com_failure("Revalidate the read-only state", error))?
            .as_bool()
        {
            return Err(failure(
                "UIA_READ_ONLY",
                "The selected control is read-only.",
            ));
        }
        unsafe { pattern.SetValue(&BSTR::from(value)) }
            .map_err(|error| action_failure("SetValue", error))
    }

    fn toggle(&mut self, element: &Self::Element) -> NativeResult<()> {
        Self::require_enabled(element)?;
        Self::require_pattern(element, UIA_IsTogglePatternAvailablePropertyId)?;
        let pattern = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId)
        }
        .map_err(|error| com_failure("Acquire the Toggle pattern", error))?;
        unsafe { pattern.Toggle() }.map_err(|error| action_failure("Toggle", error))
    }

    fn select(&mut self, element: &Self::Element) -> NativeResult<()> {
        Self::require_enabled(element)?;
        Self::require_pattern(element, UIA_IsSelectionItemPatternAvailablePropertyId)?;
        let pattern = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationSelectionItemPattern>(
                UIA_SelectionItemPatternId,
            )
        }
        .map_err(|error| com_failure("Acquire the SelectionItem pattern", error))?;
        unsafe { pattern.Select() }.map_err(|error| action_failure("Select", error))
    }

    fn expand_collapse(&mut self, element: &Self::Element, expand: bool) -> NativeResult<()> {
        Self::require_enabled(element)?;
        Self::require_pattern(element, UIA_IsExpandCollapsePatternAvailablePropertyId)?;
        let pattern = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationExpandCollapsePattern>(
                UIA_ExpandCollapsePatternId,
            )
        }
        .map_err(|error| com_failure("Acquire the ExpandCollapse pattern", error))?;
        let result = if expand {
            unsafe { pattern.Expand() }
        } else {
            unsafe { pattern.Collapse() }
        };
        result.map_err(|error| action_failure(if expand { "Expand" } else { "Collapse" }, error))
    }

    fn scroll(
        &mut self,
        element: &Self::Element,
        direction: ScrollDirection,
        amount: ScrollStep,
    ) -> NativeResult<()> {
        Self::require_enabled(element)?;
        Self::require_pattern(element, UIA_IsScrollPatternAvailablePropertyId)?;
        let pattern = unsafe {
            element.GetCurrentPatternAs::<IUIAutomationScrollPattern>(UIA_ScrollPatternId)
        }
        .map_err(|error| com_failure("Acquire the Scroll pattern", error))?;
        let step = match amount {
            ScrollStep::Small => match direction {
                ScrollDirection::Up | ScrollDirection::Left => ScrollAmount_SmallDecrement,
                ScrollDirection::Down | ScrollDirection::Right => ScrollAmount_SmallIncrement,
            },
            ScrollStep::Large => match direction {
                ScrollDirection::Up | ScrollDirection::Left => ScrollAmount_LargeDecrement,
                ScrollDirection::Down | ScrollDirection::Right => ScrollAmount_LargeIncrement,
            },
        };
        let (horizontal, vertical) = match direction {
            ScrollDirection::Left | ScrollDirection::Right => (step, ScrollAmount_NoAmount),
            ScrollDirection::Up | ScrollDirection::Down => (ScrollAmount_NoAmount, step),
        };
        unsafe { pattern.Scroll(horizontal, vertical) }
            .map_err(|error| action_failure("Scroll", error))
    }

    fn window_action(
        &mut self,
        root: &Self::Element,
        window: &Window,
        op: WindowOp,
    ) -> NativeResult<()> {
        // The window pattern targets the retained root; focus is the one explicit foreground change.
        let pattern = || -> NativeResult<IUIAutomationWindowPattern> {
            Self::require_pattern(root, UIA_IsWindowPatternAvailablePropertyId)?;
            unsafe { root.GetCurrentPatternAs::<IUIAutomationWindowPattern>(UIA_WindowPatternId) }
                .map_err(|error| com_failure("Acquire the Window pattern", error))
        };
        let visual = |state: WindowVisualState| unsafe { pattern()?.SetWindowVisualState(state) }
            .map_err(|error| action_failure("SetWindowVisualState", error));
        match op {
            WindowOp::Focus => {
                let hwnd = HWND(parse_handle(&window.handle)? as *mut c_void);
                if !unsafe { SetForegroundWindow(hwnd) }.as_bool() {
                    return Err(failure(
                        "UIA_OPERATION_FAILED",
                        "Windows refused to bring the window to the foreground.",
                    ));
                }
                Ok(())
            }
            WindowOp::Minimize => visual(WindowVisualState_Minimized),
            WindowOp::Maximize => visual(WindowVisualState_Maximized),
            WindowOp::Restore => visual(WindowVisualState_Normal),
            WindowOp::Close => unsafe { pattern()?.Close() }
                .map_err(|error| action_failure("Close", error)),
        }
    }
}
