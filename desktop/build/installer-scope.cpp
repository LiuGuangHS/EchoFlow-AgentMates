// Display adapter for electron-builder's assisted NSIS page. The original
// buttons own focus, keyboard navigation, UI Automation, BM_GETCHECK and UAC.
#define UNICODE
#define _UNICODE
#define NOMINMAX
#include <algorithm>
#include <windows.h>
#include <objidl.h>
#include <commctrl.h>
// Some versions of the Windows SDK use unqualified min/max in GDI+.
namespace Gdiplus {
using std::min;
using std::max;
}
#include <gdiplus.h>
#include <cstdlib>
#include <new>

using namespace Gdiplus;

namespace {
static_assert(sizeof(void*) == 4, "The Unicode NSIS host requires an x86 plugin");
constexpr COLORREF ink = RGB(26, 25, 23);
constexpr COLORREF secondary = RGB(98, 94, 88);
constexpr COLORREF accent = RGB(162, 74, 46);
constexpr COLORREF tray = RGB(245, 245, 243);
constexpr COLORREF paper = RGB(255, 255, 255);

struct Scope {
  HWND page, title, next, cancel;
  HWND all, current, hint;
  HWND path, browse, required, available, back;
  HFONT pathFont;
  HWND covered[11];
  bool addedClipChildren;
  RECT nextBounds, cancelBounds, backBounds;
  wchar_t nextText[128], cancelText[128], backText[128];
  bool needsAdmin, machineInstalled, userInstalled;
  ULONG_PTR graphics;
  int width, height;

  int x(int units) const { return MulDiv(units, width, 512); }
  int y(int units) const { return MulDiv(units, height, 352); }
  int size(int units) const { return std::min(x(units), y(units)); }
};

const wchar_t* scopeHint(const Scope& s) {
  bool all = SendMessageW(s.all, BM_GETCHECK, 0, 0) == BST_CHECKED;
  bool installed = all ? s.machineInstalled : s.userInstalled;
  if (all && s.needsAdmin) return installed ? L"更新现有安装需要管理员权限" : L"需要管理员权限";
  return installed ? L"将更新现有安装" : L"";
}

void label(HDC dc, RECT area, const wchar_t* text, int height, COLORREF color,
           int weight = FW_NORMAL, UINT align = DT_LEFT, const wchar_t* face = L"Microsoft YaHei UI") {
  HFONT font = CreateFontW(-height, 0, 0, 0, weight, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
      OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, face);
  HGDIOBJ old = SelectObject(dc, font);
  SetTextColor(dc, color);
  SetBkMode(dc, TRANSPARENT);
  DrawTextW(dc, text, -1, &area, DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX | align);
  SelectObject(dc, old);
  DeleteObject(font);
}

void surface(HDC dc, RECT area, int radius, COLORREF fill, COLORREF edge, int stroke) {
  Graphics g(dc);
  g.SetSmoothingMode(SmoothingModeAntiAlias);
  int d = 2 * radius;
  GraphicsPath path;
  path.AddArc(area.left, area.top, d, d, 180, 90);
  path.AddArc(area.right - d, area.top, d, d, 270, 90);
  path.AddArc(area.right - d, area.bottom - d, d, d, 0, 90);
  path.AddArc(area.left, area.bottom - d, d, d, 90, 90);
  path.CloseFigure();
  Color color;
  color.SetFromCOLORREF(fill);
  SolidBrush brush(color);
  g.FillPath(&brush, &path);
  if (stroke) {
    color.SetFromCOLORREF(edge);
    Pen pen(color, static_cast<REAL>(stroke));
    g.DrawPath(&pen, &path);
  }
}

void paintRow(const Scope& s, HWND button, HDC dc, RECT r) {
  bool all = button == s.all;
  bool selected = SendMessageW(button, BM_GETCHECK, 0, 0) == BST_CHECKED;
  int cy = r.bottom / 2;
  int inset = s.size(2);
  InflateRect(&r, -inset, -inset);
  if (selected) surface(dc, r, s.size(9), paper, accent, s.size(1));
  int side = s.size(40);
  RECT icon = {s.x(14), cy - side / 2, s.x(14) + side, cy + side / 2};
  surface(dc, icon, s.size(10), selected ? RGB(246, 236, 231) : paper, paper, 0);
  label(dc, icon, all ? L"\uE716" : L"\uE77B", s.size(21), selected ? accent : secondary,
        FW_NORMAL, DT_CENTER, L"Segoe MDL2 Assets");

  int left = s.x(68);
  COLORREF titleColor = IsWindowEnabled(button) ? ink : secondary;
  label(dc, {left, cy - s.y(23), r.right, cy}, all ? L"所有用户" : L"仅当前用户",
        s.size(15), titleColor, FW_SEMIBOLD);
  label(dc, {left, cy, r.right, cy + s.y(21)},
        all ? L"这台电脑上的所有账户都可使用" : L"仅限当前登录的账户", s.size(13), secondary);
  if (selected) {
    int cx = r.right - s.x(24);
    int radius = s.size(10);
    RECT tick = {cx - radius, cy - radius, cx + radius, cy + radius};
    surface(dc, tick, radius, accent, accent, 0);
    label(dc, tick, L"\uE73E", s.size(12), paper, FW_BOLD, DT_CENTER, L"Segoe MDL2 Assets");
  }
}

void paint(const Scope& s, HWND hwnd, HDC dc, RECT r) {
  bool row = hwnd == s.all || hwnd == s.current;
  bool diskSpace = hwnd == s.required || hwnd == s.available;
  SetDCBrushColor(dc, row || diskSpace || hwnd == s.browse ? tray : paper);
  FillRect(dc, &r, static_cast<HBRUSH>(GetStockObject(DC_BRUSH)));
  if (hwnd == s.page) {
    surface(dc, {s.x(22), s.y(93), s.x(490), s.y(260)}, s.size(12), tray, tray, 0);
    if (s.path) {
      label(dc, {s.x(40), s.y(110), s.x(460), s.y(136)}, L"安装文件夹", s.size(15), ink, FW_SEMIBOLD);
    }
    return;
  }

  wchar_t text[256] = {};
  GetWindowTextW(hwnd, text, 256);
  if (hwnd == s.title) {
    label(dc, {0, 0, r.right, s.y(32)}, text, s.size(21), ink, FW_SEMIBOLD);
    label(dc, {0, s.y(33), r.right, r.bottom},
          s.path ? L"确认安装位置" : L"谁可以使用这款应用？", s.size(14), secondary);
    return;
  }
  if (diskSpace) {
    label(dc, r, text, s.size(13), secondary);
    return;
  }
  if (hwnd == s.hint) {
    bool shield = s.needsAdmin && SendMessageW(s.all, BM_GETCHECK, 0, 0) == BST_CHECKED;
    if (shield) {
      label(dc, {0, 0, s.x(19), r.bottom}, L"\uEA18", s.size(15), secondary,
            FW_NORMAL, DT_CENTER, L"Segoe MDL2 Assets");
    }
    label(dc, {shield ? s.x(25) : 0, 0, r.right, r.bottom}, scopeHint(s), s.size(13), secondary);
    return;
  }
  if (row) {
    paintRow(s, hwnd, dc, r);
  } else {
    bool primary = hwnd == s.next;
    bool pressed = (SendMessageW(hwnd, BM_GETSTATE, 0, 0) & BST_PUSHED) != 0;
    COLORREF fill = primary ? (pressed ? RGB(140, 63, 38) : accent) : (pressed ? tray : paper);
    if (!IsWindowEnabled(hwnd)) fill = RGB(221, 219, 215);
    InflateRect(&r, -s.size(1), -s.size(1));
    surface(dc, r, s.size(7), fill, primary ? fill : RGB(217, 215, 211), s.size(1));
    COLORREF color = IsWindowEnabled(hwnd) ? (primary ? paper : ink) : secondary;
    label(dc, r, text, s.size(14), color, FW_SEMIBOLD, DT_CENTER);
  }
  if (GetFocus() == hwnd && !(SendMessageW(hwnd, WM_QUERYUISTATE, 0, 0) & UISF_HIDEFOCUS)) {
    InflateRect(&r, -s.size(4), -s.size(4));
    DrawFocusRect(dc, &r);
  }
}

RECT bounds(HWND child, HWND parent) {
  RECT r;
  GetWindowRect(child, &r);
  MapWindowPoints(nullptr, parent, reinterpret_cast<POINT*>(&r), 2);
  return r;
}

void position(HWND hwnd, RECT r) {
  SetWindowPos(hwnd, HWND_TOP, r.left, r.top, r.right - r.left, r.bottom - r.top, SWP_NOACTIVATE);
}

LRESULT CALLBACK scopeProc(HWND, UINT, WPARAM, LPARAM, UINT_PTR, DWORD_PTR);

void restoreWizard(Scope& s) {
  if (!s.next) return;
  // The footer belongs to the outer wizard, also used by Directory and Finish.
  RemoveWindowSubclass(s.next, scopeProc, 1);
  RemoveWindowSubclass(s.cancel, scopeProc, 1);
  position(s.next, s.nextBounds);
  position(s.cancel, s.cancelBounds);
  SetWindowTextW(s.next, s.nextText);
  SetWindowTextW(s.cancel, s.cancelText);
  if (s.back) {
    RemoveWindowSubclass(s.back, scopeProc, 1);
    position(s.back, s.backBounds);
    SetWindowTextW(s.back, s.backText);
  }
  HWND parent = GetParent(s.page);
  if (s.addedClipChildren && parent) {
    SetWindowLongPtrW(parent, GWL_STYLE, GetWindowLongPtrW(parent, GWL_STYLE) & ~WS_CLIPCHILDREN);
  }
  for (HWND child : s.covered) {
    if (child) ShowWindow(child, SW_SHOWNA);
  }
  s.next = nullptr;
}

LRESULT CALLBACK scopeProc(HWND hwnd, UINT message, WPARAM wp, LPARAM lp, UINT_PTR id, DWORD_PTR data) {
  Scope& s = *reinterpret_cast<Scope*>(data);
  if (message == WM_NCDESTROY) {
    RemoveWindowSubclass(hwnd, scopeProc, id);
    if (hwnd == s.page) {
      restoreWizard(s);
      if (s.pathFont) DeleteObject(s.pathFont);
      GdiplusShutdown(s.graphics);
      delete &s;
    }
    return DefSubclassProc(hwnd, message, wp, lp);
  }
  if (message == WM_ERASEBKGND) return 1;
  if (message == WM_PAINT || message == WM_PRINTCLIENT) {
    PAINTSTRUCT ps = {};
    HDC target = message == WM_PAINT ? BeginPaint(hwnd, &ps) : reinterpret_cast<HDC>(wp);
    RECT r;
    GetClientRect(hwnd, &r);
    HDC dc = CreateCompatibleDC(target);
    HBITMAP buffer = CreateCompatibleBitmap(target, r.right, r.bottom);
    HGDIOBJ old = SelectObject(dc, buffer);
    paint(s, hwnd, dc, r);
    BitBlt(target, 0, 0, r.right, r.bottom, dc, 0, 0, SRCCOPY);
    SelectObject(dc, old);
    DeleteObject(buffer);
    DeleteDC(dc);
    if (message == WM_PAINT) EndPaint(hwnd, &ps);
    return 0;
  }
  if (hwnd == s.hint && message == WM_SETTEXT) {
    // The template writes a path-bearing diagnostic here after each click.
    lp = reinterpret_cast<LPARAM>(scopeHint(s));
    InvalidateRect(hwnd, nullptr, FALSE);
  }
  if (message == WM_ENABLE || message == BM_SETCHECK || message == BM_SETSTATE || message == WM_SETFOCUS ||
      message == WM_KILLFOCUS || message == WM_UPDATEUISTATE || message == BCM_SETSHIELD) {
    InvalidateRect(hwnd, nullptr, FALSE);
    if (s.hint) InvalidateRect(s.hint, nullptr, FALSE);
  }
  return DefSubclassProc(hwnd, message, wp, lp);
}
} // namespace

// NSIS Unicode plugin ABI. Both page show callbacks populate $0..$8.
extern "C" __declspec(dllexport) void __cdecl Attach(HWND parent, int stride, wchar_t* vars, void*, void*) {
  HIGHCONTRASTW contrast = {sizeof(HIGHCONTRASTW), 0, nullptr};
  if (!SystemParametersInfoW(SPI_GETHIGHCONTRAST, sizeof(contrast), &contrast, 0) ||
      (contrast.dwFlags & HCF_HIGHCONTRASTON)) return;

  auto control = [=](int i) { return reinterpret_cast<HWND>(wcstoul(vars + i * stride, nullptr, 0)); };
  Scope* state = new (std::nothrow) Scope{};
  if (!state) return;
  Scope& s = *state;
  s.page = control(0);
  s.title = control(3);
  s.next = GetDlgItem(parent, IDOK);
  s.cancel = GetDlgItem(parent, IDCANCEL);
  bool directory = wcscmp(vars + 8 * stride, L"directory") == 0;
  if (directory) {
    s.path = control(1);
    s.browse = control(2);
    s.required = control(6);
    s.available = control(7);
    s.back = GetDlgItem(parent, 3);
    if (!IsWindow(s.path) || !IsWindow(control(4))) {
      delete state;
      return;
    }
  } else {
    s.all = control(1);
    s.current = control(2);
    s.hint = control(4);
    s.needsAdmin = vars[6 * stride] == L'1';
    s.machineInstalled = vars[7 * stride] == L'1';
    s.userInstalled = vars[8 * stride] == L'1';
  }
  RECT client;
  GetClientRect(parent, &client);
  s.width = client.right;
  s.height = client.bottom;
  GdiplusStartupInput startup;
  if (GdiplusStartup(&s.graphics, &startup, nullptr) != Ok) {
    delete state;
    return;
  }
  // On Back, NSIS can show the next page before destroying the old one.
  // Hand off the shared buttons now so the old page cannot reset them later.
  DWORD_PTR previous = 0;
  if (GetWindowSubclass(s.next, scopeProc, 1, &previous)) {
    restoreWizard(*reinterpret_cast<Scope*>(previous));
  }
  HWND scopeControls[] = {s.page, s.all, s.current, s.title, s.hint, s.next, s.cancel};
  HWND directoryControls[] = {s.page, s.browse, s.title, s.required, s.available, s.back, s.next, s.cancel};
  HWND* controls = directory ? directoryControls : scopeControls;
  size_t count = directory ? ARRAYSIZE(directoryControls) : ARRAYSIZE(scopeControls);
  for (size_t i = 0; i < count; ++i) {
    HWND hwnd = controls[i];
    if (!IsWindow(hwnd) || !SetWindowSubclass(hwnd, scopeProc, 1, reinterpret_cast<DWORD_PTR>(state))) {
      for (size_t j = 0; j < i; ++j) RemoveWindowSubclass(controls[j], scopeProc, 1);
      GdiplusShutdown(s.graphics);
      delete state;
      return;
    }
  }
  s.nextBounds = bounds(s.next, parent);
  s.cancelBounds = bounds(s.cancel, parent);
  GetWindowTextW(s.next, s.nextText, 128);
  GetWindowTextW(s.cancel, s.cancelText, 128);
  // MUI's header, branding and lines are siblings of the nsDialogs page.
  // Remember the actual visibility bits even before the parent is shown.
  constexpr int chrome[] = {3, 1034, 1036, 1037, 1038, 1039, 1045, 1046, 1035, 1028, 1256};
  static_assert(ARRAYSIZE(chrome) == ARRAYSIZE(s.covered));
  for (unsigned i = 0; i < ARRAYSIZE(chrome); ++i) {
    HWND child = GetDlgItem(parent, chrome[i]);
    if (child && child != s.back && (GetWindowLongW(child, GWL_STYLE) & WS_VISIBLE)) {
      s.covered[i] = child;
      ShowWindow(child, SW_HIDE);
    }
  }
  SetWindowTextW(s.next, directory ? L"安装" : L"继续");
  SetWindowTextW(s.cancel, L"取消");
  LONG_PTR style = GetWindowLongPtrW(parent, GWL_STYLE);
  s.addedClipChildren = (style & WS_CLIPCHILDREN) == 0;
  SetWindowLongPtrW(parent, GWL_STYLE, style | WS_CLIPCHILDREN);
  SetWindowLongPtrW(s.page, GWL_STYLE, GetWindowLongPtrW(s.page, GWL_STYLE) | WS_CLIPCHILDREN | WS_CLIPSIBLINGS);
  position(s.page, client);
  position(s.title, {s.x(28), s.y(20), s.x(484), s.y(80)});
  position(s.next, {s.x(310), s.y(292), s.x(398), s.y(329)});
  position(s.cancel, {s.x(408), s.y(292), s.x(490), s.y(329)});
  if (directory) {
    s.backBounds = bounds(s.back, parent);
    GetWindowTextW(s.back, s.backText, 128);
    ShowWindow(control(4), SW_HIDE);
    SetWindowTextW(s.title, vars + 5 * stride);
    SetWindowTextW(s.back, L"返回");
    SetWindowTextW(s.browse, L"浏览…");
    s.pathFont = CreateFontW(-s.size(14), 0, 0, 0, FW_NORMAL, FALSE, FALSE, FALSE, DEFAULT_CHARSET,
        OUT_DEFAULT_PRECIS, CLIP_DEFAULT_PRECIS, CLEARTYPE_QUALITY, DEFAULT_PITCH, L"Microsoft YaHei UI");
    if (s.pathFont) SendMessageW(s.path, WM_SETFONT, reinterpret_cast<WPARAM>(s.pathFont), TRUE);
    position(s.path, {s.x(40), s.y(151), s.x(380), s.y(181)});
    // MUI selects the path before the page is resized. Scroll to the final
    // folder after its focus change, leaving normal editing under Windows.
    int end = GetWindowTextLengthW(s.path);
    PostMessageW(s.path, EM_SETSEL, end, end);
    PostMessageW(s.path, EM_SCROLLCARET, 0, 0);
    position(s.browse, {s.x(390), s.y(147), s.x(472), s.y(184)});
    position(s.required, {s.x(40), s.y(200), s.x(246), s.y(230)});
    position(s.available, {s.x(248), s.y(200), s.x(474), s.y(230)});
    position(s.back, {s.x(22), s.y(292), s.x(104), s.y(329)});
    return;
  }
  SetWindowTextW(s.all, L"所有用户，这台电脑上的所有账户都可使用");
  SetWindowTextW(s.current, L"仅当前用户，仅限当前登录的账户");
  SetWindowTextW(s.hint, L"");
  position(s.all, {s.x(30), s.y(100), s.x(482), s.y(176)});
  position(s.current, {s.x(30), s.y(177), s.x(482), s.y(253)});
  position(s.hint, {s.x(28), s.y(292), s.x(286), s.y(329)});
}
