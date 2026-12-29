# Read and create Unicode shell links through the same native interface Explorer uses.
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

[ComImport, Guid("00021401-0000-0000-C000-000000000046")]
class NativeShellLink {}

[ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown),
 Guid("000214F9-0000-0000-C000-000000000046")]
interface IShellLinkW {
    void GetPath([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int capacity, IntPtr findData, uint flags);
    void GetIDList(out IntPtr list);
    void SetIDList(IntPtr list);
    void GetDescription([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int capacity);
    void SetDescription([MarshalAs(UnmanagedType.LPWStr)] string text);
    void GetWorkingDirectory([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int capacity);
    void SetWorkingDirectory([MarshalAs(UnmanagedType.LPWStr)] string path);
    void GetArguments([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder text, int capacity);
    void SetArguments([MarshalAs(UnmanagedType.LPWStr)] string text);
    void GetHotkey(out short value);
    void SetHotkey(short value);
    void GetShowCmd(out int value);
    void SetShowCmd(int value);
    void GetIconLocation([Out, MarshalAs(UnmanagedType.LPWStr)] StringBuilder path, int capacity, out int index);
    void SetIconLocation([MarshalAs(UnmanagedType.LPWStr)] string path, int index);
    void SetRelativePath([MarshalAs(UnmanagedType.LPWStr)] string path, uint reserved);
    void Resolve(IntPtr window, uint flags);
    void SetPath([MarshalAs(UnmanagedType.LPWStr)] string path);
}

public static class ValidationShortcut {
    public static string[] Read(string path) {
        var instance = new NativeShellLink();
        try {
            ((IPersistFile)instance).Load(path, 0);
            var link = (IShellLinkW)instance;
            var target = new StringBuilder(32768);
            var icon = new StringBuilder(32768);
            var arguments = new StringBuilder(32768);
            int index;
            link.GetPath(target, target.Capacity, IntPtr.Zero, 4);
            link.GetIconLocation(icon, icon.Capacity, out index);
            link.GetArguments(arguments, arguments.Capacity);
            return new[] { target.ToString(), icon.ToString() + "," + index, arguments.ToString() };
        } finally { Marshal.FinalReleaseComObject(instance); }
    }
    public static void Create(string path, string target) {
        var instance = new NativeShellLink();
        try {
            var link = (IShellLinkW)instance;
            link.SetPath(target);
            link.SetIconLocation(target, 0);
            ((IPersistFile)instance).Save(path, true);
        } finally { Marshal.FinalReleaseComObject(instance); }
    }
}
'@
