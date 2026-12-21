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
    private const int MaxMessageBytes = 3 * 1024 * 1024;
    private const int MaxInMemoryPdfBytes = 2 * 1024 * 1024;
    private const long MaxPdfBytes = 20 * 1024 * 1024;
    private const uint MaxPages = 20;
    private const double WidthMm = 58;
    private const double HeightMm = 40;
    private const double MmPerInch = 25.4;
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = MaxMessageBytes };
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);

    private sealed class Request
    {
        public string command { get; set; }
        public string filename { get; set; }
        public string pdf { get; set; }
        public string orderId { get; set; }
        public string stickerSize { get; set; }
        public bool automaticStickerSize { get; set; }
        public bool saveWbLabel { get; set; }
        public string printer { get; set; }
        public string chromeProfile { get; set; }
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

        if (request.command == "wb-token-status") return new { ok = true, available = WbApi.HasToken() };
        if (request.command == "wb-token-settings")
        {
            WbApi.ShowTokenSettings();
            return new { ok = true, available = WbApi.HasToken() };
        }

        const string chromeProfileSuffix = "-chrome-profile";
        if (request.command != null && request.command.EndsWith(chromeProfileSuffix, StringComparison.Ordinal))
        {
            if (String.IsNullOrEmpty(request.chromeProfile) || !String.IsNullOrWhiteSpace(request.printer))
                throw new InvalidDataException("Выберите набор печати Chrome.");
            request.command = request.command.Substring(0, request.command.Length - chromeProfileSuffix.Length);
        }

        bool wbOrder = request.command == "print-wb-order";
        bool wbPreview = request.command == "print-wb-pdf";
        bool wb = wbOrder || wbPreview;
        bool ozonPdf = request.command == "print-ozon-pdf";
        bool configured = wb || ozonPdf || request.command == "print-settings" || request.command == "print-configured";
        bool status = request.command == "print-settings" || request.command == "printers" || request.command == "status";
        if (!status && !configured && request.command != "print-selected" && request.command != "print")
            throw new InvalidDataException("Неизвестная команда службы печати.");

        string settingsPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "printer.json");
        var settings = Json.Deserialize<Settings>(File.ReadAllText(settingsPath, Utf8)) ?? new Settings();
        var queues = GetPrinters();

        using (var job = new PrintDocument())
        {
            string requested = request.printer;
            bool manual = !String.IsNullOrWhiteSpace(requested);
            var profiles = new List<ChromePrintPreferences>();
            var chrome = configured && (!manual || status)
                ? ChromePrintPreferences.Read(request.chromeProfile, status, out profiles) : null;
            if (manual) chrome = null;
            if (chrome != null) requested = chrome.Printer;
            if (String.IsNullOrWhiteSpace(requested)) requested = settings.printer;
            if (String.IsNullOrWhiteSpace(requested)) requested = job.PrinterSettings.PrinterName;
            var selected = queues.Find(queue => String.Equals(queue.name, requested, StringComparison.OrdinalIgnoreCase));
            string selectionError = null;
            PaperSize paper = null;
            bool labelStock = false;
            var scale = ChromePrintPreferences.Scaling.ActualSize;
            int scalePercent = 100;
            if (configured && !manual && chrome == null && !String.IsNullOrEmpty(request.chromeProfile))
            {
                selectionError = "Выбранный набор печати Chrome недоступен. Выберите другой набор в расширении.";
            }
            else if (selected == null)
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
                    if (job.PrinterSettings.CanDuplex) job.PrinterSettings.Duplex = Duplex.Simplex;
                    if (chrome != null)
                    {
                        paper = chrome.FindPaper(job.PrinterSettings);
                        if (paper != null) job.DefaultPageSettings.PaperSize = paper;
                        else if (chrome.HasPaper)
                            selectionError = "Формат «" + chrome.Paper + "» из Chrome недоступен на выбранном принтере.";
                        paper = job.DefaultPageSettings.PaperSize;
                        labelStock = wb ? IsWbLabelPaper(paper) : IsLabelPaper(paper);
                        scale = chrome.Scale;
                        scalePercent = chrome.ScalePercent;
                        chrome.ApplyPrinterOptions(job, labelStock);
                    }
                    else if (wbPreview)
                    {
                        paper = job.DefaultPageSettings.PaperSize;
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
                    if (chrome == null && !wb && !labelStock)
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
                    requestedChromeProfile = manual ? null : request.chromeProfile,
                    chromeProfileName = chrome == null ? null : chrome.ProfileName,
                    chromeProfiles = profiles.ConvertAll(profile => new {
                        id = profile.ProfileId,
                        name = profile.ProfileName,
                        printer = profile.Printer,
                        paper = profile.Paper,
                        scaling = profile.Scale.ToString(),
                        scalePercent = profile.ScalePercent,
                        available = queues.Exists(queue => queue.available
                            && String.Equals(queue.name, profile.Printer, StringComparison.OrdinalIgnoreCase))
                    }),
                    paper = paper == null ? null : paper.PaperName,
                    labelStock,
                    source = manual ? "manual" : chrome == null ? "windows" : "chrome",
                    scaling = scale.ToString(),
                    scalePercent,
                    selectionError
                };
            }

            if (selectionError != null) throw new InvalidDataException(selectionError);
            job.DefaultPageSettings.Margins = new Margins(0, 0, 0, 0);
            job.PrinterSettings.Copies = 1;
            job.DocumentName = wb ? "WB sticker" : "Ozon - 58x40";
            job.PrintController = new StandardPrintController();

            var resolution = job.DefaultPageSettings.PrinterResolution;
            int dpiX = resolution.X > 0 ? resolution.X : 300;
            int dpiY = resolution.Y > 0 ? resolution.Y : 300;
            dpiX = Math.Min(600, dpiX);
            dpiY = Math.Min(600, dpiY);
            string stickerSize = request.stickerSize;
            if (wbOrder && (request.automaticStickerSize || String.IsNullOrEmpty(stickerSize)))
                stickerSize = IsLabelPaper(job.DefaultPageSettings.PaperSize) ? "58x40" : "40x30";
            byte[] stickerPng = null;
            var labels = wbOrder ? ReadWbOrder(request.orderId, stickerSize, out stickerPng)
                : wbPreview || ozonPdf ? ReadPdfContent(request.pdf, dpiX, dpiY, wbPreview)
                : ReadPdf(request.filename, dpiX, dpiY);
            try
            {
                if (chrome == null && wbPreview && IsWbLabelPaper(job.DefaultPageSettings.PaperSize))
                {
                    labelStock = true;
                    job.DefaultPageSettings.Landscape = false;
                    scale = ChromePrintPreferences.Scaling.PrintableArea;
                }
                else if (chrome == null && wb)
                {
                    labelStock = ConfigureWbPaper(job, labels[0]);
                    scale = ChromePrintPreferences.Scaling.ActualSize;
                    scalePercent = 100;
                }
                Print(job, labels, labelStock, scale, scalePercent);
            }
            finally
            {
                foreach (var label in labels) label.Dispose();
            }
            // Leave room for reply metadata within Chrome's 1 MiB native messaging limit.
            const int MaxReplyPngBytes = (1024 * 1024 - 4096) / 4 * 3;
            if (request.saveWbLabel && stickerPng != null && stickerPng.Length <= MaxReplyPngBytes)
                return new { ok = true, printer = selected.name, stickerPng = Convert.ToBase64String(stickerPng) };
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

    private static bool IsWbLabelPaper(PaperSize paper)
    {
        return IsLabelPaper(paper) || (Math.Abs(paper.Width * MmPerInch / 100 - 40) <= 4
            && Math.Abs(paper.Height * MmPerInch / 100 - 30) <= 1);
    }

    private static bool ConfigureWbPaper(PrintDocument job, Label label)
    {
        PaperSize match = null;
        double closest = Double.MaxValue;
        foreach (PaperSize paper in job.PrinterSettings.PaperSizes)
        {
            double widthDifference = Math.Abs(paper.Width - label.Width);
            double heightDifference = Math.Abs(paper.Height - label.Height);
            if (widthDifference <= 4 * 100 / MmPerInch && heightDifference <= 1 * 100 / MmPerInch
                && widthDifference + heightDifference < closest)
            {
                match = paper;
                closest = widthDifference + heightDifference;
            }
        }

        if (match != null)
        {
            job.DefaultPageSettings.PaperSize = match;
            job.DefaultPageSettings.Landscape = false;
        }
        RectangleF area = job.DefaultPageSettings.PrintableArea;
        // The driver may round the printable area to whole device dots.
        if (area.Width + 1 < label.Width || area.Height + 1 < label.Height)
            throw new InvalidDataException("Стикер WB не помещается на бумаге принтера при масштабе 100%.");
        return match != null;
    }

    private static List<Label> ReadPdfContent(string encoded, int dpiX, int dpiY, bool wb)
    {
        if (String.IsNullOrEmpty(encoded) || encoded.Length > ((MaxInMemoryPdfBytes + 2) / 3) * 4)
            throw new InvalidDataException("Служба не получила PDF этикетки допустимого размера.");
        byte[] bytes;
        try
        {
            bytes = Convert.FromBase64String(encoded);
        }
        catch (FormatException)
        {
            throw new InvalidDataException("Служба не получила PDF этикетки.");
        }
        if (bytes.Length < 5 || bytes.Length > MaxInMemoryPdfBytes || Encoding.ASCII.GetString(bytes, 0, 5) != "%PDF-")
            throw new InvalidDataException("Полученные данные не похожи на PDF этикетки.");

        using (var buffer = new InMemoryRandomAccessStream())
        {
            using (var writer = new DataWriter(buffer))
            {
                writer.WriteBytes(bytes);
                GetResult(writer.StoreAsync());
                writer.DetachStream();
            }
            buffer.Seek(0);
            var pdf = GetResult(PdfDocument.LoadFromStreamAsync(buffer));
            return ReadLabels(pdf, dpiX, dpiY, wb);
        }
    }

    private static List<Label> ReadWbOrder(string orderId, string size, out byte[] stickerPng)
    {
        int width, height;
        Bitmap sticker = WbApi.FetchSticker(orderId, size, out width, out height, out stickerPng);
        return new List<Label> {
            new Label { Image = sticker, Width = (float)(width * 100 / MmPerInch), Height = (float)(height * 100 / MmPerInch) }
        };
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
        return ReadLabels(pdf, dpiX, dpiY, false);
    }

    private static List<Label> ReadLabels(PdfDocument pdf, int dpiX, int dpiY, bool wb)
    {
        if (wb && pdf.PageCount != 1)
            throw new InvalidDataException("Для автопечати WB нужен PDF с одним стикером.");
        if (pdf.PageCount == 0 || pdf.PageCount > MaxPages)
            throw new InvalidDataException("В PDF должно быть от 1 до 20 страниц этикеток.");

        var labels = new List<Label>();
        try
        {
            for (uint index = 0; index < pdf.PageCount; index++)
            {
                using (var page = pdf.GetPage(index))
                {
                    labels.Add(RenderLabel(page, dpiX, dpiY, wb));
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

    private static Label RenderLabel(PdfPage page, int dpiX, int dpiY, bool wb)
    {
        double widthIn = page.Size.Width / 96.0;
        double heightIn = page.Size.Height / 96.0;
        bool rotate = heightIn > widthIn;
        double labelWidth = rotate ? heightIn : widthIn;
        double labelHeight = rotate ? widthIn : heightIn;
        bool standard = Math.Abs(labelWidth * MmPerInch - WidthMm) <= 0.8
            && Math.Abs(labelHeight * MmPerInch - HeightMm) <= 0.8;
        bool smallWb = wb && Math.Abs(labelWidth * MmPerInch - 40) <= 0.8
            && Math.Abs(labelHeight * MmPerInch - 30) <= 0.8;
        if (!standard && !smallWb)
        {
            throw new InvalidDataException(wb
                ? "Для автопечати WB нужен стикер 40 × 30 или 58 × 40 мм."
                : "PDF не напечатан. Размер страницы отличается от 58 × 40 мм.");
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
