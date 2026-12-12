using System;
using System.Globalization;
using System.Text;

namespace StructuredLogViewer.WebEngine;

/// <summary>
/// The WASI host: <see cref="EngineCore"/> behind a line protocol, so csharpc can compile the
/// engine to a plain wasm32-wasip1 command (it has no wasm exports to call into).
///
///   stdin   one request per line:  method TAB argsJson LF
///   stdout  one reply per request: resultJson LF   (EngineCore output, never contains LF)
///   stderr  progress during open:  RS "progress " ratio LF; anything else is a log line
///
/// The worker (wwwroot/engine-wasi-worker.js) blocks the program in fd_read(0) between requests,
/// with JSPI, so the session lives on in linear memory from one request to the next.
/// </summary>
public static class Program
{
    public static int Main()
    {
        // Invariant globalization, as the project asks: csharpc compiles this assembly, not the project, so the
        // runtimeconfig switch doesn't reach it, and without it csharpc's wasm build approximates ICU collation
        // where .NET's invariant mode is ordinal (and the bridge's sorted lists would come out in another order).
        AppContext.SetSwitch("System.Globalization.Invariant", true);

        // Console.In/Out, not OpenStandardInput/Output: under csharpc those open /dev/stdin and
        // /dev/stdout by path, which WASI doesn't have.
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;
        var stdin = Console.In;
        var stdout = Console.Out;
        var stderr = Console.Error;

        EngineCore.ProgressSink = ratio =>
        {
            stderr.Write("\u001eprogress " + ratio.ToString("R", CultureInfo.InvariantCulture) + "\n");
            stderr.Flush();
        };

        string line;
        while ((line = stdin.ReadLine()) != null)
        {
            int tab = line.IndexOf('\t');
            string method = tab < 0 ? line : line.Substring(0, tab);
            string args = tab < 0 ? "{}" : line.Substring(tab + 1);

            stdout.Write(EngineCore.Call(method.Trim(), args));
            stdout.Write('\n');
            stdout.Flush();
        }

        return 0;
    }
}
