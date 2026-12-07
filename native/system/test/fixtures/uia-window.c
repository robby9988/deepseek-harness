// An owned Win32 fixture. Tests address its HWND explicitly and never select a user's window.
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>

#define FIXTURE_STATE (WM_APP + 1)
#define FIXTURE_DESTROY_EDIT (WM_APP + 2)
#define ID_INVOKE 101
#define ID_EDIT 102
#define ID_DISABLED 103
#define ID_READ_ONLY 104
#define ID_COUNT 105
#define ID_PASSWORD 106

typedef struct Fixture {
    HWND window;
    HWND edit;
    HWND count;
    unsigned int invokes;
} Fixture;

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
    printf(",\"editExists\":%s}\n", fixture->edit != NULL ? "true" : "false");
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
    case WM_CLOSE:
        DestroyWindow(window);
        return 0;
    case WM_DESTROY:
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
    window_class.lpfnWndProc = window_proc;
    window_class.hInstance = instance;
    window_class.lpszClassName = class_name;
    if (RegisterClassW(&window_class) == 0) { return 1; }
    fixture.window = CreateWindowExW(0, class_name, L"DeepSeek UIA integration fixture",
        WS_OVERLAPPEDWINDOW, CW_USEDEFAULT, CW_USEDEFAULT, 360, 310, NULL, NULL, instance, &fixture);
    if (fixture.window == NULL) { return 2; }
    if (control(&fixture, instance, L"BUTTON", L"Invoke test", BS_PUSHBUTTON, 20, ID_INVOKE) == NULL) { return 3; }
    fixture.edit = control(&fixture, instance, L"EDIT", L"initial", WS_BORDER | ES_AUTOHSCROLL, 55, ID_EDIT);
    if (fixture.edit == NULL) { return 4; }
    if (control(&fixture, instance, L"BUTTON", L"Disabled test", BS_PUSHBUTTON | WS_DISABLED, 90, ID_DISABLED) == NULL) { return 5; }
    if (control(&fixture, instance, L"EDIT", L"read only", WS_BORDER | ES_READONLY, 125, ID_READ_ONLY) == NULL) { return 6; }
    fixture.count = control(&fixture, instance, L"STATIC", L"Invocation count: 0", SS_LEFT, 160, ID_COUNT);
    if (fixture.count == NULL) { return 7; }
    if (control(&fixture, instance, L"EDIT", L"secret-not-in-snapshot", WS_BORDER | ES_PASSWORD, 195, ID_PASSWORD) == NULL) { return 8; }
    // The first call may use the parent's STARTUPINFO/SW_HIDE instead of nCmdShow.
    // Repeat the explicit nonactivating state after that startup override is consumed.
    ShowWindow(fixture.window, SW_SHOWNOACTIVATE);
    ShowWindow(fixture.window, SW_SHOWNOACTIVATE);
    UpdateWindow(fixture.window);
    visible = IsWindowVisible(fixture.window);
    if (!visible) { return 11; }
    reader = CreateThread(NULL, 0, read_commands, fixture.window, 0, NULL);
    if (reader == NULL) { return 9; }
    CloseHandle(reader);
    printf("{\"event\":\"ready\",\"windowHandle\":\"0x%llx\",\"processId\":%lu,\"visible\":%s}\n",
        (unsigned long long)(uintptr_t)fixture.window, (unsigned long)GetCurrentProcessId(), visible ? "true" : "false");
    fflush(stdout);
    while ((result = GetMessageW(&message, NULL, 0, 0)) > 0) {
        TranslateMessage(&message);
        DispatchMessageW(&message);
    }
    return result == -1 ? 10 : 0;
}
