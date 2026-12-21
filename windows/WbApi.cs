using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class WbApi
{
    private const int MaxTokenLength = 8192;
    private const int MaxResponseBytes = 1024 * 1024;
    private const string TokenHelpUrl = "https://seller.wildberries.ru/instructions/ru/ru/material/how-to-create-update-or-delete-a-wb-api-token";
    private static readonly string TokenPath = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "wb-api.dat");
    private static readonly Encoding Utf8 = new UTF8Encoding(false, true);
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = MaxResponseBytes };

    private sealed class TokenClaims
    {
        public int acc { get; set; }
        public uint s { get; set; }
        public long exp { get; set; }
    }

    private sealed class StickerResponse
    {
        public Sticker[] stickers { get; set; }
    }

    private sealed class Sticker
    {
        public long orderId { get; set; }
        public string file { get; set; }
    }

    public static bool HasToken()
    {
        if (!File.Exists(TokenPath)) return false;
        try
        {
            ReadToken();
            return true;
        }
        catch (InvalidDataException)
        {
            return false;
        }
    }

    private static TokenClaims ReadClaims(string token)
    {
        if (String.IsNullOrEmpty(token) || token.Length > MaxTokenLength
            || !Regex.IsMatch(token, @"\A[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\z"))
            throw new InvalidDataException("Вставьте токен WB целиком.");

        TokenClaims claims;
        try
        {
            string payload = token.Split('.')[1].Replace('-', '+').Replace('_', '/');
            payload = payload.PadRight(payload.Length + (4 - payload.Length % 4) % 4, '=');
            claims = Json.Deserialize<TokenClaims>(Utf8.GetString(Convert.FromBase64String(payload)));
        }
        catch (Exception error)
        {
            if (!(error is ArgumentException || error is FormatException || error is InvalidOperationException)) throw;
            throw new InvalidDataException("Не удалось прочитать параметры токена WB.");
        }

        if (claims == null || claims.acc != 1)
            throw new InvalidDataException("Для этого режима нужен базовый токен WB.");
        if ((claims.s & (1u << 4)) == 0 || (claims.s & (1u << 30)) == 0)
            throw new InvalidDataException("Выберите категорию «Маркетплейс» и уровень «Только чтение».");
        if (claims.exp <= DateTimeOffset.UtcNow.ToUnixTimeSeconds())
            throw new InvalidDataException("Срок действия токена WB истёк.");
        return claims;
    }

    private static string ReadToken()
    {
        if (!File.Exists(TokenPath)) throw new InvalidDataException("Укажите токен WB в настройках расширения.");
        try
        {
            if (new FileInfo(TokenPath).Length > MaxTokenLength + 4096)
                throw new InvalidDataException("Сохраните токен WB заново.");
            var clear = ProtectedData.Unprotect(File.ReadAllBytes(TokenPath), null, DataProtectionScope.CurrentUser);
            try
            {
                string token = Utf8.GetString(clear);
                ReadClaims(token);
                return token;
            }
            finally
            {
                Array.Clear(clear, 0, clear.Length);
            }
        }
        catch (CryptographicException)
        {
            throw new InvalidDataException("Windows не смогла прочитать токен WB. Сохраните его заново.");
        }
        catch (DecoderFallbackException)
        {
            throw new InvalidDataException("Сохраните токен WB заново.");
        }
    }

    private static void SaveToken(string token)
    {
        ReadClaims(token);
        string temporary = TokenPath + "." + Guid.NewGuid().ToString("N") + ".tmp";
        byte[] clear = Utf8.GetBytes(token);
        try
        {
            File.WriteAllBytes(temporary, ProtectedData.Protect(clear, null, DataProtectionScope.CurrentUser));
            if (File.Exists(TokenPath)) File.Replace(temporary, TokenPath, null);
            else File.Move(temporary, TokenPath);
        }
        finally
        {
            Array.Clear(clear, 0, clear.Length);
            File.Delete(temporary);
        }
    }

    public static void ShowTokenSettings()
    {
        using (var form = new Form())
        using (var layout = new TableLayoutPanel())
        using (var note = new Label())
        using (var help = new LinkLabel())
        using (var token = new TextBox())
        using (var buttons = new FlowLayoutPanel())
        using (var save = new Button())
        using (var remove = new Button())
        using (var cancel = new Button())
        {
            form.Text = "Токен WB API";
            form.StartPosition = FormStartPosition.CenterScreen;
            form.FormBorderStyle = FormBorderStyle.FixedDialog;
            form.ClientSize = new Size(510, 235);
            form.AutoScaleMode = AutoScaleMode.Font;
            form.MaximizeBox = false;
            form.MinimizeBox = false;
            form.TopMost = true;
            layout.Dock = DockStyle.Fill;
            layout.Padding = new Padding(12);
            layout.RowCount = 4;
            layout.ColumnCount = 1;
            layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));
            layout.RowStyles.Add(new RowStyle(SizeType.AutoSize));

            note.AutoSize = true;
            note.MaximumSize = new Size(475, 0);
            note.Text =
                "1. В WB Партнёры откройте профиль → «Интеграции по API» → «Создать токен».\r\n" +
                "2. На вкладке «Для интеграции вручную» выберите «Базовый токен».\r\n" +
                "3. Задайте название, категорию «Маркетплейс» и доступ «Только чтение».\r\n" +
                "4. Нажмите «Создать», затем «Скопировать и закрыть». Вставьте токен сюда и сохраните.";
            help.AutoSize = true;
            help.Text = "Открыть инструкцию WB";
            help.LinkClicked += delegate
            {
                try
                {
                    Process.Start(new ProcessStartInfo { FileName = TokenHelpUrl, UseShellExecute = true });
                }
                catch (Win32Exception)
                {
                    MessageBox.Show(form, "Не удалось открыть браузер. Инструкция доступна в справке WB Партнёры.",
                        "Токен WB API", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
            };
            token.Dock = DockStyle.Fill;
            token.MaxLength = MaxTokenLength;
            token.UseSystemPasswordChar = true;
            token.AccessibleName = "Базовый токен WB API";
            buttons.AutoSize = true;
            buttons.Dock = DockStyle.Fill;
            save.AutoSize = true;
            save.Text = "Сохранить";
            remove.AutoSize = true;
            remove.Enabled = File.Exists(TokenPath);
            remove.Text = "Удалить сохранённый токен";
            cancel.AutoSize = true;
            cancel.Text = "Закрыть";
            cancel.DialogResult = DialogResult.Cancel;

            save.Click += delegate
            {
                try
                {
                    SaveToken(token.Text.Trim());
                    form.DialogResult = DialogResult.OK;
                }
                catch (InvalidDataException error)
                {
                    MessageBox.Show(form, error.Message, "Токен WB API");
                }
                catch (Exception error)
                {
                    if (!(error is IOException || error is UnauthorizedAccessException || error is CryptographicException)) throw;
                    MessageBox.Show(form, "Windows не смогла сохранить токен WB.", "Токен WB API");
                }
            };
            remove.Click += delegate
            {
                try
                {
                    File.Delete(TokenPath);
                    form.DialogResult = DialogResult.OK;
                }
                catch (Exception error)
                {
                    if (!(error is IOException || error is UnauthorizedAccessException)) throw;
                    MessageBox.Show(form, "Windows не смогла удалить сохранённый токен.", "Токен WB API");
                }
            };
            buttons.Controls.AddRange(new Control[] { save, remove, cancel });
            layout.Controls.Add(note);
            layout.Controls.Add(help);
            layout.Controls.Add(token);
            layout.Controls.Add(buttons);
            form.Controls.Add(layout);
            form.AcceptButton = save;
            form.CancelButton = cancel;
            form.ActiveControl = token;
            form.ShowDialog();
        }
    }

    public static Bitmap FetchSticker(string order, string size, out int width, out int height, out byte[] stickerPng)
    {
        long orderId;
        if (!Int64.TryParse(order, NumberStyles.None, CultureInfo.InvariantCulture, out orderId) || orderId <= 0)
            throw new InvalidDataException("Не удалось определить ID сборочного задания WB.");
        if (size != "40x30" && size != "58x40")
            throw new InvalidDataException("Выберите размер стикера WB в настройках.");
        width = size == "40x30" ? 40 : 58;
        height = size == "40x30" ? 30 : 40;
        string token = ReadToken();
        string url = "https://marketplace-api.wildberries.ru/api/v3/orders/stickers?type=png"
            + "&width=" + width.ToString(CultureInfo.InvariantCulture)
            + "&height=" + height.ToString(CultureInfo.InvariantCulture);

        // The native host is compiled with the legacy .NET Framework toolchain, which defaults to TLS 1.0.
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        using (var client = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseCookies = false }))
        using (var request = new HttpRequestMessage(HttpMethod.Post, url))
        {
            client.Timeout = TimeSpan.FromSeconds(12);
            client.MaxResponseContentBufferSize = MaxResponseBytes;
            request.Headers.TryAddWithoutValidation("Authorization", token);
            request.Content = new StringContent(Json.Serialize(new { orders = new[] { orderId } }), Utf8, "application/json");
            try
            {
                using (var response = client.SendAsync(request).GetAwaiter().GetResult())
                {
                    if (response.StatusCode == HttpStatusCode.Unauthorized || response.StatusCode == HttpStatusCode.Forbidden)
                        throw new InvalidDataException("WB отклонил токен. Проверьте его срок действия и категорию «Маркетплейс».");
                    if ((int)response.StatusCode == 429)
                        throw new InvalidDataException("WB ограничил частоту запросов. Повторите печать чуть позже.");
                    if (!response.IsSuccessStatusCode)
                        throw new InvalidDataException("WB не выдал стикер для этого сборочного задания. Проверьте его статус.");
                    return ReadStickerResponse(response.Content.ReadAsStringAsync().GetAwaiter().GetResult(),
                        orderId, width, height, out stickerPng);
                }
            }
            catch (Exception error)
            {
                if (!(error is HttpRequestException || error is System.Threading.Tasks.TaskCanceledException)) throw;
                throw new InvalidDataException("Служба не смогла получить ответ WB. Попробуйте позже или выберите предпросмотр.");
            }
        }
    }

    private static Bitmap ReadStickerResponse(string body, long orderId, int width, int height, out byte[] png)
    {
        try
        {
            var response = Json.Deserialize<StickerResponse>(body);
            var stickers = response == null ? null : response.stickers;
            if (stickers == null || stickers.Length != 1 || stickers[0] == null || stickers[0].orderId != orderId
                || String.IsNullOrWhiteSpace(stickers[0].file))
                throw new InvalidDataException("WB не вернул один стикер с ID выбранного задания.");
            png = Convert.FromBase64String(stickers[0].file);
        }
        catch (Exception error)
        {
            if (!(error is ArgumentException || error is FormatException || error is InvalidOperationException)) throw;
            throw new InvalidDataException("WB вернул ответ в неподдерживаемом формате.");
        }

        // Check the PNG signature and dimensions in IHDR before decoding the image.
        if (png.Length < 33 || BitConverter.ToUInt64(png, 0) != 0x0A1A0A0D474E5089UL
            || Encoding.ASCII.GetString(png, 12, 4) != "IHDR"
            || ReadPngInteger(png, 16) != width * 10 || ReadPngInteger(png, 20) != height * 10)
            throw new InvalidDataException("Размер PNG от WB не совпал с выбранным размером стикера.");
        try
        {
            using (var input = new MemoryStream(png, false))
            using (var image = new Bitmap(input))
            {
                return new Bitmap(image);
            }
        }
        catch (ArgumentException)
        {
            throw new InvalidDataException("Не удалось прочитать PNG стикера WB.");
        }
    }

    private static int ReadPngInteger(byte[] bytes, int offset)
    {
        return bytes[offset] << 24 | bytes[offset + 1] << 16 | bytes[offset + 2] << 8 | bytes[offset + 3];
    }
}
