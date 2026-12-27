using System;
using System.Net.Http;
using System.Security.Cryptography;
using System.Text;
using System.Threading;

public class CPHInline
{
    // Only the existing Ludylops installation may opt in while legacy auth remains enabled.
    // Never switch authentication automatically after an error or a missing credential.
    private const bool UseLegacyAuthentication = false;
    private static readonly HttpClient Http = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };

    public bool Execute()
    {
        string appBaseUrl = ReadRequiredGlobal("lojaneon.appBaseUrl");
        string credentialId = UseLegacyAuthentication ? string.Empty : ReadRequiredGlobal("lojaneon.streamerbotCredentialId");
        string sharedSecret = ReadRequiredGlobal(UseLegacyAuthentication ? "lojaneon.streamerbotSharedSecret" : "lojaneon.streamerbotCredentialSecret");
        string viewerExternalId = FirstArg("userId", "targetUserId", "user");
        string youtubeDisplayName = FirstArg("user", "userName", "displayName");
        string youtubeHandle = FirstArg("userName", "user");
        string broadcastId = FirstArg("broadcastId");

        if (string.IsNullOrWhiteSpace(appBaseUrl) || string.IsNullOrWhiteSpace(sharedSecret) || (!UseLegacyAuthentication && string.IsNullOrWhiteSpace(credentialId)) || string.IsNullOrWhiteSpace(viewerExternalId))
        {
            CPH.LogWarn("[Loja Pipetz] New Subscriber sem app, segredo ou viewerExternalId.");
            return false;
        }

        string timestamp = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString();
        string occurredAt = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
        string eventId = string.Format("subscription-{0}-{1}", viewerExternalId, timestamp);
        string body = BuildBody(eventId, viewerExternalId, youtubeDisplayName, youtubeHandle, occurredAt, broadcastId);

        string responseBody;
        int status = SendWithRetry(appBaseUrl, credentialId, sharedSecret, body, 3, out responseBody);
        bool sent = status >= 200 && status < 300;
        string message = string.Format("[Loja Pipetz] channel_subscription status={0} body={1}", status, responseBody);
        if (sent) CPH.LogInfo(message); else CPH.LogWarn(message);
        return sent;
    }

    /// Sends the event and repeats it when the site is unavailable. The body, and so the eventId, stays the same:
    /// the site credits it only once even if an earlier attempt was saved and only the reply was lost.
    /// Returns the HTTP status, or 0 when there was no reply.
    private int SendWithRetry(string appBaseUrl, string credentialId, string secret, string body, int attempts, out string responseBody)
    {
        int status = 0;
        responseBody = string.Empty;
        for (int attempt = 1; attempt <= attempts; attempt++)
        {
            if (attempt > 1) Thread.Sleep(attempt == 2 ? 1000 : 3000);
            string timestamp = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds().ToString();
            try
            {
                using (var request = new HttpRequestMessage(HttpMethod.Post, appBaseUrl.TrimEnd('/') + "/api/internal/streamerbot/events"))
                {
                    request.Content = new StringContent(body, Encoding.UTF8, "application/json");
                    if (!UseLegacyAuthentication) request.Headers.Add("x-streamerbot-credential-id", credentialId);
                    request.Headers.Add("x-timestamp", timestamp);
                    request.Headers.Add("x-signature", UseLegacyAuthentication ? BuildLegacySignature(secret, timestamp, body) : BuildSignature(secret, timestamp, body, credentialId));
                    using (var response = Http.SendAsync(request).GetAwaiter().GetResult())
                    {
                        status = (int)response.StatusCode;
                        responseBody = response.Content.ReadAsStringAsync().GetAwaiter().GetResult();
                    }
                }
            }
            catch (Exception ex)
            {
                status = 0;
                responseBody = ex.Message;
            }
            if (status != 0 && status < 500) break;
        }
        return status;
    }

    private string ReadRequiredGlobal(string variableName)
    {
        try { return CPH.GetGlobalVar<string>(variableName, true) ?? string.Empty; }
        catch { return string.Empty; }
    }

    private string FirstArg(params string[] names)
    {
        foreach (string name in names)
        {
            if (args != null && args.ContainsKey(name) && args[name] != null)
            {
                string value = args[name].ToString().Trim();
                if (!string.IsNullOrWhiteSpace(value)) return value;
            }
            if (CPH.TryGetArg(name, out string typed) && !string.IsNullOrWhiteSpace(typed)) return typed.Trim();
        }
        return string.Empty;
    }

    private static string BuildBody(string eventId, string viewerExternalId, string youtubeDisplayName, string youtubeHandle, string occurredAt, string broadcastId)
    {
        var builder = new StringBuilder();
        builder.Append("{");
        builder.AppendFormat("\"eventId\":\"{0}\"", Escape(eventId));
        builder.Append(",\"eventType\":\"channel_subscription\"");
        builder.AppendFormat(",\"viewerExternalId\":\"{0}\"", Escape(viewerExternalId));
        if (!string.IsNullOrWhiteSpace(youtubeDisplayName)) builder.AppendFormat(",\"youtubeDisplayName\":\"{0}\"", Escape(youtubeDisplayName));
        if (!string.IsNullOrWhiteSpace(youtubeHandle)) builder.AppendFormat(",\"youtubeHandle\":\"{0}\"", Escape(youtubeHandle));
        builder.AppendFormat(",\"occurredAt\":\"{0}\"", occurredAt);
        builder.Append(",\"payload\":{\"source\":\"streamerbot\"");
        if (!string.IsNullOrWhiteSpace(broadcastId)) builder.AppendFormat(",\"broadcastId\":\"{0}\"", Escape(broadcastId));
        builder.Append("}}");
        return builder.ToString();
    }

    private static string BuildLegacySignature(string secret, string timestamp, string body)
    {
        using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(secret)))
        {
            byte[] hash = hmac.ComputeHash(Encoding.UTF8.GetBytes(timestamp + "." + body));
            return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
        }
    }

    private static string BuildSignature(string secret, string timestamp, string body, string credentialId)
    {
        using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(secret)))
        {
            byte[] hash = hmac.ComputeHash(Encoding.UTF8.GetBytes(string.Format("v2\n{0}\n{1}\nPOST\n/api/internal/streamerbot/events\n{2}", timestamp, credentialId, body)));
            return BitConverter.ToString(hash).Replace("-", "").ToLowerInvariant();
        }
    }

    private static string Escape(string value)
    {
        return (value ?? string.Empty).Replace("\\", "\\\\").Replace("\"", "\\\"").Replace("\r", "\\r").Replace("\n", "\\n").Replace("\t", "\\t");
    }
}
