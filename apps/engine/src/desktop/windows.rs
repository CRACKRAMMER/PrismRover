//! Official-API Windows Computer Use v2 backend (long-lived PowerShell/C#
//! `UIAutomationClient` + Win32 `PrintWindow` `-Serve` bridge).
//!
//! Compiles the C# interop assembly once per session, performs background UIA
//! semantic actions (`InvokePattern`, `ValuePattern`, `TogglePattern`,
//! `SelectionItemPattern`), redacts `IsPassword` controls, blocks password
//! managers, and enforces Windows blocked key-combo guardrails (`super::safety`).

use super::safety::{check_blocked_key_combo, is_blocked_password_manager};
use crate::{field, sensitive_field_label};
use anyhow::{bail, ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

const WINDOWS_UIA_SERVE_SCRIPT: &str = r#"
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"
$utf8NoBom = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = $utf8NoBom
[Console]::OutputEncoding = $utf8NoBom
$OutputEncoding = $utf8NoBom

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type -ReferencedAssemblies @('System.dll', [System.Drawing.Bitmap].Assembly.Location) -TypeDefinition @"
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class PrismWin32 {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }

    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr h, IntPtr hdc, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder sb, int n);
    [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr h);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);

    public static string CaptureWindowBase64(IntPtr hwnd) {
        RECT r;
        if (!GetWindowRect(hwnd, out r)) return "";
        int w = Math.Max(1, Math.Min(1920, r.Right - r.Left));
        int h = Math.Max(1, Math.Min(1200, r.Bottom - r.Top));
        using (var bmp = new Bitmap(w, h, PixelFormat.Format32bppArgb)) {
            using (var g = Graphics.FromImage(bmp)) {
                IntPtr hdc = g.GetHdc();
                try { PrintWindow(hwnd, hdc, 2); } finally { g.ReleaseHdc(hdc); }
            }
            using (var ms = new MemoryStream()) {
                bmp.Save(ms, ImageFormat.Png);
                return Convert.ToBase64String(ms.ToArray());
            }
        }
    }
}
"@

function Handle-Req($req) {
    $op = [string]$req.op
    if ($op -eq "windows") {
        $items = @()
        $root = [System.Windows.Automation.AutomationElement]::RootElement
        $wins = $root.FindAll([System.Windows.Automation.TreeScope]::Children, [System.Windows.Automation.Condition]::TrueCondition)
        foreach ($w in $wins) {
            try {
                $hwnd = [IntPtr]$w.Current.NativeWindowHandle
                if ($hwnd -eq [IntPtr]::Zero -or -not [PrismWin32]::IsWindowVisible($hwnd)) { continue }
                $name = [string]$w.Current.Name
                if ([string]::IsNullOrWhiteSpace($name)) { continue }
                $pid = [int]$w.Current.ProcessId
                $procName = ""
                try { $procName = (Get-Process -Id $pid -ErrorAction SilentlyContinue).ProcessName } catch {}
                $items += @{ hwnd = [int64]$hwnd; pid = $pid; processName = $procName; title = $name }
            } catch {}
        }
        return @{ items = $items }
    }

    $hwnd = [IntPtr][int64]$req.hwnd
    if (-not [PrismWin32]::IsWindow($hwnd) -or -not [PrismWin32]::IsWindowVisible($hwnd)) {
        return @{ error = "Window no longer available" }
    }
    $winEl = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
    $winTitle = [string]$winEl.Current.Name
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker

    $items = @()
    $lines = @()
    $sensitive = $false
    $visited = 0
    $targetEl = $null
    $stack = New-Object System.Collections.Stack
    $stack.Push(@($winEl, "0"))

    while ($stack.Count -gt 0 -and $visited -lt 900) {
        $pair = $stack.Pop()
        $el = $pair[0]
        $path = $pair[1]
        $visited++
        try {
            $cur = $el.Current
            if ($cur.IsOffscreen) { continue }
            $ctrl = $cur.ControlType.ProgrammaticName.Replace("ControlType.", "")
            $label = ([string]$cur.Name).Trim()
            if ($label.Length -gt 120) { $label = $label.Substring(0, 120) }
            if ($cur.IsPassword -or $label -match "(?i)password|passwd|passcode|otp|验证码|密码") {
                $sensitive = $true
                $lines += "$ctrl · [REDACTED]"
                continue
            }
            if ($label) { $lines += "$ctrl · $label" }
            $canFill = $false
            $canClick = $false
            $vp = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
                if (-not $vp.Current.IsReadOnly -and $ctrl -in @("Edit", "Document", "ComboBox")) { $canFill = $true }
            }
            $ip = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $canClick = $true }
            $tp = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) { $canClick = $true }
            if ($cur.IsEnabled -and ($canFill -or $canClick) -and $items.Count -lt 180) {
                $id = "$path`:$ctrl`:$label"
                $items += @{ id = $id; label = $(if ($label) { $label } else { $ctrl }); role = $ctrl; fill = $canFill }
                if ($req.target -and [string]$req.target -eq $id) { $targetEl = $el }
            }
            $child = $walker.GetFirstChild($el)
            $idx = 0
            $children = @()
            while ($child -ne $null -and $idx -lt 60) {
                $children += ,@($child, "$path/$idx")
                $child = $walker.GetNextSibling($child)
                $idx++
            }
            for ($i = $children.Count - 1; $i -ge 0; $i--) { $stack.Push($children[$i]) }
        } catch {}
    }

    if ($op -eq "click") {
        if ($sensitive) { return @{ sensitive = $true } }
        if ($targetEl -eq $null) { return @{ error = "Control unavailable. Refresh first" } }
        $ip = $null; $tp = $null; $sp = $null
        if ($targetEl.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) {
            $ip.Invoke()
        } elseif ($targetEl.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) {
            $tp.Toggle()
        } elseif ($targetEl.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sp)) {
            $sp.Select()
        } else {
            return @{ error = "Element supports no background invoke pattern" }
        }
    } elseif ($op -eq "fill") {
        if ($sensitive) { return @{ sensitive = $true } }
        if ($targetEl -eq $null) { return @{ error = "Editable control unavailable" } }
        $vp = $null
        if (-not $targetEl.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
            return @{ error = "Element does not support ValuePattern" }
        }
        $vp.SetValue([string]$req.text)
    }

    $shot = ""
    if (-not $sensitive) { $shot = [PrismWin32]::CaptureWindowBase64($hwnd) }
    $txt = ($lines -join "`n")
    if ($txt.Length -gt 8000) { $txt = $txt.Substring(0, 8000) }
    $resp = @{ title = $winTitle; items = $items; text = $txt; sensitive = $sensitive; mode = "background" }
    if ($shot) {
        if ($op -eq "visual_snapshot") { $resp.imageBase64 = $shot; $resp.format = "png" }
        else { $resp.image = $shot }
    }
    return $resp
}

while (($line = [Console]::In.ReadLine()) -ne $null) {
    if ([string]::IsNullOrWhiteSpace($line)) { continue }
    try {
        $req = $line | ConvertFrom-Json
        $res = Handle-Req $req
        [Console]::Out.WriteLine(($res | ConvertTo-Json -Depth 6 -Compress))
    } catch {
        [Console]::Out.WriteLine((@{ error = $_.Exception.Message } | ConvertTo-Json -Compress))
    }
    [Console]::Out.Flush()
}
"#;

fn find_powershell() -> Option<&'static str> {
    for bin in ["pwsh.exe", "powershell.exe"] {
        if Command::new(bin)
            .args(["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
        {
            return Some(bin);
        }
    }
    None
}

struct ServeBridge {
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    _script_file: tempfile::NamedTempFile,
}

impl ServeBridge {
    fn spawn() -> Result<Self> {
        let ps = find_powershell().context("PowerShell is required for Windows Computer Use")?;
        let mut script_file = tempfile::Builder::new()
            .prefix("prismrover-uia-")
            .suffix(".ps1")
            .tempfile()?;
        script_file.write_all(WINDOWS_UIA_SERVE_SCRIPT.as_bytes())?;
        script_file.flush()?;
        let mut child = Command::new(ps)
            .args([
                "-NoProfile",
                "-NonInteractive",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
            ])
            .arg(script_file.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .context("spawn Windows UIA serve process")?;
        let stdin = child.stdin.take().context("missing stdin")?;
        let stdout = BufReader::new(child.stdout.take().context("missing stdout")?);
        Ok(Self {
            child,
            stdin,
            stdout,
            _script_file: script_file,
        })
    }

    fn call(&mut self, req: &Value) -> Result<Value> {
        let mut line = serde_json::to_string(req)?;
        line.push('\n');
        self.stdin.write_all(line.as_bytes())?;
        self.stdin.flush()?;
        let mut out = String::new();
        let n = self.stdout.read_line(&mut out)?;
        ensure!(n > 0, "Windows UIA bridge closed unexpectedly");
        serde_json::from_str(out.trim()).context("parse Windows UIA JSON")
    }
}

impl Drop for ServeBridge {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WinPin {
    hwnd: i64,
    pid: i32,
    process_name: String,
    title: String,
}

pub fn capabilities() -> Value {
    let available = find_powershell().is_some();
    json!({
        "available": available,
        "platform": "windows",
        "isolatedVirtualDisplay": false,
        "backgroundA11y": available,
        "foregroundTakeover": false,
        "note": if available {
            "Official Windows UIAutomationClient + PrintWindow background bridge ready."
        } else {
            "PowerShell / .NET UIAutomation runtime unavailable."
        },
    })
}

pub fn windows() -> Result<Value> {
    let mut bridge = ServeBridge::spawn()?;
    let raw = bridge.call(&json!({ "op": "windows" }))?;
    let mut items = Vec::new();
    for entry in raw["items"].as_array().cloned().unwrap_or_default() {
        let proc_name = entry["processName"].as_str().unwrap_or("").trim().to_string();
        let title = entry["title"].as_str().unwrap_or("").trim().to_string();
        let hwnd = entry["hwnd"].as_i64().unwrap_or(0);
        let pid = entry["pid"].as_i64().unwrap_or(0) as i32;
        if hwnd == 0
            || proc_name.to_ascii_lowercase().contains("prismrover")
            || title.to_ascii_lowercase().contains("prismrover")
            || is_blocked_password_manager(&proc_name)
            || is_blocked_password_manager(&title)
            || sensitive_field_label(&title)
        {
            continue;
        }
        let label = if proc_name.is_empty() {
            title.clone()
        } else {
            format!("{proc_name} — {title}")
        };
        let pin = WinPin {
            hwnd,
            pid,
            process_name: proc_name,
            title,
        };
        items.push(json!({
            "id": serde_json::to_string(&pin)?,
            "label": label,
            "mode": "background",
        }));
    }
    Ok(json!({ "items": items }))
}

pub struct WindowsSession {
    pin: WinPin,
    bridge: ServeBridge,
}

impl WindowsSession {
    pub fn open(a: &Value) -> Result<Self> {
        let target = field(a, "target")?;
        let pin: WinPin = serde_json::from_str(target).context("invalid Windows window target")?;
        ensure!(
            !is_blocked_password_manager(&pin.process_name)
                && !is_blocked_password_manager(&pin.title)
                && !sensitive_field_label(&pin.title),
            "Protected credential/password-manager window cannot be automated"
        );
        let bridge = ServeBridge::spawn()?;
        Ok(Self { pin, bridge })
    }

    pub fn perform(&mut self, op: &str, a: &Value) -> Result<Value> {
        if op == "scroll" {
            bail!("Scroll is not supported in official Windows background UIA mode");
        }
        if op == "press_key" {
            let combo = a
                .get("key")
                .or_else(|| a.get("text"))
                .and_then(Value::as_str)
                .context("key combo required")?;
            if let Err(reason) = check_blocked_key_combo("windows", combo) {
                bail!("{reason}");
            }
            bail!("Arbitrary global keystroke synthesis is disabled in background UIA mode; use fill/click on UIA controls");
        }
        let req = json!({
            "op": op,
            "hwnd": self.pin.hwnd,
            "target": a.get("target").and_then(Value::as_str).unwrap_or(""),
            "text": a.get("text").and_then(Value::as_str).unwrap_or(""),
        });
        let out = self.bridge.call(&req)?;
        if let Some(err) = out.get("error").and_then(Value::as_str) {
            bail!("{err}");
        }
        Ok(out)
    }
}
