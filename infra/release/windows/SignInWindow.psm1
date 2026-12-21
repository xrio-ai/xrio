# SPDX-License-Identifier: AGPL-3.0-only
# The signing client's sign-in window, read and filled through Windows' own
# window messages. The client is a Windows Forms program whose fields UI
# Automation's managed client reads as bare panes with no pattern to set a
# value or press a button (seen on the hosted runner, SimplySign Desktop
# 9.4.5.95), so this module reads the window's child windows by their class,
# text and place, sets a field's text with WM_SETTEXT, which Windows copies
# into the client's own process, and presses a button with BM_CLICK. Nothing
# here types keys, so nothing can reach another window than the one found.

Set-StrictMode -Version 3.0

Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;

namespace XrioSigning {
  public sealed class ChildWindow {
    public IntPtr Handle;
    public string ClassName;
    public string Text;
    public int Left, Top, Right, Bottom;
    public uint Style;
    public bool Visible;
  }

  public static class Windows {
    delegate bool EnumProc(IntPtr hwnd, IntPtr lParam);
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
    [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, EnumProc proc, IntPtr lParam);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint processId);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr hwnd, StringBuilder name, int max);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr hwnd, out Rect rect);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] static extern int GetWindowLong(IntPtr hwnd, int index);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
    static extern IntPtr SendMessageTimeoutText(IntPtr hwnd, uint message, IntPtr wParam, string lParam, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
    static extern IntPtr SendMessageTimeoutBuffer(IntPtr hwnd, uint message, IntPtr wParam, StringBuilder lParam, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")]
    static extern IntPtr SendMessageTimeout(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam, uint flags, uint timeout, out IntPtr result);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll", EntryPoint = "PostMessageW")] static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);

    const uint WM_SETTEXT = 0x000C, WM_GETTEXT = 0x000D, WM_GETTEXTLENGTH = 0x000E, BM_CLICK = 0x00F5;
    const uint SMTO_ABORTIFHUNG = 0x0002;
    const uint Timeout = 5000;

    // The visible top-level windows of the process processId.
    public static List<IntPtr> TopLevelOf(uint processId) {
      var found = new List<IntPtr>();
      EnumWindows((hwnd, _) => {
        uint owner;
        GetWindowThreadProcessId(hwnd, out owner);
        if (owner == processId && IsWindowVisible(hwnd)) found.Add(hwnd);
        return true;
      }, IntPtr.Zero);
      return found;
    }

    // The process that owns hwnd, by its ID.
    public static uint ProcessOf(IntPtr hwnd) {
      uint owner;
      GetWindowThreadProcessId(hwnd, out owner);
      return owner;
    }

    // Whether hwnd is still a window, and shown.
    public static bool Exists(IntPtr hwnd) { return IsWindow(hwnd) && IsWindowVisible(hwnd); }

    // An edit field, whose text may be the address or the code: Windows gives
    // another process a field's text, a hidden one's too.
    public static bool IsField(string className) {
      return className.IndexOf("EDIT", StringComparison.OrdinalIgnoreCase) >= 0;
    }

    // A window's class, place and style, and its text unless it is a field,
    // whose text is never read here.
    public static ChildWindow Describe(IntPtr hwnd) {
      var name = new StringBuilder(256);
      GetClassName(hwnd, name, name.Capacity);
      Rect rect;
      GetWindowRect(hwnd, out rect);
      var className = name.ToString();
      return new ChildWindow {
        Handle = hwnd, ClassName = className, Text = IsField(className) ? null : TextOf(hwnd),
        Left = rect.Left, Top = rect.Top, Right = rect.Right, Bottom = rect.Bottom,
        Style = unchecked((uint)GetWindowLong(hwnd, -16)), Visible = IsWindowVisible(hwnd)
      };
    }

    // Every child window of parent, at any depth.
    public static List<ChildWindow> ChildrenOf(IntPtr parent) {
      var found = new List<ChildWindow>();
      EnumChildWindows(parent, (hwnd, _) => { found.Add(Describe(hwnd)); return true; }, IntPtr.Zero);
      return found;
    }

    // hwnd's text, whatever its class, a field's among them: only a caller
    // that names a window it means to read calls this, as a test reading back
    // its own stand-in's field; Describe never does for a field.
    public static string TextOf(IntPtr hwnd) {
      IntPtr length;
      if (SendMessageTimeout(hwnd, WM_GETTEXTLENGTH, IntPtr.Zero, IntPtr.Zero, SMTO_ABORTIFHUNG, Timeout, out length) == IntPtr.Zero)
        throw new InvalidOperationException("a window of the client did not answer for its text");
      var text = new StringBuilder(length.ToInt32() + 1);
      IntPtr copied;
      if (SendMessageTimeoutBuffer(hwnd, WM_GETTEXT, (IntPtr)text.Capacity, text, SMTO_ABORTIFHUNG, Timeout, out copied) == IntPtr.Zero)
        throw new InvalidOperationException("a window of the client did not answer for its text");
      return text.ToString();
    }

    // Sets hwnd's text. Windows copies the text into the window's own process
    // for WM_SETTEXT; the window must answer that it took it.
    public static void SetText(IntPtr hwnd, string text) {
      IntPtr taken;
      if (SendMessageTimeoutText(hwnd, WM_SETTEXT, IntPtr.Zero, text, SMTO_ABORTIFHUNG, Timeout, out taken) == IntPtr.Zero || taken == IntPtr.Zero)
        throw new InvalidOperationException("a field of the client did not take its text");
    }

    // Presses button by posting BM_CLICK, not sending it: the client may
    // answer a press with a window that waits for its own answer, as an error
    // box does, and a sent message would wait with it. What the press led to
    // is read after, from the store and the client's windows.
    public static void Click(IntPtr dialog, IntPtr button) {
      SetForegroundWindow(dialog);
      if (!PostMessage(button, BM_CLICK, IntPtr.Zero, IntPtr.Zero))
        throw new InvalidOperationException("a button of the client could not be pressed");
    }
  }
}
'@

# ES_PASSWORD, an edit field that shows its text as dots.
$script:PasswordStyle = 0x20

# The sign-in window of the client's process ProcessId and its parts: the
# e-mail field beside the label "ID:", the code field beside "One-time code:",
# and the buttons "Ok" and "Cancel", each found once by its class and text and
# each field by the label whose row it shares, as SimplySign Desktop 9.4.5.95
# lays them out: the label at the row's left, its field to the right of it. Anything else, a second window
# of the process, a part missing or found twice, is refused.
function Find-SignInWindow {
  param([Parameter(Mandatory)][uint32]$ProcessId)
  $windows = @([XrioSigning.Windows]::TopLevelOf($ProcessId) | ForEach-Object { [XrioSigning.Windows]::Describe($_) })
  if ($windows.Count -ne 1) { throw "the client's process $ProcessId shows $($windows.Count) windows, not its sign-in window alone" }
  $window = $windows[0]
  if ($window.Text -cne 'SimplySign Desktop' -or -not $window.ClassName.StartsWith('WindowsForms10.Window.', [StringComparison]::Ordinal)) {
    throw "the client's window is not its sign-in window: $($window.ClassName) titled $($window.Text)"
  }
  $children = @([XrioSigning.Windows]::ChildrenOf($window.Handle) | Where-Object { $_.Visible })
  $only = {
    param([string]$kind, [string]$text, [string]$what)
    $found = @($children | Where-Object { $_.ClassName.StartsWith("WindowsForms10.$kind.", [StringComparison]::Ordinal) -and $_.Text -ceq $text })
    if ($found.Count -ne 1) { throw "the sign-in window has $($found.Count) of $what, not one" }
    $found[0]
  }
  $idLabel = & $only 'STATIC' 'ID:' 'the label "ID:"'
  $codeLabel = & $only 'STATIC' 'One-time code:' 'the label "One-time code:"'
  # The buttons' texts carry their access keys' marks, as Windows Forms writes them.
  $ok = & $only 'BUTTON' '&Ok' 'the button "Ok"'
  $cancel = & $only 'BUTTON' '&Cancel' 'the button "Cancel"'
  $fields = @($children | Where-Object { $_.ClassName.StartsWith('WindowsForms10.EDIT.', [StringComparison]::Ordinal) })
  $beside = {
    param($label, [string]$what)
    $middle = ($label.Top + $label.Bottom) / 2
    $found = @($fields | Where-Object { $_.Top -le $middle -and $middle -le $_.Bottom -and $_.Left -ge $label.Left })
    if ($found.Count -ne 1) { throw "the sign-in window has $($found.Count) fields beside $what, not one" }
    $found[0]
  }
  $login = & $beside $idLabel 'the label "ID:"'
  $code = & $beside $codeLabel 'the label "One-time code:"'
  if ($fields.Count -ne 2) { throw "the sign-in window has $($fields.Count) fields, not two" }
  [pscustomobject]@{
    ProcessId = $ProcessId
    Window = $window.Handle
    Login = $login.Handle
    Code = $code.Handle
    CodeHidden = (($code.Style -band $script:PasswordStyle) -ne 0)
    Ok = $ok.Handle
    Cancel = $cancel.Handle
  }
}

# Sets a field's text, after reading that the field is still a window of the
# client's process, so that a text never goes to another program's window.
function Set-FieldText {
  param([Parameter(Mandatory)]$SignIn, [Parameter(Mandatory)][IntPtr]$Field, [Parameter(Mandatory)][string]$Text)
  if ([XrioSigning.Windows]::ProcessOf($Field) -ne $SignIn.ProcessId) { throw "a field of the sign-in window is no longer the client's" }
  [XrioSigning.Windows]::SetText($Field, $Text)
}

# Presses a button of the sign-in window, after reading that the button is
# still a window of the client's process, so that a press never goes to
# another program's window. The press is posted, not sent, so it returns at
# once: what it led to is read after, from the store and the client's windows.
function Invoke-Button {
  param([Parameter(Mandatory)]$SignIn, [Parameter(Mandatory)][IntPtr]$Button)
  if ([XrioSigning.Windows]::ProcessOf($Button) -ne $SignIn.ProcessId) { throw "a button of the sign-in window is no longer the client's" }
  [XrioSigning.Windows]::Click($SignIn.Window, $Button)
}

Export-ModuleMember -Function Find-SignInWindow, Set-FieldText, Invoke-Button
