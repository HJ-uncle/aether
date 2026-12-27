using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipes;
using System.Runtime.InteropServices;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

namespace Aether.ChromeCookieHost
{
    internal sealed class RuntimeDescriptor
    {
        public string pipeName { get; set; }
        public string token { get; set; }
        public uint parentPid { get; set; }
        public int version { get; set; }
    }

    internal static class NativeMethods
    {
        [DllImport("kernel32.dll", SetLastError = true)]
        [return: MarshalAs(UnmanagedType.Bool)]
        public static extern bool GetNamedPipeServerProcessId(
            Microsoft.Win32.SafeHandles.SafePipeHandle Pipe,
            out uint ServerProcessId);
    }

    internal static class Program
    {
        // Chrome Native Messaging caps Host -> Extension at 1 MiB and Extension -> Host at 64 MiB.
        private const int MaxInboundFromExtensionBytes = 32 * 1024 * 1024;
        private const int MaxOutboundToExtensionBytes = 1024 * 1024 - 64;
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false);

        public static int Main(string[] args)
        {
            try
            {
                string runtimePath = ResolveRuntimeDescriptorPath();
                if (string.IsNullOrEmpty(runtimePath) || !File.Exists(runtimePath))
                {
                    return 2;
                }

                JavaScriptSerializer serializer = new JavaScriptSerializer();
                string raw = File.ReadAllText(runtimePath, Encoding.UTF8);
                RuntimeDescriptor runtime = serializer.Deserialize<RuntimeDescriptor>(raw);
                if (runtime == null ||
                    string.IsNullOrEmpty(runtime.pipeName) ||
                    string.IsNullOrEmpty(runtime.token) ||
                    runtime.parentPid == 0)
                {
                    return 3;
                }

                using (NamedPipeClientStream pipe = new NamedPipeClientStream(
                    ".",
                    runtime.pipeName,
                    PipeDirection.InOut,
                    PipeOptions.Asynchronous,
                    TokenImpersonationLevel.Identification))
                {
                    pipe.Connect(5000);

                    uint serverPid = 0;
                    if (!NativeMethods.GetNamedPipeServerProcessId(pipe.SafePipeHandle, out serverPid) ||
                        serverPid != runtime.parentPid)
                    {
                        return 5;
                    }

                    Dictionary<string, object> hello = new Dictionary<string, object>
                    {
                        { "op", "host_hello" },
                        { "token", runtime.token },
                        { "hostPid", System.Diagnostics.Process.GetCurrentProcess().Id },
                        { "version", 1 }
                    };
                    WriteFrame(pipe, Utf8.GetBytes(serializer.Serialize(hello)));

                    Stream stdin = Console.OpenStandardInput();
                    Stream stdout = Console.OpenStandardOutput();

                    using (ManualResetEvent done = new ManualResetEvent(false))
                    {
                        Thread stdinToPipe = new Thread(delegate()
                        {
                            try
                            {
                                while (true)
                                {
                                    byte[] payload = ReadFrame(stdin, MaxInboundFromExtensionBytes);
                                    if (payload == null)
                                    {
                                        break;
                                    }
                                    WriteFrame(pipe, payload);
                                }
                            }
                            catch
                            {
                                // Exit cleanly on EOF or broken pipe.
                            }
                            finally
                            {
                                done.Set();
                            }
                        });
                        stdinToPipe.IsBackground = true;

                        Thread pipeToStdout = new Thread(delegate()
                        {
                            try
                            {
                                while (true)
                                {
                                    byte[] payload = ReadFrame(pipe, MaxOutboundToExtensionBytes);
                                    if (payload == null)
                                    {
                                        break;
                                    }
                                    WriteFrame(stdout, payload);
                                }
                            }
                            catch
                            {
                                // Exit cleanly when Aether closes the bridge pipe.
                            }
                            finally
                            {
                                done.Set();
                            }
                        });
                        pipeToStdout.IsBackground = true;

                        stdinToPipe.Start();
                        pipeToStdout.Start();
                        done.WaitOne();
                    }
                }
                return 0;
            }
            catch
            {
                return 1;
            }
        }

        private static string ResolveRuntimeDescriptorPath()
        {
            string overridePath = Environment.GetEnvironmentVariable("AETHER_COOKIE_SYNC_RUNTIME_FILE");
            if (!string.IsNullOrEmpty(overridePath))
            {
                return overridePath;
            }
            string localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            if (string.IsNullOrEmpty(localAppData))
            {
                return null;
            }
            return Path.Combine(Path.Combine(Path.Combine(localAppData, "Aether"), "chrome-cookie-sync"), "runtime.json");
        }

        private static byte[] ReadFrame(Stream stream, int maxBytes)
        {
            byte[] header = ReadExact(stream, 4);
            if (header == null)
            {
                return null;
            }
            int length = BitConverter.ToInt32(header, 0);
            if (length <= 0 || length > maxBytes)
            {
                throw new InvalidDataException("Invalid frame length: " + length);
            }
            return ReadExact(stream, length);
        }

        private static void WriteFrame(Stream stream, byte[] payload)
        {
            byte[] header = BitConverter.GetBytes(payload.Length);
            stream.Write(header, 0, 4);
            stream.Write(payload, 0, payload.Length);
            stream.Flush();
        }

        private static byte[] ReadExact(Stream stream, int count)
        {
            byte[] buffer = new byte[count];
            int offset = 0;
            while (offset < count)
            {
                int read = stream.Read(buffer, offset, count - offset);
                if (read == 0)
                {
                    if (offset == 0)
                    {
                        return null;
                    }
                    throw new EndOfStreamException("Unexpected EOF mid-frame.");
                }
                offset += read;
            }
            return buffer;
        }
    }
}
