using System;
using System.Collections.Generic;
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

    private sealed class LocalState
    {
        public ProfileIndex profile { get; set; }
    }

    private sealed class ProfileIndex
    {
        public string last_used { get; set; }
        public Dictionary<string, ProfileInfo> info_cache { get; set; }
    }

    private sealed class ProfileInfo
    {
        public string name { get; set; }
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
        public bool? isColorEnabled { get; set; }
        public bool? isDuplexEnabled { get; set; }
        public bool? isDuplexShortEdge { get; set; }
        public Dpi dpi { get; set; }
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
        public string display_name { get; set; }
        public string vendor_id { get; set; }
        public int width_microns { get; set; }
        public int height_microns { get; set; }
    }

    private sealed class Dpi
    {
        public int horizontal_dpi { get; set; }
        public int vertical_dpi { get; set; }
    }

    private readonly AppState state;

    private ChromePrintPreferences(string profileId, string profileName, AppState state)
    {
        ProfileId = profileId;
        ProfileName = profileName;
        this.state = state;
    }

    public string ProfileId { get; private set; }
    public string ProfileName { get; private set; }
    public string Printer { get { return state.recentDestinations[0].id; } }
    public bool HasPaper
    {
        get
        {
            var media = state.mediaSize;
            return media != null && media.width_microns > 0 && media.height_microns > 0
                && media.width_microns <= 10000000 && media.height_microns <= 10000000;
        }
    }
    public string Paper
    {
        get
        {
            if (!HasPaper) return null;
            var media = state.mediaSize;
            if (!String.IsNullOrWhiteSpace(media.custom_display_name)) return media.custom_display_name;
            if (!String.IsNullOrWhiteSpace(media.display_name)) return media.display_name;
            return String.Format("{0:0.#} × {1:0.#} мм", media.width_microns / 1000d, media.height_microns / 1000d);
        }
    }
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
        if (!HasPaper) return null;
        var media = state.mediaSize;

        PaperSize closest = null;
        int bestDifference = Int32.MaxValue;
        foreach (PaperSize paper in printer.PaperSizes)
        {
            int widthDifference = Math.Abs(paper.Width * 254 - media.width_microns);
            int heightDifference = Math.Abs(paper.Height * 254 - media.height_microns);
            if (widthDifference > 600 || heightDifference > 600) continue;

            if (String.Equals(paper.PaperName, media.custom_display_name, StringComparison.OrdinalIgnoreCase)
                || String.Equals(paper.PaperName, media.display_name, StringComparison.OrdinalIgnoreCase)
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

    public void ApplyPrinterOptions(PrintDocument job, bool labelStock)
    {
        if (state.isLandscapeEnabled.HasValue) job.DefaultPageSettings.Landscape = state.isLandscapeEnabled.Value;
        else if (labelStock) job.DefaultPageSettings.Landscape = false;
        if (state.isColorEnabled.HasValue && job.PrinterSettings.SupportsColor)
            job.DefaultPageSettings.Color = state.isColorEnabled.Value;
        if (job.PrinterSettings.CanDuplex)
        {
            job.PrinterSettings.Duplex = state.isDuplexEnabled != true ? Duplex.Simplex
                : state.isDuplexShortEdge == true ? Duplex.Horizontal : Duplex.Vertical;
        }
        if (state.dpi == null || state.dpi.horizontal_dpi <= 0 || state.dpi.vertical_dpi <= 0) return;
        foreach (PrinterResolution resolution in job.PrinterSettings.PrinterResolutions)
        {
            if (resolution.X != state.dpi.horizontal_dpi || resolution.Y != state.dpi.vertical_dpi) continue;
            job.DefaultPageSettings.PrinterResolution = resolution;
            return;
        }
    }

    public static ChromePrintPreferences Read(string selectedProfile, bool listProfiles, out List<ChromePrintPreferences> profiles)
    {
        profiles = new List<ChromePrintPreferences>();
        try
        {
            string directory = GetChromeDataDirectory();
            if (directory == null || !Directory.Exists(directory)) return null;

            var json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };
            var localState = listProfiles || String.IsNullOrEmpty(selectedProfile)
                ? ReadJson<LocalState>(Path.Combine(directory, "Local State"), json) : null;
            var index = localState == null ? null : localState.profile;
            string activeProfile = index == null || String.IsNullOrWhiteSpace(index.last_used) ? "Default" : index.last_used;
            if (String.IsNullOrEmpty(selectedProfile)) selectedProfile = activeProfile;
            ChromePrintPreferences current = null;
            foreach (string folder in Directory.EnumerateDirectories(directory))
            {
                string id = Path.GetFileName(folder);
                if (id == "Guest Profile" || id == "System Profile") continue;
                bool selected = String.Equals(id, selectedProfile, StringComparison.OrdinalIgnoreCase);
                if (!selected && !listProfiles) continue;
                ProfileInfo info;
                string name = index != null && index.info_cache != null && index.info_cache.TryGetValue(id, out info)
                    && info != null && !String.IsNullOrWhiteSpace(info.name) ? info.name : id;
                var settings = ReadProfile(id, name, folder, json);
                if (!listProfiles) return settings;
                if (settings == null) continue;
                profiles.Add(settings);
                if (selected) current = settings;
            }
            profiles.Sort((a, b) => StringComparer.CurrentCultureIgnoreCase.Compare(a.ProfileName, b.ProfileName));
            return current;
        }
        catch (Exception error)
        {
            if (!(error is IOException || error is UnauthorizedAccessException || error is ManagementException
                || error is COMException)) throw;
            return null;
        }
    }

    private static ChromePrintPreferences ReadProfile(string id, string name, string folder, JavaScriptSerializer json)
    {
        try
        {
            var prefs = ReadJson<ProfilePreferences>(Path.Combine(folder, "Preferences"), json);
            var sticky = prefs == null || prefs.printing == null ? null : prefs.printing.print_preview_sticky_settings;
            if (sticky == null || String.IsNullOrEmpty(sticky.appState)) return null;
            var state = json.Deserialize<AppState>(sticky.appState);
            if (state == null || state.version != 2 || state.recentDestinations == null
                || state.recentDestinations.Length == 0 || state.recentDestinations[0] == null
                || String.IsNullOrWhiteSpace(state.recentDestinations[0].id))
                return null;
            return new ChromePrintPreferences(id, name, state);
        }
        catch (Exception error)
        {
            if (!(error is InvalidOperationException || error is ArgumentException)) throw;
            return null;
        }
    }

    private static T ReadJson<T>(string path, JavaScriptSerializer json) where T : class
    {
        try
        {
            if (!File.Exists(path) || new FileInfo(path).Length > json.MaxJsonLength) return null;
            using (var file = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            using (var reader = new StreamReader(file))
                return json.Deserialize<T>(reader.ReadToEnd());
        }
        catch (Exception error)
        {
            if (!(error is IOException || error is UnauthorizedAccessException || error is InvalidOperationException
                || error is ArgumentException)) throw;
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
