using System;
using System.Collections.Generic;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Printing;
using System.Diagnostics;
using System.IO;
using System.Management;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using Windows.Data.Pdf;
using Windows.Foundation;
using Windows.Storage;
using Windows.Storage.Streams;

internal static class PrintHost
{
    private const int MaxMessageBytes = 16 * 1024;
    private const long MaxPdfBytes = 20 * 1024 * 1024;
    private const uint MaxPages = 20;
    private const double WidthMm = 58;
    private const double HeightMm = 40;
    private const double MmPerInch = 25.4;
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer();
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);

    private sealed class Request
    {
        public string command { get; set; }
        public string filename { get; set; }
        public string printer { get; set; }
    }

    private sealed class Settings
    {
        public string printer { get; set; }
        public string paper { get; set; }
    }

    private sealed class Queue
    {
        public string name { get; set; }
        public bool available { get; set; }
    }

    private sealed class Label : IDisposable
    {
        public Bitmap Image;
        public float Width;
        public float Height;

        public void Dispose()
        {
            Image.Dispose();
        }
    }

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "--verify-pdf")
        {
            return VerifyPdf(args[1]);
        }

        try
        {
            using (var input = new BinaryReader(Console.OpenStandardInput()))
            using (var output = new BinaryWriter(Console.OpenStandardOutput()))
            {
                var header = input.ReadBytes(sizeof(int));
                if (header.Length == 0) return 0;
                if (header.Length != sizeof(int)) return 1;
                int length = BitConverter.ToInt32(header, 0);
                if (length <= 0 || length > MaxMessageBytes) return 1;
                var body = input.ReadBytes(length);
                if (body.Length != length) return 1;

                object response;
                try
                {
                    response = Handle(Json.Deserialize<Request>(Utf8.GetString(body)));
                }
                catch (InvalidDataException error)
                {
                    response = new { ok = false, error = error.Message };
                }
                catch (InvalidPrinterException)
                {
                    response = new { ok = false, error = "Принтер недоступен. Проверьте очередь печати Windows." };
                }
                catch (FileNotFoundException)
                {
                    response = new { ok = false, error = "Файл не найден. Проверьте папку загрузок и установку службы печати." };
                }
                catch (Exception error)
                {
                    Console.Error.WriteLine(error.GetType().Name);
                    response = new { ok = false, error = "Windows не смогла прочитать PDF или отправить его в очередь печати." };
                }

                var responseBytes = Utf8.GetBytes(Json.Serialize(response));
                output.Write(responseBytes.Length);
                output.Write(responseBytes);
            }
            return 0;
        }
        catch (IOException)
        {
            return 1;
        }
    }

    private static object Handle(Request request)
    {
        if (request == null)
            throw new InvalidDataException("Неизвестная команда службы печати.");

        bool configured = request.command == "print-settings" || request.command == "print-configured";
        bool status = request.command == "print-settings" || request.command == "printers" || request.command == "status";
        if (!status && request.command != "print-configured" && request.command != "print-selected" && request.command != "print")
            throw new InvalidDataException("Неизвестная команда службы печати.");

        string settingsPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "printer.json");
        var settings = Json.Deserialize<Settings>(File.ReadAllText(settingsPath, Utf8)) ?? new Settings();
        var queues = GetPrinters();

        using (var job = new PrintDocument())
        {
            string requested = request.printer;
            bool manual = !String.IsNullOrWhiteSpace(requested);
            var chrome = configured && !manual ? ChromePrintPreferences.Read() : null;
            if (chrome != null) requested = chrome.Printer;
            if (String.IsNullOrWhiteSpace(requested)) requested = settings.printer;
            if (String.IsNullOrWhiteSpace(requested)) requested = job.PrinterSettings.PrinterName;
            var selected = queues.Find(queue => String.Equals(queue.name, requested, StringComparison.OrdinalIgnoreCase));
            string selectionError = null;
            PaperSize paper = null;
            bool labelStock = false;
            bool chromePaper = false;
            var scale = ChromePrintPreferences.Scaling.ActualSize;
            if (selected == null)
            {
                selectionError = chrome == null
                    ? "Выберите установленный принтер."
                    : "Chrome сохранил «" + chrome.Printer + "». Для автопечати выберите установленный принтер.";
            }
            else if (!selected.available)
            {
                selectionError = "Для принтеров, сохраняющих в файл, используйте режим Chrome.";
            }
            else
            {
                job.PrinterSettings.PrinterName = selected.name;
                if (!job.PrinterSettings.IsValid)
                {
                    selectionError = "Принтер «" + selected.name + "» недоступен.";
                }
                else
                {
                    paper = chrome == null ? null : chrome.FindPaper(job.PrinterSettings);
                    chromePaper = paper != null;
                    if (chromePaper)
                    {
                        labelStock = IsLabelPaper(paper);
                        scale = chrome.Scale;
                        job.DefaultPageSettings.PaperSize = paper;
                        job.DefaultPageSettings.Landscape = !labelStock && chrome.Landscape;
                    }
                    else
                    {
                        paper = FindLabelPaper(job.PrinterSettings, settings.paper);
                        labelStock = paper != null;
                        if (labelStock)
                        {
                            job.DefaultPageSettings.PaperSize = paper;
                            job.DefaultPageSettings.Landscape = false;
                        }
                        else
                        {
                            paper = job.DefaultPageSettings.PaperSize;
                        }
                    }
                    if (!labelStock && scale == ChromePrintPreferences.Scaling.ActualSize)
                    {
                        paper = job.DefaultPageSettings.PaperSize;
                        var area = job.DefaultPageSettings.PrintableArea;
                        if (area.Width < WidthMm * 100 / MmPerInch || area.Height < HeightMm * 100 / MmPerInch)
                            selectionError = "Выберите в драйвере формат, на котором помещается этикетка 58 × 40 мм.";
                    }
                }
            }

            if (status)
            {
                return new {
                    ok = true,
                    printer = selectionError == null ? selected.name : null,
                    printers = queues,
                    requestedPrinter = manual ? request.printer : null,
                    paper = paper == null ? null : paper.PaperName,
                    labelStock,
                    source = manual ? "manual" : chrome == null ? "windows" : "chrome",
                    chromePaper,
                    scaling = scale.ToString(),
                    scalePercent = chromePaper ? chrome.ScalePercent : 100,
                    selectionError
                };
            }

            if (selectionError != null) throw new InvalidDataException(selectionError);
            job.DefaultPageSettings.Margins = new Margins(0, 0, 0, 0);
            job.PrinterSettings.Copies = 1;
            if (job.PrinterSettings.CanDuplex) job.PrinterSettings.Duplex = Duplex.Simplex;
            job.DocumentName = "Ozon - 58x40";
            job.PrintController = new StandardPrintController();

            var resolution = job.DefaultPageSettings.PrinterResolution;
            int dpiX = resolution.X > 0 ? resolution.X : 300;
            int dpiY = resolution.Y > 0 ? resolution.Y : 300;
            var labels = ReadPdf(request.filename, Math.Min(600, dpiX), Math.Min(600, dpiY));
            try
            {
                Print(job, labels, labelStock, scale, chromePaper ? chrome.ScalePercent : 100);
            }
            finally
            {
                foreach (var label in labels) label.Dispose();
            }
            return new { ok = true, printer = selected.name };
        }
    }

    private static List<Queue> GetPrinters()
    {
        var queues = new List<Queue>();
        try
        {
            using (var search = new ManagementObjectSearcher("SELECT Name, DriverName, PortName FROM Win32_Printer"))
            using (var results = search.Get())
            {
                foreach (ManagementObject printer in results)
                using (printer)
                {
                    string name = (string)printer["Name"];
                    string driver = (string)printer["DriverName"];
                    string port = (string)printer["PortName"] ?? "";
                    bool savesToFile = String.Equals(driver, "Microsoft Print To PDF", StringComparison.OrdinalIgnoreCase)
                        || String.Equals(driver, "Microsoft XPS Document Writer", StringComparison.OrdinalIgnoreCase)
                        || port.Equals("PORTPROMPT:", StringComparison.OrdinalIgnoreCase)
                        || port.Equals("FILE:", StringComparison.OrdinalIgnoreCase)
                        || port.Equals("NUL:", StringComparison.OrdinalIgnoreCase)
                        || port.Equals("SHRFAX:", StringComparison.OrdinalIgnoreCase);
                    if (!String.IsNullOrWhiteSpace(name))
                        queues.Add(new Queue { name = name, available = !savesToFile });
                }
            }
        }
        catch (ManagementException)
        {
            throw new InvalidDataException("Windows не вернула список принтеров. Проверьте раздел «Принтеры и сканеры».");
        }
        queues.Sort((left, right) => StringComparer.CurrentCultureIgnoreCase.Compare(left.name, right.name));
        return queues;
    }

    private static PaperSize FindLabelPaper(PrinterSettings printer, string name)
    {
        PaperSize defaultPaper = printer.DefaultPageSettings.PaperSize;
        PaperSize match = null;
        foreach (PaperSize paper in printer.PaperSizes)
        {
            if (IsLabelPaper(paper))
            {
                if (String.Equals(paper.PaperName, name, StringComparison.OrdinalIgnoreCase)) return paper;
                if (match == null || paper.RawKind == defaultPaper.RawKind) match = paper;
            }
        }
        return match;
    }

    private static bool IsLabelPaper(PaperSize paper)
    {
        return Math.Abs(paper.Width * MmPerInch / 100 - WidthMm) <= 4
            && Math.Abs(paper.Height * MmPerInch / 100 - HeightMm) <= 1;
    }

    private static List<Label> ReadPdf(string filename, int dpiX, int dpiY)
    {
        if (String.IsNullOrWhiteSpace(filename) || filename.Length < 4
            || !Char.IsLetter(filename[0]) || filename[1] != ':' || filename[2] != '\\')
        {
            throw new InvalidDataException("Chrome не передал путь к локальному PDF.");
        }

        using (var file = File.OpenRead(filename))
        {
            var header = new byte[5];
            if (file.Length > MaxPdfBytes || file.Read(header, 0, header.Length) != header.Length
                || Encoding.ASCII.GetString(header) != "%PDF-")
            {
                throw new InvalidDataException("Загрузка не похожа на PDF этикетки Ozon.");
            }
        }

        var storage = GetResult(StorageFile.GetFileFromPathAsync(filename));
        var pdf = GetResult(PdfDocument.LoadFromFileAsync(storage));
        if (pdf.PageCount == 0 || pdf.PageCount > MaxPages)
            throw new InvalidDataException("В PDF должно быть от 1 до 20 страниц этикеток.");

        var labels = new List<Label>();
        try
        {
            for (uint index = 0; index < pdf.PageCount; index++)
            {
                using (var page = pdf.GetPage(index))
                {
                    labels.Add(RenderLabel(page, dpiX, dpiY));
                }
            }
            return labels;
        }
        catch
        {
            foreach (var label in labels) label.Dispose();
            throw;
        }
    }

    private static Label RenderLabel(PdfPage page, int dpiX, int dpiY)
    {
        double widthIn = page.Size.Width / 96.0;
        double heightIn = page.Size.Height / 96.0;
        bool rotate = heightIn > widthIn;
        double labelWidth = rotate ? heightIn : widthIn;
        double labelHeight = rotate ? widthIn : heightIn;
        if (Math.Abs(labelWidth * MmPerInch - WidthMm) > 0.8
            || Math.Abs(labelHeight * MmPerInch - HeightMm) > 0.8)
        {
            throw new InvalidDataException("PDF не напечатан. Размер страницы отличается от 58 × 40 мм.");
        }

        var options = new PdfPageRenderOptions
        {
            DestinationWidth = (uint)Math.Round(widthIn * (rotate ? dpiY : dpiX)),
            DestinationHeight = (uint)Math.Round(heightIn * (rotate ? dpiX : dpiY)),
            IsIgnoringHighContrast = true
        };
        using (var buffer = new InMemoryRandomAccessStream())
        {
            var render = page.RenderToStreamAsync(buffer, options);
            WaitFor(render);
            render.GetResults();
            using (var reader = new DataReader(buffer.GetInputStreamAt(0)))
            {
                var bytes = new byte[GetResult(reader.LoadAsync((uint)buffer.Size))];
                reader.ReadBytes(bytes);
                using (var stream = new MemoryStream(bytes, false))
                using (var decoded = new Bitmap(stream))
                {
                    var image = new Bitmap(decoded);
                    if (rotate) image.RotateFlip(RotateFlipType.Rotate90FlipNone);
                    return new Label { Image = image, Width = (float)(labelWidth * 100), Height = (float)(labelHeight * 100) };
                }
            }
        }
    }

    private static T GetResult<T>(IAsyncOperation<T> operation)
    {
        WaitFor(operation);
        return operation.GetResults();
    }

    private static void WaitFor(IAsyncInfo operation)
    {
        var elapsed = Stopwatch.StartNew();
        while (operation.Status == AsyncStatus.Started)
        {
            if (elapsed.ElapsedMilliseconds > 10000)
            {
                operation.Cancel();
                throw new InvalidDataException("Служба Windows не успела обработать PDF.");
            }
            Thread.Sleep(10);
        }
    }

    private static void Print(PrintDocument job, List<Label> labels, bool labelStock,
        ChromePrintPreferences.Scaling scale, int scalePercent)
    {
        int index = 0;
        job.PrintPage += (sender, page) =>
        {
            var label = labels[index++];
            // Graphics is in hundredths of an inch, relative to the printable area.
            RectangleF bounds = page.PageBounds;
            bool fit = scale == ChromePrintPreferences.Scaling.PrintableArea || scale == ChromePrintPreferences.Scaling.Paper;
            if (scale == ChromePrintPreferences.Scaling.PrintableArea) bounds = page.PageSettings.PrintableArea;
            float factor = fit ? Math.Min(bounds.Width / label.Width, bounds.Height / label.Height) : scalePercent / 100f;
            float width = label.Width * factor;
            float height = label.Height * factor;
            bool center = labelStock || fit;
            float left = center ? bounds.Left + (bounds.Width - width) / 2 - page.PageSettings.HardMarginX : 0;
            float top = center ? bounds.Top + (bounds.Height - height) / 2 - page.PageSettings.HardMarginY : 0;
            page.Graphics.InterpolationMode = InterpolationMode.NearestNeighbor;
            page.Graphics.PixelOffsetMode = PixelOffsetMode.Half;
            page.Graphics.DrawImage(label.Image, new RectangleF(left, top, width, height),
                new RectangleF(0, 0, label.Image.Width, label.Image.Height), GraphicsUnit.Pixel);
            page.HasMorePages = index < labels.Count;
        };
        job.Print();
    }

    private static int VerifyPdf(string filename)
    {
        try
        {
            var labels = ReadPdf(Path.GetFullPath(filename), 203, 203);
            foreach (var label in labels)
            {
                using (label)
                {
                    Console.WriteLine("{0} x {1} mm, {2} x {3} px",
                        Math.Round(label.Width * MmPerInch / 100, 2),
                        Math.Round(label.Height * MmPerInch / 100, 2),
                        label.Image.Width, label.Image.Height);
                }
            }
            return 0;
        }
        catch (Exception error)
        {
            Console.Error.WriteLine(error);
            return 1;
        }
    }
}
