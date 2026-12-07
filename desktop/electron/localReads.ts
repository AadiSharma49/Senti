/**
 * Parsing for the two local OS reads the voice fast-path answers from.
 *
 * Kept out of main.ts and pure on purpose: the interesting cases are all about
 * hostile-ish output — empty stdout, a warning line printed before the value,
 * a battery that reports nothing, an out-of-range percentage — and those need
 * tests rather than a `parseInt` someone hopes is fine. The scripts live here
 * too, so the exact bytes main runs can be exercised directly.
 */

/**
 * Battery percentage + charging state, or null when this machine has none.
 * Get-WmiObject rather than CIM: same value, roughly 300ms less per call.
 */
export const BATTERY_PS = `
$b = Get-WmiObject -Class Win32_Battery -ErrorAction SilentlyContinue | Select-Object -First 1
if ($null -eq $b -or $null -eq $b.EstimatedChargeRemaining) { Write-Output 'none'; exit }
$charging = @(2,6,7,8,9) -contains [int]$b.BatteryStatus
$c = 0
if ($charging) { $c = 1 }
Write-Output ('{0},{1}' -f [int]$b.EstimatedChargeRemaining, $c)
`

/**
 * Master output volume, 0-100, straight from Core Audio.
 *
 * Typed COM interop rather than raw vtable poking: the CLR does the thunks, so
 * there is no hand-rolled delegate to get subtly wrong. The C# is C#5-only on
 * purpose — Windows PowerShell 5.1's Add-Type will not compile anything newer.
 */
export const VOLUME_LEVEL_PS = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

[ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
public class SentinelMMDeviceEnumerator { }

[ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface SentinelIMMDeviceEnumerator {
  [PreserveSig] int EnumAudioEndpoints(int dataFlow, uint stateMask, out IntPtr devices);
  [PreserveSig] int GetDefaultAudioEndpoint(int dataFlow, int role, out IntPtr device);
  [PreserveSig] int GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IntPtr device);
  [PreserveSig] int RegisterEndpointNotificationCallback(IntPtr client);
  [PreserveSig] int UnregisterEndpointNotificationCallback(IntPtr client);
}

[ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface SentinelIMMDevice {
  [PreserveSig] int Activate(ref Guid iid, uint clsCtx, IntPtr props, out IntPtr iface);
  [PreserveSig] int OpenPropertyStore(uint stgmAccess, out IntPtr props);
  [PreserveSig] int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
  [PreserveSig] int GetState(out uint state);
}

[ComImport, Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface SentinelIAudioEndpointVolume {
  [PreserveSig] int RegisterControlChangeNotify(IntPtr notify);
  [PreserveSig] int UnregisterControlChangeNotify(IntPtr notify);
  [PreserveSig] int GetChannelCount(out uint count);
  [PreserveSig] int SetMasterVolumeLevel(float level, IntPtr ctx);
  [PreserveSig] int SetMasterVolumeLevelScalar(float level, IntPtr ctx);
  [PreserveSig] int GetMasterVolumeLevel(out float level);
  [PreserveSig] int GetMasterVolumeLevelScalar(out float level);
}

public static class SentinelVolumeRead {
  public static string Read() {
    try {
      SentinelIMMDeviceEnumerator enumerator = (SentinelIMMDeviceEnumerator)new SentinelMMDeviceEnumerator();
      IntPtr device;
      int rc = enumerator.GetDefaultAudioEndpoint(0, 1, out device);
      if (rc != 0 || device == IntPtr.Zero) return "err";
      try {
        SentinelIMMDevice dev = (SentinelIMMDevice)Marshal.GetObjectForIUnknown(device);
        Guid iid = typeof(SentinelIAudioEndpointVolume).GUID;
        IntPtr volPtr;
        rc = dev.Activate(ref iid, 23, IntPtr.Zero, out volPtr);
        if (rc != 0 || volPtr == IntPtr.Zero) return "err";
        try {
          SentinelIAudioEndpointVolume vol = (SentinelIAudioEndpointVolume)Marshal.GetObjectForIUnknown(volPtr);
          float level;
          rc = vol.GetMasterVolumeLevelScalar(out level);
          if (rc != 0) return "err";
          return ((int)Math.Round(level * 100.0)).ToString();
        } finally {
          Marshal.Release(volPtr);
        }
      } finally {
        Marshal.Release(device);
      }
    } catch {
      return "err";
    }
  }
}
"@
Write-Output ([SentinelVolumeRead]::Read())
`

/** `"<percent>,<charging 0|1>"` from the battery script, or null when unreadable. */
export function parseBatteryOutput(stdout: string): { percent: number; charging: boolean } | null {
  const line = String(stdout ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .at(-1)
  if (!line || line === 'none') return null

  const [percentRaw, chargingRaw] = line.split(',')
  const percent = Number.parseInt(percentRaw ?? '', 10)
  if (!Number.isFinite(percent) || percent < 0 || percent > 100) return null
  return { percent, charging: chargingRaw === '1' }
}

/**
 * Master volume percentage from the Core Audio script.
 *
 * Add-Type can print compile warnings before the number, so the value is the
 * last line that parses cleanly — anything else (an "err" from the script, a
 * failure banner) reads as "couldn't tell", and the caller falls through to
 * the model instead of announcing a made-up level.
 */
export function parseVolumeOutput(stdout: string): number | null {
  const lines = String(stdout ?? '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!/^\d{1,3}$/.test(lines[i])) continue
    const level = Number.parseInt(lines[i], 10)
    if (level >= 0 && level <= 100) return level
  }
  return null
}