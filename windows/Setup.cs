using System;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

[assembly: AssemblyTitle("Ozon и WB — печать этикеток")]
[assembly: AssemblyFileVersion("1.6.7.0")]

internal static class Setup
{
    private const string HostName = "ru.ozon_label_autoprint.host";
    private const string RegistryPath = @"Software\Google\Chrome\NativeMessagingHosts\" + HostName;
    private static readonly Encoding Utf8 = new UTF8Encoding(false);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly string InstallDirectory = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "OzonLabelAutoPrint");

    [STAThread]
    private static int Main(string[] args)
    {
        bool quiet = Array.IndexOf(args, "--quiet") >= 0;
        try
        {
            if (Array.IndexOf(args, "--uninstall") >= 0)
            {
                Uninstall();
                if (!quiet) MessageBox.Show("Служба печати удалена.", "Печать этикеток Ozon и WB");
                return 0;
            }

            string extension = Install(GetOption(args, "--printer"), GetOption(args, "--paper"));
            if (!quiet)
            {
                MessageBox.Show(
                    "Служба печати установлена для текущего пользователя Windows.\n\n" +
                    "Если расширение уже установлено, обновите его на странице chrome://extensions.\n\n" +
                    "При первой установке включите «Режим разработчика», нажмите «Загрузить распакованное расширение» и выберите папку:\n" +
                    extension, "Печать этикеток Ozon и WB", MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
            return 0;
        }
        catch (Exception error)
        {
            if (!quiet)
                MessageBox.Show(error.Message, "Ошибка установки печати Ozon и WB", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
    }

    private static string Install(string printer, string paper)
    {
        string extension = Path.Combine(InstallDirectory, "extension");
        Directory.CreateDirectory(extension);
        var assembly = Assembly.GetExecutingAssembly();
        using (var source = assembly.GetManifestResourceStream("extension.zip"))
        using (var archive = new ZipArchive(source, ZipArchiveMode.Read))
        {
            foreach (var entry in archive.Entries)
            {
                if (String.IsNullOrEmpty(entry.Name)) continue;
                string destination = Path.GetFullPath(Path.Combine(extension, entry.FullName));
                if (!destination.StartsWith(extension + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase))
                    throw new InvalidDataException("Путь к файлу расширения выходит за папку установки.");
                Directory.CreateDirectory(Path.GetDirectoryName(destination));
                using (var file = entry.Open()) ReplaceFile(destination, file);
            }
        }

        string extensionId = ReadExtensionId(Path.Combine(extension, "manifest.json"));
        string executable = Path.Combine(InstallDirectory, "PrintHost.exe");
        using (var source = assembly.GetManifestResourceStream("PrintHost.exe")) ReplaceFile(executable, source);

        string configPath = Path.Combine(InstallDirectory, "printer.json");
        if (printer != null || paper != null || !File.Exists(configPath))
        {
            var old = File.Exists(configPath) ? Json.Deserialize<Config>(File.ReadAllText(configPath, Utf8)) : null;
            WriteJson(configPath, new Config {
                printer = printer ?? (old == null ? null : old.printer),
                paper = paper ?? (old == null ? null : old.paper) ?? "58x40"
            });
        }

        string manifest = Path.Combine(InstallDirectory, "host.json");
        WriteJson(manifest, new {
            name = HostName,
            description = "Print Ozon and WB FBS labels on Windows",
            path = executable,
            type = "stdio",
            allowed_origins = new[] { "chrome-extension://" + extensionId + "/" }
        });
        using (var key = Registry.CurrentUser.CreateSubKey(RegistryPath)) key.SetValue("", manifest);
        return extension;
    }

    private static string ReadExtensionId(string manifest)
    {
        var metadata = Json.Deserialize<ExtensionManifest>(File.ReadAllText(manifest, Utf8));
        using (var sha = SHA256.Create())
        {
            byte[] fingerprint = sha.ComputeHash(Convert.FromBase64String(metadata.key));
            var id = new StringBuilder(32);
            for (int index = 0; index < 16; index++)
            {
                id.Append((char)('a' + (fingerprint[index] >> 4)));
                id.Append((char)('a' + (fingerprint[index] & 15)));
            }
            return id.ToString();
        }
    }

    private static void WriteJson(string path, object value)
    {
        using (var source = new MemoryStream(Utf8.GetBytes(Json.Serialize(value)))) ReplaceFile(path, source);
    }

    private static void ReplaceFile(string path, Stream source)
    {
        string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var file = File.Create(temporary)) source.CopyTo(file);
            if (File.Exists(path)) File.Replace(temporary, path, null);
            else File.Move(temporary, path);
        }
        finally
        {
            File.Delete(temporary);
        }
    }

    private static void Uninstall()
    {
        bool registeredHere;
        using (var key = Registry.CurrentUser.OpenSubKey(RegistryPath))
        {
            registeredHere = key != null && String.Equals(key.GetValue("") as string,
                Path.Combine(InstallDirectory, "host.json"), StringComparison.OrdinalIgnoreCase);
        }
        if (registeredHere) Registry.CurrentUser.DeleteSubKey(RegistryPath, false);
        foreach (string file in new[] { "host.json", "printer.json", "PrintHost.exe", "wb-api.dat" })
            File.Delete(Path.Combine(InstallDirectory, file));
    }

    private static string GetOption(string[] args, string name)
    {
        int index = Array.IndexOf(args, name);
        if (index < 0) return null;
        if (index + 1 >= args.Length || String.IsNullOrWhiteSpace(args[index + 1]))
            throw new ArgumentException("Укажите значение для " + name);
        return args[index + 1];
    }

    private sealed class Config
    {
        public string printer { get; set; }
        public string paper { get; set; }
    }

    private sealed class ExtensionManifest
    {
        public string key { get; set; }
    }
}
