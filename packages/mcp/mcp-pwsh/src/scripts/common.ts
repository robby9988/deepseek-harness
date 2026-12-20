/** Built-in .NET implementation shared by the private relay and PowerShell provider. */
export const commonSource = String.raw`
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Management.Automation;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Win32.SafeHandles;

namespace DshMcpPwsh {
    public sealed class McpException : Exception {
        public string Code { get; private set; }
        public string ErrorName { get; private set; }
        public McpException(string code, string message) : this(code, message, "McpPwshError") { }
        public McpException(string code, string message, string name) : base(message) { Code = code; ErrorName = name; }
    }

    // Numbers retain their JSON spelling until an explicitly typed consumer reads them.
    public sealed class JsonNumber {
        public string Text { get; private set; }
        public JsonNumber(string text) { Text = text; }
    }

    public static class Json {
        public static object Parse(string text) { return new Reader(text).Parse(); }
        public static Dictionary<string, object> Object(object value) {
            Dictionary<string, object> result = value as Dictionary<string, object>;
            if (result == null) throw new McpException("MCP_PWSH_PROTOCOL", "Expected a JSON object.");
            return result;
        }
        public static void Fields(Dictionary<string, object> value, params string[] names) {
            HashSet<string> allowed = new HashSet<string>(names, StringComparer.Ordinal);
            foreach (string name in value.Keys) {
                if (!allowed.Contains(name)) throw new McpException("MCP_PWSH_PROTOCOL", "Unexpected JSON field: " + name);
            }
        }
        public static object Required(Dictionary<string, object> value, string name) {
            object result;
            if (!value.TryGetValue(name, out result)) throw new McpException("MCP_PWSH_PROTOCOL", "Missing JSON field: " + name);
            return result;
        }
        public static string String(Dictionary<string, object> value, string name) {
            string result = Required(value, name) as string;
            if (result == null) throw new McpException("MCP_PWSH_PROTOCOL", "Expected a JSON string: " + name);
            return result;
        }
        public static int Integer(Dictionary<string, object> value, string name, int minimum, int maximum) {
            JsonNumber number = Required(value, name) as JsonNumber;
            int result;
            if (number == null || !Int32.TryParse(number.Text, NumberStyles.None, CultureInfo.InvariantCulture, out result)
                || result < minimum || result > maximum) {
                throw new McpException("MCP_PWSH_PROTOCOL", "Invalid integer: " + name);
            }
            return result;
        }
        public static string Encode(object value) {
            StringBuilder output = new StringBuilder();
            Write(value, output, 0);
            return output.ToString();
        }
        public static string Quote(string value) { return Encode(value); }
        public static object PowerShellValue(object value) {
            Dictionary<string, object> map = value as Dictionary<string, object>;
            if (map != null) {
                PSObject result = new PSObject();
                foreach (KeyValuePair<string, object> item in map) result.Properties.Add(new PSNoteProperty(item.Key, PowerShellValue(item.Value)));
                return result;
            }
            IList array = value as IList;
            if (array != null) {
                object[] result = new object[array.Count];
                for (int i = 0; i < array.Count; i++) result[i] = PowerShellValue(array[i]);
                return result;
            }
            JsonNumber number = value as JsonNumber;
            if (number != null) {
                long integer;
                if (Int64.TryParse(number.Text, NumberStyles.Integer, CultureInfo.InvariantCulture, out integer)) return integer;
                double real = Double.Parse(number.Text, NumberStyles.Float, CultureInfo.InvariantCulture);
                if (Double.IsNaN(real) || Double.IsInfinity(real)) throw new McpException("MCP_PWSH_PROTOCOL", "JSON number is outside the PowerShell numeric range; use the JSON result.");
                return real;
            }
            return value;
        }
        private static void Write(object value, StringBuilder output, int depth) {
            if (depth > 64) throw new McpException("MCP_PWSH_PROTOCOL", "JSON nesting exceeds 64 levels.");
            if (value == null) { output.Append("null"); return; }
            string text = value as string;
            if (text != null) { WriteString(text, output); return; }
            if (value is bool) { output.Append((bool)value ? "true" : "false"); return; }
            JsonNumber number = value as JsonNumber;
            if (number != null) { output.Append(number.Text); return; }
            if (value is int || value is long || value is uint || value is ulong) {
                output.Append(Convert.ToString(value, CultureInfo.InvariantCulture)); return;
            }
            IDictionary map = value as IDictionary;
            if (map != null) {
                output.Append('{'); bool first = true;
                foreach (DictionaryEntry item in map) {
                    if (!(item.Key is string)) throw new McpException("MCP_PWSH_PROTOCOL", "JSON object keys must be strings.");
                    if (!first) output.Append(','); first = false;
                    WriteString((string)item.Key, output); output.Append(':'); Write(item.Value, output, depth + 1);
                }
                output.Append('}'); return;
            }
            IList array = value as IList;
            if (array != null) {
                output.Append('[');
                for (int i = 0; i < array.Count; i++) { if (i != 0) output.Append(','); Write(array[i], output, depth + 1); }
                output.Append(']'); return;
            }
            throw new McpException("MCP_PWSH_PROTOCOL", "Unsupported JSON value.");
        }
        private static void WriteString(string value, StringBuilder output) {
            output.Append('"');
            for (int i = 0; i < value.Length; i++) {
                char c = value[i];
                if (c == '"') output.Append("\\\"");
                else if (c == '\\') output.Append("\\\\");
                else if (c < 32) output.Append("\\u" + ((int)c).ToString("x4", CultureInfo.InvariantCulture));
                else if (Char.IsHighSurrogate(c)) {
                    if (i + 1 >= value.Length || !Char.IsLowSurrogate(value[i + 1])) throw new McpException("MCP_PWSH_PROTOCOL", "Unpaired Unicode surrogate.");
                    output.Append(c); output.Append(value[++i]);
                } else if (Char.IsLowSurrogate(c)) throw new McpException("MCP_PWSH_PROTOCOL", "Unpaired Unicode surrogate.");
                else output.Append(c);
            }
            output.Append('"');
        }
        private sealed class Reader {
            private readonly string text;
            private int offset;
            public Reader(string text) { this.text = text; }
            private McpException Invalid() { return new McpException("MCP_PWSH_PROTOCOL", "Invalid JSON at character " + offset.ToString(CultureInfo.InvariantCulture) + "."); }
            private void White() { while (offset < text.Length && (text[offset] == ' ' || text[offset] == '\t' || text[offset] == '\r' || text[offset] == '\n')) offset++; }
            public object Parse() { object value = Value(0); White(); if (offset != text.Length) throw Invalid(); return value; }
            private bool Take(char value) { if (offset < text.Length && text[offset] == value) { offset++; return true; } return false; }
            private void Expect(char value) { if (!Take(value)) throw Invalid(); }
            private object Value(int depth) {
                if (depth > 64) throw new McpException("MCP_PWSH_PROTOCOL", "JSON nesting exceeds 64 levels.");
                White(); if (offset == text.Length) throw Invalid();
                char c = text[offset];
                if (c == '"') return StringValue();
                if (Take('{')) {
                    Dictionary<string, object> map = new Dictionary<string, object>(StringComparer.Ordinal);
                    White(); if (Take('}')) return map;
                    do {
                        White(); string name = StringValue(); White(); Expect(':');
                        if (map.ContainsKey(name)) throw new McpException("MCP_PWSH_PROTOCOL", "Duplicate JSON field.");
                        map.Add(name, Value(depth + 1)); White(); if (Take('}')) return map; Expect(',');
                    } while (true);
                }
                if (Take('[')) {
                    List<object> list = new List<object>(); White(); if (Take(']')) return list;
                    do { list.Add(Value(depth + 1)); White(); if (Take(']')) return list; Expect(','); } while (true);
                }
                if (c == 't') { Literal("true"); return true; }
                if (c == 'f') { Literal("false"); return false; }
                if (c == 'n') { Literal("null"); return null; }
                int start = offset; Take('-');
                if (!Take('0')) { if (offset == text.Length || text[offset] < '1' || text[offset] > '9') throw Invalid(); Digits(); }
                if (Take('.')) { int begin = offset; Digits(); if (offset == begin) throw Invalid(); }
                if (Take('e') || Take('E')) { if (!Take('+')) Take('-'); int begin = offset; Digits(); if (offset == begin) throw Invalid(); }
                return new JsonNumber(text.Substring(start, offset - start));
            }
            private void Digits() { while (offset < text.Length && text[offset] >= '0' && text[offset] <= '9') offset++; }
            private void Literal(string value) { if (offset + value.Length > text.Length || System.String.CompareOrdinal(text, offset, value, 0, value.Length) != 0) throw Invalid(); offset += value.Length; }
            private char Hex() {
                if (offset + 4 > text.Length) throw Invalid(); int value = 0;
                for (int i = 0; i < 4; i++) { char c = text[offset++]; int n = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; if (n < 0) throw Invalid(); value = value * 16 + n; }
                return (char)value;
            }
            private string StringValue() {
                Expect('"'); StringBuilder value = new StringBuilder();
                while (offset < text.Length) {
                    char c = text[offset++];
                    if (c == '"') return value.ToString();
                    if (c < 32) throw Invalid();
                    if (c == '\\') {
                        if (offset == text.Length) throw Invalid(); c = text[offset++];
                        switch (c) {
                            case '"': case '\\': case '/': break;
                            case 'b': c = '\b'; break; case 'f': c = '\f'; break;
                            case 'n': c = '\n'; break; case 'r': c = '\r'; break; case 't': c = '\t'; break;
                            case 'u': c = Hex(); break; default: throw Invalid();
                        }
                    }
                    if (Char.IsHighSurrogate(c)) {
                        value.Append(c); if (offset == text.Length) throw Invalid();
                        char low = text[offset++];
                        if (low == '\\') { Expect('u'); low = Hex(); }
                        if (!Char.IsLowSurrogate(low)) throw Invalid(); value.Append(low);
                    } else if (Char.IsLowSurrogate(c)) throw Invalid();
                    else value.Append(c);
                }
                throw Invalid();
            }
        }
    }

    public sealed class JsonLines : IDisposable {
        public static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        private readonly Stream input;
        private readonly Stream output;
        private readonly byte[] buffer = new byte[4096];
        private int position;
        private int count;
        public int ReadMaximumBytes { get; set; }
        public int WriteMaximumBytes { get; set; }
        public JsonLines(Stream input, Stream output, int maximumBytes) : this(input, output, maximumBytes, maximumBytes) { }
        public JsonLines(Stream input, Stream output, int readMaximumBytes, int writeMaximumBytes) { this.input = input; this.output = output; ReadMaximumBytes = readMaximumBytes; WriteMaximumBytes = writeMaximumBytes; }
        public async Task<string> Read(CancellationToken cancellation, int timeoutMs, bool allowIdle) {
            using (MemoryStream line = new MemoryStream())
            using (CancellationTokenSource deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellation)) {
                bool started = !allowIdle;
                if (started && timeoutMs > 0) deadline.CancelAfter(timeoutMs);
                try {
                    while (true) {
                        if (position == count) {
                            count = await input.ReadAsync(buffer, 0, buffer.Length, deadline.Token).ConfigureAwait(false); position = 0;
                            if (count == 0) { if (line.Length == 0) return null; throw new McpException("MCP_PWSH_PROTOCOL", "Incomplete JSON frame."); }
                        }
                        if (!started) { started = true; if (timeoutMs > 0) deadline.CancelAfter(timeoutMs); }
                        int begin = position;
                        while (position < count && buffer[position] != 10) position++;
                        int bytes = position - begin;
                        if (line.Length + bytes + 1 > ReadMaximumBytes) throw new McpException("MCP_PWSH_FRAME_LIMIT", "JSON frame exceeds the byte limit.");
                        line.Write(buffer, begin, bytes);
                        if (position < count) {
                            position++;
                            string result;
                            try { result = Utf8.GetString(line.ToArray()); }
                            catch (DecoderFallbackException) { throw new McpException("MCP_PWSH_PROTOCOL", "JSON frames must contain valid UTF-8."); }
                            if (result.Length == 0 || result[0] != '{' || result[result.Length - 1] == '\r') throw new McpException("MCP_PWSH_PROTOCOL", "Expected one JSON object followed by LF.");
                            return result;
                        }
                    }
                } catch (OperationCanceledException) {
                    if (cancellation.IsCancellationRequested) throw;
                    throw new McpException("MCP_PWSH_TIMEOUT", "JSON frame did not complete before its deadline.");
                }
            }
        }
        public async Task Write(string json, CancellationToken cancellation, int timeoutMs) {
            byte[] bytes;
            try { bytes = Utf8.GetBytes(json + "\n"); }
            catch (EncoderFallbackException) { throw new McpException("MCP_PWSH_PROTOCOL", "JSON frames must contain valid Unicode."); }
            if (bytes.Length > WriteMaximumBytes || json.IndexOf('\n') >= 0 || json.IndexOf('\r') >= 0) throw new McpException("MCP_PWSH_FRAME_LIMIT", "JSON frame exceeds the byte limit or contains an unescaped newline.");
            using (CancellationTokenSource deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellation)) {
                if (timeoutMs > 0) deadline.CancelAfter(timeoutMs);
                try { await output.WriteAsync(bytes, 0, bytes.Length, deadline.Token).ConfigureAwait(false); await output.FlushAsync(deadline.Token).ConfigureAwait(false); }
                catch (OperationCanceledException) { if (cancellation.IsCancellationRequested) throw; throw new McpException("MCP_PWSH_TIMEOUT", "JSON frame write exceeded its deadline."); }
            }
        }
        public void Dispose() { try { input.Dispose(); } finally { if (!Object.ReferenceEquals(input, output)) output.Dispose(); } }
    }

    public static class NativePipe {
        // Data rights deliberately omit FILE_APPEND_DATA / FILE_CREATE_PIPE_INSTANCE (0x4).
        public const uint ClientRights = 0x00120083;
        private const uint Overlapped = 0x40000000;
        private const int TokenLogonSid = 28;
        private const int ErrorInsufficientBuffer = 122;
        [StructLayout(LayoutKind.Sequential)]
        private struct SecurityAttributes { public int Length; public IntPtr Descriptor; [MarshalAs(UnmanagedType.Bool)] public bool Inherit; }
        [StructLayout(LayoutKind.Sequential)]
        private struct SidAndAttributes { public IntPtr Sid; public uint Attributes; }
        [StructLayout(LayoutKind.Sequential)]
        private struct TokenGroups { public uint Count; public SidAndAttributes Group; }
        [DllImport("advapi32.dll", SetLastError = true)]
        private static extern bool GetTokenInformation(SafeAccessTokenHandle token, int kind, IntPtr information, uint length, out uint needed);
        [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string text, uint revision, out IntPtr descriptor, out uint size);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern IntPtr LocalFree(IntPtr value);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafePipeHandle CreateNamedPipeW(string name, uint openMode, uint pipeMode, uint instances, uint outputBytes, uint inputBytes, uint timeout, ref SecurityAttributes security);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern SafePipeHandle CreateFileW(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool WaitNamedPipeW(string name, uint timeout);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetNamedPipeClientProcessId(SafePipeHandle pipe, out uint processId);
        [DllImport("kernel32.dll", SetLastError = true)] private static extern bool GetNamedPipeServerProcessId(SafePipeHandle pipe, out uint processId);
        private static Exception Failure(string operation) { return new McpException("MCP_PWSH_PIPE_FAILED", operation + " failed: " + new Win32Exception(Marshal.GetLastWin32Error()).Message); }
        public static string ValidateName(string name) {
            if (name == null || name.Length < 9 || name.Length > 128 || !name.StartsWith("dsh-mcp-", StringComparison.Ordinal)) throw new McpException("MCP_PWSH_PROTOCOL", "Invalid local pipe name.");
            foreach (char c in name) if (!(c >= 'a' && c <= 'z') && !(c >= 'A' && c <= 'Z') && !(c >= '0' && c <= '9') && c != '-' && c != '_') throw new McpException("MCP_PWSH_PROTOCOL", "Invalid local pipe name.");
            return "\\\\.\\pipe\\" + name;
        }
        public static string SecurityDescriptor(string logonSid) {
            if (logonSid == null || !logonSid.StartsWith("S-1-5-5-", StringComparison.Ordinal)) throw new McpException("MCP_PWSH_PIPE_FAILED", "A Windows logon SID is required.");
            new SecurityIdentifier(logonSid);
            return "D:P(A;;0x00120083;;;" + logonSid + ")S:(ML;;NW;;;LW)";
        }
        private static string ReadLogonSid(SafeAccessTokenHandle token) {
            uint needed;
            if (!GetTokenInformation(token, TokenLogonSid, IntPtr.Zero, 0, out needed)
                && Marshal.GetLastWin32Error() != ErrorInsufficientBuffer) throw Failure("GetTokenInformation(TokenLogonSid)");
            if (needed < (uint)Marshal.SizeOf(typeof(TokenGroups))) return null;
            IntPtr buffer = Marshal.AllocHGlobal(checked((int)needed));
            try {
                if (!GetTokenInformation(token, TokenLogonSid, buffer, needed, out needed)) throw Failure("GetTokenInformation(TokenLogonSid)");
                TokenGroups groups = (TokenGroups)Marshal.PtrToStructure(buffer, typeof(TokenGroups));
                return groups.Count == 1 && groups.Group.Sid != IntPtr.Zero ? new SecurityIdentifier(groups.Group.Sid).Value : null;
            } finally { Marshal.FreeHGlobal(buffer); }
        }
        public static NamedPipeServerStream CreateServer(string name, int maxFrameBytes) {
            string path = ValidateName(name);
            string logonSid;
            using (WindowsIdentity identity = WindowsIdentity.GetCurrent()) {
                logonSid = ReadLogonSid(identity.AccessToken);
            }
            IntPtr descriptor;
            uint size;
            if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(SecurityDescriptor(logonSid), 1, out descriptor, out size)) throw Failure("ConvertStringSecurityDescriptorToSecurityDescriptorW");
            NamedPipeServerStream created = null;
            try {
                SecurityAttributes attributes = new SecurityAttributes(); attributes.Length = Marshal.SizeOf(typeof(SecurityAttributes)); attributes.Descriptor = descriptor; attributes.Inherit = false;
                // One instance; reject a pre-existing name and all remote clients.
                SafePipeHandle handle = CreateNamedPipeW(path, 3 | 0x00080000 | Overlapped, 0x00000008, 1, (uint)maxFrameBytes, (uint)maxFrameBytes, 0, ref attributes);
                if (handle.IsInvalid) { Exception failure = Failure("CreateNamedPipeW"); handle.Dispose(); throw failure; }
                try { created = new NamedPipeServerStream(PipeDirection.InOut, true, false, handle); return created; }
                catch { handle.Dispose(); throw; }
            } finally { if (LocalFree(descriptor) != IntPtr.Zero) { Exception failure = Failure("LocalFree"); if (created != null) created.Dispose(); throw failure; } }
        }
        public static NamedPipeClientStream OpenClient(string name, int expectedServerPid, int timeoutMs) {
            string path = ValidateName(name);
            if (!WaitNamedPipeW(path, (uint)timeoutMs)) throw Failure("WaitNamedPipeW");
            // Identification SQOS prevents a peer from using this connection to impersonate the caller.
            SafePipeHandle handle = CreateFileW(path, ClientRights, 0, IntPtr.Zero, 3, Overlapped | 0x00110000, IntPtr.Zero);
            if (handle.IsInvalid) { Exception failure = Failure("CreateFileW"); handle.Dispose(); throw failure; }
            try {
                uint serverPid;
                if (!GetNamedPipeServerProcessId(handle, out serverPid)) throw Failure("GetNamedPipeServerProcessId");
                if (serverPid != (uint)expectedServerPid) throw new McpException("MCP_PWSH_PEER_MISMATCH", "The pipe server is not the expected relay process.");
                // .NET Framework has the four-argument constructor; newer .NET deprecates its isConnected argument.
                System.Reflection.ConstructorInfo constructor = typeof(NamedPipeClientStream).GetConstructor(new Type[] { typeof(PipeDirection), typeof(bool), typeof(SafePipeHandle) });
                if (constructor != null) return (NamedPipeClientStream)constructor.Invoke(new object[] { PipeDirection.InOut, true, handle });
                return (NamedPipeClientStream)Activator.CreateInstance(typeof(NamedPipeClientStream), new object[] { PipeDirection.InOut, true, true, handle });
            } catch { handle.Dispose(); throw; }
        }
        public static int ClientProcessId(NamedPipeServerStream pipe) {
            uint processId;
            if (!GetNamedPipeClientProcessId(pipe.SafePipeHandle, out processId)) throw Failure("GetNamedPipeClientProcessId");
            return checked((int)processId);
        }
    }

    public sealed class McpClient : IDisposable {
        private readonly JsonLines channel;
        private readonly int timeoutMs;
        private readonly object serial = new object();
        private bool disposed;
        public McpClient(Stream transport, int maxRequestBytes, int maxResponseBytes, int requestTimeoutMs) { channel = new JsonLines(transport, transport, maxResponseBytes, maxRequestBytes); timeoutMs = requestTimeoutMs; }
        public static McpClient Connect(string pipeName, int serverPid, int maxRequestBytes, int maxResponseBytes, int connectTimeoutMs, int requestTimeoutMs) {
            NamedPipeClientStream stream = NativePipe.OpenClient(pipeName, serverPid, connectTimeoutMs);
            McpClient client = new McpClient(stream, maxRequestBytes, maxResponseBytes, requestTimeoutMs);
            try {
                string line = client.channel.Read(CancellationToken.None, connectTimeoutMs, false).GetAwaiter().GetResult();
                if (line == null) throw new McpException("MCP_PWSH_CLOSED", "The relay closed before accepting this connection.");
                Dictionary<string, object> accepted = Json.Object(Json.Parse(line)); Json.Fields(accepted, "type");
                if (Json.String(accepted, "type") != "accepted") throw new McpException("MCP_PWSH_PROTOCOL", "The relay did not accept this connection.");
                return client;
            } catch { client.Dispose(); throw; }
        }
        public object Request(string method, Dictionary<string, object> parameters) {
            lock (serial) {
                if (disposed) throw new McpException("MCP_PWSH_CLOSED", "The MCP connection is closed.");
                string id = Guid.NewGuid().ToString("N");
                Dictionary<string, object> request = new Dictionary<string, object>(StringComparer.Ordinal); request.Add("id", id); request.Add("method", method); request.Add("params", parameters);
                Dictionary<string, object> response;
                try {
                    channel.Write(Json.Encode(request), CancellationToken.None, timeoutMs).GetAwaiter().GetResult();
                    string line = channel.Read(CancellationToken.None, timeoutMs, false).GetAwaiter().GetResult();
                    if (line == null) throw new McpException("MCP_PWSH_CLOSED", "The relay closed before responding; do not automatically retry a tool call.");
                    response = Json.Object(Json.Parse(line));
                    if (Json.String(response, "id") != id) throw new McpException("MCP_PWSH_PROTOCOL", "The response identifier does not match the request.");
                    object ok = Json.Required(response, "ok");
                    if (!(ok is bool)) throw new McpException("MCP_PWSH_PROTOCOL", "The response status is invalid.");
                    if ((bool)ok) { Json.Fields(response, "id", "ok", "value"); return Json.Required(response, "value"); }
                    Json.Fields(response, "id", "ok", "error");
                    Dictionary<string, object> error = Json.Object(Json.Required(response, "error")); Json.Fields(error, "name", "code", "message");
                    string name = Json.String(error, "name");
                    string code = Json.String(error, "code"); string message = Json.String(error, "message");
                    if (name.Length == 0 || code.Length == 0 || code.Length > 128) throw new McpException("MCP_PWSH_PROTOCOL", "The response error identity is invalid.");
                } catch { Dispose(); throw; }
                Dictionary<string, object> remoteError = Json.Object(response["error"]);
                throw new McpException((string)remoteError["code"], (string)remoteError["message"], (string)remoteError["name"]);
            }
        }
        public object Servers() { return Request("servers", new Dictionary<string, object>(StringComparer.Ordinal)); }
        public object Search(string server, string query, string cursor) {
            Dictionary<string, object> args = new Dictionary<string, object>(StringComparer.Ordinal); args.Add("server", server);
            if (query != null) args.Add("query", query); if (cursor != null) args.Add("cursor", cursor);
            return Request("search", args);
        }
        public string Schema(string server, string name) {
            Dictionary<string, object> args = new Dictionary<string, object>(StringComparer.Ordinal); args.Add("server", server); args.Add("name", name);
            string value = Request("schema", args) as string;
            if (value == null) throw new McpException("MCP_PWSH_PROTOCOL", "Expected a tool schema JSON string.");
            return value;
        }
        public object Invoke(string server, string name, string argumentsJson) {
            Dictionary<string, object> args = new Dictionary<string, object>(StringComparer.Ordinal); args.Add("server", server); args.Add("name", name); args.Add("argumentsJson", argumentsJson);
            return Request("invoke", args);
        }
        public object ResourceServers() { return Request("resource_servers", new Dictionary<string, object>(StringComparer.Ordinal)); }
        public object Resources(string server, string cursor, bool templates) {
            Dictionary<string, object> args = new Dictionary<string, object>(StringComparer.Ordinal); args.Add("server", server); if (cursor != null) args.Add("cursor", cursor);
            return Request(templates ? "resource_templates" : "resource_list", args);
        }
        public object Resource(string server, string uri) {
            Dictionary<string, object> args = new Dictionary<string, object>(StringComparer.Ordinal); args.Add("server", server); args.Add("uri", uri);
            return Request("resource_read", args);
        }
        public void Dispose() { if (disposed) return; disposed = true; channel.Dispose(); }
    }
}
`
