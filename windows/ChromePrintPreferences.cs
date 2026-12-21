using System;
using System.Diagnostics;
using System.Drawing.Printing;
using System.Globalization;
using System.IO;
using System.Management;
using System.Runtime.InteropServices;
using System.Web.Script.Serialization;

internal sealed class ChromePrintPreferences
{
    internal enum Scaling
    {
        ActualSize,
        PrintableArea,
        Paper,
        Custom
    }

    private sealed class ProfilePreferences
    {
        public Printing printing { get; set; }
    }

    private sealed class Printing
    {
        public StickySettings print_preview_sticky_settings { get; set; }
    }

    private sealed class StickySettings
    {
        public string appState { get; set; }
    }

    private sealed class AppState
    {
        public int version { get; set; }
        public Destination[] recentDestinations { get; set; }
        public MediaSize mediaSize { get; set; }
        public bool? isLandscapeEnabled { get; set; }
        public int? scalingTypePdf { get; set; }
        public string scaling { get; set; }
    }

    private sealed class Destination
    {
        public string id { get; set; }
    }

    private sealed class MediaSize
    {
        public string custom_display_name { get; set; }
        public string vendor_id { get; set; }
        public int width_microns { get; set; }
        public int height_microns { get; set; }
    }

    private readonly AppState state;

    private ChromePrintPreferences(AppState state)
    {
        this.state = state;
    }

    public string Printer { get { return state.recentDestinations[0].id; } }
    public bool Landscape { get { return state.isLandscapeEnabled == true; } }
    public Scaling Scale
    {
        get
        {
            switch (state.scalingTypePdf)
            {
                case 1: return Scaling.PrintableArea;
                case 2: return Scaling.Paper;
                case 3: return Scaling.Custom;
                default: return Scaling.ActualSize;
            }
        }
    }
    public int ScalePercent
    {
        get
        {
            int percent;
            if (Scale == Scaling.Custom && Int32.TryParse(state.scaling, NumberStyles.None, CultureInfo.InvariantCulture, out percent)
                && percent >= 10 && percent <= 200)
                return percent;
            return 100;
        }
    }

    public PaperSize FindPaper(PrinterSettings printer)
    {
        var media = state.mediaSize;
        if (media == null || media.width_microns <= 0 || media.height_microns <= 0
            || media.width_microns > 10000000 || media.height_microns > 10000000) return null;

        PaperSize closest = null;
        int bestDifference = Int32.MaxValue;
        foreach (PaperSize paper in printer.PaperSizes)
        {
            int widthDifference = Math.Abs(paper.Width * 254 - media.width_microns);
            int heightDifference = Math.Abs(paper.Height * 254 - media.height_microns);
            if (widthDifference > 600 || heightDifference > 600) continue;

            if (String.Equals(paper.PaperName, media.custom_display_name, StringComparison.OrdinalIgnoreCase)
                || paper.RawKind.ToString(CultureInfo.InvariantCulture) == media.vendor_id)
                return paper;
            if (widthDifference + heightDifference < bestDifference)
            {
                closest = paper;
                bestDifference = widthDifference + heightDifference;
            }
        }
        return closest;
    }

    public static ChromePrintPreferences Read()
    {
        try
        {
            string directory = GetChromeDataDirectory();
            if (directory == null || !Directory.Exists(directory)) return null;

            string preferences = null;
            foreach (string profile in Directory.EnumerateDirectories(directory))
            {
                string folder = Path.GetFileName(profile);
                if (folder == "System Profile" || folder == "Guest Profile") continue;
                string candidate = Path.Combine(profile, "Preferences");
                if (!File.Exists(candidate)) continue;
                // Native Messaging does not identify a browser profile.
                if (preferences != null) return null;
                preferences = candidate;
            }
            if (preferences == null || new FileInfo(preferences).Length > 16 * 1024 * 1024) return null;

            var json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
            string text;
            using (var file = new FileStream(preferences, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(file))
            {
                text = reader.ReadToEnd();
            }
            var prefs = json.Deserialize<ProfilePreferences>(text);
            string saved = prefs == null || prefs.printing == null || prefs.printing.print_preview_sticky_settings == null
                ? null : prefs.printing.print_preview_sticky_settings.appState;
            if (String.IsNullOrEmpty(saved)) return null;
            var state = json.Deserialize<AppState>(saved);
            if (state == null || state.version != 2 || state.recentDestinations == null
                || state.recentDestinations.Length == 0 || state.recentDestinations[0] == null
                || String.IsNullOrWhiteSpace(state.recentDestinations[0].id))
                return null;
            return new ChromePrintPreferences(state);
        }
        catch (Exception error)
        {
            if (!(error is IOException || error is UnauthorizedAccessException || error is ManagementException
                || error is InvalidOperationException || error is ArgumentException || error is COMException))
                throw;
            return null;
        }
    }

    private static string GetChromeDataDirectory()
    {
        int pid;
        using (var current = Process.GetCurrentProcess()) pid = current.Id;
        for (int depth = 0; depth < 4 && pid > 0; depth++)
        {
            using (var process = new ManagementObject("Win32_Process.Handle='" + pid + "'"))
            {
                process.Get();
                if (String.Equals((string)process["Name"], "chrome.exe", StringComparison.OrdinalIgnoreCase))
                {
                    string customDirectory = GetUserDataFlag((string)process["CommandLine"]);
                    if (!String.IsNullOrEmpty(customDirectory))
                        return Path.IsPathRooted(customDirectory) ? customDirectory : null;
                    return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "Google", "Chrome", "User Data");
                }
                pid = Convert.ToInt32(process["ParentProcessId"], CultureInfo.InvariantCulture);
            }
        }
        return null;
    }

    private static string GetUserDataFlag(string commandLine)
    {
        if (String.IsNullOrEmpty(commandLine)) return null;
        int count;
        IntPtr args = CommandLineToArgvW(commandLine, out count);
        if (args == IntPtr.Zero) return null;
        try
        {
            const string Flag = "--user-data-dir";
            for (int index = 1; index < count; index++)
            {
                string arg = Marshal.PtrToStringUni(Marshal.ReadIntPtr(args, index * IntPtr.Size));
                if (arg.StartsWith(Flag + "=", StringComparison.Ordinal))
                    return arg.Substring(Flag.Length + 1);
                if (arg == Flag && index + 1 < count)
                    return Marshal.PtrToStringUni(Marshal.ReadIntPtr(args, (index + 1) * IntPtr.Size));
            }
            return null;
        }
        finally
        {
            LocalFree(args);
        }
    }

    [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr CommandLineToArgvW(string commandLine, out int argumentCount);

    [DllImport("kernel32.dll")]
    private static extern IntPtr LocalFree(IntPtr memory);
}
