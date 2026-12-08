import { commonSource } from './common.ts'

/** C# relay: one local pipe instance, one verified client, and one pending request. */
export const relaySource = String.raw`
namespace DshMcpPwsh {
    using System.Collections.Concurrent;

    public static class Relay {
        private sealed class Inbox {
            public readonly BlockingCollection<string> Responses = new BlockingCollection<string>(1);
            public volatile Exception Failure;
            public volatile bool Shutdown;
            public readonly Task Work;
            public Inbox(JsonLines host, CancellationTokenSource lifetime, int requestTimeoutMs) {
                Work = Task.Run(async delegate {
                    try {
                        while (!lifetime.IsCancellationRequested) {
                            string line = await host.Read(lifetime.Token, requestTimeoutMs, true).ConfigureAwait(false);
                            if (line == null) { Shutdown = true; break; }
                            Dictionary<string, object> envelope = Json.Object(Json.Parse(line));
                            string type = Json.String(envelope, "type");
                            if (type == "shutdown") { Json.Fields(envelope, "type"); Shutdown = true; break; }
                            Json.Fields(envelope, "type", "response");
                            if (type != "response") throw new McpException("MCP_PWSH_PROTOCOL", "Expected a response or shutdown from the host.");
                            Json.Object(Json.Required(envelope, "response"));
                            if (!Responses.TryAdd(line)) throw new McpException("MCP_PWSH_PROTOCOL", "The host sent more than one pending response.");
                        }
                    } catch (OperationCanceledException) {
                        // The process owner is closing the connection; no subsequent work is admitted.
                    } catch (Exception error) { Failure = error; }
                    finally {
                        Responses.CompleteAdding();
                        try { lifetime.Cancel(); } catch (ObjectDisposedException) { /* The relay has already completed teardown. */ }
                    }
                });
            }
            public string Take(CancellationToken cancellation, int timeoutMs) {
                string line;
                if (!Responses.TryTake(out line, timeoutMs, cancellation)) {
                    if (Failure != null) throw Failure;
                    if (Shutdown || Responses.IsCompleted) throw new OperationCanceledException(cancellation);
                    throw new McpException("MCP_PWSH_TIMEOUT", "The host did not respond before the request deadline; do not automatically retry a tool call.");
                }
                return line;
            }
        }

        public static void Run() {
            Stream input = Console.OpenStandardInput();
            Stream output = Console.OpenStandardOutput();
            using (CancellationTokenSource lifetime = new CancellationTokenSource())
            using (JsonLines host = new JsonLines(input, output, 8192)) {
                Inbox inbox = null;
                int requestTimeoutMs = 0;
                try {
                    string configure = host.Read(lifetime.Token, 0, false).GetAwaiter().GetResult();
                    if (configure == null) return;
                    Dictionary<string, object> config = Json.Object(Json.Parse(configure));
                    Json.Fields(config, "type", "pipeName", "hostPid", "clientPid", "maxRequestBytes", "maxResponseBytes", "connectTimeoutMs", "requestTimeoutMs");
                    if (Json.String(config, "type") != "configure") throw new McpException("MCP_PWSH_PROTOCOL", "Expected relay configuration.");
                    string pipeName = Json.String(config, "pipeName");
                    int hostPid = Json.Integer(config, "hostPid", 1, Int32.MaxValue);
                    int clientPid = Json.Integer(config, "clientPid", 1, Int32.MaxValue);
                    int maxRequestBytes = Json.Integer(config, "maxRequestBytes", 256, 16777216);
                    int maxResponseBytes = Json.Integer(config, "maxResponseBytes", 256, 16777216);
                    int maxFrameBytes = Math.Max(maxRequestBytes, maxResponseBytes);
                    int connectTimeoutMs = Json.Integer(config, "connectTimeoutMs", 1, Int32.MaxValue);
                    requestTimeoutMs = Json.Integer(config, "requestTimeoutMs", 1, Int32.MaxValue);
                    host.ReadMaximumBytes = maxFrameBytes + 256; host.WriteMaximumBytes = maxFrameBytes + 256;
                    if (clientPid == Process.GetCurrentProcess().Id || hostPid == clientPid) throw new McpException("MCP_PWSH_PEER_MISMATCH", "The expected client must be the owned PowerShell process.");
                    using (Process expectedClient = Process.GetProcessById(clientPid))
                    using (Process expectedHost = Process.GetProcessById(hostPid))
                    using (NamedPipeServerStream pipe = NativePipe.CreateServer(pipeName, maxFrameBytes)) {
                        // Keep process handles open, so a reused PID cannot satisfy a later connection.
                        IntPtr clientHandle = expectedClient.Handle;
                        IntPtr hostHandle = expectedHost.Handle;
                        if (expectedClient.HasExited || expectedHost.HasExited || clientHandle == IntPtr.Zero || hostHandle == IntPtr.Zero) throw new McpException("MCP_PWSH_PEER_MISMATCH", "The owning process has exited.");
                        host.Write("{\"type\":\"ready\",\"relayPid\":" + Process.GetCurrentProcess().Id.ToString(CultureInfo.InvariantCulture) + ",\"pipeName\":" + Json.Quote(pipeName) + "}", lifetime.Token, requestTimeoutMs).GetAwaiter().GetResult();
                        inbox = new Inbox(host, lifetime, requestTimeoutMs);
                        using (CancellationTokenSource connect = CancellationTokenSource.CreateLinkedTokenSource(lifetime.Token)) {
                            connect.CancelAfter(connectTimeoutMs);
                            try { pipe.WaitForConnectionAsync(connect.Token).GetAwaiter().GetResult(); }
                            catch (OperationCanceledException) {
                                if (lifetime.IsCancellationRequested) throw;
                                throw new McpException("MCP_PWSH_TIMEOUT", "The owned PowerShell process did not connect before the deadline.");
                            }
                        }
                        if (NativePipe.ClientProcessId(pipe) != clientPid || expectedClient.HasExited || expectedHost.HasExited) throw new McpException("MCP_PWSH_PEER_MISMATCH", "The pipe client is not the expected live PowerShell process.");
                        using (JsonLines peer = new JsonLines(pipe, pipe, maxRequestBytes, maxResponseBytes)) {
                            peer.Write("{\"type\":\"accepted\"}", lifetime.Token, requestTimeoutMs).GetAwaiter().GetResult();
                            while (!lifetime.IsCancellationRequested) {
                                string request = peer.Read(lifetime.Token, requestTimeoutMs, true).GetAwaiter().GetResult();
                                if (request == null) return;
                                if (expectedClient.HasExited || expectedHost.HasExited) throw new McpException("MCP_PWSH_PEER_MISMATCH", "An owning process has exited.");
                                Dictionary<string, object> parsed = Json.Object(Json.Parse(request));
                                Json.Fields(parsed, "id", "method", "params");
                                string id = Json.String(parsed, "id"); ValidateId(id);
                                string method = Json.String(parsed, "method");
                                if (method != "servers" && method != "search" && method != "schema" && method != "invoke" && method != "resource_servers" && method != "resource_list" && method != "resource_templates" && method != "resource_read") throw new McpException("MCP_PWSH_PROTOCOL", "Unknown MCP operation.");
                                Json.Object(Json.Required(parsed, "params"));
                                host.Write("{\"type\":\"request\",\"request\":" + request + "}", lifetime.Token, requestTimeoutMs).GetAwaiter().GetResult();
                                string hostResponse = inbox.Take(lifetime.Token, requestTimeoutMs);
                                Dictionary<string, object> envelope = Json.Object(Json.Parse(hostResponse));
                                Dictionary<string, object> response = Json.Object(Json.Required(envelope, "response"));
                                if (Json.String(response, "id") != id) throw new McpException("MCP_PWSH_PROTOCOL", "The host response does not match the pending request.");
                                object ok = Json.Required(response, "ok");
                                if (!(ok is bool)) throw new McpException("MCP_PWSH_PROTOCOL", "The host response status is invalid.");
                                if ((bool)ok) { Json.Fields(response, "id", "ok", "value"); Json.Required(response, "value"); }
                                else {
                                    Json.Fields(response, "id", "ok", "error");
                                    Dictionary<string, object> error = Json.Object(Json.Required(response, "error")); Json.Fields(error, "name", "code", "message");
                                    if (Json.String(error, "name").Length == 0 || Json.String(error, "code").Length == 0) throw new McpException("MCP_PWSH_PROTOCOL", "The host response error identity is invalid.");
                                    Json.String(error, "message");
                                }
                                peer.Write(Json.Encode(response), lifetime.Token, requestTimeoutMs).GetAwaiter().GetResult();
                            }
                        }
                    }
                } catch (OperationCanceledException) {
                    if (inbox != null && inbox.Failure != null) Report(host, inbox.Failure, requestTimeoutMs);
                    else if (inbox == null || !inbox.Shutdown) Report(host, new McpException("MCP_PWSH_CLOSED", "The relay connection was cancelled."), requestTimeoutMs);
                } catch (Exception error) { Report(host, error, requestTimeoutMs); }
                finally { lifetime.Cancel(); }
            }
            // The Node owner always terminates and awaits this managed subprocess range.
        }
        private static void ValidateId(string id) {
            if (id.Length < 1 || id.Length > 64) throw new McpException("MCP_PWSH_PROTOCOL", "Invalid request identifier.");
            foreach (char c in id) if (!(c >= 'A' && c <= 'Z') && !(c >= 'a' && c <= 'z') && !(c >= '0' && c <= '9') && c != '_' && c != '-') throw new McpException("MCP_PWSH_PROTOCOL", "Invalid request identifier.");
        }
        private static void Report(JsonLines host, Exception error, int timeoutMs) {
            McpException known = error as McpException;
            string name = known == null ? error.GetType().Name : known.ErrorName;
            string code = known == null ? "MCP_PWSH_RELAY_FAILED" : known.Code;
            string message = error.Message;
            int maximum = Math.Min(1000, Math.Max(32, (host.WriteMaximumBytes - 160) / 6));
            if (message.Length > maximum) { if (Char.IsHighSurrogate(message[maximum - 1])) maximum--; message = message.Substring(0, maximum); }
            try { host.Write("{\"type\":\"fatal\",\"error\":{\"name\":" + Json.Quote(name) + ",\"code\":" + Json.Quote(code) + ",\"message\":" + Json.Quote(message) + "}}", CancellationToken.None, timeoutMs).GetAwaiter().GetResult(); }
            catch (Exception reportingError) { Console.Error.WriteLine("MCP_PWSH_RELAY_FAILED: could not report relay failure: " + reportingError.GetType().Name); }
        }
    }
}
`

/** Trusted relay program; its stdin begins with a bounded configure frame after the bootstrap. */
export const relayScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2.0
if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') { throw 'MCP_PWSH_LANGUAGE_MODE: the relay requires FullLanguage.' }
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'MCP_PWSH_UNSUPPORTED_PLATFORM: the relay requires Windows.' }
Add-Type -TypeDefinition @'
${commonSource}${relaySource}
'@
[DshMcpPwsh.Relay]::Run()
`
