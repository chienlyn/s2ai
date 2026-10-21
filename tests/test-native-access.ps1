param(
    [Parameter(Mandatory=$true)][int]$ProcessId,
    [ValidateSet('Probe','Left','Menu','Hotkey','Drag')][string]$Operation = 'Probe',
    [int]$MenuIndex = -1,
    [string]$Screenshot,
    [int]$Key = 32,
    [int]$Modifier = 16,
    [long]$WindowHandle = 0
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object Text.UTF8Encoding
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public class NativeAccess {
    public delegate bool EnumProc(IntPtr h, IntPtr p);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr p);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern bool GetCursorPos(out Point p);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect rect);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint x, uint y, uint data, UIntPtr extra);
    [DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, UIntPtr extra);
    [DllImport("user32.dll")] static extern int GetMenuItemCount(IntPtr menu);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetMenuString(IntPtr menu, uint item, StringBuilder text, int max, uint flags);
    [DllImport("user32.dll")] public static extern bool GetMenuItemRect(IntPtr window, IntPtr menu, uint item, out Rect rect);
    [DllImport("shell32.dll")] static extern int Shell_NotifyIconGetRect(ref IconKey key, out Rect rect);
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int x,y; }
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int left,top,right,bottom; }
    [StructLayout(LayoutKind.Sequential)] struct IconKey { public uint size; public IntPtr window; public uint id; public Guid guid; }
    public class Icon { public long handle; public uint id; public Rect rect; }
    public class Popup { public long handle,menu; public string[] names; }
    static List<IntPtr> Windows(uint pid, string cls) {
        var result = new List<IntPtr>();
        EnumWindows((h,p) => { uint owner; GetWindowThreadProcessId(h,out owner);
            var name=new StringBuilder(256); GetClassName(h,name,256);
            if(owner==pid && name.ToString()==cls) result.Add(h); return true; },IntPtr.Zero);
        return result;
    }
    public static Icon Probe(uint pid) {
        var matches=new List<Icon>();
        foreach(var h in Windows(pid,"tray_icon_app")) for(uint id=1;id<=32;id++) {
            var key=new IconKey { size=(uint)Marshal.SizeOf(typeof(IconKey)),window=h,id=id };
            Rect rect; if(Shell_NotifyIconGetRect(ref key,out rect)==0) matches.Add(new Icon {handle=h.ToInt64(),id=id,rect=rect});
        }
        if(matches.Count!=1) throw new Exception("Expected one PID-owned registered tray icon; got "+matches.Count);
        return matches[0];
    }
    public static Popup FindPopup(uint pid) {
        var windows=Windows(pid,"#32768"); if(windows.Count==0) return null;
        if(windows.Count!=1) throw new Exception("Ambiguous PID-owned popup");
        var menu=SendMessage(windows[0],0x1e1,IntPtr.Zero,IntPtr.Zero);
        int count=GetMenuItemCount(menu); if(count<0) throw new Exception("Native popup menu unavailable");
        var names=new List<string>();
        for(uint i=0;i<count;i++){var s=new StringBuilder(256);GetMenuString(menu,i,s,256,0x400);names.Add(s.ToString());}
        return new Popup {handle=windows[0].ToInt64(),menu=menu.ToInt64(),names=names.ToArray()};
    }
}
'@
if($Operation -eq 'Hotkey'){
    foreach($code in @(17,$Modifier,$Key)){[NativeAccess]::keybd_event($code,0,0,[UIntPtr]::Zero)}
    foreach($code in @($Key,$Modifier,17)){[NativeAccess]::keybd_event($code,0,2,[UIntPtr]::Zero)}
    Write-Output '{}'; exit
}
if($Operation -eq 'Drag'){
    $rect=New-Object NativeAccess+Rect; $original=New-Object NativeAccess+Point
    [NativeAccess]::GetWindowRect([IntPtr]$WindowHandle,[ref]$rect)|Out-Null
    [NativeAccess]::GetCursorPos([ref]$original)|Out-Null
    try {
        [NativeAccess]::SetForegroundWindow([IntPtr]$WindowHandle)|Out-Null
        [NativeAccess]::SetCursorPos(($rect.left+40),($rect.top+20))|Out-Null
        [NativeAccess]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
        Start-Sleep -Milliseconds 200
        [NativeAccess]::SetCursorPos(($rect.left+130),($rect.top+80))|Out-Null
        Start-Sleep -Milliseconds 200
    } finally {
        [NativeAccess]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
        [NativeAccess]::SetCursorPos($original.x,$original.y)|Out-Null
    }
    Write-Output '{}'; exit
}
$icon = [NativeAccess]::Probe($ProcessId)
if ($Operation -eq 'Probe') { $icon | ConvertTo-Json -Compress; exit }
$original = New-Object NativeAccess+Point
[NativeAccess]::GetCursorPos([ref]$original) | Out-Null
try {
    [NativeAccess]::SetCursorPos(800,500) | Out-Null
    # tray-icon 0.25.1 legacy callback; exact PID-owned HWND, not another app's icon.
    $down = if($Operation -eq 'Left'){0x201}else{0x204}
    [NativeAccess]::PostMessage([IntPtr]$icon.handle,6002,[IntPtr]$icon.id,[IntPtr]$down) | Out-Null
    [NativeAccess]::PostMessage([IntPtr]$icon.handle,6002,[IntPtr]$icon.id,[IntPtr]($down+1)) | Out-Null
    if ($Operation -eq 'Left') { $icon | ConvertTo-Json -Compress; exit }
    $popup = $null
    for($i=0;$i -lt 60 -and !$popup;$i++){Start-Sleep -Milliseconds 50; $popup=[NativeAccess]::FindPopup($ProcessId)}
    if(!$popup){throw 'PID-owned native tray menu not shown'}
    if($Screenshot){
        Add-Type -AssemblyName System.Drawing
        $first=New-Object NativeAccess+Rect; $last=New-Object NativeAccess+Rect
        [NativeAccess]::GetMenuItemRect([IntPtr]::Zero,[IntPtr]$popup.menu,0,[ref]$first) | Out-Null
        [NativeAccess]::GetMenuItemRect([IntPtr]::Zero,[IntPtr]$popup.menu,($popup.names.Length-1),[ref]$last) | Out-Null
        $bitmap=New-Object Drawing.Bitmap(($last.right-$first.left+8),($last.bottom-$first.top+8))
        $graphics=[Drawing.Graphics]::FromImage($bitmap)
        try{$graphics.CopyFromScreen($first.left-4,$first.top-4,0,0,$bitmap.Size);$bitmap.Save($Screenshot)}finally{$graphics.Dispose();$bitmap.Dispose()}
    }
    if($MenuIndex -ge 0){
        if($MenuIndex -ge $popup.names.Length){throw 'Menu index out of bounds'}
        $rect=New-Object NativeAccess+Rect
        if(![NativeAccess]::GetMenuItemRect([IntPtr]::Zero,[IntPtr]$popup.menu,$MenuIndex,[ref]$rect)){throw 'Menu item rectangle unavailable'}
        [NativeAccess]::SetCursorPos(($rect.left+$rect.right)/2,($rect.top+$rect.bottom)/2) | Out-Null
        [NativeAccess]::mouse_event(2,0,0,0,[UIntPtr]::Zero)
        [NativeAccess]::mouse_event(4,0,0,0,[UIntPtr]::Zero)
        Start-Sleep -Milliseconds 200
    }
    $popup | ConvertTo-Json -Compress
} finally { [NativeAccess]::SetCursorPos($original.x,$original.y) | Out-Null }
