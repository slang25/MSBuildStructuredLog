using System.Runtime.InteropServices.JavaScript;

namespace StructuredLogViewer.WebEngine;

/// <summary>
/// The dotnet.js host: one JSExport over <see cref="EngineCore"/>.
/// </summary>
public static partial class Engine
{
    /// <summary>Raised on the JS side as postMessage({event:"progress", ratio}).</summary>
    [JSImport("progress", "engine-worker")]
    internal static partial void Progress(double ratio);

    [JSExport]
    public static string Call(string method, string argsJson)
    {
        EngineCore.ProgressSink ??= Progress;
        return EngineCore.Call(method, argsJson);
    }

    /// <summary>Required by OutputType=Exe; never run — the worker only calls the JSExport.</summary>
    public static void Main()
    {
    }
}
