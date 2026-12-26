// One parser for ownership and read-only process discovery. Do not interpret quoted option text.
export const WINDOWS_ARGV = String.raw`
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class LaunchArgs {
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  private static extern IntPtr CommandLineToArgvW(string command, out int count);
  [DllImport("kernel32.dll")] private static extern IntPtr LocalFree(IntPtr memory);
  public static string[] Read(string command) {
    int count;
    var memory = CommandLineToArgvW(command, out count);
    if (memory == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    try {
      var args = new string[count];
      for (int i = 0; i < count; ++i)
        args[i] = Marshal.PtrToStringUni(Marshal.ReadIntPtr(memory, i * IntPtr.Size));
      return args;
    } finally { LocalFree(memory); }
  }
}
'@
`;
