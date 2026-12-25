// An owned Win32 fixture. Tests address its HWND explicitly and never select a user's window.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

#define FIXTURE_STATE (WM_APP + 1)
#define FIXTURE_DESTROY_EDIT (WM_APP + 2)
#define FIXTURE_CAPTURE_STATE (WM_APP + 3)
#define FIXTURE_CAPTURE_CHANGE (WM_APP + 4)
#define FIXTURE_ANIMATE (WM_APP + 5)
#define FIXTURE_ANIMATE_STEPS 24
#define FIXTURE_JITTER (WM_APP + 7)
#define JITTER_STEPS 30
#define ID_INVOKE 101
#define ID_EDIT 102
#define ID_DISABLED 103
#define ID_READ_ONLY 104
#define ID_COUNT 105
#define ID_PASSWORD 106
#define ID_CHECK 107
#define ID_COMBO 108
#define ID_SCROLLER 109
#define ID_LIST 110
#define ANIMATE_TIMER 1
#define JITTER_TIMER 2

typedef struct Fixture {
    HWND window;
    HWND edit;
    HWND count;
    HWND cover;
    HWND check;
    HWND combo;
    HWND scroller;
    HWND list;
    unsigned int invokes;
    unsigned int animate_step;
    unsigned int jitter_step;
} Fixture;

static const wchar_t *cover_class_name = L"DshCaptureOwnedCoverWindow";

static void report_capture_state(const Fixture *fixture, BOOL ok) {
    DWORD affinity = 0;
    BOOL affinity_known = GetWindowDisplayAffinity(fixture->window, &affinity);
    printf("{\"event\":\"capture-state\",\"ok\":%s,\"visible\":%s,\"minimized\":%s,\"maximized\":%s,\"covered\":%s,\"affinityKnown\":%s,\"affinity\":%lu,\"foregroundWindowHandle\":\"0x%llx\"}\n",
        ok ? "true" : "false", IsWindowVisible(fixture->window) ? "true" : "false",
        IsIconic(fixture->window) ? "true" : "false", IsZoomed(fixture->window) ? "true" : "false",
        fixture->cover != NULL && IsWindowVisible(fixture->cover) ? "true" : "false",
        affinity_known ? "true" : "false", (unsigned long)affinity,
        (unsigned long long)(uintptr_t)GetForegroundWindow());
    fflush(stdout);
}

static void json_string(const wchar_t *text) {
    // ASCII JSON preserves every UTF-16 code unit without depending on console encodings.
    putchar('"');
    for (; *text != L'\0'; ++text) {
        printf("\\u%04x", (unsigned int)(unsigned short)*text);
    }
    putchar('"');
}

static void report_state(const Fixture *fixture) {
    wchar_t value[4096];
    value[0] = L'\0';
    if (fixture->edit != NULL) {
        GetWindowTextW(fixture->edit, value, (int)(sizeof(value) / sizeof(value[0])));
    }
    printf("{\"event\":\"state\",\"invokes\":%u,\"value\":", fixture->invokes);
    json_string(value);
    printf(",\"editExists\":%s,\"checked\":%s,\"selected\":%d,\"droppedDown\":%s,\"scrollPos\":%ld,\"listSelected\":%d}\n",
        fixture->edit != NULL ? "true" : "false",
        fixture->check != NULL && SendMessageW(fixture->check, BM_GETCHECK, 0, 0) == BST_CHECKED ? "true" : "false",
        fixture->combo != NULL ? (int)SendMessageW(fixture->combo, CB_GETCURSEL, 0, 0) : -1,
        fixture->combo != NULL && SendMessageW(fixture->combo, CB_GETDROPPEDSTATE, 0, 0) ? "true" : "false",
        fixture->scroller != NULL ? (long)SendMessageW(fixture->scroller, EM_GETFIRSTVISIBLELINE, 0, 0) : -1L,
        fixture->list != NULL ? (int)SendMessageW(fixture->list, LB_GETCURSEL, 0, 0) : -1);
    fflush(stdout);
}

static HWND control(Fixture *fixture, HINSTANCE instance, const wchar_t *class_name,
    const wchar_t *text, DWORD style, int y, int id) {
    return CreateWindowExW(0, class_name, text, WS_CHILD | WS_VISIBLE | style,
        20, y, 260, 26, fixture->window, (HMENU)(INT_PTR)id, instance, NULL);
}

static LRESULT CALLBACK window_proc(HWND window, UINT message, WPARAM wparam, LPARAM lparam) {
    Fixture *fixture = (Fixture *)GetWindowLongPtrW(window, GWLP_USERDATA);
    switch (message) {
    case WM_NCCREATE: {
        const CREATESTRUCTW *create = (const CREATESTRUCTW *)lparam;
        fixture = (Fixture *)create->lpCreateParams;
        fixture->window = window;
        SetWindowLongPtrW(window, GWLP_USERDATA, (LONG_PTR)fixture);
        return TRUE;
    }
    case WM_COMMAND:
        if (fixture != NULL && LOWORD(wparam) == ID_INVOKE && HIWORD(wparam) == BN_CLICKED) {
            wchar_t count[64];
            ++fixture->invokes;
            swprintf_s(count, sizeof(count) / sizeof(count[0]), L"Invocation count: %u", fixture->invokes);
            SetWindowTextW(fixture->count, count);
            return 0;
        }
        break;
    case FIXTURE_STATE:
        if (fixture != NULL) { report_state(fixture); }
        return 0;
    case FIXTURE_DESTROY_EDIT:
        if (fixture != NULL && fixture->edit != NULL) {
            DestroyWindow(fixture->edit);
            fixture->edit = NULL;
        }
        puts("{\"event\":\"edit-destroyed\"}");
        fflush(stdout);
        return 0;
    case FIXTURE_CAPTURE_STATE:
        if (fixture != NULL) { report_capture_state(fixture, TRUE); }
        return 0;
    case FIXTURE_CAPTURE_CHANGE: {
        BOOL ok = TRUE;
        RECT bounds;
        if (fixture == NULL) { return 0; }
        switch (wparam) {
        case 0: ShowWindow(window, SW_HIDE); break;
        case 1: ShowWindow(window, SW_SHOWMINNOACTIVE); break;
        case 2: ShowWindow(window, SW_SHOWNOACTIVATE); break;
        case 3:
            SetWindowLongPtrW(window, GWL_EXSTYLE, GetWindowLongPtrW(window, GWL_EXSTYLE) | WS_EX_LAYERED);
            ok = SetLayeredWindowAttributes(window, 0, 255, LWA_ALPHA) && SetWindowDisplayAffinity(window, WDA_MONITOR);
            break;
        case 4:
            ok = SetWindowDisplayAffinity(window, WDA_NONE);
            SetWindowLongPtrW(window, GWL_EXSTYLE, GetWindowLongPtrW(window, GWL_EXSTYLE) & ~WS_EX_LAYERED);
            break;
        case 5:
            ok = GetWindowRect(window, &bounds);
            if (ok && fixture->cover == NULL) {
                fixture->cover = CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE | WS_EX_TOPMOST,
                    cover_class_name, L"DeepSeek capture test cover", WS_POPUP,
                    bounds.left, bounds.top, bounds.right - bounds.left, bounds.bottom - bounds.top,
                    NULL, NULL, GetModuleHandleW(NULL), NULL);
                ok = fixture->cover != NULL;
            }
            if (ok) {
                ok = SetWindowPos(fixture->cover, HWND_TOPMOST, bounds.left, bounds.top,
                    bounds.right - bounds.left, bounds.bottom - bounds.top, SWP_NOACTIVATE | SWP_SHOWWINDOW);
                UpdateWindow(fixture->cover);
            }
            break;
        case 6:
            if (fixture->cover != NULL) { ShowWindow(fixture->cover, SW_HIDE); }
            break;
        default: ok = FALSE; break;
        }
        UpdateWindow(window);
        report_capture_state(fixture, ok);
        return 0;
    }
    case FIXTURE_ANIMATE:
        // Repaint the client area with alternating high-contrast frames so a burst observes real change.
        if (fixture != NULL) {
            fixture->animate_step = 0;
            SetTimer(window, ANIMATE_TIMER, 70, NULL);
            PostMessageW(window, WM_TIMER, ANIMATE_TIMER, 0);
        }
        return 0;
    case FIXTURE_JITTER:
        // Drift the window one pixel right per tick so masked captures observe a changed rectangle.
        if (fixture != NULL) {
            fixture->jitter_step = 0;
            SetTimer(window, JITTER_TIMER, 20, NULL);
        }
        return 0;
    case WM_TIMER:
        if (fixture == NULL) { break; }
        if (wparam == JITTER_TIMER) {
            RECT bounds;
            if (fixture->jitter_step < JITTER_STEPS && GetWindowRect(window, &bounds)) {
                SetWindowPos(window, NULL, bounds.left + 1, bounds.top, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
                ++fixture->jitter_step;
                return 0;
            }
            KillTimer(window, JITTER_TIMER);
            puts("{\"event\":\"jittered\"}");
            fflush(stdout);
            return 0;
        }
        if (wparam != ANIMATE_TIMER) { break; }
        if (fixture->animate_step < FIXTURE_ANIMATE_STEPS) {
            RECT client;
            HBRUSH brush;
            HDC dc = GetDC(window);
            const int light = fixture->animate_step % 2 == 0;
            GetClientRect(window, &client);
            brush = CreateSolidBrush(light ? RGB(245, 245, 245) : RGB(15, 15, 15));
            FillRect(dc, &client, brush);
            DeleteObject(brush);
            ReleaseDC(window, dc);
            ++fixture->animate_step;
            return 0;
        }
        KillTimer(window, ANIMATE_TIMER);
        InvalidateRect(window, NULL, TRUE);
        UpdateWindow(window);
        puts("{\"event\":\"animated\"}");
        fflush(stdout);
        return 0;
    case WM_CLOSE:
        DestroyWindow(window);
        return 0;
    case WM_DESTROY:
        if (fixture != NULL && fixture->cover != NULL) { DestroyWindow(fixture->cover); }
        PostQuitMessage(0);
        return 0;
    default:
        break;
    }
    return DefWindowProcW(window, message, wparam, lparam);
}

static DWORD WINAPI read_commands(LPVOID parameter) {
    const HWND window = (HWND)parameter;
    char command[80];
    while (fgets(command, (int)sizeof(command), stdin) != NULL) {
        const size_t end = strcspn(command, "\r\n");
        command[end] = '\0';
        if (strcmp(command, "state") == 0) {
            PostMessageW(window, FIXTURE_STATE, 0, 0);
        } else if (strcmp(command, "destroy-edit") == 0) {
            PostMessageW(window, FIXTURE_DESTROY_EDIT, 0, 0);
        } else if (strcmp(command, "capture-state") == 0) {
            PostMessageW(window, FIXTURE_CAPTURE_STATE, 0, 0);
        } else if (strcmp(command, "hide") == 0) {
            PostMessageW(window, FIXTURE_CAPTURE_CHANGE, 0, 0);
        } else if (strcmp(command, "minimize") == 0) {
            PostMessageW(window, FIXTURE_CAPTURE_CHANGE, 1, 0);
        } else if (strcmp(command, "restore") == 0) {
            PostMessageW(window, FIXTURE_CAPTURE_CHANGE, 2, 0);
        } else if (strcmp(command, "protect") == 0) {
            PostMessageW(window, FIXTURE_CAPTURE_CHANGE, 3, 0);
        } else if (strcmp(command, "unprotect") == 0) {
            PostMessageW(window, FIXTURE_CAPTURE_CHANGE, 4, 0);
        } else if (strcmp(command, "cover") == 0) {
            PostMessageW(window, FIXTURE_CAPTURE_CHANGE, 5, 0);
        } else if (strcmp(command, "uncover") == 0) {
            PostMessageW(window, FIXTURE_CAPTURE_CHANGE, 6, 0);
        } else if (strcmp(command, "animate") == 0) {
            PostMessageW(window, FIXTURE_ANIMATE, 0, 0);
        } else if (strcmp(command, "jitter") == 0) {
            PostMessageW(window, FIXTURE_JITTER, 0, 0);
        } else if (strcmp(command, "close") == 0) {
            PostMessageW(window, WM_CLOSE, 0, 0);
            return 0;
        }
    }
    PostMessageW(window, WM_CLOSE, 0, 0);
    return 0;
}

int main(void) {
    const HINSTANCE instance = GetModuleHandleW(NULL);
    const wchar_t *class_name = L"DshUiaOwnedTestWindow";
    WNDCLASSW window_class = { 0 };
    Fixture fixture = { 0 };
    HANDLE reader;
    MSG message;
    BOOL result;
    BOOL visible;
    COLORREF background;
    RECT window_bounds;
    RECT client_bounds;
    WNDCLASSW cover_class = { 0 };
    SetProcessDPIAware();
    window_class.lpfnWndProc = window_proc;
    window_class.hInstance = instance;
    window_class.lpszClassName = class_name;
    window_class.hbrBackground = GetSysColorBrush(COLOR_HIGHLIGHT);
    if (RegisterClassW(&window_class) == 0) { return 1; }
    cover_class.lpfnWndProc = DefWindowProcW;
    cover_class.hInstance = instance;
    cover_class.lpszClassName = cover_class_name;
    cover_class.hbrBackground = GetSysColorBrush(COLOR_WINDOWTEXT);
    if (RegisterClassW(&cover_class) == 0) { return 12; }
    fixture.window = CreateWindowExW(0, class_name, L"DeepSeek UIA integration fixture",
        WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 360, 500, NULL, NULL, instance, &fixture);
    if (fixture.window == NULL) { return 2; }
    if (control(&fixture, instance, L"BUTTON", L"Invoke test", BS_PUSHBUTTON, 20, ID_INVOKE) == NULL) { return 3; }
    fixture.edit = control(&fixture, instance, L"EDIT", L"initial", WS_BORDER | ES_AUTOHSCROLL, 55, ID_EDIT);
    if (fixture.edit == NULL) { return 4; }
    if (control(&fixture, instance, L"BUTTON", L"Disabled test", BS_PUSHBUTTON | WS_DISABLED, 90, ID_DISABLED) == NULL) { return 5; }
    if (control(&fixture, instance, L"EDIT", L"read only", WS_BORDER | ES_READONLY, 125, ID_READ_ONLY) == NULL) { return 6; }
    fixture.count = control(&fixture, instance, L"STATIC", L"Invocation count: 0", SS_LEFT, 160, ID_COUNT);
    if (fixture.count == NULL) { return 7; }
    if (control(&fixture, instance, L"EDIT", L"secret-not-in-snapshot", WS_BORDER | ES_PASSWORD, 195, ID_PASSWORD) == NULL) { return 8; }
    fixture.check = control(&fixture, instance, L"BUTTON", L"Toggle test", BS_AUTOCHECKBOX, 230, ID_CHECK);
    if (fixture.check == NULL) { return 14; }
    // A combo box measures its creation height including the dropped list, so it is not created through control().
    fixture.combo = CreateWindowExW(0, L"COMBOBOX", L"Combo test", WS_CHILD | WS_VISIBLE | CBS_DROPDOWNLIST | WS_VSCROLL,
        20, 262, 260, 200, fixture.window, (HMENU)(INT_PTR)ID_COMBO, instance, NULL);
    if (fixture.combo == NULL) { return 15; }
    SendMessageW(fixture.combo, CB_ADDSTRING, 0, (LPARAM)L"Item 1");
    SendMessageW(fixture.combo, CB_ADDSTRING, 0, (LPARAM)L"Item 2");
    SendMessageW(fixture.combo, CB_ADDSTRING, 0, (LPARAM)L"Item 3");
    SendMessageW(fixture.combo, CB_SETCURSEL, 0, 0);
    fixture.scroller = CreateWindowExW(WS_EX_CLIENTEDGE, L"EDIT", L"", WS_CHILD | WS_VISIBLE | WS_VSCROLL | ES_MULTILINE | ES_AUTOVSCROLL | ES_READONLY,
        20, 296, 260, 70, fixture.window, (HMENU)(INT_PTR)ID_SCROLLER, instance, NULL);
    if (fixture.scroller == NULL) { return 16; }
    {
        wchar_t lines[4096];
        int length = 0;
        for (int line = 1; line <= 150 && length < (int)(sizeof(lines) / sizeof(lines[0])) - 24; ++line) {
            length += swprintf_s(lines + length, (sizeof(lines) / sizeof(lines[0])) - length, L"Scroll line %d\r\n", line);
        }
        SetWindowTextW(fixture.scroller, lines);
    }
    // A list box keeps its items inside the window's own HWND hierarchy, so ancestry revalidation reaches them.
    fixture.list = control(&fixture, instance, L"LISTBOX", L"", WS_BORDER | LBS_NOTIFY | WS_VSCROLL, 372, ID_LIST);
    if (fixture.list == NULL) { return 17; }
    SendMessageW(fixture.list, LB_ADDSTRING, 0, (LPARAM)L"Row 1");
    SendMessageW(fixture.list, LB_ADDSTRING, 0, (LPARAM)L"Row 2");
    SendMessageW(fixture.list, LB_ADDSTRING, 0, (LPARAM)L"Row 3");
    SendMessageW(fixture.list, LB_SETCURSEL, 0, 0);
    // The first call may use the parent's STARTUPINFO/SW_HIDE instead of nCmdShow.
    // Repeat the explicit nonactivating state after that startup override is consumed.
    ShowWindow(fixture.window, SW_SHOWNOACTIVATE);
    ShowWindow(fixture.window, SW_SHOWNOACTIVATE);
    UpdateWindow(fixture.window);
    visible = IsWindowVisible(fixture.window);
    if (!visible) { return 11; }
    if (!GetWindowRect(fixture.window, &window_bounds) || !GetClientRect(fixture.window, &client_bounds)) { return 13; }
    reader = CreateThread(NULL, 0, read_commands, fixture.window, 0, NULL);
    if (reader == NULL) { return 9; }
    CloseHandle(reader);
    background = GetSysColor(COLOR_HIGHLIGHT);
    printf("{\"event\":\"ready\",\"windowHandle\":\"0x%llx\",\"processId\":%lu,\"visible\":%s,\"background\":[%u,%u,%u],\"windowSize\":{\"width\":%ld,\"height\":%ld},\"clientSize\":{\"width\":%ld,\"height\":%ld}}\n",
        (unsigned long long)(uintptr_t)fixture.window, (unsigned long)GetCurrentProcessId(), visible ? "true" : "false",
        (unsigned int)GetRValue(background), (unsigned int)GetGValue(background), (unsigned int)GetBValue(background),
        window_bounds.right - window_bounds.left, window_bounds.bottom - window_bounds.top,
        client_bounds.right - client_bounds.left, client_bounds.bottom - client_bounds.top);
    fflush(stdout);
    while ((result = GetMessageW(&message, NULL, 0, 0)) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    return result == -1 ? 10 : 0;
}
